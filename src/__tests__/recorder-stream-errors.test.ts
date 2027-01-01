import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";
import type { AimockPolicy, RecordProviderKey } from "../types.js";

// A provider that answers 200, starts to stream and then fails sends the error
// inside the stream. With `policy.recordedStreamErrors: "keep"` that error is
// recorded like an error status: a retry while recording reaches the provider,
// and replay sends the partial reply and the error once, then the answer.

type Json = Record<string, unknown>;

interface Wire {
  provider: RecordProviderKey;
  path: string;
  headers: Record<string, string>;
  body: Json;
  /** The stream that fails after some text, as the provider sends it. */
  failed: string;
  /** The stream that answers the retry. */
  answer: string;
  /** Text only `failed` has: the error. */
  error: string;
}

const sse = (...events: Json[]): string =>
  events
    .map((e) => `${e.type ? `event: ${String(e.type)}\n` : ""}data: ${JSON.stringify(e)}\n\n`)
    .join("");
const ndjson = (...events: Json[]): string => events.map((e) => `${JSON.stringify(e)}\n`).join("");

const MESSAGES = [{ role: "user", content: "hello" }];
const BEARER = { Authorization: "Bearer sk-test" };

const claudeText = (text: string): Json[] => [
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-5",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 1 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
];
const claudeEnd: Json[] = [
  { type: "content_block_stop", index: 0 },
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 2 },
  },
  { type: "message_stop" },
];
const chatChunk = (content: string, finish: string | null = null): Json => ({
  id: "chatcmpl-1",
  object: "chat.completion.chunk",
  created: 1,
  model: "gpt-4o",
  choices: [{ index: 0, delta: { content }, finish_reason: finish }],
});
const geminiChunk = (text: string, finish?: string): Json => ({
  candidates: [
    {
      content: { role: "model", parts: [{ text }] },
      index: 0,
      ...(finish && { finishReason: finish }),
    },
  ],
});
const interactionText = (text: string): Json[] => [
  { event_type: "interaction.created", interaction: { id: "int_1", status: "in_progress" } },
  { event_type: "step.start", index: 0, step: { type: "model_output" } },
  { event_type: "step.delta", index: 0, delta: { type: "text", text } },
];
const cohereDelta = (text: string): Json => ({
  type: "content-delta",
  index: 0,
  delta: { message: { content: { text } } },
});

const wires: Record<string, Wire> = {
  "Claude Messages": {
    provider: "anthropic",
    path: "/v1/messages",
    headers: { "x-api-key": "test", "anthropic-version": "2023-06-01" },
    body: { model: "claude-sonnet-4-5", max_tokens: 50, stream: true, messages: MESSAGES },
    failed: sse(...claudeText("Once upon"), {
      type: "error",
      error: { type: "overloaded_error", message: "Overloaded" },
    }),
    answer: sse(...claudeText("The end."), ...claudeEnd),
    error: '{"type":"overloaded_error","message":"Overloaded"}',
  },
  "Chat Completions": {
    provider: "openai",
    path: "/v1/chat/completions",
    headers: BEARER,
    body: { model: "gpt-4o", stream: true, messages: MESSAGES },
    failed: sse(chatChunk("Once upon"), {
      error: { message: "The server had an error", type: "server_error", param: null, code: null },
    }),
    answer: `${sse(chatChunk("The end."), chatChunk("", "stop"))}data: [DONE]\n\n`,
    error: '"The server had an error"',
  },
  Responses: {
    provider: "openai",
    path: "/v1/responses",
    headers: BEARER,
    body: { model: "gpt-4o", stream: true, input: MESSAGES },
    failed: sse(
      { type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, delta: "Once upon" },
      {
        type: "response.failed",
        response: {
          id: "resp_1",
          status: "failed",
          error: { code: "server_error", message: "The model failed" },
          output: [],
        },
      },
    ),
    answer: sse(
      { type: "response.created", response: { id: "resp_2", status: "in_progress", output: [] } },
      { type: "response.output_text.delta", item_id: "msg_2", output_index: 0, delta: "The end." },
      { type: "response.completed", response: { id: "resp_2", status: "completed", output: [] } },
    ),
    error: '{"code":"server_error","message":"The model failed"}',
  },
  Gemini: {
    provider: "gemini",
    path: "/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    headers: { "x-goog-api-key": "test" },
    body: { contents: [{ role: "user", parts: [{ text: "hello" }] }] },
    failed: sse(geminiChunk("Once upon"), {
      error: { code: 503, message: "The model is overloaded.", status: "UNAVAILABLE" },
    }),
    answer: sse(geminiChunk("The end.", "STOP")),
    error: '{"code":503,"message":"The model is overloaded.","status":"UNAVAILABLE"}',
  },
  "Gemini Interactions": {
    provider: "gemini",
    path: "/v1beta/interactions",
    headers: { "x-goog-api-key": "test" },
    body: { model: "gemini-2.5-flash", stream: true, input: "hello" },
    failed: sse(...interactionText("Once upon"), {
      event_type: "error",
      error: { code: "service_unavailable", message: "The model is overloaded." },
    }),
    answer: sse(
      ...interactionText("The end."),
      { event_type: "step.stop", index: 0 },
      { event_type: "interaction.completed", interaction: { id: "int_1", status: "completed" } },
    ),
    error: '{"code":"service_unavailable","message":"The model is overloaded."}',
  },
  Cohere: {
    provider: "cohere",
    path: "/v2/chat",
    headers: BEARER,
    body: { model: "command-a-03-2025", stream: true, messages: MESSAGES },
    failed: sse(cohereDelta("Once upon"), {
      type: "message-end",
      delta: { error: "generation failed", finish_reason: "ERROR" },
    }),
    answer: sse(cohereDelta("The end."), {
      type: "message-end",
      delta: { finish_reason: "COMPLETE" },
    }),
    error: '{"error":"generation failed","finish_reason":"ERROR"}',
  },
  Ollama: {
    provider: "ollama",
    path: "/api/chat",
    headers: {},
    body: { model: "llama3.2", stream: true, messages: MESSAGES },
    failed: ndjson(
      { model: "llama3.2", message: { role: "assistant", content: "Once upon" }, done: false },
      { error: "an error was encountered while running the model" },
    ),
    answer: ndjson(
      { model: "llama3.2", message: { role: "assistant", content: "The end." }, done: false },
      { model: "llama3.2", message: { role: "assistant", content: "" }, done: true },
    ),
    error: '{"error":"an error was encountered while running the model"}',
  },
};

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A provider that streams each of `bodies` in turn and counts its requests. */
async function provider(wire: Wire, bodies: string[], holdOpenMs = 0) {
  let hits = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const body = bodies[Math.min(hits++, bodies.length - 1)];
      res.writeHead(200, {
        "Content-Type": wire.provider === "ollama" ? "application/x-ndjson" : "text/event-stream",
      });
      res.write(body);
      setTimeout(() => res.end(), holdOpenMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, hits: () => hits };
}

async function start(options: ConstructorParameters<typeof LLMock>[0], fixtureDir?: string) {
  const mock = new LLMock({ port: 0, logLevel: "silent", ...options });
  if (fixtureDir) mock.loadFixtureDir(fixtureDir);
  await mock.start();
  cleanups.push(() => mock.stop());
  return mock;
}

async function recorder(wire: Wire, url: string, policy?: AimockPolicy) {
  const fixturePath = mkdtempSync(join(tmpdir(), "aimock-stream-errors-"));
  cleanups.push(() => rmSync(fixturePath, { recursive: true, force: true }));
  const record = { providers: { [wire.provider]: url }, fixturePath };
  return { mock: await start({ record, ...(policy && { policy }) }), fixturePath };
}

const request = (mock: LLMock, wire: Wire, init: RequestInit = {}) =>
  fetch(`${mock.url}${wire.path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...wire.headers },
    body: JSON.stringify(wire.body),
    ...init,
  });

async function ask(mock: LLMock, wire: Wire): Promise<string> {
  const res = await request(mock, wire);
  expect(res.status).toBe(200);
  return res.text();
}

const KEEP: AimockPolicy = { recordedStreamErrors: "keep" };

describe("recording a provider error inside a stream", () => {
  it.each(Object.entries(wires))("%s: a retry reaches the provider", async (_, wire) => {
    const upstream = await provider(wire, [wire.failed, wire.answer]);
    const { mock, fixturePath } = await recorder(wire, upstream.url, KEEP);

    expect(await ask(mock, wire)).toBe(wire.failed);
    expect(await ask(mock, wire)).toBe(wire.answer);
    expect(upstream.hits()).toBe(2);

    const replay = await start({ strict: true }, fixturePath);
    expect(await ask(replay, wire)).toBe(wire.failed);
    for (let i = 0; i < 2; i++) {
      const answer = await ask(replay, wire);
      expect(answer).toContain("The end.");
      expect(answer).not.toContain(wire.error);
    }
  });

  it.each(Object.entries(wires))("%s: by default the error is not recorded", async (_, wire) => {
    const upstream = await provider(wire, [wire.failed, wire.answer]);
    const { mock, fixturePath } = await recorder(wire, upstream.url);

    expect(await ask(mock, wire)).toBe(wire.failed);
    expect(await ask(mock, wire)).not.toContain(wire.error);
    expect(upstream.hits()).toBe(1);

    const replay = await start({ strict: true }, fixturePath);
    expect(await ask(replay, wire)).not.toContain(wire.error);
  });

  it.each(Object.entries(wires))("%s: a complete stream is recorded as before", async (_, wire) => {
    const upstream = await provider(wire, [wire.answer]);
    const { mock } = await recorder(wire, upstream.url, KEEP);

    await ask(mock, wire);
    await ask(mock, wire);

    expect(upstream.hits()).toBe(1);
    expect(mock.getFixtures()[0].response).not.toHaveProperty("raw");
  });

  it("records the error when the client stops reading at it", async () => {
    const wire = wires["Claude Messages"];
    const upstream = await provider(wire, [wire.failed, wire.answer], 300);
    const { mock, fixturePath } = await recorder(wire, upstream.url, KEEP);

    // The SDKs throw on the error event and close the connection there.
    const abort = new AbortController();
    const res = await request(mock, wire, { signal: abort.signal });
    const reader = res.body!.getReader();
    let seen = "";
    while (!seen.includes(wire.error)) {
      seen += new TextDecoder().decode((await reader.read()).value);
    }
    abort.abort();
    await expect.poll(() => readdirSync(fixturePath).length).toBe(1);

    expect(await ask(mock, wire)).toBe(wire.answer);
    const replay = await start({ strict: true }, fixturePath);
    expect(await ask(replay, wire)).toBe(wire.failed);
  });

  it("closes the provider's stream when the client leaves at the error", async () => {
    const wire = wires["Claude Messages"];
    let upstreamClosed = false;
    // A provider that never ends its stream: the pings keep the idle timeout from firing.
    const server = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(wire.failed);
      const pings = setInterval(() => res.write(": ping\n\n"), 20);
      res.on("close", () => {
        clearInterval(pings);
        upstreamClosed = true;
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    });
    const { port } = server.address() as { port: number };
    const { mock, fixturePath } = await recorder(wire, `http://127.0.0.1:${port}`, KEEP);

    const abort = new AbortController();
    const res = await request(mock, wire, { signal: abort.signal });
    const reader = res.body!.getReader();
    let seen = "";
    while (!seen.includes(wire.error)) {
      seen += new TextDecoder().decode((await reader.read()).value);
    }
    abort.abort();

    await expect.poll(() => upstreamClosed, { timeout: 2000 }).toBe(true);
    await expect.poll(() => readdirSync(fixturePath).length).toBe(1);
    const replay = await start({ strict: true }, fixturePath);
    expect(await ask(replay, wire)).toBe(wire.failed);
  });

  it("replays an untyped error frame on the Claude wire as an error event", async () => {
    const wire = wires["Claude Messages"];
    const bare = { error: { message: "Timed out waiting for the generation to start." } };
    const upstream = await provider(wire, [sse(...claudeText("Once upon"), bare)]);
    const { mock, fixturePath } = await recorder(wire, upstream.url, KEEP);
    await ask(mock, wire);

    const replay = await start({ strict: true }, fixturePath);
    expect(await ask(replay, wire)).toBe(
      sse(...claudeText("Once upon"), { type: "error", ...bare }),
    );
  });

  it("sends [DONE] after the error only if the provider did", async () => {
    const wire = wires["Chat Completions"];
    const failed = `${wire.failed}data: [DONE]\n\n`;
    const upstream = await provider(wire, [failed]);
    const { mock, fixturePath } = await recorder(wire, upstream.url, KEEP);
    await ask(mock, wire);

    const replay = await start({ strict: true }, fixturePath);
    expect(await ask(replay, wire)).toBe(failed);
  });

  it("can be turned on for one request", async () => {
    const wire = wires.Gemini;
    const upstream = await provider(wire, [wire.failed, wire.answer]);
    const { mock } = await recorder(wire, upstream.url);
    const headers = {
      "Content-Type": "application/json",
      ...wire.headers,
      "X-AIMock-Policy": "recordedStreamErrors=keep",
    };

    await (await request(mock, wire, { headers })).text();
    await ask(mock, wire);

    expect(upstream.hits()).toBe(2);
  });
});
