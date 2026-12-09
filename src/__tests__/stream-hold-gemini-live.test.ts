import { afterEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";
import type { Fixture, FixtureResponse, StreamInfo } from "../types.js";
import { connectWebSocket, type WSTestClient } from "./ws-test-client.js";
import { settle } from "./stream-hold-support.js";

// Stream hold on the Gemini Live WebSocket: a real LLMock server and the
// repo's raw RFC 6455 test client. One case per hand-written send site.

const WS_PATH = "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const TEST_ID = "gl-t";

let mock: LLMock | undefined;

afterEach(async () => {
  await mock?.stop();
  mock = undefined;
});

interface SiteCase {
  /** The send site this case reaches (line numbers as of f993ea18). */
  site: string;
  response: FixtureResponse;
  misbehavior?: Fixture["misbehavior"];
  /** Where the hold point lands for this site. */
  afterFrames: number;
  /** Counted frames the turn sends. */
  totalFrames: number;
  /** Counted frames before the turnComplete completion frame. */
  preCompletionFrames: number;
}

const TOOL_A = { name: "get_weather", arguments: '{"city":"NYC"}', id: "call_a" };
const TOOL_B = { name: "get_time", arguments: '{"zone":"UTC"}', id: "call_b" };

// chunkSize 4: "Hello world!" is 3 text frames.
const SITES: SiteCase[] = [
  {
    site: "text :1130",
    response: { content: "Hello world!" },
    afterFrames: 1,
    totalFrames: 3,
    preCompletionFrames: 3,
  },
  {
    site: "tool call :1197",
    response: { toolCalls: [TOOL_A, TOOL_B] },
    afterFrames: 0,
    totalFrames: 1,
    preCompletionFrames: 1,
  },
  {
    site: "content+tool text :975",
    response: { content: "Hello world!", toolCalls: [TOOL_A] },
    afterFrames: 1,
    totalFrames: 4,
    preCompletionFrames: 4,
  },
  {
    site: "content+tool toolCall :1018",
    response: { content: "Hello world!", toolCalls: [TOOL_A] },
    afterFrames: 3,
    totalFrames: 4,
    preCompletionFrames: 4,
  },
  {
    site: "blocks toolCall :834",
    response: {
      blocks: [
        { type: "toolCall", ...TOOL_A },
        { type: "text", text: "Hello world!" },
      ],
    },
    afterFrames: 0,
    totalFrames: 4,
    preCompletionFrames: 4,
  },
  {
    site: "blocks text :890",
    response: {
      blocks: [
        { type: "toolCall", ...TOOL_A },
        { type: "text", text: "Hello world!" },
      ],
    },
    afterFrames: 2,
    totalFrames: 4,
    preCompletionFrames: 4,
  },
  {
    site: "misbehavior empty-response :644",
    response: { content: "Hello world!" },
    misbehavior: "empty-response",
    afterFrames: 0,
    totalFrames: 1,
    preCompletionFrames: 1,
  },
  {
    site: "misbehavior tool-args-invalid-json :644",
    response: { toolCalls: [TOOL_A, TOOL_B] },
    misbehavior: "tool-args-invalid-json",
    afterFrames: 0,
    totalFrames: 1,
    preCompletionFrames: 0,
  },
];

function addSite(m: LLMock, c: SiteCase, userMessage: string, hold?: number): void {
  m.addFixture({
    match: { userMessage },
    response: c.response,
    chunkSize: 4,
    ...(c.misbehavior !== undefined ? { misbehavior: c.misbehavior } : {}),
    ...(hold !== undefined ? { hold: { afterFrames: hold } } : {}),
  });
}

/** Misbehavior is opt-in; only the misbehavior cases turn it on. */
const newMock = (c: SiteCase): LLMock =>
  new LLMock({ port: 0, ...(c.misbehavior !== undefined ? { enableMisbehavior: true } : {}) });

/** The unheld turn: every counted frame, then turnComplete unless it is the last frame. */
const plainLength = (c: SiteCase): number =>
  c.totalFrames + (c.preCompletionFrames === c.totalFrames ? 1 : 0);

async function openSession(m: LLMock): Promise<WSTestClient> {
  const ws = await connectWebSocket(m.url, `${WS_PATH}?testId=${TEST_ID}`);
  ws.send(JSON.stringify({ setup: { model: "models/gemini-2.0-flash-live-001" } }));
  await ws.waitForMessages(1);
  return ws;
}

const userTurn = (text: string): string =>
  JSON.stringify({
    clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: true },
  });

/** Messages after `setupComplete`. */
const turnMessages = (ws: WSTestClient): string[] => ws.getMessages().slice(1);

const hasTurnComplete = (messages: string[]): boolean =>
  messages.some((m) => JSON.parse(m).serverContent?.turnComplete === true);

/** Collect one whole turn: everything up to and including the turnComplete message. */
async function collectTurn(ws: WSTestClient, offset: number): Promise<string[]> {
  for (let n = offset + 1; ; n++) {
    const msgs = await ws.waitForMessages(n);
    if (JSON.parse(msgs[n - 1]).serverContent?.turnComplete === true) return msgs.slice(offset);
  }
}

async function unheldTurn(m: LLMock): Promise<string[]> {
  const ws = await openSession(m);
  ws.send(userTurn("plain"));
  const turn = await collectTurn(ws, 1);
  ws.close();
  return turn;
}

/**
 * GET /__aimock/streams, scoped to this test id, over HTTP. It long-polls for
 * a held stream: without `state=held` the poll can answer while the record is
 * still `streaming`, before the turn reaches its hold point.
 */
async function listHttp(m: LLMock): Promise<StreamInfo[]> {
  const res = await fetch(`${m.url}/__aimock/streams?surface=gemini-live&state=held&waitMs=2000`, {
    headers: { "X-Test-Id": TEST_ID },
  });
  const body = (await res.json()) as { streams: StreamInfo[] };
  return body.streams;
}

describe("stream hold: Gemini Live WS", () => {
  it("exactly 1 counted frame received, nothing more until release", async () => {
    mock = new LLMock({ port: 0 });
    addSite(mock, SITES[0], "held", 1);
    await mock.start();
    const ws = await openSession(mock);
    ws.send(userTurn("held"));
    const held = await mock.waitForHeld({ timeoutMs: 2000 });
    await ws.waitForMessages(2);
    await settle();
    expect(turnMessages(ws)).toHaveLength(1);
    expect(hasTurnComplete(turnMessages(ws))).toBe(false);
    expect(held).toMatchObject({ surface: "gemini-live", testId: TEST_ID, framesSent: 1 });
    mock.releaseStream(held.id, { all: true });
    // The release resumes the turn: the rest of it arrives, up to turnComplete.
    const turn = await collectTurn(ws, 1);
    expect(hasTurnComplete(turn)).toBe(true);
    expect(turn).toHaveLength(plainLength(SITES[0]));
    await expect.poll(() => mock?.streams({ id: held.id })[0]?.state).toBe("completed");
    ws.close();
  });

  for (const c of SITES) {
    it(`${c.site}: holds after ${c.afterFrames}, steps 1, releases all like an unheld turn`, async () => {
      mock = newMock(c);
      addSite(mock, c, "held", c.afterFrames);
      addSite(mock, c, "plain");
      await mock.start();
      const plain = await unheldTurn(mock);
      expect(plain).toHaveLength(plainLength(c));

      const ws = await openSession(mock);
      ws.send(userTurn("held"));
      const [listed] = await listHttp(mock);
      expect(listed).toMatchObject({
        surface: "gemini-live",
        testId: TEST_ID,
        state: "held",
        framesSent: c.afterFrames,
        totalFrames: c.totalFrames,
        holdCount: 1,
      });
      await settle();
      expect(turnMessages(ws)).toHaveLength(c.afterFrames);
      expect(hasTurnComplete(turnMessages(ws))).toBe(false);

      // Step one frame (it may be the completion frame at the clamp).
      mock.releaseStream(listed.id, { frames: 1 });
      if (c.afterFrames + 1 <= c.preCompletionFrames) {
        const again = await mock.waitForHeld({ id: listed.id, timeoutMs: 2000 });
        expect(again.framesSent).toBe(c.afterFrames + 1);
        expect(again.holdCount).toBe(2);
        await settle();
        expect(turnMessages(ws)).toHaveLength(c.afterFrames + 1);
        expect(hasTurnComplete(turnMessages(ws))).toBe(false);
        mock.releaseStream(listed.id, { all: true });
      }

      const all = await collectTurn(ws, 1);
      expect(all).toEqual(plain);
      await settle(20);
      const [done] = mock.streams({ id: listed.id });
      expect(done.state).toBe("completed");
      expect(done.framesSent).toBe(done.totalFrames);
      ws.close();
    });

    it(`${c.site}: holds before turnComplete at the clamp`, async () => {
      mock = newMock(c);
      addSite(mock, c, "held", 999);
      addSite(mock, c, "plain");
      await mock.start();
      const plain = await unheldTurn(mock);
      expect(plain).toHaveLength(plainLength(c));

      const ws = await openSession(mock);
      ws.send(userTurn("held"));
      const held = await mock.waitForHeld({ timeoutMs: 2000 });
      expect(held.framesSent).toBe(c.preCompletionFrames);
      await settle();
      expect(turnMessages(ws)).toHaveLength(c.preCompletionFrames);
      expect(hasTurnComplete(turnMessages(ws))).toBe(false);

      // Stepping at the clamp sends the completion frame and never re-holds.
      mock.releaseStream(held.id, { frames: 1 });
      const all = await collectTurn(ws, 1);
      expect(all).toEqual(plain);
      await settle(20);
      const [done] = mock.streams({ id: held.id });
      expect(done).toMatchObject({ state: "completed", holdCount: 1 });
      expect(done.framesSent).toBe(done.totalFrames);
      ws.close();
    });
  }

  it("a second message on the connection waits behind a held turn", async () => {
    mock = new LLMock({ port: 0 });
    addSite(mock, SITES[0], "held", 1);
    addSite(mock, SITES[0], "plain");
    await mock.start();
    const ws = await openSession(mock);
    ws.send(userTurn("held"));
    const held = await mock.waitForHeld({ timeoutMs: 2000 });
    ws.send(userTurn("plain"));
    await settle();
    expect(turnMessages(ws)).toHaveLength(1);
    mock.releaseStream(held.id, { all: true });
    const first = await collectTurn(ws, 1);
    const second = await collectTurn(ws, 1 + first.length);
    expect(first).toEqual(second);
    ws.close();
  });
});

// Spec 5.6: a hold is never ignored. The audio branch and the empty-text
// branch send their reply without counted frames, so a held fixture there
// fails loudly through the generic error path and registers nothing. A
// static audio reply is already rejected when the fixture is added; a
// factory that returns audio, and empty text, reach the runtime check.
describe("stream hold: Gemini Live WS replies that cannot be held", () => {
  it("audio: a static held fixture is rejected when it is added", () => {
    const m = new LLMock({ port: 0 });
    expect(() =>
      m.addFixture({
        match: { userMessage: "held" },
        response: { audio: "QUJD", format: "pcm", content: "Spoken." },
        hold: { afterFrames: 1 },
      }),
    ).toThrow("hold is not supported on a audio response: it cannot stream");
    expect(m.getFixtures()).toEqual([]);
  });

  const NOT_HELD: {
    path: string;
    response: FixtureResponse;
    /** Serve the held reply from a factory, which add time cannot check. */
    factory: boolean;
    /** The error the held turn gets. */
    error: string;
    unheld: string[];
  }[] = [
    {
      path: "audio",
      response: { audio: "QUJD", format: "pcm", content: "Spoken." },
      factory: true,
      error:
        "aimock: fixture has hold, but its response factory returned a reply that cannot stream (audio)",
      unheld: [
        JSON.stringify({
          serverContent: {
            modelTurn: {
              parts: [{ inlineData: { mimeType: "audio/pcm", data: "QUJD" } }, { text: "Spoken." }],
            },
            turnComplete: true,
          },
        }),
      ],
    },
    {
      path: "empty text",
      response: { content: "" },
      factory: false,
      error: "aimock: fixture has hold, but this reply is not streamed",
      unheld: [
        JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: "" }] } } }),
        JSON.stringify({ serverContent: { turnComplete: true } }),
      ],
    },
  ];

  for (const c of NOT_HELD) {
    const held = c.factory ? "a held factory fixture" : "a held fixture";
    it(`${c.path}: ${held} gets the error, and nothing is registered`, async () => {
      mock = new LLMock({ port: 0 });
      mock.addFixture({
        match: { userMessage: "held" },
        response: c.factory ? () => c.response : c.response,
        hold: { afterFrames: 1 },
      });
      await mock.start();
      const ws = await openSession(mock);
      ws.send(userTurn("held"));
      const [message] = (await ws.waitForMessages(2)).slice(1);
      await settle();
      expect(turnMessages(ws)).toHaveLength(1);
      expect(JSON.parse(message)).toEqual({
        error: {
          code: 13,
          message: c.error,
          status: "INTERNAL",
        },
      });
      expect(mock.streams()).toEqual([]);
      ws.close();
    });

    it(`${c.path}: without hold, the reply is unchanged`, async () => {
      mock = new LLMock({ port: 0 });
      mock.addFixture({ match: { userMessage: "plain" }, response: c.response });
      await mock.start();
      const ws = await openSession(mock);
      ws.send(userTurn("plain"));
      const turn = await collectTurn(ws, 1);
      await settle();
      expect(turn).toEqual(c.unheld);
      expect(turnMessages(ws)).toEqual(c.unheld);
      ws.close();
    });
  }
});
