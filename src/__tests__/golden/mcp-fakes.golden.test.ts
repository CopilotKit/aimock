/**
 * Golden corpus: MCP fake `tools/call` answers.
 *
 * Pins the normalized status, headers and full body (SSE frames or JSON) of
 * a real `MCPMock` answering faked tool calls over Streamable HTTP, standalone
 * and mounted on `LLMock`. Captured from aimock v1.49.4 (f993ea18), before
 * stream hold, so a no-hold run must stay byte-identical.
 *
 * Cases:
 * - `notifications-sse`: a call with recorded notifications, SSE accepted.
 * - `no-notifications-json`: a call without notifications (JSON).
 * - `notifications-accept-json`: a call with notifications, `Accept:
 *   application/json` only (JSON, the notifications are not sent).
 * - `error-answer`: a fake `error` answer.
 * - `batched-tools-call`: two `tools/call` messages in one JSON-RPC batch.
 * - `mounted-notifications-sse`: `notifications-sse`, mounted on `LLMock`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LLMock } from "../../llmock.js";
import { MCPMock } from "../../mcp-mock.js";
import { captureHttp, expectGolden } from "./harness.js";

const SUITE = "mcp-fakes";

const ACCEPT_BOTH = "application/json, text/event-stream";

const PROGRESS = (progress: number) => ({
  atMs: 0,
  method: "notifications/progress",
  params: { progressToken: "recorded-token", progress, total: 2 },
});

/** One shared block with a tool per case; `timing: "immediate"` skips the waits. */
const FAKES = {
  scope: "shared",
  timing: "immediate",
  tools: [
    {
      name: "notify_sse",
      calls: [
        {
          anyArgs: true,
          result: "notified over sse",
          notifications: [PROGRESS(1), PROGRESS(2)],
        },
      ],
    },
    { name: "plain_json", calls: [{ args: { q: "x" }, result: "plain answer" }] },
    {
      name: "notify_json_only",
      calls: [{ anyArgs: true, result: "json only", notifications: [PROGRESS(1)] }],
    },
    { name: "fails", calls: [{ anyArgs: true, error: "upstream timeout" }] },
    { name: "batch_a", calls: [{ anyArgs: true, result: "batch a" }] },
    {
      name: "batch_b",
      calls: [{ anyArgs: true, result: [{ type: "text", text: "batch b" }] }],
    },
  ],
};

function buildMock(): MCPMock {
  const mcp = new MCPMock();
  mcp.loadFakes(FAKES);
  return mcp;
}

/** initialize + notifications/initialized over raw fetch; the session id. */
async function session(url: string): Promise<string> {
  const init = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: ACCEPT_BOTH },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "golden", version: "1.0.0" },
      },
    }),
  });
  expect(init.status).toBe(200);
  await init.text();
  const sessionId = init.headers.get("mcp-session-id");
  if (!sessionId) throw new Error("initialize returned no mcp-session-id");
  const ack = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "mcp-session-id": sessionId },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  await ack.text();
  return sessionId;
}

function toolCall(id: number, name: string, args: Record<string, unknown> = {}) {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args, _meta: { progressToken: `client-${id}` } },
  };
}

async function call(
  url: string,
  body: unknown,
  accept: string,
  sse: boolean,
): Promise<Awaited<ReturnType<typeof captureHttp>>> {
  const sessionId = await session(url);
  return captureHttp(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept, "mcp-session-id": sessionId },
    body: JSON.stringify(body),
    ...(sse ? { frames: "sse" as const } : {}),
  });
}

let standalone: MCPMock;
let standaloneUrl: string;
let llm: LLMock;
let mountedUrl: string;

beforeAll(async () => {
  standalone = buildMock();
  standaloneUrl = await standalone.start();
  llm = new LLMock({ port: 0, logLevel: "silent" });
  llm.mount("/mcp", buildMock());
  await llm.start();
  mountedUrl = `${llm.url}/mcp`;
});

afterAll(async () => {
  await standalone.stop();
  await llm.stop();
});

describe("MCP fake goldens", () => {
  it("notifications-sse", async () => {
    const got = await call(standaloneUrl, toolCall(2, "notify_sse"), ACCEPT_BOTH, true);
    expectGolden(SUITE, "notifications-sse", got);
  });

  it("no-notifications-json", async () => {
    const got = await call(
      standaloneUrl,
      toolCall(3, "plain_json", { q: "x" }),
      ACCEPT_BOTH,
      false,
    );
    expectGolden(SUITE, "no-notifications-json", got);
  });

  it("notifications-accept-json", async () => {
    const got = await call(
      standaloneUrl,
      toolCall(4, "notify_json_only"),
      "application/json",
      false,
    );
    expectGolden(SUITE, "notifications-accept-json", got);
  });

  it("error-answer", async () => {
    const got = await call(standaloneUrl, toolCall(5, "fails"), ACCEPT_BOTH, false);
    expectGolden(SUITE, "error-answer", got);
  });

  it("batched-tools-call", async () => {
    const got = await call(
      standaloneUrl,
      [toolCall(6, "batch_a"), toolCall(7, "batch_b")],
      ACCEPT_BOTH,
      false,
    );
    expectGolden(SUITE, "batched-tools-call", got);
  });

  it("mounted-notifications-sse", async () => {
    const got = await call(mountedUrl, toolCall(8, "notify_sse"), ACCEPT_BOTH, true);
    expectGolden(SUITE, "mounted-notifications-sse", got);
  });
});
