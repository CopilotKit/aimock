import { afterEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";
import type { LiveBinding, LiveEntry, LiveObject, LiveTranscript } from "../live-types.js";
import { connectWebSocket, type WSTestClient } from "./ws-test-client.js";
import { settle } from "./stream-hold-support.js";

// Stream hold on the OpenAI live-session replay: a real LLMock server and the
// repo's raw RFC 6455 test client, replaying an authored live transcript.

let mock: LLMock | undefined;
const clients: WSTestClient[] = [];

afterEach(async () => {
  for (const ws of clients.splice(0)) ws.destroy();
  await mock?.stop();
  mock = undefined;
});

const CONFIG = {
  model: "gpt-live-1",
  audio: { format: { type: "audio/pcm", rate: 24000 } },
  delegation: { type: "client" },
};
const SESSION = { id: "session-0", expires_at: 1789676841, status: "active", input: [] };

/**
 * An authored client-mode transcript: `session.start` → `session.started`,
 * one `session.input_transcript.delta` per entry of `deltaAtMs`, then the
 * client's `session.close` → the terminal `session.closed`.
 */
function transcript(deltaAtMs: number[]): LiveTranscript {
  const entries: LiveEntry[] = [];
  const bindings: LiveBinding[] = [];
  const define = (entry: number, pointer: string, name: string, owner: "client" | "server") =>
    bindings.push({ entry, pointer, name, action: "define", owner });
  const reference = (entry: number, pointer: string, name: string, owner: "client" | "server") =>
    bindings.push({ entry, pointer, name, action: "reference", owner });

  entries.push({
    direction: "client",
    atMs: 0,
    event: { type: "session.start", event_id: "client-event-0", session: CONFIG },
  });
  define(0, "/event_id", "client-event:0", "client");
  entries.push({
    direction: "server",
    atMs: 0,
    barrier: { command: 1, audioBytes: 0 },
    event: {
      type: "session.started",
      event_id: "server-event-0",
      client_event_id: "client-event-0",
      session: { ...CONFIG, ...SESSION },
    },
  });
  define(1, "/event_id", "server-event:0", "server");
  reference(1, "/client_event_id", "client-event:0", "client");
  define(1, "/session/id", "session:0", "server");
  deltaAtMs.forEach((atMs, i) => {
    entries.push({
      direction: "server",
      atMs,
      barrier: { command: 1, audioBytes: 0 },
      event: {
        type: "session.input_transcript.delta",
        start_ms: i * 100,
        end_ms: i * 100 + 100,
        delta: ` word${i}`,
        event_id: `server-event-${i + 1}`,
      },
    });
    define(entries.length - 1, "/event_id", `server-event:${i + 1}`, "server");
  });
  const last = deltaAtMs.at(-1) ?? 0;
  entries.push({
    direction: "client",
    atMs: last + 1,
    event: { type: "session.close", event_id: "client-event-1" },
  });
  define(entries.length - 1, "/event_id", "client-event:1", "client");
  entries.push({
    direction: "server",
    atMs: last + 2,
    barrier: { command: 2, audioBytes: 0 },
    event: {
      type: "session.closed",
      event_id: "server-event-closed",
      client_event_id: "client-event-1",
      reason: "close_requested",
      session: { ...CONFIG, ...SESSION },
      usage: { seconds: 1 },
    },
  });
  const terminal = entries.length - 1;
  define(terminal, "/event_id", "server-event:closed", "server");
  reference(terminal, "/client_event_id", "client-event:1", "client");
  reference(terminal, "/session/id", "session:0", "server");
  return {
    version: 1,
    model: "gpt-live-1",
    mode: "client",
    audio: { encoding: "pcm16le", sampleRateHz: 24000, channels: 1 },
    configuration: CONFIG,
    entries,
    bindings,
    capture: { source: "authored", complete: true, terminalEntry: terminal },
  };
}

const start = (id = "c-start") =>
  JSON.stringify({ type: "session.start", event_id: id, session: CONFIG });
const close = (id = "c-close") => JSON.stringify({ type: "session.close", event_id: id });
const types = (messages: string[]): string[] =>
  messages.map((m) => (JSON.parse(m) as LiveObject).type as string);
/** Minted identifiers differ per session; everything else must match. */
const normalize = (messages: string[]): string[] =>
  messages.map((m) => m.replace(/aimock-[0-9a-f-]{36}/g, "aimock-X"));

async function connect(testId?: string): Promise<WSTestClient> {
  const ws = await connectWebSocket(
    mock!.url,
    "/v1/live/sessions",
    testId ? { "x-test-id": testId } : undefined,
  );
  clients.push(ws);
  return ws;
}

/** Wait until the socket's close frame arrives, or `undefined` if it is still open. */
async function closeCode(ws: WSTestClient, timeoutMs: number): Promise<number | undefined> {
  try {
    return (await ws.waitForCloseFrame(timeoutMs)).code;
  } catch {
    return undefined;
  }
}

describe("stream hold: OpenAI live-session replay", () => {
  it("exactly 1 counted frame received, socket still open, listed as held", async () => {
    mock = new LLMock({ port: 0 });
    mock.on(
      { endpoint: "openai-live" },
      { live: transcript([0, 0, 0]), liveTiming: "immediate" },
      { hold: { afterFrames: 1 } },
    );
    await mock.start();
    const ws = await connect("live-t");
    ws.send(start());

    const held = await mock.waitForHeld({ timeoutMs: 2000 });
    await ws.waitForMessages(1, 1000);
    await settle();
    expect(types(ws.getMessages())).toEqual(["session.started"]);
    expect(await closeCode(ws, 100)).toBeUndefined();
    expect(held).toMatchObject({
      surface: "openai-live",
      testId: "live-t",
      method: "WS",
      path: "/v1/live/sessions",
      state: "held",
      framesSent: 1,
      totalFrames: 4,
      holdCount: 1,
    });
    expect(held.journalId).toBe(mock.getRequests()[0].id);
    expect(mock.streams({ surface: "openai-live", state: "held" })).toEqual([held]);
    mock.releaseStream(held.id, { all: true });
  });

  it("release {frames:1} sends exactly one more frame, then holds again", async () => {
    mock = new LLMock({ port: 0 });
    mock.on(
      { endpoint: "openai-live" },
      { live: transcript([0, 0, 0]), liveTiming: "immediate" },
      { hold: { afterFrames: 2 } },
    );
    await mock.start();
    const ws = await connect();
    ws.send(start());
    const held = await mock.waitForHeld({ timeoutMs: 2000 });
    await ws.waitForMessages(2, 1000);
    await settle();
    expect(ws.getMessages()).toHaveLength(2);

    mock.releaseStream(held.id, { frames: 1 });
    const again = await mock.waitForHeld({ id: held.id, timeoutMs: 2000 });
    expect(again).toMatchObject({ state: "held", framesSent: 3, holdCount: 2 });
    await ws.waitForMessages(3, 1000);
    await settle();
    expect(types(ws.getMessages())).toEqual([
      "session.started",
      "session.input_transcript.delta",
      "session.input_transcript.delta",
    ]);
    expect(await closeCode(ws, 100)).toBeUndefined();
    mock.releaseStream(held.id, { all: true });
  });

  it("release {all:true} replays the rest and closes, with the frames of an unheld replay", async () => {
    const live = transcript([0, 0, 0]);
    // The unheld replay, on its own server.
    mock = new LLMock({ port: 0 });
    mock.on({ endpoint: "openai-live" }, { live, liveTiming: "immediate" });
    await mock.start();
    const plain = await connect();
    plain.send(start());
    await plain.waitForMessages(4, 1000);
    plain.send(close());
    expect(await closeCode(plain, 1000)).toBe(1000);
    const plainMessages = plain.getMessages();
    await mock.stop();

    mock = new LLMock({ port: 0 });
    mock.on(
      { endpoint: "openai-live" },
      { live, liveTiming: "immediate" },
      { hold: { afterFrames: 1 } },
    );
    await mock.start();
    const ws = await connect();
    ws.send(start());
    const held = await mock.waitForHeld({ timeoutMs: 2000 });
    await ws.waitForMessages(1, 1000);
    mock.releaseStream(held.id, { all: true });
    await ws.waitForMessages(4, 1000);
    ws.send(close());
    expect(await closeCode(ws, 1000)).toBe(1000);
    expect(normalize(ws.getMessages())).toEqual(normalize(plainMessages));
    expect(types(ws.getMessages())).toEqual([
      "session.started",
      "session.input_transcript.delta",
      "session.input_transcript.delta",
      "session.input_transcript.delta",
      "session.closed",
    ]);
    expect(mock.streams({ id: held.id })[0]).toMatchObject({
      state: "completed",
      framesSent: 4,
    });
  });

  it("clamp: holds after the last event, before the replay closes; release closes", async () => {
    mock = new LLMock({ port: 0 });
    mock.on(
      { endpoint: "openai-live" },
      { live: transcript([0, 0]), liveTiming: "immediate" },
      { hold: { afterFrames: 99 } },
    );
    await mock.start();
    const ws = await connect();
    ws.send(start());
    await ws.waitForMessages(3, 1000);
    ws.send(close());
    const held = await mock.waitForHeld({ timeoutMs: 2000 });
    expect(held).toMatchObject({ framesSent: 3, totalFrames: 3, holdCount: 1 });
    await settle();
    expect(types(ws.getMessages())).not.toContain("session.closed");
    expect(await closeCode(ws, 100)).toBeUndefined();

    mock.releaseStream(held.id, { frames: 1 });
    expect(await closeCode(ws, 1000)).toBe(1000);
    expect(types(ws.getMessages()).at(-1)).toBe("session.closed");
    expect(mock.streams({ id: held.id })[0]).toMatchObject({ state: "completed", holdCount: 1 });
  });

  it("schedule shift: timing after release is relative to the release", async () => {
    mock = new LLMock({ port: 0 });
    // Deltas at 100, 400 and 700 ms. The hold sits before the second delta.
    mock.on(
      { endpoint: "openai-live" },
      { live: transcript([100, 400, 700]), liveTiming: "recorded" },
      { hold: { afterFrames: 2 } },
    );
    await mock.start();
    const ws = await connect();
    ws.send(start());
    const held = await mock.waitForHeld({ timeoutMs: 2000 });
    expect(held.framesSent).toBe(2);
    await settle(500);
    expect(ws.getMessages()).toHaveLength(2);

    // The hold sits at the second delta's due time (400 ms). After the release,
    // that delta is due at once, and the third one 300 ms later (700 - 400).
    // With an absolute schedule both would be overdue and arrive together.
    const released = Date.now();
    mock.releaseStream(held.id, { all: true });
    await ws.waitForMessages(3, 1000);
    const second = Date.now() - released;
    await ws.waitForMessages(4, 2000);
    const third = Date.now() - released;
    expect(second).toBeLessThan(200);
    // 200 ms of slack above the 300 ms gap for a loaded runner; a schedule
    // shifted by one more recorded gap (600 ms) still fails.
    expect(third).toBeGreaterThanOrEqual(260);
    expect(third).toBeLessThan(500);
  });

  it("a hold longer than the idle and mismatch deadlines does not fail the session", async () => {
    mock = new LLMock({
      port: 0,
      live: { idleTimeoutMs: 200, mismatchTimeoutMs: 200 },
    });
    mock.on(
      { endpoint: "openai-live" },
      { live: transcript([0, 0]), liveTiming: "immediate" },
      { hold: { afterFrames: 2 } },
    );
    await mock.start();
    const ws = await connect();
    ws.send(start());
    const held = await mock.waitForHeld({ timeoutMs: 2000 });
    expect(await closeCode(ws, 600)).toBeUndefined();
    mock.releaseStream(held.id, { all: true });
    await ws.waitForMessages(3, 1000);
    ws.send(close());
    expect(await closeCode(ws, 1000)).toBe(1000);
    expect(types(ws.getMessages())).not.toContain("aimock.error");
  });

  it("a hold timeout closes the session through the live fail path", async () => {
    mock = new LLMock({ port: 0 });
    mock.on(
      { endpoint: "openai-live" },
      { live: transcript([0, 0]), liveTiming: "immediate" },
      { hold: { afterFrames: 1, timeoutMs: 150 } },
    );
    await mock.start();
    const ws = await connect();
    ws.send(start());
    const held = await mock.waitForHeld({ timeoutMs: 2000 });
    expect(await closeCode(ws, 2000)).toBe(1008);
    const error = JSON.parse(ws.getMessages().at(-1)!) as LiveObject;
    expect(error).toMatchObject({ type: "aimock.error", error: { category: "timeout" } });
    expect(mock.streams({ id: held.id })[0]).toMatchObject({
      state: "interrupted",
      interruptReason: "hold timeout",
    });
  });
});
