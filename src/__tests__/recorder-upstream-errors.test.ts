import { describe, it, expect, afterEach, vi } from "vitest";
import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer, type ServerInstance } from "../server.js";
import { loadFixturesFromDir } from "../fixture-loader.js";
import type { RecordProviderKey } from "../types.js";

// ---------------------------------------------------------------------------
// A provider's error, recorded and replayed as the provider sent it.
//
// While recording, aimock relays what the provider answered: its status, its
// body and its content type, success and error alike (every VCR-style recorder
// does: vcrpy, Ruby VCR, Nock, Polly.JS, Hoverfly). The recorded error replays
// the same status and the provider's own error body for that wire. A request
// repeated after an error goes to the provider again, and replay plays the
// recorded answers back in order.
//
// Every fake upstream below answers with the provider's real status codes,
// real error bodies and real content types.
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

interface Answer {
  status: number;
  body: Json;
}

const servers: http.Server[] = [];
const mocks: ServerInstance[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const mock of mocks.splice(0)) {
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
  }
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A fake provider that answers each request with the next queued answer (the last repeats). */
async function fakeProvider(answers: Answer[]): Promise<{ url: string; hits: () => number }> {
  let hits = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const answer = answers[Math.min(hits, answers.length - 1)];
      hits++;
      res.writeHead(answer.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, hits: () => hits };
}

async function send(
  baseUrl: string,
  urlPath: string,
  body: Json,
  headers: Record<string, string>,
): Promise<{ status: number; contentType: string; body: string }> {
  const payload = JSON.stringify(body);
  const target = new URL(urlPath, baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      target,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            contentType: String(res.headers["content-type"] ?? ""),
            body: Buffer.concat(chunks).toString(),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

async function recorderFor(provider: RecordProviderKey, upstreamUrl: string) {
  const fixturePath = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-upstream-errors-"));
  dirs.push(fixturePath);
  const mock = await createServer([], {
    port: 0,
    logLevel: "silent",
    record: { providers: { [provider]: upstreamUrl }, fixturePath },
  });
  mocks.push(mock);
  return { mock, fixturePath };
}

async function replayFrom(fixturePath: string) {
  const mock = await createServer(loadFixturesFromDir(fixturePath), {
    port: 0,
    logLevel: "silent",
  });
  mocks.push(mock);
  return mock;
}

// ---------------------------------------------------------------------------
// The wires, each with its provider's real error body per status
// ---------------------------------------------------------------------------

const openAIError = (status: number): Json =>
  ({
    400: {
      error: {
        message: "Invalid value for 'max_tokens': must be a positive integer.",
        type: "invalid_request_error",
        param: "max_tokens",
        code: "invalid_value",
      },
    },
    401: {
      error: {
        message:
          "Incorrect API key provided: sk-test. You can find your API key at https://platform.openai.com/account/api-keys.",
        type: "invalid_request_error",
        param: null,
        code: "invalid_api_key",
      },
    },
    429: {
      error: {
        message:
          "Rate limit reached for gpt-4o in organization org-test on tokens per min (TPM): Limit 30000, Used 30000, Requested 120. Please try again in 240ms.",
        type: "tokens",
        param: null,
        code: "rate_limit_exceeded",
      },
    },
    500: {
      error: {
        message: "The server had an error while processing your request. Sorry about that!",
        type: "server_error",
        param: null,
        code: null,
      },
    },
  })[status] as Json;

const anthropicError = (status: number): Json => {
  const type = {
    400: "invalid_request_error",
    401: "authentication_error",
    429: "rate_limit_error",
    500: "api_error",
  }[status];
  const message = {
    400: "max_tokens: Field required",
    401: "invalid x-api-key",
    429: "Number of request tokens has exceeded your per-minute rate limit",
    500: "Internal server error",
  }[status];
  return { type: "error", error: { type, message }, request_id: `req_011CTest${status}` };
};

const geminiError = (status: number): Json => {
  const grpc = {
    400: "INVALID_ARGUMENT",
    401: "UNAUTHENTICATED",
    429: "RESOURCE_EXHAUSTED",
    500: "INTERNAL",
  }[status];
  const message = {
    400: 'Invalid JSON payload received. Unknown name "maxTokens": Cannot find field.',
    401: "Request had invalid authentication credentials.",
    429: "You exceeded your current quota, please check your plan and billing details.",
    500: "An internal error has occurred. Please retry or report in https://developers.generativeai.google/guide/troubleshooting",
  }[status];
  return { error: { code: status, message, status: grpc } };
};

interface Wire {
  name: string;
  provider: RecordProviderKey;
  path: string;
  headers: Record<string, string>;
  request: (text: string) => Json;
  error: (status: number) => Json;
  success: Json;
  textOf: (body: Json) => unknown;
}

const OPENAI_HEADERS = { Authorization: "Bearer sk-test" };
const ANTHROPIC_HEADERS = { "x-api-key": "sk-ant-test", "anthropic-version": "2023-06-01" };
const GEMINI_HEADERS = { "x-goog-api-key": "AIza-test" };

const chatSuccess: Json = {
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1765400000,
  model: "gpt-4o-2024-08-06",
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "Hello after the retry" },
      finish_reason: "stop",
    },
  ],
  usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
};

const responsesSuccess: Json = {
  id: "resp_1",
  object: "response",
  created_at: 1765400000,
  status: "completed",
  model: "gpt-4o-2024-08-06",
  output: [
    {
      type: "message",
      id: "msg_1",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: "Hello after the retry", annotations: [] }],
    },
  ],
  usage: { input_tokens: 5, output_tokens: 4, total_tokens: 9 },
};

const anthropicSuccess: Json = {
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-4-5-20250929",
  content: [{ type: "text", text: "Hello after the retry" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 5, output_tokens: 4 },
};

const geminiSuccess: Json = {
  candidates: [
    {
      content: { role: "model", parts: [{ text: "Hello after the retry" }] },
      finishReason: "STOP",
      index: 0,
    },
  ],
  usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4, totalTokenCount: 9 },
  modelVersion: "gemini-2.5-flash",
};

const chatText = (b: Json) => ((b.choices as Json[])[0].message as Json).content;
const responsesText = (b: Json) =>
  (b.output as Json[])
    .flatMap((item) => (item.content as Json[] | undefined) ?? [])
    .map((part) => part.text)
    .join("");
const anthropicText = (b: Json) => (b.content as Json[])[0].text;
const geminiText = (b: Json) =>
  (((b.candidates as Json[])[0].content as Json).parts as Json[])[0].text;

const WIRES: Wire[] = [
  {
    name: "OpenAI chat completions",
    provider: "openai",
    path: "/v1/chat/completions",
    headers: OPENAI_HEADERS,
    request: (text) => ({ model: "gpt-4o", messages: [{ role: "user", content: text }] }),
    error: openAIError,
    success: chatSuccess,
    textOf: chatText,
  },
  {
    name: "OpenAI chat completions, streaming request refused with JSON",
    provider: "openai",
    path: "/v1/chat/completions",
    headers: OPENAI_HEADERS,
    request: (text) => ({
      model: "gpt-4o",
      stream: true,
      messages: [{ role: "user", content: text }],
    }),
    error: openAIError,
    success: chatSuccess,
    textOf: chatText,
  },
  {
    name: "OpenAI Responses",
    provider: "openai",
    path: "/v1/responses",
    headers: OPENAI_HEADERS,
    request: (text) => ({ model: "gpt-4o", input: text }),
    error: openAIError,
    success: responsesSuccess,
    textOf: responsesText,
  },
  {
    name: "Anthropic messages",
    provider: "anthropic",
    path: "/v1/messages",
    headers: ANTHROPIC_HEADERS,
    request: (text) => ({
      model: "claude-sonnet-4-5",
      max_tokens: 64,
      messages: [{ role: "user", content: text }],
    }),
    error: anthropicError,
    success: anthropicSuccess,
    textOf: anthropicText,
  },
  {
    name: "Anthropic messages, streaming request refused with JSON",
    provider: "anthropic",
    path: "/v1/messages",
    headers: ANTHROPIC_HEADERS,
    request: (text) => ({
      model: "claude-sonnet-4-5",
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: text }],
    }),
    error: anthropicError,
    success: anthropicSuccess,
    textOf: anthropicText,
  },
  {
    name: "Gemini generateContent",
    provider: "gemini",
    path: "/v1beta/models/gemini-2.5-flash:generateContent",
    headers: GEMINI_HEADERS,
    request: (text) => ({ contents: [{ role: "user", parts: [{ text }] }] }),
    error: geminiError,
    success: geminiSuccess,
    textOf: geminiText,
  },
  {
    name: "Gemini streamGenerateContent, refused with JSON",
    provider: "gemini",
    path: "/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    headers: GEMINI_HEADERS,
    request: (text) => ({ contents: [{ role: "user", parts: [{ text }] }] }),
    error: geminiError,
    success: geminiSuccess,
    textOf: geminiText,
  },
];

const STATUSES = [400, 401, 429, 500];

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("recorder: a provider's error reaches the client as the provider sent it", () => {
  for (const wire of WIRES) {
    for (const status of STATUSES) {
      it(`${wire.name}: ${status} is relayed while recording and replayed the same`, async () => {
        const errorBody = wire.error(status);
        const provider = await fakeProvider([{ status, body: errorBody }]);
        const { mock, fixturePath } = await recorderFor(wire.provider, provider.url);
        const request = wire.request(`refuse me ${status}`);

        const recorded = await send(mock.url, wire.path, request, wire.headers);
        expect(recorded.status).toBe(status);
        expect(recorded.contentType).toContain("application/json");
        expect(JSON.parse(recorded.body)).toEqual(errorBody);

        const replay = await replayFrom(fixturePath);
        const replayed = await send(replay.url, wire.path, request, wire.headers);
        expect(replayed.status).toBe(status);
        expect(replayed.contentType).toContain("application/json");
        expect(JSON.parse(replayed.body)).toEqual(errorBody);
      });
    }
  }
});

describe("recorder: a request repeated after an error goes to the provider again", () => {
  // The success that follows is a plain JSON answer, so only non-streaming requests here;
  // streaming requests refused with JSON are covered above.
  for (const wire of WIRES.filter((w) => !w.name.includes("stream"))) {
    it(`${wire.name}: 429, 500, then success are recorded and replayed in order`, async () => {
      const provider = await fakeProvider([
        { status: 429, body: wire.error(429) },
        { status: 500, body: wire.error(500) },
        { status: 200, body: wire.success },
      ]);
      const { mock, fixturePath } = await recorderFor(wire.provider, provider.url);
      const request = wire.request("retry until it works");

      // Recording: each error and the success after them come from the provider.
      const first = await send(mock.url, wire.path, request, wire.headers);
      const second = await send(mock.url, wire.path, request, wire.headers);
      const third = await send(mock.url, wire.path, request, wire.headers);
      expect([first.status, second.status, third.status]).toEqual([429, 500, 200]);
      expect(JSON.parse(first.body)).toEqual(wire.error(429));
      expect(JSON.parse(second.body)).toEqual(wire.error(500));
      expect(provider.hits()).toBe(3);

      // A repeated success is still answered from the recording.
      const fourth = await send(mock.url, wire.path, request, wire.headers);
      expect(fourth.status).toBe(200);
      expect(provider.hits()).toBe(3);

      // Replay plays the recorded answers back in recorded order, and the
      // success keeps answering after them.
      const replay = await replayFrom(fixturePath);
      const answers = [];
      for (let i = 0; i < 4; i++) {
        answers.push(await send(replay.url, wire.path, request, wire.headers));
      }
      expect(answers.map((a) => a.status)).toEqual([429, 500, 200, 200]);
      expect(JSON.parse(answers[0].body)).toEqual(wire.error(429));
      expect(JSON.parse(answers[1].body)).toEqual(wire.error(500));
      expect(wire.textOf(JSON.parse(answers[2].body))).toBe("Hello after the retry");
      expect(wire.textOf(JSON.parse(answers[3].body))).toBe("Hello after the retry");
    });
  }
});

describe("recorder: answers recorded in the same millisecond replay in recorded order", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("an error, a second error and the retry's success saved at one instant load in that order", async () => {
    const wire = WIRES.find((w) => w.name === "Gemini generateContent")!;
    const provider = await fakeProvider([
      { status: 429, body: wire.error(429) },
      { status: 500, body: wire.error(500) },
      { status: 200, body: wire.success },
    ]);
    const { mock, fixturePath } = await recorderFor(wire.provider, provider.url);
    const request = wire.request("three answers in one millisecond");

    // A fast machine records all three answers within one millisecond; the
    // clock is held still so every save happens at the same instant.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-02T03:04:05.006Z") });
    const statuses = [];
    for (let i = 0; i < 3; i++) {
      statuses.push((await send(mock.url, wire.path, request, wire.headers)).status);
    }
    vi.useRealTimers();
    expect(statuses).toEqual([429, 500, 200]);

    // The saved files sort in the order the answers were recorded.
    const files = fs.readdirSync(fixturePath).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(3);
    const savedStatuses = files.sort().map((file) => {
      const saved = JSON.parse(fs.readFileSync(path.join(fixturePath, file), "utf8")) as {
        fixtures: { response: { raw?: { status: number } } }[];
      };
      return saved.fixtures[0].response.raw?.status ?? 200;
    });
    expect(savedStatuses).toEqual([429, 500, 200]);

    const replay = await replayFrom(fixturePath);
    const answers = [];
    for (let i = 0; i < 4; i++) {
      answers.push((await send(replay.url, wire.path, request, wire.headers)).status);
    }
    expect(answers).toEqual([429, 500, 200, 200]);
  });
});

describe("recorder: a provider's success status is relayed as sent", () => {
  it("a 201 from the provider stays 201", async () => {
    const provider = await fakeProvider([{ status: 201, body: anthropicSuccess }]);
    const { mock } = await recorderFor("anthropic", provider.url);
    const resp = await send(
      mock.url,
      "/v1/messages",
      {
        model: "claude-sonnet-4-5",
        max_tokens: 64,
        messages: [{ role: "user", content: "created" }],
      },
      ANTHROPIC_HEADERS,
    );
    expect(resp.status).toBe(201);
    expect(JSON.parse(resp.body)).toEqual(anthropicSuccess);
  });
});
