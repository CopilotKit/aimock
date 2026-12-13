/**
 * Ollama thinking survives record and replay (aimock#737).
 *
 * Ollama thinking models send their reasoning in `message.thinking` on
 * /api/chat and in the top-level `thinking` field on /api/generate, streamed
 * and not streamed. Record mode keeps it in the fixture's `reasoning`, and
 * replay hands it back in the same native field, never `reasoning_content`.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer, type ServerInstance } from "../server.js";
import { loadFixturesFromDir } from "../fixture-loader.js";
import { collapseOllamaNDJSON } from "../stream-collapse.js";

const THINKING = "Let me think.";
const ANSWER = "Hi";
const META = { model: "qwen3", created_at: "2026-01-01T00:00:00Z" };

const ndjson = (records: object[]): string =>
  records.map((r) => JSON.stringify(r)).join("\n") + "\n";

const CHAT_STREAM = ndjson([
  { ...META, message: { role: "assistant", content: "", thinking: "Let me " }, done: false },
  { ...META, message: { role: "assistant", content: "", thinking: "think." }, done: false },
  { ...META, message: { role: "assistant", content: ANSWER }, done: false },
  { ...META, message: { role: "assistant", content: "" }, done: true, done_reason: "stop" },
]);
const CHAT_JSON = JSON.stringify({
  ...META,
  message: { role: "assistant", content: ANSWER, thinking: THINKING },
  done: true,
  done_reason: "stop",
});
const GENERATE_STREAM = ndjson([
  { ...META, response: "", thinking: "Let me ", done: false },
  { ...META, response: "", thinking: "think.", done: false },
  { ...META, response: ANSWER, done: false },
  { ...META, response: "", done: true, done_reason: "stop" },
]);
const GENERATE_JSON = JSON.stringify({
  ...META,
  response: ANSWER,
  thinking: THINKING,
  done: true,
  done_reason: "stop",
});

interface Case {
  name: string;
  path: "/api/chat" | "/api/generate";
  stream: boolean;
}

const CASES: Case[] = [
  { name: "chat-stream", path: "/api/chat", stream: true },
  { name: "chat-json", path: "/api/chat", stream: false },
  { name: "generate-stream", path: "/api/generate", stream: true },
  { name: "generate-json", path: "/api/generate", stream: false },
];

function requestBody(c: Case): object {
  const text = `say hi ${c.name}`;
  return c.path === "/api/chat"
    ? { model: "qwen3", stream: c.stream, think: true, messages: [{ role: "user", content: text }] }
    : { model: "qwen3", stream: c.stream, think: true, prompt: text };
}

function upstreamBody(urlPath: string, stream: boolean): string {
  if (urlPath === "/api/chat") return stream ? CHAT_STREAM : CHAT_JSON;
  return stream ? GENERATE_STREAM : GENERATE_JSON;
}

function post(url: string, body: object): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
        );
      },
    );
    req.on("error", reject);
    req.write(data);
    req.end();
  });
}

function records(c: Case, body: string): Array<Record<string, unknown>> {
  return c.stream
    ? body
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [JSON.parse(body) as Record<string, unknown>];
}

function thinkingOf(c: Case, recs: Array<Record<string, unknown>>): string {
  return recs
    .map((r) => {
      const holder = c.path === "/api/chat" ? (r.message as Record<string, unknown>) : r;
      return typeof holder?.thinking === "string" ? holder.thinking : "";
    })
    .join("");
}

describe("collapseOllamaNDJSON keeps Ollama thinking", () => {
  it("/api/chat stream: message.thinking becomes reasoning", () => {
    expect(collapseOllamaNDJSON(CHAT_STREAM)).toMatchObject({
      content: ANSWER,
      reasoning: THINKING,
    });
  });

  it("/api/generate stream: top-level thinking becomes reasoning", () => {
    expect(collapseOllamaNDJSON(GENERATE_STREAM)).toMatchObject({
      content: ANSWER,
      reasoning: THINKING,
    });
  });

  it("no thinking field: no reasoning key", () => {
    const result = collapseOllamaNDJSON(
      ndjson([
        { ...META, message: { role: "assistant", content: ANSWER }, done: false },
        { ...META, message: { role: "assistant", content: "" }, done: true },
      ]),
    );
    expect(result).not.toHaveProperty("reasoning");
  });
});

describe("Ollama thinking survives record and replay", () => {
  let upstream: http.Server;
  let upstreamUrl: string;
  let recorder: ServerInstance;
  let fixturePath: string;

  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString()) as { stream?: boolean };
        const stream = parsed.stream !== false;
        res.writeHead(200, {
          "Content-Type": stream ? "application/x-ndjson" : "application/json",
        });
        res.end(upstreamBody(req.url ?? "", stream));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

    fixturePath = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-ollama-thinking-"));
    recorder = await createServer([], {
      port: 0,
      logLevel: "silent",
      record: { providers: { ollama: upstreamUrl }, fixturePath },
    });
    for (const c of CASES) {
      const resp = await post(`${recorder.url}${c.path}`, requestBody(c));
      expect(resp.status, c.name).toBe(200);
    }
    await new Promise<void>((r) => recorder.server.close(() => r()));
  });

  afterAll(async () => {
    await new Promise<void>((r) => upstream.close(() => r()));
    if (fixturePath) fs.rmSync(fixturePath, { recursive: true, force: true });
  });

  it("each recorded fixture carries the thinking text as reasoning", () => {
    const fixtures = loadFixturesFromDir(fixturePath);
    expect(fixtures).toHaveLength(CASES.length);
    for (const fixture of fixtures) {
      expect(fixture.response).toMatchObject({ content: ANSWER, reasoning: THINKING });
    }
  });

  it.each(CASES)("$name: replay sends the native thinking field", async (c) => {
    const replay = await createServer(loadFixturesFromDir(fixturePath), {
      port: 0,
      logLevel: "silent",
    });
    try {
      const resp = await post(`${replay.url}${c.path}`, requestBody(c));
      expect(resp.status).toBe(200);
      expect(resp.body).not.toContain("reasoning_content");
      expect(thinkingOf(c, records(c, resp.body))).toBe(THINKING);
    } finally {
      await new Promise<void>((r) => replay.server.close(() => r()));
    }
  });
});
