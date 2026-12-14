/**
 * A text or reasoning delta must never end between the two halves of a
 * surrogate pair. The cut puts a lone surrogate in each of two frames: a
 * client that decodes every delta on its own (UTF-8 encode, a strict JSON
 * parser, a terminal) turns the emoji into U+FFFD. Gemini and the Responses
 * custom tool input already cut on whole characters; this covers the text and
 * reasoning streams of Chat Completions, Anthropic Messages, Responses, Ollama and Cohere.
 *
 * Real surfaces only: a real LLMock listens and the assertions read the frames
 * a client receives over HTTP.
 */
import { afterEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";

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
