/**
 * A recorded thought signature a response factory serves is accepted when the client sends it
 * back, as one a loaded fixture carries is: aimock served it, so it is authentic. A signature
 * aimock never served is still refused.
 */
import { describe, it, expect, afterEach } from "vitest";
import type { Fixture } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";

const MODEL = "gemini-3.6-flash";

let server: ServerInstance | undefined;
afterEach(async () => {
  const running = server;
  server = undefined;
  if (running) await new Promise<void>((done) => running.server.close(() => done()));
});

const fixtures: Fixture[] = [
  {
    match: { predicate: () => true },
    response: (req) =>
      req.messages.some((m) => m.role === "tool")
        ? { content: "Sunny." }
        : {
            toolCalls: [
              {
                id: "call_1",
                name: "get_weather",
                arguments: '{"city":"Paris"}',
                thoughtSignature: "RECORDED_SIGNATURE",
              },
            ],
          },
  },
];

async function post(path: string, body: unknown) {
  const res = await fetch(`${server!.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

const NATIVE = `/v1beta/models/${MODEL}:generateContent`;
const nativeTurn = (signature: string) => ({
  contents: [
    { role: "user", parts: [{ text: "Weather in Paris?" }] },
    {
      role: "model",
      parts: [
        {
          functionCall: { id: "call_1", name: "get_weather", args: { city: "Paris" } },
          thoughtSignature: signature,
        },
      ],
    },
    {
      role: "user",
      parts: [
        { functionResponse: { id: "call_1", name: "get_weather", response: { r: "sunny" } } },
      ],
    },
  ],
});

const chatTurn = (signature: string) => ({
  model: MODEL,
  messages: [
    { role: "user", content: "Weather in Paris?" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "get_weather", arguments: '{"city":"Paris"}' },
          extra_content: { google: { thought_signature: signature } },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "sunny" },
  ],
});

describe("a recorded thought signature served by a response factory", () => {
  it("native Gemini: served on the call, accepted back, and an unserved one refused", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    const first = await post(NATIVE, {
      contents: [{ role: "user", parts: [{ text: "Weather in Paris?" }] }],
    });
    expect(first.status).toBe(200);
    expect(JSON.stringify(first.json)).toContain('"thoughtSignature":"RECORDED_SIGNATURE"');
    expect((await post(NATIVE, nativeTurn("RECORDED_SIGNATURE"))).status).toBe(200);
    expect((await post(NATIVE, nativeTurn("NEVER_SERVED"))).status).toBe(400);
  });

  it("Google's OpenAI-compatible Chat Completions: the same", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    const first = await post("/v1/chat/completions", {
      model: MODEL,
      messages: [{ role: "user", content: "Weather in Paris?" }],
    });
    expect(first.status).toBe(200);
    expect(JSON.stringify(first.json)).toContain('"thought_signature":"RECORDED_SIGNATURE"');
    expect((await post("/v1/chat/completions", chatTurn("RECORDED_SIGNATURE"))).status).toBe(200);
    expect((await post("/v1/chat/completions", chatTurn("NEVER_SERVED_EITHER"))).status).toBe(400);
  });
});
