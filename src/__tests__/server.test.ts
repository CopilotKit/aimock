import { describe, it, expect, afterEach, vi } from "vitest";
import * as http from "node:http";
import * as net from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Fixture } from "../types.js";
import type { Journal } from "../journal.js";
import { createServer, type ServerInstance } from "../server.js";

// --- helpers ---

function post(
  url: string,
  body: unknown,
  headers?: Record<string, string>,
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
          ...headers,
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
        path: parsed.pathname + parsed.search,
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

function options(url: string): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: "OPTIONS",
      },
      (res) => {
        res.resume();
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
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

function parseSSEEvents(body: string): unknown[] {
  const events: unknown[] = [];
  for (const line of body.split("\n")) {
    if (line.startsWith("data: ") && line !== "data: [DONE]") {
      events.push(JSON.parse(line.slice(6)));
    }
  }
  return events;
}

// Helper that collects whatever data arrives before the server destroys the
// connection. Unlike `post()`, it does NOT reject on socket errors — it
// returns the partial body that was received.
function postPartial(url: string, body: unknown): Promise<{ body: string; aborted: boolean }> {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const parsed = new URL(url);
    const chunks: Buffer[] = [];
    let aborted = false;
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
          resolve({ body: Buffer.concat(chunks).toString(), aborted });
        });
        res.on("error", () => {
          aborted = true;
        });
        res.on("aborted", () => {
          aborted = true;
        });
        res.on("close", () => {
          resolve({ body: Buffer.concat(chunks).toString(), aborted });
        });
      },
    );
    req.on("error", () => {
      aborted = true;
      resolve({ body: Buffer.concat(chunks).toString(), aborted });
    });
    req.write(data);
    req.end();
  });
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

const errorFixture: Fixture = {
  match: { userMessage: "fail" },
  response: {
    error: {
      message: "Rate limited",
      type: "rate_limit_error",
      code: "rate_limit",
    },
    status: 429,
  },
};

// Fixture whose response matches no known type guard — exercises the fallback path
const badResponseFixture: Fixture = {
  match: { userMessage: "badtype" },
  // @ts-expect-error Deliberately malformed fixture exercises runtime validation.
  response: { content: 42 },
};

const allFixtures: Fixture[] = [textFixture, toolFixture, errorFixture, badResponseFixture];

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

describe("createServer", () => {
  it("returns a listening server with a url", async () => {
    instance = await createServer(allFixtures);
    expect(instance.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(instance.server.listening).toBe(true);
  });

  it("respects custom host and port", async () => {
    instance = await createServer(allFixtures, {
      host: "127.0.0.1",
      port: 0,
    });
    expect(instance.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });
});

describe("POST /v1/chat/completions", () => {
  it("streams text response as SSE", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/event-stream");

    const events = parseSSEEvents(res.body);
    expect(events.length).toBeGreaterThanOrEqual(3);

    // First event should have role
    const first = events[0] as {
      choices: [{ delta: { role?: string } }];
    };
    expect(first.choices[0].delta.role).toBe("assistant");

    // Last event should have finish_reason
    const last = events[events.length - 1] as {
      choices: [{ finish_reason: string | null }];
    };
    expect(last.choices[0].finish_reason).toBe("stop");

    // Body ends with [DONE]
    expect(res.body).toContain("data: [DONE]");
  });

  it("streams tool call response as SSE", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "weather" }],
      stream: true,
    });

    expect(res.status).toBe(200);
    const events = parseSSEEvents(res.body);
    expect(events.length).toBeGreaterThanOrEqual(3);

    // Look for a tool_calls delta
    const toolEvent = events.find((e) => {
      const ev = e as {
        choices: [{ delta: { tool_calls?: unknown[] } }];
      };
      return ev.choices[0].delta.tool_calls?.length;
    });
    expect(toolEvent).toBeDefined();

    // Last event should have finish_reason "tool_calls"
    const last = events[events.length - 1] as {
      choices: [{ finish_reason: string | null }];
    };
    expect(last.choices[0].finish_reason).toBe("tool_calls");

    expect(res.body).toContain("data: [DONE]");
  });

  it("returns 404 when no fixture matches", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "unknown" }],
    });

    expect(res.status).toBe(404);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("No fixture matched");
    expect(body.error.code).toBe("no_fixture_match");
  });

  it("returns error fixture with correct status", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "fail" }],
    });

    expect(res.status).toBe(429);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("Rate limited");
    expect(body.error.code).toBe("rate_limit");
  });

  it("returns 400 for malformed JSON", async () => {
    instance = await createServer(allFixtures);
    const res = await postRaw(`${instance.url}/v1/chat/completions`, "{not valid json");

    expect(res.status).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error.message).toMatch(/^Malformed JSON: /);
    expect(body.error.code).toBe("invalid_json");
  });

  it("uses fixture-level chunkSize override", async () => {
    const bigChunkFixture: Fixture = {
      match: { userMessage: "bigchunk" },
      response: { content: "ABCDEFGHIJ" },
      chunkSize: 5,
    };
    instance = await createServer([bigChunkFixture], { chunkSize: 2 });
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "bigchunk" }],
      stream: true,
    });

    expect(res.status).toBe(200);
    const events = parseSSEEvents(res.body);
    // With chunkSize 5 and content "ABCDEFGHIJ" (10 chars):
    // 1 role chunk + 2 content chunks + 1 finish = 4
    expect(events.length).toBe(4);
  });

  it("returns 500 when fixture response matches no known type", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "badtype" }],
    });

    expect(res.status).toBe(500);
    const body = JSON.parse(res.body);
    expect(body.error.message).toContain("did not match any known type");

    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.response.status).toBe(500);
    expect(entry!.response.fixture).toBe(badResponseFixture);
  });

  it("uses server-level chunkSize default", async () => {
    const fixture: Fixture = {
      match: { userMessage: "small" },
      response: { content: "ABCD" },
      // no fixture-level chunkSize
    };
    instance = await createServer([fixture], { chunkSize: 2 });
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "small" }],
      stream: true,
    });

    expect(res.status).toBe(200);
    const events = parseSSEEvents(res.body);
    // chunkSize 2, content "ABCD":
    // 1 role + 2 content + 1 finish = 4
    expect(events.length).toBe(4);
  });
});

describe("POST /v1/chat/completions (error status codes)", () => {
  it("error status defaults to 500 when status omitted from ErrorResponse", async () => {
    const noStatusErrorFixture: Fixture = {
      match: { userMessage: "no-status-error" },
      response: {
        error: { message: "Internal failure", type: "server_error" },
        // status intentionally omitted
      },
    };
    instance = await createServer([noStatusErrorFixture]);
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "no-status-error" }],
    });

    expect(res.status).toBe(500);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("Internal failure");
  });

  it("error with status 401 returns correct status", async () => {
    const authErrorFixture: Fixture = {
      match: { userMessage: "auth-error" },
      response: {
        error: { message: "Unauthorized", type: "authentication_error", code: "invalid_api_key" },
        status: 401,
      },
    };
    instance = await createServer([authErrorFixture]);
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "auth-error" }],
    });

    expect(res.status).toBe(401);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("Unauthorized");
    expect(body.error.type).toBe("authentication_error");
    expect(body.error.code).toBe("invalid_api_key");
  });

  it("error with status 503 returns correct status", async () => {
    const unavailableFixture: Fixture = {
      match: { userMessage: "service-down" },
      response: {
        error: {
          message: "Service unavailable",
          type: "server_error",
          code: "service_unavailable",
        },
        status: 503,
      },
    };
    instance = await createServer([unavailableFixture]);
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "service-down" }],
    });

    expect(res.status).toBe(503);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("Service unavailable");
    expect(body.error.type).toBe("server_error");
    expect(body.error.code).toBe("service_unavailable");
  });
});

describe("POST /v1/chat/completions (non-streaming)", () => {
  it("returns text response as JSON when stream=false", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "hello" }],
      stream: false,
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/json");

    const body = JSON.parse(res.body);
    expect(body.object).toBe("chat.completion");
    expect(body.model).toBe("gpt-4");
    expect(body.choices).toHaveLength(1);
    expect(body.choices[0].message.role).toBe("assistant");
    expect(body.choices[0].message.content).toBe("Hi there!");
    expect(body.choices[0].finish_reason).toBe("stop");
  });

  it("returns JSON when stream field is omitted", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "hello" }],
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/json");

    const body = JSON.parse(res.body);
    expect(body.object).toBe("chat.completion");
    expect(body.choices[0].message.role).toBe("assistant");
    expect(body.choices[0].message.content).toBe("Hi there!");
    expect(body.choices[0].finish_reason).toBe("stop");
  });

  it("returns tool call response as JSON when stream=false", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "weather" }],
      stream: false,
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/json");

    const body = JSON.parse(res.body);
    expect(body.object).toBe("chat.completion");
    expect(body.choices[0].message.content).toBeNull();
    expect(body.choices[0].finish_reason).toBe("tool_calls");

    const tc = body.choices[0].message.tool_calls;
    expect(tc).toHaveLength(1);
    expect(tc[0].function.name).toBe("get_weather");
    expect(tc[0].function.arguments).toBe('{"city":"NYC"}');
  });

  it("applies opted-in streamingProfile timing to a non-streaming response", async () => {
    const fixture: Fixture = {
      match: { userMessage: "slow-non-streaming" },
      response: { content: "Hi there!" },
      streamingProfile: { ttft: 60, tps: 1000 },
      nonStreamingTiming: true,
    };
    instance = await createServer([fixture]);

    const started = Date.now();
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "slow-non-streaming" }],
      stream: false,
    });
    const elapsed = Date.now() - started;

    expect(res.status).toBe(200);
    // 60ms ttft dominates here (tps is fast); allow scheduling slack, but a
    // regression back to "non-streaming ignores streamingProfile" would
    // return in a few ms, well under this floor.
    expect(elapsed).toBeGreaterThanOrEqual(50);
  });

  it("applies opted-in streamingProfile timing to a non-streaming tool-call response", async () => {
    const fixture: Fixture = {
      match: { userMessage: "slow-non-streaming-tool" },
      response: { toolCalls: [{ name: "get_weather", arguments: '{"city":"NYC"}' }] },
      streamingProfile: { ttft: 60, tps: 1000 },
      nonStreamingTiming: true,
    };
    instance = await createServer([fixture]);

    const started = Date.now();
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "slow-non-streaming-tool" }],
      stream: false,
    });
    const elapsed = Date.now() - started;

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).choices[0].finish_reason).toBe("tool_calls");
    expect(elapsed).toBeGreaterThanOrEqual(50);
  });

  it("applies opted-in streamingProfile timing to a non-streaming content + tool-call response", async () => {
    const fixture: Fixture = {
      match: { userMessage: "slow-non-streaming-combined" },
      response: {
        content: "Checking the weather.",
        toolCalls: [{ name: "get_weather", arguments: '{"city":"NYC"}' }],
      },
      streamingProfile: { ttft: 60, tps: 1000 },
      nonStreamingTiming: true,
    };
    instance = await createServer([fixture]);

    const started = Date.now();
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "slow-non-streaming-combined" }],
      stream: false,
    });
    const elapsed = Date.now() - started;

    expect(res.status).toBe(200);
    const message = JSON.parse(res.body).choices[0].message;
    expect(message.content).toBe("Checking the weather.");
    expect(message.tool_calls[0].function.name).toBe("get_weather");
    expect(elapsed).toBeGreaterThanOrEqual(50);
  });

  it("applies opted-in streamingProfile timing to a non-streaming blocks response", async () => {
    const fixture: Fixture = {
      match: { userMessage: "slow-non-streaming-blocks" },
      response: {
        content: "",
        blocks: [
          { type: "text", text: "Checking the weather." },
          { type: "toolCall", name: "get_weather", arguments: '{"city":"NYC"}' },
        ],
      },
      streamingProfile: { ttft: 60, tps: 1000 },
      nonStreamingTiming: true,
    };
    instance = await createServer([fixture]);

    const started = Date.now();
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "slow-non-streaming-blocks" }],
      stream: false,
    });
    const elapsed = Date.now() - started;

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.choices[0].finish_reason).toBe("tool_calls");
    expect(body.choices[0].message.content).toBe("Checking the weather.");
    expect(elapsed).toBeGreaterThanOrEqual(50);
  });

  it("applies opted-in recordedTimings to a non-streaming response", async () => {
    const fixture: Fixture = {
      match: { userMessage: "slow-non-streaming-recorded" },
      response: { content: "Hi there!" },
      recordedTimings: { ttftMs: 60, interChunkDelaysMs: [], totalDurationMs: 60 },
      nonStreamingTiming: true,
    };
    // Recorded timings replay only when replaySpeed is set.
    instance = await createServer([fixture], { replaySpeed: 1 });

    const started = Date.now();
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "slow-non-streaming-recorded" }],
      stream: false,
    });
    const elapsed = Date.now() - started;

    expect(res.status).toBe(200);
    expect(elapsed).toBeGreaterThanOrEqual(50);
  });

  it("does not delay a non-streaming response for streamingProfile or recordedTimings by default", async () => {
    // Default (no nonStreamingTiming): the v1.45.1 behavior. A fixture with a
    // streamingProfile or recorded stream timings returns its non-streaming
    // reply immediately; only the SSE path uses those values.
    const profile = { ttft: 300, tps: 1000 };
    const toolCalls = [{ name: "get_weather", arguments: '{"city":"NYC"}' }];
    const fixtures: Fixture[] = [
      {
        match: { userMessage: "default-profile-text" },
        response: { content: "Hi there!" },
        streamingProfile: profile,
      },
      {
        match: { userMessage: "default-profile-tool" },
        response: { toolCalls },
        streamingProfile: profile,
      },
      {
        match: { userMessage: "default-profile-combined" },
        response: { content: "Checking the weather.", toolCalls },
        streamingProfile: profile,
      },
      {
        match: { userMessage: "default-profile-blocks" },
        response: {
          content: "",
          blocks: [
            { type: "text", text: "Checking the weather." },
            { type: "toolCall", name: "get_weather", arguments: '{"city":"NYC"}' },
          ],
        },
        streamingProfile: profile,
      },
      {
        match: { userMessage: "default-recorded-text" },
        response: { content: "Hi there!" },
        recordedTimings: { ttftMs: 300, interChunkDelaysMs: [300], totalDurationMs: 600 },
      },
      {
        match: { userMessage: "explicit-false-profile-text" },
        response: { content: "Hi there!" },
        streamingProfile: profile,
        nonStreamingTiming: false,
      },
    ];
    instance = await createServer(fixtures);

    for (const content of [
      "default-profile-text",
      "default-profile-tool",
      "default-profile-combined",
      "default-profile-blocks",
      "default-recorded-text",
      "explicit-false-profile-text",
    ]) {
      const started = Date.now();
      const res = await post(`${instance.url}/v1/chat/completions`, {
        model: "gpt-4",
        messages: [{ role: "user", content }],
        stream: false,
      });
      const elapsed = Date.now() - started;

      expect(res.status).toBe(200);
      // The 300ms ttft alone would exceed this ceiling if the reply waited.
      expect(elapsed, content).toBeLessThan(150);
    }
  });

  it("still applies streamingProfile timing to a streamed response by default", async () => {
    const fixture: Fixture = {
      match: { userMessage: "default-profile-streamed" },
      response: { content: "Hi there!" },
      streamingProfile: { ttft: 60, tps: 1000 },
    };
    instance = await createServer([fixture]);

    const started = Date.now();
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "default-profile-streamed" }],
      stream: true,
    });
    const elapsed = Date.now() - started;

    expect(res.status).toBe(200);
    expect(elapsed).toBeGreaterThanOrEqual(50);
  });

  it("does not delay a non-streaming response for bare latency (no streamingProfile)", async () => {
    // `latency` / `--latency` is the gap between SSE chunks. It is not a
    // non-streaming delay, even with nonStreamingTiming: true.
    const fixtures: Fixture[] = [
      { match: { userMessage: "bare-latency-text" }, response: { content: "x".repeat(200) } },
      {
        match: { userMessage: "bare-latency-fixture" },
        response: { content: "x".repeat(200) },
        latency: 200,
        nonStreamingTiming: true,
      },
      {
        match: { userMessage: "bare-latency-tool" },
        response: { toolCalls: [{ name: "get_weather", arguments: '{"city":"NYC"}' }] },
      },
      {
        match: { userMessage: "bare-latency-combined" },
        response: {
          content: "x".repeat(200),
          toolCalls: [{ name: "get_weather", arguments: '{"city":"NYC"}' }],
        },
      },
    ];
    instance = await createServer(fixtures, { latency: 200 });

    for (const content of [
      "bare-latency-text",
      "bare-latency-fixture",
      "bare-latency-tool",
      "bare-latency-combined",
    ]) {
      const started = Date.now();
      const res = await post(`${instance.url}/v1/chat/completions`, {
        model: "gpt-4",
        messages: [{ role: "user", content }],
        stream: false,
      });
      const elapsed = Date.now() - started;

      expect(res.status).toBe(200);
      // One latency gap alone is 200ms; a regression would wait at least that.
      expect(elapsed).toBeLessThan(150);
    }
  });
});

describe("routing", () => {
  it("returns 404 for GET /v1/chat/completions", async () => {
    instance = await createServer(allFixtures);
    const res = await get(`${instance.url}/v1/chat/completions`);
    expect(res.status).toBe(404);
  });

  it("returns 404 for POST to unknown path", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/other/path`, { model: "gpt-4", messages: [] });
    expect(res.status).toBe(404);
  });

  it("routes POST /v1/messages to Claude handler", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/v1/messages`, {
      model: "claude-3-5-sonnet-20241022",
      max_tokens: 1024,
      messages: [{ role: "user", content: "hello" }],
    });
    expect(res.status).toBe(200);
  });

  it("returns 404 for GET /v1/messages", async () => {
    instance = await createServer(allFixtures);
    const res = await get(`${instance.url}/v1/messages`);
    expect(res.status).toBe(404);
  });

  it("routes POST to Gemini generateContent", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/v1beta/models/gemini-2.0-flash:generateContent`, {
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
    });
    expect(res.status).toBe(200);
  });

  it("routes POST to Gemini streamGenerateContent", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/v1beta/models/gemini-2.0-flash:streamGenerateContent`, {
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
    });
    expect(res.status).toBe(200);
  });

  it("returns 404 for unknown Gemini-like path", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/v1beta/models/gemini-2.0-flash:unknownAction`, {
      contents: [],
    });
    expect(res.status).toBe(404);
  });
});

describe("CORS", () => {
  it("includes CORS headers on POST responses", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "hello" }],
    });

    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });

  it("handles OPTIONS preflight", async () => {
    instance = await createServer(allFixtures);
    const res = await options(`${instance.url}/v1/chat/completions`);

    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    expect(res.headers["access-control-allow-methods"]).toContain("POST");
    expect(res.headers["access-control-allow-headers"]).toBe("*");
  });

  it("includes CORS headers on 404 responses", async () => {
    instance = await createServer(allFixtures);
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "unknown" }],
    });

    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });
});

describe("GET /v1/_requests", () => {
  it("returns journal entries as JSON", async () => {
    instance = await createServer(allFixtures);
    await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "hello" }],
    });

    const res = await get(`${instance.url}/v1/_requests`);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/json");

    const entries = JSON.parse(res.body);
    expect(entries).toHaveLength(1);
    expect(entries[0].body.messages[0].content).toBe("hello");
  });

  it("returns empty array when no requests recorded", async () => {
    instance = await createServer(allFixtures);
    const res = await get(`${instance.url}/v1/_requests`);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual([]);
  });

  it("supports ?limit=N query parameter", async () => {
    instance = await createServer(allFixtures);
    const url = `${instance.url}/v1/chat/completions`;
    await post(url, { model: "gpt-4", messages: [{ role: "user", content: "hello" }] });
    await post(url, { model: "gpt-4", messages: [{ role: "user", content: "hello" }] });
    await post(url, { model: "gpt-4", messages: [{ role: "user", content: "hello" }] });

    const res = await get(`${instance.url}/v1/_requests?limit=2`);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toHaveLength(2);
  });

  it("returns 400 for invalid limit parameter", async () => {
    instance = await createServer(allFixtures);
    const res = await get(`${instance.url}/v1/_requests?limit=abc`);
    expect(res.status).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error.message).toContain("Invalid limit");
  });

  it("returns 400 for limit=0", async () => {
    instance = await createServer(allFixtures);
    const res = await get(`${instance.url}/v1/_requests?limit=0`);
    expect(res.status).toBe(400);
  });

  it("uses the local-only control API CORS headers", async () => {
    // Loopback-Origin reflection and cross-origin 403s are covered in
    // control-origin-lockdown.test.ts.
    instance = await createServer(allFixtures);
    const res = await get(`${instance.url}/v1/_requests`);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(res.headers["vary"]).toMatch(/Origin/);
  });
});

describe("DELETE /v1/_requests", () => {
  it("clears the journal and returns 204", async () => {
    instance = await createServer(allFixtures);
    await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(instance.journal.size).toBe(1);

    const delRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const parsed = new URL(`${instance!.url}/v1/_requests`);
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: parsed.port,
          path: parsed.pathname,
          method: "DELETE",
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
      req.end();
    });

    expect(delRes.status).toBe(204);
    expect(instance.journal.size).toBe(0);
  });
});

describe("journal", () => {
  it("records successful requests", async () => {
    instance = await createServer(allFixtures);
    await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "hello" }],
    });

    expect(instance.journal.size).toBe(1);
    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.method).toBe("POST");
    expect(entry!.path).toBe("/v1/chat/completions");
    expect(entry!.body!.model).toBe("gpt-4");
    expect(entry!.response.status).toBe(200);
    expect(entry!.response.fixture).toBe(textFixture);
  });

  it("records unmatched requests with null fixture", async () => {
    instance = await createServer(allFixtures);
    await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "nomatch" }],
    });

    expect(instance.journal.size).toBe(1);
    const entry = instance.journal.getLast();
    expect(entry!.response.status).toBe(404);
    expect(entry!.response.fixture).toBeNull();
  });

  it("records error fixture requests", async () => {
    instance = await createServer(allFixtures);
    await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "fail" }],
    });

    const entry = instance.journal.getLast();
    expect(entry!.response.status).toBe(429);
    expect(entry!.response.fixture).toBe(errorFixture);
  });

  it("records multiple requests in order", async () => {
    instance = await createServer(allFixtures);
    const url = `${instance.url}/v1/chat/completions`;

    await post(url, {
      model: "gpt-4",
      messages: [{ role: "user", content: "hello" }],
    });
    await post(url, {
      model: "gpt-4",
      messages: [{ role: "user", content: "weather" }],
    });

    expect(instance.journal.size).toBe(2);
    const entries = instance.journal.getAll();
    expect(entries[0].response.fixture).toBe(textFixture);
    expect(entries[1].response.fixture).toBe(toolFixture);
  });

  it("captures request headers", async () => {
    instance = await createServer(allFixtures);
    await post(
      `${instance.url}/v1/chat/completions`,
      {
        model: "gpt-4",
        messages: [{ role: "user", content: "hello" }],
      },
      { Authorization: "Bearer sk-test" },
    );

    const entry = instance.journal.getLast();
    expect(entry!.headers["authorization"]).toBe("[REDACTED]");
  });
});

describe("createServer journal caps (defaults)", () => {
  it("applies a finite default journalMaxEntries (1000) when not specified", async () => {
    // Red-green anchor: programmatic embedders must inherit a finite cap.
    instance = await createServer(allFixtures);
    // Seed 1500 synthetic entries via the journal add() API (much faster
    // than 1500 HTTP requests; the cap lives on the Journal itself).
    for (let i = 0; i < 1500; i++) {
      instance.journal.add({
        method: "POST",
        path: "/v1/chat/completions",
        headers: {},
        body: { model: "gpt-4", messages: [{ role: "user", content: `msg-${i}` }] },
        response: { status: 200, fixture: null },
      });
    }
    expect(instance.journal.size).toBe(1000);
  });

  it("honors explicit journalMaxEntries: 0 (opt-in to unbounded)", async () => {
    instance = await createServer(allFixtures, { journalMaxEntries: 0 });
    for (let i = 0; i < 1500; i++) {
      instance.journal.add({
        method: "POST",
        path: "/v1/chat/completions",
        headers: {},
        body: { model: "gpt-4", messages: [{ role: "user", content: `msg-${i}` }] },
        response: { status: 200, fixture: null },
      });
    }
    expect(instance.journal.size).toBe(1500);
  });

  it("applies a finite default fixtureCountsMaxTestIds (500) when not specified", async () => {
    instance = await createServer(allFixtures);
    const fixture: Fixture = { match: { userMessage: "x" }, response: { content: "X" } };
    for (let i = 0; i < 1000; i++) {
      instance.journal.incrementFixtureMatchCount(fixture, undefined, `test-${i}`);
    }
    // Oldest testId (test-0) should be evicted under the default cap.
    expect(instance.journal.getFixtureMatchCount(fixture, "test-0")).toBe(0);
    // Most-recently-added testId retained.
    expect(instance.journal.getFixtureMatchCount(fixture, "test-999")).toBe(1);
  });
});

describe("readBody error path", () => {
  it("journals a torn socket, not a 500, when the client destroys the body stream mid-read", async () => {
    instance = await createServer(allFixtures);
    const parsed = new URL(instance.url);
    const port = parseInt(parsed.port, 10);

    // Open a raw TCP connection so we can control exactly what gets sent and
    // when the socket is destroyed. We advertise a Content-Length far larger
    // than the data we actually send, then destroy the socket. This causes
    // the async iterator in readBody() to emit an error (premature close).
    await new Promise<{ status: number; body: string }>((resolve) => {
      const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
        const partialBody = '{"model":"gpt-4","mess';
        const headers = [
          "POST /v1/chat/completions HTTP/1.1",
          `Host: 127.0.0.1:${port}`,
          "Content-Type: application/json",
          `Content-Length: 1000`,
          "",
          "",
        ].join("\r\n");

        socket.write(headers);
        socket.write(partialBody);

        // Destroy after a brief delay so the server has started reading
        setTimeout(() => socket.destroy(), 20);
      });

      // The server should still send a response before the socket dies, but
      // since we destroyed the socket, we may or may not get the response
      // data. Collect what we can.
      let data = "";
      socket.on("data", (chunk: Buffer) => {
        data += chunk.toString();
      });
      socket.on("close", () => {
        // Parse the HTTP status from the raw response if we got one
        const statusMatch = data.match(/HTTP\/1\.1 (\d+)/);
        const status = statusMatch ? parseInt(statusMatch[1], 10) : 0;
        const bodyStart = data.indexOf("\r\n\r\n");
        const body = bodyStart >= 0 ? data.slice(bodyStart + 4) : "";
        resolve({ status, body });
      });
      socket.on("error", () => {
        // Socket errors are expected — we destroyed it intentionally
        resolve({ status: 0, body: "" });
      });
    });

    // The journal records the request even though the socket is gone — as a
    // client abort. Nothing reached the client, so no delivered status: the
    // entry carries status 0 and `interrupted`, the same shape the proxy arm
    // and chaos `disconnect` give a torn socket.
    // Give the server a moment to finish processing the error path.
    await new Promise((r) => setTimeout(r, 50));

    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.response.status).toBe(0);
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("client aborted");
    expect(entry!.response.fixture).toBeNull();
  });
});

describe("handleCompletions catch handler", () => {
  it("returns 500 JSON when predicate throws before headers are sent", async () => {
    const throwingFixture: Fixture = {
      match: {
        predicate: () => {
          throw new Error("boom");
        },
      },
      response: { content: "never reached" },
    };
    instance = await createServer([throwingFixture]);
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "anything" }],
    });

    // The predicate throw is not caught inside matchFixture — it propagates
    // to handleCompletions and is caught by the .catch() handler. Since
    // headers haven't been sent yet, we get a 500 JSON response.
    expect(res.status).toBe(500);
    const body = JSON.parse(res.body);
    expect(body.error.message).toBe("boom");
    expect(body.error.type).toBe("server_error");
  });

  it("server stays alive after client disconnects mid-SSE-stream", async () => {
    const slowFixture: Fixture = {
      match: { userMessage: "slow" },
      response: { content: "A".repeat(200) },
      latency: 30,
      chunkSize: 10,
    };
    const quickFixture: Fixture = {
      match: { userMessage: "quick" },
      response: { content: "done" },
    };
    instance = await createServer([slowFixture, quickFixture]);
    const parsed = new URL(instance.url);

    // Start a request that will take a while to stream, then abort it
    await new Promise<void>((resolve) => {
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: parsed.port,
          path: "/v1/chat/completions",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(
              JSON.stringify({
                model: "gpt-4",
                messages: [{ role: "user", content: "slow" }],
                stream: true,
              }),
            ),
          },
        },
        (res) => {
          // Read a bit then destroy
          res.once("data", () => {
            req.destroy();
            // Give the server a moment to handle the disconnect
            setTimeout(resolve, 100);
          });
        },
      );
      req.on("error", () => {
        // Expected — we destroyed the request
      });
      req.write(
        JSON.stringify({
          model: "gpt-4",
          messages: [{ role: "user", content: "slow" }],
          stream: true,
        }),
      );
      req.end();
    });

    // The server should still be alive and functional
    expect(instance.server.listening).toBe(true);

    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "quick" }],
      stream: true,
    });
    expect(res.status).toBe(200);
    expect(res.body).toContain("data: [DONE]");
  });
});

describe("concurrent request handling", () => {
  it("handles 10 parallel requests correctly", async () => {
    const concurrentFixture: Fixture = {
      match: { userMessage: "concurrent" },
      response: { content: "Hello from concurrent!" },
      latency: 50,
    };
    instance = await createServer([concurrentFixture]);
    const url = `${instance.url}/v1/chat/completions`;
    const body = {
      model: "gpt-4",
      messages: [{ role: "user", content: "concurrent" }],
      stream: true,
    };

    // Fire 10 requests in parallel
    const results = await Promise.all(Array.from({ length: 10 }, () => post(url, body)));

    // All 10 should succeed as valid SSE streams
    for (const res of results) {
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toBe("text/event-stream");
      expect(res.body).toContain("data: [DONE]");

      const events = parseSSEEvents(res.body);
      expect(events.length).toBeGreaterThanOrEqual(3);

      // First event has role
      const first = events[0] as {
        choices: [{ delta: { role?: string } }];
      };
      expect(first.choices[0].delta.role).toBe("assistant");

      // Last event has finish_reason
      const last = events[events.length - 1] as {
        choices: [{ finish_reason: string | null }];
      };
      expect(last.choices[0].finish_reason).toBe("stop");
    }

    // Journal should have exactly 10 entries
    expect(instance.journal.size).toBe(10);
    const entries = instance.journal.getAll();
    expect(entries).toHaveLength(10);
    for (const entry of entries) {
      expect(entry.response.status).toBe(200);
      expect(entry.response.fixture).toBe(concurrentFixture);
    }
  });
});

describe("header forwarding in journal", () => {
  it("captures custom headers in journal entries", async () => {
    instance = await createServer(allFixtures);
    await post(
      `${instance.url}/v1/chat/completions`,
      {
        model: "gpt-4",
        messages: [{ role: "user", content: "hello" }],
      },
      {
        Authorization: "Bearer test-key",
        "X-Custom-Header": "custom-value",
      },
    );

    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.headers["authorization"]).toBe("[REDACTED]");
    expect(entry!.headers["x-custom-header"]).toBe("custom-value");
    expect(entry!.headers["content-type"]).toBe("application/json");
  });

  it("captures standard headers (host, content-length) in journal entries", async () => {
    instance = await createServer(allFixtures);
    const body = {
      model: "gpt-4",
      messages: [{ role: "user", content: "hello" }],
    };
    await post(`${instance.url}/v1/chat/completions`, body);

    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.headers["host"]).toBeDefined();
    expect(entry!.headers["content-length"]).toBe(String(Buffer.byteLength(JSON.stringify(body))));
    expect(entry!.headers["content-type"]).toBe("application/json");
  });

  it("headers are visible through the GET /v1/_requests endpoint", async () => {
    instance = await createServer(allFixtures);
    await post(
      `${instance.url}/v1/chat/completions`,
      {
        model: "gpt-4",
        messages: [{ role: "user", content: "hello" }],
      },
      {
        Authorization: "Bearer api-key-123",
        "X-Request-Id": "req-abc-def",
      },
    );

    const res = await get(`${instance.url}/v1/_requests`);
    expect(res.status).toBe(200);

    const entries = JSON.parse(res.body);
    expect(entries).toHaveLength(1);
    expect(entries[0].headers["authorization"]).toBe("[REDACTED]");
    expect(entries[0].headers["x-request-id"]).toBe("req-abc-def");
    expect(entries[0].headers["content-type"]).toBe("application/json");
    expect(entries[0].headers["host"]).toBeDefined();
    expect(entries[0].headers["content-length"]).toBeDefined();
  });

  it("records headers from multiple sequential requests independently", async () => {
    instance = await createServer(allFixtures);
    const url = `${instance.url}/v1/chat/completions`;
    const body = {
      model: "gpt-4",
      messages: [{ role: "user", content: "hello" }],
    };

    await post(url, body, { Authorization: "Bearer key-one" });
    await post(url, body, { Authorization: "Bearer key-two" });

    const entries = instance.journal.getAll();
    expect(entries).toHaveLength(2);
    expect(entries[0].headers["authorization"]).toBe("[REDACTED]");
    expect(entries[1].headers["authorization"]).toBe("[REDACTED]");
  });
});

describe("Chat Completions tool-call chunk layouts (toolCallChunks)", () => {
  const calls = [
    { id: "call_a", name: "type_text", arguments: '{"value":"hello"}' },
    { id: "call_b", name: "click", arguments: '{"value":"ok"}' },
  ];
  type Delta = { index: number; id?: string; function?: { name?: string; arguments?: string } };

  /** Each chunk's tool-call deltas, in order, and the calls a client builds from them. */
  async function streamed(response: Fixture["response"], layout?: Fixture["toolCallChunks"]) {
    instance = await createServer([
      {
        match: { userMessage: "fill the form" },
        response,
        chunkSize: 6,
        ...(layout && { toolCallChunks: layout }),
      },
    ]);
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      stream: true,
      messages: [{ role: "user", content: "fill the form" }],
    });
    const deltas: Delta[][] = [];
    let content = "";
    for (const line of res.body.split("\n")) {
      if (!line.startsWith("data: {")) continue;
      const delta = JSON.parse(line.slice(6)).choices[0]?.delta ?? {};
      if (delta.tool_calls) deltas.push(delta.tool_calls);
      if (typeof delta.content === "string") content += delta.content;
    }
    const built: { id?: string; name?: string; arguments: string }[] = [];
    for (const delta of deltas.flat()) {
      const call = (built[delta.index] ??= { arguments: "" });
      if (delta.id) call.id = delta.id;
      if (delta.function?.name) call.name = delta.function.name;
      call.arguments += delta.function?.arguments ?? "";
    }
    return { deltas, content, built };
  }

  const same = calls.map(({ id, name, arguments: args }) => ({ id, name, arguments: args }));

  it("split (default): each call's head, then its arguments in slices", async () => {
    const { deltas, built } = await streamed({ toolCalls: calls });
    expect(built).toEqual(same);
    expect(deltas[0]).toEqual([
      { index: 0, id: "call_a", type: "function", function: { name: "type_text", arguments: "" } },
    ]);
    expect(deltas.every((d) => d.length === 1)).toBe(true);
    expect(deltas.map((d) => d[0].index)).toEqual([0, 0, 0, 0, 1, 1, 1, 1]);
  });

  it("atomic: each call whole in one chunk", async () => {
    const { deltas, built } = await streamed({ toolCalls: calls }, "atomic");
    expect(built).toEqual(same);
    expect(deltas).toEqual(
      calls.map((c, index) => [
        { index, id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } },
      ]),
    );
  });

  it("batched: every call whole in one chunk", async () => {
    const { deltas, built } = await streamed({ toolCalls: calls }, "batched");
    expect(built).toEqual(same);
    expect(deltas).toHaveLength(1);
    expect(deltas[0].map((d) => [d.index, d.function?.arguments])).toEqual([
      [0, calls[0].arguments],
      [1, calls[1].arguments],
    ]);
  });

  it("interleaved: every head first, then argument slices by turns", async () => {
    const { deltas, built } = await streamed(
      { content: "Filling it in.", toolCalls: calls },
      "interleaved",
    );
    expect(built).toEqual(same);
    expect(deltas.slice(0, 2).map((d) => [d[0].index, d[0].function?.arguments])).toEqual([
      [0, ""],
      [1, ""],
    ]);
    expect(deltas.slice(2).map((d) => d[0].index)).toEqual([0, 1, 0, 1, 0, 1]);
  });

  it("keeps the words beside the calls", async () => {
    const { content, built } = await streamed(
      { content: "Filling it in.", toolCalls: calls },
      "atomic",
    );
    expect(content).toBe("Filling it in.");
    expect(built).toEqual(same);
  });
});

describe("stream interruption", () => {
  it("truncateAfterChunks stops stream early and records interruption", async () => {
    // Use enough chunks that without truncation, we'd get many more events.
    // With truncateAfterChunks: 2, only 2 chunks should be written before abort.
    // res.destroy() simulates abrupt disconnect — some data may be lost in
    // transit, so we verify via the journal (which is always reliable).
    const fixture: Fixture = {
      match: { userMessage: "truncate-me" },
      response: { content: "ABCDEFGHIJKLMNO" }, // 15 chars, chunkSize 3 => 5 content + role + finish = 7
      chunkSize: 3,
      latency: 5,
      truncateAfterChunks: 2,
    };
    instance = await createServer([fixture]);
    const res = await postPartial(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "truncate-me" }],
      stream: true,
    });

    // The body should NOT contain [DONE] since we interrupted
    expect(res.body).not.toContain("data: [DONE]");

    // The connection should have been aborted
    expect(res.aborted).toBe(true);

    // Journal should record interruption
    await new Promise((r) => setTimeout(r, 50));
    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("truncateAfterChunks");
  });

  // A real connection that drops part way has delivered what was sent before the drop. With no
  // latency, the destroy used to land in the tick of the last write and discard the whole reply
  // ("Server disconnected without sending a response"), so a client's recovery after the words it
  // heard (carry on without saying them twice) could not be tested.
  it.each([
    {
      wire: "chat completions",
      path: "/v1/chat/completions",
      body: { model: "gpt-4", stream: true },
      chunks: 2,
      heard: '"delta":{"content":"Hello, "}',
      finish: "data: [DONE]",
    },
    {
      wire: "messages",
      path: "/v1/messages",
      body: { model: "claude-sonnet-4-5", max_tokens: 10, stream: true },
      chunks: 3,
      heard: '"delta":{"type":"text_delta","text":"Hello, "}',
      finish: "message_stop",
    },
  ])(
    "truncateAfterChunks delivers the chunks it lets through on $wire",
    async ({ path, body, chunks, heard, finish }) => {
      instance = await createServer([
        {
          match: { userMessage: "cut after words" },
          response: { content: "Hello, " },
          chunkSize: 1000,
          truncateAfterChunks: chunks,
        },
      ]);
      const res = await postPartial(`${instance.url}${path}`, {
        ...body,
        messages: [{ role: "user", content: "cut after words" }],
      });

      expect(res.aborted).toBe(true);
      expect(res.body).toContain(heard);
      expect(res.body).not.toContain(finish);
    },
  );

  // A provider's connection dropped part way reads as ECONNRESET in the client (Python's recv
  // raises it): a reset, not a close. Read on a raw socket. Node on Linux reports a reset that
  // follows the data as the stream's end (libuv takes the peer's hang-up as EOF), so the end is
  // told apart by writing after it: a reset connection refuses the write at once (EPIPE), a
  // closed one takes it.
  it.each([
    { interruptWith: undefined, ending: "end" },
    { interruptWith: "close" as const, ending: "end" },
    { interruptWith: "reset" as const, ending: "ECONNRESET" },
  ])(
    "an interrupted stream drops with $ending when interruptWith is $interruptWith",
    async ({ interruptWith, ending }) => {
      instance = await createServer([
        {
          match: { userMessage: "cut after words" },
          response: { content: "Hello, " },
          chunkSize: 1000,
          truncateAfterChunks: 2,
          ...(interruptWith && { interruptWith }),
        },
      ]);
      const body = JSON.stringify({
        model: "gpt-4",
        stream: true,
        messages: [{ role: "user", content: "cut after words" }],
      });
      const { port } = new URL(instance.url);
      const read = await new Promise<{ text: string; ended: string }>((resolve) => {
        let text = "";
        let settled = false;
        const socket = net.connect(
          { port: Number(port), host: "127.0.0.1", allowHalfOpen: true },
          () => {
            socket.write(
              `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\n` +
                `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n` +
                body,
            );
          },
        );
        const settle = (ended: string): void => {
          if (settled) return;
          settled = true;
          socket.destroy();
          resolve({ text, ended });
        };
        socket.on("data", (chunk: Buffer) => (text += chunk.toString()));
        socket.on("error", (err: NodeJS.ErrnoException) =>
          settle(err.code === "EPIPE" ? "ECONNRESET" : (err.code ?? err.message)),
        );
        socket.on("end", () => socket.write("x", (err) => settle(err ? "ECONNRESET" : "end")));
      });

      expect(read.text).toContain('"delta":{"content":"Hello, "}');
      expect(read.text).not.toContain("data: [DONE]");
      expect(read.ended).toBe(ending);
    },
  );

  it("truncateAfterChunks is ignored for non-streaming requests", async () => {
    const fixture: Fixture = {
      match: { userMessage: "no-stream-truncate" },
      response: { content: "Hello world" },
      truncateAfterChunks: 1,
    };
    instance = await createServer([fixture]);
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "no-stream-truncate" }],
      stream: false,
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.choices[0].message.content).toBe("Hello world");

    const entry = instance.journal.getLast();
    expect(entry!.response.interrupted).toBeUndefined();
  });

  it("journal records interrupted: true with interruptReason", async () => {
    const fixture: Fixture = {
      match: { userMessage: "journal-int" },
      response: { content: "ABCDEFGHIJ" },
      chunkSize: 2,
      truncateAfterChunks: 1,
    };
    instance = await createServer([fixture]);
    await postPartial(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "journal-int" }],
      stream: true,
    });

    // Give server a moment to finish the async handler
    await new Promise((r) => setTimeout(r, 50));
    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("truncateAfterChunks");
  });

  it("disconnectAfterMs stops stream after timeout", async () => {
    const fixture: Fixture = {
      match: { userMessage: "disconnect-me" },
      response: { content: "A".repeat(200) },
      chunkSize: 10,
      latency: 20,
      disconnectAfterMs: 50,
    };
    instance = await createServer([fixture]);
    const res = await postPartial(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "disconnect-me" }],
      stream: true,
    });

    // Should be a partial stream
    expect(res.body).not.toContain("data: [DONE]");
    const events = parseSSEEvents(res.body);
    // With 200 chars / 10 chunkSize = 20 content chunks + 1 role + 1 finish = 22 total
    // But disconnectAfterMs: 50 with latency: 20 should only get a few
    expect(events.length).toBeLessThan(22);
    expect(events.length).toBeGreaterThanOrEqual(1);

    // Give server a moment to finish the async handler
    await new Promise((r) => setTimeout(r, 100));
    const entry = instance.journal.getLast();
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("disconnectAfterMs");
  });

  it("tool call interruption via OpenAI /v1/chat/completions with truncateAfterChunks", async () => {
    // Tool call stream: role chunk + N argument delta chunks + finish chunk
    // With truncateAfterChunks: 2 we get at most 2 chunks before abort
    const fixture: Fixture = {
      match: { userMessage: "tool-truncate" },
      response: {
        toolCalls: [{ name: "get_weather", arguments: '{"city":"New York","units":"metric"}' }],
      },
      chunkSize: 3,
      latency: 5,
      truncateAfterChunks: 2,
    };
    instance = await createServer([fixture]);
    const res = await postPartial(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "tool-truncate" }],
      stream: true,
    });

    // No [DONE] — stream was cut short
    expect(res.body).not.toContain("data: [DONE]");

    // Journal must record interruption
    await new Promise((r) => setTimeout(r, 50));
    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("truncateAfterChunks");
  });

  it("Claude Messages API /v1/messages with truncateAfterChunks stops stream early", async () => {
    // Claude SSE events: message_start, content_block_start, N content_block_delta, content_block_stop, message_delta, message_stop
    // With truncateAfterChunks: 2 the stream ends before message_stop
    const fixture: Fixture = {
      match: { userMessage: "claude-truncate" },
      response: { content: "ABCDEFGHIJKLMNO" }, // 15 chars, chunkSize 3 => 5 deltas
      chunkSize: 3,
      latency: 5,
      truncateAfterChunks: 2,
    };
    instance = await createServer([fixture]);
    const res = await postPartial(`${instance.url}/v1/messages`, {
      model: "claude-3-5-sonnet-20241022",
      max_tokens: 1024,
      stream: true,
      messages: [{ role: "user", content: "claude-truncate" }],
    });

    // No message_stop event — stream was cut short
    expect(res.body).not.toContain('"message_stop"');

    // Journal records interruption
    await new Promise((r) => setTimeout(r, 50));
    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("truncateAfterChunks");
  });

  it("Claude Messages API /v1/messages with disconnectAfterMs stops stream early", async () => {
    const fixture: Fixture = {
      match: { userMessage: "claude-disconnect" },
      response: { content: "A".repeat(150) },
      chunkSize: 10,
      latency: 20,
      disconnectAfterMs: 50,
    };
    instance = await createServer([fixture]);
    const res = await postPartial(`${instance.url}/v1/messages`, {
      model: "claude-3-5-sonnet-20241022",
      max_tokens: 1024,
      stream: true,
      messages: [{ role: "user", content: "claude-disconnect" }],
    });

    // No message_stop event — stream was cut short
    expect(res.body).not.toContain('"message_stop"');

    // Journal records disconnectAfterMs reason
    await new Promise((r) => setTimeout(r, 100));
    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("disconnectAfterMs");
  });

  it("Gemini HTTP SSE streamGenerateContent with truncateAfterChunks stops stream early", async () => {
    // Gemini SSE: N data-only chunks (no [DONE]). The last chunk has finishReason: "STOP".
    // With truncateAfterChunks: 2 out of 5 content chunks, finishReason never appears.
    const fixture: Fixture = {
      match: { userMessage: "gemini-truncate" },
      response: { content: "ABCDEFGHIJKLMNO" }, // 15 chars, chunkSize 3 => 5 chunks
      chunkSize: 3,
      latency: 5,
      truncateAfterChunks: 2,
    };
    instance = await createServer([fixture]);
    const res = await postPartial(
      `${instance.url}/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse`,
      {
        contents: [{ role: "user", parts: [{ text: "gemini-truncate" }] }],
      },
    );

    // No STOP finishReason in the truncated stream
    expect(res.body).not.toContain('"STOP"');

    // Journal records interruption
    await new Promise((r) => setTimeout(r, 50));
    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("truncateAfterChunks");
  });

  it("HTTP Responses API /v1/responses with truncateAfterChunks stops stream early", async () => {
    // Responses API SSE ends with response.completed event.
    // With truncateAfterChunks: 2, that terminal event never appears.
    const fixture: Fixture = {
      match: { userMessage: "responses-truncate" },
      response: { content: "ABCDEFGHIJKLMNO" }, // 15 chars, chunkSize 3 => 5 deltas
      chunkSize: 3,
      latency: 5,
      truncateAfterChunks: 2,
    };
    instance = await createServer([fixture]);
    const res = await postPartial(`${instance.url}/v1/responses`, {
      model: "gpt-4o",
      stream: true,
      input: [{ role: "user", content: "responses-truncate" }],
    });

    // No response.completed event — stream was cut short
    expect(res.body).not.toContain("response.completed");

    // Journal records interruption
    await new Promise((r) => setTimeout(r, 50));
    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("truncateAfterChunks");
  });
});

// ─── Streaming Physics gap tests ─────────────────────────────────────────────

describe("streamingProfile + truncateAfterChunks combined", () => {
  it("truncation wins over profile-driven timing", async () => {
    const fixture: Fixture = {
      match: { userMessage: "profile-truncate" },
      response: { content: "ABCDEFGHIJKLMNO" }, // 15 chars, chunkSize 3 => 5 content chunks + role + finish = 7
      chunkSize: 3,
      streamingProfile: { ttft: 10, tps: 100 },
      truncateAfterChunks: 2,
    };
    instance = await createServer([fixture]);
    const res = await postPartial(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "profile-truncate" }],
      stream: true,
    });

    // Stream should have been interrupted — no [DONE]
    expect(res.body).not.toContain("data: [DONE]");

    // At most 2 SSE data events should have been emitted
    const events = parseSSEEvents(res.body);
    expect(events.length).toBeLessThanOrEqual(2);

    // Journal records truncation
    await new Promise((r) => setTimeout(r, 50));
    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("truncateAfterChunks");
  });
});

describe("streamingProfile + disconnectAfterMs combined", () => {
  it("timeout interrupts a slow streaming profile", async () => {
    // tps: 5 means 200ms per chunk. With 15 chars / chunkSize 3 = 5 content chunks + role + finish = 7 total.
    // At 200ms each that's 1400ms for content alone.  disconnectAfterMs: 50 should fire well before completion.
    const fixture: Fixture = {
      match: { userMessage: "profile-disconnect" },
      response: { content: "ABCDEFGHIJKLMNO" },
      chunkSize: 3,
      streamingProfile: { ttft: 10, tps: 5 },
      disconnectAfterMs: 50,
    };
    instance = await createServer([fixture]);
    const res = await postPartial(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "profile-disconnect" }],
      stream: true,
    });

    // Should be a partial stream — no [DONE]
    expect(res.body).not.toContain("data: [DONE]");

    // Journal records disconnect timeout as the reason
    await new Promise((r) => setTimeout(r, 100));
    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("disconnectAfterMs");
  });
});

describe("truncateAfterChunks: 1 (single chunk)", () => {
  it("emits exactly 1 chunk before stream ends", async () => {
    const fixture: Fixture = {
      match: { userMessage: "one-chunk" },
      response: { content: "ABCDEF" }, // 6 chars, chunkSize 3 => 2 content chunks normally
      chunkSize: 3,
      truncateAfterChunks: 1,
    };
    instance = await createServer([fixture]);
    const res = await postPartial(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "one-chunk" }],
      stream: true,
    });

    // No [DONE] — truncated
    expect(res.body).not.toContain("data: [DONE]");

    // res.destroy() may discard in-flight data, so we verify through the
    // journal that the stream was actually truncated after 1 chunk, and that
    // at most 1 event made it to the client.
    const events = parseSSEEvents(res.body);
    expect(events.length).toBeLessThanOrEqual(1);

    // Journal records truncation
    await new Promise((r) => setTimeout(r, 50));
    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("truncateAfterChunks");
  });
});

describe("chunkSize larger than content", () => {
  it("content arrives in a single chunk when chunkSize exceeds content length", async () => {
    const fixture: Fixture = {
      match: { userMessage: "big-chunk" },
      response: { content: "hi" },
      chunkSize: 1000,
    };
    instance = await createServer([fixture]);
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "big-chunk" }],
      stream: true,
    });

    expect(res.status).toBe(200);
    expect(res.body).toContain("data: [DONE]");

    // Parse events: should be role + 1 content chunk + finish = 3 events
    const events = parseSSEEvents(res.body);
    expect(events.length).toBe(3);

    // The single content chunk should contain the full content
    const contentEvent = events[1] as {
      choices: [{ delta: { content?: string } }];
    };
    expect(contentEvent.choices[0].delta.content).toBe("hi");
  });
});

describe("empty content streaming", () => {
  it("stream completes with role + finish chunks and no content chunks", async () => {
    const fixture: Fixture = {
      match: { userMessage: "empty-stream" },
      response: { content: "" },
    };
    instance = await createServer([fixture]);
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-4",
      messages: [{ role: "user", content: "empty-stream" }],
      stream: true,
    });

    expect(res.status).toBe(200);
    expect(res.body).toContain("data: [DONE]");

    // Only role chunk + finish chunk = 2 events (no content chunks for empty string)
    const events = parseSSEEvents(res.body);
    expect(events.length).toBe(2);

    // First event is the role chunk
    const roleEvent = events[0] as {
      choices: [{ delta: { role?: string; content?: string } }];
    };
    expect(roleEvent.choices[0].delta.role).toBe("assistant");

    // Second event is the finish chunk
    const finishEvent = events[1] as {
      choices: [{ finish_reason: string | null }];
    };
    expect(finishEvent.choices[0].finish_reason).toBe("stop");
  });
});

describe("Anthropic streaming with truncateAfterChunks", () => {
  it("truncates Anthropic SSE events correctly", async () => {
    // Claude streaming events: message_start, content_block_start, N content_block_delta,
    // content_block_stop, message_delta, message_stop
    // For "ABCDEFGHIJKLMNO" with chunkSize 3 => 5 deltas => 10 total events
    // truncateAfterChunks: 3 should cut before message_stop
    const fixture: Fixture = {
      match: { userMessage: "anthropic-trunc-test" },
      response: { content: "ABCDEFGHIJKLMNO" },
      chunkSize: 3,
      latency: 5,
      truncateAfterChunks: 3,
    };
    instance = await createServer([fixture]);
    const res = await postPartial(`${instance.url}/v1/messages`, {
      model: "claude-3-5-sonnet-20241022",
      max_tokens: 1024,
      stream: true,
      messages: [{ role: "user", content: "anthropic-trunc-test" }],
    });

    // No message_stop — stream was cut short
    expect(res.body).not.toContain('"message_stop"');

    // Should have some Anthropic SSE events but not the full set
    expect(res.body).toContain("event: message_start");

    // Journal records interruption
    await new Promise((r) => setTimeout(r, 50));
    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("truncateAfterChunks");
  });
});

// ===========================================================================
// Route error observability — every route error path logs and journals, and a
// crash after headers are on the wire aborts the stream instead of ending it.
// ===========================================================================

describe("route error observability", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Drive a raw GET and report whether the response ended cleanly or aborted. */
  function rawGet(url: string): Promise<{ outcome: "clean_end" | "aborted"; body: string }> {
    return new Promise((resolve) => {
      let body = "";
      let settled = false;
      const settle = (outcome: "clean_end" | "aborted") => {
        if (!settled) {
          settled = true;
          resolve({ outcome, body });
        }
      };
      const req = http.get(url, (res) => {
        res.on("data", (c: Buffer) => (body += c.toString()));
        res.on("end", () => settle(res.complete ? "clean_end" : "aborted"));
        res.on("aborted", () => settle("aborted"));
        res.on("error", () => settle("aborted"));
      });
      req.on("error", () => settle("aborted"));
    });
  }

  it("a handler crash is logged at error, journaled as a 500, and answered with CORS", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fixture: Fixture = {
      match: { inputText: "route-error-boom" },
      response: () => {
        throw new Error("factory boom");
      },
    };
    instance = await createServer([fixture], { logLevel: "warn" });

    const before = instance.journal.getAll().length;
    const res = await post(`${instance.url}/v1/embeddings`, {
      model: "text-embedding-3-small",
      input: "route-error-boom",
    });

    expect(res.status).toBe(500);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    expect(JSON.parse(res.body)).toEqual({
      error: { message: "Response factory threw: factory boom", type: "server_error" },
    });

    const entries = instance.journal.getAll();
    expect(entries.length).toBe(before + 1);
    const entry = entries[entries.length - 1];
    expect(entry.method).toBe("POST");
    expect(entry.path).toBe("/v1/embeddings");
    expect(entry.body).toBeNull();
    expect(entry.response).toEqual({ status: 500, fixture: null, source: "internal" });

    const logged = errorSpy.mock.calls.map((c) => c.map(String).join(" "));
    expect(
      logged.some((l) => l.includes("POST /v1/embeddings") && l.includes("factory boom")),
    ).toBe(true);
  });

  it("a crash after headers are sent aborts the stream instead of ending it cleanly", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const crashMount = {
      async handleRequest(_req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("data: first\n\n");
        await new Promise((r) => setTimeout(r, 10));
        throw new Error("mid-stream boom");
      },
    };
    instance = await createServer([], { logLevel: "warn" }, [
      { path: "/crash", handler: crashMount },
    ]);

    const { outcome, body } = await rawGet(`${instance.url}/crash`);

    // The bytes already relayed reach the client, but the connection must be
    // torn down — a clean EOF would read as a complete stream.
    expect(body).toBe("data: first\n\n");
    expect(outcome).toBe("aborted");

    const logged = errorSpy.mock.calls.map((c) => c.map(String).join(" "));
    expect(logged.some((l) => l.includes("GET /crash") && l.includes("mid-stream boom"))).toBe(
      true,
    );
  });

  it("journals a proxied stream the recorder destroyed as interrupted, not a clean 200", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Upstream sends SSE headers + one frame, then destroys the socket.
    const upstream = http.createServer((_upReq, upRes) => {
      upRes.writeHead(200, { "Content-Type": "text/event-stream" });
      upRes.write('data: {"choices":[{"delta":{"content":"par"}}]}\n\n');
      setTimeout(() => upRes.socket?.destroy(), 20);
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const upstreamPort = (upstream.address() as { port: number }).port;
    const fixturePath = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-route-error-"));

    try {
      instance = await createServer([], {
        logLevel: "warn",
        record: { providers: { openai: `http://127.0.0.1:${upstreamPort}` }, fixturePath },
      });

      const outcome = await new Promise<"clean_end" | "aborted">((resolve) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: new URL(instance!.url).port,
            path: "/v1/chat/completions",
            method: "POST",
            headers: { "Content-Type": "application/json" },
          },
          (res) => {
            res.on("data", () => {});
            res.on("end", () => resolve(res.complete ? "clean_end" : "aborted"));
            res.on("aborted", () => resolve("aborted"));
            res.on("error", () => resolve("aborted"));
          },
        );
        req.on("error", () => resolve("aborted"));
        req.end(
          JSON.stringify({
            model: "gpt-4",
            stream: true,
            messages: [{ role: "user", content: "hi" }],
          }),
        );
      });
      expect(outcome).toBe("aborted");

      await new Promise((r) => setTimeout(r, 50));
      const entry = instance.journal.getLast();
      expect(entry).not.toBeNull();
      expect(entry!.path).toBe("/v1/chat/completions");
      expect(entry!.response.source).toBe("proxy");
      expect(entry!.response.interrupted).toBe(true);
      expect(entry!.response.interruptReason).toBe("proxy stream destroyed");
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      fs.rmSync(fixturePath, { recursive: true, force: true });
    }
  });
  it("does not journal a second entry when the handler already journaled before it threw", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let mounted: Journal | null = null;
    const journalThenThrow = {
      setJournal(j: Journal): void {
        mounted = j;
      },
      async handleRequest(req: http.IncomingMessage): Promise<boolean> {
        mounted!.add({
          method: req.method ?? "GET",
          path: req.url ?? "/journal-then-throw",
          headers: req.headers as Record<string, string>,
          body: null,
          response: { status: 200, fixture: null, source: "internal" },
        });
        throw new Error("boom after journal");
      },
    };
    instance = await createServer([], { logLevel: "warn" }, [
      { path: "/journal-then-throw", handler: journalThenThrow },
    ]);

    const before = instance.journal.getAll().length;
    const res = await rawGet(`${instance.url}/journal-then-throw`);
    expect(res.outcome).toBe("clean_end");

    const entries = instance.journal.getAll();
    // One request, one entry — the handler's 200 amended to the 500 the client
    // actually got, not a 200 followed by a contradicting 500.
    expect(entries.length).toBe(before + 1);
    const entry = entries[entries.length - 1];
    expect(entry.path).toBe("/journal-then-throw");
    expect(entry.response.status).toBe(500);
    expect(entry.response.source).toBe("internal");
  });

  it("marks the journal and destroys the socket when a streamEvent route crashes mid-stream", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // ttft covers chunk 0, so the first frame reaches the wire (headers sent);
    // every later chunk reads `tps`, which throws — a crash mid-stream.
    const streamingProfile = {
      ttft: 0,
      get tps(): number {
        throw new Error("mid-stream boom");
      },
    };
    const fixture: Fixture = {
      match: { userMessage: "stream-crash" },
      response: { content: "one two three four five six seven eight" },
      streamingProfile,
    };
    instance = await createServer([fixture], { logLevel: "warn" });

    const outcome = await new Promise<"clean_end" | "aborted">((resolve) => {
      const parsed = new URL(instance!.url);
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: parsed.port,
          path: "/v1/messages",
          method: "POST",
          headers: { "Content-Type": "application/json" },
        },
        (res) => {
          res.on("data", () => {});
          res.on("end", () => resolve(res.complete ? "clean_end" : "aborted"));
          res.on("aborted", () => resolve("aborted"));
          res.on("error", () => resolve("aborted"));
        },
      );
      req.on("error", () => resolve("aborted"));
      req.end(
        JSON.stringify({
          model: "claude-3-5-sonnet-20241022",
          stream: true,
          max_tokens: 64,
          messages: [{ role: "user", content: "stream-crash" }],
        }),
      );
    });
    // A clean end would read as a complete stream; the crash must abort.
    expect(outcome).toBe("aborted");

    await new Promise((r) => setTimeout(r, 50));
    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.path).toBe("/v1/messages");
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("handler crashed mid-stream");
  });

  it("journals a client hang-up on a proxied stream as a client abort, not a recorder destroy", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Upstream streams forever; the CLIENT is the one that hangs up.
    const timers: NodeJS.Timeout[] = [];
    const upstream = http.createServer((_upReq, upRes) => {
      upRes.writeHead(200, { "Content-Type": "text/event-stream" });
      upRes.write('data: {"choices":[{"delta":{"content":"par"}}]}\n\n');
      timers.push(
        setInterval(() => {
          if (!upRes.writableEnded)
            upRes.write('data: {"choices":[{"delta":{"content":"x"}}]}\n\n');
        }, 20),
      );
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const upstreamPort = (upstream.address() as { port: number }).port;
    const fixturePath = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-client-abort-"));

    try {
      instance = await createServer([], {
        logLevel: "warn",
        record: { providers: { openai: `http://127.0.0.1:${upstreamPort}` }, fixturePath },
      });

      await new Promise<void>((resolve) => {
        const parsed = new URL(instance!.url);
        const req = http.request(
          {
            hostname: parsed.hostname,
            port: parsed.port,
            path: "/v1/chat/completions",
            method: "POST",
            headers: { "Content-Type": "application/json" },
          },
          (res) => {
            res.once("data", () => {
              setTimeout(() => {
                req.destroy();
                resolve();
              }, 20);
            });
            res.on("data", () => {});
            res.on("error", () => resolve());
          },
        );
        req.on("error", () => resolve());
        req.end(
          JSON.stringify({
            model: "gpt-4",
            stream: true,
            messages: [{ role: "user", content: "hi" }],
          }),
        );
      });

      await new Promise((r) => setTimeout(r, 150));
      const entry = instance.journal.getLast();
      expect(entry).not.toBeNull();
      expect(entry!.path).toBe("/v1/chat/completions");
      expect(entry!.response.interrupted).toBe(true);
      expect(entry!.response.interruptReason).toBe("client aborted");
    } finally {
      for (const t of timers) clearInterval(t);
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      fs.rmSync(fixturePath, { recursive: true, force: true });
    }
  });

  it("tags a crash on an unwrapped files GET with its service", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    instance = await createServer([], { logLevel: "warn" });

    // Force the handler itself to throw: the files handler answers the 404
    // first and journals second, so its journal write blowing up is a crash
    // AFTER the response went out. The client already has its 404; the only
    // trace the crash can leave is the journal entry routeError adds.
    const realAdd = instance.journal.add.bind(instance.journal);
    let armed = true;
    instance.journal.add = ((entry: Parameters<typeof realAdd>[0]) => {
      if (armed && entry.path?.startsWith("/v1/files/")) {
        armed = false;
        throw new Error("files journal boom");
      }
      return realAdd(entry);
    }) as typeof instance.journal.add;

    const before = instance.journal.getAll().length;
    const res = await rawGet(`${instance.url}/v1/files/file-nope`);
    expect(res.outcome).toBe("clean_end");

    // Exactly one entry for the request, carrying the status the client got.
    const entries = instance.journal.getAll();
    expect(entries.length).toBe(before + 1);
    const entry = entries[entries.length - 1];
    expect(entry.path).toBe("/v1/files/file-nope");
    expect(entry.response.status).toBe(404);
    // The client got the whole 404, so the entry must not claim a torn
    // response; the crash rides in `error`, where a consumer reading
    // `interrupted` as "the client did not get a complete body" is not misled.
    expect(entry.response.interrupted).toBeUndefined();
    expect(entry.response.interruptReason).toBeUndefined();
    expect(entry.response.error).toBe("files journal boom");
    expect(entry.service).toBe("files");
  });

  it("journals a post-response crash with the delivered status and an error marker, not interrupted", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const endThenThrow = {
      async handleRequest(_req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
        res.writeHead(201, { "Content-Type": "text/plain" });
        res.end("done");
        throw new Error("boom after end");
      },
    };
    instance = await createServer([], { logLevel: "warn" }, [
      { path: "/end-then-throw", handler: endThenThrow },
    ]);

    const before = instance.journal.getAll().length;
    const res = await rawGet(`${instance.url}/end-then-throw`);
    expect(res.outcome).toBe("clean_end");
    expect(res.body).toBe("done");

    const entries = instance.journal.getAll();
    expect(entries.length).toBe(before + 1);
    const entry = entries[entries.length - 1];
    expect(entry.path).toBe("/end-then-throw");
    expect(entry.response.status).toBe(201);
    expect(entry.response.interrupted).toBeUndefined();
    expect(entry.response.interruptReason).toBeUndefined();
    expect(entry.response.error).toBe("boom after end");
  });

  it("keeps interrupted for a crash after headers but before the body ended", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const headersThenThrow = {
      async handleRequest(_req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("partial");
        await new Promise((r) => setTimeout(r, 20));
        throw new Error("boom mid-body");
      },
    };
    instance = await createServer([], { logLevel: "warn" }, [
      { path: "/headers-then-throw", handler: headersThenThrow },
    ]);

    const before = instance.journal.getAll().length;
    const res = await rawGet(`${instance.url}/headers-then-throw`);
    // Torn down, not ended: the client must not read it as a complete body.
    expect(res.outcome).toBe("aborted");

    const entries = instance.journal.getAll();
    expect(entries.length).toBe(before + 1);
    const entry = entries[entries.length - 1];
    expect(entry.path).toBe("/headers-then-throw");
    expect(entry.response.status).toBe(200);
    expect(entry.response.interrupted).toBe(true);
    expect(entry.response.interruptReason).toBe("handler crashed mid-stream");
    expect(entry.response.error).toBeUndefined();
  });
});

describe("per-request journal attribution and client-fault classification", () => {
  // `post()` rejects when the server destroys the socket, which is exactly
  // what an over-cap body read does. This variant resolves with whatever
  // arrived instead, so the test can assert on the journal and the logs.
  function postTolerant(
    url: string,
    raw: string,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve) => {
      const parsed = new URL(url);
      const chunks: Buffer[] = [];
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: parsed.port,
          path: parsed.pathname,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(raw),
            ...headers,
          },
        },
        (res) => {
          res.on("data", (c: Buffer) => chunks.push(c));
          const done = (): void =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() });
          res.on("end", done);
          res.on("close", done);
          res.on("error", () => resolve({ status: 0, body: "" }));
        },
      );
      req.on("error", () => resolve({ status: 0, body: Buffer.concat(chunks).toString() }));
      req.write(raw);
      req.end();
    });
  }

  it("keeps two requests that share one X-Request-Id on separate journal entries", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const boom: Fixture = {
      match: { inputText: "shared-boom" },
      response: () => {
        throw new Error("factory boom");
      },
    };
    const ok: Fixture = {
      match: { inputText: "shared-ok" },
      response: { embedding: [0.1, 0.2] },
    };
    instance = await createServer([ok, boom], { logLevel: "warn" });

    // A caller-supplied id is echoed verbatim and nothing makes it unique, so
    // a second request can carry the id of one already served.
    const rid = "shared-rid-1";
    const a = await post(
      `${instance.url}/v1/embeddings`,
      { model: "text-embedding-3-small", input: "shared-ok" },
      { "X-Request-Id": rid },
    );
    const b = await post(
      `${instance.url}/v1/embeddings`,
      { model: "text-embedding-3-small", input: "shared-boom" },
      { "X-Request-Id": rid },
    );
    expect(a.status).toBe(200);
    expect(b.status).toBe(500);

    const mine = instance.journal.getAll().filter((e) => e.headers["x-request-id"] === rid);
    expect(mine.length).toBe(2);
    // The request that really was served 200 keeps its 200 and its fixture.
    expect(mine[0].response.status).toBe(200);
    expect(mine[0].response.fixture).not.toBeNull();
    // The crash gets its OWN entry rather than rewriting the earlier one.
    expect(mine[1].response.status).toBe(500);
    expect(mine[1].response.fixture).toBeNull();
    expect(mine[1].response.source).toBe("internal");
  });

  it.each([
    ["/v1/chat/completions", undefined, undefined],
    ["/v1/responses", "internal", undefined],
    ["/v1/embeddings", "internal", undefined],
    ["/v1/batches", "internal", "batches"],
  ])(
    "journals an oversized body on %s as an undelivered client fault",
    async (route, source, service) => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      instance = await createServer([], { logLevel: "warn", metrics: true });
      const raw = JSON.stringify({ model: "m", input: "x".repeat(11 * 1024 * 1024) });
      const wire = await postTolerant(`${instance.url}${route}`, raw);
      expect(wire).toEqual({ status: 0, body: "" });
      await vi.waitFor(() => expect(instance!.journal.getAll()).toHaveLength(1));
      const [entry] = instance.journal.getAll();
      expect(entry.path).toBe(route);
      expect(entry.service).toBe(service);
      expect(entry.response).toMatchObject({
        status: 0,
        fixture: null,
        interrupted: true,
        interruptReason: "request body exceeded size limit",
      });
      expect(entry.response.source).toBe(source);
      const metrics = await get(`${instance.url}/metrics`);
      expect(metrics.body).toContain(
        `aimock_requests_total{method="POST",path="${route}",status="destroyed"} 1`,
      );
      expect(metrics.body).not.toContain(`path="${route}",status="400"`);
      const warned = warnSpy.mock.calls.map((c) => c.map(String).join(" "));
      expect(
        warned.some(
          (line) => line.includes(`POST ${route}`) && line.includes("exceeded size limit"),
        ),
      ).toBe(true);
      expect(errorSpy).not.toHaveBeenCalled();
    },
  );

  it.each(["/v1/chat/completions", "/v1/responses"])(
    "keeps a deliverable malformed-body 400 on %s",
    async (route) => {
      instance = await createServer([], { metrics: true });
      const wire = await postRaw(`${instance.url}${route}`, "{");
      expect(wire.status).toBe(400);
      const entries = instance.journal.getAll();
      expect(entries).toHaveLength(1);
      expect(entries[0].response.status).toBe(400);
      expect(entries[0].response.interrupted).toBeUndefined();
      const metrics = await get(`${instance.url}/metrics`);
      expect(metrics.body).toContain(
        `aimock_requests_total{method="POST",path="${route}",status="400"} 1`,
      );
    },
  );

  // Headers plus a partial body under an overstated Content-Length, then the
  // socket is destroyed: Node rejects the body read with `aborted`. Resolves
  // once the server has journaled the request (polled), so the assertions
  // run against the entry the abort produced.
  async function abortMidBody(journal: Journal, port: string, path: string): Promise<void> {
    const before = journal.getAll().length;
    await new Promise<void>((resolve) => {
      const sock = net.connect(Number(port), "127.0.0.1", () => {
        sock.write(
          `POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n` +
            `Content-Length: 1000\r\n\r\n{"model":"gpt-4","messages":[{"role":"user","con`,
        );
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 50);
      });
      sock.on("error", () => {});
    });
    for (let i = 0; i < 40 && journal.getAll().length === before; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  it.each([
    ["/v1/chat/completions", "the completions read arm"],
    ["/v1/messages", "routeError"],
  ])(
    "journals a client abort mid-body on %s as interrupted, at warn, not a delivered 500 (%s)",
    async (route) => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      instance = await createServer([], { logLevel: "warn" });

      const before = instance.journal.getAll().length;
      await abortMidBody(instance.journal, new URL(instance.url).port, route);

      const entries = instance.journal.getAll().slice(before);
      expect(entries.length).toBe(1);
      expect(entries[0].path).toBe(route);
      // Nothing reached the client, so no delivered status — the same shape the
      // proxy arm and chaos `disconnect` give a torn socket.
      expect(entries[0].response.status).toBe(0);
      expect(entries[0].response.interrupted).toBe(true);
      expect(entries[0].response.interruptReason).toBe("client aborted");

      // A peer hang-up is caller behaviour: warn, never error.
      const warned = warnSpy.mock.calls.map((c) => c.map(String).join(" "));
      expect(warned.some((l) => l.includes(`POST ${route}`) && l.includes("client aborted"))).toBe(
        true,
      );
      const errored = errorSpy.mock.calls.map((c) => c.map(String).join(" "));
      expect(errored.some((l) => l.includes(`POST ${route}`))).toBe(false);
    },
  );

  it("tags a voice-design crash with its service", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    instance = await createServer([], { logLevel: "warn" });

    // Crash BEFORE anything is written: the voice-design handler reads the
    // per-test match counts while selecting a fixture, which precedes the
    // response write. (The handler journals AFTER the write, so a throwing
    // `journal.add` would land after the real 422 was already on the wire.)
    const realCounts = instance.journal.getFixtureMatchCountsForTest.bind(instance.journal);
    let armed = true;
    instance.journal.getFixtureMatchCountsForTest = ((testId: string) => {
      if (armed) {
        armed = false;
        throw new Error("voice design boom");
      }
      return realCounts(testId);
    }) as typeof instance.journal.getFixtureMatchCountsForTest;

    const before = instance.journal.getAll().length;
    const res = await post(`${instance.url}/v1/text-to-voice/design`, { voice_description: "x" });
    expect(res.status).toBe(500);

    const entries = instance.journal.getAll().slice(before);
    expect(entries.length).toBe(1);
    expect(entries[0].response.status).toBe(500);
    expect(entries[0].service).toBe("elevenlabs-voice");
  });

  it("journals the malformed-voice-id 400 under the voice service", async () => {
    instance = await createServer([], { logLevel: "warn" });

    const before = instance.journal.getAll().length;
    const res = await get(`${instance.url}/v1/voices/%E0%A4%A`);
    expect(res.status).toBe(400);

    const entries = instance.journal.getAll().slice(before);
    expect(entries.length).toBe(1);
    expect(entries[0].response.status).toBe(400);
    expect(entries[0].service).toBe("elevenlabs-voice");
    expect(entries[0].path).toBe("/v1/voices/%E0%A4%A");
  });
});

describe("POST /v1/chat/completions (citations and files)", () => {
  const citeFixture: Fixture = {
    match: { userMessage: "cite-me" },
    response: {
      content: "Mastra is a TypeScript framework.",
      citations: [
        { url: "https://mastra.ai", title: "Mastra" },
        { url: "https://mastra.ai/docs", startIndex: 0, endIndex: 6 },
      ],
    },
  };
  const expectedAnnotations = [
    {
      type: "url_citation",
      url_citation: { url: "https://mastra.ai", title: "Mastra", start_index: 0, end_index: 33 },
    },
    {
      type: "url_citation",
      url_citation: {
        url: "https://mastra.ai/docs",
        title: "https://mastra.ai/docs",
        start_index: 0,
        end_index: 6,
      },
    },
  ];
  const chatBody = (msg: string, stream: boolean) => ({
    model: "gpt-4",
    stream,
    messages: [{ role: "user", content: msg }],
  });
  type ChatChunk = {
    choices: { delta: { content?: string; annotations?: unknown }; finish_reason: string | null }[];
  };

  it("non-streaming message carries url_citation annotations", async () => {
    instance = await createServer([citeFixture]);
    const res = await post(`${instance.url}/v1/chat/completions`, chatBody("cite-me", false));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).choices[0].message.annotations).toEqual(expectedAnnotations);
  });

  it("streaming sends one delta.annotations chunk after the content, before the finish chunk", async () => {
    instance = await createServer([citeFixture]);
    const res = await post(`${instance.url}/v1/chat/completions`, chatBody("cite-me", true));
    const chunks = parseSSEEvents(res.body) as ChatChunk[];
    const withAnnotations = chunks.filter((c) => c.choices[0]?.delta.annotations !== undefined);
    expect(withAnnotations).toHaveLength(1);
    expect(withAnnotations[0].choices[0].delta.annotations).toEqual(expectedAnnotations);
    const idx = chunks.indexOf(withAnnotations[0]);
    expect(chunks[idx + 1].choices[0].finish_reason).toBe("stop");
    expect(chunks.slice(0, idx).some((c) => c.choices[0].delta.content)).toBe(true);
  });

  it("content+toolCalls turns carry the annotations on both modes", async () => {
    instance = await createServer([
      {
        match: { userMessage: "cite-tools" },
        response: {
          content: "Checking.",
          toolCalls: [{ name: "lookup", arguments: "{}" }],
          citations: [{ url: "https://example.com" }],
        },
      },
    ]);
    const res = await post(`${instance.url}/v1/chat/completions`, chatBody("cite-tools", false));
    expect(JSON.parse(res.body).choices[0].message.annotations).toEqual([
      {
        type: "url_citation",
        url_citation: {
          url: "https://example.com",
          title: "https://example.com",
          start_index: 0,
          end_index: 9,
        },
      },
    ]);
    const streamed = await post(
      `${instance.url}/v1/chat/completions`,
      chatBody("cite-tools", true),
    );
    const chunks = parseSSEEvents(streamed.body) as ChatChunk[];
    expect(chunks.filter((c) => c.choices[0]?.delta.annotations !== undefined)).toHaveLength(1);
  });

  it("blocks turns carry the annotations on both modes", async () => {
    instance = await createServer([
      {
        match: { userMessage: "cite-blocks" },
        response: {
          blocks: [
            { type: "text", text: "Checking." },
            { type: "toolCall", name: "lookup", arguments: "{}" },
          ],
          citations: [{ url: "https://example.com" }],
        },
      },
    ]);
    const expected = [
      {
        type: "url_citation",
        url_citation: {
          url: "https://example.com",
          title: "https://example.com",
          start_index: 0,
          end_index: 9,
        },
      },
    ];
    const res = await post(`${instance.url}/v1/chat/completions`, chatBody("cite-blocks", false));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).choices[0].message.annotations).toEqual(expected);
    const streamed = await post(
      `${instance.url}/v1/chat/completions`,
      chatBody("cite-blocks", true),
    );
    expect(streamed.status).toBe(200);
    const chunks = parseSSEEvents(streamed.body) as ChatChunk[];
    const withAnnotations = chunks.filter((c) => c.choices[0]?.delta.annotations !== undefined);
    expect(withAnnotations.map((c) => c.choices[0].delta.annotations)).toEqual([expected]);
    const idx = chunks.indexOf(withAnnotations[0]);
    expect(chunks[idx + 1].choices[0].finish_reason).toBe("tool_calls");
  });

  it("skips file citations, which Chat Completions has no annotation for (both modes)", async () => {
    instance = await createServer([
      {
        match: { userMessage: "cite-file" },
        response: {
          content: "Hello.",
          citations: [
            { type: "file", fileId: "file-abc123", filename: "plan.pdf" },
            { url: "https://example.com" },
          ],
        },
      },
      {
        match: { userMessage: "file-only" },
        response: {
          content: "Hello.",
          citations: [{ type: "file", fileId: "file-abc123", filename: "plan.pdf" }],
        },
      },
    ]);
    const urlOnly = [
      {
        type: "url_citation",
        url_citation: {
          url: "https://example.com",
          title: "https://example.com",
          start_index: 0,
          end_index: 6,
        },
      },
    ];
    const res = await post(`${instance.url}/v1/chat/completions`, chatBody("cite-file", false));
    expect(JSON.parse(res.body).choices[0].message.annotations).toEqual(urlOnly);
    const streamed = await post(`${instance.url}/v1/chat/completions`, chatBody("cite-file", true));
    const chunks = parseSSEEvents(streamed.body) as ChatChunk[];
    const withAnnotations = chunks.filter((c) => c.choices[0]?.delta.annotations !== undefined);
    expect(withAnnotations.map((c) => c.choices[0].delta.annotations)).toEqual([urlOnly]);

    const fileOnly = await post(
      `${instance.url}/v1/chat/completions`,
      chatBody("file-only", false),
    );
    expect("annotations" in JSON.parse(fileOnly.body).choices[0].message).toBe(false);
    const fileOnlyStream = await post(
      `${instance.url}/v1/chat/completions`,
      chatBody("file-only", true),
    );
    expect(fileOnlyStream.body).not.toContain("annotations");
  });

  it.each([false, true])(
    "omitting citations leaves the wire byte-identical to the no-citations baseline (stream: %s)",
    async (stream) => {
      instance = await createServer([
        { match: { userMessage: "plain" }, response: { content: "hi" } },
      ]);
      const res = await post(`${instance.url}/v1/chat/completions`, chatBody("plain", stream));
      // Ids and timestamps are random; everything else must match byte for byte.
      const normalized = res.body
        .replace(/"id":"[^"]*"/g, '"id":"<id>"')
        .replace(/"created":\d+/g, '"created":0');
      const envelope = '"id":"<id>","object":"chat.completion","created":0,"model":"gpt-4"';
      if (!stream) {
        expect(normalized).toBe(
          `{${envelope},"choices":[{"index":0,"message":{"role":"assistant","content":"hi","refusal":null},"logprobs":null,"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}`,
        );
        return;
      }
      const chunk = (delta: string, finish: string) =>
        `data: {"id":"<id>","object":"chat.completion.chunk","created":0,"model":"gpt-4","choices":[{"index":0,"delta":${delta},"logprobs":null,"finish_reason":${finish}}]}\n\n`;
      expect(normalized).toBe(
        chunk('{"role":"assistant","content":""}', "null") +
          chunk('{"content":"hi"}', "null") +
          chunk("{}", '"stop"') +
          "data: [DONE]\n\n",
      );
    },
  );

  it.each([false, true])("rejects fixture files with a coded 500 (stream: %s)", async (stream) => {
    instance = await createServer([
      {
        match: { userMessage: "draw" },
        response: { content: "Here.", files: [{ mimeType: "image/png", data: "iVBORw0KGgo=" }] },
      },
    ]);
    const res = await post(`${instance.url}/v1/chat/completions`, chatBody("draw", stream));
    expect(res.status).toBe(500);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe("aimock_unsupported_generated_file");
    expect(body.error.message).toContain("OpenAI Chat Completions");
  });

  const generatedFile = [{ mimeType: "image/png", data: "iVBORw0KGgo=" }];

  it.each<[string, Fixture["response"]]>([
    ["tool-only", { toolCalls: [{ name: "lookup", arguments: "{}" }], files: generatedFile }],
    [
      "content + tool calls",
      {
        content: "Checking.",
        toolCalls: [{ name: "lookup", arguments: "{}" }],
        files: generatedFile,
      },
    ],
  ])("rejects fixture files on the %s path with a coded 500", async (_label, response) => {
    instance = await createServer([{ match: { userMessage: "draw" }, response }]);
    for (const stream of [false, true]) {
      const res = await post(`${instance.url}/v1/chat/completions`, chatBody("draw", stream));
      expect(res.status).toBe(500);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe("aimock_unsupported_generated_file");
      expect(body.error.message).toContain("OpenAI Chat Completions");
    }
  });

  // What a turn looks like on the wire, folded the same way for both modes.
  const chatTurn = (body: string, stream: boolean) => {
    if (!stream) {
      const choice = JSON.parse(body).choices[0];
      return {
        content: choice.message.content ?? "",
        refusal: choice.message.refusal ?? "",
        finish: choice.finish_reason,
      };
    }
    const chunks = body
      .split("\n")
      .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
      .map((line) => JSON.parse(line.slice(6)).choices[0]);
    return {
      content: chunks.map((c) => c.delta.content ?? "").join(""),
      refusal: chunks.map((c) => c.delta.refusal ?? "").join(""),
      finish: chunks.map((c) => c.finish_reason).filter((f) => f !== null)[0],
    };
  };

  it.each([
    {
      fault: { fault: "refusal" as const },
      turn: { content: "", refusal: "I can't help with that.", finish: "stop" },
    },
    {
      fault: { fault: "content-filter" as const },
      turn: { content: "", refusal: "", finish: "content_filter" },
    },
    {
      fault: { fault: "reasoning-only" as const, reasoning: "Thinking only." },
      turn: { content: "", refusal: "", finish: "length" },
    },
  ])(
    "rejects fixture files under the $fault.fault misbehavior with a coded 500",
    async ({ fault, turn }) => {
      const misbehavior = { faults: [{ ...fault, rate: 1 }] };
      instance = await createServer(
        [
          {
            match: { userMessage: "draw" },
            response: { content: "Here.", files: generatedFile },
            misbehavior,
          },
          // Control: the same fault on a servable fixture is applied on this wire.
          { match: { userMessage: "plain" }, response: { content: "Here." }, misbehavior },
        ],
        { enableMisbehavior: true },
      );
      for (const stream of [false, true]) {
        const control = await post(
          `${instance.url}/v1/chat/completions`,
          chatBody("plain", stream),
        );
        expect(control.status).toBe(200);
        expect(chatTurn(control.body, stream)).toEqual(turn);

        const res = await post(`${instance.url}/v1/chat/completions`, chatBody("draw", stream));
        expect(res.status).toBe(500);
        const body = JSON.parse(res.body);
        expect(body.error.code).toBe("aimock_unsupported_generated_file");
        expect(body.error.message).toContain("OpenAI Chat Completions");
      }
    },
  );

  it.each([false, true])(
    "journals the rejected files fixture as a 500 with the error (stream: %s)",
    async (stream) => {
      const fixture: Fixture = {
        match: { userMessage: "draw" },
        response: { content: "Here.", files: [{ mimeType: "image/png", data: "iVBORw0KGgo=" }] },
      };
      instance = await createServer([fixture]);
      const res = await post(`${instance.url}/v1/chat/completions`, chatBody("draw", stream));
      const wireError = JSON.parse(res.body).error as { message: string; code: string };
      expect(wireError.code).toBe("aimock_unsupported_generated_file");
      const entries = instance.journal.getAll();
      expect(entries).toHaveLength(1);
      expect(entries[0].path).toBe("/v1/chat/completions");
      expect(entries[0].response.status).toBe(500);
      expect(entries[0].response.fixture).toBe(fixture);
      // The journal keeps the message the client got, which names the error.
      expect(entries[0].response.error).toBe(wireError.message);
      expect(entries[0].response.error).toContain('fixture "files" (model-generated files)');
    },
  );
});
