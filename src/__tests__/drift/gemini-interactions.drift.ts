/**
 * Google Gemini Interactions API drift tests.
 *
 * Three-way comparison: SDK types x real API x aimock output.
 *
 * The Interactions API is in Beta — shapes may shift as Google
 * iterates on the endpoint.
 */

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { withFaultFixture } from "../helpers/misbehavior-server.js";
import { geminiInteractionsToCompletionRequest } from "../../gemini-interactions.js";
import { estimateRequestPromptTokens } from "../../response/usage/estimate.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { ServerInstance } from "../../server.js";
import { extractShape, triangulate, compareSSESequences, formatDriftReport } from "./schema.js";
import {
  geminiInteractionsResponseShape,
  geminiInteractionsToolCallResponseShape,
  geminiInteractionsStreamEventShapes,
  geminiInteractionsToolCallStreamEventShapes,
} from "./sdk-shapes.js";
import {
  geminiInteractionsNonStreaming,
  geminiInteractionsNonStreamingSteps,
  geminiInteractionsStreaming,
} from "./providers.js";
import { httpPost, parseInteractionsSSE, startDriftServer, stopDriftServer } from "./helpers.js";

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------

let instance: ServerInstance;
const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;

beforeAll(async () => {
  instance = await startDriftServer();
});

afterAll(async () => {
  await stopDriftServer(instance);
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe.skipIf(!GOOGLE_API_KEY)("Gemini Interactions API drift", () => {
  const config = { apiKey: GOOGLE_API_KEY! };

  it("non-streaming text shape matches", async () => {
    const sdkShape = geminiInteractionsResponseShape();

    let realRes;
    try {
      realRes = await geminiInteractionsNonStreaming(config, "Say hello");
    } catch (err) {
      console.warn(
        "Gemini Interactions API unavailable:",
        err instanceof Error ? err.message : String(err),
      );
      return;
    }

    if (
      !realRes.body ||
      (typeof realRes.body === "object" && Object.keys(realRes.body).length === 0)
    ) {
      console.warn("Gemini Interactions non-streaming API returned empty body — skipping");
      return;
    }

    const mockRes = await httpPost(`${instance.url}/v1beta/interactions`, {
      model: "gemini-2.5-flash",
      input: "Say hello",
      stream: false,
    });

    const realShape = extractShape(realRes.body);
    const mockShape = extractShape(JSON.parse(mockRes.body));

    const diffs = triangulate(sdkShape, realShape, mockShape);
    const report = formatDriftReport(
      "Gemini Interactions (non-streaming text)",
      diffs,
      "gemini-interactions",
    );

    expect(
      diffs.filter((d) => d.severity === "critical"),
      report,
    ).toEqual([]);
  });

  it("non-streaming text shape matches (Step[] input)", async () => {
    const sdkShape = geminiInteractionsResponseShape();

    let realRes;
    try {
      realRes = await geminiInteractionsNonStreamingSteps(config, "Say hello");
    } catch (err) {
      console.warn(
        "Gemini Interactions API unavailable:",
        err instanceof Error ? err.message : String(err),
      );
      return;
    }

    if (
      !realRes.body ||
      (typeof realRes.body === "object" && Object.keys(realRes.body).length === 0)
    ) {
      console.warn("Gemini Interactions non-streaming API returned empty body — skipping");
      return;
    }

    const mockRes = await httpPost(`${instance.url}/v1beta/interactions`, {
      model: "gemini-2.5-flash",
      input: [{ type: "user_input", content: [{ type: "text", text: "Say hello" }] }],
      stream: false,
    });

    const realShape = extractShape(realRes.body);
    const mockShape = extractShape(JSON.parse(mockRes.body));

    const diffs = triangulate(sdkShape, realShape, mockShape);
    const report = formatDriftReport(
      "Gemini Interactions (non-streaming text, Step[] input)",
      diffs,
      "gemini-interactions",
    );

    expect(
      diffs.filter((d) => d.severity === "critical"),
      report,
    ).toEqual([]);
  });

  it("streaming text event sequence and shapes match", async () => {
    const sdkEvents = geminiInteractionsStreamEventShapes();

    let realStream;
    try {
      realStream = await geminiInteractionsStreaming(config, "Say hello");
    } catch (err) {
      console.warn(
        "Gemini Interactions API unavailable:",
        err instanceof Error ? err.message : String(err),
      );
      return;
    }

    if (realStream.rawEvents.length === 0) {
      console.warn("Gemini Interactions streaming API returned 200 but no SSE events — skipping");
      return;
    }

    const mockStreamRes = await httpPost(`${instance.url}/v1beta/interactions`, {
      model: "gemini-2.5-flash",
      input: "Say hello",
      stream: true,
    });

    const mockEvents = parseInteractionsSSE(mockStreamRes.body);
    expect(mockEvents.length, "Mock returned no SSE events").toBeGreaterThan(0);

    const mockSSEShapes = mockEvents.map((e) => ({
      type: e.event_type,
      dataShape: extractShape(e.data),
    }));

    const diffs = compareSSESequences(sdkEvents, realStream.events, mockSSEShapes);
    const report = formatDriftReport(
      "Gemini Interactions (streaming text events)",
      diffs,
      "gemini-interactions",
    );

    expect(
      diffs.filter((d) => d.severity === "critical"),
      report,
    ).toEqual([]);
  });

  it("non-streaming tool call shape matches", async () => {
    const sdkShape = geminiInteractionsToolCallResponseShape();

    const tools = [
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

    let realRes;
    try {
      realRes = await geminiInteractionsNonStreaming(config, "Weather in Paris", tools);
    } catch (err) {
      console.warn(
        "Gemini Interactions API unavailable:",
        err instanceof Error ? err.message : String(err),
      );
      return;
    }

    if (
      !realRes.body ||
      (typeof realRes.body === "object" && Object.keys(realRes.body).length === 0)
    ) {
      console.warn(
        "Gemini Interactions non-streaming tool call API returned empty body — skipping",
      );
      return;
    }

    const mockRes = await httpPost(`${instance.url}/v1beta/interactions`, {
      model: "gemini-2.5-flash",
      input: "Weather in Paris",
      stream: false,
      tools,
    });

    const realShape = extractShape(realRes.body);
    const mockShape = extractShape(JSON.parse(mockRes.body));

    const diffs = triangulate(sdkShape, realShape, mockShape);
    const report = formatDriftReport(
      "Gemini Interactions (non-streaming tool call)",
      diffs,
      "gemini-interactions",
    );

    expect(
      diffs.filter((d) => d.severity === "critical"),
      report,
    ).toEqual([]);
  });

  it("streaming tool call event sequence matches", async () => {
    const sdkEvents = geminiInteractionsToolCallStreamEventShapes();

    const tools = [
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

    let realStream;
    try {
      realStream = await geminiInteractionsStreaming(config, "Weather in Paris", tools);
    } catch (err) {
      console.warn(
        "Gemini Interactions API unavailable:",
        err instanceof Error ? err.message : String(err),
      );
      return;
    }

    if (realStream.rawEvents.length === 0) {
      console.warn(
        "Gemini Interactions streaming tool call API returned 200 but no SSE events — skipping",
      );
      return;
    }

    const mockStreamRes = await httpPost(`${instance.url}/v1beta/interactions`, {
      model: "gemini-2.5-flash",
      input: "Weather in Paris",
      stream: true,
      tools,
    });

    const mockEvents = parseInteractionsSSE(mockStreamRes.body);
    expect(mockEvents.length, "Mock returned no SSE events").toBeGreaterThan(0);

    const mockSSEShapes = mockEvents.map((e) => ({
      type: e.event_type,
      dataShape: extractShape(e.data),
    }));

    const diffs = compareSSESequences(sdkEvents, realStream.events, mockSSEShapes);
    const report = formatDriftReport(
      "Gemini Interactions (streaming tool call events)",
      diffs,
      "gemini-interactions",
    );

    expect(
      diffs.filter((d) => d.severity === "critical"),
      report,
    ).toEqual([]);
  });
});

// Full accepted native captures; preserve exact bytes (including SSE framing).
// K5 stream is checked separately as approved modeled/native-unverified behavior.
const incompleteCaptures = [
  {
    name: "K5 object",
    source: "capture-k5-nonstream-20261008T171931Z.json",
    captureSha256: "9428bd886b2e390d0dacacd2b9bc16d758bb6ac5ab973f16353281b62dfe6b57",
    rawSha256: "933c60795a9169b7f7f544dda3c160e73de32b72cfdb52b379f6c42e434c21b5",
    raw: '{"status":"incomplete","usage":{"total_tokens":107,"total_input_tokens":78,"input_tokens_by_modality":[{"modality":"text","tokens":78}],"total_cached_tokens":0,"total_output_tokens":0,"total_tool_use_tokens":0,"total_thought_tokens":29},"created":"2026-10-08T17:19:32Z","updated":"2026-10-08T17:19:32Z","service_tier":"standard","object":"interaction","model":"gemini-2.5-flash"}',
    request: {
      model: "gemini-2.5-flash",
      input:
        "Call weather with city equal to this exact long string: Paris London Tokyo Berlin Rome Madrid Lisbon Vienna Prague Warsaw Oslo Stockholm Helsinki Copenhagen Dublin Edinburgh Amsterdam Brussels Zurich Geneva Athens Istanbul Cairo Nairobi Sydney Melbourne Auckland Toronto Vancouver Seattle Boston Chicago Austin Denver Miami.",
      tools: [
        {
          type: "function",
          name: "weather",
          parameters: {
            type: "object",
            properties: {
              city: {
                type: "string",
              },
            },
            required: ["city"],
          },
        },
      ],
      generation_config: {
        max_output_tokens: 32,
        tool_choice: "any",
      },
      store: false,
      stream: false,
    },
  },
  {
    name: "K9 stream",
    source: "capture-k9-stream-20261008T172003Z.json",
    captureSha256: "30b7c7a5f56ab42c541b4ab6c283e3a636ce55b16b1a110752a1a4a665024e73",
    rawSha256: "64f85ee47d28e2650b462f5963ebb95f82683c3ef083eb1def0a3a60e2d79836",
    raw: 'event: interaction.created\ndata: {"interaction":{"id":"","status":"in_progress","object":"interaction","model":"gemini-2.5-flash"},"event_type":"interaction.created"}\n\nevent: interaction.status_update\ndata: {"interaction_id":"","status":"in_progress","event_type":"interaction.status_update"}\n\nevent: step.start\ndata: {"index":0,"step":{"type":"thought"},"event_type":"step.start"}\n\nevent: step.delta\ndata: {"index":0,"delta":{"content":{"text":"**Analyzing Subset Counts**\\n\\nI\'m currently focused on determining the number of subsets, A, within the set S = {1, 2, ..., 100} that meet certain conditions. I\'ve begun to consider the constraints on these subsets, but haven\'t yet identified what those conditions are. The approach is to explore different criteria that might need to be met.\\n\\n\\n","type":"text"},"type":"thought_summary"},"event_type":"step.delta"}\n\nevent: step.stop\ndata: {"index":0,"event_type":"step.stop"}\n\nevent: interaction.completed\ndata: {"interaction":{"id":"","status":"incomplete","usage":{"total_tokens":69,"total_input_tokens":41,"input_tokens_by_modality":[{"modality":"text","tokens":41}],"total_cached_tokens":0,"total_output_tokens":0,"total_tool_use_tokens":0,"total_thought_tokens":28},"created":"2026-10-08T17:20:06Z","updated":"2026-10-08T17:20:06Z","service_tier":"standard","object":"interaction","model":"gemini-2.5-flash"},"event_type":"interaction.completed"}\n\nevent: done\ndata: [DONE]\n\n',
    request: {
      model: "gemini-2.5-flash",
      input:
        "Count the number of subsets of integers 1 through 100 whose sum is 1700 and whose cardinality is exactly 37. Work carefully before giving the exact final integer.",
      generation_config: {
        max_output_tokens: 32,
        thinking_level: "high",
        thinking_summaries: "auto",
      },
      store: false,
      stream: true,
    },
  },
  {
    name: "K9 object",
    source: "capture-k9-nonstream-20261008T173052Z.json",
    captureSha256: "7324da84963d25e136f5d4f40ca5391a6cf3ced4c60c17445cd6db47aa529f30",
    rawSha256: "4306db9da77a6ee0c006cdecac5d422256e19842aa77b3fd0c34a793f792ccc9",
    raw: '{"status":"incomplete","usage":{"total_tokens":69,"total_input_tokens":41,"input_tokens_by_modality":[{"modality":"text","tokens":41}],"total_cached_tokens":0,"total_output_tokens":0,"total_tool_use_tokens":0,"total_thought_tokens":28},"created":"2026-10-08T17:30:55Z","updated":"2026-10-08T17:30:55Z","service_tier":"standard","steps":[{"signature":"","summary":[{"text":"Here\'s my attempt at summarizing the thought process, tailored for an expert audience:\\n\\n**Analyzing Subset Constraints**\\n\\nOkay, so we\'re starting with the set S, defined as the integers from 1 to 100. That\'s a familiar ground, a classic finite set. The core problem is finding subsets of this set, and not just *any* subset, but subsets that adhere to certain, as-yet-unspecified, conditions. The setup is typical for combinatorics problems, specifically those involving power sets and subset enumeration. The \\"...\\" at the end suggests there\'s a constraint we haven\'t been shown yet. I\'ll need to see that constraint before I can start determining how to count those subsets effectively. It\'s almost guaranteed to involve some clever application of combinatorial principles, generating functions, or perhaps even a recursion. I\'ll be keeping an eye out for potential tricks like the Principle of Inclusion-Exclusion or maybe a clever bijection. Let\'s see what we\'re really dealing with...\\n","type":"text"}],"type":"thought"}],"object":"interaction","model":"gemini-2.5-flash"}',
    request: {
      model: "gemini-2.5-flash",
      input:
        "Count the number of subsets of integers 1 through 100 whose sum is 1700 and whose cardinality is exactly 37. Work carefully before giving the exact final integer.",
      generation_config: {
        max_output_tokens: 32,
        thinking_level: "high",
        thinking_summaries: "auto",
      },
      store: false,
      stream: false,
    },
  },
] as const;

type IncompleteCapture = (typeof incompleteCaptures)[number];
function nativeObject(value: unknown): Record<string, unknown> {
  expect(value).not.toBeNull();
  expect(typeof value).toBe("object");
  expect(Array.isArray(value)).toBe(false);
  return value as Record<string, unknown>;
}

// Read every frame, including terminal framing; never trim away answer/tool steps.
function nativeEvents(raw: string): Record<string, unknown>[] {
  expect(raw.endsWith("\n\n")).toBe(true);
  const frames = raw.split("\n\n");
  expect(frames.pop()).toBe("");
  const events: Record<string, unknown>[] = [];
  let done = false;
  for (const frame of frames) {
    expect(done).toBe(false);
    const lines = frame.split("\n");
    const data = lines.filter((line) => line.startsWith("data: "));
    expect(data).toHaveLength(1);
    const labels = lines.filter((line) => line.startsWith("event: "));
    expect(lines.length).toBe(data.length + labels.length);
    expect(labels.length).toBeLessThanOrEqual(1);
    const payload = data[0].slice(6);
    if (payload === "[DONE]") {
      expect(labels).toEqual(["event: done"]);
      expect(events.at(-1)?.event_type).toBe("interaction.completed");
      done = true;
      continue;
    }
    const event = nativeObject(JSON.parse(payload));
    if (labels.length) expect(labels[0]).toBe(`event: ${String(event.event_type)}`);
    events.push(event);
  }
  return events;
}

function incompleteContract(raw: string, capture: IncompleteCapture) {
  const reasoning = capture.name.startsWith("K9");
  let body: Record<string, unknown>;
  if (capture.request.stream) {
    const events = nativeEvents(raw);
    const sequence = events.map((event) => event.event_type);
    const deltas = events.filter((event) => event.event_type === "step.delta");
    expect(deltas.length).toBeGreaterThan(0);
    // Native status_update is optional transport metadata, not a content step.
    expect(sequence).toEqual(
      sequence.includes("interaction.status_update")
        ? [
            "interaction.created",
            "interaction.status_update",
            "step.start",
            ...deltas.map(() => "step.delta"),
            "step.stop",
            "interaction.completed",
          ]
        : [
            "interaction.created",
            "step.start",
            ...deltas.map(() => "step.delta"),
            "step.stop",
            "interaction.completed",
          ],
    );
    const start = events.find((event) => event.event_type === "step.start")!;
    const stop = events.find((event) => event.event_type === "step.stop")!;
    expect(start.index).toBe(0);
    expect(stop.index).toBe(start.index);
    expect(nativeObject(start.step).type).toBe("thought");
    let text = "";
    for (const delta of deltas) {
      expect(delta.index).toBe(start.index);
      const summary = nativeObject(delta.delta);
      expect(summary.type).toBe("thought_summary");
      const content = nativeObject(summary.content);
      expect(content).toEqual({ type: "text", text: expect.any(String) });
      text += content.text;
    }
    expect(text).not.toBe("");
    body = nativeObject(events.at(-1)!.interaction);
    expect(body.steps ?? []).toEqual([]);
  } else {
    body = nativeObject(JSON.parse(raw));
    const steps = body.steps ?? [];
    expect(Array.isArray(steps)).toBe(true);
    if (reasoning) {
      expect(steps).toHaveLength(1);
      const thought = nativeObject((steps as unknown[])[0]);
      expect(thought).toEqual({
        type: "thought",
        signature: expect.any(String),
        summary: expect.any(Array),
      });
      let text = "";
      for (const value of thought.summary as unknown[]) {
        const summary = nativeObject(value);
        expect(summary).toEqual({ type: "text", text: expect.any(String) });
        text += summary.text;
      }
      expect(text).not.toBe("");
    } else expect(steps).toEqual([]);
  }
  expect(body.status).toBe("incomplete");
  expect(body.output_text).toBeUndefined();
  const usage = nativeObject(body.usage);
  expect(usage.total_output_tokens).toBeGreaterThanOrEqual(0);
  expect(Number.isInteger(usage.total_output_tokens)).toBe(true);
  if (reasoning) {
    expect(usage.total_output_tokens).toBe(0);
    expect(usage.total_thought_tokens).toBeGreaterThan(0);
    expect(usage.total_input_tokens).toBeGreaterThan(0);
    expect(usage.total_tokens).toBe(
      Number(usage.total_input_tokens) + Number(usage.total_thought_tokens),
    );
  }
  return {
    status: body.status,
    // K5 uses estimated billing counts; only K9 requires zero answer tokens.
    outputTokens: reasoning ? usage.total_output_tokens : "estimated",
    content: reasoning ? "thought" : "empty",
  };
}

// Upstream model nondeterminism, NOT an aimock or request defect. Re-sending the
// exact K9 request (max_output_tokens 32) to live gemini-2.5-flash on 2026-10-10
// usually stops inside the thought, but sometimes the model writes one more
// answer token before the cut: 3/47 object and 1/47 stream calls (plus one
// failed local stream test run). No max_output_tokens value from 8 to 128 and no
// thinking_level was reliable (most were worse than 32), so no request change
// makes the trigger reliable. The live NATIVE leg therefore also accepts
// exactly this variant: after the thought step, one trailing model_output step
// with a single text part (1-6 output tokens on the object; in the stream, one
// thought_signature delta closing step 0, then 1-6 text deltas in step 1). The
// variant is validated, then removed, and the rest must pass the unchanged strict
// thought-only contract. Captured references and localhost stay strict.
function stripTrailingAnswer(raw: string, capture: IncompleteCapture): string {
  expect(capture.name.startsWith("K9")).toBe(true);
  if (!capture.request.stream) {
    const body = nativeObject(JSON.parse(raw));
    expect(Array.isArray(body.steps)).toBe(true);
    const steps = body.steps as unknown[];
    expect(steps).toHaveLength(2);
    expect(nativeObject(steps[0]).type).toBe("thought");
    const answer = nativeObject(steps[1]);
    expect(answer).toEqual({
      type: "model_output",
      content: [{ type: "text", text: expect.any(String) }],
    });
    expect((answer.content as { text: string }[])[0].text).not.toBe("");
    const usage = nativeObject(body.usage);
    const answerTokens = usage.total_output_tokens;
    expect(Number.isInteger(answerTokens)).toBe(true);
    expect(answerTokens).toBeGreaterThanOrEqual(1);
    expect(answerTokens).toBeLessThanOrEqual(6);
    // The strict contract then requires total = input + thought on the remainder.
    return JSON.stringify({
      ...body,
      steps: [steps[0]],
      usage: {
        ...usage,
        total_output_tokens: 0,
        total_tokens: Number(usage.total_tokens) - Number(answerTokens),
      },
    });
  }
  const frames = raw.split("\n\n");
  const event = (frame: string | undefined) => {
    expect(typeof frame).toBe("string");
    const lines = String(frame).split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1].startsWith("data: ")).toBe(true);
    const parsed = nativeObject(JSON.parse(lines[1].slice(6)));
    expect(lines[0]).toBe(`event: ${String(parsed.event_type)}`);
    return parsed;
  };
  const start = frames.findIndex((frame) => frame.startsWith("event: step.start\n"));
  expect(start).toBeGreaterThan(-1);
  const answerStart = frames.findIndex(
    (frame, index) => index > start && frame.startsWith("event: step.start\n"),
  );
  expect(answerStart).toBeGreaterThan(start);
  expect(event(frames[answerStart])).toEqual({
    index: 1,
    step: { type: "model_output" },
    event_type: "step.start",
  });
  expect(event(frames[answerStart - 1])).toEqual({ index: 0, event_type: "step.stop" });
  const signature = event(frames[answerStart - 2]);
  expect(signature).toEqual({
    index: 0,
    delta: { type: "thought_signature", signature: expect.any(String) },
    event_type: "step.delta",
  });
  expect(nativeObject(signature.delta).signature).not.toBe("");
  let stop = answerStart + 1;
  while (frames[stop]?.startsWith("event: step.delta\n")) {
    const delta = event(frames[stop]);
    expect(delta).toEqual({
      index: 1,
      delta: { type: "text", text: expect.any(String) },
      event_type: "step.delta",
    });
    expect(nativeObject(delta.delta).text).not.toBe("");
    stop++;
  }
  expect(stop - answerStart - 1).toBeGreaterThanOrEqual(1);
  expect(stop - answerStart - 1).toBeLessThanOrEqual(6);
  expect(event(frames[stop])).toEqual({ index: 1, event_type: "step.stop" });
  // Drop the signature delta and the whole answer step; keep step 0's stop. The
  // strict contract then requires interaction.completed to follow directly.
  return [
    ...frames.slice(0, answerStart - 2),
    frames[answerStart - 1],
    ...frames.slice(stop + 1),
  ].join("\n\n");
}

function hasTrailingAnswer(raw: string, capture: IncompleteCapture): boolean {
  return capture.name.startsWith("K9") && raw.includes('"model_output"');
}

// Upstream model nondeterminism on the live K5 object request: the model sometimes
// writes a tool call that Google cannot parse, and Google answers 400 with code
// "malformed_tool_call" (2/28 live calls on 2026-10-10). The body is exactly
// {"error":{"message":<string>,"code":"malformed_tool_call"}}. Only this native
// outcome is accepted; any other status, code or body shape still fails.
function isMalformedToolCall(status: number, raw: string): boolean {
  if (status !== 400) return false;
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "error") return false;
  const error = (body as { error: unknown }).error;
  if (!error || typeof error !== "object" || Array.isArray(error)) return false;
  const fields = error as Record<string, unknown>;
  return (
    Object.keys(fields).sort().join(",") === "code,message" &&
    fields.code === "malformed_tool_call" &&
    typeof fields.message === "string"
  );
}

// Since 2026-12-01 Google serves gemini-2.5-flash with gemini-3.5-flash-lite (the
// stream's interaction.model says so). That model closes every streamed thought step
// with one thought_signature delta right before step.stop, even when no answer
// follows (8/11 live K9 stream calls on 2026-12-03). The signature is not summary
// text, so the live NATIVE leg validates and drops exactly that one delta. Captured
// references and localhost stay strict.
function stripClosingSignature(raw: string): string {
  const frames = raw.split("\n\n");
  const stop = frames.findIndex((frame) => frame.startsWith("event: step.stop\n"));
  const before = frames[stop - 1];
  if (stop < 1 || !before.startsWith("event: step.delta\n")) return raw;
  const event = nativeObject(JSON.parse(before.split("\ndata: ")[1]));
  if (nativeObject(event.delta).type !== "thought_signature") return raw;
  expect(event).toEqual({
    index: 0,
    delta: { type: "thought_signature", signature: expect.any(String) },
    event_type: "step.delta",
  });
  expect(nativeObject(event.delta).signature).not.toBe("");
  return [...frames.slice(0, stop - 1), ...frames.slice(stop)].join("\n\n");
}

// The other gemini-3.5-flash-lite K9 stream outcome (3/11 live calls on 2026-12-03):
// the model writes no thought summary and starts answering, so the K9 target (a
// thought-only incomplete stream) did not occur. The shape is exactly: thought
// step 0 holding only one thought_signature delta, then model_output step 1 with
// 1-6 text deltas, then interaction.completed with status incomplete, 1-6 output
// tokens and total = input + thought + output. Any other shape still fails.
function isUntriggeredK9Stream(raw: string, capture: IncompleteCapture): boolean {
  if (capture.name !== "K9 stream" || raw.includes('"thought_summary"')) return false;
  if (!raw.includes('"model_output"')) return false;
  const events = nativeEvents(raw).filter(
    (event) => event.event_type !== "interaction.status_update",
  );
  expect(events.map((event) => event.event_type)).toEqual([
    "interaction.created",
    "step.start",
    "step.delta",
    "step.stop",
    "step.start",
    ...events.slice(5, -2).map(() => "step.delta"),
    "step.stop",
    "interaction.completed",
  ]);
  expect(events[1]).toEqual({ index: 0, step: { type: "thought" }, event_type: "step.start" });
  expect(events[2]).toEqual({
    index: 0,
    delta: { type: "thought_signature", signature: expect.any(String) },
    event_type: "step.delta",
  });
  expect(nativeObject(events[2].delta).signature).not.toBe("");
  expect(events[3]).toEqual({ index: 0, event_type: "step.stop" });
  expect(events[4]).toEqual({
    index: 1,
    step: { type: "model_output" },
    event_type: "step.start",
  });
  const answer = events.slice(5, -2);
  expect(answer.length).toBeGreaterThanOrEqual(1);
  expect(answer.length).toBeLessThanOrEqual(6);
  for (const delta of answer) {
    expect(delta).toEqual({
      index: 1,
      delta: { type: "text", text: expect.any(String) },
      event_type: "step.delta",
    });
    expect(nativeObject(delta.delta).text).not.toBe("");
  }
  expect(events.at(-2)).toEqual({ index: 1, event_type: "step.stop" });
  const body = nativeObject(events.at(-1)!.interaction);
  expect(body.status).toBe("incomplete");
  const usage = nativeObject(body.usage);
  for (const field of ["total_input_tokens", "total_thought_tokens", "total_output_tokens"])
    expect(Number.isInteger(usage[field])).toBe(true);
  expect(usage.total_output_tokens).toBeGreaterThanOrEqual(1);
  expect(usage.total_output_tokens).toBeLessThanOrEqual(6);
  expect(usage.total_tokens).toBe(
    Number(usage.total_input_tokens) +
      Number(usage.total_thought_tokens) +
      Number(usage.total_output_tokens),
  );
  return true;
}

async function compareLocalIncomplete(
  capture: IncompleteCapture,
  nativeRaw: string,
  options: { liveNative?: boolean } = {},
) {
  expect(createHash("sha256").update(capture.raw).digest("hex")).toBe(capture.rawSha256);
  const reference = incompleteContract(capture.raw, capture);
  let native =
    options.liveNative && hasTrailingAnswer(nativeRaw, capture)
      ? stripTrailingAnswer(nativeRaw, capture)
      : nativeRaw;
  if (options.liveNative && capture.request.stream) native = stripClosingSignature(native);
  expect(incompleteContract(native, capture)).toEqual(reference);
  const fault = capture.name.startsWith("K5")
    ? { fault: "stop-length-mid-tool", at: 0.5 }
    : { fault: "reasoning-only", reasoning: "Considering options." };
  await withFaultFixture({ faults: [fault] }, async ({ url }) => {
    const response = await fetch(`${url}/v1beta/interactions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...capture.request, input: "weather" }),
      signal: AbortSignal.timeout(5000),
    });
    const raw = await response.text();
    console.log(
      JSON.stringify({ case: capture.name, capture: capture.source, status: response.status, raw }),
    );
    expect(response.status).toBe(200);
    expect(incompleteContract(raw, capture)).toEqual(reference);
  });
}

describe("Gemini Interactions captured incomplete contracts", () => {
  it.each(incompleteCaptures)("$name matches actual localhost response", async (capture) => {
    await compareLocalIncomplete(capture, capture.raw);
  });
});

// Derived metamorphic inputs, NOT new native captures: split the captured text
// without changing its value, and replay those bytes through real local HTTP.
function segmentedThought(capture: IncompleteCapture, invalid?: "answer" | "terminal") {
  const split = (value: unknown) => {
    expect(typeof value).toBe("string");
    const text = String(value);
    const middle = Math.floor(text.length / 2);
    const parts = [text.slice(0, middle), text.slice(middle)];
    expect(parts.join("")).toBe(text);
    return parts.map((text) => ({ type: "text", text }));
  };
  if (!capture.request.stream) {
    const body = nativeObject(JSON.parse(capture.raw));
    const thought = nativeObject((body.steps as unknown[])[0]);
    thought.summary = split(nativeObject((thought.summary as unknown[])[0]).text);
    if (invalid === "answer") body.output_text = "Visible answer";
    if (invalid === "terminal") body.status = "completed";
    return JSON.stringify(body);
  }
  return capture.raw
    .split("\n\n")
    .map((frame) => {
      if (frame.startsWith("event: step.delta\n")) {
        const event = nativeObject(JSON.parse(frame.split("\ndata: ")[1]));
        const delta = nativeObject(event.delta);
        return split(nativeObject(delta.content).text)
          .map(
            (content, index) =>
              `event: step.delta\ndata: ${JSON.stringify({
                ...event,
                delta: {
                  ...delta,
                  type: invalid === "answer" && index === 1 ? "text_delta" : delta.type,
                  content,
                },
              })}`,
          )
          .join("\n\n");
      }
      if (invalid === "terminal" && frame.startsWith("event: interaction.completed\n")) {
        const event = nativeObject(JSON.parse(frame.split("\ndata: ")[1]));
        nativeObject(event.interaction).status = "completed";
        return `event: interaction.completed\ndata: ${JSON.stringify(event)}`;
      }
      return frame;
    })
    .join("\n\n");
}

async function replayDerivedThought(raw: string) {
  const server = createServer((_request, response) => response.end(raw));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing replay port");
    const response = await fetch(`http://127.0.0.1:${address.port}`, {
      signal: AbortSignal.timeout(5000),
    });
    expect(response.status).toBe(200);
    const received = await response.text();
    expect(received).toBe(raw);
    console.log(
      JSON.stringify({
        provenance: "capture-derived segmentation, not native capture",
        raw: received,
      }),
    );
    return received;
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

describe("Gemini Interactions derived segmentation contracts", () => {
  const thoughts = incompleteCaptures.filter((capture) => capture.name.startsWith("K9"));
  it.each(thoughts)("$name accepts equivalent segmentation through HTTP", async (capture) => {
    await compareLocalIncomplete(capture, await replayDerivedThought(segmentedThought(capture)));
  });
  it.each(thoughts)(
    "$name rejects answer and terminal corruption through HTTP",
    async (capture) => {
      for (const invalid of ["answer", "terminal"] as const) {
        const raw = await replayDerivedThought(segmentedThought(capture, invalid));
        await expect(compareLocalIncomplete(capture, raw)).rejects.toThrow();
      }
    },
  );
});

// Same contract on the recurring live-key path, with no retries. Native accepts
// exactly these upstream variants: a K5 HTTP 400 "malformed_tool_call" (see
// isMalformedToolCall), a K9 trailing model_output step (see stripTrailingAnswer),
// a closing thought_signature delta (see stripClosingSignature) and an untriggered
// K9 stream (see isUntriggeredK9Stream). Any other changed trigger is a drift failure.
describe.skipIf(!GOOGLE_API_KEY)("Gemini Interactions live incomplete contracts", () => {
  it.each(incompleteCaptures)("$name matches native and localhost", async (capture) => {
    const response = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": GOOGLE_API_KEY! },
      body: JSON.stringify(capture.request),
      signal: AbortSignal.timeout(45000),
    });
    const raw = await response.text();
    if (capture.name === "K5 object" && isMalformedToolCall(response.status, raw)) {
      // Accepted upstream outcome (see isMalformedToolCall). There is no native
      // body to grade, so localhost is still graded strictly against the capture.
      console.log(JSON.stringify({ case: capture.name, native: "malformed_tool_call", raw }));
      await compareLocalIncomplete(capture, capture.raw);
      return;
    }
    expect(response.status).toBe(200);
    if (isUntriggeredK9Stream(raw, capture)) {
      // Accepted upstream outcome (see isUntriggeredK9Stream): no thought-only
      // stream to grade, so localhost is still graded strictly against the capture.
      console.log(JSON.stringify({ case: capture.name, native: "NOT_TRIGGERED", raw }));
      await compareLocalIncomplete(capture, capture.raw);
      return;
    }
    await compareLocalIncomplete(capture, raw, { liveNative: true });
  });
});

// Real native captures of the accepted upstream variants (2026-10-10, exact
// requests above), plus mutations that must still fail. No key needed.
// live K9 object, 2026-10-10T23:53:30Z, HTTP 200; sha256 dc895d5c6a12707206e838dbaf9da1f875d344c3b85caca75796e36dfd39cdac
const VARIANT_K9_OBJECT =
  '{"status":"incomplete","usage":{"total_tokens":69,"total_input_tokens":41,"input_tokens_by_modality":[{"modality":"text","tokens":41}],"total_cached_tokens":0,"total_output_tokens":2,"total_tool_use_tokens":0,"total_thought_tokens":26},"created":"2026-10-10T23:53:30Z","updated":"2026-10-10T23:53:30Z","service_tier":"standard","steps":[{"signature":"Cm4BaRR9Ez0BCMXapK5r1EUE6Oye4Ioyb5lQZhcsgANa+liaIolbjEBO4Obxg8DhTnA6ywTsDcsNc6/uvl2u96ANGimY20yuRpe9QiSfDfOW/JF9mDabD2R8EPXxmpWxSxwl0HQQkHHyCObgcLb8OQ==","summary":[{"text":"Here\'s my analysis of the problem:\\n\\n**Delving into Subset Cardinality**\\n\\nOkay, so we\'re starting with a foundational set, let\'s call it \'S\'. It\'s defined as the integers from 1 to 100, inclusive – pretty straightforward. The core of this problem, it seems, revolves around the subsets of \'S\'. Specifically, we\'re being asked to determine the count of these subsets, \'A\'. This suggests we\'re probably dealing with combinatorial principles, specifically, counting various combinations and permutations, perhaps. I need to be careful not to make assumptions about constraints; it is a general question, so all subsets are acceptable. I should now focus on establishing the tools and concepts to work with subsets in this way.\\n","type":"text"}],"type":"thought"},{"content":[{"text":"Let $","type":"text"}],"type":"model_output"}],"object":"interaction","model":"gemini-2.5-flash"}';
// live K9 stream, 2026-10-10T23:53Z, HTTP 200; sha256 0b9e5891c95f6284eb44eaf33fe7acf3337a16e7b35c0f4f3902accd343b0c61
const VARIANT_K9_STREAM =
  'event: interaction.created\ndata: {"interaction":{"id":"","status":"in_progress","object":"interaction","model":"gemini-2.5-flash"},"event_type":"interaction.created"}\n\nevent: interaction.status_update\ndata: {"interaction_id":"","status":"in_progress","event_type":"interaction.status_update"}\n\nevent: step.start\ndata: {"index":0,"step":{"type":"thought"},"event_type":"step.start"}\n\nevent: step.delta\ndata: {"index":0,"delta":{"content":{"text":"**Exploring Subset Counting**\\n\\nI\'m currently focused on determining the number of subsets that meet specific criteria within the integer set S = {1, 2, ..., 100}. The initial step involves understanding the basic principles of subset formation and how to systematically approach the counting process.\\n\\n\\n","type":"text"},"type":"thought_summary"},"event_type":"step.delta"}\n\nevent: step.delta\ndata: {"index":0,"delta":{"signature":"CiQBaRR9E9E8wzh56BN4RULYVbPbyzheTnpSQ7DnEuw/4S+UX3MKTwFpFH0T7CuAk95wNS8hxubrIyycIMtUxjWvvirvi17o3te/DUMMT0zGrTMJujtwdtC33qqFSGoBFNdPBcnvViDpx1nWo9ZTKMAf81PbjqgKRAFpFH0TRUWd+gVu7pCGK1mM0xlX9m1bZ2jd2rfjkpc/DcDTSvzL41DbuG8AnVwmPzmNh8HEps2neok1FatG/LceZlBp","type":"thought_signature"},"event_type":"step.delta"}\n\nevent: step.stop\ndata: {"index":0,"event_type":"step.stop"}\n\nevent: step.start\ndata: {"index":1,"step":{"type":"model_output"},"event_type":"step.start"}\n\nevent: step.delta\ndata: {"index":1,"delta":{"text":"Let","type":"text"},"event_type":"step.delta"}\n\nevent: step.stop\ndata: {"index":1,"event_type":"step.stop"}\n\nevent: interaction.completed\ndata: {"interaction":{"id":"","status":"incomplete","usage":{"total_tokens":68,"total_input_tokens":41,"input_tokens_by_modality":[{"modality":"text","tokens":41}],"total_cached_tokens":0,"total_output_tokens":0,"total_tool_use_tokens":0,"total_thought_tokens":27},"created":"2026-10-10T23:53:53Z","updated":"2026-10-10T23:53:53Z","service_tier":"standard","object":"interaction","model":"gemini-2.5-flash"},"event_type":"interaction.completed"}\n\nevent: done\ndata: [DONE]\n\n';
// live K5 object, 2026-10-10T23:52Z, HTTP 400; sha256 47bf2457a5e3a8a653b06bfdb4329f82cf76ce98f02803abd99319627c291aad
const VARIANT_K5_MALFORMED =
  '{"error":{"message":"Model generated invalid JSON syntax and the output could not be parsed. Please retry the request. If the issue persists, include this error message in the retry prompt to instruct the model to produce valid JSON.","code":"malformed_tool_call"}}';
const nativeVariants = {
  k9Object: VARIANT_K9_OBJECT,
  k9Stream: VARIANT_K9_STREAM,
  k5Malformed: VARIANT_K5_MALFORMED,
} as const;
const captureNamed = (name: string) => incompleteCaptures.find((c) => c.name === name)!;

describe("Gemini Interactions native upstream variants", () => {
  it("K9 object accepts the captured trailing model_output step", async () => {
    await compareLocalIncomplete(captureNamed("K9 object"), nativeVariants.k9Object, {
      liveNative: true,
    });
  });
  it("K9 stream accepts the captured trailing model_output step", async () => {
    await compareLocalIncomplete(captureNamed("K9 stream"), nativeVariants.k9Stream, {
      liveNative: true,
    });
  });
  it("K9 variants are rejected outside the live native leg", async () => {
    await expect(
      compareLocalIncomplete(captureNamed("K9 object"), nativeVariants.k9Object),
    ).rejects.toThrow();
    await expect(
      compareLocalIncomplete(captureNamed("K9 stream"), nativeVariants.k9Stream),
    ).rejects.toThrow();
  });
  it("K9 object rejects non-matching trailing answers", async () => {
    const capture = captureNamed("K9 object");
    const base = nativeObject(JSON.parse(nativeVariants.k9Object));
    const [thought, answer] = base.steps as Record<string, unknown>[];
    const usage = nativeObject(base.usage);
    const mutants = [
      { ...base, steps: [thought, answer, answer] },
      { ...base, steps: [answer, thought] },
      { ...base, steps: [thought, { ...answer, type: "function_call" }] },
      { ...base, steps: [thought, { ...answer, content: [] }] },
      { ...base, steps: [thought, { ...answer, extra: 1 }] },
      // Keeps the "model_output" marker so the variant path is taken.
      { ...base, model_output: 1, steps: [thought, { ...answer, type: "function_call" }] },
      { ...base, steps: [thought, { ...answer, content: [{ type: "text", text: "" }] }] },
      {
        ...base,
        steps: [
          thought,
          {
            ...answer,
            content: [...(answer.content as unknown[]), ...(answer.content as unknown[])],
          },
        ],
      },
      { ...base, output_text: "Let $" },
      { ...base, status: "completed" },
      { ...base, usage: { ...usage, total_output_tokens: 7, total_tokens: 74 } },
      { ...base, usage: { ...usage, total_output_tokens: 0, total_tokens: 67 } },
      { ...base, usage: { ...usage, total_tokens: 70 } },
    ];
    for (const mutant of mutants) {
      await expect(
        compareLocalIncomplete(capture, JSON.stringify(mutant), { liveNative: true }),
      ).rejects.toThrow();
    }
  });
  it("K9 stream rejects non-matching trailing answers", async () => {
    const capture = captureNamed("K9 stream");
    const raw = nativeVariants.k9Stream;
    const frames = raw.split("\n\n");
    const at = (prefix: string, from = 0) =>
      frames.findIndex((frame, index) => index >= from && frame.startsWith(prefix));
    const answerStart = at("event: step.start\n", at("event: step.stop\n"));
    const signature = answerStart - 2;
    const answerDelta = answerStart + 1;
    const without = (index: number) => frames.filter((_, i) => i !== index).join("\n\n");
    const mutants = [
      // Missing thought_signature delta, and one with the wrong delta type.
      without(signature),
      raw.replace('"type":"thought_signature"', '"type":"other"'),
      // Answer step with no text delta.
      without(answerDelta),
      // A second model_output step.
      [
        ...frames.slice(0, answerDelta + 2),
        frames[answerStart].replace('"index":1', '"index":2'),
        frames[answerDelta].replace('"index":1', '"index":2'),
        frames[answerDelta + 1].replace('"index":1', '"index":2'),
        ...frames.slice(answerDelta + 2),
      ].join("\n\n"),
      // Wrong answer step type and wrong delta type.
      raw.replace('"step":{"type":"model_output"}', '"step":{"type":"function_call"}'),
      raw.replace('"step":{"type":"model_output"}', '"step":{"type":"model_output","extra":1}'),
      raw.replace('"delta":{"text":"Let","type":"text"}', '"delta":{"text":"","type":"text"}'),
      raw.replace('"delta":{"text":"Let","type":"text"}', '"delta":{"text":"Let","type":"other"}'),
      // Seven answer deltas.
      [
        ...frames.slice(0, answerDelta),
        ...Array.from({ length: 7 }, () => frames[answerDelta]),
        ...frames.slice(answerDelta + 1),
      ].join("\n\n"),
      // Answer surfaced in the terminal interaction.
      raw.replace(
        '"status":"incomplete","usage"',
        '"status":"incomplete","output_text":"Let","usage"',
      ),
    ];
    for (const mutant of mutants) {
      expect(mutant).not.toBe(raw);
      await expect(compareLocalIncomplete(capture, mutant, { liveNative: true })).rejects.toThrow();
    }
  });
  it("K5 accepts only a 400 malformed_tool_call body", () => {
    const raw = nativeVariants.k5Malformed;
    expect(isMalformedToolCall(400, raw)).toBe(true);
    const error = nativeObject(nativeObject(JSON.parse(raw)).error);
    for (const status of [200, 429, 500]) expect(isMalformedToolCall(status, raw)).toBe(false);
    for (const body of [
      { error: { ...error, code: "invalid_request" } },
      { error: { ...error, code: "MALFORMED_TOOL_CALL" } },
      { error: { message: error.message } },
      { error: { ...error, status: "INVALID_ARGUMENT" } },
      { error, steps: [] },
      { error: { ...error, message: 1 } },
    ]) {
      expect(isMalformedToolCall(400, JSON.stringify(body))).toBe(false);
    }
    expect(isMalformedToolCall(400, "not json")).toBe(false);
  });
});

// Retained native attempt: no tool step, NOT_TRIGGERED, never modeled evidence.
const nativeK5StreamAttempt = {
  source: "capture-k5-stream-20261008T171932Z.json",
  captureSha256: "3c0d1a0fb50f320566682938413bf826e6c27c05df190bc2c0985933001178e8",
  rawSha256: "554a520213922a609acafc9d632c43b63a6486b0134ccffc493044a2f34b0e82",
  raw: 'event: interaction.created\ndata: {"interaction":{"id":"","status":"in_progress","object":"interaction","model":"gemini-2.5-flash"},"event_type":"interaction.created"}\n\nevent: interaction.status_update\ndata: {"interaction_id":"","status":"in_progress","event_type":"interaction.status_update"}\n\nevent: interaction.completed\ndata: {"interaction":{"id":"","status":"incomplete","usage":{"total_tokens":107,"total_input_tokens":78,"input_tokens_by_modality":[{"modality":"text","tokens":78}],"total_cached_tokens":0,"total_output_tokens":0,"total_tool_use_tokens":0,"total_thought_tokens":29},"created":"2026-10-08T17:19:32Z","updated":"2026-10-08T17:19:32Z","service_tier":"standard","object":"interaction","model":"gemini-2.5-flash"},"event_type":"interaction.completed"}\n\nevent: done\ndata: [DONE]\n\n',
  request: {
    model: "gemini-2.5-flash",
    input:
      "Call weather with city equal to this exact long string: Paris London Tokyo Berlin Rome Madrid Lisbon Vienna Prague Warsaw Oslo Stockholm Helsinki Copenhagen Dublin Edinburgh Amsterdam Brussels Zurich Geneva Athens Istanbul Cairo Nairobi Sydney Melbourne Auckland Toronto Vancouver Seattle Boston Chicago Austin Denver Miami.",
    tools: [
      {
        type: "function",
        name: "weather",
        parameters: {
          type: "object",
          properties: {
            city: {
              type: "string",
            },
          },
          required: ["city"],
        },
      },
    ],
    generation_config: {
      max_output_tokens: 32,
      tool_choice: "any",
    },
    store: false,
    stream: true,
  },
} as const;

// Validate complete framing/lifecycle before deciding whether a native request
// induced the target. Missing closure, malformed fields or transport failure
// must never become NOT_TRIGGERED. Chunk segmentation is deliberately variable.
// localInputTokens is the prompt estimate aimock reports for the local request;
// passing it marks the stream as aimock-served (local) rather than native.
function modeledK5StreamContract(raw: string, localInputTokens?: number) {
  const local = localInputTokens !== undefined;
  if (!local) expect(raw.endsWith("event: done\ndata: [DONE]\n\n")).toBe(true);
  const events = nativeEvents(raw);
  expect(events[0]?.event_type).toBe("interaction.created");
  // gemini-3.5-flash-lite (served for gemini-2.5-flash since 2026-12-01) sends
  // interaction.created with only object and model: no id and no status (3/3 live
  // K5 stream calls on 2026-12-03). Localhost still must send in_progress.
  const created = nativeObject(events[0].interaction);
  if (local || created.status !== undefined) expect(created.status).toBe("in_progress");
  expect(events.at(-1)?.event_type).toBe("interaction.completed");
  const terminal = nativeObject(events.at(-1)!.interaction);
  expect(["completed", "requires_action", "incomplete"]).toContain(terminal.status);
  if (terminal.output_text !== undefined) expect(typeof terminal.output_text).toBe("string");
  if (terminal.steps !== undefined) {
    expect(Array.isArray(terminal.steps)).toBe(true);
    for (const step of terminal.steps as unknown[]) nativeObject(step);
  }
  const usage = nativeObject(terminal.usage);
  for (const field of ["total_input_tokens", "total_output_tokens", "total_tokens"]) {
    expect(Number.isInteger(usage[field])).toBe(true);
    expect(usage[field]).toBeGreaterThanOrEqual(0);
  }
  let active: { index: number; type: string; text: string; fragments: number } | undefined;
  let nextIndex = 0;
  let cut = false;
  let toolCount = 0;
  let answer = "";
  for (const event of events.slice(1, -1)) {
    if (event.event_type === "interaction.status_update") {
      expect(nextIndex).toBe(0);
      expect(active).toBeUndefined();
      expect(event.status).toBe("in_progress");
      continue;
    }
    if (event.event_type === "step.start") {
      expect(active).toBeUndefined();
      expect(cut).toBe(false);
      expect(event.index).toBe(nextIndex++);
      const step = nativeObject(event.step);
      expect(["thought", "model_output", "function_call"]).toContain(step.type);
      if (step.type === "function_call") {
        expect(typeof step.name).toBe("string");
        expect(step.name).not.toBe("");
        expect(typeof step.id).toBe("string");
        expect(nativeObject(step.arguments)).toEqual({});
        toolCount++;
      }
      active = { index: Number(event.index), type: String(step.type), text: "", fragments: 0 };
    } else if (event.event_type === "step.delta") {
      expect(active).toBeDefined();
      expect(event.index).toBe(active!.index);
      const delta = nativeObject(event.delta);
      active!.fragments++;
      if (active!.type === "function_call") {
        expect(delta.type).toBe("arguments_delta");
        expect(typeof delta.arguments).toBe("string");
        active!.text += delta.arguments;
      } else if (active!.type === "thought") {
        // The same model closes the thought step with a thought_signature delta;
        // in the live K5 stream it is the step's only delta (3/3 calls).
        if (!local && delta.type === "thought_signature") {
          expect(delta).toEqual({ type: "thought_signature", signature: expect.any(String) });
          expect(delta.signature).not.toBe("");
        } else {
          expect(delta.type).toBe("thought_summary");
          const content = nativeObject(delta.content);
          expect(content).toEqual({ type: "text", text: expect.any(String) });
          active!.text += content.text;
        }
      } else {
        expect(delta.type).toBe("text");
        expect(typeof delta.text).toBe("string");
        answer += delta.text;
      }
    } else {
      expect(event.event_type).toBe("step.stop");
      expect(active).toBeDefined();
      expect(event.index).toBe(active!.index);
      expect(active!.fragments).toBeGreaterThan(0);
      if (active!.type === "function_call") {
        try {
          JSON.parse(active!.text);
        } catch {
          cut = true;
        }
        if (local) {
          const complete = JSON.stringify({ city: "Paris" });
          expect(active!.text).toBe(complete.slice(0, Math.floor(complete.length * 0.5)));
          expect(cut).toBe(true);
        }
      }
      active = undefined;
    }
  }
  expect(active).toBeUndefined();
  if (cut) expect(terminal.status).toBe("incomplete");
  if (local) {
    expect(cut).toBe(true);
    expect(toolCount).toBe(1);
    expect(nextIndex).toBe(1);
    expect(answer).toBe("");
    expect(terminal.output_text).toBeUndefined();
    expect(terminal.steps ?? []).toEqual([]);
    expect(usage.total_input_tokens).toBe(localInputTokens);
    expect(usage.total_output_tokens).toBeGreaterThan(0);
    expect(usage.total_tokens).toBe(localInputTokens + Number(usage.total_output_tokens));
  }
  return cut ? "TRIGGERED_MODELED_CONTRACT_MATCH" : "NOT_TRIGGERED";
}

async function checkLocalModeledK5Stream() {
  await withFaultFixture(
    { faults: [{ fault: "stop-length-mid-tool", at: 0.5 }] },
    async ({ url, mock }) => {
      const request = { ...nativeK5StreamAttempt.request, input: "weather" };
      // Since #719 the faulted usage bills the whole request: the user text and
      // the weather tool definition, not "weather" alone (2). Ask the same
      // estimator so this drift contract tracks the wire, not the estimate rule.
      const inputTokens = estimateRequestPromptTokens(
        geminiInteractionsToCompletionRequest(
          // The parsed body, as the server sees it.
          JSON.parse(JSON.stringify(request)) as Parameters<
            typeof geminiInteractionsToCompletionRequest
          >[0],
        ),
      );
      expect(inputTokens).toBeGreaterThan(Math.ceil("weather".length / 4));
      const response = await fetch(`${url}/v1beta/interactions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(5000),
      });
      const raw = await response.text();
      console.log(
        JSON.stringify({
          case: "K5 stream modeled/native-unverified",
          status: response.status,
          raw,
          journal: mock.getRequests(),
        }),
      );
      expect(response.status).toBe(200);
      expect(modeledK5StreamContract(raw, inputTokens)).toBe("TRIGGERED_MODELED_CONTRACT_MATCH");
      expect(mock.getRequests()).toHaveLength(1);
      expect(mock.getRequests()[0].response.misbehavior).toMatchObject({
        applied: true,
        fault: "stop-length-mid-tool",
      });
    },
  );
}

it("modeled K5 stream matches actual localhost response", checkLocalModeledK5Stream);
it("retained native K5 stream is NOT_TRIGGERED, malformed/truncated evidence fails", () => {
  expect(createHash("sha256").update(nativeK5StreamAttempt.raw).digest("hex")).toBe(
    nativeK5StreamAttempt.rawSha256,
  );
  expect(modeledK5StreamContract(nativeK5StreamAttempt.raw)).toBe("NOT_TRIGGERED");
  console.log(
    JSON.stringify({
      case: "K5 stream",
      source: nativeK5StreamAttempt.source,
      disposition: "NOT_TRIGGERED",
    }),
  );
  expect(() => modeledK5StreamContract(nativeK5StreamAttempt.raw.slice(0, -1))).toThrow();
  expect(() =>
    modeledK5StreamContract(
      nativeK5StreamAttempt.raw.replace('"total_tokens":107', '"total_tokens":"bad"'),
    ),
  ).toThrow();
});

// Derived malformed terminal fields exercise the actual capture reader; they
// are not native fault captures or a replacement for the localhost replay.
it.each([
  ["steps numeric", { steps: 123 }],
  ["steps null", { steps: null }],
  ["steps non-object item", { steps: [123] }],
  ["output_text object", { output_text: { bad: true } }],
  ["output_text null", { output_text: null }],
])("modeled K5 reader rejects malformed terminal %s", (_label, fields) => {
  const raw = nativeK5StreamAttempt.raw.replace(
    '"status":"incomplete","usage"',
    `"status":"incomplete",${JSON.stringify(fields).slice(1, -1)},"usage"`,
  );
  expect(() => modeledK5StreamContract(raw)).toThrow();
});
it("modeled K5 reader permits valid native terminal answer fields", () => {
  const raw = nativeK5StreamAttempt.raw.replace(
    '"status":"incomplete","usage"',
    '"status":"incomplete","steps":[],"output_text":"Visible answer","usage"',
  );
  expect(modeledK5StreamContract(raw)).toBe("NOT_TRIGGERED");
});

// One additional request on the existing live-key path: exact retained request,
// max_output_tokens32, 45s including body, no retries. Total new semantic live
// cases = 4 (plus five unchanged ordinary cases); no implicit extra API calls.
describe.skipIf(!GOOGLE_API_KEY)("Gemini Interactions live modeled K5 stream", () => {
  it("records genuine non-triggers and rejects contradictory triggered contracts", async () => {
    await checkLocalModeledK5Stream();
    const response = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": GOOGLE_API_KEY! },
      body: JSON.stringify(nativeK5StreamAttempt.request),
      signal: AbortSignal.timeout(45000),
    });
    const raw = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const disposition = modeledK5StreamContract(raw);
    console.log(
      JSON.stringify({
        case: "K5 stream",
        model: nativeK5StreamAttempt.request.model,
        request: nativeK5StreamAttempt.request,
        disposition,
        raw,
      }),
    );
  });
});

// Live gemini-3.5-flash-lite streams (served for model gemini-2.5-flash) to the exact
// K9 stream and K5 stream requests above, from drift-live-pr run 47214714903 on
// 2026-12-03 (2:14 PM PST). No key needed.
const liteK9StreamSigned =
  'event: interaction.created\ndata: {"interaction":{"object":"interaction","model":"gemini-3.5-flash-lite"},"event_type":"interaction.created"}\n\nevent: interaction.status_update\ndata: {"status":"in_progress","event_type":"interaction.status_update"}\n\nevent: step.start\ndata: {"index":0,"step":{"type":"thought"},"event_type":"step.start"}\n\nevent: step.delta\ndata: {"index":0,"delta":{"content":{"text":"**Analyzing Subset Sums**\\n\\nI\'m currently focused on determining the subsets of the set {1, 2, ..., 100} that meet a specific sum requirement. I\'m exploring various approaches to tackle this problem, considering techniques for efficient subset generation and sum calculation. The challenge lies in optimizing the process, as the number of subsets grows exponentially.\\n\\n\\n","type":"text"},"type":"thought_summary"},"event_type":"step.delta"}\n\nevent: step.delta\ndata: {"index":0,"delta":{"signature":"EqICCp8CAVjVB3vsIYTapojpkRlwY0LIvcd0jj6LBVqc9TKeTRTLLfFucbvvr/fnSDvFncGyiOLJWRnD0dSEP1vY1ciAwBAuDkm98yMCWf5b4VYd1byaTC7KvArRFN6hjcXjnZsrHP+WhmkTtq9yriGcW1ckZyb5t4e5/WgnX1RY4nseDVxIFPgkixkan7idHkCMX1Bf2EkHmXg1WhJT9pmEuLlM8oiemoogveyjsN7Vu9CPE3FbmaCgDmlKoUmsc9fI9u6kygJRP9hp8crObibTO+EBuU0ytRel9pUKYdh5wvgewWCNXASPX3ea/9lVxM6w8Pz5zAvS6ZmzTDvjxvre8kXAtIh9QZSOZfXq4TQRVi8ca/fHWVfkr1d+b0IjRu1m6wY=","type":"thought_signature"},"event_type":"step.delta"}\n\nevent: step.stop\ndata: {"index":0,"event_type":"step.stop"}\n\nevent: interaction.completed\ndata: {"interaction":{"status":"incomplete","usage":{"total_tokens":70,"total_input_tokens":41,"input_tokens_by_modality":[{"modality":"text","tokens":41}],"total_cached_tokens":0,"total_output_tokens":0,"total_tool_use_tokens":0,"total_thought_tokens":29,"initial_input_tokens":41},"created":"2026-12-03T22:14:52Z","updated":"2026-12-03T22:14:52Z","service_tier":"standard","object":"interaction","model":"gemini-3.5-flash-lite"},"event_type":"interaction.completed"}\n\nevent: done\ndata: [DONE]\n\n';
const liteK9StreamAnswered =
  'event: interaction.created\ndata: {"interaction":{"object":"interaction","model":"gemini-3.5-flash-lite"},"event_type":"interaction.created"}\n\nevent: interaction.status_update\ndata: {"status":"in_progress","event_type":"interaction.status_update"}\n\nevent: step.start\ndata: {"index":0,"step":{"type":"thought"},"event_type":"step.start"}\n\nevent: step.delta\ndata: {"index":0,"delta":{"signature":"EpgCCpUCAVjVB3u8RBLdZZu41VHkMhX9k0sy6x3FMyAZnotOLym4E6J/7ytfELXA6nL3s5H47qdjikTrRaOxIUeVKSsDVx3POL9B4EbtmKq9qtq8kZGJl+iHaL1NHQCMflY1Kci2FjGWyyE19fNF/OWzWSVh4+D8sWjk8nwXpzCt8WxZkxq9jeEYNWlPeLJDlr+tmZ5Y4iNP4LEJ3d43FkggidjOktYACpRHuIxoL9CHnXasyADx5CLphlMFy/HkrkZvOdoDn2EektNhKtfdfCuJri5qtA5WhG2ixicUKny1r6cAxy3yJuqXPXRGHGa/cb0rKT9nPTG2u7XHia6JCIuGWcBxPI/K73w0CuXSIafgWSwMv7hfPqPTOA==","type":"thought_signature"},"event_type":"step.delta"}\n\nevent: step.stop\ndata: {"index":0,"event_type":"step.stop"}\n\nevent: step.start\ndata: {"index":1,"step":{"type":"model_output"},"event_type":"step.start"}\n\nevent: step.delta\ndata: {"index":1,"delta":{"text":"To find","type":"text"},"event_type":"step.delta"}\n\nevent: step.stop\ndata: {"index":1,"event_type":"step.stop"}\n\nevent: interaction.completed\ndata: {"interaction":{"status":"incomplete","usage":{"total_tokens":69,"total_input_tokens":41,"input_tokens_by_modality":[{"modality":"text","tokens":41}],"total_cached_tokens":0,"total_output_tokens":2,"total_tool_use_tokens":0,"total_thought_tokens":26,"initial_input_tokens":41},"created":"2026-12-03T22:14:52Z","updated":"2026-12-03T22:14:52Z","service_tier":"standard","object":"interaction","model":"gemini-3.5-flash-lite"},"event_type":"interaction.completed"}\n\nevent: done\ndata: [DONE]\n\n';
const liteK5Stream =
  'event: interaction.created\ndata: {"interaction":{"object":"interaction","model":"gemini-3.5-flash-lite"},"event_type":"interaction.created"}\n\nevent: interaction.status_update\ndata: {"status":"in_progress","event_type":"interaction.status_update"}\n\nevent: step.start\ndata: {"index":0,"step":{"type":"thought"},"event_type":"step.start"}\n\nevent: step.delta\ndata: {"index":0,"delta":{"signature":"EqYBCqMBAVjVB3vlK8rYwNV/bQsfe44Qkn96QxTNRGirOxphYVtalwFrOoBrW1K2ywrPiHLIEhPAeY6WOM1SvjHgZ62tvyJtL0KL+Ia8e5zURxaTDpm2rZ9YiAaUZTqLLdKoeG71INldYoJMj9ZS9YR5SjALgEnSvEy74gBrP2MZpQijRw61In74i3UzNf11vohxmJtiJUZ6tZDoqadWS4XqUlV8fIp7wA==","type":"thought_signature"},"event_type":"step.delta"}\n\nevent: step.stop\ndata: {"index":0,"event_type":"step.stop"}\n\nevent: interaction.completed\ndata: {"interaction":{"status":"incomplete","usage":{"total_tokens":106,"total_input_tokens":78,"input_tokens_by_modality":[{"modality":"text","tokens":78}],"total_cached_tokens":0,"total_output_tokens":28,"total_tool_use_tokens":0,"total_thought_tokens":0,"initial_input_tokens":78},"created":"2026-12-03T22:14:54Z","updated":"2026-12-03T22:14:54Z","service_tier":"standard","object":"interaction","model":"gemini-3.5-flash-lite"},"event_type":"interaction.completed"}\n\nevent: done\ndata: [DONE]\n\n';

describe("Gemini Interactions gemini-3.5-flash-lite native variants", () => {
  it("pins the captured bytes", () => {
    const sha = (raw: string) => createHash("sha256").update(raw).digest("hex");
    expect(sha(liteK9StreamSigned)).toBe(
      "b1be2844f284a2e261443de9820387572bbf24903736ed973616fce171af2e40",
    );
    expect(sha(liteK9StreamAnswered)).toBe(
      "f8fa709a9bde97f908fd5883b26344d7e9dfcfd1bb639002297c54291510d320",
    );
    expect(sha(liteK5Stream)).toBe(
      "7300f1ed36c47848fc22dee199ec9d8e8a11dfd5ab91ffd17236f1d079421610",
    );
  });
  it("K9 stream accepts a closing thought_signature delta on the live native leg only", async () => {
    const capture = captureNamed("K9 stream");
    await compareLocalIncomplete(capture, liteK9StreamSigned, { liveNative: true });
    await expect(compareLocalIncomplete(capture, liteK9StreamSigned)).rejects.toThrow();
    const unsigned = liteK9StreamSigned.replace(/"signature":"[^"]+"/, '"signature":""');
    expect(unsigned).not.toBe(liteK9StreamSigned);
    await expect(compareLocalIncomplete(capture, unsigned, { liveNative: true })).rejects.toThrow();
  });
  it("K9 stream classifies a summary-less answer as untriggered and nothing else", () => {
    const capture = captureNamed("K9 stream");
    expect(isUntriggeredK9Stream(liteK9StreamAnswered, capture)).toBe(true);
    expect(isUntriggeredK9Stream(liteK9StreamSigned, capture)).toBe(false);
    expect(isUntriggeredK9Stream(liteK9StreamAnswered, captureNamed("K9 object"))).toBe(false);
    const completed = liteK9StreamAnswered.replace('"status":"incomplete"', '"status":"completed"');
    expect(completed).not.toBe(liteK9StreamAnswered);
    expect(() => isUntriggeredK9Stream(completed, capture)).toThrow();
    const miscounted = liteK9StreamAnswered.replace('"total_tokens":69', '"total_tokens":70');
    expect(miscounted).not.toBe(liteK9StreamAnswered);
    expect(() => isUntriggeredK9Stream(miscounted, capture)).toThrow();
  });
  it("K5 stream with a created event lacking status and a signature-only thought is NOT_TRIGGERED", () => {
    expect(modeledK5StreamContract(liteK5Stream)).toBe("NOT_TRIGGERED");
    const wrongStatus = liteK5Stream.replace(
      '"interaction":{"object":"interaction"',
      '"interaction":{"status":"completed","object":"interaction"',
    );
    expect(wrongStatus).not.toBe(liteK5Stream);
    expect(() => modeledK5StreamContract(wrongStatus)).toThrow();
    const unsigned = liteK5Stream.replace(/"signature":"[^"]+"/, '"signature":""');
    expect(unsigned).not.toBe(liteK5Stream);
    expect(() => modeledK5StreamContract(unsigned)).toThrow();
  });
});
