import { afterEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";
import type { ToolCall } from "../types.js";
import type { LiveObject, LiveTranscript } from "../live-types.js";
import type { HoldRecord, HoldRegistration } from "../response/hold.js";
import { connectWebSocket, type WSTestClient } from "./ws-test-client.js";
import { settle } from "./stream-hold-support.js";

// Stream hold CR round 1, WebSocket fixes. Real LLMock servers and the
// repo's raw RFC 6455 test client.

let mock: LLMock | undefined;
const clients: WSTestClient[] = [];

afterEach(async () => {
  for (const ws of clients.splice(0)) ws.destroy();
  await mock?.stop();
  mock = undefined;
});

// ─── OpenAI live session ────────────────────────────────────────────────────

const CONFIG = {
  model: "gpt-live-1",
  audio: { format: { type: "audio/pcm", rate: 24000 } },
  delegation: { type: "client" },
};
const SESSION = { id: "session-0", expires_at: 1789676841, status: "active", input: [] };

/** `session.start` → `session.started`, one delta, then `session.close` → `session.closed`. */
const LIVE: LiveTranscript = {
  version: 1 as const,
  model: "gpt-live-1",
  mode: "client" as const,
  audio: { encoding: "pcm16le" as const, sampleRateHz: 24000 as const, channels: 1 as const },
  configuration: CONFIG,
  entries: [
    {
      direction: "client" as const,
      atMs: 0,
      event: { type: "session.start", event_id: "client-event-0", session: CONFIG },
    },
    {
      direction: "server" as const,
      atMs: 0,
      barrier: { command: 1, audioBytes: 0 },
      event: {
        type: "session.started",
        event_id: "server-event-0",
        client_event_id: "client-event-0",
        session: { ...CONFIG, ...SESSION },
      },
    },
    {
      direction: "server" as const,
      atMs: 0,
      barrier: { command: 1, audioBytes: 0 },
      event: {
        type: "session.input_transcript.delta",
        start_ms: 0,
        end_ms: 100,
        delta: " word0",
        event_id: "server-event-1",
      },
    },
    {
      direction: "client" as const,
      atMs: 1,
      event: { type: "session.close", event_id: "client-event-1" },
    },
    {
      direction: "server" as const,
      atMs: 2,
      barrier: { command: 2, audioBytes: 0 },
      event: {
        type: "session.closed",
        event_id: "server-event-closed",
        client_event_id: "client-event-1",
        reason: "close_requested",
        session: { ...CONFIG, ...SESSION },
        usage: { seconds: 1 },
      },
    },
  ],
  bindings: [
    {
      entry: 0,
      pointer: "/event_id",
      name: "client-event:0",
      action: "define" as const,
      owner: "client" as const,
    },
    {
      entry: 1,
      pointer: "/event_id",
      name: "server-event:0",
      action: "define" as const,
      owner: "server" as const,
    },
    {
      entry: 1,
      pointer: "/client_event_id",
      name: "client-event:0",
      action: "reference" as const,
      owner: "client" as const,
    },
    {
      entry: 1,
      pointer: "/session/id",
      name: "session:0",
      action: "define" as const,
      owner: "server" as const,
    },
    {
      entry: 2,
      pointer: "/event_id",
      name: "server-event:1",
      action: "define" as const,
      owner: "server" as const,
    },
    {
      entry: 3,
      pointer: "/event_id",
      name: "client-event:1",
      action: "define" as const,
      owner: "client" as const,
    },
    {
      entry: 4,
      pointer: "/event_id",
      name: "server-event:closed",
      action: "define" as const,
      owner: "server" as const,
    },
    {
      entry: 4,
      pointer: "/client_event_id",
      name: "client-event:1",
      action: "reference" as const,
      owner: "client" as const,
    },
    {
      entry: 4,
      pointer: "/session/id",
      name: "session:0",
      action: "reference" as const,
      owner: "server" as const,
    },
  ],
  capture: { source: "authored" as const, complete: true, terminalEntry: 4 },
};

async function heldLiveSession(m: LLMock): Promise<{ ws: WSTestClient; id: string }> {
  m.on(
    { endpoint: "openai-live" },
    { live: LIVE, liveTiming: "immediate" },
    { hold: { afterFrames: 1, timeoutMs: 600_000 } },
  );
  await m.start();
  const ws = await connectWebSocket(m.url, "/v1/live/sessions");
  clients.push(ws);
  ws.send(JSON.stringify({ type: "session.start", event_id: "c-start", session: CONFIG }));
  const held = await m.waitForHeld({ timeoutMs: 2000 });
  return { ws, id: held.id };
}

const liveTypes = (ws: WSTestClient): string[] =>
  ws.getMessages().map((m) => (JSON.parse(m) as LiveObject).type as string);

describe("OpenAI live session: a hold aborted by its registry", () => {
  it("is not reported to the client as a timeout", async () => {
    mock = new LLMock({ port: 0, logLevel: "silent" });
    const { ws, id } = await heldLiveSession(mock);

    // What a reset or shutdown does to every active record. The server
    // closes live sessions before it calls abortAll, so this drives the
    // abort path directly.
    mock.holdRegistry()!.abortAll();

    const frame = await ws.waitForCloseFrame(2000);
    const errors = ws
      .getMessages()
      .map((m) => JSON.parse(m) as LiveObject)
      .filter((m) => m.type === "aimock.error");
    expect(errors).toEqual([]);
    expect(frame.code).toBe(1001);
    expect(mock.streams({ id })[0]).toMatchObject({
      state: "interrupted",
      interruptReason: "hold aborted",
    });
  });

  it("a reset while held closes the session without a timeout error", async () => {
    mock = new LLMock({ port: 0, logLevel: "silent" });
    const { ws } = await heldLiveSession(mock);
    mock.reset();
    expect((await ws.waitForCloseFrame(2000)).code).toBe(1001);
    expect(liveTypes(ws)).not.toContain("aimock.error");
  });
});

// ─── Gemini Live ────────────────────────────────────────────────────────────

const GEMINI_PATH = "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

async function geminiTurn(m: LLMock, text: string): Promise<WSTestClient> {
  const ws = await connectWebSocket(m.url, GEMINI_PATH);
  clients.push(ws);
  ws.send(JSON.stringify({ setup: { model: "models/gemini-2.0-flash-live-001" } }));
  await ws.waitForMessages(1);
  ws.send(
    JSON.stringify({
      clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: true },
    }),
  );
  return ws;
}

describe("Gemini Live: a held reply that cannot stream", () => {
  it("journals the rejection with its error", async () => {
    mock = new LLMock({ port: 0, logLevel: "silent" });
    mock.addFixture({
      match: { userMessage: "held" },
      response: { content: "" },
      hold: { afterFrames: 1 },
    });
    await mock.start();
    const ws = await geminiTurn(mock, "held");
    const [, message] = await ws.waitForMessages(2);
    expect(JSON.parse(message).error).toMatchObject({ code: 13, status: "INTERNAL" });
    await settle();

    const entries = mock.getRequests();
    expect(entries).toHaveLength(1);
    expect(entries[0].response).toMatchObject({
      status: 500,
      error: "aimock: fixture has hold, but this reply is not streamed",
    });
    expect(mock.streams()).toEqual([]);
  });
});

/**
 * Throw at the first counted frame a held turn reports, after it registered.
 * Also report whether the turn disposed the lifecycle it registered with.
 */
function throwOnFirstFrame(m: LLMock): { disposed(): boolean } {
  const registry = m.holdRegistry()!;
  let thrown = false;
  let disposed = false;
  const register = registry.register.bind(registry);
  registry.register = (opts: HoldRegistration): HoldRecord => {
    const dispose = opts.lifecycle.dispose.bind(opts.lifecycle);
    opts.lifecycle.dispose = (): void => {
      disposed = true;
      dispose();
    };
    const record = register(opts);
    const gate = record.gate;
    const frameWritten = gate.frameWritten.bind(gate);
    gate.frameWritten = (): void => {
      if (!thrown) {
        thrown = true;
        throw new Error("boom mid-turn");
      }
      frameWritten();
    };
    return record;
  };
  return { disposed: () => disposed };
}

describe("Gemini Live: a held turn that throws mid-stream", () => {
  it("records a reason and disposes its lifecycle", async () => {
    mock = new LLMock({ port: 0, logLevel: "silent" });
    mock.addFixture({
      match: { userMessage: "throw" },
      response: { content: "Hello world!" },
      chunkSize: 4,
      latency: 0,
      hold: { afterFrames: 1, timeoutMs: 600_000 },
    });
    await mock.start();
    const injected = throwOnFirstFrame(mock);

    const ws = await geminiTurn(mock, "throw");
    await expect
      .poll(() => ws.getMessages().some((m) => m.includes("boom mid-turn")), { timeout: 3000 })
      .toBe(true);
    await settle(20);

    const [record] = mock.streams();
    expect(record.state).toBe("interrupted");
    expect(record.interruptReason).toBe("server error");
    const [entry] = mock.getRequests();
    expect(entry.response).toMatchObject({ interrupted: true, interruptReason: "server error" });
    expect(injected.disposed()).toBe(true);
  });
});

describe("Gemini Live: a turn with no hold that throws mid-stream", () => {
  it("journals as it did before stream hold changed the throw path", async () => {
    // The tool call's arguments throw once armed: after the first text frame
    // reached the client, so the turn throws mid-stream, with no hold.
    let armed = false;
    const toolCall = { name: "get_weather", id: "call_a" };
    Object.defineProperty(toolCall, "arguments", {
      enumerable: true,
      get: (): string => {
        if (armed) throw new Error("boom mid-turn");
        return '{"city":"NYC"}';
      },
    });
    mock = new LLMock({ port: 0, logLevel: "silent" });
    mock.addFixture({
      match: { userMessage: "throw" },
      response: { content: "Hello world!", toolCalls: [toolCall as ToolCall] },
      chunkSize: 4,
      latency: 50,
    });
    await mock.start();

    const ws = await geminiTurn(mock, "throw");
    await ws.waitForMessages(2);
    armed = true;
    await expect
      .poll(() => ws.getMessages().some((m) => m.includes("boom mid-turn")), { timeout: 3000 })
      .toBe(true);
    armed = false;
    await settle(20);

    const [entry] = mock.getRequests();
    expect(entry.response.status).toBe(200);
    expect(entry.response.error).toBeUndefined();
    expect(entry.response.interrupted).toBeUndefined();
    expect(entry.response.interruptReason).toBeUndefined();
    expect(mock.streams()).toEqual([]);
  });
});
