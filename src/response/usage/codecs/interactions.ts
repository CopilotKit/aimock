import type { ResponseOverrides } from "../../../types.js";
import { pickUsageMembers } from "../fields.js";

type InteractionsUsage = {
  total_input_tokens: number;
  total_output_tokens: number;
  total_tokens: number;
  [member: string]: unknown;
};
type InteractionsThoughtUsage = InteractionsUsage & { total_thought_tokens: number };

/**
 * The Interactions API usage members past the three counts, as documented
 * (https://aistudio.google.com/api-reference/interactions, Usage). Emitted only
 * when the fixture scripts them, in the fixture's order: a cache miss carries no
 * `total_cached_tokens`.
 */
const INTERACTIONS_NATIVE_USAGE_MEMBERS: ReadonlySet<string> = new Set([
  "initial_input_tokens",
  "input_tokens_by_modality",
  "total_cached_tokens",
  "cached_tokens_by_modality",
  "output_tokens_by_modality",
  "total_tool_use_tokens",
  "tool_use_tokens_by_modality",
  "total_thought_tokens",
  "grounding_tool_count",
]);

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function render(overrides?: ResponseOverrides, variant?: "ordinary"): InteractionsUsage;
export function render(
  overrides: ResponseOverrides | undefined,
  variant: "applied-reasoning-only",
): InteractionsThoughtUsage;
/**
 * Interactions prefers its own native counts, then input/output aliases and its
 * snake-case total, then Gemini aliases.
 */
export function render(
  overrides?: ResponseOverrides,
  variant: "ordinary" | "applied-reasoning-only" = "ordinary",
): InteractionsUsage | InteractionsThoughtUsage {
  const scripted = overrides?.usage;
  const input =
    finite(scripted?.total_input_tokens) ??
    scripted?.input_tokens ??
    scripted?.prompt_tokens ??
    scripted?.promptTokenCount ??
    0;
  const output =
    finite(scripted?.total_output_tokens) ??
    scripted?.output_tokens ??
    scripted?.completion_tokens ??
    scripted?.candidatesTokenCount ??
    0;
  // The total counts the prompt, the answer, and the thought and tool-use tokens.
  const internal =
    (finite(scripted?.total_thought_tokens) ?? 0) + (finite(scripted?.total_tool_use_tokens) ?? 0);
  const usage: InteractionsUsage = {
    total_input_tokens: input,
    total_output_tokens: output,
    total_tokens: scripted?.total_tokens ?? scripted?.totalTokenCount ?? input + output + internal,
    ...pickUsageMembers(scripted, INTERACTIONS_NATIVE_USAGE_MEMBERS),
  };
  if (variant === "applied-reasoning-only")
    return {
      ...usage,
      total_output_tokens: 0,
      total_thought_tokens: overrides?.usage?.completion_tokens ?? 0,
    };
  return usage;
}
