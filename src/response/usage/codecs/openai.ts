import type { OpenRouterUsageExtras, ResponseOverrides } from "../../../types.js";
import { estimateTokens } from "../estimate.js";
import { pickUsageMembers, renderUsageDetails } from "../fields.js";

/** The breakdowns as the wire carries them: each with its required count. */
type PromptTokensDetails = NonNullable<OpenRouterUsageExtras["prompt_tokens_details"]>;
type CompletionTokensDetails = NonNullable<OpenRouterUsageExtras["completion_tokens_details"]>;

/** Token aliases shared with the OpenRouter passthrough exclusion. Order is observable. */
export const OPENAI_TOKEN_KEYS = [
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
  "input_tokens",
  "output_tokens",
  "promptTokenCount",
  "candidatesTokenCount",
  "totalTokenCount",
] as const;

/**
 * Cache counters that OpenAI-compatible providers put at the top level of a
 * Chat Completions `usage`, beside the OpenAI fields:
 * - DeepSeek: `prompt_cache_hit_tokens`, `prompt_cache_miss_tokens`
 *   (https://api-docs.deepseek.com/guides/kv_cache)
 * - Together (some models) and Cohere v2: `cached_tokens`
 *   (https://docs.together.ai/docs/inference/chat/prompt-caching)
 * Emitted only when the fixture scripts them, after the breakdowns.
 */
export const CHAT_TOP_LEVEL_CACHE_KEYS: ReadonlySet<string> = new Set([
  "prompt_cache_hit_tokens",
  "prompt_cache_miss_tokens",
  "cached_tokens",
]);

interface ResolvedOpenAIUsage {
  prompt: number;
  completion: number;
  total: number;
  /** The fixture's own breakdowns, emitted as supplied (never invented). */
  promptDetails?: PromptTokensDetails;
  completionDetails?: CompletionTokensDetails;
  /** The fixture's own top-level cache counters, in its order. */
  cacheCounters?: Record<string, number>;
}

/** Preserve definedness, alias precedence and caller text estimation without sanitizing. */
export function resolve(
  overrides: ResponseOverrides | undefined,
  context: { promptText: string; completionText: string },
): ResolvedOpenAIUsage {
  const { promptText, completionText } = context;
  if (overrides?.usage) {
    const u = overrides.usage;
    // A usage override that scripts only cost fields (e.g. `{ cost: 0.5 }`)
    // carries NO token counts. Real providers always report real token usage,
    // so estimate the counts rather than forcing them to 0 — otherwise a
    // cost-scripting fixture is unfaithful (cost present, tokens 0). When the
    // override DOES set any token count we preserve the explicit-or-zero merge
    // behavior, and any explicit token value always wins.
    const hasExplicitTokens = OPENAI_TOKEN_KEYS.some((key) => u[key] !== undefined);
    const fallbackPrompt = hasExplicitTokens ? 0 : estimateTokens(promptText || "x");
    const fallbackCompletion = hasExplicitTokens ? 0 : estimateTokens(completionText || "x");
    const prompt = u.prompt_tokens ?? u.input_tokens ?? u.promptTokenCount ?? fallbackPrompt;
    const completion =
      u.completion_tokens ?? u.output_tokens ?? u.candidatesTokenCount ?? fallbackCompletion;
    const promptDetails = renderUsageDetails(u.prompt_tokens_details, "cached_tokens") as
      | PromptTokensDetails
      | undefined;
    const completionDetails = renderUsageDetails(
      u.completion_tokens_details,
      "reasoning_tokens",
    ) as CompletionTokensDetails | undefined;
    // The fixture loader holds these to numbers.
    const cacheCounters = pickUsageMembers(u, CHAT_TOP_LEVEL_CACHE_KEYS) as Record<string, number>;
    return {
      prompt,
      completion,
      total: u.total_tokens ?? u.totalTokenCount ?? prompt + completion,
      ...(promptDetails ? { promptDetails } : {}),
      ...(completionDetails ? { completionDetails } : {}),
      ...(Object.keys(cacheCounters).length > 0 ? { cacheCounters } : {}),
    };
  }
  const prompt = estimateTokens(promptText || "x");
  const completion = estimateTokens(completionText || "x");
  return {
    prompt,
    completion,
    total: prompt + completion,
  };
}

/**
 * Native field order is identical for final responses and terminal usage
 * chunks. The cache-read and reasoning breakdowns follow the counts, as on
 * OpenAI's wire, and only when the fixture supplied them.
 */
export function render(usage: ResolvedOpenAIUsage): {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: PromptTokensDetails;
  completion_tokens_details?: CompletionTokensDetails;
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
  cached_tokens?: number;
} {
  return {
    prompt_tokens: usage.prompt,
    completion_tokens: usage.completion,
    total_tokens: usage.total,
    ...(usage.promptDetails ? { prompt_tokens_details: usage.promptDetails } : {}),
    ...(usage.completionDetails ? { completion_tokens_details: usage.completionDetails } : {}),
    ...usage.cacheCounters,
  };
}
