/**
 * Record and replay keep OpenAI's usage breakdowns exactly as the provider
 * sent them: the cache-read count (`input_tokens_details.cached_tokens` on
 * the Responses API, `prompt_tokens_details.cached_tokens` on Chat
 * Completions) and the reasoning count (`output_tokens_details` /
 * `completion_tokens_details`).
 *
 * Before this, the recorder saved a Responses turn's usage as only
 * `{input_tokens, output_tokens, total_tokens}` (non-streamed), saved no usage
 * at all for a streamed Responses turn, and replay served neither breakdown on
 * Responses nor on direct Chat Completions. A test that checks how much of a
 * run's input the provider read from its cache could not see the cache.
 *
 * The usage shapes follow OpenAI's API reference (Responses `ResponseUsage`,
 * Chat Completions `CompletionUsage`, read 2026-12-11). The three Responses
 * steps carry the input and cached counts of a real recorded run (gpt-6-luna,
 * non-streamed, `store: false`, `prompt_cache_key` set).
 */

import { afterEach, describe, expect, it } from "vitest";
import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer, type ServerInstance } from "../server.js";
import { loadFixtureFile, loadFixturesFromDir, validateFixtures } from "../fixture-loader.js";

type Json = Record<string, unknown>;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-usage-details-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function serve(...args: Parameters<typeof createServer>): Promise<ServerInstance> {
  const instance = await createServer(...args);
  cleanups.push(() => new Promise<void>((resolve) => instance.server.close(() => resolve())));
  return instance;
}

async function post(url: string, body: Json): Promise<{ status: number; text: string }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

/** The data frames of an SSE body, without `[DONE]`. */
function frames(sse: string): Json[] {
  return sse
    .split("\n\n")
    .map((block) => block.split("\n").find((line) => line.startsWith("data: ")))
    .filter((line): line is string => !!line && !line.includes("[DONE]"))
    .map((line) => JSON.parse(line.slice(6)) as Json);
}

// ---------------------------------------------------------------------------
// OpenAI Responses
// ---------------------------------------------------------------------------

/** OpenAI's Responses usage, in the wire's own key order. */
function responsesUsage(input: number, cached: number, output: number, reasoning: number): Json {
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: reasoning },
    total_tokens: input + output,
  };
}

/** Steps 2, 14 and 15 of the recorded run: input and cached are real. */
const STEPS: Array<{ say: string; usage: Json }> = [
  { say: "step 2", usage: responsesUsage(8292, 7520, 41, 0) },
  { say: "step 14", usage: responsesUsage(11039, 6810, 87, 64) },
  { say: "step 15", usage: responsesUsage(11769, 11007, 52, 0) },
];

function responsesBody(text: string, usage: Json): Json {
  return {
    id: "resp_1",
    object: "response",
    created_at: 1765500000,
    status: "completed",
    model: "gpt-6-luna",
    output: [
      {
        type: "message",
        id: "msg_1",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ],
    store: false,
    usage,
  };
}

function responsesStream(text: string, usage: Json): string {
  const body = responsesBody(text, usage);
  const events: Json[] = [
    { type: "response.created", response: { ...body, status: "in_progress", usage: null } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
    { type: "response.completed", response: body },
  ];
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

/** A fake OpenAI that answers each step with that step's real usage. */
async function fakeOpenAI(stream: boolean): Promise<string> {
  return listen((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const request = JSON.parse(Buffer.concat(chunks).toString()) as { input: Json[] };
      const say = String(request.input.at(-1)?.content);
      const step = STEPS.find((s) => s.say === say)!;
      res.writeHead(200, { "Content-Type": stream ? "text/event-stream" : "application/json" });
      res.end(
        stream
          ? responsesStream(`ok ${say}`, step.usage)
          : JSON.stringify(responsesBody(`ok ${say}`, step.usage)),
      );
    });
  });
}

function responsesRequest(say: string, stream: boolean): Json {
  return {
    model: "gpt-6-luna",
    input: [{ role: "user", content: say }],
    store: false,
    prompt_cache_key: "run-1",
    stream,
  };
}

/** The usage a Responses replay served, streamed or not. */
async function replayResponsesUsage(url: string, say: string, stream: boolean): Promise<Json> {
  const res = await post(`${url}/v1/responses`, responsesRequest(say, stream));
  expect(res.status).toBe(200);
  if (!stream) return (JSON.parse(res.text) as { usage: Json }).usage;
  const completed = frames(res.text).find((f) => f.type === "response.completed");
  return (completed!.response as { usage: Json }).usage;
}

describe("OpenAI Responses usage breakdowns survive record and replay", () => {
  for (const recordedStream of [false, true]) {
    it(`a ${recordedStream ? "streamed" : "non-streamed"} recording replays cached and reasoning tokens as recorded`, async () => {
      const fixturePath = tmpDir();
      const recorder = await serve([], {
        port: 0,
        record: { providers: { openai: await fakeOpenAI(recordedStream) }, fixturePath },
      });
      for (const step of STEPS) {
        const res = await post(
          `${recorder.url}/v1/responses`,
          responsesRequest(step.say, recordedStream),
        );
        expect(res.status).toBe(200);
      }

      const fixtures = loadFixturesFromDir(fixturePath);
      expect(fixtures).toHaveLength(STEPS.length);
      expect(validateFixtures(fixtures).filter((r) => r.severity === "error")).toEqual([]);

      const replay = await serve(fixtures, { port: 0 });
      for (const step of STEPS) {
        for (const replayStream of [false, true]) {
          const usage = await replayResponsesUsage(replay.url, step.say, replayStream);
          expect(usage).toEqual(step.usage);
          // The wire's own key order: each breakdown after its count.
          expect(Object.keys(usage)).toEqual(Object.keys(step.usage));
        }
      }
    });
  }

  it("a fixture written by hand replays its breakdowns, nested ones included", async () => {
    const usage = {
      input_tokens: 11039,
      input_tokens_details: {
        cached_tokens: 6810,
        cache_write_tokens: 4229,
        cache_write_tokens_details: { ttl_30m_tokens: 4229, ttl_12h_tokens: 0 },
      },
      output_tokens: 87,
      output_tokens_details: { reasoning_tokens: 64 },
      total_tokens: 11126,
    };
    const file = path.join(tmpDir(), "hand.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        fixtures: [{ match: { userMessage: "step 14" }, response: { content: "ok", usage } }],
      }),
    );
    const fixtures = loadFixtureFile(file);
    expect(validateFixtures(fixtures).filter((r) => r.severity === "error")).toEqual([]);

    const replay = await serve(fixtures, { port: 0 });
    for (const stream of [false, true]) {
      expect(await replayResponsesUsage(replay.url, "step 14", stream)).toEqual(usage);
    }
  });

  it("a breakdown missing its required count replays it as 0", async () => {
    const replay = await serve(
      [
        {
          match: { userMessage: "hi" },
          response: {
            content: "ok",
            usage: {
              input_tokens: 10,
              input_tokens_details: { cache_write_tokens: 3 },
              output_tokens: 2,
              output_tokens_details: {},
              total_tokens: 12,
            },
          },
        },
      ],
      { port: 0 },
    );
    const usage = await replayResponsesUsage(replay.url, "hi", false);
    expect(usage.input_tokens_details).toEqual({ cache_write_tokens: 3, cached_tokens: 0 });
    expect(usage.output_tokens_details).toEqual({ reasoning_tokens: 0 });
  });

  // OpenAI always sends both breakdowns, and its own `ResponseUsage` type requires them
  // (`input_tokens_details.cached_tokens` and `.cache_write_tokens`,
  // `output_tokens_details.reasoning_tokens`). A client that reads them, as AG2 does, failed on
  // aimock's usage without them: `'NoneType' object has no attribute 'cache_write_tokens_details'`.
  it("a fixture without breakdowns, or without usage, is given OpenAI's required ones at 0", async () => {
    const replay = await serve(
      [
        {
          match: { userMessage: "counted" },
          response: { content: "ok", usage: { input_tokens: 5, output_tokens: 3 } },
        },
        { match: { userMessage: "uncounted" }, response: { content: "ok" } },
        {
          match: { userMessage: "call" },
          response: { toolCalls: [{ name: "look_up", arguments: "{}" }] },
        },
      ],
      { port: 0 },
    );
    for (const stream of [false, true]) {
      const counted = await replayResponsesUsage(replay.url, "counted", stream);
      expect(counted).toEqual({
        input_tokens: 5,
        input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        output_tokens: 3,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 8,
      });
      // The wire's own key order: each breakdown after its count.
      expect(Object.keys(counted)).toEqual([
        "input_tokens",
        "input_tokens_details",
        "output_tokens",
        "output_tokens_details",
        "total_tokens",
      ]);
      for (const say of ["uncounted", "call"]) {
        const usage = await replayResponsesUsage(replay.url, say, stream);
        expect(usage.input_tokens_details).toEqual({ cached_tokens: 0, cache_write_tokens: 0 });
        expect(usage.output_tokens_details).toEqual({ reasoning_tokens: 0 });
      }
    }
  });
});

// ---------------------------------------------------------------------------
// OpenAI Chat Completions (direct, not OpenRouter)
// ---------------------------------------------------------------------------

const CHAT_USAGE = {
  prompt_tokens: 8292,
  completion_tokens: 41,
  total_tokens: 8333,
  prompt_tokens_details: { cached_tokens: 7520, audio_tokens: 0 },
  completion_tokens_details: {
    reasoning_tokens: 0,
    audio_tokens: 0,
    accepted_prediction_tokens: 0,
    rejected_prediction_tokens: 0,
  },
};

async function replayChatUsage(url: string, stream: boolean): Promise<Json> {
  const res = await post(`${url}/v1/chat/completions`, {
    model: "gpt-6-luna",
    messages: [{ role: "user", content: "hi" }],
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  });
  expect(res.status).toBe(200);
  if (!stream) return (JSON.parse(res.text) as { usage: Json }).usage;
  return frames(res.text).find((f) => f.usage)!.usage as Json;
}

describe("OpenAI Chat Completions usage breakdowns survive record and replay", () => {
  it("a recording replays cached and reasoning tokens as recorded", async () => {
    const upstream = await listen((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion",
          created: 1765500000,
          model: "gpt-6-luna",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
          usage: CHAT_USAGE,
        }),
      );
    });
    const fixturePath = tmpDir();
    const recorder = await serve([], {
      port: 0,
      record: { providers: { openai: upstream }, fixturePath },
    });
    const recorded = await post(`${recorder.url}/v1/chat/completions`, {
      model: "gpt-6-luna",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(recorded.status).toBe(200);

    const replay = await serve(loadFixturesFromDir(fixturePath), { port: 0 });
    for (const stream of [false, true]) {
      const usage = await replayChatUsage(replay.url, stream);
      expect(usage).toEqual(CHAT_USAGE);
      expect(Object.keys(usage)).toEqual(Object.keys(CHAT_USAGE));
    }
  });
});
