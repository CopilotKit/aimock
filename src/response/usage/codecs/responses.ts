import type { ResponseOverrides } from "../../../types.js";
import { renderUsageDetails } from "../fields.js";

/**
 * Responses keeps native aliases first and emits all three counts, including
 * absent zeros. The cache and reasoning breakdowns (`input_tokens_details`,
 * `output_tokens_details`) are always emitted, in the wire's order (each after
 * its own count): OpenAI always sends them, and its own `ResponseUsage` type
 * requires them, `input_tokens_details` with `cached_tokens` and
 * `cache_write_tokens`, `output_tokens_details` with `reasoning_tokens`. A
 * client that reads them (AG2 reads `input_tokens_details.cache_write_tokens`)
 * fails on a usage without them.
 *
 * A fixture's own breakdowns are kept as recorded, with the wire's first
 * member defaulted to 0 when absent; a fixture without them is given every
 * required member at 0.
 */
export function render(overrides?: ResponseOverrides): {
  input_tokens: number;
  input_tokens_details: Record<string, unknown>;
  output_tokens: number;
  output_tokens_details: Record<string, unknown>;
  total_tokens: number;
} {
  const usage = overrides?.usage;
  const input = usage?.input_tokens ?? usage?.prompt_tokens ?? 0;
  const output = usage?.output_tokens ?? usage?.completion_tokens ?? 0;
  return {
    input_tokens: input,
    input_tokens_details: renderUsageDetails(usage?.input_tokens_details, "cached_tokens") ?? {
      cached_tokens: 0,
      cache_write_tokens: 0,
    },
    output_tokens: output,
    output_tokens_details: renderUsageDetails(usage?.output_tokens_details, "reasoning_tokens") ?? {
      reasoning_tokens: 0,
    },
    total_tokens: usage?.total_tokens ?? input + output,
  };
}
