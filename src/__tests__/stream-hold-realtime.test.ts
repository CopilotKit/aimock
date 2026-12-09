import { afterEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";
import type { FixtureResponse, StreamInfo } from "../types.js";
import { connectWebSocket, type WSTestClient } from "./ws-test-client.js";
import { settle } from "./stream-hold-support.js";

// Stream hold on the OpenAI Realtime WebSocket: a real LLMock server and the
// repo's raw RFC 6455 test client, over each of the 7 hand-written loops.

let mock: LLMock | undefined;

afterEach(async () => {
  await mock?.stop();
  mock = undefined;
});

const MATCH = "realtime hold";
const TEST_ID = "rt-hold";
const DELTA_TYPES = new Set([
  "response.output_text.delta",
  "response.function_call_arguments.delta",
  "conversation.item.input_audio_transcription.delta",
]);

interface LoopCase {
  /** The loop the hold lands in (as named by the S0 `loop:*` goldens). */
  loop: string;
  response: FixtureResponse;
  /** A hold point inside that loop. */
  afterFrames: number;
  transcription?: boolean;
}

// chunkSize 4 throughout. Frame counts: "Checking now." = 4, '{"city":"SF"}'
// = 4, "Lead text." = 3, "{}" = 1, "Tail text." = 3.
const LOOPS: LoopCase[] = [
  {
    loop: "transcription-1133",
    response: { transcription: { text: "Live caption here" } },
    afterFrames: 2,
    transcription: true,
  },
  {
    loop: "text-1674",
    response: {
      content: "Checking now.",
      toolCalls: [{ name: "get_weather", arguments: '{"city":"SF"}', id: "call_fixed_1" }],
    },
    afterFrames: 1,
  },
  {
    loop: "args-1845",
    response: {
      content: "Checking now.",
      toolCalls: [{ name: "get_weather", arguments: '{"city":"SF"}', id: "call_fixed_1" }],
    },
    afterFrames: 5,
  },
  { loop: "text-2061", response: { content: "Hello world, held." }, afterFrames: 1 },
  {
    loop: "args-2273",
    response: {
      toolCalls: [{ name: "get_weather", arguments: '{"city":"NYC"}', id: "call_fixed_2" }],
    },
    afterFrames: 2,
  },
  {
    loop: "block-text-2518",
    response: {
      blocks: [
        { type: "text", text: "Lead text." },
        { type: "toolCall", name: "get_time", arguments: "{}", id: "call_fixed_3" },
        { type: "text", text: "Tail text." },
      ],
    },
    afterFrames: 1,
  },
  {
    loop: "block-args-2658",
    response: {
      blocks: [
        { type: "text", text: "Lead text." },
        { type: "toolCall", name: "get_time", arguments: "{}", id: "call_fixed_3" },
        { type: "text", text: "Tail text." },
      ],
    },
    afterFrames: 3,
  },
];

const completionType = (c: LoopCase): string =>
  c.transcription ? "conversation.item.input_audio_transcription.completed" : "response.done";

const types = (messages: string[]): string[] =>
  messages.map((m) => (JSON.parse(m) as { type: string }).type);

const deltas = (messages: string[]): number =>
  types(messages).filter((t) => DELTA_TYPES.has(t)).length;

/**
 * Realtime ids are minted per turn, and `session.expires_at` comes from the
 * clock (the only clock field the Realtime frames carry); everything else
 * must match.
 */
const normalize = (messages: string[]): string[] =>
  messages.map((m) =>
    m
      .replace(/"(resp|item|sess|event|call)_[A-Za-z0-9_-]{16}"/g, '"$1_X"')
      .replace(/"expires_at":\d+/g, '"expires_at":0'),
  );

async function waitUntil(
  ws: WSTestClient,
  predicate: (messages: string[]) => boolean,
  timeoutMs = 3000,
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const messages = ws.getMessages();
    if (predicate(messages)) return messages;
    if (Date.now() > deadline) {
      throw new Error(`waitUntil timed out; received: ${types(messages).join(", ")}`);
    }
    await settle(5);
  }
}

async function startMock(
  c: LoopCase,
  hold?: { afterFrames: number; timeoutMs?: number },
): Promise<LLMock> {
  const m = new LLMock({ port: 0 });
  m.addFixture({
    match: c.transcription ? { endpoint: "realtime-transcription" } : { userMessage: MATCH },
    response: c.response,
    chunkSize: 4,
    latency: 0,
    ...(hold !== undefined ? { hold } : {}),
  });
  await m.start();
  return m;
}

/** Open a socket and start one turn of `c`. Resolves once the turn is requested. */
async function startTurn(m: LLMock, c: LoopCase): Promise<WSTestClient> {
  if (c.transcription) {
    const ws = await connectWebSocket(
      m.url,
      `/v1/realtime?model=gpt-realtime&intent=transcription&testId=${TEST_ID}`,
    );
    await ws.waitForMessages(1);
    ws.send(
      JSON.stringify({
        type: "transcription_session.update",
        session: { input_audio_transcription: { model: "gpt-live-transcribe-2026-07-01" } },
      }),
    );
    await ws.waitForMessages(2);
    ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
    return ws;
  }
  const ws = await connectWebSocket(m.url, `/v1/realtime?testId=${TEST_ID}`);
  await ws.waitForMessages(1);
  ws.send(
    JSON.stringify({
      type: "conversation.item.create",
      item: { type: "message", role: "user", content: [{ type: "input_text", text: MATCH }] },
    }),
  );
  ws.send(JSON.stringify({ type: "response.create" }));
  return ws;
}

/** The messages of an unheld turn, up to and including its completion event. */
async function unheldTurn(c: LoopCase): Promise<string[]> {
  const m = await startMock(c);
  try {
    const ws = await startTurn(m, c);
    const messages = await waitUntil(ws, (ms) => types(ms).includes(completionType(c)));
    ws.close();
    return messages;
  } finally {
    await m.stop();
  }
}

describe("stream hold: OpenAI Realtime WS", () => {
  it("exactly 1 counted frame received, nothing more until release", async () => {
    const c = LOOPS[3];
    mock = await startMock(c, { afterFrames: 1 });
    const ws = await startTurn(mock, c);
    const held = await mock.waitForHeld({ timeoutMs: 2000 });
    await settle();
    expect(deltas(ws.getMessages())).toBe(1);
    expect(types(ws.getMessages())).not.toContain("response.done");
    expect(held).toMatchObject({ surface: "openai-realtime", testId: TEST_ID, framesSent: 1 });
    mock.releaseStream(held.id, { all: true });
    await waitUntil(ws, (ms) => types(ms).includes("response.done"));
    ws.close();
  });

  for (const c of LOOPS) {
    it(`${c.loop}: holds after ${c.afterFrames} frames, steps, releases like an unheld turn`, async () => {
      const reference = await unheldTurn(c);
      const total = deltas(reference);

      mock = await startMock(c, { afterFrames: c.afterFrames });
      const ws = await startTurn(mock, c);
      const held = await mock.waitForHeld({ timeoutMs: 2000 });
      await settle();

      // Exactly n counted frames, and no completion event.
      expect(deltas(ws.getMessages())).toBe(c.afterFrames);
      expect(types(ws.getMessages())).not.toContain(completionType(c));
      expect(held).toMatchObject({
        surface: "openai-realtime",
        testId: TEST_ID,
        state: "held",
        framesSent: c.afterFrames,
        totalFrames: total,
        holdCount: 1,
      });

      // Listed as held on the HTTP control route.
      const res = await fetch(`${mock.url}/__aimock/streams?testId=${TEST_ID}`);
      const { streams } = (await res.json()) as { streams: StreamInfo[] };
      expect(streams).toHaveLength(1);
      expect(streams[0]).toMatchObject({ id: held.id, state: "held", surface: "openai-realtime" });

      // Step one frame: exactly one more counted frame, then held again.
      mock.releaseStream(held.id, { frames: 1 });
      const again = await mock.waitForHeld({ id: held.id, timeoutMs: 2000 });
      await settle();
      expect(again.framesSent).toBe(c.afterFrames + 1);
      expect(again.holdCount).toBe(2);
      expect(deltas(ws.getMessages())).toBe(c.afterFrames + 1);
      expect(types(ws.getMessages())).not.toContain(completionType(c));

      // Release all: the turn completes exactly like an unheld one.
      mock.releaseStream(held.id, { all: true });
      const all = await waitUntil(ws, (ms) => types(ms).includes(completionType(c)));
      await settle();
      expect(normalize(ws.getMessages())).toEqual(normalize(reference));
      expect(normalize(all)).toEqual(normalize(reference));

      const [done] = mock.streams({ id: held.id });
      expect(done.state).toBe("completed");
      expect(done.framesSent).toBe(done.totalFrames);
      ws.close();
    });
  }

  for (const c of [LOOPS[0], LOOPS[1], LOOPS[3], LOOPS[4], LOOPS[5]]) {
    it(`${c.loop}: the clamp holds before ${completionType(c)}`, async () => {
      const reference = await unheldTurn(c);
      mock = await startMock(c, { afterFrames: 999 });
      const ws = await startTurn(mock, c);
      const held = await mock.waitForHeld({ timeoutMs: 2000 });
      await settle();
      expect(held.framesSent).toBe(held.totalFrames);
      expect(deltas(ws.getMessages())).toBe(held.totalFrames);
      // Everything but the completion event has been sent.
      expect(normalize(ws.getMessages())).toEqual(normalize(reference.slice(0, -1)));
      expect(types(ws.getMessages())).not.toContain(completionType(c));
      mock.releaseStream(held.id, { all: true });
      await waitUntil(ws, (ms) => types(ms).includes(completionType(c)));
      await settle();
      expect(normalize(ws.getMessages())).toEqual(normalize(reference));
      expect(mock.streams({ id: held.id })[0]).toMatchObject({ state: "completed", holdCount: 1 });
      ws.close();
    });
  }

  it("a later message on the connection waits behind a held turn", async () => {
    const c = LOOPS[3];
    mock = await startMock(c, { afterFrames: 1 });
    const ws = await startTurn(mock, c);
    const held = await mock.waitForHeld({ timeoutMs: 2000 });
    await settle();
    const before = ws.getMessages().length;
    ws.send(JSON.stringify({ type: "session.update", session: { instructions: "later" } }));
    await settle();
    expect(ws.getMessages()).toHaveLength(before);
    mock.releaseStream(held.id, { all: true });
    const after = await waitUntil(ws, (ms) => types(ms).includes("session.updated"));
    const order = types(after);
    expect(order.indexOf("response.done")).toBeLessThan(order.indexOf("session.updated"));
    ws.close();
  });

  it("a client close while held ends the hold as client aborted", async () => {
    const c = LOOPS[3];
    mock = await startMock(c, { afterFrames: 1 });
    const ws = await startTurn(mock, c);
    const held = await mock.waitForHeld({ timeoutMs: 2000 });
    ws.close();
    await waitUntilState(mock, held.id, "interrupted");
    expect(mock.streams({ id: held.id })[0].interruptReason).toBe("client aborted");
  });

  it("a hold timeout destroys the connection", async () => {
    const c = LOOPS[0];
    mock = await startMock(c, { afterFrames: 1, timeoutMs: 50 });
    const ws = await startTurn(mock, c);
    const held = await mock.waitForHeld({ timeoutMs: 2000 });
    await ws.waitForClose();
    await waitUntilState(mock, held.id, "interrupted");
    expect(mock.streams({ id: held.id })[0].interruptReason).toBe("hold timeout");
    expect(types(ws.getMessages())).not.toContain(completionType(c));
  });
});

async function waitUntilState(m: LLMock, id: string, state: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (m.streams({ id })[0]?.state !== state) {
    if (Date.now() > deadline) throw new Error(`stream ${id} never reached ${state}`);
    await settle(5);
  }
}
