import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";
import type { MockServerOptions } from "../types.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function start(options: MockServerOptions = { policy: { cacheControlLimit: "enforce" } }) {
  const mock = new LLMock({ port: 0, logLevel: "silent", ...options });
  mock.on({ predicate: () => true }, { content: "ok" });
  await mock.start();
  cleanups.push(() => mock.stop());
  return mock;
}

const post = (mock: LLMock, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  fetch(`${mock.url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 64, ...body }),
  });

const cache_control = { type: "ephemeral" };
const text = (value = "t") => ({ type: "text", text: value });
const marked = (count: number) =>
  Array.from({ length: count }, () => ({ ...text(), cache_control }));
const tool = { name: "look", input_schema: { type: "object" } };
const user = (...content: unknown[]) => ({ role: "user", content });
const call = {
  role: "assistant",
  content: [{ type: "tool_use", id: "a", name: "look", input: {} }],
};
const result = (...content: unknown[]) => ({ type: "tool_result", tool_use_id: "a", content });
const LIMIT = "A maximum of 4 blocks with cache_control may be provided. Found ";

const five = { messages: [user(...marked(5))] };

const refused: [string, Record<string, unknown>, number][] = [
  ["5 blocks in one message", five, 5],
  [
    "5 blocks across tools, system and messages",
    {
      tools: [tool, { ...tool, name: "b", cache_control }],
      system: marked(2),
      messages: [user(...marked(1)), { role: "assistant", content: marked(1) }, user(text())],
    },
    5,
  ],
  [
    "blocks nested in a tool result, and the result itself",
    {
      messages: [
        { role: "user", content: "go" },
        call,
        user({ ...result(...marked(3)), cache_control }, ...marked(2)),
      ],
    },
    6,
  ],
  [
    "4 blocks and automatic caching of an unmarked last block",
    { cache_control, system: marked(4), messages: [{ role: "user", content: "go" }] },
    5,
  ],
  [
    "4 blocks left after a compaction block, and one in system",
    {
      system: marked(1),
      messages: [
        user(...marked(1)),
        { role: "assistant", content: [{ type: "compaction", content: "s", cache_control }] },
        user(...marked(3)),
      ],
    },
    5,
  ],
];

const accepted: [string, Record<string, unknown>][] = [
  ["4 blocks in one message", { messages: [user(...marked(4))] }],
  [
    "4 blocks across tools, system and messages",
    {
      tools: [{ ...tool, cache_control }],
      system: marked(1),
      messages: [user(...marked(2))],
    },
  ],
  [
    "null cache_control",
    {
      cache_control: null,
      messages: [user(...marked(4), { ...text(), cache_control: null })],
    },
  ],
  [
    "3 blocks and automatic caching",
    { cache_control, system: marked(3), messages: [{ role: "user", content: "go" }] },
  ],
  [
    "4 blocks and automatic caching of a last block that has its own mark",
    { cache_control, messages: [user(...marked(4))] },
  ],
  [
    "automatic caching that walks back over blocks it cannot mark",
    {
      cache_control,
      messages: [
        user(...marked(3)),
        {
          role: "assistant",
          content: [...marked(1), { type: "thinking", thinking: "t", signature: "s" }, text("")],
        },
      ],
    },
  ],
  [
    "blocks before a compaction block",
    {
      messages: [
        user(...marked(4)),
        { role: "assistant", content: [{ type: "compaction", content: "s", cache_control }] },
        user(...marked(3)),
      ],
    },
  ],
  [
    "marks inside a document, a tool input and a tool schema",
    {
      tools: [{ name: "look", input_schema: { type: "object", properties: { cache_control } } }],
      messages: [
        user({ type: "document", source: { type: "content", content: marked(1) } }, ...marked(4)),
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "a", name: "look", input: { cache_control } }],
        },
        user(result(text())),
      ],
    },
  ],
  ["malformed blocks", { messages: [user(null, "x"), user(...marked(4))] }],
];

describe("policy.cacheControlLimit", () => {
  it.each(refused)("refuses %s", async (_name, body, found) => {
    const mock = await start();
    const res = await post(mock, body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      type: "error",
      error: { type: "invalid_request_error", message: `${LIMIT}${found}.` },
      request_id: res.headers.get("x-request-id"),
    });
  });

  it.each(accepted)("accepts %s", async (_name, body) => {
    const mock = await start();
    expect((await post(mock, body)).status).toBe(200);
  });

  it("accepts every refused request by default, also in strict mode", async () => {
    for (const mock of [await start({}), await start({ strict: true })]) {
      for (const [, body] of refused) expect((await post(mock, body)).status).toBe(200);
    }
  });

  it("refuses a streaming request, and journals the 400 with no fixture", async () => {
    const mock = await start();
    const res = await post(mock, { ...five, stream: true });
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    const entries = mock.getRequests();
    expect(entries).toHaveLength(1);
    expect(entries[0].response).toMatchObject({ status: 400, fixture: null, source: "internal" });
    expect(entries[0].requestBody).toMatchObject(five);
  });

  it("follows the X-AIMock-Policy header", async () => {
    const on = { "x-aimock-policy": "cacheControlLimit=enforce" };
    expect((await post(await start({}), five, on)).status).toBe(400);
    const off = { "x-aimock-policy": "cacheControlLimit=off" };
    expect((await post(await start(), five, off)).status).toBe(200);
  });

  it("is independent of toolResultPairing, whose error comes first", async () => {
    const unpaired = { messages: [call, user(...marked(5))] };
    const message = async (mock: LLMock) =>
      (await (await post(mock, unpaired)).json()).error.message;
    expect(await message(await start())).toBe(`${LIMIT}5.`);
    const both = await start({
      policy: { cacheControlLimit: "enforce", toolResultPairing: "enforce" },
    });
    expect(await message(both)).toContain("`tool_use` ids were found without");
    const pairingOnly = await start({ policy: { toolResultPairing: "enforce" } });
    expect((await post(pairingOnly, five)).status).toBe(200);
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
    const mock = new LLMock({
      port: 0,
      logLevel: "silent",
      policy: { cacheControlLimit: "enforce" },
      record: {
        providers: { anthropic: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}` },
        proxyOnly: true,
      },
    });
    await mock.start();
    cleanups.push(() => mock.stop());

    expect(await (await post(mock, five)).json()).toEqual(providerError);
    const strict = await post(mock, five, { "x-aimock-strict": "true" });
    expect((await strict.json()).error.message).toBe(`${LIMIT}5.`);
  });
});
