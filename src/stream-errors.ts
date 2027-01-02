/**
 * Provider errors sent inside a stream that started with a 200: Anthropic's
 * `overloaded_error` event, OpenAI's `error` and `response.failed`, Gemini's
 * 503 frame, an OpenRouter chunk with `error`. The stream collapsers skip
 * these, so the recorder looks for them here when
 * `policy.recordedStreamErrors` is "keep".
 */
import { extractSSEData, splitSSEEvents, splitSSELines } from "./stream-collapse.js";
import type { RawResponse, RawWireId } from "./types.js";

type StreamEvent = Record<string, unknown>;

/** Wires whose raw events need a string `type` (raw-validation.ts). */
const TYPED_WIRES: ReadonlySet<RawWireId> = new Set(["openai-responses", "anthropic", "cohere"]);

/** Whether `wire` streams AWS event-stream frames, which are not read here. */
function isBinaryWire(wire: RawWireId): boolean {
  return wire === "bedrock-invoke" || wire === "bedrock-converse";
}

function parseEvent(data: string | undefined): StreamEvent | undefined {
  if (data === undefined) return undefined;
  try {
    const event: unknown = JSON.parse(data);
    return event !== null && typeof event === "object" && !Array.isArray(event)
      ? (event as StreamEvent)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a stream event says that the provider failed. */
function isErrorEvent(event: StreamEvent): boolean {
  if (event.error || event.type === "error" || event.type === "response.failed") return true;
  // Cohere ends a failed stream on `message-end` with `delta.error`.
  const delta = event.delta as { error?: unknown } | null | undefined;
  return event.type === "message-end" && Boolean(delta?.error);
}

/** Whether one complete SSE block or NDJSON line of `wire` is a provider error. */
export function isStreamErrorFrame(wire: RawWireId, frame: string): boolean {
  if (isBinaryWire(wire) || !/"error"|"response\.failed"/.test(frame)) return false;
  const event = parseEvent(extractSSEData(splitSSELines(frame)) ?? frame);
  return event !== undefined && isErrorEvent(event);
}

/**
 * A 200 stream with a provider error in it as a raw response, so that replay
 * sends the partial answer and the error as the provider did. Undefined when
 * the stream has no error.
 */
export function rawStreamError(wire: RawWireId, body: string): RawResponse | undefined {
  const ndjson = wire === "ollama" || wire === "ollama-generate";
  const frames = ndjson ? body.split(/\r?\n/) : splitSSEEvents(body);
  if (!frames.some((frame) => isStreamErrorFrame(wire, frame))) return undefined;

  const events: StreamEvent[] = [];
  let done = false;
  for (const frame of frames) {
    const lines = splitSSELines(frame);
    const data = ndjson ? frame : extractSSEData(lines);
    if (data?.trim() === "[DONE]") done = true;
    const event = parseEvent(data);
    if (!event) continue;
    if (TYPED_WIRES.has(wire) && typeof event.type !== "string") {
      // DeepSeek's Anthropic endpoint sends a bare `{"error": ...}`. Replay
      // names each event from its `type`, so the error gets Anthropic's.
      if (isErrorEvent(event)) events.push({ type: "error", ...event });
      continue;
    }
    events.push(event);
  }
  return { raw: { wire, events, ...(wire === "openai-chat" && !done && { done: false }) } };
}
