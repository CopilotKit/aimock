import { afterEach, describe, expect, it } from "vitest";
import type { Fixture } from "../types.js";
import { isChatCompletionBody } from "../journal.js";
import { normalizeGeminiLiveMessage } from "../gemini.js";
import { createServer, type ServerInstance } from "../server.js";
import { connectWebSocket, type WSTestClient } from "./ws-test-client.js";

// Gemini Live accepts proto field names in snake_case as well as camelCase,
// and Google's Python SDK sends `client_content` / `tool_response` at the top
// level. #662 / #665 covered generateContent; this is the Live side (#736).

const WS_PATH = "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const fixtures: Fixture[] = [
  { match: { userMessage: "hello" }, response: { content: "Hi." } },
  {
    match: { userMessage: "weather", toolName: "get_weather" },
    response: { toolCalls: [{ name: "get_weather", arguments: '{"city":"SF"}' }] },
  },
  { match: { toolCallId: "call_1" }, response: { content: "Sunny in SF." } },
  { match: { toolResultContains: "72F" }, response: { content: "It is 72F." } },
];

let instance: ServerInstance | null = null;

afterEach(async () => {
  if (instance) {
    await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
    instance = null;
  }
});

async function open(setup: Record<string, unknown> = {}): Promise<WSTestClient> {
  instance = await createServer(fixtures);
  const ws = await connectWebSocket(instance.url, WS_PATH);
  ws.send(JSON.stringify({ setup: { model: "gemini-2.0-flash-exp", ...setup } }));
  await ws.waitForMessages(1);
  return ws;
}

// Send one frame and return the parsed frames that follow setupComplete.
async function send(ws: WSTestClient, frame: unknown, count: number): Promise<unknown[]> {
  ws.send(JSON.stringify(frame));
  const raw = await ws.waitForMessages(count + 1);
  return raw.slice(1).map((r) => JSON.parse(r));
}

const userTurn = (text: string) => ({ turns: [{ role: "user", parts: [{ text }] }] });

function lastBody() {
  const body = instance!.journal.getLast()?.body;
  if (!isChatCompletionBody(body)) throw new Error("journal entry has no chat body");
  return body;
}

describe("Gemini Live: snake_case client frames (#736)", () => {
  it("answers a client_content turn like clientContent", async () => {
    const ws = await open();
    const frames = await send(
      ws,
      { client_content: { ...userTurn("hello"), turn_complete: true } },
      2,
    );
    expect(frames[0]).toEqual({ serverContent: { modelTurn: { parts: [{ text: "Hi." }] } } });
    expect(frames[1]).toEqual({ serverContent: { turnComplete: true } });
    ws.close();
  });

  it("answers a tool_response with function_responses", async () => {
    const ws = await open();
    const frame = {
      tool_response: {
        function_responses: [{ id: "call_1", name: "get_weather", response: { temp: "sunny" } }],
      },
    };
    const frames = await send(ws, frame, 2);
    expect(frames[0]).toEqual({
      serverContent: { modelTurn: { parts: [{ text: "Sunny in SF." }] } },
    });
    ws.close();
  });

  it("reads function_responses inside a camelCase toolResponse", async () => {
    const ws = await open();
    const frame = {
      toolResponse: {
        function_responses: [{ id: "call_1", name: "get_weather", response: { temp: "sunny" } }],
      },
    };
    const frames = await send(ws, frame, 2);
    expect(frames[0]).toEqual({
      serverContent: { modelTurn: { parts: [{ text: "Sunny in SF." }] } },
    });
    ws.close();
  });

  it("reads function_response parts inside client_content turns", async () => {
    const ws = await open();
    const part = {
      function_response: { id: "x9", name: "get_weather", response: { temp: "72F" } },
    };
    const frame = {
      client_content: { turns: [{ role: "user", parts: [part] }], turn_complete: true },
    };
    const frames = await send(ws, frame, 2);
    expect(frames[0]).toEqual({
      serverContent: { modelTurn: { parts: [{ text: "It is 72F." }] } },
    });
    expect(lastBody().messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "x9" });
    ws.close();
  });

  it("keeps setup tools[].function_declarations for toolName matching", async () => {
    const ws = await open({
      tools: [{ function_declarations: [{ name: "get_weather", parameters: { type: "object" } }] }],
    });
    const frames = await send(ws, { clientContent: userTurn("weather") }, 2);
    expect(frames[0]).toMatchObject({
      toolCall: { functionCalls: [{ name: "get_weather", args: { city: "SF" } }] },
    });
    expect(lastBody().tools?.map((t) => t.function.name)).toEqual(["get_weather"]);
    ws.close();
  });

  it("still rejects a frame with neither spelling", async () => {
    const ws = await open();
    const frames = await send(ws, { client_contents: userTurn("hello") }, 1);
    expect(frames[0]).toEqual({
      error: {
        code: 3,
        message: "Expected clientContent or toolResponse",
        status: "INVALID_ARGUMENT",
      },
    });
    ws.close();
  });
});

describe("normalizeGeminiLiveMessage", () => {
  it("returns a camelCase frame as the same object", () => {
    const msg = {
      clientContent: { turns: [{ role: "user", parts: [{ text: "hi" }] }], turnComplete: true },
    };
    expect(normalizeGeminiLiveMessage(msg)).toBe(msg);
  });

  it("prefers camelCase when both spellings are set", () => {
    const out = normalizeGeminiLiveMessage({
      clientContent: userTurn("camel"),
      client_content: userTurn("snake"),
      toolResponse: { functionResponses: [{ name: "a" }], function_responses: [{ name: "b" }] },
    }) as Record<string, Record<string, unknown>>;
    expect(out.clientContent).toEqual(userTurn("camel"));
    expect(out.toolResponse.functionResponses).toEqual([{ name: "a" }]);
  });

  it("maps realtime_input and nested setup, config, turn and part keys", () => {
    const out = normalizeGeminiLiveMessage({
      realtime_input: { text: "x" },
      config: { system_instruction: { parts: [{ text: "s" }] } },
      client_content: {
        turn_complete: true,
        turns: [{ role: "model", parts: [{ function_call: { name: "f", args: {} } }] }],
      },
    }) as Record<string, Record<string, unknown>>;
    expect(out.realtimeInput).toEqual({ text: "x" });
    expect(out.config.systemInstruction).toEqual({ parts: [{ text: "s" }] });
    expect(out.clientContent).toMatchObject({
      turnComplete: true,
      turns: [{ role: "model", parts: [{ functionCall: { name: "f", args: {} } }] }],
    });
  });
});
