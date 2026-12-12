import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";
import { connectWebSocket } from "./ws-test-client.js";

/*
 * OpenAI's own compaction, asked for the way Codex asks for it: the normal /v1/responses request
 * with `{"type": "compaction_trigger"}` as its last input item
 * (developers.openai.com/api/docs/guides/compaction; openai/codex
 * core/src/compact_remote_v2_attempt.rs). OpenAI answers it itself with exactly one opaque
 * `compaction` item (`{id: "cmp_…", type: "compaction", encrypted_content}`), whatever fixtures
 * exist, and a later request carries that item in its input like any other.
 */

const HISTORY = [
  { role: "developer", content: "You do the task." },
  { role: "user", content: [{ type: "input_text", text: "Read the transcript." }] },
  { type: "function_call", call_id: "call_1", name: "read", arguments: "{}" },
  {
    type: "function_call_output",
    call_id: "call_1",
    output: "Boaz (00:42): the pilot waits on legal.",
  },
];

describe("a compaction_trigger request", () => {
  let mock: LLMock;
  let base: string;
  beforeEach(async () => {
    mock = new LLMock({ host: "127.0.0.1", port: 0, strict: true });
    mock.on({ predicate: () => true }, { content: "Carrying on." });
    base = await mock.start();
  });
  afterEach(async () => {
    await mock.stop();
  });

  it("is answered whole with one compaction item, even in strict mode", async () => {
    const response = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6.1-sol",
        store: false,
        prompt_cache_key: "thread-1",
        input: [...HISTORY, { type: "compaction_trigger" }],
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      output: { id: string; type: string; encrypted_content: string }[];
      usage: { input_tokens: number };
    };
    expect(body.status).toBe("completed");
    expect(body.output).toHaveLength(1);
    expect(body.output[0]?.type).toBe("compaction");
    expect(body.output[0]?.id).toMatch(/^cmp_[0-9a-f]{24}$/);
    expect(body.output[0]?.encrypted_content.length).toBeGreaterThan(20);
    expect(body.usage.input_tokens).toBeGreaterThan(0);
    // The same history compacts to the same item: replays stay deterministic.
    const again = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6.1-sol",
        input: [...HISTORY, { type: "compaction_trigger" }],
      }),
    });
    const second = (await again.json()) as { output: { id: string }[] };
    expect(second.output[0]?.id).toBe(body.output[0]?.id);
  });

  it("streams as a Responses answer: the item added and done, then completed", async () => {
    const response = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6.1-sol",
        stream: true,
        input: [...HISTORY, { type: "compaction_trigger" }],
      }),
    });
    const text = await response.text();
    const events = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5)) as { type: string; item?: { type: string } });
    expect(events.map((event) => event.type)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.output_item.done",
      "response.completed",
    ]);
    expect(events[3]?.item?.type).toBe("compaction");
  });

  it("is answered the same over WebSocket mode", async () => {
    const ws = await connectWebSocket(base, "/v1/responses");
    try {
      ws.send(
        JSON.stringify({
          type: "response.create",
          model: "gpt-6.1-sol",
          input: [...HISTORY, { type: "compaction_trigger" }],
        }),
      );
      const events = (await ws.waitForMessages(5)).map(
        (raw) => JSON.parse(raw) as { type: string; item?: { type: string } },
      );
      expect(events.map((event) => event.type)).toEqual([
        "response.created",
        "response.in_progress",
        "response.output_item.added",
        "response.output_item.done",
        "response.completed",
      ]);
      expect(events[3]?.item?.type).toBe("compaction");
    } finally {
      ws.close();
      await ws.waitForClose();
    }
  });

  it("is a trigger only as the last item; a later request carrying the item is answered by fixtures", async () => {
    const compacted = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6.1-sol",
        input: [...HISTORY, { type: "compaction_trigger" }],
      }),
    });
    const item = ((await compacted.json()) as { output: Record<string, unknown>[] }).output[0];
    const next = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6.1-sol",
        input: [HISTORY[0], HISTORY[1], item, { role: "user", content: "Go on." }],
      }),
    });
    const body = (await next.json()) as {
      output: { type: string; content?: { text: string }[] }[];
    };
    expect(body.output.some((each) => each.type === "message")).toBe(true);
    expect(mock.getRequests()).toHaveLength(2);
  });
});
