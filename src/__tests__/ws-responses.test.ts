import { describe, it, expect, afterEach } from "vitest";
import { createServer, type ServerInstance } from "../server.js";
import type { Fixture, FixtureBlock } from "../types.js";
import { connectWebSocket } from "./ws-test-client.js";
import { SKIPPED_BY_STATE_RE } from "./helpers/strict-matchers.js";

// --- fixtures ---

const textFixture: Fixture = {
  match: { userMessage: "hello" },
  response: { content: "Hi there!" },
};

const toolFixture: Fixture = {
  match: { userMessage: "weather" },
  response: {
    toolCalls: [{ name: "get_weather", arguments: '{"city":"NYC"}' }],
  },
};

const errorFixture: Fixture = {
  match: { userMessage: "fail" },
  response: {
    error: { message: "Rate limited", type: "rate_limit_error", code: "rate_limit" },
    status: 429,
  },
};

const reasoningFixture: Fixture = {
  match: { userMessage: "think" },
  response: { content: "The answer.", reasoning: "Let me reason about this." },
};

// Reasoning fixture used by the capability-gating tests. Distinct match key so it
// can be exercised against different requested models without colliding with the
// `gpt-4`-defaulting "think" fixture above.
const capabilityReasoningFixture: Fixture = {
  match: { userMessage: "reason-please" },
  response: { content: "The answer.", reasoning: "Let me reason about this." },
};

// Tool-only fixture that also carries reasoning. Distinct match key so it can
// be exercised against reasoning-capable / non-reasoning models without
// colliding with the plain `weather` tool fixture above.
const toolReasoningFixture: Fixture = {
  match: { userMessage: "tool-reason" },
  response: {
    toolCalls: [{ name: "get_weather", arguments: '{"city":"NYC"}' }],
    reasoning: "Let me reason about the tool call.",
  },
};

// Combined content+toolCalls fixture that also carries reasoning. Distinct match
// key so it drives the WS dispatch's content+toolCalls branch
// (buildContentWithToolCallsStreamEvents) — the third streaming builder, which
// the text-only "think" and tool-only "tool-reason" fixtures never reach.
const contentToolReasoningFixture: Fixture = {
  match: { userMessage: "both-reason" },
  response: {
    content: "Here you go.",
    toolCalls: [{ name: "get_weather", arguments: '{"city":"NYC"}' }],
    reasoning: "Let me reason, then call the tool.",
  },
};

// Combined content+toolCalls fixture carrying an ORDERED `blocks` array placing
// the tool call BEFORE the text. On the WebSocket /v1/responses surface this
// must yield the function_call output item at a LOWER output_index than the
// message item — i.e. the function_call leads the output. Mirrors the HTTP
// fixture-blocks-responses.test.ts assertions but drives the WS dispatch path.
const wsBlocksToolFirstFixture: Fixture = {
  match: { userMessage: "ws blocks tool-first" },
  response: {
    content: "Here you go.",
    toolCalls: [{ name: "get_weather", arguments: '{"city":"NYC"}' }],
    blocks: [
      { type: "toolCall", name: "get_weather", arguments: '{"city":"NYC"}' },
      { type: "text", text: "Here you go." },
    ] as FixtureBlock[],
  },
};

const allFixtures: Fixture[] = [
  textFixture,
  toolFixture,
  errorFixture,
  reasoningFixture,
  capabilityReasoningFixture,
  toolReasoningFixture,
  contentToolReasoningFixture,
  wsBlocksToolFirstFixture,
];

// --- tests ---

let instance: ServerInstance | null = null;

afterEach(async () => {
  if (instance) {
    await new Promise<void>((resolve) => {
      instance!.server.close(() => resolve());
    });
    instance = null;
  }
});

function responseCreateMsg(userContent: string, model = "gpt-4"): string {
  return JSON.stringify({
    type: "response.create",
    model,
    input: [{ role: "user", content: userContent }],
  });
}

interface WSEvent {
  type: string;
  [key: string]: unknown;
}

function parseEvents(raw: string[]): WSEvent[] {
  return raw.map((m) => JSON.parse(m) as WSEvent);
}

// ─── Integration tests: WebSocket /v1/responses ──────────────────────────────

describe("WebSocket /v1/responses", () => {
  it.each([undefined, "commentary", "final_answer"] as const)(
    "preserves an explicitly supplied message phase (%s)",
    async (phase) => {
      instance = await createServer([
        {
          match: { userMessage: "phase" },
          response: { content: "Hi!", ...(phase !== undefined ? { phase } : {}) },
          chunkSize: 100,
        },
      ]);
      const ws = await connectWebSocket(instance.url, "/v1/responses");
      try {
        ws.send(responseCreateMsg("phase"));
        const events = parseEvents(await ws.waitForMessages(9));
        expect(events[events.length - 1].type).toBe("response.completed");
        const added = events.find((event) => event.type === "response.output_item.added")!
          .item as Record<string, unknown>;
        const done = events.find((event) => event.type === "response.output_item.done")!
          .item as Record<string, unknown>;
        const completed = events.find((event) => event.type === "response.completed")!.response as {
          output: Array<Record<string, unknown>>;
        };
        expect(completed.output).toEqual([done]);
        expect(added.id).toBe(done.id);
        for (const item of [added, done, ...completed.output]) {
          if (phase === undefined) {
            expect(item).not.toHaveProperty("phase");
          } else {
            expect(item.phase).toBe(phase);
          }
        }
      } finally {
        ws.close();
        await ws.waitForClose();
      }
    },
  );

  it("streams text response with correct event types", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    ws.send(responseCreateMsg("hello"));

    // response.created + in_progress + output_item.added + content_part.added
    // + delta(s) + output_text.done + content_part.done + output_item.done + response.completed
    // At minimum 9 events (1 delta for small text with default chunk size)
    const raw = await ws.waitForMessages(9);
    const events = parseEvents(raw);

    const types = events.map((e) => e.type);
    expect(types[0]).toBe("response.created");
    expect(types[1]).toBe("response.in_progress");
    expect(types).toContain("response.output_item.added");
    expect(types).toContain("response.content_part.added");
    expect(types).toContain("response.output_text.delta");
    expect(types).toContain("response.output_text.done");
    expect(types).toContain("response.content_part.done");
    expect(types).toContain("response.output_item.done");
    expect(types[types.length - 1]).toBe("response.completed");

    // Verify text deltas reconstruct to "Hi there!"
    const deltas = events.filter((e) => e.type === "response.output_text.delta");
    const fullText = deltas.map((d) => d.delta).join("");
    expect(fullText).toBe("Hi there!");

    ws.close();
  });

  it("numbers every event of a turn from 0 with sequence_number", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    ws.send(responseCreateMsg("hello"));
    const events = parseEvents(await ws.waitForMessages(9));
    expect(events[events.length - 1].type).toBe("response.completed");
    expect(events.map((e) => e.sequence_number)).toEqual(events.map((_, i) => i));

    ws.close();
  });

  it("streams tool call response with correct event types", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    ws.send(responseCreateMsg("weather"));

    // response.created + in_progress + output_item.added + delta(s)
    // + function_call_arguments.done + output_item.done + response.completed
    // At minimum 7 events
    const raw = await ws.waitForMessages(7);
    const events = parseEvents(raw);

    const types = events.map((e) => e.type);
    expect(types[0]).toBe("response.created");
    expect(types).toContain("response.output_item.added");
    expect(types).toContain("response.function_call_arguments.delta");
    expect(types).toContain("response.function_call_arguments.done");
    expect(types).toContain("response.output_item.done");
    expect(types[types.length - 1]).toBe("response.completed");

    // Verify argument deltas reconstruct to '{"city":"NYC"}'
    const argDeltas = events.filter((e) => e.type === "response.function_call_arguments.delta");
    const fullArgs = argDeltas.map((d) => d.delta).join("");
    expect(fullArgs).toBe('{"city":"NYC"}');

    ws.close();
  });

  it("returns error event when no fixture matches", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    ws.send(responseCreateMsg("unknown-message-that-matches-nothing"));

    const raw = await ws.waitForMessages(1);
    const event = JSON.parse(raw[0]) as WSEvent;
    expect(event.type).toBe("error");
    expect((event.error as { message: string }).message).toBe("No fixture matched");

    ws.close();
  });

  it("returns error event for error fixture", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    ws.send(responseCreateMsg("fail"));

    const raw = await ws.waitForMessages(1);
    const event = JSON.parse(raw[0]) as WSEvent;
    expect(event.type).toBe("error");
    expect((event.error as { message: string }).message).toBe("Rate limited");

    ws.close();
  });

  it("returns error event for malformed JSON", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    ws.send("{not valid json");

    const raw = await ws.waitForMessages(1);
    const event = JSON.parse(raw[0]) as WSEvent;
    expect(event.type).toBe("error");
    expect((event.error as { message: string }).message).toMatch(/^Malformed JSON:/);

    ws.close();
  });

  it("returns error event for wrong message type", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    ws.send(JSON.stringify({ type: "unknown" }));

    const raw = await ws.waitForMessages(1);
    const event = JSON.parse(raw[0]) as WSEvent;
    expect(event.type).toBe("error");
    expect((event.error as { message: string }).message).toContain(
      'Expected message type "response.create"',
    );

    ws.close();
  });

  it("records journal entries with method WS", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    ws.send(responseCreateMsg("hello"));

    // Wait for all events to be delivered
    await ws.waitForMessages(9);
    // Small pause to ensure the journal write has completed
    await new Promise((r) => setTimeout(r, 50));

    expect(instance.journal.size).toBe(1);
    const entry = instance.journal.getLast();
    expect(entry!.method).toBe("WS");
    expect(entry!.path).toBe("/v1/responses");
    expect(entry!.response.status).toBe(200);
    expect(entry!.response.fixture).toBe(textFixture);

    ws.close();
  });

  it("handles multiple requests on same connection", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    // Send first request
    ws.send(responseCreateMsg("hello"));

    // Wait for the full text response sequence (at least 9 events)
    const firstBatch = await ws.waitForMessages(9);
    const firstEvents = parseEvents(firstBatch);
    expect(firstEvents[firstEvents.length - 1].type).toBe("response.completed");

    // Send second request on same connection
    ws.send(responseCreateMsg("weather"));

    // Wait for both batches of events total
    // The first 9 are text response, then 7+ for tool call
    const allRaw = await ws.waitForMessages(9 + 7);
    const secondBatch = allRaw.slice(9);
    const secondEvents = parseEvents(secondBatch);

    const secondTypes = secondEvents.map((e) => e.type);
    expect(secondTypes[0]).toBe("response.created");
    expect(secondTypes).toContain("response.function_call_arguments.delta");
    expect(secondTypes[secondTypes.length - 1]).toBe("response.completed");

    ws.close();
  });

  it("concurrent requests don't interleave events", async () => {
    const fixture1: Fixture = {
      match: { userMessage: "concurrent-a" },
      response: { content: "Response A content here" },
      chunkSize: 5,
    };
    const fixture2: Fixture = {
      match: { userMessage: "concurrent-b" },
      response: { content: "Response B content here" },
      chunkSize: 5,
    };
    instance = await createServer([fixture1, fixture2]);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    // Send two requests rapidly without waiting for the first to complete
    ws.send(responseCreateMsg("concurrent-a"));
    ws.send(responseCreateMsg("concurrent-b"));

    // "Response A content here" = 23 chars / chunkSize 5 = 5 deltas
    // Per response: created + in_progress + output_item.added + content_part.added
    //   + 5 deltas + output_text.done + content_part.done + output_item.done + completed = 13
    // Two responses = 26
    const allRaw = await ws.waitForMessages(26);
    const events = parseEvents(allRaw);

    // Find the boundary: both response sequences end with response.completed
    const completedIndices = events
      .map((e, i) => (e.type === "response.completed" ? i : -1))
      .filter((i) => i >= 0);
    expect(completedIndices.length).toBe(2);

    // All events for the first response must come before all events for the second.
    // Verify no interleaving: events 0..completedIndices[0] belong to one response,
    // and events completedIndices[0]+1..completedIndices[1] belong to the other.
    const firstBatch = events.slice(0, completedIndices[0] + 1);
    const secondBatch = events.slice(completedIndices[0] + 1, completedIndices[1] + 1);

    // Each batch should start with response.created and end with response.completed
    expect(firstBatch[0].type).toBe("response.created");
    expect(firstBatch[firstBatch.length - 1].type).toBe("response.completed");
    expect(secondBatch[0].type).toBe("response.created");
    expect(secondBatch[secondBatch.length - 1].type).toBe("response.completed");

    // The deltas in each batch should reconstruct to the correct content (no mixing)
    const firstDeltas = firstBatch
      .filter((e) => e.type === "response.output_text.delta")
      .map((e) => e.delta)
      .join("");
    const secondDeltas = secondBatch
      .filter((e) => e.type === "response.output_text.delta")
      .map((e) => e.delta)
      .join("");

    // One should be "Response A content here" and the other "Response B content here"
    const contents = [firstDeltas, secondDeltas].sort();
    expect(contents).toEqual(["Response A content here", "Response B content here"]);

    ws.close();
  });

  it("multiple tool calls with distinct output_index", async () => {
    const multiToolFixture: Fixture = {
      match: { userMessage: "multi-tool" },
      response: {
        toolCalls: [
          { name: "get_weather", arguments: '{"city":"NYC"}' },
          { name: "get_time", arguments: '{"tz":"EST"}' },
        ],
      },
    };
    instance = await createServer([multiToolFixture]);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    ws.send(responseCreateMsg("multi-tool"));

    // 2 tool calls: response.created + in_progress
    // + (output_item.added + 1 delta + arguments.done + output_item.done) * 2
    // + response.completed = 2 + 8 + 1 = 11 events
    const raw = await ws.waitForMessages(11);
    const events = parseEvents(raw);

    const types = events.map((e) => e.type);
    expect(types[0]).toBe("response.created");
    expect(types[types.length - 1]).toBe("response.completed");

    // Verify both tool calls appear
    const addedItems = events.filter((e) => e.type === "response.output_item.added");
    expect(addedItems.length).toBe(2);
    expect((addedItems[0].item as Record<string, unknown>).name).toBe("get_weather");
    expect((addedItems[1].item as Record<string, unknown>).name).toBe("get_time");

    // Verify output_index values are distinct
    const outputIndices = addedItems.map((e) => e.output_index);
    expect(outputIndices[0]).toBe(0);
    expect(outputIndices[1]).toBe(1);

    // Verify argument deltas for each tool call reconstruct correctly
    const argDoneEvents = events.filter((e) => e.type === "response.function_call_arguments.done");
    expect(argDoneEvents.length).toBe(2);
    expect(argDoneEvents[0].arguments).toBe('{"city":"NYC"}');
    expect(argDoneEvents[1].arguments).toBe('{"tz":"EST"}');

    // Verify output_index on arguments.done events are distinct
    expect(argDoneEvents[0].output_index).toBe(0);
    expect(argDoneEvents[1].output_index).toBe(1);

    ws.close();
  });

  // ── #274: ordered `blocks` must flow through the WS Responses dispatch so the
  //    websocket surface honors tool-first ordering exactly like the HTTP path. ──
  it("honors fixture block order: function_call leads the message item (tool-first)", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    ws.send(responseCreateMsg("ws blocks tool-first"));

    // Collect until response.completed (chunking makes the count variable).
    const maxEvents = 50;
    let events: WSEvent[] = [];
    for (let count = 1; ; count++) {
      if (count > maxEvents) {
        throw new Error(
          `response.completed never arrived within ${maxEvents} events ` +
            `(last event type: ${events[events.length - 1]?.type})`,
        );
      }
      events = parseEvents(await ws.waitForMessages(count));
      if (events[events.length - 1].type === "response.completed") break;
    }

    const fcAdded = events.find(
      (e) =>
        e.type === "response.output_item.added" &&
        (e.item as { type: string })?.type === "function_call",
    );
    const msgAdded = events.find(
      (e) =>
        e.type === "response.output_item.added" && (e.item as { type: string })?.type === "message",
    );
    expect(fcAdded).toBeDefined();
    expect(msgAdded).toBeDefined();
    // Tool-first: the function_call item takes output_index 0, the message 1.
    expect((fcAdded as unknown as { output_index: number }).output_index).toBe(0);
    expect((msgAdded as unknown as { output_index: number }).output_index).toBe(1);

    // The terminal completed.output array must lead with the function_call item.
    const completed = events.find((e) => e.type === "response.completed");
    const output = (completed!.response as { output: Array<{ type: string }> }).output;
    const types = output.map((o) => o.type);
    expect(types.indexOf("function_call")).toBeLessThan(types.indexOf("message"));
    expect(types[0]).toBe("function_call");

    // Content + arguments still stream fully.
    const textDeltas = events
      .filter((e) => e.type === "response.output_text.delta")
      .map((e) => (e as unknown as { delta: string }).delta)
      .join("");
    expect(textDeltas).toBe("Here you go.");
    const argDeltas = events
      .filter((e) => e.type === "response.function_call_arguments.delta")
      .map((e) => (e as unknown as { delta: string }).delta)
      .join("");
    expect(argDeltas).toBe('{"city":"NYC"}');

    ws.close();
  });

  it("rejects WebSocket upgrade on non-responses path", async () => {
    instance = await createServer(allFixtures);

    await expect(connectWebSocket(instance.url, "/v1/chat/completions")).rejects.toThrow(
      "Upgrade failed",
    );
  });

  it("truncateAfterChunks stops stream early, no response.completed event", async () => {
    const truncFixture: Fixture = {
      match: { userMessage: "truncate-ws" },
      response: { content: "ABCDEFGHIJKLMNO" }, // 15 chars, chunkSize 3 => 5 content chunks
      chunkSize: 3,
      latency: 5,
      truncateAfterChunks: 2,
    };
    instance = await createServer([truncFixture]);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    ws.send(responseCreateMsg("truncate-ws"));

    // Wait for the connection to be destroyed
    await ws.waitForClose();

    // Small pause to ensure server-side processing completed
    await new Promise((r) => setTimeout(r, 50));

    // Collect whatever messages were received
    // We should have some events but NOT the response.completed event
    const raw = await ws.waitForMessages(1).catch(() => [] as string[]);
    // If we got messages, verify no response.completed
    if (raw.length > 0) {
      const events = parseEvents(raw);
      const types = events.map((e) => e.type);
      expect(types).not.toContain("response.completed");
    }
  });

  it("truncateAfterChunks records interrupted: true in journal", async () => {
    const truncFixture: Fixture = {
      match: { userMessage: "truncate-journal-ws" },
      response: { content: "ABCDEFGHIJKLMNO" },
      chunkSize: 3,
      latency: 5,
      truncateAfterChunks: 2,
    };
    instance = await createServer([truncFixture]);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    ws.send(responseCreateMsg("truncate-journal-ws"));

    // Wait for the connection to be destroyed
    await ws.waitForClose();

    // Give server time to finalize journal
    await new Promise((r) => setTimeout(r, 50));

    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("truncateAfterChunks");
  });

  it("truncateAfterChunks with toolCalls records interrupted: true in journal", async () => {
    const truncFixture: Fixture = {
      match: { userMessage: "truncate-tool-ws" },
      response: {
        toolCalls: [{ name: "search", arguments: '{"query":"hello world test string"}' }],
      },
      chunkSize: 3,
      latency: 5,
      truncateAfterChunks: 2,
    };
    instance = await createServer([truncFixture]);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    ws.send(responseCreateMsg("truncate-tool-ws"));

    // Wait for the connection to be destroyed
    await ws.waitForClose();

    // Give server time to finalize journal
    await new Promise((r) => setTimeout(r, 50));

    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("truncateAfterChunks");
  });

  it("disconnectAfterMs interrupts stream and records in journal", async () => {
    const fixture: Fixture = {
      match: { userMessage: "disconnect-ws" },
      response: { content: "ABCDEFGHIJKLMNOPQRSTUVWXYZ" },
      chunkSize: 1,
      latency: 20,
      disconnectAfterMs: 30,
    };
    instance = await createServer([fixture]);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    ws.send(responseCreateMsg("disconnect-ws"));

    await ws.waitForClose();
    await new Promise((r) => setTimeout(r, 50));

    const entry = instance.journal.getLast();
    expect(entry).not.toBeNull();
    expect(entry!.response.interrupted).toBe(true);
    expect(entry!.response.interruptReason).toBe("disconnectAfterMs");
  });

  // ── Strict no-match surfaces as an RFC 6455 close(1008, …) frame. The three
  //    WS handlers (ws-responses, ws-gemini-live, ws-realtime) share this path;
  //    ws-responses is the cleanest to assert against. ──
  it("closes with 1008 and a skipped-by-state reason when a sequence-exhausted fixture is replayed (strict)", async () => {
    const seqFixture: Fixture = {
      match: { userMessage: "hello", sequenceIndex: 0 },
      response: { content: "Hi there!" },
    };
    instance = await createServer([seqFixture], { strict: true });

    // First connection consumes the sequenceIndex:0 fixture (count → 1).
    // Collect events until response.completed arrives — the number of
    // output_text.delta events depends on chunking, so no fixed message count.
    const ws1 = await connectWebSocket(instance.url, "/v1/responses");
    ws1.send(responseCreateMsg("hello"));
    // Bounded so a missing terminal event fails with a clear message instead
    // of burning the waitForMessages timeout on an ever-growing count.
    const maxEvents = 50;
    let firstEvents: WSEvent[] = [];
    for (let count = 1; ; count++) {
      if (count > maxEvents) {
        throw new Error(
          `response.completed never arrived within ${maxEvents} events ` +
            `(last event type: ${firstEvents[firstEvents.length - 1]?.type})`,
        );
      }
      firstEvents = parseEvents(await ws1.waitForMessages(count));
      if (firstEvents[firstEvents.length - 1].type === "response.completed") break;
    }
    expect(firstEvents.map((e) => e.type)).toContain("response.output_text.delta");
    ws1.close();

    // Replay: shape still matches but the fixture is skipped by sequence state,
    // so strict mode closes the socket with 1008 + the skipped-by-state reason.
    const ws2 = await connectWebSocket(instance.url, "/v1/responses");
    ws2.send(responseCreateMsg("hello"));
    const close = await ws2.waitForCloseFrame();
    expect(close.code).toBe(1008);
    expect(close.reason).toMatch(SKIPPED_BY_STATE_RE);
  });

  it("streams reasoning events before text via WebSocket", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    ws.send(responseCreateMsg("think"));

    const raw = await ws.waitForMessages(15);
    const events = parseEvents(raw);
    const types = events.map((e) => e.type);

    expect(types).toContain("response.reasoning_summary_text.delta");
    expect(types).toContain("response.output_text.delta");

    const reasoningIdx = types.indexOf("response.reasoning_summary_text.delta");
    const textIdx = types.indexOf("response.output_text.delta");
    expect(reasoningIdx).toBeLessThan(textIdx);
  });
});

// ─── Capability-aware reasoning gating: WebSocket /v1/responses ───────────────

describe("WebSocket /v1/responses reasoning capability gating", () => {
  it("emits reasoning for a reasoning-capable model", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    ws.send(responseCreateMsg("reason-please", "o3-mini"));

    const raw = await ws.waitForMessages(15);
    const events = parseEvents(raw);
    const types = events.map((e) => e.type);

    expect(types).toContain("response.reasoning_summary_text.delta");
    expect(types).toContain("response.output_text.delta");

    ws.close();
  });

  it("emits reasoning (warn-by-default) for a non-reasoning model when strict is off", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    // gpt-4.1 is a known non-reasoning model; strict is off by default, so the
    // reasoning channel is still emitted (a warning is logged at non-silent levels).
    ws.send(responseCreateMsg("reason-please", "gpt-4.1"));

    const raw = await ws.waitForMessages(15);
    const events = parseEvents(raw);
    const types = events.map((e) => e.type);

    expect(types).toContain("response.reasoning_summary_text.delta");
    expect(types).toContain("response.output_text.delta");

    ws.close();
  });

  it("suppresses reasoning for a non-reasoning model when strict is on (upgrade header)", async () => {
    instance = await createServer(allFixtures);
    // Strict resolves from the connection upgrade headers on the WS path; pass
    // X-AIMock-Strict via the upgrade handshake.
    const ws = await connectWebSocket(instance.url, "/v1/responses", {
      "X-AIMock-Strict": "true",
    });

    ws.send(responseCreateMsg("reason-please", "gpt-4.1"));

    // Without reasoning the text response is a shorter sequence; wait for the
    // terminal response.completed rather than a reasoning-inflated count.
    const raw = await ws.waitForMessages(9);
    const events = parseEvents(raw);
    const types = events.map((e) => e.type);

    expect(types).not.toContain("response.reasoning_summary_text.delta");
    expect(types).not.toContain("response.reasoning_summary_text.done");
    // Text emission is unaffected.
    expect(types).toContain("response.output_text.delta");
    expect(types[types.length - 1]).toBe("response.completed");

    ws.close();
  });

  it("still emits reasoning for a reasoning-capable model under strict mode", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses", {
      "X-AIMock-Strict": "true",
    });

    ws.send(responseCreateMsg("reason-please", "o3-mini"));

    const raw = await ws.waitForMessages(15);
    const events = parseEvents(raw);
    const types = events.map((e) => e.type);

    expect(types).toContain("response.reasoning_summary_text.delta");
    expect(types).toContain("response.output_text.delta");

    ws.close();
  });

  it("no-op when the fixture carries no reasoning (non-reasoning model, strict on)", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses", {
      "X-AIMock-Strict": "true",
    });

    // textFixture has no reasoning; gating short-circuits before any model check.
    ws.send(responseCreateMsg("hello", "gpt-4.1"));

    const raw = await ws.waitForMessages(9);
    const events = parseEvents(raw);
    const types = events.map((e) => e.type);

    expect(types).not.toContain("response.reasoning_summary_text.delta");
    expect(types).toContain("response.output_text.delta");
    const deltas = events.filter((e) => e.type === "response.output_text.delta");
    expect(deltas.map((d) => d.delta).join("")).toBe("Hi there!");

    ws.close();
  });

  // ── Tool-only path: reasoning must gate the same as text / content+tool, so
  //    emission is transport-independent (HTTP tool-only already gates+emits). ──

  it("emits reasoning on a tool-only response for a reasoning-capable model", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    ws.send(responseCreateMsg("tool-reason", "o3-mini"));

    const raw = await ws.waitForMessages(12);
    const events = parseEvents(raw);
    const types = events.map((e) => e.type);

    // Reasoning channel is emitted, and the function call is intact.
    expect(types).toContain("response.reasoning_summary_text.delta");
    expect(types).toContain("response.function_call_arguments.delta");
    expect(types).toContain("response.function_call_arguments.done");

    const argDeltas = events.filter((e) => e.type === "response.function_call_arguments.delta");
    expect(argDeltas.map((d) => d.delta).join("")).toBe('{"city":"NYC"}');

    ws.close();
  });

  it("suppresses tool-only reasoning for a non-reasoning model under strict (function call intact)", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses", {
      "X-AIMock-Strict": "true",
    });

    ws.send(responseCreateMsg("tool-reason", "gpt-4.1"));

    const raw = await ws.waitForMessages(7);
    const events = parseEvents(raw);
    const types = events.map((e) => e.type);

    // Reasoning suppressed, but the function call still streams.
    expect(types).not.toContain("response.reasoning_summary_text.delta");
    expect(types).not.toContain("response.reasoning_summary_text.done");
    expect(types).toContain("response.function_call_arguments.delta");
    expect(types).toContain("response.function_call_arguments.done");
    expect(types[types.length - 1]).toBe("response.completed");

    const argDeltas = events.filter((e) => e.type === "response.function_call_arguments.delta");
    expect(argDeltas.map((d) => d.delta).join("")).toBe('{"city":"NYC"}');

    ws.close();
  });

  it("emits tool-only reasoning for a non-reasoning model when strict is off", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");

    ws.send(responseCreateMsg("tool-reason", "gpt-4.1"));

    const raw = await ws.waitForMessages(12);
    const events = parseEvents(raw);
    const types = events.map((e) => e.type);

    expect(types).toContain("response.reasoning_summary_text.delta");
    expect(types).toContain("response.function_call_arguments.delta");
    expect(types).toContain("response.function_call_arguments.done");

    ws.close();
  });
});

// ─── WS reasoning.encrypted_content (microsoft/agent-framework#7233) ─────────
//
// The gate must be honored over the WebSocket Responses transport too — the WS
// dispatch rebuilds the request field-by-field, so `include` / `store` and the
// emitted blob need transport-level coverage (deleting the threading otherwise
// leaves every test green).

describe("WebSocket /v1/responses encrypted reasoning", () => {
  const expectedBlob = (id: string): string =>
    Buffer.from(`aimock-encrypted-reasoning:${id}`).toString("base64");

  function createMsg(userContent: string, extra: Record<string, unknown>): string {
    return JSON.stringify({
      type: "response.create",
      model: "gpt-4.1", // non-strict keeps reasoning for non-reasoning models (see above)
      input: [{ role: "user", content: userContent }],
      ...extra,
    });
  }

  async function collectUntilCompleted(ws: {
    waitForMessages: (n: number) => Promise<string[]>;
  }): Promise<WSEvent[]> {
    const maxEvents = 50;
    let events: WSEvent[] = [];
    for (let count = 1; count <= maxEvents; count++) {
      events = parseEvents(await ws.waitForMessages(count));
      if (events[events.length - 1].type === "response.completed") return events;
    }
    throw new Error(
      `response.completed never arrived within ${maxEvents} events ` +
        `(last: ${events[events.length - 1]?.type})`,
    );
  }

  const reasoningDone = (events: WSEvent[]) =>
    events.find(
      (e) =>
        e.type === "response.output_item.done" &&
        (e.item as { type?: string })?.type === "reasoning",
    )?.item as { id: string; encrypted_content?: string } | undefined;

  it("emits the blob on the done item when opted in via include (content+reasoning)", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");
    ws.send(createMsg("think", { include: ["reasoning.encrypted_content"] }));

    const events = await collectUntilCompleted(ws);
    const done = reasoningDone(events);
    expect(done, "no done reasoning item").toBeDefined();
    expect(done!.encrypted_content).toBe(expectedBlob(done!.id));

    // Also reflected in the terminal completed.output.
    const completed = events.find((e) => e.type === "response.completed");
    const output = (
      completed!.response as { output: { type: string; encrypted_content?: string }[] }
    ).output;
    const outReasoning = output.find((o) => o.type === "reasoning");
    expect(outReasoning!.encrypted_content).toBe(done!.encrypted_content);

    ws.close();
  });

  it("emits the blob for a tool-only reasoning response when opted in", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");
    ws.send(createMsg("tool-reason", { include: ["reasoning.encrypted_content"] }));

    const events = await collectUntilCompleted(ws);
    const done = reasoningDone(events);
    expect(done!.encrypted_content).toBe(expectedBlob(done!.id));

    ws.close();
  });

  // The WS dispatch threads the gate into each streaming builder separately, so
  // the content+toolCalls branch needs its own case — the text and tool-only
  // cases above both stay green if that one call site drops the flag.
  it("emits the blob for a content+toolCalls reasoning response when opted in", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");
    ws.send(createMsg("both-reason", { include: ["reasoning.encrypted_content"] }));

    const events = await collectUntilCompleted(ws);
    const done = reasoningDone(events);
    expect(done, "no done reasoning item").toBeDefined();
    expect(done!.encrypted_content).toBe(expectedBlob(done!.id));

    ws.close();
  });

  it("emits the blob for a stateless request (store:false) without include", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");
    ws.send(createMsg("think", { store: false }));

    const events = await collectUntilCompleted(ws);
    const done = reasoningDone(events);
    expect(done!.encrypted_content).toBe(expectedBlob(done!.id));

    ws.close();
  });

  // --- LEAK direction: every WS gate call site must stay silent ---
  //
  // The positive cases above only prove the blob CAN be emitted; they pass just as
  // well if a call site hardcodes the flag ON, which silently changes the bytes
  // every consumer that never opted in receives. The WS dispatch threads the gate
  // into each streaming builder from a SEPARATE call site, so one negative per
  // branch is required — with only the text negative present, hardcoding the flag
  // on in either the content+toolCalls or the tool-only branch left the entire
  // suite green.
  const wsLeakCases: [string, string][] = [
    ["text (buildTextStreamEvents)", "think"],
    ["tool-only (buildToolCallStreamEvents)", "tool-reason"],
    ["content+toolCalls (buildContentWithToolCallsStreamEvents)", "both-reason"],
  ];

  for (const [label, msg] of wsLeakCases) {
    it(`omits the blob for ${label} when the request does not opt in`, async () => {
      instance = await createServer(allFixtures);
      const ws = await connectWebSocket(instance.url, "/v1/responses");
      ws.send(createMsg(msg, {}));

      const events = await collectUntilCompleted(ws);
      const done = reasoningDone(events);
      expect(done, "no done reasoning item").toBeDefined();
      // Pin genuine key ABSENCE, not merely a falsy value.
      expect(done!).not.toHaveProperty("encrypted_content");

      ws.close();
    });
  }

  // `include` SELECTIVITY. The leak cases above send NO `include` at all, so they
  // pin the predicate's presence/absence but not its selectivity: broadening the
  // gate from `include.includes("reasoning.encrypted_content")` to any non-empty
  // `include` left the whole suite green. `file_search_call.results` is a genuine
  // member of the SDK's `ResponseIncludable` union with nothing to do with
  // reasoning, so a real client sending it must not receive a blob. The WS
  // dispatch reads `include` off the parsed frame itself, so this needs its own
  // transport-level case. No `store` — that is the gate's OTHER branch.
  it("omits the blob for a non-empty include that lacks the reasoning value", async () => {
    instance = await createServer(allFixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");
    ws.send(createMsg("think", { include: ["file_search_call.results"] }));

    const events = await collectUntilCompleted(ws);
    const done = reasoningDone(events);
    expect(done, "no done reasoning item").toBeDefined();
    expect(done!).not.toHaveProperty("encrypted_content");
    // NOWHERE in the frames, which also covers completed.output.
    expect(JSON.stringify(events)).not.toContain("encrypted_content");

    ws.close();
  });

  // A fixture with NO declared `reasoning` summary — the shape a capture from the
  // real stateless agent-framework flow has — must still reach an opted-in WS
  // client with a summary-less reasoning item carrying the blob. Needs a
  // reasoning-CAPABLE model (the shared `createMsg` above deliberately uses
  // gpt-4.1, for which no reasoning item is synthesized at all).
  function createReasoningModelMsg(userContent: string, extra: Record<string, unknown>): string {
    return JSON.stringify({
      type: "response.create",
      model: "gpt-5",
      input: [{ role: "user", content: userContent }],
      ...extra,
    });
  }

  for (const [label, msg] of [
    ["text", "hello"],
    ["tool-only", "weather"],
  ] as [string, string][]) {
    it(`${label} fixture with NO declared summary still carries an empty-summary item + blob`, async () => {
      instance = await createServer(allFixtures);
      const ws = await connectWebSocket(instance.url, "/v1/responses");
      ws.send(createReasoningModelMsg(msg, { include: ["reasoning.encrypted_content"] }));

      const events = await collectUntilCompleted(ws);
      const done = reasoningDone(events) as
        | { id: string; summary: unknown[]; encrypted_content?: string }
        | undefined;
      expect(done, "no done reasoning item").toBeDefined();
      expect(done!.summary).toEqual([]);
      expect(done!.encrypted_content).toBe(expectedBlob(done!.id));
      // No summary parts exist on the item, so no summary events describe them.
      expect(events.some((e) => e.type.startsWith("response.reasoning_summary"))).toBe(false);

      ws.close();
    });

    it(`${label} fixture with NO declared summary emits NO reasoning item when opted out`, async () => {
      instance = await createServer(allFixtures);
      const ws = await connectWebSocket(instance.url, "/v1/responses");
      ws.send(createReasoningModelMsg(msg, {}));

      const events = await collectUntilCompleted(ws);
      expect(reasoningDone(events)).toBeUndefined();

      ws.close();
    });

    // The narrowing, over WS: `store: false` widens the BLOB gate but not the
    // SYNTHESIS gate, so a summary-less fixture still yields no reasoning item.
    // The WS dispatch computes both gates itself, so this needs its own case.
    it(`${label} fixture with NO declared summary synthesizes NOTHING on store:false`, async () => {
      instance = await createServer(allFixtures);
      const ws = await connectWebSocket(instance.url, "/v1/responses");
      ws.send(createReasoningModelMsg(msg, { store: false }));

      const events = await collectUntilCompleted(ws);
      expect(reasoningDone(events)).toBeUndefined();

      ws.close();
    });
  }
});
