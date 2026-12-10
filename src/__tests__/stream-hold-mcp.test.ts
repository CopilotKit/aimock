import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";
import { MCPMock } from "../mcp-mock.js";
import { McpFakesAddError } from "../mcp-fakes.js";
import type { JournalEntry, StreamInfo } from "../types.js";
import { openStream, settle, sseData, type OpenStream } from "./stream-hold-support.js";

// Stream hold on MCP fake tool calls, over real Streamable HTTP: a real
// MCPMock (standalone, mounted on LLMock, or auto-mounted after start) and a
// real HTTP client that records every SSE byte as it arrives. Each case holds
// the call's SSE answer, checks what the client has (and has not) received,
// releases it through the control API, and compares the bytes with the same
// call answered without a hold.

const ACCEPT_BOTH = "application/json, text/event-stream";
const TEST_ID = "mcp-hold-test";

let cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

const progress = (n: number, atMs = 0) => ({
  atMs,
  method: "notifications/progress",
  params: { progressToken: "recorded", progress: n, total: 3 },
});

/** One block: the same 3-notification answer, held and free, and a few edge entries. */
function block(hold: Record<string, unknown> = { afterFrames: 1 }) {
  return {
    scope: "shared",
    timing: "immediate",
    tools: [
      {
        name: "held",
        calls: [
          {
            anyArgs: true,
            result: "done",
            notifications: [progress(1), progress(2), progress(3)],
            hold,
          },
        ],
      },
      {
        name: "free",
        calls: [
          {
            anyArgs: true,
            result: "done",
            notifications: [progress(1), progress(2), progress(3)],
          },
        ],
      },
      { name: "held_bare", calls: [{ anyArgs: true, result: "bare", hold: { afterFrames: 0 } }] },
      { name: "other", calls: [{ anyArgs: true, result: "other" }] },
    ],
  };
}

async function startStandalone(fakes: unknown = block()): Promise<{ mcp: MCPMock; url: string }> {
  const mcp = new MCPMock();
  mcp.loadFakes(fakes);
  const url = await mcp.start();
  cleanups.push(() => mcp.stop());
  return { mcp, url };
}

async function startLLMock(mcp?: MCPMock): Promise<LLMock> {
  const llm = new LLMock({ port: 0, logLevel: "silent" });
  if (mcp) llm.mount("/mcp", mcp);
  await llm.start();
  cleanups.push(() => llm.stop());
  return llm;
}

/** initialize (binding `testId` to the session) + notifications/initialized. */
async function session(mcpUrl: string, testId: string | null = TEST_ID): Promise<string> {
  const init = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: ACCEPT_BOTH,
      ...(testId ? { "x-test-id": testId } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "hold", version: "1.0.0" },
      },
    }),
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
  params: { name, arguments: {}, _meta: { progressToken: "client-tok" } },
});

/** A tools/call over Streamable HTTP; the open stream records every byte. */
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

const notificationsIn = (text: string): number =>
  sseData(text).filter((d) => (JSON.parse(d) as { method?: string }).method !== undefined).length;
const hasResult = (text: string): boolean =>
  sseData(text).some((d) => "result" in (JSON.parse(d) as Record<string, unknown>));

async function heldStream(controlUrl: string, query = ""): Promise<StreamInfo> {
  const sep = query === "" ? "?" : "&";
  const res = await fetch(`${controlUrl}/__aimock/streams${query}${sep}state=held&waitMs=3000`);
  expect(res.status).toBe(200);
  const { streams } = (await res.json()) as { streams: StreamInfo[] };
  expect(streams).toHaveLength(1);
  return streams[0];
}

async function release(controlUrl: string, id: string, body: unknown): Promise<StreamInfo> {
  const res = await fetch(`${controlUrl}/__aimock/streams/${id}/release`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { stream: StreamInfo }).stream;
}

/**
 * The shared flow: hold after exactly 1 notification, step one frame, then
 * release the rest; the bytes equal the unheld call's.
 */
async function holdStepRelease(
  mcpUrl: string,
  controlUrl: string,
  journaled = true,
): Promise<void> {
  const sessionId = await session(mcpUrl);
  const stream = await callTool(mcpUrl, sessionId, "held");
  expect(stream.status).toBe(200);
  expect(stream.headers["content-type"]).toBe("text/event-stream");

  const held = await heldStream(controlUrl);
  await stream.waitFor((t) => notificationsIn(t) === 1);
  await settle();
  expect(notificationsIn(stream.text())).toBe(1);
  expect(hasResult(stream.text())).toBe(false);
  expect(stream.ended()).toBe(false);
  expect(held).toMatchObject({
    surface: "mcp",
    testId: TEST_ID,
    method: "POST",
    state: "held",
    framesSent: 1,
    totalFrames: 3,
    holdCount: 1,
    journalId: null,
  });

  const stepped = await release(controlUrl, held.id, { frames: 1 });
  expect(stepped.state).toBe("streaming");
  await stream.waitFor((t) => notificationsIn(t) === 2);
  const again = await heldStream(controlUrl);
  expect(again).toMatchObject({ id: held.id, framesSent: 2, holdCount: 2 });
  await settle();
  expect(notificationsIn(stream.text())).toBe(2);
  expect(hasResult(stream.text())).toBe(false);

  await release(controlUrl, held.id, { all: true });
  const body = await stream.done;
  expect(stream.ended()).toBe(true);
  expect(notificationsIn(body)).toBe(3);
  expect(hasResult(body)).toBe(true);

  const free = await callTool(mcpUrl, sessionId, "free");
  expect(body).toBe(await free.done);

  const res = await fetch(`${controlUrl}/__aimock/streams?id=${held.id}`);
  const { streams } = (await res.json()) as { streams: StreamInfo[] };
  expect(streams[0]).toMatchObject({ state: "completed", framesSent: 3 });
  // A standalone mock has no journal, so no journal id.
  expect(streams[0].journalId).toEqual(journaled ? expect.any(String) : null);
}

describe("MCP stream hold: standalone MCPMock", () => {
  it("receives exactly 1 notification, nothing more until release, then the same bytes", async () => {
    const { url } = await startStandalone();
    await holdStepRelease(url, url, false);
  });

  it("JS controls: waitForHeld and releaseStream on the standalone mock", async () => {
    const { mcp, url } = await startStandalone();
    const sessionId = await session(url);
    const stream = await callTool(url, sessionId, "held");
    const held = await mcp.waitForHeld({ surface: "mcp" });
    expect(mcp.streams({ state: "held" })).toHaveLength(1);
    mcp.releaseStream(held.id, { all: true });
    const body = await stream.done;
    expect(notificationsIn(body)).toBe(3);
    expect(hasResult(body)).toBe(true);
  });

  it("M2a: hold with no notifications opens SSE and holds before the result", async () => {
    const { url } = await startStandalone();
    const sessionId = await session(url);
    const stream = await callTool(url, sessionId, "held_bare");
    expect(stream.headers["content-type"]).toBe("text/event-stream");
    const held = await heldStream(url);
    expect(held).toMatchObject({ framesSent: 0, totalFrames: 0 });
    await settle();
    expect(stream.text()).toBe("");
    expect(stream.ended()).toBe(false);
    await release(url, held.id, { frames: 1 });
    const body = await stream.done;
    expect(sseData(body)).toHaveLength(1);
    expect(hasResult(body)).toBe(true);
  });

  it("rejects a hold on a plain JSON answer (Accept without text/event-stream)", async () => {
    const { mcp, url } = await startStandalone();
    const sessionId = await session(url);
    const stream = await callTool(url, sessionId, "held", "application/json");
    const body = JSON.parse(await stream.done) as {
      id: unknown;
      error?: { code: number; message: string };
      result?: unknown;
    };
    expect(body.id).toBe(7);
    expect(body.result).toBeUndefined();
    expect(body.error?.message).toBe("aimock: fixture has hold, but this request is not streamed");
    expect(mcp.streams()).toEqual([]);
  });

  it("M2c: a held call in a batch gets a JSON-RPC error; the other message is answered", async () => {
    const { mcp, url } = await startStandalone();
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
    const answers = (await res.json()) as Array<{
      id: number;
      error?: { message: string };
      result?: unknown;
    }>;
    const byId = new Map(answers.map((a) => [a.id, a]));
    expect(byId.get(1)?.error?.message).toBe(
      "aimock: fixture has hold, but a batched tools/call is not streamed",
    );
    expect(byId.get(2)?.result).toMatchObject({ content: [{ type: "text", text: "other" }] });
    expect(mcp.streams()).toEqual([]);
  });

  it("M2b: hold together with error is a load error record-replay/fa-hold", () => {
    const mcp = new MCPMock();
    const bad = {
      scope: "shared",
      tools: [{ name: "t", calls: [{ anyArgs: true, error: "boom", hold: { afterFrames: 0 } }] }],
    };
    expect(() => mcp.loadFakes(bad)).toThrow(McpFakesAddError);
    expect(() => mcp.loadFakes(bad)).toThrow(
      /record-replay\/fa-hold.*an error answer is not streamed/,
    );
    const invalid = {
      scope: "shared",
      tools: [{ name: "t", calls: [{ anyArgs: true, result: "x", hold: { afterFrames: -1 } }] }],
    };
    expect(() => mcp.loadFakes(invalid)).toThrow(
      /record-replay\/fa-hold.*hold\.afterFrames must be an integer >= 0/,
    );
  });

  it("client disconnect while held journals the call interrupted (client aborted)", async () => {
    const llm = await startLLMock();
    const mcp = new MCPMock();
    mcp.loadFakes(block());
    llm.mount("/mcp", mcp);
    const mcpUrl = `${llm.url}/mcp`;
    const sessionId = await session(mcpUrl);
    const stream = await callTool(mcpUrl, sessionId, "held");
    const held = await heldStream(llm.url);
    stream.destroy();
    await expect.poll(() => llm.streams({ id: held.id })[0]?.state).toBe("interrupted");
    expect(llm.streams({ id: held.id })[0].interruptReason).toBe("client aborted");
    await expect
      .poll(() => interruptedEntry(llm.getRequests())?.response.interruptReason)
      .toBe("client aborted");
  });

  it("timeoutMs: 50 ends the hold with hold timeout", async () => {
    const { mcp, url } = await startStandalone(block({ afterFrames: 1, timeoutMs: 50 }));
    const sessionId = await session(url);
    const stream = await callTool(url, sessionId, "held");
    await stream.done;
    expect(stream.ended()).toBe(false);
    // The client can see the close before the server marks the stream
    // finished, so wait for the state instead of reading it once.
    await expect.poll(() => mcp.streams()[0]?.state).toBe("interrupted");
    expect(mcp.streams()[0]).toMatchObject({
      state: "interrupted",
      interruptReason: "hold timeout",
    });
  });

  it("after a 500 ms hold the next gap matches the recorded gap", async () => {
    const timed = {
      scope: "shared",
      tools: [
        {
          name: "held",
          calls: [
            {
              anyArgs: true,
              result: "done",
              notifications: [progress(1, 0), progress(2, 100), progress(3, 200)],
              hold: { afterFrames: 1 },
            },
          ],
        },
      ],
    };
    const { url } = await startStandalone(timed);
    const sessionId = await session(url);
    const stream = await callTool(url, sessionId, "held");
    const held = await heldStream(url);
    await settle(500);
    const releasedAt = Date.now();
    await release(url, held.id, { all: true });
    await stream.waitFor((t) => notificationsIn(t) === 2, 2000);
    const second = Date.now();
    await stream.waitFor((t) => notificationsIn(t) === 3, 2000);
    const third = Date.now();
    // Spec 5.3: the held frame paid its delay before the gate, so it is written at
    // once; the next gap is the recorded 100 ms, not a burst (arrivedAt shift).
    expect(second - releasedAt).toBeLessThan(50);
    expect(Math.abs(third - second - 100)).toBeLessThanOrEqual(20);
    await stream.done;
  });
});

function interruptedEntry(entries: unknown[]): JournalEntry | undefined {
  return (entries as JournalEntry[]).find((e) => e.response.interrupted === true);
}

describe("MCP stream hold: MCPMock mounted on LLMock", () => {
  it("holds after exactly 1 notification, controlled through LLMock's /__aimock/streams", async () => {
    const mcp = new MCPMock();
    mcp.loadFakes(block());
    const llm = await startLLMock(mcp);
    await holdStepRelease(`${llm.url}/mcp`, llm.url);
    expect(llm.holdRegistry()).toBe(mcp.holdRegistry());
  });
});

describe("MCP stream hold: MCPMock auto-mounted after start()", () => {
  it("POST /__aimock/fixtures mcpFakes with hold: held and listed on LLMock's /__aimock/streams", async () => {
    const llm = await startLLMock();
    const added = await fetch(`${llm.url}/__aimock/fixtures`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mcpFakes: block() }),
    });
    expect(added.status).toBe(200);
    await holdStepRelease(`${llm.url}/mcp`, llm.url);
  });

  it("LLMock.loadFixtureFile (file fakes) with hold: held and listed on LLMock's /__aimock/streams", async () => {
    const llm = await startLLMock();
    const dir = mkdtempSync(join(tmpdir(), "aimock-hold-mcp-"));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "fakes.json");
    writeFileSync(file, JSON.stringify({ mcpFakes: block() }));
    llm.loadFixtureFile(file);
    const sessionId = await session(`${llm.url}/mcp`);
    const stream = await callTool(`${llm.url}/mcp`, sessionId, "held");
    const held = await heldStream(llm.url, `?testId=${TEST_ID}`);
    expect(held.surface).toBe("mcp");
    await release(llm.url, held.id, { all: true });
    expect(hasResult(await stream.done)).toBe(true);
  });
});

describe("MCP stream hold: MCPMock in record mode", () => {
  /** A recording mock in front of a real upstream MCPMock, with the hold fakes loaded. */
  async function startRecording(): Promise<{ mcp: MCPMock; url: string }> {
    const upstream = new MCPMock();
    const upstreamUrl = await upstream.start();
    cleanups.push(() => upstream.stop());
    const dir = mkdtempSync(join(tmpdir(), "aimock-hold-mcp-rec-"));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const mcp = new MCPMock();
    mcp.loadFakes(block());
    mcp.enableRecording({ upstream: upstreamUrl, fixturePath: dir, proxyOnly: true });
    const url = await mcp.start();
    cleanups.push(() => mcp.stop());
    return { mcp, url };
  }

  it("a fake with hold is never answered unheld: it fails with a JSON-RPC error", async () => {
    const { mcp, url } = await startRecording();
    const sessionId = await session(url);
    const stream = await callTool(url, sessionId, "held");
    const body = await stream.done;
    expect(notificationsIn(body.startsWith("{") ? "" : body)).toBe(0);
    const answer = JSON.parse(body) as { id: unknown; error?: { code: number; message: string } };
    expect(answer.id).toBe(7);
    expect(answer.error).toEqual({
      code: -32000,
      message: "aimock: fixture has hold, but record mode does not hold streams",
    });
    expect(mcp.streams()).toEqual([]);
  });

  it("a fake without hold answers exactly as in replay", async () => {
    const { url } = await startRecording();
    const replay = await startStandalone();
    const recorded = await callTool(url, await session(url), "free");
    const replayed = await callTool(replay.url, await session(replay.url), "free");
    const body = await recorded.done;
    expect(notificationsIn(body)).toBe(3);
    expect(body).toBe(await replayed.done);
  });
});
