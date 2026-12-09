import { afterEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";
import type { FixtureResponse, StreamInfo } from "../types.js";
import { openStream, postJson, settle, sseData } from "./stream-hold-support.js";

// Stream hold over real HTTP: a real LLMock server and a real client that
// records every byte as it arrives. Each case holds a stream, checks what the
// client has (and has not) received, releases it, and compares the bytes with
// the same reply served without a hold.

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

async function listStreams(url: string, query = ""): Promise<StreamInfo[]> {
  const res = await fetch(`${url}/__aimock/streams${query}`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { streams: StreamInfo[] };
  return body.streams;
}

async function release(
  url: string,
  id: string,
  body: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${url}/__aimock/streams/${id}/release`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

const chatBody = (text: string, extra: Record<string, unknown> = {}) => ({
  model: "gpt-4o",
  stream: true,
  messages: [{ role: "user", content: text }],
  ...extra,
});

// Fixed id/created/model so two deliveries of the same reply are byte-identical.
// The held and free requests use user messages of the same length, so the
// usage counts match too.
const CHAT_REPLY: FixtureResponse = {
  content: "Hello world!",
  id: "chatcmpl-fixed",
  created: 1700000000,
  model: "gpt-4o",
};

describe("stream hold: OpenAI chat SSE", () => {
  it("exactly 1 counted frame received, nothing more until release", async () => {
    const m = await start();
    m.on({ userMessage: "held" }, CHAT_REPLY, { chunkSize: 4, hold: { afterFrames: 1 } });

    const stream = await openStream(m.url, "/v1/chat/completions", chatBody("held"));
    const held = await m.waitForHeld({ timeoutMs: 2000 });
    await stream.waitFor((t) => sseData(t).length >= 1);
    await settle();
    expect(sseData(stream.text())).toHaveLength(1);
    expect(held.framesSent).toBe(1);
    m.releaseStream(held.id, { all: true });
    await stream.done;
  });

  it("holds after n frames, steps one frame, then completes byte-identical", async () => {
    const m = await start();
    m.on({ userMessage: "held" }, CHAT_REPLY, { chunkSize: 4, hold: { afterFrames: 2 } });
    m.on({ userMessage: "free" }, CHAT_REPLY, { chunkSize: 4 });

    const plain = await postJson(m.url, "/v1/chat/completions", chatBody("free"));
    expect(plain.status).toBe(200);
    expect(plain.body).toContain("data: [DONE]");

    const stream = await openStream(m.url, "/v1/chat/completions", chatBody("held"));
    expect(stream.status).toBe(200);
    await stream.waitFor((t) => sseData(t).length >= 2);
    await settle();
    expect(sseData(stream.text())).toHaveLength(2);
    expect(stream.text()).not.toContain("[DONE]");
    expect(stream.ended()).toBe(false);

    const listed = await listStreams(m.url);
    expect(listed).toHaveLength(1);
    const [record] = listed;
    expect(record).toMatchObject({
      state: "held",
      surface: "openai-chat",
      framesSent: 2,
      holdCount: 1,
      method: "POST",
      path: "/v1/chat/completions",
    });
    expect(record.totalFrames).toBe(sseData(plain.body).length - 1); // all chunks but [DONE]
    expect(typeof record.heldSince).toBe("number");

    const step = await release(m.url, record.id, { frames: 1 });
    expect(step.status).toBe(200);
    expect(step.json.released).toBe(1);
    const again = await m.waitForHeld({ id: record.id, timeoutMs: 2000 });
    expect(again.framesSent).toBe(3);
    expect(again.holdCount).toBe(2);
    await stream.waitFor((t) => sseData(t).length >= 3);
    await settle();
    expect(sseData(stream.text())).toHaveLength(3);
    expect(stream.text()).not.toContain("[DONE]");

    const all = await release(m.url, record.id, { all: true });
    expect(all.status).toBe(200);
    expect(all.json.released).toBe("all");
    const body = await stream.done;
    expect(stream.ended()).toBe(true);
    expect(body).toBe(plain.body);

    const [finished] = await listStreams(m.url, `?id=${record.id}`);
    expect(finished.state).toBe("completed");
    expect(finished.framesSent).toBe(finished.totalFrames);
  });

  it("at the clamp withholds the usage chunk and [DONE] together", async () => {
    const m = await start();
    m.on({ userMessage: "held" }, CHAT_REPLY, { chunkSize: 4, hold: { afterFrames: 999 } });
    m.on({ userMessage: "free" }, CHAT_REPLY, { chunkSize: 4 });
    const usage = { stream_options: { include_usage: true } };

    const plain = await postJson(m.url, "/v1/chat/completions", chatBody("free", usage));
    const plainFrames = sseData(plain.body);
    expect(plainFrames.at(-1)).toBe("[DONE]");

    const stream = await openStream(m.url, "/v1/chat/completions", chatBody("held", usage));
    const held = await m.waitForHeld({ timeoutMs: 2000 });
    expect(held.framesSent).toBe(held.totalFrames);
    await stream.waitFor((t) => sseData(t).length >= plainFrames.length - 2);
    await settle();
    // Every counted chunk, but neither the usage chunk nor [DONE].
    expect(sseData(stream.text())).toEqual(plainFrames.slice(0, -2));
    expect(stream.ended()).toBe(false);

    m.releaseStream(held.id, { all: true });
    expect(await stream.done).toBe(plain.body);
  });
});

describe("stream hold: raw openai-chat fixtures", () => {
  const RAW_EVENTS = ["a", "b", "c"].map((content) => ({
    id: "chatcmpl_raw",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  }));
  const rawReply = (): FixtureResponse => ({ raw: { wire: "openai-chat", events: RAW_EVENTS } });

  for (const kind of ["static", "factory"] as const) {
    it(`${kind}: holds at the clamp before data: [DONE] and end()`, async () => {
      const m = await start();
      const held = kind === "static" ? rawReply() : () => rawReply();
      m.on({ userMessage: "held" }, held, { hold: { afterFrames: 99 } });
      m.on({ userMessage: "free" }, rawReply());

      const plain = await postJson(m.url, "/v1/chat/completions", chatBody("free"));
      expect(plain.body).toContain("data: [DONE]");

      const stream = await openStream(m.url, "/v1/chat/completions", chatBody("held"));
      const record = await m.waitForHeld({ timeoutMs: 2000 });
      expect(record.surface).toBe("raw");
      expect(record.totalFrames).toBe(3);
      expect(record.framesSent).toBe(3);
      await stream.waitFor((t) => sseData(t).length >= 3);
      await settle();
      expect(sseData(stream.text())).toHaveLength(3);
      expect(stream.text()).not.toContain("data: [DONE]");
      expect(stream.ended()).toBe(false);

      const [listed] = await listStreams(m.url, "?surface=raw&state=held");
      expect(listed.id).toBe(record.id);

      m.releaseStream(record.id, { all: true });
      const body = await stream.done;
      expect(stream.ended()).toBe(true);
      expect(body.endsWith("data: [DONE]\n\n")).toBe(true);
      expect(body).toBe(plain.body);
    });
  }
});

describe("stream hold: Anthropic Messages SSE", () => {
  const REPLY: FixtureResponse = { content: "Hello there!", id: "msg_fixed", model: "claude" };
  const body = (text: string) => ({
    model: "claude-sonnet-4-5",
    max_tokens: 64,
    stream: true,
    messages: [{ role: "user", content: text }],
  });
  const eventTypes = (text: string): string[] =>
    text
      .split("\n")
      .filter((line) => line.startsWith("event: "))
      .map((line) => line.slice("event: ".length));

  it("holds after 3 events, then at the clamp before message_stop, then completes", async () => {
    const m = await start();
    m.on({ userMessage: "held" }, REPLY, { chunkSize: 4, hold: { afterFrames: 3 } });
    m.on({ userMessage: "free" }, REPLY, { chunkSize: 4 });

    const plain = await postJson(m.url, "/v1/messages", body("free"));
    const plainTypes = eventTypes(plain.body);
    expect(plainTypes.at(-1)).toBe("message_stop");

    const stream = await openStream(m.url, "/v1/messages", body("held"));
    const held = await m.waitForHeld({ timeoutMs: 2000 });
    expect(held.surface).toBe("anthropic-messages");
    await stream.waitFor((t) => eventTypes(t).length >= 3);
    await settle();
    expect(eventTypes(stream.text())).toEqual(plainTypes.slice(0, 3));

    // Release exactly the frames left before the completion frame: the stream
    // holds again just before message_stop.
    m.releaseStream(held.id, { frames: plainTypes.length - 1 - 3 });
    const clamp = await m.waitForHeld({ id: held.id, timeoutMs: 2000 });
    expect(clamp.holdCount).toBe(2);
    expect(clamp.framesSent).toBe(plainTypes.length - 1);
    await stream.waitFor((t) => eventTypes(t).length >= plainTypes.length - 1);
    await settle();
    expect(eventTypes(stream.text())).toEqual(plainTypes.slice(0, -1));
    expect(stream.ended()).toBe(false);

    m.releaseStream(held.id, { all: true });
    expect(await stream.done).toBe(plain.body);
    const [done] = m.streams({ id: held.id });
    expect(done.state).toBe("completed");
    expect(done.holdCount).toBe(2);
    expect(done.framesSent).toBe(done.totalFrames);
  });
});

describe("stream hold: timeout", () => {
  it("timeoutMs expiry aborts the held stream with 'hold timeout'", async () => {
    const m = await start();
    m.on({ userMessage: "held" }, CHAT_REPLY, {
      chunkSize: 4,
      hold: { afterFrames: 1, timeoutMs: 100 },
    });

    const stream = await openStream(m.url, "/v1/chat/completions", chatBody("held"));
    const held = await m.waitForHeld({ timeoutMs: 2000 });
    expect(held.timeoutMs).toBe(100);
    await stream.done;
    // Torn down, not ended: the client never got [DONE].
    expect(stream.ended()).toBe(false);
    expect(stream.text()).not.toContain("[DONE]");
    expect(sseData(stream.text())).toHaveLength(1);

    const [record] = await listStreams(m.url, `?id=${held.id}`);
    expect(record.state).toBe("interrupted");
    expect(record.interruptReason).toBe("hold timeout");
    expect(record.heldSince).toBeNull();

    const entry = m.getLastRequest();
    expect(entry?.response.interrupted).toBe(true);
    expect(entry?.response.interruptReason).toBe("hold timeout");
    expect(record.journalId).toBe(entry?.id);
  });
});
