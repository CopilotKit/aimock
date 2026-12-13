import { afterEach, describe, expect, it } from "vitest";
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { LLMock } from "../llmock.js";
import { HOLD_ENDPOINT_STREAMS } from "../fixture-loader.js";
import type { FixtureMatch, FixtureResponse } from "../types.js";
import { connectWebSocket, type WSTestClient } from "./ws-test-client.js";
import { readLiveCase } from "./live-test-support.js";
import { openStream, postJson, settle, sseData } from "./stream-hold-support.js";
import { createServer, type ServerInstance } from "../server.js";

// Spec 5.6: `hold` on a reply that is not streamed is a validation error.
// A real LLMock server and real clients (the openai and @anthropic-ai/sdk
// packages, fetch, the repo's WS test client).

const NOT_STREAMED = "aimock: fixture has hold, but this request is not streamed";

let mock: LLMock | undefined;
const clients: WSTestClient[] = [];

afterEach(async () => {
  for (const ws of clients.splice(0)) ws.destroy();
  await mock?.stop();
  mock = undefined;
});

async function start(setup: (m: LLMock) => void = () => {}): Promise<LLMock> {
  mock = new LLMock({ port: 0 });
  setup(mock);
  await mock.start();
  return mock;
}

async function connect(m: LLMock, path: string): Promise<WSTestClient> {
  const ws = await connectWebSocket(m.url, path);
  clients.push(ws);
  return ws;
}

const CHAT_REPLY: FixtureResponse = {
  content: "Hello world!",
  id: "chatcmpl-fixed",
  created: 1700000000,
  model: "gpt-4o",
};

/** The messages of a `POST /__aimock/fixtures` validation failure. */
function loadErrors(body: string): string[] {
  const parsed = JSON.parse(body) as { details?: { message: string }[] };
  return (parsed.details ?? []).map((d) => d.message);
}

const IMAGE_REPLY: FixtureResponse = { image: { url: "https://example.com/a.png" } };

describe("stream hold: a non-streamed request on a held fixture", () => {
  it("OpenAI chat stream:false → 500 with the message, response.error journaled", async () => {
    const m = await start((x) =>
      x.on({ userMessage: "held" }, CHAT_REPLY, { hold: { afterFrames: 1 } }),
    );
    const client = new OpenAI({ baseURL: `${m.url}/v1`, apiKey: "test", maxRetries: 0 });
    const err = await client.chat.completions
      .create({ model: "gpt-4o", stream: false, messages: [{ role: "user", content: "held" }] })
      .then(
        (reply) => ({ status: 200, message: JSON.stringify(reply) }),
        (e: unknown) => ({
          status: e instanceof OpenAI.APIError ? e.status : -1,
          message: e instanceof Error ? e.message : String(e),
        }),
      );
    expect(err.status).toBe(500);
    expect(err.message).toContain(NOT_STREAMED);
    const entries = m.getRequests();
    expect(entries).toHaveLength(1);
    expect(entries[0].response.status).toBe(500);
    expect(entries[0].response.error).toBe(NOT_STREAMED);
    expect(m.streams()).toEqual([]);
  });

  it("OpenAI chat stream:false → the exact 500 body", async () => {
    const m = await start((x) =>
      x.on({ userMessage: "held" }, CHAT_REPLY, { hold: { afterFrames: 1 } }),
    );
    const res = await postJson(m.url, "/v1/chat/completions", {
      model: "gpt-4o",
      stream: false,
      messages: [{ role: "user", content: "held" }],
    });
    expect(res.status).toBe(500);
    expect(JSON.parse(res.body)).toEqual({
      error: { message: NOT_STREAMED, type: "server_error" },
    });
  });

  it("Anthropic Messages non-streamed → 500 with the message, response.error journaled", async () => {
    const m = await start((x) =>
      x.on({ userMessage: "held" }, { content: "Hello world!" }, { hold: { afterFrames: 1 } }),
    );
    const client = new Anthropic({ baseURL: m.url, apiKey: "test", maxRetries: 0 });
    const err = await client.messages
      .create({
        model: "claude-sonnet-4-5",
        max_tokens: 64,
        messages: [{ role: "user", content: "held" }],
      })
      .then(
        (reply) => ({ status: 200, message: JSON.stringify(reply) }),
        (e: unknown) => ({
          status: e instanceof Anthropic.APIError ? e.status : -1,
          message: e instanceof Error ? e.message : String(e),
        }),
      );
    expect(err.status).toBe(500);
    expect(err.message).toContain(NOT_STREAMED);
    const entries = m.getRequests();
    expect(entries).toHaveLength(1);
    expect(entries[0].response.status).toBe(500);
    expect(entries[0].response.error).toBe(NOT_STREAMED);
  });

  it("Gemini generateContent (non-streamed) → 500 with the message", async () => {
    const m = await start((x) =>
      x.on({ userMessage: "held" }, { content: "Hello world!" }, { hold: { afterFrames: 1 } }),
    );
    const res = await postJson(m.url, "/v1beta/models/gemini-2.0-flash:generateContent", {
      contents: [{ role: "user", parts: [{ text: "held" }] }],
    });
    expect(res.status).toBe(500);
    expect(res.body).toContain(NOT_STREAMED);
    expect(m.getRequests()[0].response.error).toBe(NOT_STREAMED);
  });

  it.each([
    ["whisper-1", "whisper-1"],
    ["JSON transcription", "gpt-4o-transcribe"],
  ])("%s → 500 with the message, response.error journaled", async (_label, model) => {
    const m = await start((x) =>
      x.on(
        { endpoint: "transcription" },
        { transcription: { text: "hello there" } },
        { hold: { afterFrames: 1 } },
      ),
    );
    const form = new FormData();
    form.append("file", new Blob(["audio"], { type: "audio/wav" }), "audio.wav");
    form.append("model", model);
    const res = await fetch(`${m.url}/v1/audio/transcriptions`, { method: "POST", body: form });
    expect(res.status).toBe(500);
    expect(await res.text()).toContain(NOT_STREAMED);
    const entries = m.getRequests();
    expect(entries).toHaveLength(1);
    expect(entries[0].response.status).toBe(500);
    expect(entries[0].response.error).toBe(NOT_STREAMED);
  });
});

describe("stream hold: no hold, non-streamed bytes unchanged", () => {
  // Captured on 3b3faac9 (before this change).
  const CHAT_BODY =
    '{"id":"chatcmpl-fixed","object":"chat.completion","created":1700000000,"model":"gpt-4o","choices":[{"index":0,"message":{"role":"assistant","content":"Hello world!","refusal":null},"logprobs":null,"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}';

  it("OpenAI chat stream:false without hold serves the same bytes", async () => {
    const m = await start((x) => x.on({ userMessage: "plain" }, CHAT_REPLY));
    const res = await postJson(m.url, "/v1/chat/completions", {
      model: "gpt-4o",
      stream: false,
      messages: [{ role: "user", content: "plain" }],
    });
    expect(res.status).toBe(200);
    expect(res.body).toBe(CHAT_BODY);
    expect(m.getRequests()[0].response.error).toBeUndefined();
  });

  it("whisper-1 without hold serves the same bytes", async () => {
    const m = await start((x) =>
      x.on({ endpoint: "transcription" }, { transcription: { text: "hello there" } }),
    );
    const form = new FormData();
    form.append("file", new Blob(["audio"], { type: "audio/wav" }), "audio.wav");
    form.append("model", "whisper-1");
    const res = await fetch(`${m.url}/v1/audio/transcriptions`, { method: "POST", body: form });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"text":"hello there"}');
  });

  it("a factory without hold that resolves to an image is served as before", async () => {
    const m = await start((x) => x.on({ endpoint: "image" }, async () => IMAGE_REPLY));
    const res = await postJson(m.url, "/v1/images/generations", { prompt: "a cat" });
    expect(res.status).toBe(200);
    expect(res.body).toContain("https://example.com/a.png");
  });
});

describe("stream hold: load-time rejection (validateFixtures)", () => {
  const NEVER_STREAM: NonNullable<FixtureMatch["endpoint"]>[] = [
    "image",
    "speech",
    "translation",
    "video",
    "embedding",
    "audio-gen",
    "elevenlabs-tts",
    "elevenlabs-voice-design",
    "elevenlabs-voice",
    "elevenlabs-voice-get",
    "elevenlabs-voice-delete",
    "elevenlabs-stt",
    "elevenlabs-audio-isolation",
    "byteplus-tts",
    "fal-audio",
    "fal",
  ];

  it("the endpoint table covers the FixtureMatch.endpoint union", () => {
    const streams = Object.entries(HOLD_ENDPOINT_STREAMS)
      .filter(([, s]) => s)
      .map(([e]) => e)
      .sort();
    expect(streams).toEqual(
      [
        "chat",
        "openai-live",
        "realtime",
        "realtime-transcription",
        "realtime-translation",
        "transcription",
      ].sort(),
    );
    const never = Object.entries(HOLD_ENDPOINT_STREAMS)
      .filter(([, s]) => !s)
      .map(([e]) => e)
      .sort();
    // "catalog" never streams either. It is kept out of NEVER_STREAM because a
    // catalog fixture also needs a catalogRequest, so the load-error test
    // below would report more than the hold error for it.
    expect(never).toEqual([...NEVER_STREAM, "catalog"].sort());
    // Compile-time exhaustiveness: a new endpoint in the union is a type error
    // until the table names it.
    // @ts-expect-error "new-endpoint" is missing from the table.
    const wider: Record<NonNullable<FixtureMatch["endpoint"]> | "new-endpoint", boolean> =
      HOLD_ENDPOINT_STREAMS;
    expect(wider).toBe(HOLD_ENDPOINT_STREAMS);
  });

  it.each(NEVER_STREAM)("POST /__aimock/fixtures: endpoint %s + hold → load error", async (ep) => {
    const m = await start();
    const res = await postJson(m.url, "/__aimock/fixtures", {
      fixtures: [{ match: { endpoint: ep }, response: { content: "x" }, hold: { afterFrames: 1 } }],
    });
    expect(res.status).toBe(400);
    expect(loadErrors(res.body)).toEqual([
      `hold is not supported on endpoint "${ep}": its replies cannot stream`,
    ]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["error", { error: { message: "boom", type: "server_error" }, status: 500 }],
    ["image", { image: { url: "https://example.com/a.png" } }],
    ["audio", { audio: "AAAA", format: "mp3" }],
    ["video", { video: { id: "v1", status: "completed", url: "https://example.com/v.mp4" } }],
    ["embedding", { embedding: [0.1, 0.2] }],
    ["json", { json: { ok: true } }],
  ])(
    "POST /__aimock/fixtures: a static %s response + hold → load error",
    async (kind, response) => {
      const m = await start();
      const res = await postJson(m.url, "/__aimock/fixtures", {
        fixtures: [{ match: { userMessage: "x" }, response, hold: { afterFrames: 1 } }],
      });
      expect(res.status).toBe(400);
      expect(loadErrors(res.body)).toEqual([
        `hold is not supported on a ${kind} response: it cannot stream`,
      ]);
    },
  );

  it("a streamable endpoint and shape with hold still loads", async () => {
    const m = await start();
    const res = await postJson(m.url, "/__aimock/fixtures", {
      fixtures: [
        { match: { endpoint: "chat" }, response: { content: "x" }, hold: { afterFrames: 1 } },
        {
          match: { endpoint: "transcription" },
          response: { transcription: { text: "x" } },
          hold: { afterFrames: 1 },
        },
      ],
    });
    expect(res.status).toBe(200);
  });
});

describe("stream hold: a factory that resolves to a reply that cannot stream", () => {
  const FACTORY_MSG = "aimock: fixture has hold, but its response factory returned a reply";

  it("HTTP chat (streamed request) → 500, the rejection message", async () => {
    const m = await start((x) =>
      x.on({ userMessage: "held" }, async () => IMAGE_REPLY, { hold: { afterFrames: 1 } }),
    );
    const res = await postJson(m.url, "/v1/chat/completions", {
      model: "gpt-4o",
      stream: true,
      messages: [{ role: "user", content: "held" }],
    });
    expect(res.status).toBe(500);
    expect(res.body).toContain(FACTORY_MSG);
    expect(m.getRequests()[0].response.status).toBe(500);
  });

  it("Responses WS → the existing server_error event", async () => {
    const m = await start((x) =>
      x.on({ userMessage: "held" }, async () => IMAGE_REPLY, { hold: { afterFrames: 1 } }),
    );
    const ws = await connect(m, "/v1/responses");
    ws.send(
      JSON.stringify({
        type: "response.create",
        model: "gpt-4",
        input: [{ role: "user", content: "held" }],
      }),
    );
    const [first] = await ws.waitForMessages(1);
    const event = JSON.parse(first) as { type: string; error?: { message?: string } };
    expect(event.type).toBe("error");
    expect(JSON.stringify(event)).toContain("server_error");
    expect(JSON.stringify(event)).toContain(FACTORY_MSG);
  });

  it("Realtime WS → the generic server_error event", async () => {
    const m = await start((x) =>
      x.on({ userMessage: "held" }, async () => IMAGE_REPLY, { hold: { afterFrames: 1 } }),
    );
    const ws = await connect(m, "/v1/realtime");
    await ws.waitForMessages(1); // session.created
    ws.send(
      JSON.stringify({
        type: "conversation.item.create",
        item: { type: "message", role: "user", content: [{ type: "input_text", text: "held" }] },
      }),
    );
    await ws.waitForMessages(2); // conversation.item.added
    ws.send(JSON.stringify({ type: "response.create" }));
    const msgs = await ws.waitForMessages(3);
    const event = JSON.parse(msgs[2]) as {
      type: string;
      error?: { type?: string; message?: string };
    };
    expect(event.type).toBe("error");
    expect(event.error?.type).toBe("server_error");
    expect(event.error?.message).toContain(FACTORY_MSG);
  });

  it("Gemini Live WS → INTERNAL (code 13), no details", async () => {
    const m = await start((x) =>
      x.on({ userMessage: "held" }, async () => IMAGE_REPLY, { hold: { afterFrames: 1 } }),
    );
    const ws = await connect(
      m,
      "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
    );
    ws.send(JSON.stringify({ setup: { model: "gemini-2.0-flash-exp" } }));
    await ws.waitForMessages(1); // setupComplete
    ws.send(
      JSON.stringify({
        clientContent: { turns: [{ role: "user", parts: [{ text: "held" }] }], turnComplete: true },
      }),
    );
    const msgs = await ws.waitForMessages(2);
    const frame = JSON.parse(msgs[1]) as {
      error?: { code?: number; status?: string; message?: string; details?: unknown };
    };
    expect(frame.error?.code).toBe(13);
    expect(frame.error?.status).toBe("INTERNAL");
    expect(frame.error?.message).toContain(FACTORY_MSG);
    expect(frame.error && "details" in frame.error).toBe(false);
  });

  it("OpenAI live session → fails with protocol-divergence", async () => {
    const { transcript } = readLiveCase("client");
    const m = await start((x) =>
      x.on({ endpoint: "openai-live" }, async () => IMAGE_REPLY, { hold: { afterFrames: 1 } }),
    );
    const ws = await connect(m, "/v1/live/sessions");
    ws.send(JSON.stringify(transcript.entries[0].event));
    const messages = await ws.waitForMessages(1, 1000);
    const error = JSON.parse(messages.at(-1) ?? "{}") as unknown;
    expect(error).toMatchObject({
      type: "aimock.error",
      error: { category: "protocol-divergence" },
    });
  });
});

describe("stream hold: programmatic adds that skip validateFixtures", () => {
  const ERROR_REPLY = { error: { message: "boom", type: "server_error" }, status: 500 };
  const neverStream = Object.entries(HOLD_ENDPOINT_STREAMS)
    .filter(([, streams]) => !streams)
    .map(([endpoint]) => endpoint as NonNullable<FixtureMatch["endpoint"]>);

  it("mock.on with hold and a static error reply throws at add time", async () => {
    const m = await start();
    expect(() => m.on({ userMessage: "held" }, ERROR_REPLY, { hold: { afterFrames: 1 } })).toThrow(
      "hold is not supported on a error response: it cannot stream",
    );
    // Nothing was added: the request misses instead of being answered unheld.
    expect(m.getFixtures()).toHaveLength(0);
    const res = await postJson(m.url, "/v1/chat/completions", {
      model: "gpt-4o",
      stream: true,
      messages: [{ role: "user", content: "held" }],
    });
    expect(res.status).toBe(404);
  });

  it.each(neverStream)("mock.on with hold on endpoint %s throws at add time", (ep) => {
    const m = new LLMock();
    expect(() => m.on({ endpoint: ep }, { content: "x" }, { hold: { afterFrames: 1 } })).toThrow(
      `hold is not supported on endpoint "${ep}": its replies cannot stream`,
    );
    expect(m.getFixtures()).toHaveLength(0);
  });

  it("addFixture, addFixtures and prependFixture reject the same way", () => {
    const m = new LLMock();
    const held = {
      match: { userMessage: "x" },
      response: { image: { url: "https://example.com/a.png" } },
      hold: { afterFrames: 1 },
    };
    const msg = "hold is not supported on a image response: it cannot stream";
    expect(() => m.addFixture(held)).toThrow(msg);
    expect(() =>
      m.addFixtures([{ match: { userMessage: "ok" }, response: { content: "ok" } }, held]),
    ).toThrow(msg);
    expect(() => m.prependFixture(held)).toThrow(msg);
    expect(m.getFixtures()).toHaveLength(0);
  });

  it("a streamable fixture with hold still adds and holds", async () => {
    const m = await start((x) =>
      x.on({ userMessage: "held" }, CHAT_REPLY, { hold: { afterFrames: 1 } }),
    );
    expect(m.getFixtures()).toHaveLength(1);
    const pending = postJson(m.url, "/v1/chat/completions", {
      model: "gpt-4o",
      stream: true,
      messages: [{ role: "user", content: "held" }],
    });
    const held = await m.waitForHeld({ timeoutMs: 2000 });
    expect(held.framesSent).toBe(1);
    m.releaseStream(held.id, { all: true });
    expect((await pending).status).toBe(200);
  });

  it("a static error reply without hold adds and serves unchanged", async () => {
    const m = await start((x) => x.on({ userMessage: "plain" }, ERROR_REPLY));
    const res = await postJson(m.url, "/v1/chat/completions", {
      model: "gpt-4o",
      stream: false,
      messages: [{ role: "user", content: "plain" }],
    });
    expect(res.status).toBe(500);
    expect(res.body).toBe(
      '{"error":{"message":"boom","type":"server_error","param":null,"code":null}}',
    );
  });
});

describe("stream hold: createServer called directly", () => {
  const ERROR_REPLY = { error: { message: "boom", type: "server_error" }, status: 500 };
  let instance: ServerInstance | undefined;

  afterEach(async () => {
    const server = instance?.server;
    instance = undefined;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const post = (url: string, content: string, stream: boolean) =>
    postJson(url, "/v1/chat/completions", {
      model: "gpt-4o",
      stream,
      messages: [{ role: "user", content }],
    });

  it("a held static error fixture → createServer throws before the server starts", async () => {
    await expect(
      createServer(
        [{ match: { userMessage: "held" }, response: ERROR_REPLY, hold: { afterFrames: 1 } }],
        {
          port: 0,
        },
      ).then((started) => {
        instance = started;
      }),
    ).rejects.toThrow(new TypeError("hold is not supported on a error response: it cannot stream"));
    expect(instance).toBeUndefined();
  });

  it("a held fixture on an endpoint that never streams → createServer throws", async () => {
    await expect(
      createServer(
        [{ match: { endpoint: "image" }, response: { content: "x" }, hold: { afterFrames: 1 } }],
        { port: 0 },
      ).then((started) => {
        instance = started;
      }),
    ).rejects.toThrow('hold is not supported on endpoint "image": its replies cannot stream');
  });

  it("a streamable held fixture still starts and holds", async () => {
    instance = await createServer(
      [{ match: { userMessage: "held" }, response: CHAT_REPLY, hold: { afterFrames: 1 } }],
      { port: 0 },
    );
    const open = await openStream(instance.url, "/v1/chat/completions", {
      model: "gpt-4o",
      stream: true,
      messages: [{ role: "user", content: "held" }],
    });
    await open.waitFor((text) => sseData(text).length >= 1);
    await settle();
    expect(sseData(open.text())).toHaveLength(1);
    expect(open.ended()).toBe(false);
    open.destroy();
  });

  it("a static error fixture without hold is served unchanged", async () => {
    instance = await createServer([{ match: { userMessage: "plain" }, response: ERROR_REPLY }], {
      port: 0,
    });
    const res = await post(instance.url, "plain", false);
    expect(res.status).toBe(500);
    expect(res.body).toBe(
      '{"error":{"message":"boom","type":"server_error","param":null,"code":null}}',
    );
  });
});
