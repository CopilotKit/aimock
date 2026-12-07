import { afterEach, describe, expect, it } from "vitest";
import { A2AMock } from "../a2a-mock.js";
import type { A2AStreamEvent } from "../a2a-types.js";
import { LLMock } from "../llmock.js";
import { MCPMock } from "../mcp-mock.js";
import type { Fixture, FixtureHold, FixtureResponse, StreamFilter, StreamInfo } from "../types.js";
import type { HoldRecord, HoldRegistration } from "../response/hold.js";
import { connectWebSocket, type WSTestClient } from "./ws-test-client.js";
import { openStream, postJson, settle, sseData, type OpenStream } from "./stream-hold-support.js";

// Stream hold robustness: no leaks, no races, no hangs. Every case runs a
// real server (LLMock, A2AMock or MCPMock) and a real client. In each test
// the race and frame assertions run first, and the leak checks last:
//   - the registry reports no active record and no parked waiter, read
//     through the @internal getter as `mock.holdRegistry?.()?.debugCounts()`;
//   - after stop(), process.getActiveResourcesInfo() is back to the baseline
//     taken before the server started (no timers, sockets or servers left).

// ─── Shared shapes ──────────────────────────────────────────────────────────

interface DebugCounts {
  active: number;
  finished: number;
  waiters: number;
}

interface CountedRegistry {
  debugCounts(): DebugCounts;
  register(opts: HoldRegistration): HoldRecord;
}

/** What LLMock, A2AMock and MCPMock share for stream hold. */
interface HoldOwner {
  streams(filter?: StreamFilter): StreamInfo[];
  waitForHeld(filter?: StreamFilter & { timeoutMs?: number }): Promise<StreamInfo>;
  releaseStream(id: string, release: { frames: number } | { all: true }): StreamInfo;
  holdRegistry?(): CountedRegistry | undefined;
  reset(): unknown;
  stop(): Promise<void>;
}

/** One held delivery from the client side. */
interface HeldClient {
  /** Tear the connection down from the client. */
  disconnect(): void;
  /** Resolves when the connection ended or closed, for any reason. */
  done: Promise<void>;
}

/** A running server for one surface, with a hold on its one fixture. */
interface Harness {
  owner: HoldOwner;
  /** The base URL that serves `/__aimock/streams`. */
  controlUrl: string;
  /** Start one delivery of the held fixture. */
  open(): Promise<HeldClient>;
}

interface Surface {
  name: string;
  start(hold: FixtureHold): Promise<Harness>;
}

// ─── Cleanup ────────────────────────────────────────────────────────────────

let cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup().catch(() => {});
  cleanups = [];
});

/** Stop `owner` at the end of the test unless the test already stopped it. */
function track<T extends { stop(): Promise<void> }>(owner: T): T {
  cleanups.push(() => owner.stop());
  return owner;
}

// ─── Leak checks ────────────────────────────────────────────────────────────

const TRACKED_RESOURCES = ["Timeout", "TCPSocketWrap", "TCPServerWrap"];

function resourceCounts(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const type of TRACKED_RESOURCES) counts[type] = 0;
  for (const type of process.getActiveResourcesInfo()) {
    if (type in counts) counts[type]++;
  }
  return counts;
}

/** Take the baseline before any server starts. */
function resourceBaseline(): Record<string, number> {
  return resourceCounts();
}

/** Wait until every tracked resource count is back at or below the baseline. */
async function expectResourcesAtBaseline(baseline: Record<string, number>): Promise<void> {
  const deadline = Date.now() + 3000;
  let over: string[] = [];
  for (;;) {
    const now = resourceCounts();
    over = TRACKED_RESOURCES.filter((type) => now[type] > baseline[type]).map(
      (type) => `${type}: ${now[type]} > ${baseline[type]}`,
    );
    if (over.length === 0) return;
    if (Date.now() > deadline) break;
    await settle(20);
  }
  expect(over).toEqual([]);
}

function counts(owner: HoldOwner): DebugCounts | undefined {
  return owner.holdRegistry?.()?.debugCounts();
}

/** The registry has no active record and no parked waiter. */
async function expectNoActiveHolds(owner: HoldOwner): Promise<void> {
  await expect.poll(() => counts(owner)?.active, { timeout: 3000 }).toBe(0);
  expect(counts(owner)?.waiters).toBe(0);
}

/**
 * Record how each stream registered from now on finishes. A reset makes
 * LLMock forget its records, so the record cannot be read back afterwards;
 * the surface still calls `finish()` on the record it holds.
 */
function recordFinishes(owner: HoldOwner): Map<string, { state: string; reason?: string }> {
  const registry = owner.holdRegistry?.();
  if (registry === undefined) throw new Error("no hold registry: start the owner first");
  const finishes = new Map<string, { state: string; reason?: string }>();
  const register = registry.register.bind(registry);
  registry.register = (opts: HoldRegistration): HoldRecord => {
    const record = register(opts);
    const finish = record.finish.bind(record);
    record.finish = (state, reason): void => {
      if (!finishes.has(record.id)) finishes.set(record.id, { state, reason });
      finish(state, reason);
    };
    return record;
  };
  return finishes;
}

async function waitForState(owner: HoldOwner, id: string, states: string[]): Promise<StreamInfo> {
  const deadline = Date.now() + 3000;
  for (;;) {
    const [record] = owner.streams({ id });
    if (record !== undefined && states.includes(record.state)) return record;
    if (Date.now() > deadline) {
      throw new Error(`stream ${id} never reached ${states.join("|")}: ${JSON.stringify(record)}`);
    }
    await settle(5);
  }
}

// ─── HTTP control helpers ───────────────────────────────────────────────────

async function releaseHttp(
  controlUrl: string,
  id: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: { code?: string; stream?: StreamInfo } }> {
  const res = await fetch(`${controlUrl}/__aimock/streams/${id}/release`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  });
  return { status: res.status, json: (await res.json()) as { code?: string; stream?: StreamInfo } };
}

async function heldOver(
  controlUrl: string,
  headers: Record<string, string> = {},
): Promise<StreamInfo> {
  const res = await fetch(`${controlUrl}/__aimock/streams?state=held&waitMs=3000`, {
    headers,
    signal: AbortSignal.timeout(4000),
  });
  expect(res.status).toBe(200);
  const { streams } = (await res.json()) as { streams: StreamInfo[] };
  expect(streams).toHaveLength(1);
  return streams[0];
}

// ─── Surfaces ───────────────────────────────────────────────────────────────

const CHAT_REPLY: FixtureResponse = {
  content: "Hello world, this is held.",
  id: "chatcmpl-fixed",
  created: 1700000000,
  model: "gpt-4o",
};

const chatBody = (text: string) => ({
  model: "gpt-4o",
  stream: true,
  messages: [{ role: "user", content: text }],
});

function chatFixture(userMessage: string, extra: Partial<Fixture> = {}): Fixture {
  return { match: { userMessage }, response: CHAT_REPLY, chunkSize: 4, latency: 0, ...extra };
}

function httpClient(stream: OpenStream): HeldClient {
  return { disconnect: () => stream.destroy(), done: stream.done.then(() => undefined) };
}

const httpChat: Surface = {
  name: "HTTP chat SSE",
  async start(hold) {
    const m = track(new LLMock({ port: 0, logLevel: "silent" }));
    m.addFixture(chatFixture("held", { hold }));
    await m.start();
    return {
      owner: m,
      controlUrl: m.url,
      open: async () =>
        httpClient(await openStream(m.url, "/v1/chat/completions", chatBody("held"))),
    };
  },
};

const realtime: Surface = {
  name: "Realtime WS",
  async start(hold) {
    const m = track(new LLMock({ port: 0, logLevel: "silent" }));
    m.addFixture({
      match: { userMessage: "rt held" },
      response: { content: "Hello world, held." },
      chunkSize: 4,
      latency: 0,
      hold,
    });
    await m.start();
    return {
      owner: m,
      controlUrl: m.url,
      open: async () => {
        const ws = await connectWebSocket(m.url, "/v1/realtime");
        await ws.waitForMessages(1);
        ws.send(
          JSON.stringify({
            type: "conversation.item.create",
            item: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "rt held" }],
            },
          }),
        );
        ws.send(JSON.stringify({ type: "response.create" }));
        return { disconnect: () => ws.destroy(), done: ws.waitForClose() };
      },
    };
  },
};

const A2A_EVENTS: A2AStreamEvent[] = [
  { type: "status", state: "TASK_STATE_WORKING" },
  { type: "artifact", name: "draft", parts: [{ text: "First part." }] },
  { type: "artifact", name: "draft", parts: [{ text: " Second." }], append: true },
  { type: "status", state: "TASK_STATE_COMPLETED" },
];

function a2aRpc(text: string): unknown {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "SendStreamingMessage",
    params: { message: { messageId: "m-1", role: "ROLE_USER", parts: [{ text }] } },
  };
}

const a2a: Surface = {
  name: "A2A",
  async start(hold) {
    const mock = track(new A2AMock().registerAgent({ name: "agent" }));
    mock.onStreamingTask("agent", "go held", A2A_EVENTS, 0, { hold });
    const url = await mock.start();
    return {
      owner: mock,
      controlUrl: url,
      open: async () => httpClient(await openStream(`${url}/`, "", a2aRpc("go held"))),
    };
  },
};

const ACCEPT_BOTH = "application/json, text/event-stream";

function mcpFakes(hold: FixtureHold): unknown {
  const progress = (n: number) => ({
    atMs: 0,
    method: "notifications/progress",
    params: { progressToken: "recorded", progress: n, total: 3 },
  });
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
    ],
  };
}

async function mcpSession(mcpUrl: string): Promise<string> {
  const init = await fetch(mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: ACCEPT_BOTH },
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

const mcp: Surface = {
  name: "MCP",
  async start(hold) {
    const mock = track(new MCPMock());
    mock.loadFakes(mcpFakes(hold));
    const url = await mock.start();
    return {
      owner: mock,
      controlUrl: url,
      open: async () => {
        const sessionId = await mcpSession(url);
        const target = new URL(url);
        const stream = await openStream(
          target.origin,
          target.pathname,
          {
            jsonrpc: "2.0",
            id: 7,
            method: "tools/call",
            params: { name: "held", arguments: {}, _meta: { progressToken: "client-tok" } },
          },
          { accept: ACCEPT_BOTH, "mcp-session-id": sessionId },
        );
        return httpClient(stream);
      },
    };
  },
};

const SURFACES: Surface[] = [httpChat, realtime, a2a, mcp];

// ─── holdRegistry() contract ────────────────────────────────────────────────

interface Owned {
  name: string;
  create(): {
    owner: HoldOwner & { start(): Promise<string> };
    open(url: string): Promise<unknown>;
  };
}

const OWNED: Owned[] = [
  {
    name: "LLMock",
    create() {
      const m = new LLMock({ port: 0, logLevel: "silent" });
      m.addFixture(chatFixture("held", { hold: { afterFrames: 1, timeoutMs: 600_000 } }));
      return {
        owner: m,
        open: (url) => openStream(url, "/v1/chat/completions", chatBody("held")),
      };
    },
  },
  {
    name: "A2AMock",
    create() {
      const mock = new A2AMock().registerAgent({ name: "agent" });
      mock.onStreamingTask("agent", "go held", A2A_EVENTS, 0, {
        hold: { afterFrames: 1, timeoutMs: 600_000 },
      });
      return { owner: mock, open: (url) => openStream(`${url}/`, "", a2aRpc("go held")) };
    },
  },
  {
    name: "MCPMock",
    create() {
      const mock = new MCPMock();
      mock.loadFakes(mcpFakes({ afterFrames: 1, timeoutMs: 600_000 }));
      return {
        owner: mock,
        open: async (url) => {
          const sessionId = await mcpSession(url);
          const target = new URL(url);
          return openStream(
            target.origin,
            target.pathname,
            {
              jsonrpc: "2.0",
              id: 7,
              method: "tools/call",
              params: { name: "held", arguments: {}, _meta: { progressToken: "client-tok" } },
            },
            { accept: ACCEPT_BOTH, "mcp-session-id": sessionId },
          );
        },
      };
    },
  },
];

describe("holdRegistry() contract", () => {
  for (const kind of OWNED) {
    it(`${kind.name}: undefined before start, live while running, kept after stop, new after restart`, async () => {
      const { owner, open } = kind.create();
      expect(owner.holdRegistry?.()).toBeUndefined();

      const url = await owner.start();
      let running = true;
      cleanups.push(async () => {
        if (running) await owner.stop();
      });
      const live = owner.holdRegistry?.();
      expect(live).toBeDefined();
      await open(url);
      const held = await owner.waitForHeld({ timeoutMs: 3000 });
      expect(held.state).toBe("held");
      // The getter returns the registry the running server holds streams in.
      expect(owner.holdRegistry?.()).toBe(live);
      expect(live?.debugCounts().active).toBe(1);

      const t0 = Date.now();
      await owner.stop();
      running = false;
      expect(Date.now() - t0).toBeLessThan(1000);
      expect(owner.holdRegistry?.()).toBe(live);
      expect(owner.holdRegistry?.()?.debugCounts()).toMatchObject({ active: 0, waiters: 0 });

      await owner.start();
      running = true;
      const next = owner.holdRegistry?.();
      expect(next).toBeDefined();
      expect(next).not.toBe(live);
      expect(next?.debugCounts()).toMatchObject({ active: 0, waiters: 0 });
      await owner.stop();
      running = false;
    });
  }
});

// ─── Leak checks per ending, per surface ────────────────────────────────────

describe("no leaks after each way a hold ends", () => {
  for (const surface of SURFACES) {
    describe(surface.name, () => {
      it("client disconnect while held", async () => {
        const baseline = resourceBaseline();
        const h = await surface.start({ afterFrames: 1 });
        const client = await h.open();
        const held = await h.owner.waitForHeld({ timeoutMs: 3000 });
        client.disconnect();
        const ended = await waitForState(h.owner, held.id, ["interrupted"]);
        expect(ended.interruptReason).toBe("client aborted");
        await expectNoActiveHolds(h.owner);
        await h.owner.stop();
        expect(counts(h.owner)).toMatchObject({ active: 0, waiters: 0 });
        await expectResourcesAtBaseline(baseline);
      });

      it("reset while held", async () => {
        const baseline = resourceBaseline();
        const h = await surface.start({ afterFrames: 1, timeoutMs: 600_000 });
        const finishes = recordFinishes(h.owner);
        const client = await h.open();
        const held = await h.owner.waitForHeld({ timeoutMs: 3000 });
        h.owner.reset();
        await client.done;
        // Every surface: the stream ends interrupted with "hold aborted".
        await expect
          .poll(() => finishes.get(held.id), { timeout: 3000 })
          .toEqual({
            state: "interrupted",
            reason: "hold aborted",
          });
        // LLMock forgets its records on reset; a standalone mock keeps them.
        const [record] = h.owner.streams({ id: held.id });
        if (record !== undefined) {
          expect(record).toMatchObject({ state: "interrupted", interruptReason: "hold aborted" });
        }
        await expectNoActiveHolds(h.owner);
        await h.owner.stop();
        expect(counts(h.owner)).toMatchObject({ active: 0, waiters: 0 });
        await expectResourcesAtBaseline(baseline);
      });

      it("stop() while held resolves in under 1 s", async () => {
        const baseline = resourceBaseline();
        const h = await surface.start({ afterFrames: 1, timeoutMs: 600_000 });
        const client = await h.open();
        const held = await h.owner.waitForHeld({ timeoutMs: 3000 });
        const t0 = Date.now();
        await h.owner.stop();
        expect(Date.now() - t0).toBeLessThan(1000);
        await client.done;
        expect(h.owner.streams({ id: held.id })[0]).toMatchObject({
          state: "interrupted",
          interruptReason: "hold aborted",
        });
        expect(counts(h.owner)).toMatchObject({ active: 0, waiters: 0 });
        await expectResourcesAtBaseline(baseline);
      });

      it("hold timeout", async () => {
        const baseline = resourceBaseline();
        const h = await surface.start({ afterFrames: 1, timeoutMs: 50 });
        const client = await h.open();
        const held = await h.owner.waitForHeld({ timeoutMs: 3000 });
        await client.done;
        const ended = await waitForState(h.owner, held.id, ["interrupted"]);
        expect(ended.interruptReason).toBe("hold timeout");
        await expectNoActiveHolds(h.owner);
        await h.owner.stop();
        expect(counts(h.owner)).toMatchObject({ active: 0, waiters: 0 });
        await expectResourcesAtBaseline(baseline);
      });

      it("release all", async () => {
        const baseline = resourceBaseline();
        const h = await surface.start({ afterFrames: 1 });
        const client = await h.open();
        const held = await h.owner.waitForHeld({ timeoutMs: 3000 });
        expect(h.owner.releaseStream(held.id, { all: true }).state).toBe("streaming");
        const ended = await waitForState(h.owner, held.id, ["completed", "interrupted"]);
        expect(ended.state).toBe("completed");
        expect(ended.framesSent).toBe(ended.totalFrames);
        // WS sockets stay open after a turn; close from the client.
        client.disconnect();
        await client.done;
        await expectNoActiveHolds(h.owner);
        await h.owner.stop();
        expect(counts(h.owner)).toMatchObject({ active: 0, waiters: 0 });
        await expectResourcesAtBaseline(baseline);
      });

      it("a parked waitForHeld and waitMs long poll settle when the server stops", async () => {
        const baseline = resourceBaseline();
        const h = await surface.start({ afterFrames: 1 });
        const poll = fetch(`${h.controlUrl}/__aimock/streams?state=held&waitMs=30000`, {
          signal: AbortSignal.timeout(5000),
        }).then(async (res) => ({ status: res.status, body: await res.json() }));
        const waiting = h.owner.waitForHeld({ timeoutMs: 30_000 }).then(
          () => "resolved",
          (err: Error) => err.message,
        );
        await expect.poll(() => counts(h.owner)?.waiters, { timeout: 3000 }).toBe(2);

        const t0 = Date.now();
        await h.owner.stop();
        const [polled, waited] = await Promise.all([poll, waiting]);
        expect(Date.now() - t0).toBeLessThan(1000);
        expect(polled).toEqual({ status: 200, body: { streams: [] } });
        expect(waited).toMatch(/aborted by a reset or shutdown/);
        expect(counts(h.owner)).toMatchObject({ active: 0, waiters: 0 });
        await expectResourcesAtBaseline(baseline);
      });
    });
  }
});

// ─── Races ──────────────────────────────────────────────────────────────────

/** An LLMock serving CHAT_REPLY held under "held" and free under "free". */
async function chatServer(hold: FixtureHold, extra: Partial<Fixture> = {}): Promise<LLMock> {
  const m = track(new LLMock({ port: 0, logLevel: "silent" }));
  m.addFixture(chatFixture("held", { hold, ...extra }));
  m.addFixture(chatFixture("free", extra));
  await m.start();
  return m;
}

async function plainChat(m: LLMock): Promise<string> {
  const plain = await postJson(m.url, "/v1/chat/completions", chatBody("free"));
  expect(plain.status).toBe(200);
  return plain.body;
}

describe("races", () => {
  it("a release while the stream is streaming answers 409 not_held", async () => {
    const baseline = resourceBaseline();
    // A per-frame delay keeps the stream streaming between release and the next gate.
    const m = await chatServer({ afterFrames: 1 }, { latency: 150 });
    const plain = await plainChat(m);
    const stream = await openStream(m.url, "/v1/chat/completions", chatBody("held"));
    const held = await heldOver(m.url);

    const first = await releaseHttp(m.url, held.id, { frames: 1 });
    expect(first.status).toBe(200);
    const second = await releaseHttp(m.url, held.id, { frames: 1 });
    expect(second.status).toBe(409);
    expect(second.json.code).toBe("not_held");
    expect(second.json.stream?.state).toBe("streaming");
    expect(() => m.releaseStream(held.id, { all: true })).toThrow(
      expect.objectContaining({ code: "not_held" }),
    );

    const again = await m.waitForHeld({ id: held.id, timeoutMs: 3000 });
    expect(again).toMatchObject({ framesSent: 2, holdCount: 2 });
    expect((await releaseHttp(m.url, held.id, { all: true })).status).toBe(200);
    expect(await stream.done).toBe(plain);

    await expectNoActiveHolds(m);
    await m.stop();
    await expectResourcesAtBaseline(baseline);
  });

  it("two concurrent releases: each is 200 or 409, and frames match the 200s", async () => {
    const baseline = resourceBaseline();
    const m = await chatServer({ afterFrames: 1 });
    const plain = await plainChat(m);
    const stream = await openStream(m.url, "/v1/chat/completions", chatBody("held"));
    const held = await heldOver(m.url);

    const results = await Promise.all([
      releaseHttp(m.url, held.id, { frames: 1 }),
      releaseHttp(m.url, held.id, { frames: 1 }),
    ]);
    for (const r of results) {
      expect([200, 409]).toContain(r.status);
      if (r.status === 409) expect(r.json.code).toBe("not_held");
    }
    const ok = results.filter((r) => r.status === 200).length;
    expect(ok).toBeGreaterThanOrEqual(1);
    const again = await m.waitForHeld({ id: held.id, timeoutMs: 3000 });
    expect(again).toMatchObject({ framesSent: 1 + ok, holdCount: 1 + ok });
    await stream.waitFor((t) => sseData(t).length >= 1 + ok);
    await settle();
    expect(sseData(stream.text())).toHaveLength(1 + ok);

    // Two synchronous JS releases: the second sees the stream streaming.
    m.releaseStream(held.id, { frames: 1 });
    expect(() => m.releaseStream(held.id, { frames: 1 })).toThrow(
      expect.objectContaining({ code: "not_held" }),
    );
    const third = await m.waitForHeld({ id: held.id, timeoutMs: 3000 });
    expect(third.framesSent).toBe(2 + ok);

    m.releaseStream(held.id, { all: true });
    expect(await stream.done).toBe(plain);

    await expectNoActiveHolds(m);
    await m.stop();
    await expectResourcesAtBaseline(baseline);
  });

  it("a client disconnect at the same moment as a release ends cleanly", async () => {
    const baseline = resourceBaseline();
    const m = await chatServer({ afterFrames: 1 });
    for (const order of [
      "disconnect-first",
      "release-first",
      "disconnect-first",
      "release-first",
    ]) {
      const stream = await openStream(m.url, "/v1/chat/completions", chatBody("held"));
      const held = await m.waitForHeld({ timeoutMs: 3000 });
      if (order === "disconnect-first") {
        stream.destroy();
        expect(m.releaseStream(held.id, { all: true }).state).toBe("streaming");
      } else {
        expect(m.releaseStream(held.id, { all: true }).state).toBe("streaming");
        stream.destroy();
      }
      await stream.done;
      const ended = await waitForState(m, held.id, ["completed", "interrupted"]);
      if (ended.state === "interrupted") expect(ended.interruptReason).toBe("client aborted");
      await expectNoActiveHolds(m);
    }
    await m.stop();
    await expectResourcesAtBaseline(baseline);
  });

  it("a hold timeout at the same moment as a release: one outcome, never both", async () => {
    const baseline = resourceBaseline();
    const timeoutMs = 40;
    const m = await chatServer({ afterFrames: 1, timeoutMs });
    const plain = await plainChat(m);
    const outcomes: string[] = [];
    for (const offset of [-3, -2, -1, 0, 0, 1, 1, 2, 3, 0]) {
      const stream = await openStream(m.url, "/v1/chat/completions", chatBody("held"));
      const held = await m.waitForHeld({ timeoutMs: 3000 });
      const heldSince = held.heldSince ?? Date.now();
      const outcome = await new Promise<string>((resolve) => {
        setTimeout(
          () => {
            try {
              m.releaseStream(held.id, { all: true });
              resolve("released");
            } catch (err) {
              resolve(`threw:${(err as { code?: string }).code ?? String(err)}`);
            }
          },
          Math.max(0, heldSince + timeoutMs + offset - Date.now()),
        );
      });
      outcomes.push(outcome);
      const body = await stream.done;
      const ended = await waitForState(m, held.id, ["completed", "interrupted"]);
      if (outcome === "released") {
        expect(ended.state).toBe("completed");
        expect(body).toBe(plain);
      } else {
        expect(outcome).toBe("threw:finished");
        expect(ended).toMatchObject({ state: "interrupted", interruptReason: "hold timeout" });
        expect(stream.ended()).toBe(false);
      }
      await expectNoActiveHolds(m);
    }
    expect(outcomes).toHaveLength(10);
    await m.stop();
    await expectResourcesAtBaseline(baseline);
  });

  it("many held streams under different test ids, released in random order, byte-identical", async () => {
    const baseline = resourceBaseline();
    const m = await chatServer({ afterFrames: 1 });
    const plain = await plainChat(m);
    const ids = Array.from({ length: 12 }, (_, i) => `race-${i}`);
    const streams = await Promise.all(
      ids.map((testId) =>
        openStream(m.url, "/v1/chat/completions", chatBody("held"), { "X-Test-Id": testId }),
      ),
    );
    const held = await Promise.all(ids.map((testId) => heldOver(m.url, { "X-Test-Id": testId })));
    held.forEach((record, i) => {
      expect(record).toMatchObject({ testId: ids[i], framesSent: 1, state: "held" });
    });
    expect(new Set(held.map((r) => r.id)).size).toBe(ids.length);

    // Another test's stream looks unknown.
    const cross = await releaseHttp(m.url, held[0].id, { all: true }, { "X-Test-Id": ids[1] });
    expect(cross.status).toBe(404);
    expect(cross.json.code).toBe("unknown_stream");

    const order = ids.map((_, i) => i).sort(() => Math.random() - 0.5);
    await Promise.all(
      order.map(async (i) => {
        const scope = { "X-Test-Id": ids[i] };
        expect((await releaseHttp(m.url, held[i].id, { frames: 1 }, scope)).status).toBe(200);
        const again = await heldOver(m.url, scope);
        expect(again).toMatchObject({ id: held[i].id, framesSent: 2, holdCount: 2 });
        // Exactly the 2 released frames: a stream that ran past the re-hold
        // would have written a third by the time the settle ends.
        await streams[i].waitFor((t) => sseData(t).length >= 2);
        await settle();
        expect(sseData(streams[i].text())).toHaveLength(2);
      }),
    );
    for (const i of order.reverse()) {
      expect(
        (await releaseHttp(m.url, held[i].id, { all: true }, { "X-Test-Id": ids[i] })).status,
      ).toBe(200);
    }
    const bodies = await Promise.all(streams.map((s) => s.done));
    for (const body of bodies) expect(body).toBe(plain);
    for (const record of held) {
      expect(m.streams({ id: record.id })[0]).toMatchObject({
        state: "completed",
        holdCount: 2,
      });
    }

    await expectNoActiveHolds(m);
    await m.stop();
    await expectResourcesAtBaseline(baseline);
  });
});

// ─── Gaps the surface slots left ────────────────────────────────────────────

describe("HTTP endings while held", () => {
  it("disconnectAfterMs fires while held: interrupted, response destroyed", async () => {
    const baseline = resourceBaseline();
    const m = await chatServer({ afterFrames: 1, timeoutMs: 600_000 }, { disconnectAfterMs: 150 });
    const stream = await openStream(m.url, "/v1/chat/completions", chatBody("held"));
    const held = await m.waitForHeld({ timeoutMs: 3000 });
    await stream.done;
    expect(stream.ended()).toBe(false);
    expect(stream.text()).not.toContain("[DONE]");
    const ended = await waitForState(m, held.id, ["interrupted"]);
    expect(ended.interruptReason).toBe("disconnectAfterMs");

    await expectNoActiveHolds(m);
    await m.stop();
    await expectResourcesAtBaseline(baseline);
  });

  it("POST /__aimock/reset while held: the response is destroyed, the registry empty", async () => {
    const baseline = resourceBaseline();
    const m = await chatServer({ afterFrames: 1, timeoutMs: 600_000 });
    const stream = await openStream(m.url, "/v1/chat/completions", chatBody("held"));
    await m.waitForHeld({ timeoutMs: 3000 });
    const reset = await fetch(`${m.url}/__aimock/reset`, { method: "POST" });
    expect(reset.status).toBeLessThan(300);
    await reset.text();
    await stream.done;
    expect(stream.ended()).toBe(false);
    expect(m.streams()).toEqual([]);

    await expectNoActiveHolds(m);
    await m.stop();
    await expectResourcesAtBaseline(baseline);
  });
});

describe("Realtime: a turn that throws mid-stream", () => {
  it("does not leave its record in streaming", async () => {
    const baseline = resourceBaseline();
    const m = track(new LLMock({ port: 0, logLevel: "silent" }));
    let thrown = false;
    const fixture: Fixture = {
      match: { userMessage: "rt throw" },
      response: {
        content: "Checking now.",
        toolCalls: [{ name: "get_weather", arguments: '{"city":"SF"}', id: "call_fixed_1" }],
      },
      chunkSize: 4,
      latency: 0,
      hold: { afterFrames: 1, timeoutMs: 600_000 },
    };
    // A fixture field the turn reads only after its record is registered:
    // throw there once, to stand in for any unexpected error mid-turn.
    Object.defineProperty(fixture, "replaySpeed", {
      enumerable: false,
      get(): number | undefined {
        if (!thrown && m.streams().length > 0) {
          thrown = true;
          throw new Error("boom mid-turn");
        }
        return undefined;
      },
    });
    m.addFixture(fixture);
    await m.start();

    const ws = await connectWebSocket(m.url, "/v1/realtime");
    await ws.waitForMessages(1);
    ws.send(
      JSON.stringify({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "rt throw" }],
        },
      }),
    );
    ws.send(JSON.stringify({ type: "response.create" }));
    await expect
      .poll(() => ws.getMessages().some((msg) => msg.includes("boom mid-turn")), { timeout: 3000 })
      .toBe(true);
    expect(thrown).toBe(true);

    const [record] = m.streams();
    expect(record).toBeDefined();
    expect(record.state).not.toBe("streaming");
    expect(record.state).toBe("interrupted");

    ws.destroy();
    await ws.waitForClose();
    await expectNoActiveHolds(m);
    await m.stop();
    await expectResourcesAtBaseline(baseline);
  });
});

// Gemini Live and Responses WS read no fixture field after registration the
// way Realtime does, so the throw is injected at the first frame the turn
// reports to its gate: after the record is registered, inside the turn.
function throwOnFirstFrame(m: LLMock): { thrown(): boolean } {
  const registry = m.holdRegistry();
  if (registry === undefined) throw new Error("no hold registry: start the mock first");
  let thrown = false;
  const register = registry.register.bind(registry);
  registry.register = (opts: HoldRegistration): HoldRecord => {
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
  return { thrown: () => thrown };
}

const THROW_SURFACES: {
  name: string;
  response: FixtureResponse;
  open(m: LLMock): Promise<WSTestClient>;
}[] = [
  {
    name: "Gemini Live",
    response: { content: "Hello world!" },
    async open(m) {
      const ws = await connectWebSocket(
        m.url,
        "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
      );
      ws.send(JSON.stringify({ setup: { model: "models/gemini-2.0-flash-live-001" } }));
      await ws.waitForMessages(1);
      ws.send(
        JSON.stringify({
          clientContent: {
            turns: [{ role: "user", parts: [{ text: "ws throw" }] }],
            turnComplete: true,
          },
        }),
      );
      return ws;
    },
  },
  {
    name: "Responses WS",
    response: { content: "Hello world!" },
    async open(m) {
      const ws = await connectWebSocket(m.url, "/v1/responses");
      ws.send(
        JSON.stringify({
          type: "response.create",
          model: "gpt-4",
          input: [{ role: "user", content: "ws throw" }],
        }),
      );
      return ws;
    },
  },
];

for (const surface of THROW_SURFACES) {
  describe(`${surface.name}: a turn that throws mid-stream`, () => {
    it("does not leave its record in streaming", async () => {
      const baseline = resourceBaseline();
      const m = track(new LLMock({ port: 0, logLevel: "silent" }));
      m.addFixture({
        match: { userMessage: "ws throw" },
        response: surface.response,
        chunkSize: 4,
        latency: 0,
        hold: { afterFrames: 1, timeoutMs: 600_000 },
      });
      await m.start();
      const injected = throwOnFirstFrame(m);

      const ws = await surface.open(m);
      await expect
        .poll(() => ws.getMessages().some((msg) => msg.includes("boom mid-turn")), {
          timeout: 3000,
        })
        .toBe(true);
      expect(injected.thrown()).toBe(true);

      const [record] = m.streams();
      expect(record).toBeDefined();
      expect(record.state).not.toBe("streaming");
      expect(record.state).toBe("interrupted");
      expect(m.holdRegistry()?.debugCounts().active).toBe(0);

      ws.destroy();
      await ws.waitForClose();
      await expectNoActiveHolds(m);
      await m.stop();
      await expectResourcesAtBaseline(baseline);
    });
  });
}
