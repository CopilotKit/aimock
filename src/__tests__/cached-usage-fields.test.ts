import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { encodeEventStreamMessage } from "../aws-event-stream.js";
import { validateFixtures } from "../fixture-loader.js";
import { createServer, type ServerInstance } from "../server.js";
import type { Fixture } from "../types.js";

/**
 * Every provider surface that reports cached prompt tokens hands a scripted
 * fixture's cache counts back the way that provider sends them, and a recording
 * keeps them. The usage values are the providers' published examples:
 *
 * - Gemini: a real response recorded in Google's own gemini-cli tests
 *   (integration-tests/hooks-system.telemetry.responses). promptTokenCount
 *   includes the cached tokens; cachedContentTokenCount is absent on a miss.
 * - Bedrock Converse: TokenUsage and CacheDetail
 *   (docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_TokenUsage.html).
 *   inputTokens excludes cached tokens; cacheDetails is sorted 1h before 5m.
 * - OpenAI Chat: the prompt-caching guide's usage. DeepSeek's top-level
 *   prompt_cache_hit_tokens / prompt_cache_miss_tokens, Together's top-level
 *   cached_tokens, OpenRouter's prompt_tokens_details.cache_write_tokens.
 * - Responses (OpenAI, xAI): input_tokens_details.cached_tokens.
 * - Gemini Interactions: total_cached_tokens. Cohere v2: cached_tokens.
 */

const GEMINI_CACHE_HIT = {
  promptTokenCount: 12779,
  candidatesTokenCount: 24,
  totalTokenCount: 12874,
  cachedContentTokenCount: 12204,
  promptTokensDetails: [{ modality: "TEXT", tokenCount: 12779 }],
  cacheTokensDetails: [{ modality: "TEXT", tokenCount: 12204 }],
  thoughtsTokenCount: 71,
};

const CONVERSE_CACHE_WRITE = {
  inputTokens: 1741,
  outputTokens: 120,
  totalTokens: 2140,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 279,
  cacheDetails: [{ ttl: "5m", inputTokens: 279 }],
};

const OPENAI_CHAT_CACHE_HIT = {
  prompt_tokens: 2006,
  completion_tokens: 300,
  total_tokens: 2306,
  prompt_tokens_details: { cached_tokens: 1920 },
  completion_tokens_details: {
    reasoning_tokens: 0,
    accepted_prediction_tokens: 0,
    rejected_prediction_tokens: 0,
  },
};

const DEEPSEEK_CACHE_HIT = {
  prompt_tokens: 1900,
  completion_tokens: 50,
  total_tokens: 1950,
  prompt_tokens_details: { cached_tokens: 1856 },
  prompt_cache_hit_tokens: 1856,
  prompt_cache_miss_tokens: 44,
};

const TOGETHER_CACHE_HIT = {
  prompt_tokens: 1200,
  completion_tokens: 30,
  total_tokens: 1230,
  cached_tokens: 1024,
};

const CHAT_CACHE_WRITE = {
  prompt_tokens: 10339,
  completion_tokens: 60,
  total_tokens: 10399,
  prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 10318 },
};

const RESPONSES_CACHE_HIT = {
  input_tokens: 1500,
  input_tokens_details: { cached_tokens: 1280 },
  output_tokens: 40,
  output_tokens_details: { reasoning_tokens: 12 },
  total_tokens: 1540,
};

function fixture(userMessage: string, usage: Record<string, unknown>): Fixture {
  return { match: { userMessage }, response: { content: "Cached answer.", usage } } as Fixture;
}

const FIXTURES: Fixture[] = [
  fixture("gemini cache hit", GEMINI_CACHE_HIT),
  fixture("gemini cache miss", { promptTokenCount: 10, candidatesTokenCount: 5 }),
  fixture("converse cache write", CONVERSE_CACHE_WRITE),
  fixture("converse two ttls", {
    inputTokens: 40,
    outputTokens: 10,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 1179,
    cacheDetails: [
      { ttl: "5m", inputTokens: 279 },
      { ttl: "1h", inputTokens: 900 },
    ],
  }),
  fixture("converse cache read", {
    inputTokens: 12,
    outputTokens: 120,
    cacheReadInputTokens: 2008,
    cacheWriteInputTokens: 0,
  }),
  fixture("converse cache miss", { input_tokens: 10, output_tokens: 5 }),
  fixture("chat cache hit", OPENAI_CHAT_CACHE_HIT),
  fixture("deepseek cache hit", DEEPSEEK_CACHE_HIT),
  fixture("together cache hit", TOGETHER_CACHE_HIT),
  fixture("chat cache write", CHAT_CACHE_WRITE),
  fixture("chat cache miss", { prompt_tokens: 10, completion_tokens: 5 }),
  fixture("responses cache hit", RESPONSES_CACHE_HIT),
  fixture("interactions cache hit", {
    total_input_tokens: 12779,
    total_cached_tokens: 12204,
    cached_tokens_by_modality: [{ modality: "text", tokens: 12204 }],
    total_output_tokens: 24,
  }),
  fixture("cohere cache hit", { input_tokens: 1200, output_tokens: 30, cached_tokens: 1024 }),
];

let instance: ServerInstance | undefined;
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  if (instance) await new Promise<void>((resolve) => instance?.server.close(() => resolve()));
  instance = undefined;
  while (closers.length > 0) await closers.pop()?.();
});

async function serve(fixtures: Fixture[] = FIXTURES): Promise<string> {
  instance = await createServer(fixtures, { port: 0 });
  return instance.url;
}

async function post(url: string, body: object): Promise<{ status: number; text: string }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

async function postBytes(url: string, body: object): Promise<Buffer> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return Buffer.from(await res.arrayBuffer());
}

function sseData(text: string): Record<string, unknown>[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

/** The frames of an AWS event stream: each one's event type and JSON payload. */
function eventFrames(buf: Buffer): { type: string; payload: Record<string, unknown> }[] {
  const out: { type: string; payload: Record<string, unknown> }[] = [];
  let at = 0;
  while (at + 12 <= buf.length) {
    const total = buf.readUInt32BE(at);
    const headersLength = buf.readUInt32BE(at + 4);
    const headers: Record<string, string> = {};
    let h = at + 12;
    const end = h + headersLength;
    while (h < end) {
      const nameLength = buf.readUInt8(h);
      const name = buf.subarray(h + 1, h + 1 + nameLength).toString("utf8");
      h += 2 + nameLength;
      const valueLength = buf.readUInt16BE(h);
      headers[name] = buf.subarray(h + 2, h + 2 + valueLength).toString("utf8");
      h += 2 + valueLength;
    }
    const payload = buf.subarray(end, at + total - 4).toString("utf8");
    out.push({ type: headers[":event-type"], payload: payload ? JSON.parse(payload) : {} });
    at += total;
  }
  return out;
}

const geminiAsk = (text: string) => ({ contents: [{ role: "user", parts: [{ text }] }] });
const converseAsk = (text: string) => ({ messages: [{ role: "user", content: [{ text }] }] });
const chatAsk = (text: string, extra: object = {}) => ({
  model: "gpt-4o",
  messages: [{ role: "user", content: text }],
  ...extra,
});

describe("Gemini and Vertex hand back a scripted cache hit as Gemini reports it", () => {
  const exact = `"usageMetadata":${JSON.stringify(GEMINI_CACHE_HIT)}`;

  it("generateContent", async () => {
    const url = await serve();
    const res = await post(
      `${url}/v1beta/models/gemini-2.5-flash:generateContent`,
      geminiAsk("gemini cache hit"),
    );
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text).usageMetadata).toEqual(GEMINI_CACHE_HIT);
    expect(res.text).toContain(exact);
  });

  it("streamGenerateContent carries it on the last chunk", async () => {
    const url = await serve();
    const res = await post(
      `${url}/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse`,
      geminiAsk("gemini cache hit"),
    );
    expect(res.status).toBe(200);
    const chunks = sseData(res.text);
    expect(chunks.at(-1)?.usageMetadata).toEqual(GEMINI_CACHE_HIT);
    expect(res.text).toContain(exact);
  });

  it("Vertex generateContent and streamGenerateContent", async () => {
    const url = await serve();
    const base = `${url}/v1/projects/p/locations/us-central1/publishers/google/models/gemini-2.5-flash`;
    const whole = await post(`${base}:generateContent`, geminiAsk("gemini cache hit"));
    expect(JSON.parse(whole.text).usageMetadata).toEqual(GEMINI_CACHE_HIT);
    const streamed = await post(
      `${base}:streamGenerateContent?alt=sse`,
      geminiAsk("gemini cache hit"),
    );
    expect(sseData(streamed.text).at(-1)?.usageMetadata).toEqual(GEMINI_CACHE_HIT);
  });

  it("a miss carries no cache count, as Gemini omits it", async () => {
    const url = await serve();
    const res = await post(
      `${url}/v1beta/models/gemini-2.5-flash:generateContent`,
      geminiAsk("gemini cache miss"),
    );
    expect(JSON.parse(res.text).usageMetadata).toEqual({
      promptTokenCount: 10,
      candidatesTokenCount: 5,
      totalTokenCount: 15,
    });
  });
});

describe("Bedrock Converse hands back scripted cache reads and writes as Converse reports them", () => {
  const model = "anthropic.claude-sonnet-5-5";

  it("Converse body", async () => {
    const url = await serve();
    const res = await post(`${url}/model/${model}/converse`, converseAsk("converse cache write"));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text).usage).toEqual(CONVERSE_CACHE_WRITE);
    expect(res.text).toContain(`"usage":${JSON.stringify(CONVERSE_CACHE_WRITE)}`);
  });

  it("ConverseStream metadata event", async () => {
    const url = await serve();
    const frames = eventFrames(
      await postBytes(`${url}/model/${model}/converse-stream`, converseAsk("converse cache write")),
    );
    const metadata = frames.find((frame) => frame.type === "metadata");
    expect(metadata?.payload.usage).toEqual(CONVERSE_CACHE_WRITE);
  });

  it("cacheDetails comes back 1h before 5m, and the total counts every input token", async () => {
    const url = await serve();
    const res = await post(`${url}/model/${model}/converse`, converseAsk("converse two ttls"));
    expect(JSON.parse(res.text).usage).toEqual({
      inputTokens: 40,
      outputTokens: 10,
      totalTokens: 1229,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 1179,
      cacheDetails: [
        { ttl: "1h", inputTokens: 900 },
        { ttl: "5m", inputTokens: 279 },
      ],
    });
    const read = await post(`${url}/model/${model}/converse`, converseAsk("converse cache read"));
    expect(JSON.parse(read.text).usage).toEqual({
      inputTokens: 12,
      outputTokens: 120,
      totalTokens: 2140,
      cacheReadInputTokens: 2008,
      cacheWriteInputTokens: 0,
    });
  });

  it("a fixture with no cache counts keeps Converse's three counts", async () => {
    const url = await serve();
    const res = await post(`${url}/model/${model}/converse`, converseAsk("converse cache miss"));
    expect(JSON.parse(res.text).usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });
  });
});

describe("Chat Completions hands back each compatible provider's cache counts as scripted", () => {
  it.each([
    ["OpenAI", "chat cache hit", OPENAI_CHAT_CACHE_HIT],
    ["DeepSeek", "deepseek cache hit", DEEPSEEK_CACHE_HIT],
    ["Together", "together cache hit", TOGETHER_CACHE_HIT],
    ["cache writes", "chat cache write", CHAT_CACHE_WRITE],
  ] as const)("%s, whole and streamed", async (_name, ask, usage) => {
    const url = await serve();
    const whole = await post(`${url}/v1/chat/completions`, chatAsk(ask));
    expect(whole.status).toBe(200);
    expect(JSON.parse(whole.text).usage).toEqual(usage);
    expect(whole.text).toContain(`"usage":${JSON.stringify(usage)}`);
    const streamed = await post(
      `${url}/v1/chat/completions`,
      chatAsk(ask, { stream: true, stream_options: { include_usage: true } }),
    );
    const last = sseData(streamed.text).filter((chunk) => chunk.usage);
    expect(last.at(-1)?.usage).toEqual(usage);
  });

  it("OpenRouter keeps cache writes and top-level counters", async () => {
    const url = await serve();
    const res = await post(`${url}/api/v1/chat/completions`, {
      ...chatAsk("deepseek cache hit"),
      model: "deepseek/deepseek-chat",
    });
    expect(JSON.parse(res.text).usage).toMatchObject(DEEPSEEK_CACHE_HIT);
    const write = await post(`${url}/api/v1/chat/completions`, {
      ...chatAsk("chat cache write"),
      model: "openai/gpt-4o",
    });
    expect(JSON.parse(write.text).usage).toMatchObject(CHAT_CACHE_WRITE);
  });

  it("a fixture with no cache counts carries no breakdown", async () => {
    const url = await serve();
    const res = await post(`${url}/v1/chat/completions`, chatAsk("chat cache miss"));
    expect(JSON.parse(res.text).usage).toEqual({
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
    });
  });
});

describe("the other cache-reporting surfaces", () => {
  it("Responses keeps input_tokens_details.cached_tokens", async () => {
    const url = await serve();
    const res = await post(`${url}/v1/responses`, {
      model: "grok-4",
      input: "responses cache hit",
    });
    expect(JSON.parse(res.text).usage).toEqual(RESPONSES_CACHE_HIT);
  });

  it("Gemini Interactions keeps total_cached_tokens", async () => {
    const url = await serve();
    const res = await post(`${url}/v1beta/interactions`, {
      model: "gemini-2.5-flash",
      input: "interactions cache hit",
      stream: false,
    });
    expect(JSON.parse(res.text).usage).toEqual({
      total_input_tokens: 12779,
      total_output_tokens: 24,
      total_tokens: 12803,
      total_cached_tokens: 12204,
      cached_tokens_by_modality: [{ modality: "text", tokens: 12204 }],
    });
  });

  it("Cohere v2 keeps cached_tokens", async () => {
    const url = await serve();
    const res = await post(`${url}/v2/chat`, {
      model: "command-a",
      messages: [{ role: "user", content: "cohere cache hit" }],
    });
    expect(JSON.parse(res.text).usage).toMatchObject({
      tokens: { input_tokens: 1200, output_tokens: 30 },
      cached_tokens: 1024,
    });
  });
});

describe("fixtures carrying the providers' cache fields load", () => {
  it("accepts every published example and rejects a malformed list", () => {
    const errors = validateFixtures(FIXTURES).filter((result) => result.severity === "error");
    expect(errors).toEqual([]);
    const bad = validateFixtures([
      fixture("bad", { cacheDetails: [{ ttl: 5, inputTokens: "279" }] }),
      fixture("bad list", { cacheTokensDetails: { modality: "TEXT" } }),
    ]).filter((result) => result.severity === "error");
    expect(bad.map((result) => result.fixtureIndex)).toEqual([0, 0, 1]);
  });
});

describe("a recording keeps the cache counts the provider reported", () => {
  async function upstream(contentType: string, body: string | Buffer): Promise<string> {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": contentType });
      res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }

  async function recordThenServe(
    provider: "gemini" | "bedrock",
    upstreamUrl: string,
    route: string,
    ask: object,
  ): Promise<string> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-cached-usage-"));
    closers.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
    const recorder = await createServer([], {
      port: 0,
      record: { providers: { [provider]: upstreamUrl }, fixturePath: dir },
    });
    closers.push(() => new Promise<void>((resolve) => recorder.server.close(() => resolve())));
    const recorded = await fetch(`${recorder.url}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(ask),
    });
    expect(recorded.status).toBe(200);
    await recorded.arrayBuffer();
    const files = fs.readdirSync(dir).filter((one) => one.endsWith(".json"));
    expect(files).toHaveLength(1);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, files[0]), "utf8")) as {
      fixtures: Fixture[];
    };
    expect(validateFixtures(saved.fixtures).filter((r) => r.severity === "error")).toEqual([]);
    return serve(saved.fixtures);
  }

  const geminiBody = {
    candidates: [
      { content: { role: "model", parts: [{ text: "Cached answer." }] }, finishReason: "STOP" },
    ],
    usageMetadata: GEMINI_CACHE_HIT,
    modelVersion: "gemini-2.5-flash",
  };

  it("Gemini generateContent", async () => {
    const route = "/v1beta/models/gemini-2.5-flash:generateContent";
    const url = await recordThenServe(
      "gemini",
      await upstream("application/json", JSON.stringify(geminiBody)),
      route,
      geminiAsk("record gemini"),
    );
    const res = await post(`${url}${route}`, geminiAsk("record gemini"));
    expect(JSON.parse(res.text).usageMetadata).toEqual(GEMINI_CACHE_HIT);
  });

  it("Gemini streamGenerateContent", async () => {
    const first = {
      candidates: [{ content: { role: "model", parts: [{ text: "Cached " }] } }],
      usageMetadata: { promptTokenCount: 12779, totalTokenCount: 12779 },
    };
    const sse = `data: ${JSON.stringify(first)}\r\n\r\ndata: ${JSON.stringify({
      ...geminiBody,
      candidates: [
        { content: { role: "model", parts: [{ text: "answer." }] }, finishReason: "STOP" },
      ],
    })}\r\n\r\n`;
    const route = "/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse";
    const url = await recordThenServe(
      "gemini",
      await upstream("text/event-stream", sse),
      route,
      geminiAsk("record gemini stream"),
    );
    const res = await post(`${url}${route}`, geminiAsk("record gemini stream"));
    expect(sseData(res.text).at(-1)?.usageMetadata).toEqual(GEMINI_CACHE_HIT);
  });

  it("Bedrock Converse", async () => {
    const body = {
      output: { message: { role: "assistant", content: [{ text: "Cached answer." }] } },
      stopReason: "end_turn",
      usage: CONVERSE_CACHE_WRITE,
      metrics: { latencyMs: 412 },
    };
    const route = "/model/anthropic.claude-sonnet-5-5/converse";
    const url = await recordThenServe(
      "bedrock",
      await upstream("application/json", JSON.stringify(body)),
      route,
      converseAsk("record converse"),
    );
    const res = await post(`${url}${route}`, converseAsk("record converse"));
    expect(JSON.parse(res.text).usage).toEqual(CONVERSE_CACHE_WRITE);
  });

  it("Bedrock ConverseStream", async () => {
    const stream = Buffer.concat([
      encodeEventStreamMessage("messageStart", { role: "assistant" }),
      encodeEventStreamMessage("contentBlockDelta", {
        contentBlockIndex: 0,
        delta: { text: "Cached answer." },
      }),
      encodeEventStreamMessage("contentBlockStop", { contentBlockIndex: 0 }),
      encodeEventStreamMessage("messageStop", { stopReason: "end_turn" }),
      encodeEventStreamMessage("metadata", {
        usage: CONVERSE_CACHE_WRITE,
        metrics: { latencyMs: 412 },
      }),
    ]);
    const route = "/model/anthropic.claude-sonnet-5-5/converse-stream";
    const url = await recordThenServe(
      "bedrock",
      await upstream("application/vnd.amazon.eventstream", stream),
      route,
      converseAsk("record converse stream"),
    );
    const frames = eventFrames(
      await postBytes(`${url}${route}`, converseAsk("record converse stream")),
    );
    expect(frames.find((frame) => frame.type === "metadata")?.payload.usage).toEqual(
      CONVERSE_CACHE_WRITE,
    );
  });
});
