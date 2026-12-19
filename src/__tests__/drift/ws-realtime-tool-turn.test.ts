/**
 * Offline pins for the OpenAI Realtime GA tool-call drift leg.
 *
 * The live capture is drift-live-pr run 50535948620 (probe model
 * gpt-realtime-2.1-mini, prompt "Weather in Paris", one get_weather tool). In
 * that turn the live API streamed an assistant TEXT message next to the
 * function call: it sent the four text events below, and its response.done
 * output held a message item with `role` and `content`. The probe drives the
 * mock side with the same prompt, so the mock's fixture must describe the same
 * turn: text AND a tool call. aimock already serves that turn shape for a
 * `{ content, toolCalls }` fixture.
 *
 * The same capture shows GA fields that aimock did not send on every model:
 * session.created / session.updated `output_modalities`, `max_output_tokens`,
 * `tracing`, `truncation`, `prompt`, `include`, an `id` on session.updated, and
 * `name` on response.function_call_arguments.done. The official SDK
 * (openai-current-sdk resources/realtime) declares each of these.
 */

import { afterEach, describe, expect, it } from "vitest";
import { createServer, type ServerInstance } from "../../server.js";
import { connectWebSocket } from "../ws-test-client.js";
import { collectMockWSMessages, startOpenAIRealtimeDriftServer } from "./helpers.js";

/** Event types the live API sent in the tool-call turn that the mock did not. */
const LIVE_TOOL_TURN_TEXT_EVENTS = [
  "response.content_part.added",
  "response.output_text.delta",
  "response.output_text.done",
  "response.content_part.done",
];

const TOOLS = [
  {
    type: "function",
    name: "get_weather",
    description: "Get weather",
    parameters: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
  },
];

type Event = Record<string, unknown>;

let instance: ServerInstance | null = null;

afterEach(async () => {
  if (instance) {
    await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
    instance = null;
  }
});

/** Drives the same mock-side sequence as the GA tool-call drift probe. */
async function runProbeSequence(server: ServerInstance, prompt: string): Promise<Event[]> {
  const ws = await connectWebSocket(server.url, "/v1/realtime");
  const created = await ws.waitForMessages(1);
  const all: Event[] = [JSON.parse(created[0]) as Event];
  ws.send(
    JSON.stringify({
      type: "session.update",
      session: { model: "gpt-4o-mini", modalities: ["text"], tools: TOOLS },
    }),
  );
  const updated = await ws.waitForMessages(2);
  all.push(JSON.parse(updated[1]) as Event);
  ws.send(
    JSON.stringify({
      type: "conversation.item.create",
      item: { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] },
    }),
  );
  const added = await ws.waitForMessages(3);
  all.push(JSON.parse(added[2]) as Event);
  ws.send(JSON.stringify({ type: "response.create" }));
  const rest = await collectMockWSMessages(
    ws,
    (msg) => (msg as Event).type === "response.done",
    15000,
    3,
  );
  all.push(...(rest.rawMessages as Event[]));
  ws.close();
  return all;
}

describe("OpenAI Realtime GA tool-call drift leg (mock side)", () => {
  it("the probe's mock turn carries the text message the live API sent", async () => {
    instance = await startOpenAIRealtimeDriftServer();
    const events = await runProbeSequence(instance, "Weather in Paris");
    const types = new Set(events.map((e) => e.type));

    const missing = LIVE_TOOL_TURN_TEXT_EVENTS.filter((t) => !types.has(t));
    expect(missing).toEqual([]);

    const done = events.find((e) => e.type === "response.done") as Event;
    const output = (done.response as Event).output as Event[];
    const message = output.find((item) => item.type === "message");
    expect(message).toMatchObject({
      role: "assistant",
      content: [{ type: "output_text", text: expect.any(String) }],
    });
    expect(output.some((item) => item.type === "function_call")).toBe(true);
  });

  it("session.created and session.updated carry the GA session fields", async () => {
    instance = await createServer([], { port: 0 });
    const events = await runProbeSequence(instance, "no fixture matches this");
    const created = (events[0].session ?? {}) as Event;
    const updated = (events[1].session ?? {}) as Event;
    expect(events[0].type).toBe("session.created");
    expect(events[1].type).toBe("session.updated");
    for (const session of [created, updated]) {
      expect(session).toMatchObject({
        output_modalities: ["text"],
        max_output_tokens: "inf",
        tracing: null,
        truncation: "auto",
        prompt: null,
        include: null,
      });
    }
    expect(typeof updated.id).toBe("string");
    expect(updated.id).toBe(created.id);
  });

  it("response.function_call_arguments.done names the function", async () => {
    instance = await createServer(
      [
        {
          match: { userMessage: "tool only" },
          response: { toolCalls: [{ name: "get_weather", arguments: '{"city":"Paris"}' }] },
        },
        {
          match: { userMessage: "text and tool" },
          response: {
            content: "Checking.",
            toolCalls: [{ name: "get_weather", arguments: '{"city":"Paris"}' }],
          },
        },
      ],
      { port: 0 },
    );
    for (const prompt of ["tool only", "text and tool"]) {
      const events = await runProbeSequence(instance, prompt);
      const argsDone = events.filter((e) => e.type === "response.function_call_arguments.done");
      expect(argsDone, prompt).toHaveLength(1);
      expect(argsDone[0].name, prompt).toBe("get_weather");
    }
  });
});
