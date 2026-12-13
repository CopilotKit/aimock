import type { ResponseOverrides } from "../../../types.js";
import { estimateTokens } from "../estimate.js";
import { pickUsageMembers } from "../fields.js";

/**
 * Gemini UsageMetadata as the wire carries it. The three counts are always
 * sent; the rest only when the fixture scripts them, as Gemini omits them
 * (`cachedContentTokenCount` is absent on a cache miss, not 0).
 */
export type GeminiUsage = {
  promptTokenCount: number;
  candidatesTokenCount: number;
  totalTokenCount: number;
  cachedContentTokenCount?: number;
  toolUsePromptTokenCount?: number;
  thoughtsTokenCount?: number;
  promptTokensDetails?: { modality?: string; tokenCount?: number }[];
  cacheTokensDetails?: { modality?: string; tokenCount?: number }[];
  candidatesTokensDetails?: { modality?: string; tokenCount?: number }[];
  toolUsePromptTokensDetails?: { modality?: string; tokenCount?: number }[];
  serviceTier?: string;
  trafficType?: string;
};
type Variant =
  | { kind: "ordinary" }
  | { kind: "applied-misbehavior"; promptText: string; completionText: string };

/**
 * The UsageMetadata members after the three counts, as documented
 * (https://aistudio.google.com/api-reference/generate-content, UsageMetadata;
 * Vertex adds trafficType). `promptTokenCount` already includes the cached
 * tokens; `cachedContentTokenCount` is the cached part of it.
 */
const GEMINI_NATIVE_USAGE_MEMBERS: ReadonlySet<string> = new Set([
  "cachedContentTokenCount",
  "toolUsePromptTokenCount",
  "thoughtsTokenCount",
  "promptTokensDetails",
  "cacheTokensDetails",
  "candidatesTokensDetails",
  "toolUsePromptTokensDetails",
  "serviceTier",
  "trafficType",
]);

/**
 * Gemini and Vertex share native precedence; only the native total overrides
 * the computed one. The computed total is what Gemini's is: prompt, tool-use
 * prompt, thoughts and candidates. The fixture's other native members follow
 * the counts in the fixture's own order, so a usage copied from a real Gemini
 * response replays as it was written.
 */
export function render(
  overrides?: ResponseOverrides,
  variant: Variant = { kind: "ordinary" },
): GeminiUsage {
  if (variant.kind === "applied-misbehavior") {
    const prompt = estimateTokens(variant.promptText || "x");
    const candidates = estimateTokens(variant.completionText || "x");
    return {
      promptTokenCount: prompt,
      candidatesTokenCount: candidates,
      totalTokenCount: prompt + candidates,
    };
  }
  if (!overrides?.usage)
    return { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 };
  const usage = overrides.usage;
  const prompt = usage.promptTokenCount ?? usage.prompt_tokens ?? usage.input_tokens ?? 0;
  const candidates =
    usage.candidatesTokenCount ?? usage.completion_tokens ?? usage.output_tokens ?? 0;
  const thoughts = typeof usage.thoughtsTokenCount === "number" ? usage.thoughtsTokenCount : 0;
  const toolUsePrompt =
    typeof usage.toolUsePromptTokenCount === "number" ? usage.toolUsePromptTokenCount : 0;
  return {
    promptTokenCount: prompt,
    candidatesTokenCount: candidates,
    totalTokenCount: usage.totalTokenCount ?? prompt + toolUsePrompt + thoughts + candidates,
    ...pickUsageMembers(usage, GEMINI_NATIVE_USAGE_MEMBERS),
  };
}
