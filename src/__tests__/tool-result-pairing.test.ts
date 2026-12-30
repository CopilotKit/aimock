import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";
import type { MockServerOptions } from "../types.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function start(options: MockServerOptions = { policy: { toolResultPairing: "enforce" } }) {
  const mock = new LLMock({ port: 0, logLevel: "silent", ...options });
  mock.on({ predicate: () => true }, { content: "ok" });
  await mock.start();
  cleanups.push(() => mock.stop());
  return mock;
}

const post = (
  mock: LLMock,
  messages: unknown[],
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) =>
  fetch(`${mock.url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 64, messages, ...extra }),
  });

const user = (...content: unknown[]) => ({ role: "user", content });
const assistant = (...content: unknown[]) => ({ role: "assistant", content });
const call = (id: string) => ({ type: "tool_use", id, name: "look", input: {} });
const result = (id: string, status?: string) => ({
  type: "tool_result",
  tool_use_id: id,
  content: "r",
  ...(status ? { status } : {}),
});
const text = (value: string) => ({ type: "text", text: value });
const go = { role: "user", content: "go" };
const twoCalls = assistant(call("a"), call("b"));

const MISSING = "`tool_use` ids were found without `tool_result` blocks immediately after: ";
const DUPLICATE =
  "each tool_use must have a single result. Found multiple `tool_result` blocks with id: ";
const UNEXPECTED = "unexpected `tool_use_id` found in `tool_result` blocks: ";
const ENDED = "`tool_result` was sent after the call ended: ";

const refused: [string, unknown[], string][] = [
  ["A only", [go, twoCalls, user(result("a"))], `messages.2: ${MISSING}b`],
  ["no results", [go, twoCalls, { role: "user", content: "next" }], `messages.2: ${MISSING}a, b`],
  [
    "A, A",
    [go, twoCalls, user(result("a"), result("a"))],
    `messages.2: ${MISSING}b; ${DUPLICATE}a`,
  ],
  [
    "A, A, B",
    [go, twoCalls, user(result("a"), result("a"), result("b"))],
    `messages.2: ${DUPLICATE}a`,
  ],
  [
    "an unknown id",
    [go, twoCalls, user(result("a"), result("b"), result("x"))],
    `messages.2: ${UNEXPECTED}x`,
  ],
  ["a result with no call before it", [user(result("x"))], `messages.0: ${UNEXPECTED}x`],
  [
    "a duplicate in the next of two combined user messages",
    [go, assistant(call("a")), user(result("a")), user(result("a"))],
    `messages.2: ${DUPLICATE}a`,
  ],
  [
    "a second result for a call that was never async",
    [go, assistant(call("a")), user(result("a")), assistant(text("t")), user(result("a"))],
    `messages.4: ${UNEXPECTED}a`,
  ],
  [
    "a result after the final late result",
    [
      go,
      assistant(call("a")),
      user(result("a", "running")),
      assistant(text("t")),
      user(result("a")),
      assistant(text("t")),
      user(result("a")),
    ],
    `messages.6: ${ENDED}a`,
  ],
  [
    "a call after a compaction block",
    [
      go,
      assistant({ type: "compaction", content: "s" }, call("a")),
      { role: "user", content: "n" },
    ],
    `messages.2: ${MISSING}a`,
  ],
  [
    "an earlier round of a longer history",
    [go, assistant(call("a")), user(text("no")), assistant(call("b")), user(result("b"))],
    `messages.2: ${MISSING}a`,
  ],
];

const accepted: [string, unknown[], Record<string, unknown>?][] = [
  ["A, B", [go, twoCalls, user(result("a"), result("b"), text("next"))]],
  ["B, A", [go, twoCalls, user(result("b"), result("a"))]],
  [
    "results split over consecutive user messages",
    [go, twoCalls, user(result("a")), user(result("b"))],
  ],
  [
    "late results of an async call",
    [
      go,
      assistant(call("a")),
      user(result("a", "running")),
      assistant(call("w")),
      user(result("w"), result("a", "running")),
      assistant(),
      user(result("a", "completed")),
    ],
  ],
  ["a final assistant message with an unanswered call", [go, assistant(call("a"))]],
  [
    "a server tool call with no result",
    [
      go,
      assistant(
        { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} },
        call("a"),
      ),
      user(result("a")),
    ],
  ],
  [
    "a broken round before a compaction block",
    [
      go,
      twoCalls,
      user(text("no")),
      assistant({ type: "compaction", content: "s" }),
      user(text("n")),
    ],
  ],
  [
    "a thread continue request that answers a stored call",
    [user(result("a"))],
    { thread: { type: "continue", previous_message_id: "msg_1" } },
  ],
  [
    "a system message after the results",
    [
      go,
      assistant(call("a")),
      user(result("a")),
      { role: "system", content: "s" },
      assistant(text("t")),
      go,
    ],
  ],
  [
    "malformed blocks",
    [go, assistant(null, { type: "tool_use" }), user(null, { type: "tool_result" })],
  ],
];

describe("policy.toolResultPairing", () => {
  it.each(refused)("refuses %s", async (_name, messages, message) => {
    const mock = await start();
    const res = await post(mock, messages);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      type: "error",
      error: { type: "invalid_request_error", message },
      request_id: res.headers.get("x-request-id"),
    });
  });

  it.each(accepted)("accepts %s", async (_name, messages, extra) => {
    const mock = await start();
    expect((await post(mock, messages, extra)).status).toBe(200);
  });

  it("accepts every refused history by default, also in strict mode", async () => {
    for (const mock of [await start({}), await start({ strict: true })]) {
      for (const [, messages] of refused) expect((await post(mock, messages)).status).toBe(200);
    }
  });

  it("refuses a streaming request, and journals the 400 with no fixture", async () => {
    const mock = await start();
    const messages = [go, twoCalls, user(result("a"))];
    const res = await post(mock, messages, { stream: true });
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    const entries = mock.getRequests();
    expect(entries).toHaveLength(1);
    expect(entries[0].response).toMatchObject({ status: 400, fixture: null, source: "internal" });
    expect(entries[0].requestBody).toMatchObject({ messages });
  });

  it("follows the X-AIMock-Policy header", async () => {
    const messages = [go, twoCalls, user(result("a"))];
    const off = await start({});
    const on = { "x-aimock-policy": "toolResultPairing=enforce" };
    expect((await post(off, messages, {}, on)).status).toBe(400);
    const enforced = await start();
    const disable = { "x-aimock-policy": "toolResultPairing=off" };
    expect((await post(enforced, messages, {}, disable)).status).toBe(200);
  });

  it("leaves the answer to a recorded Anthropic upstream, unless strict stops the proxy", async () => {
    const providerError = {
      type: "error",
      error: { type: "invalid_request_error", message: "from the provider" },
    };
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
        policy: { toolResultPairing: "enforce" },
        record: { providers, proxyOnly: true },
      });
      await mock.start();
      cleanups.push(() => mock.stop());
      return mock;
    };
    const messages = [go, twoCalls, user(result("a"))];

    const mock = await proxy({ anthropic: url });
    expect(await (await post(mock, messages)).json()).toEqual(providerError);
    const strict = await post(mock, messages, {}, { "x-aimock-strict": "true" });
    expect((await strict.json()).error.message).toBe(`messages.2: ${MISSING}b`);

    const other = await post(await proxy({ openai: url }), messages);
    expect((await other.json()).error.message).toBe(`messages.2: ${MISSING}b`);
  });
});
