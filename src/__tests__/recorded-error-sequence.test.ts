import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer, type ServerInstance } from "../server.js";
import { loadFixturesFromDir } from "../fixture-loader.js";
import type { RecordProviderKey } from "../types.js";

// ---------------------------------------------------------------------------
// An error, then a success, on the routes outside chat.
//
// A provider error is one answer in a sequence, never a cached answer (as
// vcrpy, Ruby VCR and Polly.JS play each recorded interaction once). While
// recording, a retry after an error reaches the provider again and is
// recorded after it. A fresh replay answers the error once, then the success,
// which keeps answering repeats. Chat routes are covered in
// recorder-upstream-errors.test.ts; these are the catalog GETs, the media
// routes and a video job that ended failed.
//
// Every fake upstream answers with the provider's real status and the shape
// of its real error and success bodies.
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
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * A fake provider: each "METHOD /path" answers with its next queued answer
 * (the last repeats). `hits` counts the requests each route received.
 */
async function fakeProvider(
  routes: Record<string, Answer[]>,
): Promise<{ url: string; hits: (route: string) => number }> {
  const hits = new Map<string, number>();
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const route = `${req.method} ${new URL(req.url ?? "/", "http://fake").pathname}`;
      const answers = routes[route];
      if (!answers) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `fake provider: no route ${route}` }));
        return;
      }
      const n = hits.get(route) ?? 0;
      hits.set(route, n + 1);
      const answer = answers[Math.min(n, answers.length - 1)];
      res.writeHead(answer.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, hits: (route) => hits.get(route) ?? 0 };
}

async function recorderFor(provider: RecordProviderKey, upstreamUrl: string) {
  const fixturePath = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-error-sequence-"));
  dirs.push(fixturePath);
  const mock = await createServer([], {
    port: 0,
    logLevel: "silent",
    record: { providers: { [provider]: upstreamUrl }, fixturePath },
  });
  mocks.push(mock);
  return { mock, fixturePath };
}

/** A fresh, strict server that knows only what was recorded. */
async function strictReplayFrom(fixturePath: string) {
  const mock = await createServer(loadFixturesFromDir(fixturePath), {
    port: 0,
    logLevel: "silent",
    strict: true,
  });
  mocks.push(mock);
  return mock;
}

async function call(
  baseUrl: string,
  method: "GET" | "POST",
  urlPath: string,
  headers: Record<string, string>,
  body?: Json,
): Promise<{ status: number; json: Json }> {
  const res = await fetch(new URL(urlPath, baseUrl), {
    method,
    headers: body ? { "Content-Type": "application/json", ...headers } : headers,
    ...(body && { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: (await res.json()) as Json };
}

// ---------------------------------------------------------------------------
// The routes: each provider's real 503 and success for the request
// ---------------------------------------------------------------------------

interface Route {
  name: string;
  provider: RecordProviderKey;
  method: "GET" | "POST";
  path: string;
  headers: Record<string, string>;
  body?: Json;
  unavailable: Json;
  success: Json;
}

const OPENAI_HEADERS = { Authorization: "Bearer sk-test" };
const openAIUnavailable: Json = {
  error: {
    message: "The server is overloaded or not ready yet.",
    type: "server_error",
    param: null,
    code: null,
  },
};

const ROUTES: Route[] = [
  {
    name: "OpenAI model list",
    provider: "openai",
    method: "GET",
    path: "/v1/models",
    headers: OPENAI_HEADERS,
    unavailable: openAIUnavailable,
    success: {
      object: "list",
      data: [{ id: "gpt-4o", object: "model", created: 1715367049, owned_by: "system" }],
    },
  },
  {
    name: "Anthropic model list",
    provider: "anthropic",
    method: "GET",
    path: "/v1/models",
    headers: { "x-api-key": "sk-ant-test", "anthropic-version": "2023-06-01" },
    unavailable: { type: "error", error: { type: "api_error", message: "Service unavailable" } },
    success: {
      data: [
        {
          type: "model",
          id: "claude-sonnet-4-5",
          display_name: "Claude Sonnet 4.5",
          created_at: "2025-09-29T00:00:00Z",
        },
      ],
      has_more: false,
      first_id: "claude-sonnet-4-5",
      last_id: "claude-sonnet-4-5",
    },
  },
  {
    name: "Gemini model list",
    provider: "gemini",
    method: "GET",
    path: "/v1beta/models",
    headers: { "x-goog-api-key": "AIza-test" },
    unavailable: {
      error: {
        code: 503,
        message: "The model is overloaded. Please try again later.",
        status: "UNAVAILABLE",
      },
    },
    success: {
      models: [
        {
          name: "models/gemini-2.5-flash",
          displayName: "Gemini 2.5 Flash",
          supportedGenerationMethods: ["generateContent", "countTokens"],
        },
      ],
    },
  },
  {
    name: "OpenRouter model list",
    provider: "openrouter",
    method: "GET",
    path: "/api/v1/models",
    headers: OPENAI_HEADERS,
    unavailable: { error: { code: 503, message: "Service temporarily unavailable" } },
    success: { data: [{ id: "openai/gpt-4o", name: "OpenAI: GPT-4o", context_length: 128000 }] },
  },
  {
    name: "Ollama tags",
    provider: "ollama",
    method: "GET",
    path: "/api/tags",
    headers: {},
    unavailable: { error: "service unavailable" },
    success: {
      models: [
        {
          name: "llama3.2:latest",
          model: "llama3.2:latest",
          modified_at: "2025-01-01T00:00:00Z",
          size: 2019393189,
          digest: "a80c4f17acd55265feec403c7aef86be0c25983ab279d83f3bcd3abbcb5b8b72",
        },
      ],
    },
  },
  {
    name: "OpenAI embeddings",
    provider: "openai",
    method: "POST",
    path: "/v1/embeddings",
    headers: OPENAI_HEADERS,
    body: { model: "text-embedding-3-small", input: "retry until it works" },
    unavailable: openAIUnavailable,
    success: {
      object: "list",
      data: [{ object: "embedding", index: 0, embedding: [0.25, -0.5, 0.75] }],
      model: "text-embedding-3-small",
      usage: { prompt_tokens: 4, total_tokens: 4 },
    },
  },
  {
    name: "OpenAI image generation",
    provider: "openai",
    method: "POST",
    path: "/v1/images/generations",
    headers: OPENAI_HEADERS,
    body: { model: "dall-e-3", prompt: "retry until it works", n: 1 },
    unavailable: openAIUnavailable,
    success: { created: 1735689600, data: [{ url: "https://example.com/retry.png" }] },
  },
];

describe("an error then a success, recorded and replayed in order, outside chat", () => {
  for (const route of ROUTES) {
    it(`${route.name}: 503 then 200 replays as 503, 200, 200`, async () => {
      const upstreamRoute = `${route.method} ${route.path}`;
      const provider = await fakeProvider({
        [upstreamRoute]: [
          { status: 503, body: route.unavailable },
          { status: 200, body: route.success },
        ],
      });
      const { mock, fixturePath } = await recorderFor(route.provider, provider.url);
      const send = (baseUrl: string) =>
        call(baseUrl, route.method, route.path, route.headers, route.body);

      // Recording: the retry after the error reaches the provider.
      const first = await send(mock.url);
      const second = await send(mock.url);
      expect([first.status, second.status]).toEqual([503, 200]);
      expect(first.json).toEqual(route.unavailable);
      expect(provider.hits(upstreamRoute)).toBe(2);

      // A repeat of the success is answered from the recording.
      expect((await send(mock.url)).status).toBe(200);
      expect(provider.hits(upstreamRoute)).toBe(2);

      // A fresh, strict replay: the error once, then the success for every repeat.
      const replay = await strictReplayFrom(fixturePath);
      const statuses = [];
      for (let i = 0; i < 3; i++) statuses.push((await send(replay.url)).status);
      expect(statuses).toEqual([503, 200, 200]);
    });
  }

  it("two catalog GETs keep separate sequences", async () => {
    const detail = "/v1/models/gpt-4o";
    const provider = await fakeProvider({
      "GET /v1/models": [
        { status: 503, body: openAIUnavailable },
        { status: 200, body: { object: "list", data: [] } },
      ],
      [`GET ${detail}`]: [
        { status: 503, body: openAIUnavailable },
        {
          status: 200,
          body: { id: "gpt-4o", object: "model", created: 1715367049, owned_by: "system" },
        },
      ],
    });
    const { mock, fixturePath } = await recorderFor("openai", provider.url);
    for (const urlPath of ["/v1/models", detail, "/v1/models", detail]) {
      await call(mock.url, "GET", urlPath, OPENAI_HEADERS);
    }

    // Serving one GET's recorded error does not use up the other's.
    const replay = await strictReplayFrom(fixturePath);
    const statuses = [];
    for (const urlPath of ["/v1/models", detail, "/v1/models", detail]) {
      statuses.push((await call(replay.url, "GET", urlPath, OPENAI_HEADERS)).status);
    }
    expect(statuses).toEqual([503, 503, 200, 200]);
  });

  it("Grok video: a job that failed, then one that finished, replays in that order", async () => {
    const provider = await fakeProvider({
      "POST /v1/videos/generations": [
        { status: 200, body: { request_id: "up-1" } },
        { status: 200, body: { request_id: "up-2" } },
      ],
      "GET /v1/videos/up-1": [
        { status: 200, body: { status: "failed", code: "generation_failed", error: "overloaded" } },
      ],
      "GET /v1/videos/up-2": [
        {
          status: 200,
          body: {
            status: "done",
            progress: 100,
            video: { url: "https://cdn.x.ai/retry.mp4", duration: 6 },
            usage: { cost_in_usd_ticks: 5_000_000_000 },
          },
        },
      ],
    });
    const { mock, fixturePath } = await recorderFor("grok", provider.url);
    const render = async (baseUrl: string): Promise<Json> => {
      const submit = await call(baseUrl, "POST", "/v1/videos/generations", OPENAI_HEADERS, {
        model: "grok-imagine-video",
        prompt: "retry until it works",
      });
      expect(submit.status).toBe(200);
      const poll = await call(
        baseUrl,
        "GET",
        `/v1/videos/${String(submit.json.request_id)}`,
        OPENAI_HEADERS,
      );
      return poll.json;
    };

    // Recording: the second submit reaches the provider, not the failed job.
    expect((await render(mock.url)).status).toBe("failed");
    expect((await render(mock.url)).status).toBe("done");
    expect(provider.hits("POST /v1/videos/generations")).toBe(2);

    const replay = await strictReplayFrom(fixturePath);
    const outcomes = [];
    for (let i = 0; i < 3; i++) outcomes.push((await render(replay.url)).status);
    expect(outcomes).toEqual(["failed", "done", "done"]);
  });
});
