import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";
import type { MockServerOptions } from "../types.js";

/** `policy.toolResultPairing` on token counting and Bedrock. /v1/messages: tool-result-pairing.test.ts. */

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const ENFORCE: MockServerOptions = { policy: { toolResultPairing: "enforce" } };

async function start(options: MockServerOptions = ENFORCE) {
  const mock = new LLMock({ port: 0, logLevel: "silent", ...options });
  mock.on({ predicate: () => true }, { content: "ok" });
  await mock.start();
  cleanups.push(() => mock.stop());
  return mock;
}

// Histories in short form: [role, ...blocks], a block is "call:id", "result:id" or text.
type Turn = ["user" | "assistant", ...string[]];
const go: Turn = ["user", "go"];
const twoCalls: Turn = ["assistant", "call:a", "call:b"];

const split = (block: string) => block.split(":") as [string, string?];
const claudeBlock = (block: string) => {
  const [kind, id] = split(block);
  if (kind === "call") return { type: "tool_use", id, name: "look", input: {} };
  if (kind === "result") return { type: "tool_result", tool_use_id: id, content: "r" };
  return { type: "text", text: block };
};
const converseBlock = (block: string) => {
  const [kind, id] = split(block);
  if (kind === "call") return { toolUse: { toolUseId: id, name: "look", input: {} } };
  if (kind === "result") return { toolResult: { toolUseId: id, content: [{ text: "r" }] } };
  return { text: block };
};
const messages = (turns: Turn[], block: (value: string) => unknown) =>
  turns.map(([role, ...blocks]) => ({ role, content: blocks.map(block) }));

const CLAUDE = "anthropic.claude-sonnet-4-5-20250929-v1:0";
const claudeBody = (turns: Turn[]) => ({ max_tokens: 64, messages: messages(turns, claudeBlock) });
const invokeBody = (turns: Turn[]) => ({
  anthropic_version: "bedrock-2023-05-31",
  ...claudeBody(turns),
});
const converseBody = (turns: Turn[]) => ({ messages: messages(turns, converseBlock) });

const COUNT = {
  path: "/v1/messages/count_tokens",
  body: (turns: Turn[]) => ({ model: "claude-sonnet-4-5", ...claudeBody(turns) }),
};
const INVOKE = { path: `/model/${CLAUDE}/invoke`, body: invokeBody };
const INVOKE_STREAM = { path: `/model/${CLAUDE}/invoke-with-response-stream`, body: invokeBody };
const CONVERSE = { path: `/model/${CLAUDE}/converse`, body: converseBody };
const CONVERSE_STREAM = { path: `/model/${CLAUDE}/converse-stream`, body: converseBody };
type Route = { path: string; body: (turns: Turn[]) => object };

const post = (mock: LLMock, route: Route, turns: Turn[], headers: Record<string, string> = {}) =>
  fetch(`${mock.url}${route.path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(route.body(turns)),
  });

const missing: Turn[] = [go, twoCalls, ["user", "result:a"]];
const duplicate: Turn[] = [go, twoCalls, ["user", "result:a", "result:a", "result:b"]];
const unexpected: Turn[] = [go, twoCalls, ["user", "result:a", "result:b", "result:x"]];
const noResults: Turn[] = [go, twoCalls, ["user", "next"]];
const reversed: Turn[] = [go, twoCalls, ["user", "result:b", "result:a", "next"]];
const splitResults: Turn[] = [go, twoCalls, ["user", "result:a"], ["user", "result:b"]];

const MISSING = "`tool_use` ids were found without `tool_result` blocks immediately after: ";
const claudeMessages = {
  missing: `messages.2: ${MISSING}b`,
  duplicate:
    "messages.2: each tool_use must have a single result. Found multiple `tool_result` blocks with id: a",
  unexpected: "messages.2: unexpected `tool_use_id` found in `tool_result` blocks: x",
  noResults: `messages.2: ${MISSING}a, b`,
};
const converseMessages = {
  missing: "Expected toolResult blocks at messages.2.content for the following Ids: b",
  duplicate: "The toolResult blocks at messages.2.content contain duplicate Ids: a",
  unexpected:
    "The number of toolResult blocks at messages.2.content exceeds the number of toolUse blocks of previous turn.",
  noResults: `The model returned the following errors: messages.2: ${MISSING}a, b`,
};

const routes: [string, Route, typeof claudeMessages][] = [
  ["count_tokens", COUNT, claudeMessages],
  ["InvokeModel", INVOKE, claudeMessages],
  ["InvokeModelWithResponseStream", INVOKE_STREAM, claudeMessages],
  ["Converse", CONVERSE, converseMessages],
  ["ConverseStream", CONVERSE_STREAM, converseMessages],
];

describe.each(routes)("policy.toolResultPairing on %s", (_name, route, expected) => {
  it.each([
    ["missing", missing],
    ["duplicate", duplicate],
    ["unexpected", unexpected],
    ["noResults", noResults],
  ] as const)(
    "refuses %s with the provider's 400, journaled without a fixture",
    async (k, turns) => {
      const mock = await start();
      const res = await post(mock, route, turns);
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toContain("application/json");
      const message = expected[k];
      if (route === COUNT) {
        expect(await res.json()).toEqual({
          type: "error",
          error: { type: "invalid_request_error", message },
          request_id: res.headers.get("x-request-id"),
        });
      } else {
        expect(res.headers.get("x-amzn-errortype")).toBe("ValidationException");
        expect(await res.json()).toEqual({ message });
      }
      const entries = mock.getRequests();
      expect(entries).toHaveLength(1);
      expect(entries[0].response).toMatchObject({ status: 400, fixture: null, source: "internal" });
      expect(entries[0].requestBody).toEqual(route.body(turns));
    },
  );

  it("accepts results in reversed order, and an unanswered last call", async () => {
    const mock = await start();
    expect((await post(mock, route, reversed)).status).toBe(200);
    expect((await post(mock, route, [go, twoCalls])).status).toBe(200);
  });

  it("accepts every history by default, also in strict mode", async () => {
    for (const mock of [await start({}), await start({ strict: true })]) {
      for (const turns of [missing, duplicate, unexpected, noResults, reversed]) {
        expect((await post(mock, route, turns)).status).toBe(200);
      }
    }
  });

  it("follows the X-AIMock-Policy header", async () => {
    const on = { "x-aimock-policy": "toolResultPairing=enforce" };
    expect((await post(await start({}), route, missing, on)).status).toBe(400);
    const off = { "x-aimock-policy": "toolResultPairing=off" };
    expect((await post(await start(), route, missing, off)).status).toBe(200);
  });
});

describe("policy.toolResultPairing, per-provider rules", () => {
  it("combines consecutive user messages on Claude bodies, not on Converse", async () => {
    const mock = await start();
    for (const route of [COUNT, INVOKE, INVOKE_STREAM]) {
      expect((await post(mock, route, splitResults)).status).toBe(200);
    }
    for (const route of [CONVERSE, CONVERSE_STREAM]) {
      const res = await post(mock, route, splitResults);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ message: converseMessages.missing });
    }
  });

  it.each<[string, Turn[], string]>([
    [
      "an unknown id in place of a call's",
      [go, ["assistant", "call:a"], ["user", "result:x"]],
      "Expected toolResult blocks at messages.2.content for the following Ids: a, but found: x",
    ],
    [
      "a result after another user message",
      [go, ["assistant", "call:a"], ["user", "next"], ["user", "result:a"]],
      "The number of toolResult blocks at messages.3.content exceeds the number of toolUse blocks of previous turn.",
    ],
    [
      "one id twice for two calls",
      [go, twoCalls, ["user", "result:a", "result:a"]],
      converseMessages.duplicate,
    ],
  ])("refuses on Converse %s", async (_name, turns, message) => {
    const res = await post(await start(), CONVERSE, turns);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ message });
  });

  it("expects no client result on Converse for a tool that Bedrock runs itself", async () => {
    const mock = await start();
    const serverTool = [
      { toolUse: { toolUseId: "s", name: "nova_grounding", input: {}, type: "server_tool_use" } },
      { toolResult: { toolUseId: "s", content: [{ text: "r" }] } },
    ];
    const history = (calls: string[], reply: string[]) => ({
      messages: [
        { role: "user", content: [{ text: "go" }] },
        { role: "assistant", content: [...serverTool, ...calls.map(converseBlock)] },
        { role: "user", content: reply.map(converseBlock) },
      ],
    });
    for (const route of [CONVERSE, CONVERSE_STREAM]) {
      const send = (calls: string[], reply: string[]) =>
        post(mock, { ...route, body: () => history(calls, reply) }, []);
      expect((await send(["call:a"], ["result:a"])).status).toBe(200);
      expect((await send([], ["next"])).status).toBe(200);
      expect((await send(["call:a", "call:b"], ["result:a"])).status).toBe(400);
    }
  });

  it("applies Converse's own check to every model, and Claude's check to Claude only", async () => {
    const mock = await start();
    const nova = { ...CONVERSE, path: "/model/amazon.nova-micro-v1:0/converse" };
    expect((await post(mock, nova, missing)).status).toBe(400);
    expect((await post(mock, nova, noResults)).status).toBe(200);
  });

  it("leaves the answer to a recorded Bedrock upstream, unless strict stops the proxy", async () => {
    const providerError = { message: "from the provider" };
    const upstream = createHttpServer((_req, res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify(providerError));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => upstream.close(resolve)));
    const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    const proxy = async (providers: Record<string, string>) => {
      const mock = new LLMock({
        port: 0,
        logLevel: "silent",
        ...ENFORCE,
        record: { providers, proxyOnly: true },
      });
      await mock.start();
      cleanups.push(() => mock.stop());
      return mock;
    };
    const bedrock = await proxy({ bedrock: url });
    const other = await proxy({ anthropic: url });
    for (const [, route, { missing: message }] of routes) {
      if (route === COUNT) continue;
      expect(await (await post(bedrock, route, missing)).json()).toEqual(providerError);
      const strict = await post(bedrock, route, missing, { "x-aimock-strict": "true" });
      expect(await strict.json()).toEqual({ message });
      expect(await (await post(other, route, missing)).json()).toEqual({ message });
    }
    // aimock always answers token counts itself, so there the check stays on.
    expect((await post(other, COUNT, missing)).status).toBe(400);
  });
});
