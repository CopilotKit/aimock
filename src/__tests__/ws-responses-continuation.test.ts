import { describe, it, expect, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer, type ServerInstance } from "../server.js";
import type { Fixture } from "../types.js";
import { connectWebSocket, type WSTestClient } from "./ws-test-client.js";

/**
 * OpenAI's WebSocket mode continuation on /v1/responses: `previous_response_id`
 * with only the new items, per-lane `stream_id`, and `previous_response_not_found`.
 *
 * The shapes are checked against frames recorded from api.openai.com
 * (gpt-6.1-sol, store=false, 11 Dec 2026) in fixtures/responses-ws-recorded/:
 * a full request and its continuation on a named lane, a continuation from an
 * evicted response on that lane, and one from a response a closed connection held.
 */

const RECORDED = join(__dirname, "fixtures", "responses-ws-recorded");
const recordedLines = (name: string) =>
  readFileSync(join(RECORDED, name), "utf8")
    .split("\n")
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => line);

const fixtures: Fixture[] = [
  {
    match: { userMessage: "weather in Paris", hasToolResult: false },
    response: {
      toolCalls: [{ name: "get_weather", arguments: '{"city":"Paris"}', id: "call_paris" }],
    },
  },
  {
    match: { userMessage: "weather in Paris", hasToolResult: true },
    response: { content: "Clear, 9°C." },
  },
];

type Event = { type: string; [key: string]: unknown };

let instance: ServerInstance | null = null;

afterEach(async () => {
  if (instance) {
    await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
    instance = null;
  }
});

/** The frames of the next answer: up to its terminal event or error, after `from`. */
async function nextTurn(ws: WSTestClient, from: number, timeoutMs = 5000): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const frames = ws.getMessages().slice(from);
    const end = frames.findIndex((raw) => {
      const type = (JSON.parse(raw) as Event).type;
      return type === "response.completed" || type === "response.incomplete" || type === "error";
    });
    if (end >= 0) return frames.slice(0, end + 1);
    if (Date.now() > deadline) throw new Error(`no terminal frame after ${from}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const create = (fields: Record<string, unknown>) =>
  JSON.stringify({ type: "response.create", model: "gpt-6.1-sol", store: false, ...fields });

const USER = [{ role: "user", content: "What's the weather in Paris?" }];

function completedOf(frames: string[]) {
  const last = JSON.parse(frames.at(-1)!) as Event;
  expect(last.type).toBe("response.completed");
  return last.response as { id: string; output: Array<Record<string, unknown>> };
}

describe("WebSocket /v1/responses continuation", () => {
  it("continues from the lane's latest response with only the new items, matching the whole conversation", async () => {
    instance = await createServer(fixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");
    try {
      ws.send(create({ stream_id: "lane.a", input: USER }));
      const first = await nextTurn(ws, 0);
      const firstResponse = completedOf(first);
      const call = firstResponse.output.find((item) => item.type === "function_call")!;
      expect(call.call_id).toBe("call_paris");

      ws.send(
        create({
          stream_id: "lane.a",
          previous_response_id: firstResponse.id,
          input: [
            { type: "function_call_output", call_id: "call_paris", output: '{"sky":"clear"}' },
          ],
        }),
      );
      const second = await nextTurn(ws, first.length);
      const answer = completedOf(second);
      const text = answer.output
        .flatMap((item) => (item.content as Array<{ text?: string }> | undefined) ?? [])
        .map((part) => part.text ?? "")
        .join("");
      expect(text).toBe("Clear, 9°C.");

      // The fixture was matched against the whole conversation, as HTTP would send it.
      const body = instance.journal.getLast()!.body as { messages: Array<{ role: string }> };
      expect(body.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);

      // Every frame on a named lane carries its stream_id as the last key, as recorded.
      for (const raw of [...first, ...second])
        expect(Object.keys(JSON.parse(raw)).at(-1)).toBe("stream_id");
      for (const raw of recordedLines("lane-full.jsonl").concat(
        recordedLines("lane-continued.jsonl"),
      ))
        expect(Object.keys(JSON.parse(raw)).at(-1)).toBe("stream_id");
    } finally {
      ws.close();
      await ws.waitForClose();
    }
  });

  it("answers previous_response_not_found for a response the lane no longer holds, in the recorded shape", async () => {
    instance = await createServer(fixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");
    try {
      ws.send(create({ stream_id: "lane.a", input: USER }));
      const first = await nextTurn(ws, 0);
      const older = completedOf(first);
      ws.send(
        create({
          stream_id: "lane.a",
          previous_response_id: older.id,
          input: [{ type: "function_call_output", call_id: "call_paris", output: "{}" }],
        }),
      );
      const second = await nextTurn(ws, first.length);
      completedOf(second);
      // The lane's latest is now the second answer: the first is gone, as on the real API.
      ws.send(
        create({
          stream_id: "lane.a",
          previous_response_id: older.id,
          input: [{ type: "function_call_output", call_id: "call_paris", output: "{}" }],
        }),
      );
      const [missRaw] = await nextTurn(ws, first.length + second.length);
      const miss = JSON.parse(missRaw!) as Event & { error: Record<string, unknown> };
      const recorded = JSON.parse(
        recordedLines("lane-previous-response-not-found.jsonl")[0]!,
      ) as Event & {
        error: Record<string, unknown>;
      };
      expect(Object.keys(miss)).toEqual(Object.keys(recorded));
      expect(Object.keys(miss.error)).toEqual(Object.keys(recorded.error));
      expect(miss).toMatchObject({ type: "error", status: 400, stream_id: "lane.a" });
      expect(miss.error).toMatchObject({
        type: "invalid_request_error",
        code: "previous_response_not_found",
        param: "previous_response_id",
      });
      expect(miss.error.message).toBe(`Previous response with id '${older.id}' not found.`);

      // The full request, sent again on the same lane, is answered.
      ws.send(
        create({
          stream_id: "lane.a",
          input: [
            ...USER,
            ...older.output,
            { type: "function_call_output", call_id: "call_paris", output: "{}" },
          ],
        }),
      );
      const full = await nextTurn(ws, first.length + second.length + 1);
      completedOf(full);
    } finally {
      ws.close();
      await ws.waitForClose();
    }
  });

  it("holds nothing across connections: another connection's response is not found", async () => {
    instance = await createServer(fixtures);
    const first = await connectWebSocket(instance.url, "/v1/responses");
    const answered = completedOf(
      await (async () => {
        first.send(create({ input: USER }));
        return nextTurn(first, 0);
      })(),
    );
    first.close();
    await first.waitForClose();
    const second = await connectWebSocket(instance.url, "/v1/responses");
    try {
      second.send(
        create({
          previous_response_id: answered.id,
          input: [{ type: "function_call_output", call_id: "call_paris", output: "{}" }],
        }),
      );
      const [raw] = await nextTurn(second, 0);
      const miss = JSON.parse(raw!) as Event & { error: Record<string, unknown> };
      const recorded = JSON.parse(
        readFileSync(join(RECORDED, "new-connection-previous-response-not-found.json"), "utf8"),
      ) as Event & { error: Record<string, unknown> };
      // The default lane carries no stream_id, as recorded.
      expect(miss).not.toHaveProperty("stream_id");
      expect(miss).toMatchObject({ type: recorded.type, status: recorded.status });
      expect(miss.error.code).toBe(recorded.error.code);
      expect(miss.error.param).toBe(recorded.error.param);
    } finally {
      second.close();
      await second.waitForClose();
    }
  });

  it("continues on the default lane too, with no stream_id on its frames", async () => {
    instance = await createServer(fixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");
    try {
      ws.send(create({ input: USER }));
      const first = await nextTurn(ws, 0);
      const answered = completedOf(first);
      ws.send(
        create({
          previous_response_id: answered.id,
          input: [{ type: "function_call_output", call_id: "call_paris", output: "{}" }],
        }),
      );
      const second = await nextTurn(ws, first.length);
      completedOf(second);
      for (const raw of [...first, ...second])
        expect(JSON.parse(raw)).not.toHaveProperty("stream_id");
    } finally {
      ws.close();
      await ws.waitForClose();
    }
  });

  it("takes a string input as before, and continues from it", async () => {
    instance = await createServer(fixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");
    try {
      ws.send(create({ input: "What's the weather in Paris?" }));
      const first = await nextTurn(ws, 0);
      const answered = completedOf(first);
      expect(answered.output.some((item) => item.type === "function_call")).toBe(true);
      ws.send(
        create({
          previous_response_id: answered.id,
          input: [{ type: "function_call_output", call_id: "call_paris", output: "{}" }],
        }),
      );
      completedOf(await nextTurn(ws, first.length));
    } finally {
      ws.close();
      await ws.waitForClose();
    }
  });

  it("carries on every error event the status the same request gets over HTTP, as OpenAI's does", async () => {
    instance = await createServer([
      ...fixtures,
      {
        match: { userMessage: "rate limited" },
        response: {
          error: { message: "Rate limited", type: "rate_limit_error", code: "rate_limit" },
          status: 429,
        },
      },
    ]);
    const ws = await connectWebSocket(instance.url, "/v1/responses");
    try {
      ws.send(create({ input: [{ role: "user", content: "rate limited" }] }));
      const [limited] = await nextTurn(ws, 0);
      ws.send(create({ input: [{ role: "user", content: "nothing recorded for this" }] }));
      const [unmatched] = await nextTurn(ws, 1);
      ws.send("{not json");
      const [malformed] = await nextTurn(ws, 2);
      const statuses = [limited, unmatched, malformed].map(
        (raw) => (JSON.parse(raw!) as { status?: number }).status,
      );
      // The same requests over HTTP: 429 (the fixture's), 404 (no fixture matched), 400.
      expect(statuses).toEqual([429, 404, 400]);
      // In the order the real API writes an error event (recorded).
      const recorded = JSON.parse(
        readFileSync(join(RECORDED, "new-connection-previous-response-not-found.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(Object.keys(JSON.parse(limited!))).toEqual(Object.keys(recorded));
    } finally {
      ws.close();
      await ws.waitForClose();
    }
  });

  it("refuses a stream_id OpenAI would refuse", async () => {
    instance = await createServer(fixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");
    try {
      ws.send(create({ stream_id: "has space", input: USER }));
      const [raw] = await nextTurn(ws, 0);
      const error = JSON.parse(raw!) as Event & { error: Record<string, unknown> };
      expect(error).toMatchObject({ type: "error", status: 400 });
      expect(error.error).toMatchObject({ code: "invalid_stream_id", param: "stream_id" });
    } finally {
      ws.close();
      await ws.waitForClose();
    }
  });
});

/**
 * The ChatGPT plan's Codex backend (`wss://chatgpt.com/backend-api/codex/responses`): the same
 * Responses WebSocket and continuation, one response at a time per connection, no named lanes.
 * Codex's own client sends no `stream_id` (openai/codex codex-rs/codex-api/src/endpoint/
 * responses_websocket.rs); the backend continued a laneless chain with only the new items,
 * store=false (probe, 11 Dec 2026), and answered requests that named a lane on no lane (12 Dec 2026).
 */
describe("WebSocket /backend-api/codex/responses (the Codex backend)", () => {
  it("continues on the connection's one lane with only the new items, as Codex sends them", async () => {
    instance = await createServer(fixtures);
    const ws = await connectWebSocket(instance.url, "/backend-api/codex/responses");
    try {
      ws.send(create({ input: USER }));
      const first = await nextTurn(ws, 0);
      const answered = completedOf(first);
      ws.send(
        create({
          previous_response_id: answered.id,
          input: [{ type: "function_call_output", call_id: "call_paris", output: "{}" }],
        }),
      );
      const second = await nextTurn(ws, first.length);
      expect(JSON.stringify(completedOf(second).output)).toContain("Clear, 9°C.");
      for (const raw of [...first, ...second])
        expect(JSON.parse(raw)).not.toHaveProperty("stream_id");
    } finally {
      ws.close();
      await ws.waitForClose();
    }
  });

  it("answers a request that names a lane on no lane, as the backend does", async () => {
    instance = await createServer(fixtures);
    const ws = await connectWebSocket(instance.url, "/backend-api/codex/responses");
    try {
      ws.send(create({ stream_id: "lane.a", input: USER }));
      const frames = await nextTurn(ws, 0);
      completedOf(frames);
      for (const raw of frames) expect(JSON.parse(raw)).not.toHaveProperty("stream_id");
    } finally {
      ws.close();
      await ws.waitForClose();
    }
  });

  it("keeps OpenAI's lanes on /v1/responses beside it", async () => {
    instance = await createServer(fixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");
    try {
      ws.send(create({ stream_id: "lane.a", input: USER }));
      for (const raw of await nextTurn(ws, 0))
        expect(JSON.parse(raw)).toMatchObject({ stream_id: "lane.a" });
    } finally {
      ws.close();
      await ws.waitForClose();
    }
  });
});
