import { afterEach, describe, expect, it } from "vitest";
import { createServer, type ServerInstance } from "../server.js";
import type { Fixture } from "../types.js";
import { connectWebSocket, type WSTestClient } from "./ws-test-client.js";

type Json = Record<string, unknown>;
type Turn = { type: string; response: Json };

const TERMINAL = ["response.completed", "response.incomplete", "response.failed", "error"];
const toolCalls = [{ name: "lookup", arguments: '{"q":"x"}' }];

const shapes: Record<string, Fixture["response"]> = {
  text: { content: "cut" },
  "empty text": { content: "" },
  "reasoning and text": { content: "cut", reasoning: "Thinking." },
  "tool call": { toolCalls },
  "text and tool call": { content: "cut", toolCalls },
  blocks: {
    blocks: [
      { type: "toolCall", name: "lookup", arguments: "{}" },
      { type: "text", text: "cut" },
    ],
  },
};

let instance: ServerInstance | null = null;
let ws: WSTestClient | null = null;

afterEach(async () => {
  ws?.close();
  ws = null;
  if (instance) await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
  instance = null;
});

const post = (stream: boolean) =>
  fetch(`${instance!.url}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5", input: "hello", stream }),
  });

async function wsTurn(fields: Json): Promise<Turn> {
  ws ??= await connectWebSocket(instance!.url, "/v1/responses");
  const from = ws.getMessages().length;
  ws.send(JSON.stringify({ type: "response.create", model: "gpt-5", ...fields }));
  for (;;) {
    const events = ws
      .getMessages()
      .slice(from)
      .map((raw) => JSON.parse(raw) as Turn);
    const end = events.find((event) => TERMINAL.includes(event.type));
    if (end) return end;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const transports: Record<string, () => Promise<Turn>> = {
  SSE: async () => {
    const frames = (await (await post(true)).text()).trim().split("\n\n");
    return JSON.parse(frames.at(-1)!.split("\ndata: ")[1]!) as Turn;
  },
  WebSocket: () => wsTurn({ input: "hello" }),
};

async function serve(response: Fixture["response"], finishReason?: string) {
  instance = await createServer([
    { match: { userMessage: "hello" }, response: { ...response, finishReason } as typeof response },
    { match: { userMessage: "go on" }, response: { content: "the rest" } },
  ]);
}

describe.each(Object.entries(shapes))("Responses finishReason: %s", (_name, response) => {
  it("length gives an incomplete JSON body with its reason", async () => {
    await serve(response, "length");
    expect(await (await post(false)).json()).toMatchObject({
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
    });
  });

  it.each(Object.entries(transports))("length ends %s on response.incomplete", async (_, turn) => {
    await serve(response, "length");
    expect(await turn()).toMatchObject({
      type: "response.incomplete",
      response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
    });
  });

  it.each(Object.entries(transports))("other reasons still complete %s", async (_, turn) => {
    for (const [finishReason, status] of [
      [undefined, "completed"],
      ["stop", "completed"],
      ["tool_calls", "completed"],
      ["content_filter", "failed"],
    ] as const) {
      await serve(response, finishReason);
      const { type, response: body } = await turn();
      expect([type, body.status]).toEqual(["response.completed", status]);
      expect(body).not.toHaveProperty("incomplete_details");
      ws?.close();
      ws = null;
      await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
      instance = null;
    }
  });
});

it("a truncated WebSocket turn can be continued with previous_response_id", async () => {
  await serve({ content: "cut" }, "length");
  const { response: truncated } = await wsTurn({ input: "hello" });
  const next = await wsTurn({ previous_response_id: truncated.id, input: "go on" });
  expect(next.type).toBe("response.completed");

  const body = instance!.journal.getLast()!.body as { messages: Json[] };
  expect(body.messages.map(({ role, content }) => [role, content])).toEqual([
    ["user", "hello"],
    ["assistant", "cut"],
    ["user", "go on"],
  ]);
});
