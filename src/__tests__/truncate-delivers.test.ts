/**
 * `truncateAfterChunks: N` cuts a stream after its Nth frame: the client reads the status, then N
 * frames, then the connection drops. Before, a reply written within one tick (no latency) was
 * destroyed while Node still held it corked, so the client read no status and no frame at all: a
 * request that never got an answer, not a stream that broke part way.
 */
import { describe, it, expect, afterEach } from "vitest";
import type { Fixture } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";

let server: ServerInstance | undefined;
afterEach(async () => {
  const running = server;
  server = undefined;
  if (running) await new Promise<void>((done) => running.server.close(() => done()));
});

const WIRES: { path: string; body: Record<string, unknown> }[] = [
  {
    path: "/v1/chat/completions",
    body: { model: "gpt-5.2", stream: true, messages: [{ role: "user", content: "cut" }] },
  },
  {
    path: "/v1/messages",
    body: {
      model: "claude-sonnet-5-5",
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: "cut" }],
    },
  },
  { path: "/v1/responses", body: { model: "gpt-5.6-terra", stream: true, input: "cut" } },
];

describe("truncateAfterChunks delivers the frames before the cut", () => {
  for (const wire of WIRES) {
    for (const at of [1, 3]) {
      it(`${wire.path}: the status and ${at} frame(s), then the connection drops`, async () => {
        const fixtures: Fixture[] = [
          {
            match: { userMessage: "cut" },
            chunkSize: 1_000_000,
            truncateAfterChunks: at,
            response: {
              content: "I'll look it up.",
              toolCalls: [{ id: "call_1", name: "lookup", arguments: '{"q":"x"}' }],
            },
          },
        ];
        server = await createServer(fixtures, { port: 0 });
        const res = await fetch(`${server.url}${wire.path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(wire.body),
        });
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        let text = "";
        const read = async () => {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) return;
            text += new TextDecoder().decode(value);
          }
        };
        await expect(read()).rejects.toThrow(/terminated/);
        expect(text.split("\n\n").filter(Boolean)).toHaveLength(at);
      });
    }
  }
});
