import type { ResponseOverrides } from "../../types.js";
import { estimateRequestPromptTokens, type PromptSource } from "./estimate.js";

/**
 * The usage a reply reports when its fixture scripts none, on wires whose real API always reports
 * what the request cost (Anthropic Messages, Bedrock InvokeModel): input tokens estimated from the
 * whole request (system, messages, tool calls and results, tool definitions), output tokens from
 * the served output, 4 characters a token, as aimock estimates Chat Completions. The counts go in
 * as the fixture's own `usage`, so the reply carries every field the real API carries, where it
 * carries it: cache counts at 0 (aimock models no prompt cache, so it never reports a cache hit),
 * and `message_delta` repeating `input_tokens`. A fixture's own `usage` always wins.
 */
export function withEstimatedUsage(
  overrides: ResponseOverrides,
  request: PromptSource,
  servedOutputChars: number,
): ResponseOverrides {
  // `usage: null` scripts no count either.
  if (overrides.usage !== undefined && overrides.usage !== null) return overrides;
  return {
    ...overrides,
    usage: {
      input_tokens: estimateRequestPromptTokens(request),
      output_tokens: Math.max(1, Math.ceil(servedOutputChars / 4)),
    },
  };
}
