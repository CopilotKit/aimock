import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import * as net from "node:net";
import type { Fixture, HandlerDefaults } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";
import {
  ollamaToCompletionRequest,
  ollamaChatToCompletionRequest,
  handleOllama,
  handleOllamaGenerate,
} from "../ollama.js";
import { writeNDJSONStream } from "../ndjson-writer.js";
import { Journal } from "../journal.js";
import { Logger } from "../logger.js";
import { SKIPPED_BY_STATE_RE } from "./helpers/strict-matchers.js";

// --- helpers ---

function post(
  url: string,
  body: unknown,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString(),
          });
        });
      },
    );
    req.on("error", reject);
    req.write(data);
    req.end();
  });
}

function get(
  url: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: "GET",
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString(),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function postRaw(url: string, raw: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(raw),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString(),
          });
        });
      },
    );
    req.on("error", reject);
    req.write(raw);
    req.end();
  });
}

// Sends a raw request with `Upgrade: h2c` + `Connection: Upgrade` headers, as
// OkHttp (and thus langchain4j) speculatively does even for plain requests.
// http.request() can't produce this from the client side, so we use a raw
// socket and parse the response ourselves.
function requestWithH2cUpgradeHeaders(
  url: string,
  method: string,
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const port = parsed.port ? Number(parsed.port) : 80;
    const socket = net.connect(port, parsed.hostname, () => {
      const bodyHeaders = body
        ? `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n`
        : "";
      socket.write(
        `${method} ${parsed.pathname} HTTP/1.1\r\n` +
          `Host: ${parsed.host}\r\n` +
          bodyHeaders +
          `Upgrade: h2c\r\n` +
          `Connection: Upgrade\r\n` +
          `\r\n` +
          (body ?? ""),
      );
    });
    let data = "";
    // The server keeps the connection alive (we don't send a real
    // `Connection: close`), so completion must be detected from the response
    // framing itself rather than waiting for the socket to close.
    socket.on("data", (chunk: Buffer) => {
      data += chunk.toString();
      const headerEnd = data.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const head = data.slice(0, headerEnd);
      const rest = data.slice(headerEnd + 4);
      const isChunked = /transfer-encoding:\s*chunked/i.test(head);
      const contentLengthMatch = head.match(/content-length:\s*(\d+)/i);
      const done = isChunked
        ? rest.endsWith("0\r\n\r\n")
        : contentLengthMatch
          ? Buffer.byteLength(rest) >= Number(contentLengthMatch[1])
          : false;
      if (!done) return;

      const statusLine = head.split("\r\n")[0] ?? "";
      const status = Number(statusLine.split(" ")[1] ?? 0);
      const responseBody = isChunked
        ? rest
            .split("\r\n")
            .filter((line) => !/^[0-9a-f]+$/i.test(line.trim()))
            .join("")
        : rest.slice(0, Number(contentLengthMatch![1]));
      socket.destroy();
      resolve({ status, body: responseBody });
    });
    socket.on("error", reject);
  });
}

function parseNDJSON(body: string): object[] {
  return body
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as object);
}

// --- fixtures ---

const textFixture: Fixture = {
  match: { userMessage: "hello" },
  response: { content: "Hi there!" },
};

const toolFixture: Fixture = {
  match: { userMessage: "weather" },
  response: {
    toolCalls: [
      {
        name: "get_weather",
        arguments: '{"city":"NYC"}',
      },
    ],
  },
};

const modelFixture: Fixture = {
  match: { model: "llama3", userMessage: "greet" },
  response: { content: "Hello from Ollama!" },
};

const errorFixture: Fixture = {
  match: { userMessage: "fail" },
  response: {
    error: {
      message: "Rate limited",
      type: "rate_limit_error",
    },
    status: 429,
  },
};

const allFixtures: Fixture[] = [textFixture, toolFixture, modelFixture, errorFixture];

// --- tests ---

let instance: ServerInstance | null = null;

afterEach(async () => {
  if (instance) {
    await new Promise<void>((resolve) => {
      instance!.server.close(() => resolve());
    });
    instance = null;
  }
});

// ─── Unit tests: ollamaToCompletionRequest ──────────────────────────────────

describe("ollamaToCompletionRequest", () => {
  it("converts basic chat request", () => {
    const result = ollamaToCompletionRequest({
      model: "llama3",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(result.model).toBe("llama3");
    expect(result.messages).toEqual([{ role: "user", content: "hello" }]);
  });

  it("passes through stream field", () => {
    const result = ollamaToCompletionRequest({
      model: "llama3",
      messages: [{ role: "user", content: "hi" }],
      stream: false,
    });
    expect(result.stream).toBe(false);
  });

  it("converts options to temperature and max_tokens", () => {
    const result = ollamaToCompletionRequest({
      model: "llama3",
      messages: [{ role: "user", content: "hi" }],
      options: { temperature: 0.7, num_predict: 100 },
    });
    expect(result.temperature).toBe(0.7);
    expect(result.max_tokens).toBe(100);
  });

  it("converts tools", () => {
    const result = ollamaToCompletionRequest({
      model: "llama3",
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Get weather",
            parameters: { type: "object", properties: { city: { type: "string" } } },
          },
        },
      ],
    });
    expect(result.tools).toHaveLength(1);
    expect(result.tools![0]).toEqual({
      type: "function",
      function: {
        name: "get_weather",
        description: "Get weather",
        parameters: { type: "object", properties: { city: { type: "string" } } },
      },
    });
  });

  it("returns undefined tools when none provided", () => {
    const result = ollamaToCompletionRequest({
      model: "llama3",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(result.tools).toBeUndefined();
  });
});

// ─── Unit tests: NDJSON writer ──────────────────────────────────────────────

describe("writeNDJSONStream", () => {
  it("writes correct NDJSON format", async () => {
    const chunks: string[] = [];
    const res = {
      writableEnded: false,
      setHeader: () => {},
      write: (data: string) => {
        chunks.push(data);
        return true;
      },
      end: () => {
        (res as { writableEnded: boolean }).writableEnded = true;
      },
    } as unknown as http.ServerResponse;

    const data = [
      { model: "llama3", done: false },
      { model: "llama3", done: true },
    ];
    const completed = await writeNDJSONStream(res, data);

    expect(completed).toBe(true);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toBe('{"model":"llama3","done":false}\n');
    expect(chunks[1]).toBe('{"model":"llama3","done":true}\n');
  });

  it("respects abort signal for interruption", async () => {
    const chunks: string[] = [];
    const controller = new AbortController();
    const res = {
      writableEnded: false,
      setHeader: () => {},
      write: (data: string) => {
        chunks.push(data);
        // Abort after first chunk
        controller.abort();
        return true;
      },
      end: () => {
        (res as { writableEnded: boolean }).writableEnded = true;
      },
    } as unknown as http.ServerResponse;

    const data = [
      { model: "llama3", done: false },
      { model: "llama3", done: false },
      { model: "llama3", done: true },
    ];
    const completed = await writeNDJSONStream(res, data, { signal: controller.signal });

    expect(completed).toBe(false);
    expect(chunks).toHaveLength(1);
  });

  it("applies streaming profile latency", async () => {
    const chunks: string[] = [];
    const res = {
      writableEnded: false,
      setHeader: () => {},
      write: (data: string) => {
        chunks.push(data);
        return true;
      },
      end: () => {
        (res as { writableEnded: boolean }).writableEnded = true;
      },
    } as unknown as http.ServerResponse;

    const data = [{ done: false }, { done: true }];
    const start = Date.now();
    await writeNDJSONStream(res, data, {
      streamingProfile: { ttft: 50, tps: 100, jitter: 0 },
    });
    const elapsed = Date.now() - start;

    // Should have at least some delay from the streaming profile
    expect(elapsed).toBeGreaterThanOrEqual(40); // ttft ~50ms + 1/100 tps ~10ms
    expect(chunks).toHaveLength(2);
  });
});

// ─── Integration tests: POST /api/chat (non-streaming) ─────────────────────

describe("POST /api/chat (non-streaming)", () => {
  it("returns text response with all final fields", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "hello" }],
      stream: false,
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/json");

    const body = JSON.parse(res.body);
    expect(body.model).toBe("llama3");
    expect(body.created_at).toEqual(expect.any(String));
    expect(body.message.role).toBe("assistant");
    expect(body.message.content).toBe("Hi there!");
    expect(body.done).toBe(true);
    expect(body.done_reason).toBe("stop");
    expect(body.total_duration).toBe(0);
    expect(body.load_duration).toBe(0);
    expect(body.prompt_eval_count).toBe(0);
    expect(body.prompt_eval_duration).toBe(0);
    expect(body.eval_count).toBe(0);
    expect(body.eval_duration).toBe(0);
  });

  it("returns tool call with arguments as object and no id", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "weather" }],
      stream: false,
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.created_at).toEqual(expect.any(String));
    expect(body.done).toBe(true);
    expect(body.message.tool_calls).toHaveLength(1);
    expect(body.message.tool_calls[0].function.name).toBe("get_weather");
    // Arguments must be an OBJECT, not a JSON string
    expect(body.message.tool_calls[0].function.arguments).toEqual({ city: "NYC" });
    // No id field on tool calls
    expect(body.message.tool_calls[0].id).toBeUndefined();
  });
});

// ─── Integration tests: POST /api/chat (streaming) ──────────────────────────

describe("POST /api/chat (streaming)", () => {
  it("streams NDJSON when stream is absent (default streaming)", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "hello" }],
      // stream field intentionally omitted — Ollama defaults to true
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/x-ndjson");

    const chunks = parseNDJSON(res.body);
    expect(chunks.length).toBeGreaterThan(1);

    // All non-final chunks should have done: false and created_at
    const nonFinal = chunks.slice(0, -1);
    for (const chunk of nonFinal) {
      expect((chunk as { done: boolean }).done).toBe(false);
      expect((chunk as { created_at: string }).created_at).toEqual(expect.any(String));
    }

    // Final chunk should have done: true, created_at, and all duration fields
    const final = chunks[chunks.length - 1] as Record<string, unknown>;
    expect(final.done).toBe(true);
    expect(final.created_at).toEqual(expect.any(String));
    expect(final.done_reason).toBe("stop");
    expect(final.total_duration).toBe(0);
    expect(final.load_duration).toBe(0);
    expect(final.prompt_eval_count).toBe(0);
    expect(final.prompt_eval_duration).toBe(0);
    expect(final.eval_count).toBe(0);
    expect(final.eval_duration).toBe(0);
  });

  it("streams NDJSON when stream is explicitly true", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/x-ndjson");

    const chunks = parseNDJSON(res.body);
    expect(chunks.length).toBeGreaterThan(1);
  });

  it("reconstructs full text from streaming chunks", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    });

    const chunks = parseNDJSON(res.body) as Array<{
      message: { content: string };
      done: boolean;
    }>;
    const fullText = chunks
      .filter((c) => !c.done)
      .map((c) => c.message.content)
      .join("");
    expect(fullText).toBe("Hi there!");
  });

  it("streams tool call with arguments as object", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "weather" }],
      stream: true,
    });

    const chunks = parseNDJSON(res.body) as Array<{
      message: { tool_calls?: Array<{ function: { name: string; arguments: unknown } }> };
      done: boolean;
      created_at: string;
    }>;
    const toolChunk = chunks.find((c) => c.message.tool_calls && c.message.tool_calls.length > 0);
    expect(toolChunk).toBeDefined();
    expect(toolChunk!.message.tool_calls![0].function.name).toBe("get_weather");
    expect(toolChunk!.message.tool_calls![0].function.arguments).toEqual({ city: "NYC" });

    // All chunks should have created_at
    for (const chunk of chunks) {
      expect(chunk.created_at).toEqual(expect.any(String));
    }
  });

  it("uses fixture chunkSize for text streaming", async () => {
    const bigChunkFixture: Fixture = {
      match: { userMessage: "bigchunk" },
      response: { content: "ABCDEFGHIJ" },
      chunkSize: 5,
    };
    instance = await createServer([bigChunkFixture], { chunkSize: 2 });
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "bigchunk" }],
      stream: true,
    });

    const chunks = parseNDJSON(res.body) as Array<{
      message: { content: string };
      done: boolean;
    }>;
    // 10 chars / chunkSize 5 = 2 content chunks + 1 final = 3 total
    expect(chunks).toHaveLength(3);
    expect(chunks[0].message.content).toBe("ABCDE");
    expect(chunks[1].message.content).toBe("FGHIJ");
    expect(chunks[2].done).toBe(true);
  });
});

// ─── Integration tests: POST /api/chat (streaming profile) ─────────────────

describe("POST /api/chat (streaming profile)", () => {
  it("applies streaming profile latency", async () => {
    const slowFixture: Fixture = {
      match: { userMessage: "slow" },
      response: { content: "AB" },
      chunkSize: 1,
      streamingProfile: { ttft: 50, tps: 20, jitter: 0 },
    };
    instance = await createServer([slowFixture]);

    const start = Date.now();
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "slow" }],
      stream: true,
    });
    const elapsed = Date.now() - start;

    expect(res.status).toBe(200);
    // Should have noticeable delay: ttft 50ms + at least 2 chunks at 20tps (50ms each) + final
    expect(elapsed).toBeGreaterThanOrEqual(80);
  });
});

// ─── Integration tests: POST /api/chat (interruption) ───────────────────────

describe("POST /api/chat (interruption)", () => {
  it("truncates after specified number of chunks", async () => {
    const truncFixture: Fixture = {
      match: { userMessage: "truncate" },
      response: { content: "ABCDEFGHIJ" },
      chunkSize: 1,
      truncateAfterChunks: 3,
    };
    instance = await createServer([truncFixture]);

    // Use a custom request that tolerates abrupt socket close
    const res = await new Promise<{ aborted: boolean; body: string }>((resolve) => {
      const data = JSON.stringify({
        model: "llama3",
        messages: [{ role: "user", content: "truncate" }],
        stream: true,
      });
      const parsed = new URL(`${instance!.url}/api/chat`);
      const chunks: Buffer[] = [];
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: parsed.port,
          path: parsed.pathname,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(data),
          },
        },
        (res) => {
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            resolve({ aborted: false, body: Buffer.concat(chunks).toString() });
          });
          res.on("aborted", () => {
            resolve({ aborted: true, body: Buffer.concat(chunks).toString() });
          });
        },
      );
      req.on("error", () => {
        resolve({ aborted: true, body: Buffer.concat(chunks).toString() });
      });
      req.write(data);
      req.end();
    });

    // Stream was truncated — res.destroy() causes abrupt close
    expect(res.aborted).toBe(true);

    // Journal should record interruption
    await new Promise((r) => setTimeout(r, 50));
    const entry = instance.journal.getLast();
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("truncateAfterChunks");
  });
});

// ─── Integration tests: POST /api/chat (chaos) ─────────────────────────────

describe("POST /api/chat (chaos)", () => {
  it("drops request when chaos drop header is set to 1.0", async () => {
    instance = await createServer(allFixtures);
    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const data = JSON.stringify({
        model: "llama3",
        messages: [{ role: "user", content: "hello" }],
        stream: false,
      });
      const parsed = new URL(`${instance!.url}/api/chat`);
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: parsed.port,
          path: parsed.pathname,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(data),
            "x-aimock-chaos-drop": "1.0",
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString(),
            });
          });
        },
      );
      req.on("error", reject);
      req.write(data);
      req.end();
    });

    expect(res.status).toBe(500);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe("chaos_drop");
  });
});

// ─── Integration tests: POST /api/chat (error handling) ─────────────────────

describe("POST /api/chat (error handling)", () => {
  it("returns error fixture with correct status", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "fail" }],
      stream: false,
    });

    expect(res.status).toBe(429);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("Rate limited");
  });

  it("returns 404 when no fixture matches", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "nomatch" }],
      stream: false,
    });

    expect(res.status).toBe(404);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("No fixture matched");
  });

  it("returns 400 when messages array is missing from /api/chat", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      stream: false,
    });

    expect(res.status).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("Invalid request: messages array is required");
  });

  it("returns 400 when prompt is missing from /api/generate", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/generate`, {
      model: "llama3",
      stream: false,
    });

    expect(res.status).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("Invalid request: prompt field is required");
  });

  it("returns 400 for malformed JSON", async () => {
    instance = await createServer(allFixtures);
    const res = await postRaw(`${instance.url}/api/chat`, "{not valid");

    expect(res.status).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error.message).toMatch(/^Malformed JSON body: /);
  });
});

// ─── Integration tests: POST /api/generate (non-streaming) ─────────────────

describe("POST /api/generate (non-streaming)", () => {
  it("returns text in response field (not message)", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/generate`, {
      model: "llama3",
      prompt: "hello",
      stream: false,
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/json");

    const body = JSON.parse(res.body);
    expect(body.model).toBe("llama3");
    expect(body.response).toBe("Hi there!");
    expect(body.done).toBe(true);
    expect(body.done_reason).toBe("stop");
    expect(body.context).toEqual([]);
    expect(body.created_at).toBeDefined();
    // Should NOT have message field
    expect(body.message).toBeUndefined();
  });
});

// ─── Integration tests: POST /api/generate (error/chaos/strict/no-match) ────

describe("POST /api/generate (error fixture)", () => {
  it("19a. returns error fixture through /api/generate", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/generate`, {
      model: "llama3",
      prompt: "fail",
      stream: false,
    });

    expect(res.status).toBe(429);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("Rate limited");
  });
});

describe("POST /api/generate (chaos)", () => {
  it("19b. drops request with chaos-drop header", async () => {
    instance = await createServer(allFixtures);
    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const data = JSON.stringify({
        model: "llama3",
        prompt: "hello",
        stream: false,
      });
      const parsed = new URL(`${instance!.url}/api/generate`);
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: parsed.port,
          path: parsed.pathname,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(data),
            "x-aimock-chaos-drop": "1.0",
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString(),
            });
          });
        },
      );
      req.on("error", reject);
      req.write(data);
      req.end();
    });

    expect(res.status).toBe(500);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe("chaos_drop");
  });
});

describe("POST /api/generate (strict mode)", () => {
  it("19c. returns 503 in strict mode with no fixtures", async () => {
    instance = await createServer([], { strict: true });
    const res = await post(`${instance.url}/api/generate`, {
      model: "llama3",
      prompt: "hello",
      stream: false,
    });

    expect(res.status).toBe(503);
    const body = JSON.parse(res.body);
    expect(body.error.message).toContain("no fixture matched");
  });
});

describe("POST /api/generate (no fixture match)", () => {
  it("19d. returns 404 when no fixture matches", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/generate`, {
      model: "llama3",
      prompt: "nomatch_xyz",
      stream: false,
    });

    expect(res.status).toBe(404);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("No fixture matched");
  });
});

// ─── Integration tests: POST /api/generate (streaming) ──────────────────────

describe("POST /api/generate (streaming)", () => {
  it("streams NDJSON with response field", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/generate`, {
      model: "llama3",
      prompt: "hello",
      // stream omitted — defaults to true
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/x-ndjson");

    const chunks = parseNDJSON(res.body) as Array<{
      model: string;
      created_at: string;
      response: string;
      done: boolean;
    }>;
    expect(chunks.length).toBeGreaterThan(1);

    // Non-final chunks use response field
    const nonFinal = chunks.slice(0, -1);
    for (const chunk of nonFinal) {
      expect(chunk.response).toBeDefined();
      expect(chunk.done).toBe(false);
      expect(chunk.created_at).toBeDefined();
      // Should NOT have message field
      expect((chunk as Record<string, unknown>).message).toBeUndefined();
    }

    // Reconstruct text
    const fullText = nonFinal.map((c) => c.response).join("");
    expect(fullText).toBe("Hi there!");

    // Final chunk
    const final = chunks[chunks.length - 1] as Record<string, unknown>;
    expect(final.done).toBe(true);
    expect(final.response).toBe("");
    expect(final.done_reason).toBe("stop");
    expect(final.context).toEqual([]);
  });

  it("defaults to streaming when stream field is absent", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/generate`, {
      model: "llama3",
      prompt: "hello",
    });

    expect(res.headers["content-type"]).toBe("application/x-ndjson");
  });
});

// ─── Integration tests: GET /api/tags ───────────────────────────────────────

describe("GET /api/tags", () => {
  it("returns model list from fixtures", async () => {
    instance = await createServer(allFixtures);
    const res = await get(`${instance.url}/api/tags`);

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/json");

    const body = JSON.parse(res.body);
    expect(body.models).toBeDefined();
    expect(Array.isArray(body.models)).toBe(true);
    // modelFixture has model: "llama3", so it should appear
    const names = body.models.map((m: { name: string }) => m.name);
    expect(names).toContain("llama3");
  });

  it("returns default models when no fixture has model match", async () => {
    const noModelFixtures: Fixture[] = [
      { match: { userMessage: "hi" }, response: { content: "hello" } },
    ];
    instance = await createServer(noModelFixtures);
    const res = await get(`${instance.url}/api/tags`);

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.models.length).toBeGreaterThan(0);
    // Default models should include standard ones
    const names = body.models.map((m: { name: string }) => m.name);
    expect(names).toContain("gpt-4");
  });

  // Regression test: langchain4j's OkHttp-based client probes for HTTP/2
  // cleartext support by sending `Upgrade: h2c` + `Connection: Upgrade` on
  // its plain GET /api/tags request. Node's http module treats any
  // `Connection: Upgrade` header as a protocol-upgrade request, so this must
  // not be swallowed by the WebSocket-upgrade path and 404.
  it("responds normally when the request carries h2c upgrade probe headers", async () => {
    instance = await createServer(allFixtures);
    const res = await requestWithH2cUpgradeHeaders(`${instance.url}/api/tags`, "GET");

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    const names = body.models.map((m: { name: string }) => m.name);
    expect(names).toContain("llama3");
  });
});

describe("POST /api/chat (h2c upgrade probe)", () => {
  // Regression test: the same h2c probe headers on a POST with a body used to
  // reach the request handler with an empty body (Node detaches its parser
  // from `req` once "upgrade" fires, so bytes buffered in `head` never became
  // part of `req`'s stream), producing a "Malformed JSON body" error instead
  // of the real validation error for the request that was actually sent.
  it("still parses the JSON body and returns the real validation error", async () => {
    instance = await createServer(allFixtures);
    const res = await requestWithH2cUpgradeHeaders(
      `${instance.url}/api/chat`,
      "POST",
      JSON.stringify({ model: "llama3.2" }),
    );

    expect(res.status).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error.message).toMatch(/messages/i);
    expect(body.error.message).not.toMatch(/Malformed JSON/i);
  });

  // The test above proves the body was PARSED. This one proves it arrived
  // INTACT and was matched on: a validation error only needs enough of the
  // body to know a field is missing, so it would still pass if the replay
  // delivered a truncated body. Matching a fixture on `userMessage` cannot.
  it("delivers the body intact — the request matches a fixture on its content", async () => {
    instance = await createServer(allFixtures);
    const res = await requestWithH2cUpgradeHeaders(
      `${instance.url}/api/chat`,
      "POST",
      JSON.stringify({
        model: "llama3",
        messages: [{ role: "user", content: "hello" }],
        stream: false,
      }),
    );

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).message.content).toBe("Hi there!");
  });

  // A body far larger than any single read, so the replay cannot pass by
  // happening to fit in one buffer. Node >= 26 parses the body onto `req` and
  // leaves `head` empty, so a replay that forwards only `head` stalls here
  // forever rather than failing — which is why this asserts a real response.
  it("delivers a body far larger than one read", async () => {
    instance = await createServer(allFixtures);
    const filler = "x".repeat(200_000);
    const res = await requestWithH2cUpgradeHeaders(
      `${instance.url}/api/chat`,
      "POST",
      JSON.stringify({
        model: "llama3",
        messages: [{ role: "user", content: `hello ${filler}` }],
        stream: false,
      }),
    );

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).message.content).toBe("Hi there!");
  });
});

// ─── Integration tests: journal ─────────────────────────────────────────────

describe("POST /api/chat (journal)", () => {
  it("records request in the journal", async () => {
    instance = await createServer(allFixtures);
    await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "hello" }],
      stream: false,
    });

    expect(instance.journal.size).toBe(1);
    const entry = instance.journal.getLast();
    expect(entry!.path).toBe("/api/chat");
    expect(entry!.response.status).toBe(200);
    expect(entry!.response.fixture).toBe(textFixture);
    expect(entry!.body!.model).toBe("llama3");
  });
});

describe("POST /api/generate (journal)", () => {
  it("records request in the journal", async () => {
    instance = await createServer(allFixtures);
    await post(`${instance.url}/api/generate`, {
      model: "llama3",
      prompt: "hello",
      stream: false,
    });

    expect(instance.journal.size).toBe(1);
    const entry = instance.journal.getLast();
    expect(entry!.path).toBe("/api/generate");
    expect(entry!.response.status).toBe(200);
  });
});

// ─── Integration tests: malformed tool call arguments ───────────────────────

describe("POST /api/chat (malformed tool call arguments)", () => {
  it("falls back to empty object when arguments is not valid JSON", async () => {
    const badArgsFixture: Fixture = {
      match: { userMessage: "bad-args" },
      response: {
        toolCalls: [{ name: "fn", arguments: "NOT VALID JSON" }],
      },
    };
    instance = await createServer([badArgsFixture]);
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "bad-args" }],
      stream: false,
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.message.tool_calls).toHaveLength(1);
    expect(body.message.tool_calls[0].function.name).toBe("fn");
    // Malformed JSON falls back to empty object
    expect(body.message.tool_calls[0].function.arguments).toEqual({});
  });
});

// ─── Integration tests: tool call on /api/generate → 500 ───────────────────

describe("POST /api/generate (tool call fixture)", () => {
  it("returns 400 for tool call fixtures on /api/generate with clear error", async () => {
    const tcFixture: Fixture = {
      match: { userMessage: "tool-gen" },
      response: {
        toolCalls: [{ name: "get_weather", arguments: '{"city":"NYC"}' }],
      },
    };
    instance = await createServer([tcFixture]);
    const res = await post(`${instance.url}/api/generate`, {
      model: "llama3",
      prompt: "tool-gen",
      stream: false,
    });

    expect(res.status).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error.message).toContain("Tool call fixtures are not supported on /api/generate");
  });
});

// ─── Integration tests: CORS ────────────────────────────────────────────────

describe("POST /api/chat (CORS)", () => {
  it("includes CORS headers", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "hello" }],
      stream: false,
    });

    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });
});

// ─── Integration tests: strict mode → 503 ──────────────────────────────────

describe("POST /api/chat (strict mode)", () => {
  it("returns 503 in strict mode with no matching fixture", async () => {
    instance = await createServer([], { strict: true });
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "hello" }],
      stream: false,
    });

    expect(res.status).toBe(503);
    const body = JSON.parse(res.body);
    expect(body.error.message).toContain("no fixture matched");
  });

  it("returns the skipped-by-state message when a sequence-exhausted fixture is replayed", async () => {
    const seqFixture: Fixture = {
      match: { userMessage: "hello", sequenceIndex: 0 },
      response: { content: "Hi there!" },
    };
    instance = await createServer([seqFixture], { strict: true });
    // First call consumes the sequenceIndex:0 fixture (count → 1).
    const first = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "hello" }],
      stream: false,
    });
    expect(first.status).toBe(200);
    // Replay: shape still matches but the fixture is skipped by sequence state.
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "hello" }],
      stream: false,
    });
    expect(res.status).toBe(503);
    const body = JSON.parse(res.body);
    expect(body.error.message).toMatch(SKIPPED_BY_STATE_RE);
  });
});

// ─── Integration tests: multiple tool calls ─────────────────────────────────

describe("POST /api/chat (multiple tool calls)", () => {
  it("returns 2 tool calls in a single non-streaming response", async () => {
    const multiToolFixture: Fixture = {
      match: { userMessage: "multi-tool" },
      response: {
        toolCalls: [
          { name: "get_weather", arguments: '{"city":"NYC"}' },
          { name: "get_time", arguments: '{"tz":"EST"}' },
        ],
      },
    };
    instance = await createServer([multiToolFixture]);
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "multi-tool" }],
      stream: false,
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.message.tool_calls).toHaveLength(2);
    expect(body.message.tool_calls[0].function.name).toBe("get_weather");
    expect(body.message.tool_calls[0].function.arguments).toEqual({ city: "NYC" });
    expect(body.message.tool_calls[1].function.name).toBe("get_time");
    expect(body.message.tool_calls[1].function.arguments).toEqual({ tz: "EST" });
  });
});

// ─── Integration tests: error fixture with no explicit status ───────────────

describe("POST /api/chat (error fixture no explicit status)", () => {
  it("defaults to 500 when error fixture has no status", async () => {
    const noStatusError: Fixture = {
      match: { userMessage: "err-no-status" },
      response: {
        error: {
          message: "Something went wrong",
          type: "server_error",
        },
      },
    };
    instance = await createServer([noStatusError]);
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "err-no-status" }],
      stream: false,
    });

    expect(res.status).toBe(500);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("Something went wrong");
  });
});

// ─── Integration tests: POST /api/chat (unknown response type) ──────────────

describe("POST /api/chat (unknown response type)", () => {
  it("returns 500 for embedding fixture", async () => {
    const embeddingFixture: Fixture = {
      match: { userMessage: "embed-chat" },
      response: { embedding: [0.1, 0.2, 0.3] },
    };
    instance = await createServer([embeddingFixture]);
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "embed-chat" }],
      stream: false,
    });

    expect(res.status).toBe(500);
    const body = JSON.parse(res.body);
    expect(body.error.message).toContain("did not match any known type");
  });
});

// ─── Integration tests: POST /api/chat (error fixture streaming) ────────────

describe("POST /api/chat (error fixture streaming)", () => {
  it("returns error fixture for streaming request too", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "fail" }],
      // stream omitted → defaults to true
    });

    expect(res.status).toBe(429);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("Rate limited");
  });
});

// ─── Integration tests: POST /api/generate (malformed JSON) ─────────────────

describe("POST /api/generate (malformed JSON)", () => {
  it("returns 400 for malformed JSON body", async () => {
    instance = await createServer(allFixtures);
    const res = await postRaw(`${instance.url}/api/generate`, "{not valid");

    expect(res.status).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error.message).toMatch(/^Malformed JSON body: /);
  });
});

// ─── Integration tests: POST /api/generate (unknown response type streaming) ─

describe("POST /api/generate (unknown response type streaming)", () => {
  it("returns 400 for tool call fixture on /api/generate (streaming default)", async () => {
    const tcFixture: Fixture = {
      match: { userMessage: "tool-gen-stream" },
      response: {
        toolCalls: [{ name: "fn", arguments: '{"x":1}' }],
      },
    };
    instance = await createServer([tcFixture]);
    const res = await post(`${instance.url}/api/generate`, {
      model: "llama3",
      prompt: "tool-gen-stream",
      // stream omitted → defaults to true
    });

    expect(res.status).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error.message).toContain("Tool call fixtures are not supported on /api/generate");
  });
});

// ─── Integration tests: POST /api/generate (error fixture streaming) ────────

describe("POST /api/generate (error fixture streaming)", () => {
  it("returns error fixture for streaming generate request", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/generate`, {
      model: "llama3",
      prompt: "fail",
      // stream omitted → defaults to true
    });

    expect(res.status).toBe(429);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("Rate limited");
  });
});

// ─── Integration tests: POST /api/chat (streaming malformed tool call args) ──

describe("POST /api/chat (streaming malformed tool call arguments)", () => {
  it("falls back to empty object for malformed JSON in streaming", async () => {
    const badArgsFixture: Fixture = {
      match: { userMessage: "bad-stream-args" },
      response: {
        toolCalls: [{ name: "fn", arguments: "NOT VALID JSON" }],
      },
    };
    instance = await createServer([badArgsFixture]);
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "bad-stream-args" }],
      // stream omitted → defaults to true
    });

    expect(res.status).toBe(200);
    const chunks = parseNDJSON(res.body) as Array<{
      message: { tool_calls?: Array<{ function: { arguments: unknown } }> };
      done: boolean;
    }>;
    const toolChunk = chunks.find((c) => c.message.tool_calls && c.message.tool_calls.length > 0);
    expect(toolChunk).toBeDefined();
    expect(toolChunk!.message.tool_calls![0].function.arguments).toEqual({});
  });
});

// ─── Integration tests: POST /api/chat (streaming tool call with empty args) ─

describe("POST /api/chat (streaming tool call with empty arguments)", () => {
  it("defaults to {} when arguments is empty string (streaming)", async () => {
    const emptyArgsFixture: Fixture = {
      match: { userMessage: "empty-stream-args" },
      response: {
        toolCalls: [{ name: "fn", arguments: "" }],
      },
    };
    instance = await createServer([emptyArgsFixture]);
    const res = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "empty-stream-args" }],
      // stream omitted → defaults to true
    });

    expect(res.status).toBe(200);
    const chunks = parseNDJSON(res.body) as Array<{
      message: { tool_calls?: Array<{ function: { arguments: unknown } }> };
      done: boolean;
    }>;
    const toolChunk = chunks.find((c) => c.message.tool_calls && c.message.tool_calls.length > 0);
    expect(toolChunk).toBeDefined();
    expect(toolChunk!.message.tool_calls![0].function.arguments).toEqual({});
  });
});

// ─── Integration tests: POST /api/generate (interruption) ───────────────────

describe("POST /api/generate (interruption)", () => {
  it("truncates after specified number of chunks", async () => {
    const truncFixture: Fixture = {
      match: { userMessage: "truncate-gen" },
      response: { content: "ABCDEFGHIJ" },
      chunkSize: 1,
      truncateAfterChunks: 3,
    };
    instance = await createServer([truncFixture]);

    const res = await new Promise<{ aborted: boolean; body: string }>((resolve) => {
      const data = JSON.stringify({
        model: "llama3",
        prompt: "truncate-gen",
        // stream omitted → defaults to true
      });
      const parsed = new URL(`${instance!.url}/api/generate`);
      const chunks: Buffer[] = [];
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: parsed.port,
          path: parsed.pathname,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(data),
          },
        },
        (res) => {
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            resolve({ aborted: false, body: Buffer.concat(chunks).toString() });
          });
          res.on("aborted", () => {
            resolve({ aborted: true, body: Buffer.concat(chunks).toString() });
          });
        },
      );
      req.on("error", () => {
        resolve({ aborted: true, body: Buffer.concat(chunks).toString() });
      });
      req.write(data);
      req.end();
    });

    expect(res.aborted).toBe(true);

    await new Promise((r) => setTimeout(r, 50));
    const entry = instance.journal.getLast();
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("truncateAfterChunks");
  });
});

// ─── Unit tests: ollamaToCompletionRequest edge cases ───────────────────────

describe("ollamaToCompletionRequest (edge cases)", () => {
  it("handles missing options (temperature and max_tokens undefined)", () => {
    const result = ollamaToCompletionRequest({
      model: "llama3",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(result.temperature).toBeUndefined();
    expect(result.max_tokens).toBeUndefined();
  });

  it("defaults stream to true when absent (matches Ollama default)", () => {
    const result = ollamaToCompletionRequest({
      model: "llama3",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(result.stream).toBe(true);
  });

  it("handles empty tools array (returns undefined)", () => {
    const result = ollamaToCompletionRequest({
      model: "llama3",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    });
    expect(result.tools).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// writeNDJSONStream with non-zero latency
// ---------------------------------------------------------------------------

describe("writeNDJSONStream with non-zero latency", () => {
  it("delays between chunks when latency is set", async () => {
    const chunks: string[] = [];
    const timestamps: number[] = [];
    const res = {
      writableEnded: false,
      setHeader: () => {},
      write: (data: string) => {
        chunks.push(data);
        timestamps.push(Date.now());
        return true;
      },
      end: () => {
        (res as { writableEnded: boolean }).writableEnded = true;
      },
    } as unknown as http.ServerResponse;

    const data = [
      { model: "llama3", message: { content: "Hello" }, done: false },
      { model: "llama3", message: { content: " world" }, done: false },
      { model: "llama3", message: { content: "" }, done: true },
    ];

    const start = Date.now();
    const completed = await writeNDJSONStream(res, data, { latency: 30 });
    const elapsed = Date.now() - start;

    expect(completed).toBe(true);
    expect(chunks).toHaveLength(3);
    // With 30ms latency per chunk and 3 chunks, total should be >= 60ms
    // (first chunk has 0 delay with default profile, subsequent chunks have latency)
    expect(elapsed).toBeGreaterThanOrEqual(50);
  });

  it("all chunks are valid NDJSON with non-zero latency", async () => {
    const chunks: string[] = [];
    const res = {
      writableEnded: false,
      setHeader: () => {},
      write: (data: string) => {
        chunks.push(data);
        return true;
      },
      end: () => {
        (res as { writableEnded: boolean }).writableEnded = true;
      },
    } as unknown as http.ServerResponse;

    const data = [
      { model: "llama3", done: false, message: { content: "a" } },
      { model: "llama3", done: true, message: { content: "" } },
    ];

    const completed = await writeNDJSONStream(res, data, { latency: 10 });

    expect(completed).toBe(true);
    expect(chunks).toHaveLength(2);
    // Each chunk should be valid JSON followed by newline
    for (const chunk of chunks) {
      expect(chunk.endsWith("\n")).toBe(true);
      expect(() => JSON.parse(chunk.trim())).not.toThrow();
    }
  });
});

// ---------------------------------------------------------------------------
// Direct handler tests for req.method/req.url fallback branches
// ---------------------------------------------------------------------------

function createMockReq(overrides: Partial<http.IncomingMessage> = {}): http.IncomingMessage {
  return {
    method: undefined,
    url: undefined,
    headers: {},
    ...overrides,
  } as unknown as http.IncomingMessage;
}

function createMockRes(): http.ServerResponse & { _written: string; _status: number } {
  const res = {
    _written: "",
    _status: 0,
    writableEnded: false,
    statusCode: 0,
    writeHead(status: number) {
      res._status = status;
      res.statusCode = status;
    },
    setHeader() {},
    write(data: string) {
      res._written += data;
      return true;
    },
    end(data?: string) {
      if (data) res._written += data;
      res.writableEnded = true;
    },
    destroy() {
      res.writableEnded = true;
    },
  };
  return res as unknown as http.ServerResponse & { _written: string; _status: number };
}

function createDefaults(overrides: Partial<HandlerDefaults> = {}): HandlerDefaults {
  return {
    latency: 0,
    chunkSize: 100,
    replaySpeed: 1,
    logger: new Logger("silent"),
    ...overrides,
  };
}

describe("handleOllama (direct handler call, method/url fallbacks)", () => {
  it("uses fallback for non-streaming text response with undefined method/url", async () => {
    const fixture: Fixture = {
      match: { userMessage: "hi" },
      response: { content: "Hello" },
    };
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllama(
      req,
      res,
      JSON.stringify({
        model: "llama3",
        messages: [{ role: "user", content: "hi" }],
        stream: false,
      }),
      [fixture],
      journal,
      createDefaults(),
      () => {},
    );

    expect(res._status).toBe(200);
    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.path).toBe("/api/chat");
  });

  it("uses fallback for streaming text response", async () => {
    const fixture: Fixture = {
      match: { userMessage: "hi" },
      response: { content: "Hello" },
    };
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllama(
      req,
      res,
      JSON.stringify({ model: "llama3", messages: [{ role: "user", content: "hi" }] }),
      [fixture],
      journal,
      createDefaults(),
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.path).toBe("/api/chat");
  });

  it("uses fallback for malformed JSON", async () => {
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllama(req, res, "{bad", [], journal, createDefaults(), () => {});

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.path).toBe("/api/chat");
  });

  it("uses fallback for missing messages", async () => {
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllama(
      req,
      res,
      JSON.stringify({ model: "llama3" }),
      [],
      journal,
      createDefaults(),
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.response.status).toBe(400);
  });

  it("uses fallback for no fixture match", async () => {
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllama(
      req,
      res,
      JSON.stringify({
        model: "llama3",
        messages: [{ role: "user", content: "x" }],
        stream: false,
      }),
      [],
      journal,
      createDefaults(),
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.response.status).toBe(404);
  });

  it("uses fallback for strict mode", async () => {
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllama(
      req,
      res,
      JSON.stringify({
        model: "llama3",
        messages: [{ role: "user", content: "x" }],
        stream: false,
      }),
      [],
      journal,
      createDefaults({ strict: true }),
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.response.status).toBe(503);
  });

  it("uses fallback for error response", async () => {
    const fixture: Fixture = {
      match: { userMessage: "err" },
      response: { error: { message: "fail", type: "err" }, status: 500 },
    };
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllama(
      req,
      res,
      JSON.stringify({
        model: "llama3",
        messages: [{ role: "user", content: "err" }],
        stream: false,
      }),
      [fixture],
      journal,
      createDefaults(),
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.response.status).toBe(500);
  });

  it("uses fallback for non-streaming tool call response", async () => {
    const fixture: Fixture = {
      match: { userMessage: "tool" },
      response: { toolCalls: [{ name: "fn", arguments: '{"x":1}' }] },
    };
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllama(
      req,
      res,
      JSON.stringify({
        model: "llama3",
        messages: [{ role: "user", content: "tool" }],
        stream: false,
      }),
      [fixture],
      journal,
      createDefaults(),
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.response.status).toBe(200);
  });

  it("uses fallback for streaming tool call response", async () => {
    const fixture: Fixture = {
      match: { userMessage: "tool" },
      response: { toolCalls: [{ name: "fn", arguments: '{"x":1}' }] },
    };
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllama(
      req,
      res,
      JSON.stringify({ model: "llama3", messages: [{ role: "user", content: "tool" }] }),
      [fixture],
      journal,
      createDefaults(),
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.response.status).toBe(200);
  });

  it("uses fallback for unknown response type", async () => {
    const fixture: Fixture = {
      match: { userMessage: "embed" },
      response: { embedding: [0.1] },
    };
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllama(
      req,
      res,
      JSON.stringify({
        model: "llama3",
        messages: [{ role: "user", content: "embed" }],
        stream: false,
      }),
      [fixture],
      journal,
      createDefaults(),
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.response.status).toBe(500);
  });
});

describe("handleOllamaGenerate (direct handler call, method/url fallbacks)", () => {
  it("uses fallback for non-streaming text response", async () => {
    const fixture: Fixture = {
      match: { userMessage: "hi" },
      response: { content: "Hello" },
    };
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllamaGenerate(
      req,
      res,
      JSON.stringify({ model: "llama3", prompt: "hi", stream: false }),
      [fixture],
      journal,
      createDefaults(),
      () => {},
    );

    expect(res._status).toBe(200);
    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.path).toBe("/api/generate");
  });

  it("uses fallback for streaming text response", async () => {
    const fixture: Fixture = {
      match: { userMessage: "hi" },
      response: { content: "Hello" },
    };
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllamaGenerate(
      req,
      res,
      JSON.stringify({ model: "llama3", prompt: "hi" }),
      [fixture],
      journal,
      createDefaults(),
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.path).toBe("/api/generate");
  });

  it("uses fallback for malformed JSON", async () => {
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllamaGenerate(req, res, "{bad", [], journal, createDefaults(), () => {});

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.path).toBe("/api/generate");
  });

  it("uses fallback for missing prompt", async () => {
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllamaGenerate(
      req,
      res,
      JSON.stringify({ model: "llama3" }),
      [],
      journal,
      createDefaults(),
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.response.status).toBe(400);
  });

  it("uses fallback for no fixture match", async () => {
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllamaGenerate(
      req,
      res,
      JSON.stringify({ model: "llama3", prompt: "x", stream: false }),
      [],
      journal,
      createDefaults(),
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.response.status).toBe(404);
  });

  it("uses fallback for strict mode", async () => {
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllamaGenerate(
      req,
      res,
      JSON.stringify({ model: "llama3", prompt: "x", stream: false }),
      [],
      journal,
      createDefaults({ strict: true }),
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.response.status).toBe(503);
  });

  it("uses fallback for error response", async () => {
    const fixture: Fixture = {
      match: { userMessage: "err" },
      response: { error: { message: "fail", type: "err" }, status: 500 },
    };
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllamaGenerate(
      req,
      res,
      JSON.stringify({ model: "llama3", prompt: "err", stream: false }),
      [fixture],
      journal,
      createDefaults(),
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.response.status).toBe(500);
  });

  it("uses fallback for unknown response type (non-streaming)", async () => {
    const fixture: Fixture = {
      match: { userMessage: "embed" },
      response: { embedding: [0.1] },
    };
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllamaGenerate(
      req,
      res,
      JSON.stringify({ model: "llama3", prompt: "embed", stream: false }),
      [fixture],
      journal,
      createDefaults(),
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.response.status).toBe(500);
  });

  it("uses fallback for unknown response type (streaming)", async () => {
    const fixture: Fixture = {
      match: { userMessage: "embed" },
      response: { embedding: [0.1] },
    };
    const journal = new Journal();
    const req = createMockReq();
    const res = createMockRes();

    await handleOllamaGenerate(
      req,
      res,
      JSON.stringify({ model: "llama3", prompt: "embed" }),
      [fixture],
      journal,
      createDefaults(),
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.response.status).toBe(500);
  });
});

// ─── Fix: tool_calls on assistant messages preserved in conversion ───────────

describe("ollamaToCompletionRequest (tool_calls on assistant messages)", () => {
  it("maps inbound tool_calls to ChatMessage.tool_calls with stringified arguments", () => {
    const result = ollamaToCompletionRequest({
      model: "llama3",
      messages: [
        { role: "user", content: "weather?" },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ function: { name: "get_weather", arguments: { city: "NYC" } } }],
        },
        { role: "tool", content: '{"temp": 72}' },
      ],
    });

    expect(result.messages).toHaveLength(3);

    const assistantMsg = result.messages[1];
    expect(assistantMsg.tool_calls).toHaveLength(1);
    expect(assistantMsg.tool_calls![0].id).toBe("call_0");
    expect(assistantMsg.tool_calls![0].type).toBe("function");
    expect(assistantMsg.tool_calls![0].function.name).toBe("get_weather");
    // Arguments must be stringified JSON
    expect(assistantMsg.tool_calls![0].function.arguments).toBe('{"city":"NYC"}');
  });

  it("handles string arguments without double-encoding", () => {
    const result = ollamaToCompletionRequest({
      model: "llama3",
      messages: [
        {
          role: "assistant",
          content: "",
          tool_calls: [{ function: { name: "fn", arguments: '{"x":1}' } }],
        },
      ],
    });

    const assistantMsg = result.messages[0];
    expect(assistantMsg.tool_calls).toHaveLength(1);
    // Already a string — should pass through as-is
    expect(assistantMsg.tool_calls![0].function.arguments).toBe('{"x":1}');
  });

  it("assigns sequential ids for multiple tool_calls", () => {
    const result = ollamaToCompletionRequest({
      model: "llama3",
      messages: [
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { function: { name: "fn_a", arguments: {} } },
            { function: { name: "fn_b", arguments: { y: 2 } } },
          ],
        },
      ],
    });

    const assistantMsg = result.messages[0];
    expect(assistantMsg.tool_calls).toHaveLength(2);
    expect(assistantMsg.tool_calls![0].id).toBe("call_0");
    expect(assistantMsg.tool_calls![1].id).toBe("call_1");
    expect(assistantMsg.tool_calls![0].function.name).toBe("fn_a");
    expect(assistantMsg.tool_calls![1].function.name).toBe("fn_b");
  });

  it("does not add tool_calls when absent", () => {
    const result = ollamaToCompletionRequest({
      model: "llama3",
      messages: [{ role: "user", content: "hi" }],
    });

    expect(result.messages[0].tool_calls).toBeUndefined();
  });
});

// ─── Fix: images field preserved on OllamaMessage ─────────────────────────

describe("ollamaToCompletionRequest (tool result ids)", () => {
  const call = (name: string, city: string, id?: string) => ({
    ...(id !== undefined && { id }),
    function: { name, arguments: { city } },
  });
  const toolIds = (messages: Parameters<typeof ollamaToCompletionRequest>[0]["messages"]) =>
    ollamaChatToCompletionRequest({ model: "llama3", messages }, "keep")
      .messages.filter((m) => m.role === "tool")
      .map((m) => m.tool_call_id);

  it("keeps explicit tool call ids on out-of-order parallel results", () => {
    const messages = [
      {
        role: "assistant" as const,
        content: "",
        tool_calls: [
          call("get_weather", "Tokyo", "call_tokyo"),
          call("get_weather", "NYC", "call_nyc"),
        ],
      },
      { role: "tool" as const, content: "70", tool_name: "get_weather", tool_call_id: "call_nyc" },
      {
        role: "tool" as const,
        content: "85",
        tool_name: "get_weather",
        tool_call_id: "call_tokyo",
      },
    ];
    const result = ollamaChatToCompletionRequest({ model: "llama3", messages }, "keep");
    expect(result.messages[0].tool_calls!.map((tc) => tc.id)).toEqual(["call_tokyo", "call_nyc"]);
    expect(toolIds(messages)).toEqual(["call_nyc", "call_tokyo"]);
    // By default the ids are ignored, as in 1.62.0.
    const byDefault = ollamaToCompletionRequest({ model: "llama3", messages }).messages;
    expect(byDefault[0].tool_calls!.map((tc) => tc.id)).toEqual(["call_0", "call_1"]);
    expect(byDefault.slice(1)).toEqual([
      { role: "tool", content: "70" },
      { role: "tool", content: "85" },
    ]);
  });

  it("pairs results by tool_name when they carry no id", () => {
    expect(
      toolIds([
        {
          role: "assistant",
          content: "",
          tool_calls: [
            call("get_weather", "Tokyo"),
            call("get_time", "Tokyo"),
            call("get_weather", "NYC"),
          ],
        },
        { role: "tool", content: "09:00", tool_name: "get_time" },
        { role: "tool", content: "85", tool_name: "get_weather" },
        { role: "tool", content: "70", tool_name: "get_weather" },
      ]),
    ).toEqual(["call_1", "call_0", "call_2"]);
  });

  it("does not pair by name with a call another result answers by id", () => {
    expect(
      toolIds([
        {
          role: "assistant",
          content: "",
          tool_calls: [call("get_weather", "Tokyo", "a"), call("get_weather", "NYC", "b")],
        },
        { role: "tool", content: "70", tool_name: "get_weather" },
        { role: "tool", content: "85", tool_name: "get_weather", tool_call_id: "a" },
      ]),
    ).toEqual(["b", "a"]);
  });

  it("pairs each round with its own assistant message", () => {
    expect(
      toolIds([
        { role: "assistant", content: "", tool_calls: [call("get_weather", "Tokyo", "first")] },
        { role: "tool", content: "85", tool_name: "get_weather" },
        { role: "assistant", content: "", tool_calls: [call("get_weather", "NYC", "second")] },
        { role: "tool", content: "70", tool_name: "get_weather" },
      ]),
    ).toEqual(["first", "second"]);
  });

  it("leaves a result without an id or a matching name unpaired", () => {
    expect(
      toolIds([
        { role: "assistant", content: "", tool_calls: [call("get_weather", "Tokyo")] },
        { role: "tool", content: "85" },
        { role: "tool", content: "85", tool_name: "other", tool_call_id: "" },
      ]),
    ).toEqual([undefined, undefined]);
  });

  // 1.62.0 accepted any value here, so this must also keep compiling (pnpm typecheck).
  it.each([null as string | null, 1])("accepts and ignores a non-string id: %j", (id) => {
    const messages = [
      {
        role: "assistant" as const,
        content: "",
        tool_calls: [{ id, function: { name: "get_weather", arguments: {} } }],
      },
      { role: "tool" as const, content: "70", tool_name: id, tool_call_id: id },
    ];
    const request = { model: "llama3", messages };
    const byDefault = ollamaToCompletionRequest(request);
    expect(byDefault.messages[0].tool_calls![0].id).toBe("call_0");
    expect(byDefault.messages[1]).toEqual({ role: "tool", content: "70" });
    expect(ollamaChatToCompletionRequest(request, "keep").messages).toEqual(byDefault.messages);
  });

  it("policy.ollamaToolCallIds serves a toolCallId fixture on /api/chat", async () => {
    instance = await createServer([
      { match: { toolCallId: "call_nyc" }, response: { content: "70 in NYC" } },
      { match: { userMessage: "weather" }, response: { content: "first turn" } },
    ]);
    const url = `${instance.url}/api/chat`;
    const request = {
      model: "llama3",
      stream: false,
      messages: [
        { role: "user", content: "weather" },
        { role: "assistant", content: "", tool_calls: [call("get_weather", "NYC", "call_nyc")] },
        { role: "tool", content: "70", tool_name: "get_weather" },
      ],
    };
    const byDefault = await post(url, request);
    expect(JSON.parse(byDefault.body).message.content).toBe("first turn");
    const kept = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-aimock-policy": "ollamaToolCallIds=keep",
      },
      body: JSON.stringify(request),
    });
    expect((await kept.json()).message.content).toBe("70 in NYC");
  });
});

describe("ollamaToCompletionRequest (images field)", () => {
  it("preserves images on message objects through parsing", () => {
    // The images field is on the OllamaMessage interface — verify it parses
    // without error by round-tripping through the conversion.
    const result = ollamaToCompletionRequest({
      model: "llava",
      messages: [
        {
          role: "user",
          content: "describe this image",
          images: ["iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk"],
        },
      ],
    });

    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].content).toBe("describe this image");
    expect(result.model).toBe("llava");
  });
});

// ─── Fix #684: image sent as its own user message ──────────────────────────

describe("POST /api/chat (image as its own user message)", () => {
  const PNG = "iVBORw0KGgo=";
  const imageFixtures: Fixture[] = [
    { match: { userMessage: "describe this image" }, response: { content: "A cat." } },
  ];

  it("matches the prompt when an image only user message follows it", async () => {
    instance = await createServer(imageFixtures, { strict: true });
    const res = await post(`${instance.url}/api/chat`, {
      model: "llava",
      stream: false,
      messages: [
        { role: "user", content: "describe this image" },
        { role: "user", content: "", images: [PNG] },
      ],
    });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).message.content).toBe("A cat.");
  });

  it("still matches a text only request", async () => {
    instance = await createServer(imageFixtures, { strict: true });
    const res = await post(`${instance.url}/api/chat`, {
      model: "llava",
      stream: false,
      messages: [{ role: "user", content: "describe this image" }],
    });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).message.content).toBe("A cat.");
  });

  it("maps empty content with images to null and keeps a plain empty string", () => {
    const result = ollamaToCompletionRequest({
      model: "llava",
      messages: [
        { role: "user", content: "" },
        { role: "user", content: "describe this image", images: [PNG] },
        { role: "user", content: "", images: [PNG] },
        { role: "user", content: "", images: [] },
      ],
    });

    expect(result.messages.map((m) => m.content)).toEqual(["", "describe this image", null, ""]);
  });
});

// ─── Image only prompt on /api/generate ────────────────────────────────────

describe("POST /api/generate (image only prompt)", () => {
  const PNG = "iVBORw0KGgo=";
  const imageFixtures: Fixture[] = [
    { match: { userMessage: "describe this image" }, response: { content: "A cat." } },
    { match: { model: "llava-img" }, response: { content: "Image seen." } },
  ];

  it("accepts an empty prompt with images and matches a non text fixture", async () => {
    instance = await createServer(imageFixtures, { strict: true });
    const res = await post(`${instance.url}/api/generate`, {
      model: "llava-img",
      prompt: "",
      images: [PNG],
      stream: false,
    });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).response).toBe("Image seen.");
  });

  it("maps the image only prompt to null user content", async () => {
    instance = await createServer(imageFixtures, { strict: true });
    await post(`${instance.url}/api/generate`, {
      model: "llava-img",
      prompt: "",
      images: [PNG],
      stream: false,
    });

    const entry = instance.journal.getLast();
    expect(entry?.body?.messages).toEqual([{ role: "user", content: null }]);
  });

  it("does not let an image only prompt match a userMessage fixture", async () => {
    instance = await createServer(imageFixtures, { strict: true });
    const res = await post(`${instance.url}/api/generate`, {
      model: "llava",
      prompt: "",
      images: [PNG],
      stream: false,
    });

    expect(res.status).toBe(503);
  });

  it("still matches a prompt with text and images", async () => {
    instance = await createServer(imageFixtures, { strict: true });
    const res = await post(`${instance.url}/api/generate`, {
      model: "llava",
      prompt: "describe this image",
      images: [PNG],
      stream: false,
    });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).response).toBe("A cat.");
  });

  it.each([
    ["no images", { prompt: "" }],
    ["an empty images array", { prompt: "", images: [] }],
    ["a missing prompt", { images: [PNG] }],
    ["a non string prompt", { prompt: 42, images: [PNG] }],
  ])("still returns 400 for %s", async (_label, fields) => {
    instance = await createServer(imageFixtures, { strict: true });
    const res = await post(`${instance.url}/api/generate`, {
      model: "llava-img",
      stream: false,
      ...fields,
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.message).toBe("Invalid request: prompt field is required");
  });
});

// ─── Fix: system and images on /api/generate ────────────────────────────────

describe("POST /api/generate (system field)", () => {
  it("prepends system message in conversion so fixture matching sees it", async () => {
    const systemFixture: Fixture = {
      match: {
        predicate: (req) =>
          req.messages[0]?.role === "system" && req.messages[0]?.content === "You are a pirate",
      },
      response: { content: "Ahoy!" },
    };
    instance = await createServer([systemFixture]);
    const res = await post(`${instance.url}/api/generate`, {
      model: "llama3",
      prompt: "greet me",
      system: "You are a pirate",
      stream: false,
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.response).toBe("Ahoy!");
  });

  it("works without system field (no extra message prepended)", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/api/generate`, {
      model: "llama3",
      prompt: "hello",
      stream: false,
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.response).toBe("Hi there!");
  });
});

// ─── POST /api/embeddings ──────────────────────────────────────────────────

describe("POST /api/embeddings — Ollama Embeddings API", () => {
  it("returns a deterministic embedding when no fixture matches (prompt field)", async () => {
    instance = await createServer([]);
    const res = await post(`${instance.url}/api/embeddings`, {
      model: "nomic-embed-text",
      prompt: "hello world",
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.model).toBe("nomic-embed-text");
    expect(Array.isArray(body.embedding)).toBe(true);
    expect(body.embedding.length).toBe(1536);
    // All values should be numbers between -1 and 1
    for (const val of body.embedding) {
      expect(typeof val).toBe("number");
      expect(val).toBeGreaterThanOrEqual(-1);
      expect(val).toBeLessThanOrEqual(1);
    }
  });

  it("returns a deterministic embedding when no fixture matches (input field)", async () => {
    instance = await createServer([]);
    const res = await post(`${instance.url}/api/embeddings`, {
      model: "nomic-embed-text",
      input: "hello world",
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.model).toBe("nomic-embed-text");
    expect(Array.isArray(body.embedding)).toBe(true);
    expect(body.embedding.length).toBe(1536);
  });

  it("is deterministic — same input produces same embedding", async () => {
    instance = await createServer([]);
    const res1 = await post(`${instance.url}/api/embeddings`, {
      model: "nomic-embed-text",
      prompt: "deterministic test",
    });
    const res2 = await post(`${instance.url}/api/embeddings`, {
      model: "nomic-embed-text",
      prompt: "deterministic test",
    });

    const body1 = JSON.parse(res1.body);
    const body2 = JSON.parse(res2.body);
    expect(body1.embedding).toEqual(body2.embedding);
  });

  it("different inputs produce different embeddings", async () => {
    instance = await createServer([]);
    const res1 = await post(`${instance.url}/api/embeddings`, {
      model: "nomic-embed-text",
      prompt: "hello",
    });
    const res2 = await post(`${instance.url}/api/embeddings`, {
      model: "nomic-embed-text",
      prompt: "goodbye",
    });

    const body1 = JSON.parse(res1.body);
    const body2 = JSON.parse(res2.body);
    expect(body1.embedding).not.toEqual(body2.embedding);
  });

  it("returns Ollama-format response (single embedding, not array of objects)", async () => {
    instance = await createServer([]);
    const res = await post(`${instance.url}/api/embeddings`, {
      model: "nomic-embed-text",
      prompt: "test",
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    // Ollama format: { model, embedding: [...] }
    // NOT OpenAI format: { object, data: [{ embedding: [...] }] }
    expect(body.model).toBe("nomic-embed-text");
    expect(Array.isArray(body.embedding)).toBe(true);
    expect(body.object).toBeUndefined();
    expect(body.data).toBeUndefined();
  });

  it("matches fixture with embedding response", async () => {
    const embFixture: Fixture = {
      match: { inputText: "test embedding" },
      response: { embedding: [0.1, 0.2, 0.3, 0.4] },
    };
    instance = await createServer([embFixture]);
    const res = await post(`${instance.url}/api/embeddings`, {
      model: "nomic-embed-text",
      prompt: "test embedding",
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.model).toBe("nomic-embed-text");
    expect(body.embedding).toEqual([0.1, 0.2, 0.3, 0.4]);
  });

  it("returns 400 for malformed JSON", async () => {
    instance = await createServer([]);
    const res = await postRaw(`${instance.url}/api/embeddings`, "not json");

    expect(res.status).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error.message).toMatch(/Malformed JSON/);
  });

  it("returns 400 when neither prompt nor input is provided", async () => {
    instance = await createServer([]);
    const res = await post(`${instance.url}/api/embeddings`, {
      model: "nomic-embed-text",
    });

    expect(res.status).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error.message).toMatch(/prompt or input field is required/);
  });

  it("prefers prompt over input when both are provided", async () => {
    instance = await createServer([]);
    const res1 = await post(`${instance.url}/api/embeddings`, {
      model: "nomic-embed-text",
      prompt: "use this",
      input: "not this",
    });
    const res2 = await post(`${instance.url}/api/embeddings`, {
      model: "nomic-embed-text",
      prompt: "use this",
    });

    const body1 = JSON.parse(res1.body);
    const body2 = JSON.parse(res2.body);
    expect(body1.embedding).toEqual(body2.embedding);
  });

  it("journals embedding requests", async () => {
    instance = await createServer([]);
    await post(`${instance.url}/api/embeddings`, {
      model: "nomic-embed-text",
      prompt: "test journal",
    });

    const entries = instance.journal.getAll();
    expect(entries.length).toBeGreaterThanOrEqual(1);
    const entry = entries[entries.length - 1];
    expect(entry.path).toBe("/api/embeddings");
    expect(entry.response.status).toBe(200);
  });
});

// ─── POST /api/embed (current Ollama endpoint) ───────────────────────

describe("POST /api/embed — Ollama Embeddings API", () => {
  it("returns the current endpoint response with one vector per input", async () => {
    instance = await createServer([]);
    const res = await post(`${instance.url}/api/embed`, {
      model: "nomic-embed-text",
      input: "hello world",
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.model).toBe("nomic-embed-text");
    expect(body).not.toHaveProperty("embedding");
    expect(Array.isArray(body.embeddings)).toBe(true);
    expect(body.embeddings).toHaveLength(1);
    expect(body.embeddings[0]).toHaveLength(1536);
  });
});

// ─── Fixture usage → prompt_eval_count / eval_count (#686) ──────────────────

describe("Ollama fixture usage (#686)", () => {
  const usageFixtures: Fixture[] = [
    {
      match: { userMessage: "usage-probe" },
      response: {
        content: "hello from the probe",
        usage: { prompt_tokens: 111, completion_tokens: 22, total_tokens: 133 },
      },
    },
    {
      match: { userMessage: "usage-tool" },
      response: {
        toolCalls: [{ name: "get_weather", arguments: '{"city":"NYC"}' }],
        usage: { prompt_tokens: 7, completion_tokens: 3 },
      },
    },
    {
      match: { userMessage: "usage-combined" },
      response: {
        content: "checking",
        toolCalls: [{ name: "get_weather", arguments: '{"city":"NYC"}' }],
        usage: { prompt_tokens: 9, completion_tokens: 4 },
      },
    },
    {
      match: { userMessage: "usage-prompt-only" },
      response: { content: "p", usage: { prompt_tokens: 5 } },
    },
    {
      match: { userMessage: "usage-completion-only" },
      response: { content: "c", usage: { completion_tokens: 6 } },
    },
    { match: { userMessage: "plain-probe" }, response: { content: "hello plain" } },
  ];

  const lastLine = (body: string) => JSON.parse(body.trim().split("\n").at(-1)!);

  const terminal = async (path: "/api/chat" | "/api/generate", msg: string, stream: boolean) => {
    const body =
      path === "/api/chat"
        ? { model: "llama3", messages: [{ role: "user", content: msg }], stream }
        : { model: "llama3", prompt: msg, stream };
    const res = await post(`${instance!.url}${path}`, body);
    expect(res.status).toBe(200);
    return lastLine(res.body);
  };

  const zeroDurations = (final: Record<string, unknown>) => {
    expect(final.total_duration).toBe(0);
    expect(final.load_duration).toBe(0);
    expect(final.prompt_eval_duration).toBe(0);
    expect(final.eval_duration).toBe(0);
  };

  for (const path of ["/api/chat", "/api/generate"] as const) {
    for (const stream of [false, true]) {
      it(`${path} stream=${stream} reports fixture usage counts`, async () => {
        instance = await createServer(usageFixtures);
        const final = await terminal(path, "usage-probe", stream);
        expect(final.done).toBe(true);
        expect(final.prompt_eval_count).toBe(111);
        expect(final.eval_count).toBe(22);
        zeroDurations(final);
      });
    }
  }

  for (const stream of [false, true]) {
    it(`/api/chat stream=${stream} reports usage on tool-call fixtures`, async () => {
      instance = await createServer(usageFixtures);
      const final = await terminal("/api/chat", "usage-tool", stream);
      expect(final.prompt_eval_count).toBe(7);
      expect(final.eval_count).toBe(3);
      zeroDurations(final);
    });

    it(`/api/chat stream=${stream} reports usage on content+tool-call fixtures`, async () => {
      instance = await createServer(usageFixtures);
      const final = await terminal("/api/chat", "usage-combined", stream);
      expect(final.prompt_eval_count).toBe(9);
      expect(final.eval_count).toBe(4);
      zeroDurations(final);
    });
  }

  it("maps partial usage and leaves the missing count at 0", async () => {
    instance = await createServer(usageFixtures);
    const promptOnly = await terminal("/api/chat", "usage-prompt-only", false);
    expect(promptOnly.prompt_eval_count).toBe(5);
    expect(promptOnly.eval_count).toBe(0);
    const completionOnly = await terminal("/api/generate", "usage-completion-only", true);
    expect(completionOnly.prompt_eval_count).toBe(0);
    expect(completionOnly.eval_count).toBe(6);
  });

  it("keeps the terminal field order when usage is supplied", async () => {
    instance = await createServer(usageFixtures);
    const withUsage = await terminal("/api/chat", "usage-probe", true);
    const without = await terminal("/api/chat", "plain-probe", true);
    expect(Object.keys(withUsage)).toEqual(Object.keys(without));
  });

  it("serves unchanged output for fixtures without usage", async () => {
    instance = await createServer(usageFixtures);
    const durations = {
      done: true,
      done_reason: "stop",
      total_duration: 0,
      load_duration: 0,
      prompt_eval_count: 0,
      prompt_eval_duration: 0,
      eval_count: 0,
      eval_duration: 0,
    };
    const normalize = (body: string) => body.replace(/"created_at":"[^"]*"/g, '"created_at":"X"');
    const chat = await post(`${instance.url}/api/chat`, {
      model: "llama3",
      messages: [{ role: "user", content: "plain-probe" }],
      stream: false,
    });
    expect(normalize(chat.body)).toBe(
      JSON.stringify({
        model: "llama3",
        created_at: "X",
        message: { role: "assistant", content: "hello plain" },
        ...durations,
      }),
    );
    const generate = await post(`${instance.url}/api/generate`, {
      model: "llama3",
      prompt: "plain-probe",
      stream: true,
    });
    expect(normalize(generate.body.trim().split("\n").at(-1)!)).toBe(
      JSON.stringify({
        model: "llama3",
        created_at: "X",
        response: "",
        ...durations,
        context: [],
      }),
    );
  });
});
