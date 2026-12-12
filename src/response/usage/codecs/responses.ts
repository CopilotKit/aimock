import type { ResponseOverrides } from "../../../types.js";
import { renderUsageDetails } from "../fields.js";

/**
 * Responses keeps native aliases first and emits all three counts, including
 * absent zeros. The cache-read and reasoning breakdowns
 * (`input_tokens_details`, `output_tokens_details`) are emitted when the
 * fixture supplies them, as recorded, in the wire's order: each after its own
 * count. A fixture without them keeps its exact bytes.
 */
export function render(overrides?: ResponseOverrides): {
  input_tokens: number;
  input_tokens_details?: Record<string, unknown>;
  output_tokens: number;
  output_tokens_details?: Record<string, unknown>;
  total_tokens: number;
} {
  if (!overrides?.usage) return { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  const input = overrides.usage.input_tokens ?? overrides.usage.prompt_tokens ?? 0;
  const output = overrides.usage.output_tokens ?? overrides.usage.completion_tokens ?? 0;
  const inputDetails = renderUsageDetails(overrides.usage.input_tokens_details, "cached_tokens");
  const outputDetails = renderUsageDetails(
    overrides.usage.output_tokens_details,
    "reasoning_tokens",
  );
  return {
    input_tokens: input,
    ...(inputDetails ? { input_tokens_details: inputDetails } : {}),
    output_tokens: output,
    ...(outputDetails ? { output_tokens_details: outputDetails } : {}),
    total_tokens: overrides.usage.total_tokens ?? input + output,
  };
}
