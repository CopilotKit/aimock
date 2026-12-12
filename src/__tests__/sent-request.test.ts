/**
 * A fixture can answer on what only the provider's own request carries: a header such as
 * `anthropic-beta`, a field the normalised request leaves out (`thinking`, `context_management`,
 * `store`), or the path a gateway put in front. `predicate` and a response factory get the request
 * as the client sent it beside the normalised one, on every wire that records it, and the journal
 * keeps each of those wires' bodies as sent (`requestBody`).
 */
import { describe, it, expect, afterEach } from "vitest";
import type { Fixture, SentRequest } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";

let server: ServerInstance | undefined;
afterEach(async () => {
  const running = server;
  server = undefined;
  if (running) await new Promise<void>((done) => running.server.close(() => done()));
});

/** A route per wire, and a body each sends with one field only that provider has. */
const WIRES: { name: string; path: string; body: Record<string, unknown>; field: string }[] = [
  {
    name: "Anthropic Messages",
    path: "/v1/messages",
    body: {
      model: "claude-opus-5-5",
      max_tokens: 64,
      thinking: { type: "adaptive", display: "updates" },
      messages: [{ role: "user", content: "hello" }],
    },
    field: "thinking",
  },
  {
    name: "Anthropic Messages behind a gateway prefix",
    path: "/gateway/anthropic/v1/messages",
    body: {
      model: "claude-opus-5-5",
      max_tokens: 64,
      context_management: { edits: [] },
      messages: [{ role: "user", content: "hello" }],
    },
    field: "context_management",
  },
  {
    name: "OpenAI Chat Completions",
    path: "/v1/chat/completions",
    body: {
      model: "gpt-5.2",
      prompt_cache_key: "thread-1",
      messages: [{ role: "user", content: "hello" }],
    },
    field: "prompt_cache_key",
  },
  {
    name: "OpenAI Responses",
    path: "/v1/responses",
    body: { model: "gpt-6.1-sol", store: false, input: "hello" },
    field: "store",
  },
  {
    name: "Gemini",
    path: "/v1beta/models/gemini-3.5-flash:generateContent",
    body: {
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
      generation_config: { thinking_config: { include_thoughts: true } },
    },
    field: "generation_config",
  },
];

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${server!.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

describe("the request as the client sent it", () => {
  for (const wire of WIRES) {
    it(`${wire.name}: the factory and predicate get it, and the journal keeps its body`, async () => {
      const seen: { predicate?: SentRequest; factory?: SentRequest } = {};
      const fixtures: Fixture[] = [
        {
          match: {
            predicate: (_req, sent) => {
              seen.predicate = sent;
              return sent?.headers["x-test-beta"] === "on";
            },
          },
          response: (_req, sent) => {
            seen.factory = sent;
            return { content: `field ${wire.field} ${String(wire.field in Object(sent?.body))}` };
          },
        },
      ];
      server = await createServer(fixtures, { port: 0, strict: true });

      // The header decides: without it the predicate refuses and strict mode answers 503.
      expect((await post(wire.path, wire.body)).status).toBe(503);
      const res = await post(wire.path, wire.body, {
        "x-test-beta": "on",
        authorization: "Bearer sk-sent",
      });
      expect(res.status).toBe(200);
      expect(JSON.stringify(await res.json())).toContain(`field ${wire.field} true`);

      for (const sent of [seen.predicate, seen.factory]) {
        expect(sent?.path).toBe(wire.path);
        expect(sent?.body).toEqual(wire.body);
        expect(sent?.raw).toBe(JSON.stringify(wire.body));
        // The factory sees the header as sent; only the journal's copy is redacted.
        expect(sent?.headers.authorization).toBe("Bearer sk-sent");
      }
      const journal = (await (await fetch(`${server.url}/__aimock/journal`)).json()) as {
        headers: Record<string, string>;
        requestBody?: unknown;
      }[];
      expect(journal.map((entry) => entry.requestBody)).toEqual([wire.body, wire.body]);
      expect(journal[1]?.headers.authorization).toBe("[REDACTED]");
    });
  }

  it("is undefined where no handler records it, and the factory still answers", async () => {
    let called = false;
    server = await createServer(
      [
        {
          match: { endpoint: "embedding" },
          response: (_req, sent) => {
            called = true;
            expect(sent).toBeUndefined();
            return { embedding: [0.1, 0.2] };
          },
        },
      ],
      { port: 0 },
    );
    const res = await post("/v1/embeddings", { model: "text-embedding-3-small", input: "hello" });
    expect(res.status).toBe(200);
    expect(called).toBe(true);
  });
});
