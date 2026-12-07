import { afterEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";
import type { FixtureResponse, StreamInfo } from "../types.js";
import { openStream, settle } from "./stream-hold-support.js";

// The stream hold control routes over real HTTP against a real LLMock:
// GET /__aimock/streams (filters, long poll) and
// POST /__aimock/streams/{id}/release (200/400/404/409/410).

let mock: LLMock | undefined;

afterEach(async () => {
  await mock?.stop();
  mock = undefined;
});

async function start(): Promise<LLMock> {
  mock = new LLMock({ port: 0 });
  await mock.start();
  return mock;
}

const REPLY: FixtureResponse = { content: "Hello world!", id: "chatcmpl-fixed", created: 1 };
const chatBody = (text: string) => ({
  model: "gpt-4o",
  stream: true,
  messages: [{ role: "user", content: text }],
});

async function releaseRaw(
  url: string,
  id: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${url}/__aimock/streams/${id}/release`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe("GET /__aimock/streams", () => {
  it("lists no streams on a fresh server", async () => {
    const m = await start();
    const res = await fetch(`${m.url}/__aimock/streams`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ streams: [] });
    expect(m.streams()).toEqual([]);
  });

  it("400s on an unknown param, a bad state, a bad waitMs and a blank X-Test-Id", async () => {
    const m = await start();
    for (const query of ["?nope=1", "?state=paused", "?waitMs=-1", "?waitMs=30001"]) {
      const res = await fetch(`${m.url}/__aimock/streams${query}`);
      expect(res.status, query).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBeTruthy();
    }
    const blank = await fetch(`${m.url}/__aimock/streams`, { headers: { "X-Test-Id": " " } });
    expect(blank.status).toBe(400);
  });

  it("long poll (waitMs) returns as soon as a stream becomes held", async () => {
    const m = await start();
    m.on({ userMessage: "held" }, REPLY, { chunkSize: 4, hold: { afterFrames: 1 } });

    const started = Date.now();
    const poll = fetch(`${m.url}/__aimock/streams?state=held&waitMs=10000`).then(async (res) => ({
      status: res.status,
      body: (await res.json()) as { streams: StreamInfo[] },
    }));
    await settle(50);
    const stream = await openStream(m.url, "/v1/chat/completions", chatBody("held"));
    const answer = await poll;
    expect(Date.now() - started).toBeLessThan(5000);
    expect(answer.status).toBe(200);
    expect(answer.body.streams).toHaveLength(1);
    expect(answer.body.streams[0]).toMatchObject({ state: "held", framesSent: 1 });

    m.releaseStream(answer.body.streams[0].id, { all: true });
    await stream.done;
  });

  it("long poll returns [] when waitMs passes with no match", async () => {
    const m = await start();
    const started = Date.now();
    const res = await fetch(`${m.url}/__aimock/streams?state=held&waitMs=150`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ streams: [] });
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
  });

  it("waitForHeld resolves when a stream becomes held", async () => {
    const m = await start();
    m.on({ userMessage: "held" }, REPLY, { chunkSize: 4, hold: { afterFrames: 0 } });
    const waiting = m.waitForHeld({ timeoutMs: 5000 });
    const stream = await openStream(m.url, "/v1/chat/completions", chatBody("held"));
    // afterFrames 0 flushes the head with no body bytes yet.
    expect(stream.status).toBe(200);
    expect(stream.headers["content-type"]).toContain("text/event-stream");
    const held = await waiting;
    expect(held.framesSent).toBe(0);
    expect(stream.text()).toBe("");
    m.releaseStream(held.id, { all: true });
    await stream.done;
    expect(stream.text()).toContain("[DONE]");
  });

  it("scopes by test id: other tests' streams are invisible", async () => {
    const m = await start();
    m.on({ userMessage: "held" }, REPLY, { chunkSize: 4, hold: { afterFrames: 1 } });
    const stream = await openStream(m.url, "/v1/chat/completions", chatBody("held"), {
      "X-Test-Id": "t-a",
    });
    const held = await m.waitForHeld({ timeoutMs: 2000 });
    expect(held.testId).toBe("t-a");

    const other = await fetch(`${m.url}/__aimock/streams`, { headers: { "X-Test-Id": "t-b" } });
    expect(((await other.json()) as { streams: StreamInfo[] }).streams).toEqual([]);
    const own = await fetch(`${m.url}/__aimock/streams?testId=t-a`);
    expect(((await own.json()) as { streams: StreamInfo[] }).streams).toHaveLength(1);

    const wrong = await releaseRaw(m.url, held.id, '{"all":true}', { "X-Test-Id": "t-b" });
    expect(wrong.status).toBe(404);
    expect(wrong.json.code).toBe("unknown_stream");

    const ok = await releaseRaw(m.url, held.id, '{"all":true}', { "X-Test-Id": "t-a" });
    expect(ok.status).toBe(200);
    await stream.done;
  });
});

describe("POST /__aimock/streams/{id}/release", () => {
  it("404 for an unknown stream", async () => {
    const m = await start();
    const res = await releaseRaw(m.url, "stream-nope", '{"all":true}');
    expect(res.status).toBe(404);
    expect(res.json.code).toBe("unknown_stream");
  });

  it("400 for a bad body", async () => {
    const m = await start();
    m.on({ userMessage: "held" }, REPLY, { chunkSize: 4, hold: { afterFrames: 1 } });
    const stream = await openStream(m.url, "/v1/chat/completions", chatBody("held"));
    const held = await m.waitForHeld({ timeoutMs: 2000 });
    for (const body of [
      "not json",
      "{}",
      '{"frames":1,"all":true}',
      '{"frames":0}',
      '{"frames":1.5}',
      '{"frames":1000001}',
      '{"all":false}',
      "[]",
    ]) {
      const res = await releaseRaw(m.url, held.id, body);
      expect(res.status, body).toBe(400);
      expect(res.json.error).toBeTruthy();
    }
    m.releaseStream(held.id, { all: true });
    await stream.done;
  });

  it("409 while the stream is streaming, 410 once it finished", async () => {
    const m = await start();
    // 150ms per frame keeps the stream "streaming" between holds.
    m.on({ userMessage: "held" }, REPLY, {
      chunkSize: 4,
      latency: 150,
      hold: { afterFrames: 1 },
    });
    const stream = await openStream(m.url, "/v1/chat/completions", chatBody("held"));
    const held = await m.waitForHeld({ timeoutMs: 3000 });

    const first = await releaseRaw(m.url, held.id, '{"frames":1}');
    expect(first.status).toBe(200);
    expect((first.json.stream as StreamInfo).state).toBe("streaming");
    expect((first.json.stream as StreamInfo).heldSince).toBeNull();

    const busy = await releaseRaw(m.url, held.id, '{"all":true}');
    expect(busy.status).toBe(409);
    expect(busy.json.code).toBe("not_held");
    expect((busy.json.stream as StreamInfo).state).toBe("streaming");

    await m.waitForHeld({ id: held.id, timeoutMs: 3000 });
    m.releaseStream(held.id, { all: true });
    await stream.done;

    const gone = await releaseRaw(m.url, held.id, '{"all":true}');
    expect(gone.status).toBe(410);
    expect(gone.json.code).toBe("finished");
    expect((gone.json.stream as StreamInfo).state).toBe("completed");
    expect(() => m.releaseStream(held.id, { all: true })).toThrow(
      expect.objectContaining({ code: "finished" }),
    );
  });
});

describe("releaseStream() input rules", () => {
  it("throws a TypeError on a bad release and leaves the stream held", async () => {
    const m = await start();
    m.on({ userMessage: "held" }, REPLY, { chunkSize: 4, hold: { afterFrames: 1 } });
    const stream = await openStream(m.url, "/v1/chat/completions", chatBody("held"));
    const held = await m.waitForHeld({ timeoutMs: 2000 });
    const bad: unknown[] = [{ frames: 0 }, { frames: -1 }, { frames: 2.5 }, { all: false }];
    for (const release of bad) {
      // Bad input on purpose: the JS API must apply the HTTP route's rules.
      expect(
        () => Reflect.apply(m.releaseStream, m, [held.id, release]),
        JSON.stringify(release),
      ).toThrow(TypeError);
      await settle(50);
      const [now] = m.streams({ id: held.id });
      expect(now.state, JSON.stringify(release)).toBe("held");
      expect(now.framesSent).toBe(1);
    }
    expect(stream.ended()).toBe(false);
    m.releaseStream(held.id, { all: true });
    await stream.done;
  });

  it("404s (not 500s) a release for a malformed percent-encoded id", async () => {
    const m = await start();
    const res = await releaseRaw(m.url, "%E0%A4%A", '{"all":true}');
    expect(res.status).toBe(404);
    expect(res.json.code).toBe("unknown_stream");
  });
});
