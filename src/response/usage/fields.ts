import type { ResponseOverrides } from "../../types.js";

type UsageFieldDefinition =
  | { readonly kind: "number" }
  | { readonly kind: "boolean" }
  | { readonly kind: "string" }
  | { readonly kind: "object" | "number-or-object"; readonly numericMembers: readonly string[] }
  | {
      readonly kind: "list";
      readonly numericMembers: readonly string[];
      readonly stringMembers: readonly string[];
    };

/** Gemini's per-modality breakdown: `[{ modality: "TEXT", tokenCount: 12779 }]`. */
const GEMINI_MODALITY_LIST = {
  kind: "list",
  numericMembers: ["tokenCount"],
  stringMembers: ["modality"],
} as const;

/** The Interactions API's per-modality breakdown: `[{ modality: "text", tokens: 12 }]`. */
const INTERACTIONS_MODALITY_LIST = {
  kind: "list",
  numericMembers: ["tokens"],
  stringMembers: ["modality"],
} as const;

/** Shared classification; validation checks only the documented inner members. */
const USAGE_FIELD_DEFINITIONS = {
  cache_creation: {
    kind: "number-or-object",
    numericMembers: ["ephemeral_5m_input_tokens", "ephemeral_1h_input_tokens"],
  },
  cost_details: {
    kind: "object",
    numericMembers: [
      "upstream_inference_cost",
      "upstream_inference_prompt_cost",
      "upstream_inference_completions_cost",
    ],
  },
  prompt_tokens_details: {
    kind: "object",
    numericMembers: ["cached_tokens", "cache_write_tokens", "audio_tokens"],
  },
  completion_tokens_details: { kind: "object", numericMembers: ["reasoning_tokens"] },
  // OpenAI Responses (and xAI on the same wire): the cache-read and reasoning
  // breakdowns. `cache_write_tokens_details` (per-retention write counts) is a
  // nested object of numbers and is kept as one.
  input_tokens_details: {
    kind: "object",
    numericMembers: ["cached_tokens", "cache_write_tokens"],
  },
  output_tokens_details: { kind: "object", numericMembers: ["reasoning_tokens"] },
  is_byok: { kind: "boolean" },
  // Gemini and Vertex UsageMetadata: the per-modality lists, and the two
  // string members (the Gemini API's serviceTier, Vertex's trafficType).
  promptTokensDetails: GEMINI_MODALITY_LIST,
  cacheTokensDetails: GEMINI_MODALITY_LIST,
  candidatesTokensDetails: GEMINI_MODALITY_LIST,
  toolUsePromptTokensDetails: GEMINI_MODALITY_LIST,
  serviceTier: { kind: "string" },
  trafficType: { kind: "string" },
  // Bedrock Converse TokenUsage: cache writes by TTL, `[{ ttl: "1h", inputTokens: 900 }]`.
  cacheDetails: { kind: "list", numericMembers: ["inputTokens"], stringMembers: ["ttl"] },
  // Gemini Interactions API usage: per-modality lists and grounding tool counts.
  input_tokens_by_modality: INTERACTIONS_MODALITY_LIST,
  cached_tokens_by_modality: INTERACTIONS_MODALITY_LIST,
  output_tokens_by_modality: INTERACTIONS_MODALITY_LIST,
  tool_use_tokens_by_modality: INTERACTIONS_MODALITY_LIST,
  grounding_tool_count: { kind: "list", numericMembers: ["count"], stringMembers: ["type"] },
} as const satisfies Readonly<Record<string, UsageFieldDefinition>>;

const NUMERIC_FIELD: UsageFieldDefinition = { kind: "number" };

/** Unknown keys, including prototype names, retain numeric-scalar classification. */
export function getUsageFieldDefinition(key: string): UsageFieldDefinition {
  return Object.hasOwn(USAGE_FIELD_DEFINITIONS, key)
    ? USAGE_FIELD_DEFINITIONS[key as keyof typeof USAGE_FIELD_DEFINITIONS]
    : NUMERIC_FIELD;
}

/** Recording retains finite numbers, including members of recognized usage objects. */
export function sanitizeUsage(raw: unknown): ResponseOverrides["usage"] | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (val === undefined || val === null) continue;
    const definition = getUsageFieldDefinition(key);
    if (definition.kind === "number-or-object" && typeof val === "number") {
      if (Number.isFinite(val)) out[key] = val;
      continue;
    }
    if (definition.kind === "object" || definition.kind === "number-or-object") {
      if (typeof val !== "object" || val === null || Array.isArray(val)) continue;
      const inner: Record<string, unknown> = {};
      for (const [innerKey, innerVal] of Object.entries(val as Record<string, unknown>)) {
        if (key !== "cache_creation" && isPlainObject(innerVal)) {
          // A nested breakdown of counts (OpenAI's
          // input_tokens_details.cache_write_tokens_details) keeps its numbers.
          const nested = finiteNumberMembers(innerVal);
          if (nested) defineOwn(inner, innerKey, nested);
          continue;
        }
        if (typeof innerVal === "number" && Number.isFinite(innerVal)) {
          if (key === "cache_creation") {
            // Cache members parsed from JSON include own names such as __proto__.
            Object.defineProperty(inner, innerKey, {
              value: innerVal,
              enumerable: true,
              configurable: true,
              writable: true,
            });
          } else inner[innerKey] = innerVal;
        }
      }
      if (Object.keys(inner).length > 0) out[key] = inner;
      continue;
    }
    if (definition.kind === "boolean") {
      if (typeof val === "boolean") out[key] = val;
      continue;
    }
    if (definition.kind === "string") {
      if (typeof val === "string") out[key] = val;
      continue;
    }
    if (definition.kind === "list") {
      // A list is kept even when empty: Converse sends `cacheDetails: []` when
      // nothing was written. Each entry keeps its counts and its labels.
      if (Array.isArray(val)) {
        const entries: Record<string, number | string>[] = [];
        for (const entry of val) {
          const kept = listEntry(entry);
          if (kept) entries.push(kept);
        }
        out[key] = entries;
      }
      continue;
    }
    if (typeof val === "number" && Number.isFinite(val)) out[key] = val;
  }
  return Object.keys(out).length > 0 ? (out as ResponseOverrides["usage"]) : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Own data property, so a JSON-parsed `__proto__` name stays a plain key. */
function defineOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/** A usage list entry's finite numbers and strings, or undefined when it has none. */
function listEntry(raw: unknown): Record<string, number | string> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, number | string> = {};
  for (const [key, val] of Object.entries(raw)) {
    if ((typeof val === "number" && Number.isFinite(val)) || typeof val === "string")
      defineOwn(out, key, val);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The finite numeric members of an object, or undefined when it has none. */
function finiteNumberMembers(raw: Record<string, unknown>): Record<string, number> | undefined {
  const out: Record<string, number> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === "number" && Number.isFinite(val)) defineOwn(out, key, val);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The fixture's own values for the named native usage members, in the order the
 * fixture wrote them, for replay. Lists are copied entry by entry so a replay
 * never shares (or reorders) the fixture's arrays.
 */
export function pickUsageMembers(
  raw: Record<string, unknown> | undefined,
  keys: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(raw ?? {})) {
    if (val === undefined || !keys.has(key)) continue;
    defineOwn(
      out,
      key,
      Array.isArray(val) ? val.map((entry) => (isPlainObject(entry) ? { ...entry } : entry)) : val,
    );
  }
  return out;
}

/**
 * A usage breakdown object as the fixture supplied it, for replay: a copy of
 * its members in their order, with the wire's required member defaulted to 0
 * (appended) when absent. Undefined when the fixture did not supply the object.
 */
export function renderUsageDetails(
  raw: unknown,
  required: string,
): Record<string, unknown> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (val !== undefined) defineOwn(out, key, val);
  }
  if (typeof out[required] !== "number") defineOwn(out, required, 0);
  return out;
}
