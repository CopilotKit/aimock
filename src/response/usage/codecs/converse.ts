import type { ResponseOverrides } from "../../../types.js";

/** One TTL's cache writes, as Converse reports them. */
export type ConverseCacheDetail = { ttl?: string; inputTokens?: number; [key: string]: unknown };

/**
 * Bedrock Converse TokenUsage as the wire carries it
 * (https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_TokenUsage.html).
 * The three counts are always sent; the cache members only when the fixture
 * scripts them.
 */
export type ConverseUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
  cacheDetails?: ConverseCacheDetail[];
};

/** Longer TTLs first, as Converse sorts cacheDetails ("1h before 5m"). */
const TTL_ORDER: Readonly<Record<string, number>> = { "1h": 0, "5m": 1 };

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Converse computes its total; applied estimates remain caller-owned.
 *
 * With prompt caching, Converse's `inputTokens` counts only the input that was
 * neither read from nor written to the cache, so the total is
 * `inputTokens + cacheReadInputTokens + cacheWriteInputTokens + outputTokens`
 * (AWS: "total input tokens = inputTokens + cacheReadInputTokens +
 * cacheWriteInputTokens"). A fixture's own native `totalTokens` wins.
 */
export function render(
  overrides?: ResponseOverrides,
  estimates?: { input: number; output: number },
): ConverseUsage {
  const usage = overrides?.usage;
  const inputTokens =
    estimates?.input ??
    finite(usage?.inputTokens) ??
    usage?.input_tokens ??
    usage?.prompt_tokens ??
    0;
  const outputTokens =
    estimates?.output ??
    finite(usage?.outputTokens) ??
    usage?.output_tokens ??
    usage?.completion_tokens ??
    0;
  if (estimates) return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
  const cacheRead = finite(usage?.cacheReadInputTokens);
  const cacheWrite = finite(usage?.cacheWriteInputTokens);
  const scriptedDetails: unknown = usage?.cacheDetails;
  const cacheDetails = Array.isArray(scriptedDetails)
    ? (scriptedDetails as unknown[])
        .filter(
          (entry): entry is ConverseCacheDetail => typeof entry === "object" && entry !== null,
        )
        .map((entry) => ({ ...entry }))
        .sort((a, b) => ttlRank(a.ttl) - ttlRank(b.ttl))
    : undefined;
  return {
    inputTokens,
    outputTokens,
    totalTokens:
      finite(usage?.totalTokens) ??
      inputTokens + (cacheRead ?? 0) + (cacheWrite ?? 0) + outputTokens,
    ...(cacheRead !== undefined ? { cacheReadInputTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteInputTokens: cacheWrite } : {}),
    ...(cacheDetails ? { cacheDetails } : {}),
  };
}

function ttlRank(ttl: unknown): number {
  return typeof ttl === "string" && Object.hasOwn(TTL_ORDER, ttl) ? TTL_ORDER[ttl] : 2;
}
