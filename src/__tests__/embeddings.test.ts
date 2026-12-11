import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import { PassThrough } from "node:stream";
import {
  isEmbeddingResponse,
  generateDeterministicEmbedding,
  buildEmbeddingResponse,
} from "../helpers.js";
import type { Fixture } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";
import { handleEmbeddings } from "../embeddings.js";
import { Journal } from "../journal.js";
import { Logger } from "../logger.js";

// ---------------------------------------------------------------------------
// isEmbeddingResponse type guard
// ---------------------------------------------------------------------------

describe("isEmbeddingResponse", () => {
  it("identifies embedding responses", () => {
    expect(isEmbeddingResponse({ embedding: [0.1, -0.2, 0.3] })).toBe(true);
  });

  it("identifies empty embedding array as embedding response", () => {
    expect(isEmbeddingResponse({ embedding: [] })).toBe(true);
  });

  it("rejects text responses", () => {
    expect(isEmbeddingResponse({ content: "hello" })).toBe(false);
  });

  it("rejects tool call responses", () => {
    expect(isEmbeddingResponse({ toolCalls: [] })).toBe(false);
  });

  it("rejects error responses", () => {
    expect(isEmbeddingResponse({ error: { message: "fail" } })).toBe(false);
  });

  it("rejects objects where embedding is not an array", () => {
    expect(isEmbeddingResponse({ embedding: "not-an-array" } as never)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// generateDeterministicEmbedding
// ---------------------------------------------------------------------------

describe("generateDeterministicEmbedding", () => {
  it("generates an embedding of the default dimension (1536)", () => {
    const embedding = generateDeterministicEmbedding("hello");
    expect(embedding).toHaveLength(1536);
  });

  it("generates an embedding of a custom dimension", () => {
    const embedding = generateDeterministicEmbedding("hello", 768);
    expect(embedding).toHaveLength(768);
  });

  it("all values are numbers between -1 and 1", () => {
    const embedding = generateDeterministicEmbedding("test input");
    for (const val of embedding) {
      expect(typeof val).toBe("number");
      expect(val).toBeGreaterThanOrEqual(-1);
      expect(val).toBeLessThanOrEqual(1);
    }
  });

  it("is deterministic — same input produces same output", () => {
    const a = generateDeterministicEmbedding("hello world");
    const b = generateDeterministicEmbedding("hello world");
    expect(a).toEqual(b);
  });

  it("different inputs produce different embeddings", () => {
    const a = generateDeterministicEmbedding("hello");
    const b = generateDeterministicEmbedding("goodbye");
    expect(a).not.toEqual(b);
  });

  it("generates a single-dimension embedding", () => {
    const embedding = generateDeterministicEmbedding("test", 1);
    expect(embedding).toHaveLength(1);
    expect(typeof embedding[0]).toBe("number");
  });
});

// ---------------------------------------------------------------------------
// buildEmbeddingResponse
// ---------------------------------------------------------------------------

describe("buildEmbeddingResponse", () => {
  it("builds a valid OpenAI embedding response for a single input", () => {
    const embedding = [0.1, -0.2, 0.3];
    const response = buildEmbeddingResponse([embedding], "text-embedding-3-small");

    expect(response.object).toBe("list");
    expect(response.model).toBe("text-embedding-3-small");
    expect(response.data).toHaveLength(1);
    expect(response.data[0].object).toBe("embedding");
    expect(response.data[0].index).toBe(0);
    expect(response.data[0].embedding).toEqual(embedding);
    expect(response.usage).toEqual({ prompt_tokens: 0, total_tokens: 0 });
  });

  it("builds a response for multiple inputs with correct indices", () => {
    const embeddings = [
      [0.1, -0.2],
      [0.3, -0.4],
      [0.5, -0.6],
    ];
    const response = buildEmbeddingResponse(embeddings, "text-embedding-3-small");

    expect(response.data).toHaveLength(3);
    expect(response.data[0].index).toBe(0);
    expect(response.data[1].index).toBe(1);
    expect(response.data[2].index).toBe(2);
    expect(response.data[0].embedding).toEqual([0.1, -0.2]);
    expect(response.data[1].embedding).toEqual([0.3, -0.4]);
    expect(response.data[2].embedding).toEqual([0.5, -0.6]);
  });

  it("preserves the model name", () => {
    const response = buildEmbeddingResponse([[0.1]], "custom-model");
    expect(response.model).toBe("custom-model");
  });
});

// ---------------------------------------------------------------------------
// Integration tests: POST /v1/embeddings
// ---------------------------------------------------------------------------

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

let instance: ServerInstance | null = null;

afterEach(async () => {
  if (instance) {
    await new Promise<void>((resolve) => {
      instance!.server.close(() => resolve());
    });
    instance = null;
  }
});

describe("POST /v1/embeddings (no fixture — deterministic fallback)", () => {
  it("returns a deterministic embedding for a single string input", async () => {
    instance = await createServer([]);
    const res = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "hello world",
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/json");

    const body = JSON.parse(res.body);
    expect(body.object).toBe("list");
    expect(body.model).toBe("text-embedding-3-small");
    expect(body.data).toHaveLength(1);
    expect(body.data[0].object).toBe("embedding");
    expect(body.data[0].index).toBe(0);
    expect(body.data[0].embedding).toHaveLength(1536);
    expect(body.usage).toEqual({ prompt_tokens: 0, total_tokens: 0 });
  });

  it("returns deterministic embeddings for multiple string inputs", async () => {
    instance = await createServer([]);
    const res = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: ["hello", "world"],
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data).toHaveLength(2);
    expect(body.data[0].index).toBe(0);
    expect(body.data[1].index).toBe(1);
    expect(body.data[0].embedding).toHaveLength(1536);
    expect(body.data[1].embedding).toHaveLength(1536);
    // Different inputs produce different embeddings
    expect(body.data[0].embedding).not.toEqual(body.data[1].embedding);
  });

  it("respects the dimensions parameter", async () => {
    instance = await createServer([]);
    const res = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "test",
      dimensions: 256,
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data[0].embedding).toHaveLength(256);
  });

  it("is deterministic — same input produces same embedding", async () => {
    instance = await createServer([]);
    const res1 = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "deterministic test",
    });
    const res2 = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "deterministic test",
    });

    const body1 = JSON.parse(res1.body);
    const body2 = JSON.parse(res2.body);
    expect(body1.data[0].embedding).toEqual(body2.data[0].embedding);
  });
});

describe("POST /v1/embeddings (fixture matching)", () => {
  it("returns fixture embedding when inputText matches", async () => {
    const fixtures: Fixture[] = [
      {
        match: { inputText: "special" },
        response: { embedding: [0.1, 0.2, 0.3] },
      },
    ];
    instance = await createServer(fixtures);
    const res = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "this is special input",
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data[0].embedding).toEqual([0.1, 0.2, 0.3]);
  });

  it("returns fixture embedding for each input in a multi-input request", async () => {
    const fixtures: Fixture[] = [
      {
        match: { inputText: "match" },
        response: { embedding: [0.5, 0.6] },
      },
    ];
    instance = await createServer(fixtures);
    const res = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: ["match this", "also match this"],
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data).toHaveLength(2);
    // Both should get the fixture embedding since the combined input matches
    expect(body.data[0].embedding).toEqual([0.5, 0.6]);
    expect(body.data[1].embedding).toEqual([0.5, 0.6]);
  });

  it("returns error fixture with correct status", async () => {
    const fixtures: Fixture[] = [
      {
        match: { inputText: "fail" },
        response: {
          error: {
            message: "Rate limited",
            type: "rate_limit_error",
            code: "rate_limit",
          },
          status: 429,
        },
      },
    ];
    instance = await createServer(fixtures);
    const res = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "fail this request",
    });

    expect(res.status).toBe(429);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("Rate limited");
  });

  it("falls through to deterministic when no fixture matches", async () => {
    const fixtures: Fixture[] = [
      {
        match: { inputText: "specific-only" },
        response: { embedding: [0.1] },
      },
    ];
    instance = await createServer(fixtures);
    const res = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "something completely different",
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    // Should get a deterministic embedding, not the fixture
    expect(body.data[0].embedding).toHaveLength(1536);
  });
});

describe("POST /v1/embeddings (error with various status codes)", () => {
  it("returns 401 for authentication error fixture", async () => {
    const fixtures: Fixture[] = [
      {
        match: { inputText: "auth-fail" },
        response: {
          error: {
            message: "Invalid API key",
            type: "authentication_error",
            code: "invalid_api_key",
          },
          status: 401,
        },
      },
    ];
    instance = await createServer(fixtures);
    const res = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "auth-fail request",
    });

    expect(res.status).toBe(401);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("Invalid API key");
    expect(body.error.type).toBe("authentication_error");
    expect(body.error.code).toBe("invalid_api_key");
  });

  it("returns 503 for service unavailable error fixture", async () => {
    const fixtures: Fixture[] = [
      {
        match: { inputText: "service-down" },
        response: {
          error: {
            message: "Service unavailable",
            type: "server_error",
            code: "service_unavailable",
          },
          status: 503,
        },
      },
    ];
    instance = await createServer(fixtures);
    const res = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "service-down request",
    });

    expect(res.status).toBe(503);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("Service unavailable");
    expect(body.error.type).toBe("server_error");
    expect(body.error.code).toBe("service_unavailable");
  });
});

describe("POST /v1/embeddings (error handling)", () => {
  it("returns 400 for malformed JSON", async () => {
    instance = await createServer([]);
    const res = await postRaw(`${instance.url}/v1/embeddings`, "{not valid");

    expect(res.status).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error.message).toMatch(/^Malformed JSON body: /);
    expect(body.error.code).toBe("invalid_json");
  });
});

describe("POST /v1/embeddings (journal)", () => {
  it("records successful embedding requests in journal", async () => {
    instance = await createServer([]);
    await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "journal test",
    });

    expect(instance.journal.size).toBe(1);
    const entry = instance.journal.getLast();
    expect(entry!.path).toBe("/v1/embeddings");
    expect(entry!.method).toBe("POST");
    expect(entry!.response.status).toBe(200);
  });

  it("records fixture-matched embedding requests", async () => {
    const fixture: Fixture = {
      match: { inputText: "tracked" },
      response: { embedding: [0.1] },
    };
    instance = await createServer([fixture]);
    await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "tracked input",
    });

    const entry = instance.journal.getLast();
    expect(entry!.response.status).toBe(200);
    expect(entry!.response.fixture).toBe(fixture);
  });
});

describe("POST /v1/embeddings (incompatible fixture response type)", () => {
  it("returns 500 when a non-embedding fixture matches via predicate", async () => {
    const fixtures: Fixture[] = [
      {
        match: { predicate: () => true },
        response: { content: "I am a text response, not an embedding" },
      },
    ];
    instance = await createServer(fixtures);
    const res = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "anything",
    });

    expect(res.status).toBe(500);
    const body = JSON.parse(res.body);
    expect(body.error.message).toContain("did not match any known embedding type");
  });
});

describe("POST /v1/embeddings (CORS)", () => {
  it("includes CORS headers", async () => {
    instance = await createServer([]);
    const res = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "cors test",
    });

    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });
});

// ---------------------------------------------------------------------------
// encoding_format: base64
// ---------------------------------------------------------------------------

describe("POST /v1/embeddings (encoding_format: base64)", () => {
  // OpenAI returns each embedding as a base64 string of little-endian Float32
  // values when encoding_format is "base64"; SDK callers decode it themselves.
  function decode(b64: string): number[] {
    const buf = Buffer.from(b64, "base64");
    return Array.from({ length: buf.length / 4 }, (_, i) => buf.readFloatLE(i * 4));
  }

  it("returns base64 strings that decode to the float embedding", async () => {
    instance = await createServer([]);
    const resFloat = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "same input for both",
      encoding_format: "float",
    });
    const resBase64 = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: ["same input for both", "second"],
      encoding_format: "base64",
    });

    expect(resBase64.status).toBe(200);
    const bodyFloat = JSON.parse(resFloat.body);
    const bodyBase64 = JSON.parse(resBase64.body);
    expect(bodyBase64.data).toHaveLength(2);
    expect(typeof bodyBase64.data[0].embedding).toBe("string");
    const decoded = decode(bodyBase64.data[0].embedding);
    expect(decoded).toHaveLength(1536);
    decoded.forEach((v, i) => expect(v).toBeCloseTo(bodyFloat.data[0].embedding[i], 6));
  });

  it("returns a fixture embedding as base64 when requested", async () => {
    instance = await createServer([
      { match: { inputText: "fx" }, response: { embedding: [0.5, -1.25, 3] } },
    ]);
    const res = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "fx",
      encoding_format: "base64",
    });
    const body = JSON.parse(res.body);
    expect(decode(body.data[0].embedding)).toEqual([0.5, -1.25, 3]);
  });

  it("keeps float arrays when encoding_format is float or absent", async () => {
    instance = await createServer([]);
    for (const extra of [{ encoding_format: "float" }, {}]) {
      const res = await post(`${instance.url}/v1/embeddings`, {
        model: "text-embedding-3-small",
        input: "plain",
        ...extra,
      });
      expect(Array.isArray(JSON.parse(res.body).data[0].embedding)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// empty input string
// ---------------------------------------------------------------------------

describe("POST /v1/embeddings (empty input string)", () => {
  it("returns a deterministic embedding for an empty string input", async () => {
    instance = await createServer([]);
    const res = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "",
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data).toHaveLength(1);
    expect(body.data[0].embedding).toHaveLength(1536);
    // Should be deterministic — same empty string gives same result
    expect(typeof body.data[0].embedding[0]).toBe("number");
  });

  it("produces the same embedding on repeated calls with empty input", async () => {
    instance = await createServer([]);
    const res1 = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "",
    });
    const res2 = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "",
    });

    const body1 = JSON.parse(res1.body);
    const body2 = JSON.parse(res2.body);
    expect(body1.data[0].embedding).toEqual(body2.data[0].embedding);
  });

  it("empty string produces a different embedding than non-empty string", async () => {
    instance = await createServer([]);
    const resEmpty = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "",
    });
    const resNonEmpty = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "hello",
    });

    const bodyEmpty = JSON.parse(resEmpty.body);
    const bodyNonEmpty = JSON.parse(resNonEmpty.body);
    expect(bodyEmpty.data[0].embedding).not.toEqual(bodyNonEmpty.data[0].embedding);
  });
});

// ---------------------------------------------------------------------------
// sequential embedding responses
// ---------------------------------------------------------------------------

describe("POST /v1/embeddings (sequential embedding responses)", () => {
  it("advances through sequenced fixtures using sequenceIndex + inputText", async () => {
    const fixtures: Fixture[] = [
      {
        match: { inputText: "query", sequenceIndex: 0 },
        response: { embedding: [0.1, 0.2, 0.3] },
      },
      {
        match: { inputText: "query", sequenceIndex: 1 },
        response: { embedding: [0.4, 0.5, 0.6] },
      },
    ];
    instance = await createServer(fixtures);

    // First request: should match sequenceIndex 0
    const res0 = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "query text",
    });
    expect(res0.status).toBe(200);
    const body0 = JSON.parse(res0.body);
    expect(body0.data[0].embedding).toEqual([0.1, 0.2, 0.3]);

    // Second request: should match sequenceIndex 1
    const res1 = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "query text",
    });
    expect(res1.status).toBe(200);
    const body1 = JSON.parse(res1.body);
    expect(body1.data[0].embedding).toEqual([0.4, 0.5, 0.6]);
  });

  it("falls back to deterministic after exhausting sequenced fixtures", async () => {
    const fixtures: Fixture[] = [
      {
        match: { inputText: "once", sequenceIndex: 0 },
        response: { embedding: [0.9, 0.8, 0.7] },
      },
    ];
    instance = await createServer(fixtures);

    // First request: matches sequenceIndex 0
    const res0 = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "once upon a time",
    });
    expect(res0.status).toBe(200);
    const body0 = JSON.parse(res0.body);
    expect(body0.data[0].embedding).toEqual([0.9, 0.8, 0.7]);

    // Second request: no sequenceIndex 1 fixture, falls through to deterministic
    const res1 = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "once upon a time",
    });
    expect(res1.status).toBe(200);
    const body1 = JSON.parse(res1.body);
    expect(body1.data[0].embedding).toHaveLength(1536);
    expect(body1.data[0].embedding).not.toEqual([0.9, 0.8, 0.7]);
  });
});

// ---------------------------------------------------------------------------
// Unicode input handling
// ---------------------------------------------------------------------------

describe("POST /v1/embeddings (Unicode input handling)", () => {
  it("generates deterministic embeddings for emoji input", async () => {
    instance = await createServer([]);
    const res = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "\u{1F600}\u{1F680}\u{2728}",
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data).toHaveLength(1);
    expect(body.data[0].embedding).toHaveLength(1536);
  });

  it("generates deterministic embeddings for CJK characters", async () => {
    instance = await createServer([]);
    const res = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "\u4F60\u597D\u4E16\u754C",
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data).toHaveLength(1);
    expect(body.data[0].embedding).toHaveLength(1536);
  });

  it("is deterministic for repeated Unicode input", async () => {
    instance = await createServer([]);
    const unicodeInput = "\u{1F600} \u4F60\u597D \u00E9\u00E8\u00EA";
    const res1 = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: unicodeInput,
    });
    const res2 = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: unicodeInput,
    });

    const body1 = JSON.parse(res1.body);
    const body2 = JSON.parse(res2.body);
    expect(body1.data[0].embedding).toEqual(body2.data[0].embedding);
  });

  it("produces different embeddings for different Unicode inputs", async () => {
    instance = await createServer([]);
    const res1 = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "\u4F60\u597D",
    });
    const res2 = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "\u3053\u3093\u306B\u3061\u306F",
    });

    const body1 = JSON.parse(res1.body);
    const body2 = JSON.parse(res2.body);
    expect(body1.data[0].embedding).not.toEqual(body2.data[0].embedding);
  });
});

// ─── Branch coverage: strict mode, error defaults, incompatible response ─────

describe("POST /v1/embeddings (strict mode)", () => {
  it("returns 503 when strict mode is enabled and no fixture matches", async () => {
    instance = await createServer([], { strict: true });
    const res = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "unmatched input",
    });

    expect(res.status).toBe(503);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("Strict mode: no fixture matched");
    expect(body.error.code).toBe("no_fixture_match");
  });
});

describe("POST /v1/embeddings (error response with default status)", () => {
  it("defaults error status to 500 when status field is omitted", async () => {
    const fixtures: Fixture[] = [
      {
        match: { inputText: "error-no-status" },
        response: {
          error: {
            message: "Server error",
            type: "server_error",
          },
        } as Fixture["response"],
      },
    ];
    instance = await createServer(fixtures);
    const res = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "error-no-status test",
    });

    expect(res.status).toBe(500);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("Server error");
  });
});

// ─── Direct handler tests: covering ?? fallbacks on req.method/req.url ───────

function createMockRes(): http.ServerResponse {
  const res = new PassThrough() as unknown as http.ServerResponse;
  let ended = false;
  const headers: Record<string, string> = {};
  res.setHeader = (name: string, value: string | number | readonly string[]) => {
    headers[name.toLowerCase()] = String(value);
    return res;
  };
  res.writeHead = (
    statusCode: number,
    arg1?: string | http.OutgoingHttpHeaders | http.OutgoingHttpHeader[],
    arg2?: http.OutgoingHttpHeaders | http.OutgoingHttpHeader[],
  ) => {
    (res as { statusCode: number }).statusCode = statusCode;
    const hdrs = typeof arg1 === "string" ? arg2 : arg1;
    if (hdrs && !Array.isArray(hdrs)) {
      for (const [k, v] of Object.entries(hdrs)) {
        headers[k.toLowerCase()] = String(v);
      }
    }
    return res;
  };
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  res.write = (chunk: string) => true;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  res.end = ((...args: unknown[]) => {
    ended = true;
    return res;
  }) as typeof res.end;
  Object.defineProperty(res, "writableEnded", { get: () => ended });
  res.destroy = () => {
    ended = true;
    return res;
  };
  return res;
}

describe("handleEmbeddings (direct call — ?? fallback branches)", () => {
  it("uses fallback POST and /v1/embeddings when req.method and req.url are undefined", async () => {
    const journal = new Journal();
    const logger = new Logger("silent");
    const defaults = { latency: 0, chunkSize: 10, replaySpeed: 1, logger };

    const mockReq = {
      method: undefined,
      url: undefined,
      headers: {},
    } as unknown as http.IncomingMessage;

    const mockRes = createMockRes();

    await handleEmbeddings(
      mockReq,
      mockRes,
      JSON.stringify({
        model: "text-embedding-3-small",
        input: "hello",
      }),
      [],
      journal,
      defaults,
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.path).toBe("/v1/embeddings");
    expect(entry!.response.status).toBe(200);
  });

  it("uses fallback method/path on malformed JSON with undefined req fields", async () => {
    const journal = new Journal();
    const logger = new Logger("silent");
    const defaults = { latency: 0, chunkSize: 10, replaySpeed: 1, logger };

    const mockReq = {
      method: undefined,
      url: undefined,
      headers: {},
    } as unknown as http.IncomingMessage;

    const mockRes = createMockRes();

    await handleEmbeddings(mockReq, mockRes, "{bad", [], journal, defaults, () => {});

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.path).toBe("/v1/embeddings");
    expect(entry!.response.status).toBe(400);
  });

  it("uses fallback for strict mode with undefined req fields", async () => {
    const journal = new Journal();
    const logger = new Logger("silent");
    const defaults = { latency: 0, chunkSize: 10, replaySpeed: 1, logger, strict: true };

    const mockReq = {
      method: undefined,
      url: undefined,
      headers: {},
    } as unknown as http.IncomingMessage;

    const mockRes = createMockRes();

    await handleEmbeddings(
      mockReq,
      mockRes,
      JSON.stringify({
        model: "text-embedding-3-small",
        input: "unmatched",
      }),
      [],
      journal,
      defaults,
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.path).toBe("/v1/embeddings");
    expect(entry!.response.status).toBe(503);
  });

  it("uses fallback for error fixture with undefined req fields", async () => {
    const journal = new Journal();
    const logger = new Logger("silent");
    const defaults = { latency: 0, chunkSize: 10, replaySpeed: 1, logger };

    const errorFixture: Fixture = {
      match: { inputText: "err" },
      response: {
        error: { message: "Fail", type: "server_error" },
        status: 500,
      },
    };

    const mockReq = {
      method: undefined,
      url: undefined,
      headers: {},
    } as unknown as http.IncomingMessage;

    const mockRes = createMockRes();

    await handleEmbeddings(
      mockReq,
      mockRes,
      JSON.stringify({
        model: "text-embedding-3-small",
        input: "err input",
      }),
      [errorFixture],
      journal,
      defaults,
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.path).toBe("/v1/embeddings");
    expect(entry!.response.status).toBe(500);
  });

  it("uses fallback for embedding fixture with undefined req fields", async () => {
    const journal = new Journal();
    const logger = new Logger("silent");
    const defaults = { latency: 0, chunkSize: 10, replaySpeed: 1, logger };

    const embFixture: Fixture = {
      match: { inputText: "embed" },
      response: { embedding: [0.1, 0.2, 0.3] },
    };

    const mockReq = {
      method: undefined,
      url: undefined,
      headers: {},
    } as unknown as http.IncomingMessage;

    const mockRes = createMockRes();

    await handleEmbeddings(
      mockReq,
      mockRes,
      JSON.stringify({
        model: "text-embedding-3-small",
        input: "embed this",
      }),
      [embFixture],
      journal,
      defaults,
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.path).toBe("/v1/embeddings");
    expect(entry!.response.status).toBe(200);
  });

  it("uses fallback for incompatible fixture response with undefined req fields", async () => {
    const journal = new Journal();
    const logger = new Logger("silent");
    const defaults = { latency: 0, chunkSize: 10, replaySpeed: 1, logger };

    const badFixture: Fixture = {
      match: { predicate: () => true },
      response: { content: "text, not embedding" },
    };

    const mockReq = {
      method: undefined,
      url: undefined,
      headers: {},
    } as unknown as http.IncomingMessage;

    const mockRes = createMockRes();

    await handleEmbeddings(
      mockReq,
      mockRes,
      JSON.stringify({
        model: "text-embedding-3-small",
        input: "anything",
      }),
      [badFixture],
      journal,
      defaults,
      () => {},
    );

    const entry = journal.getLast();
    expect(entry!.method).toBe("POST");
    expect(entry!.path).toBe("/v1/embeddings");
    expect(entry!.response.status).toBe(500);
  });
});
