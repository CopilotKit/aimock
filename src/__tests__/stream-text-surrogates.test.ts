/**
 * A text or reasoning delta must never end between the two halves of a
 * surrogate pair. The cut puts a lone surrogate in each of two frames: a
 * client that decodes every delta on its own (UTF-8 encode, a strict JSON
 * parser, a terminal) turns the emoji into U+FFFD. Every streamed text,
 * reasoning, refusal and tool-argument delta, on every HTTP and WebSocket wire,
 * is cut with surrogateSafeChunks.
 *
 * Real surfaces only: a real LLMock listens and the assertions read the frames
 * a client receives over HTTP or WebSocket.
 */
import { afterEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";
import { surrogateSafeChunks } from "../helpers.js";
import { connectWebSocket } from "./ws-test-client.js";

let mock: LLMock | null = null;
afterEach(async () => {
  await mock?.stop();
  mock = null;
});

/** True when `s` holds a high surrogate with no low after it, or a low with no high before it. */
function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

type Frame = Record<string, unknown>;

/** Every JSON frame of an SSE (`data:` lines) or NDJSON body. */
function frames(body: string): Frame[] {
  return body
    .split("\n")
    .map((l) => (l.startsWith("data: ") ? l.slice(6) : l))
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as Frame);
}

/** The string under `key` in every frame, at any depth. */
function collect(node: unknown, key: string, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const n of node) collect(n, key, out);
  } else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === key && typeof v === "string") out.push(v);
      else collect(v, key, out);
    }
  }
  return out;
}

interface Wire {
  name: string;
  path: string;
  request: Record<string, unknown>;
  /** Keys that carry a streamed text or reasoning delta on this wire. */
  textKeys: string[];
}

const WIRES: Wire[] = [
  {
    name: "chat completions",
    path: "/v1/chat/completions",
    request: { model: "gpt-4o", stream: true, messages: [{ role: "user", content: "astral" }] },
    textKeys: ["content", "reasoning_content"],
  },
  {
    name: "anthropic messages",
    path: "/v1/messages",
    request: {
      model: "claude-sonnet-4-5",
      stream: true,
      max_tokens: 64,
      messages: [{ role: "user", content: "astral" }],
    },
    textKeys: ["text", "thinking"],
  },
  {
    name: "responses",
    path: "/v1/responses",
    request: { model: "gpt-5", stream: true, input: "astral" },
    textKeys: ["delta"],
  },
  {
    name: "ollama chat",
    path: "/api/chat",
    request: { model: "llama3", stream: true, messages: [{ role: "user", content: "astral" }] },
    textKeys: ["content", "thinking"],
  },
  {
    name: "cohere chat",
    path: "/v2/chat",
    request: { model: "command-r", stream: true, messages: [{ role: "user", content: "astral" }] },
    textKeys: ["text", "thinking"],
  },
];

// "Hi " is 3 UTF-16 units, so a chunkSize of 4 cuts between the halves of the
// first emoji; chunkSize 1 cuts inside every pair.
const TEXT = "Hi \u{1F600} ok \u{1F680}\u{1F680}!";
const REASONING = "\u{1F914} hmm \u{1F914}";

describe("text and reasoning deltas keep surrogate pairs whole", () => {
  for (const wire of WIRES) {
    for (const chunkSize of [1, 4]) {
      it(`${wire.name}, chunkSize ${chunkSize}: no delta holds a lone surrogate`, async () => {
        mock = new LLMock({ port: 0, chunkSize });
        mock.addFixtures([
          { match: { userMessage: "astral" }, response: { content: TEXT, reasoning: REASONING } },
        ]);
        await mock.start();
        const res = await fetch(`${mock.url}${wire.path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(wire.request),
        });
        const body = await res.text();
        expect(res.status, body).toBe(200);
        const deltas = frames(body).flatMap((f) => wire.textKeys.flatMap((k) => collect(f, k)));
        expect(deltas.length).toBeGreaterThan(0);
        for (const d of deltas) {
          expect(hasLoneSurrogate(d), `delta ${JSON.stringify(d)}`).toBe(false);
        }
        expect(deltas.join("")).toContain(TEXT);
      });
    }
  }
});

// ─── Every wire, read as raw bytes ──────────────────────────────────────────

// JSON.stringify writes a lone surrogate as a `\udXXX` escape and a whole pair
// as the raw character, so a lone surrogate on the wire shows as this escape.
const LONE_ESCAPE = /\\u[dD][89a-fA-F][0-9a-fA-F]{2}/;

/** The raw stream text, with Bedrock Invoke's base64 `bytes` payloads decoded inline. */
function wireText(raw: Buffer): string {
  const text = raw.toString("utf8");
  const inner = [...text.matchAll(/"bytes":"([A-Za-z0-9+/=]+)"/g)].map((m) =>
    Buffer.from(m[1], "base64").toString("utf8"),
  );
  return [text, ...inner].join("\n");
}

const TOOL_ARGS = { msg: "\u{1F600}\u{1F680} go \u{1F680}" };

function astralMock(chunkSize: number): LLMock {
  const m = new LLMock({ port: 0, chunkSize });
  m.addFixtures([
    { match: { userMessage: "astral" }, response: { content: TEXT, reasoning: REASONING } },
    {
      match: { userMessage: "tools" },
      response: { toolCalls: [{ name: "say", arguments: JSON.stringify(TOOL_ARGS) }] },
    },
  ]);
  return m;
}

function httpWires(msg: string): [string, string, Record<string, unknown>][] {
  const chat = [{ role: "user", content: msg }];
  return [
    ["chat completions", "/v1/chat/completions", { model: "gpt-4o", stream: true, messages: chat }],
    [
      "anthropic messages",
      "/v1/messages",
      { model: "claude-sonnet-4-5", stream: true, max_tokens: 64, messages: chat },
    ],
    ["responses", "/v1/responses", { model: "gpt-5", stream: true, input: msg }],
    ["ollama chat", "/api/chat", { model: "llama3", stream: true, messages: chat }],
    ["cohere chat", "/v2/chat", { model: "command-r", stream: true, messages: chat }],
    [
      "gemini",
      "/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
      { contents: [{ role: "user", parts: [{ text: msg }] }] },
    ],
    [
      "gemini interactions",
      "/v1beta/interactions",
      { model: "gemini-2.5-flash", stream: true, input: msg },
    ],
    [
      "bedrock invoke",
      "/model/anthropic.claude-3-5-sonnet/invoke-with-response-stream",
      { anthropic_version: "bedrock-2023-05-31", max_tokens: 64, messages: chat },
    ],
    [
      "bedrock converse",
      "/model/anthropic.claude-3-5-sonnet/converse-stream",
      { messages: [{ role: "user", content: [{ text: msg }] }] },
    ],
  ];
}

describe("no wire streams a lone surrogate", () => {
  for (const chunkSize of [1, 4]) {
    for (const msg of ["astral", "tools"]) {
      for (const [name, path, request] of httpWires(msg)) {
        it(`${name}, ${msg}, chunkSize ${chunkSize}`, async () => {
          mock = astralMock(chunkSize);
          await mock.start();
          const res = await fetch(`${mock.url}${path}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(request),
          });
          const text = wireText(Buffer.from(await res.arrayBuffer()));
          expect(res.status, text).toBe(200);
          expect(text).not.toMatch(LONE_ESCAPE);
          // Non-vacuous: the emoji reached the wire whole.
          expect(text).toContain(msg === "astral" ? "\u{1F600}" : "\u{1F680}");
        });
      }
    }

    it(`openai realtime websocket, chunkSize ${chunkSize}`, async () => {
      mock = astralMock(chunkSize);
      await mock.start();
      const ws = await connectWebSocket(mock.url, "/v1/realtime");
      await ws.waitForMessages(1);
      ws.send(
        JSON.stringify({
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "astral" }],
          },
        }),
      );
      ws.send(JSON.stringify({ type: "response.create" }));
      const text = (await untilMessage(ws, '"response.done"')).join("\n");
      ws.close();
      expect(text).not.toMatch(LONE_ESCAPE);
      expect(text).toContain("\u{1F600}");
    });

    it(`gemini live websocket, chunkSize ${chunkSize}`, async () => {
      mock = astralMock(chunkSize);
      await mock.start();
      const ws = await connectWebSocket(
        mock.url,
        "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
      );
      ws.send(JSON.stringify({ setup: { model: "gemini-2.0-flash-exp" } }));
      await ws.waitForMessages(1);
      ws.send(
        JSON.stringify({
          clientContent: {
            turns: [{ role: "user", parts: [{ text: "astral" }] }],
            turnComplete: true,
          },
        }),
      );
      const text = (await untilMessage(ws, '"turnComplete"')).join("\n");
      ws.close();
      expect(text).not.toMatch(LONE_ESCAPE);
      expect(text).toContain("\u{1F600}");
    });
  }
});

/** Every message received once one contains `marker`. */
async function untilMessage(
  ws: Awaited<ReturnType<typeof connectWebSocket>>,
  marker: string,
): Promise<string[]> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const all = ws.getMessages();
    if (all.some((m) => m.includes(marker))) return all;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`no message with ${marker}: ${ws.getMessages().join("\n")}`);
}

// ─── The shared cutter ──────────────────────────────────────────────────────

describe("surrogateSafeChunks", () => {
  const naive = (s: string, n: number): string[] => {
    const out: string[] = [];
    for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n));
    return out;
  };

  it("matches plain UTF-16 slicing when no cut lands inside a pair", () => {
    for (const [s, n] of [
      ["hello world", 4],
      ["a\u{1F600}b", 1 + 2],
      ["\u{1F600}\u{1F600}", 2],
      ["", 3],
    ] as const) {
      expect(surrogateSafeChunks(s, n)).toEqual(naive(s, n));
    }
  });

  it("moves a cut inside a pair back before it", () => {
    expect(surrogateSafeChunks("abc\u{1F600}d", 4)).toEqual(["abc", "\u{1F600}d"]);
  });

  it("keeps a pair whole at chunkSize 1, so that slice is two units", () => {
    expect(surrogateSafeChunks("a\u{1F600}b", 1)).toEqual(["a", "\u{1F600}", "b"]);
  });

  it("passes lone surrogates through unchanged and rejoins exactly", () => {
    const s = "x\uD83Dy\uDE00z\u{1F680}";
    for (const n of [1, 2, 3, 5]) {
      const parts = surrogateSafeChunks(s, n);
      expect(parts.join("")).toBe(s);
      for (const p of parts) expect(p.length).toBeLessThanOrEqual(Math.max(n, 2));
    }
  });
});
