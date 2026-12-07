import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LLMock } from "../llmock.js";
import { MCPMock } from "../mcp-mock.js";
import type { JournalEntry, StreamInfo } from "../types.js";
import { openStream, type OpenStream } from "./stream-hold-support.js";

// CR round 1 fixes for MCP stream hold, over real Streamable HTTP: a real
// MCPMock (standalone, recording, or mounted on LLMock) and a real HTTP
// client for the MCP calls and the /__aimock/streams control routes.

const ACCEPT_BOTH = "application/json, text/event-stream";
const TEST_ID = "mcp-hold-cr1";
const HOLD_NOT_STREAMED = "aimock: fixture has hold, but this request is not streamed";
const HOLD_BATCHED = "aimock: fixture has hold, but a batched tools/call is not streamed";
const HOLD_RECORD = "aimock: fixture has hold, but record mode does not hold streams";

let cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
  vi.restoreAllMocks();
});

/** One held entry (used at most once) and one plain tool. */
function block() {
  return {
    scope: "shared",
    timing: "immediate",
    tools: [
      {
        name: "held",
        calls: [{ id: "h1", anyArgs: true, result: "held", hold: { afterFrames: 0 } }],
      },
      { name: "other", calls: [{ anyArgs: true, result: "other" }] },
    ],
  };
}

async function startStandalone(): Promise<{ mcp: MCPMock; url: string }> {
  const mcp = new MCPMock();
  mcp.loadFakes(block());
  const url = await mcp.start();
  cleanups.push(async () => {
    try {
      await mcp.stop();
    } catch {
      // A test that stops the mock itself.
    }
  });
  return { mcp, url };
}

async function startMounted(): Promise<{ mcp: MCPMock; llm: LLMock; url: string }> {
  const mcp = new MCPMock();
  mcp.loadFakes(block());
  const llm = new LLMock({ port: 0, logLevel: "silent" });
  llm.mount("/mcp", mcp);
  await llm.start();
  cleanups.push(() => llm.stop());
  return { mcp, llm, url: `${llm.url}/mcp` };
}

async function startUpstream(): Promise<{ upstream: MCPMock; upstreamUrl: string }> {
  const upstream = new MCPMock();
  const upstreamUrl = await upstream.start();
  cleanups.push(() => upstream.stop());
  return { upstream, upstreamUrl };
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aimock-hold-cr1-mcp-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const initializeBody = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "hold-cr1", version: "1.0.0" },
  },
};

/** initialize (binding the test id to the session) + notifications/initialized. */
async function session(mcpUrl: string): Promise<string> {
  const init = await fetch(mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: ACCEPT_BOTH, "x-test-id": TEST_ID },
    body: JSON.stringify(initializeBody),
  });
  expect(init.status).toBe(200);
  await init.text();
  const sessionId = init.headers.get("mcp-session-id");
  if (!sessionId) throw new Error("initialize returned no mcp-session-id");
  const ack = await fetch(mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "mcp-session-id": sessionId },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  await ack.text();
  return sessionId;
}

const toolCall = (name: string, id = 7) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: {} },
});

async function callTool(
  mcpUrl: string,
  sessionId: string,
  name: string,
  accept = ACCEPT_BOTH,
): Promise<OpenStream> {
  const url = new URL(mcpUrl);
  return openStream(url.origin, url.pathname, toolCall(name), {
    accept,
    "mcp-session-id": sessionId,
  });
}

interface RpcAnswer {
  id: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

/** The journal entries of `tools/call` for `tool`, oldest first. */
function callEntries(entries: readonly JournalEntry[], tool: string): JournalEntry[] {
  return entries.filter((e) => {
    const body = e.body as { method?: unknown; params?: { name?: unknown } } | null;
    return body?.method === "tools/call" && body.params?.name === tool;
  });
}

function heldConsumed(mcp: MCPMock): boolean | undefined {
  for (const b of mcp.fakesSnapshot(TEST_ID)) {
    for (const t of b.tools) {
      for (const e of t.entries) if (e.id.endsWith(":h1")) return e.consumed;
    }
  }
  return undefined;
}

/** A later streamed call of `held` claims the entry and holds; release it to finish. */
async function expectLaterStreamedCallHolds(mcp: MCPMock, url: string, sessionId: string) {
  const stream = await callTool(url, sessionId, "held");
  expect(stream.headers["content-type"]).toBe("text/event-stream");
  const held = await mcp.waitForHeld({ surface: "mcp", timeoutMs: 3000 });
  mcp.releaseStream(held.id, { all: true });
  const body = await stream.done;
  expect(body).toContain('"result"');
  expect(body).toContain("held");
}

describe("F1: standalone reset() forgets the hold records; stop() keeps them", () => {
  async function holdOne(): Promise<{
    mcp: MCPMock;
    url: string;
    held: StreamInfo;
    stream: OpenStream;
  }> {
    const { mcp, url } = await startStandalone();
    const stream = await callTool(url, await session(url), "held");
    const held = await mcp.waitForHeld({ surface: "mcp", timeoutMs: 3000 });
    return { mcp, url, held, stream };
  }

  it("reset(): no old streams are listed and an old id answers 404", async () => {
    const { mcp, url, held, stream } = await holdOne();
    mcp.reset();
    await stream.done;
    expect(mcp.streams()).toEqual([]);
    const list = await fetch(`${url}/__aimock/streams`);
    expect(((await list.json()) as { streams: StreamInfo[] }).streams).toEqual([]);
    const res = await fetch(`${url}/__aimock/streams/${held.id}/release`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ all: true }),
    });
    expect(res.status).toBe(404);
    expect(() => mcp.releaseStream(held.id, { all: true })).toThrow(
      expect.objectContaining({ code: "unknown_stream" }),
    );
  });

  it("stop(): aborts the held stream but keeps its record, as LLMock does", async () => {
    const { mcp, held, stream } = await holdOne();
    await mcp.stop();
    await stream.done;
    expect(mcp.streams()).toEqual([expect.objectContaining({ id: held.id, state: "interrupted" })]);
    expect(() => mcp.releaseStream(held.id, { all: true })).toThrow(
      expect.objectContaining({ code: "finished" }),
    );
  });

  it("a mounted mock's reset() keeps the host's records", async () => {
    const { mcp, llm, url } = await startMounted();
    const stream = await callTool(url, await session(url), "held");
    const held = await mcp.waitForHeld({ surface: "mcp", timeoutMs: 3000 });
    mcp.reset();
    await stream.done;
    await vi.waitFor(() =>
      expect(llm.streams({ id: held.id })).toEqual([
        expect.objectContaining({ id: held.id, state: "interrupted" }),
      ]),
    );
  });
});

describe("F2: a failing stream control route answers 500", () => {
  it("GET /__aimock/streams whose handler throws gets 500, not an empty 200", async () => {
    const { mcp, url } = await startStandalone();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const registry = mcp.holdRegistry();
    if (!registry) throw new Error("no hold registry");
    vi.spyOn(registry, "list").mockImplementation(() => {
      throw new Error("boom");
    });
    const res = await fetch(`${url}/__aimock/streams`);
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("Internal server error");
  });
});

describe("F3: record mode routes an unhandled /__aimock/streams request to the recorder", () => {
  it("POST /__aimock/streams in record mode is forwarded to the upstream", async () => {
    const { upstream, upstreamUrl } = await startUpstream();
    const mcp = new MCPMock();
    mcp.enableRecording({ upstream: upstreamUrl, fixturePath: tempDir(), proxyOnly: true });
    const url = await mcp.start();
    cleanups.push(() => mcp.stop());
    const res = await fetch(`${url}/__aimock/streams`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: ACCEPT_BOTH },
      body: JSON.stringify(initializeBody),
    });
    expect(res.status).toBe(200);
    await res.text();
    expect(upstream.getSessions().size).toBe(1);
    expect(mcp.getSessions().size).toBe(0);
  });
});

describe("F4: a rejected held fake is journaled with the error and keeps its claim", () => {
  it("batched: error journaled, not answered; a later streamed call claims it", async () => {
    const { mcp, llm, url } = await startMounted();
    const sessionId = await session(url);
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: ACCEPT_BOTH,
        "mcp-session-id": sessionId,
      },
      body: JSON.stringify([toolCall("held", 1), toolCall("other", 2)]),
    });
    const answers = (await res.json()) as RpcAnswer[];
    expect(answers.find((a) => a.id === 1)?.error?.message).toBe(HOLD_BATCHED);
    const [entry] = callEntries(llm.getRequests(), "held");
    expect(entry.response.error).toBe(HOLD_BATCHED);
    expect(entry.response.mcpFake?.outcome).not.toBe("answered");
    expect(heldConsumed(mcp)).toBe(false);
    await expectLaterStreamedCallHolds(mcp, url, sessionId);
  });

  it("JSON-only Accept: error journaled, not answered; a later streamed call claims it", async () => {
    const { mcp, llm, url } = await startMounted();
    const sessionId = await session(url);
    const stream = await callTool(url, sessionId, "held", "application/json");
    const answer = JSON.parse(await stream.done) as RpcAnswer;
    expect(answer.error?.message).toBe(HOLD_NOT_STREAMED);
    const [entry] = callEntries(llm.getRequests(), "held");
    expect(entry.response.error).toBe(HOLD_NOT_STREAMED);
    expect(entry.response.mcpFake?.outcome).not.toBe("answered");
    expect(heldConsumed(mcp)).toBe(false);
    await expectLaterStreamedCallHolds(mcp, url, sessionId);
  });

  it("record mode: error journaled, not answered; the entry stays unclaimed", async () => {
    const { upstreamUrl } = await startUpstream();
    const { mcp, llm, url } = await startMounted();
    mcp.enableRecording({ upstream: upstreamUrl, fixturePath: tempDir(), proxyOnly: true });
    const sessionId = await session(url);
    const stream = await callTool(url, sessionId, "held");
    const answer = JSON.parse(await stream.done) as RpcAnswer;
    expect(answer.error).toEqual({ code: -32000, message: HOLD_RECORD });
    const [entry] = callEntries(llm.getRequests(), "held");
    expect(entry.response.error).toBe(HOLD_RECORD);
    expect(entry.response.mcpFake?.outcome).not.toBe("answered");
    expect(heldConsumed(mcp)).toBe(false);
    mcp.disableRecording();
    await expectLaterStreamedCallHolds(mcp, url, await session(url));
  });
});
