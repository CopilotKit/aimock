/** Caller defaults stay with the wire; unknown native reasons pass through unchanged. */
export function mapAnthropicFinish(finishReason: string): string {
  if (finishReason === "stop") return "end_turn";
  if (finishReason === "tool_calls") return "tool_use";
  if (finishReason === "length") return "max_tokens";
  return finishReason;
}

/** Responses status has its own table; caller defaults remain outside the mapper. */
export function mapResponsesFinish(finishReason: string): string {
  if (finishReason === "stop") return "completed";
  if (finishReason === "tool_calls") return "completed";
  if (finishReason === "length") return "incomplete";
  if (finishReason === "content_filter") return "failed";
  return finishReason;
}

/** Gemini and Vertex keep their distinct native finish reasons and caller defaults. */
export function mapGeminiFinish(finishReason: string): string {
  if (finishReason === "stop") return "STOP";
  if (finishReason === "tool_calls") return "FUNCTION_CALL";
  if (finishReason === "length") return "MAX_TOKENS";
  if (finishReason === "content_filter") return "SAFETY";
  return finishReason;
}

/** Cohere has its own native finish table; callers retain their falsy defaults. */
export function mapCohereFinish(finishReason: string): string {
  if (finishReason === "stop") return "COMPLETE";
  if (finishReason === "tool_calls") return "TOOL_CALL";
  if (finishReason === "length") return "MAX_TOKENS";
  return finishReason;
}

/** Where each wire puts its finish reason, in a reply's JSON body or in one of its stream events. */
interface FinishCarrier {
  /** Chat Completions and its relatives. */
  choices?: { finish_reason?: unknown }[];
  /** Gemini and Vertex AI. */
  candidates?: { finishReason?: unknown }[];
  /** Anthropic, and Claude on Bedrock InvokeModel. */
  stop_reason?: unknown;
  /** Bedrock Converse. */
  stopReason?: unknown;
  messageStop?: { stopReason?: unknown };
  /** Cohere. */
  finish_reason?: unknown;
  /** Anthropic `message_delta` and Cohere `message-end` events. */
  delta?: { stop_reason?: unknown; finish_reason?: unknown };
  /** OpenAI Responses; its stream has the body in the `response` of the last event. */
  incomplete_details?: { reason?: unknown } | null;
  response?: { incomplete_details?: { reason?: unknown } | null };
}

/** The native words which the mappers above write for `length`, and OpenAI Responses' own. */
const CUT_OFF: ReadonlySet<unknown> = new Set([
  "length",
  "max_tokens",
  "MAX_TOKENS",
  "max_output_tokens",
]);

/**
 * @internal The `finishReason` to record for a reply: `"length"` when the provider says its token
 * limit cut the reply off. Other reasons are not recorded. `previous` is the result for the stream
 * events before this one.
 */
export function captureFinishReason(observation: unknown, previous?: "length") {
  if (previous || observation === null || typeof observation !== "object") return previous;
  const from = observation as FinishCarrier;
  const reasons = [
    from.choices?.[0]?.finish_reason,
    from.candidates?.[0]?.finishReason,
    from.stop_reason,
    from.stopReason,
    from.messageStop?.stopReason,
    from.finish_reason,
    from.delta?.stop_reason,
    from.delta?.finish_reason,
    (from.incomplete_details ?? from.response?.incomplete_details)?.reason,
  ];
  return reasons.some((reason) => CUT_OFF.has(reason)) ? "length" : undefined;
}
