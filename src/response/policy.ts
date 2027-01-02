import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { AimockPolicy, HandlerDefaults } from "../types.js";
import { hasNoUpstreamPolicy, noteFixtureMiss } from "../upstream-gate.js";

/** Entry points choose whether a failed parse warns or becomes a CLI usage error. */
export function parsePolicyEntry(
  key: string,
  value: unknown,
):
  | { ok: true; key: "requiredHeaders"; value: "off" | "enforce" }
  | { ok: true; key: "toolResultPairing"; value: "off" | "enforce" }
  | { ok: true; key: "cacheControlLimit"; value: "off" | "enforce" }
  | { ok: true; key: "recordedEmbeddings"; value: "first" | "all" }
  | { ok: true; key: "rerankTopN"; value: "off" | "limit" }
  | { ok: true; key: "moderationArrayInput"; value: "joined" | "each" }
  | { ok: true; key: "cohereOutputDimension"; value: "off" | "honor" }
  | { ok: true; key: "cohereReasoning"; value: "text" | "thinking" }
  | { ok: true; key: "ollamaToolCallIds"; value: "off" | "keep" }
  | {
      ok: true;
      key: "authErrors" | "modelCatalog" | "truncatedResponses" | "cohereContentStart";
      value: "legacy" | "native";
    }
  | { ok: true; key: "recordedFinishReason"; value: "off" | "keep" }
  | { ok: true; key: "recordedStreamErrors"; value: "off" | "keep" }
  | { ok: true; key: "developerMessages"; value: "off" | "match" }
  | { ok: true; key: "replayedFunctionCalls"; value: "off" | "keep" }
  | { ok: false; reason: string } {
  if (key === "requiredHeaders" || key === "toolResultPairing" || key === "cacheControlLimit") {
    const normalized = typeof value === "string" ? value.toLowerCase() : undefined;
    if (normalized === "off" || normalized === "enforce") {
      return { ok: true, key, value: normalized };
    }
    return { ok: false, reason: 'expected "off" or "enforce".' };
  }
  if (key === "recordedEmbeddings") {
    const normalized = typeof value === "string" ? value.toLowerCase() : undefined;
    if (normalized === "first" || normalized === "all") {
      return { ok: true, key, value: normalized };
    }
    return { ok: false, reason: 'expected "first" or "all".' };
  }
  if (key === "rerankTopN") {
    const normalized = typeof value === "string" ? value.toLowerCase() : undefined;
    if (normalized === "off" || normalized === "limit") {
      return { ok: true, key, value: normalized };
    }
    return { ok: false, reason: 'expected "off" or "limit".' };
  }
  if (key === "moderationArrayInput") {
    const normalized = typeof value === "string" ? value.toLowerCase() : undefined;
    if (normalized === "joined" || normalized === "each") {
      return { ok: true, key, value: normalized };
    }
    return { ok: false, reason: 'expected "joined" or "each".' };
  }
  if (key === "cohereOutputDimension") {
    const normalized = typeof value === "string" ? value.toLowerCase() : undefined;
    if (normalized === "off" || normalized === "honor") {
      return { ok: true, key, value: normalized };
    }
    return { ok: false, reason: 'expected "off" or "honor".' };
  }
  if (key === "cohereReasoning") {
    const normalized = typeof value === "string" ? value.toLowerCase() : undefined;
    if (normalized === "text" || normalized === "thinking") {
      return { ok: true, key, value: normalized };
    }
    return { ok: false, reason: 'expected "text" or "thinking".' };
  }
  if (key === "ollamaToolCallIds") {
    const normalized = typeof value === "string" ? value.toLowerCase() : undefined;
    if (normalized === "off" || normalized === "keep") {
      return { ok: true, key, value: normalized };
    }
    return { ok: false, reason: 'expected "off" or "keep".' };
  }
  if (
    key === "authErrors" ||
    key === "modelCatalog" ||
    key === "truncatedResponses" ||
    key === "cohereContentStart"
  ) {
    const normalized = typeof value === "string" ? value.toLowerCase() : undefined;
    if (normalized === "legacy" || normalized === "native") {
      return { ok: true, key, value: normalized };
    }
    return { ok: false, reason: 'expected "legacy" or "native".' };
  }
  if (key === "recordedFinishReason" || key === "recordedStreamErrors") {
    const normalized = typeof value === "string" ? value.toLowerCase() : undefined;
    if (normalized === "off" || normalized === "keep") {
      return { ok: true, key, value: normalized };
    }
    return { ok: false, reason: 'expected "off" or "keep".' };
  }
  if (key === "developerMessages") {
    const normalized = typeof value === "string" ? value.toLowerCase() : undefined;
    if (normalized === "off" || normalized === "match") {
      return { ok: true, key, value: normalized };
    }
    return { ok: false, reason: 'expected "off" or "match".' };
  }
  if (key === "replayedFunctionCalls") {
    const normalized = typeof value === "string" ? value.toLowerCase() : undefined;
    if (normalized === "off" || normalized === "keep") {
      return { ok: true, key, value: normalized };
    }
    return { ok: false, reason: 'expected "off" or "keep".' };
  }
  return { ok: false, reason: "unknown policy key." };
}

/** Store one parsed entry without widening either key's value type. */
export function assignPolicyEntry(
  target: AimockPolicy,
  entry: Exclude<ReturnType<typeof parsePolicyEntry>, { ok: false }>,
): void {
  if (entry.key === "requiredHeaders") target.requiredHeaders = entry.value;
  else if (entry.key === "toolResultPairing") target.toolResultPairing = entry.value;
  else if (entry.key === "cacheControlLimit") target.cacheControlLimit = entry.value;
  else if (entry.key === "recordedEmbeddings") target.recordedEmbeddings = entry.value;
  else if (entry.key === "ollamaToolCallIds") target.ollamaToolCallIds = entry.value;
  else if (entry.key === "cohereOutputDimension") target.cohereOutputDimension = entry.value;
  else if (entry.key === "cohereReasoning") target.cohereReasoning = entry.value;
  else if (entry.key === "rerankTopN") target.rerankTopN = entry.value;
  else if (entry.key === "moderationArrayInput") target.moderationArrayInput = entry.value;
  else if (entry.key === "recordedFinishReason") target.recordedFinishReason = entry.value;
  else if (entry.key === "recordedStreamErrors") target.recordedStreamErrors = entry.value;
  else if (entry.key === "developerMessages") target.developerMessages = entry.value;
  else if (entry.key === "replayedFunctionCalls") target.replayedFunctionCalls = entry.value;
  else target[entry.key] = entry.value;
}

/** Parse each programmatic entry independently without changing the caller's object. */
export function parsePolicy(value: unknown, warn: (message: string) => void): AimockPolicy {
  const result: AimockPolicy = {};
  if (value === undefined) return result;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    warn("Ignoring policy: expected an object.");
    return result;
  }
  for (const [key, entry] of Object.entries(value)) {
    const parsed = parsePolicyEntry(key, entry);
    if (parsed.ok) assignPolicyEntry(result, parsed);
    else warn(`Ignoring policy.${key}: ${parsed.reason}`);
  }
  return result;
}

/** A bad header entry does not erase a prior valid entry or other policy keys. */
export function parsePolicyHeader(
  rawHeaders: IncomingHttpHeaders | undefined,
  warn: (message: string) => void,
): AimockPolicy {
  const result: AimockPolicy = {};
  const header = rawHeaders?.["x-aimock-policy"];
  if (header === undefined) return result;
  const text = Array.isArray(header) ? header.join(",") : header;
  for (const rawEntry of text.split(",")) {
    const entry = rawEntry.trim();
    const separator = entry.indexOf("=");
    if (separator < 0) {
      warn(`Ignoring policy entry ${JSON.stringify(entry)}: expected key=value.`);
      continue;
    }
    const key = entry.slice(0, separator);
    const parsed = parsePolicyEntry(key, entry.slice(separator + 1));
    if (parsed.ok) assignPolicyEntry(result, parsed);
    else warn(`Ignoring policy.${key}: ${parsed.reason}`);
  }
  return result;
}

/** Resolve from the direct-handler input, preserving the independent legacy strict bit. */
export function resolvePolicy(
  defaults: Pick<HandlerDefaults, "logger" | "strict" | "policy">,
  rawHeaders?: IncomingHttpHeaders,
  warn: (message: string) => void = (message) => defaults.logger.warn(message),
) {
  const strict = resolveStrictMode(defaults.strict, rawHeaders);
  const server = parsePolicy(defaults.policy, warn);
  const request = parsePolicyHeader(rawHeaders, warn);
  return Object.freeze({
    strict,
    requiredHeaders: request.requiredHeaders ?? server.requiredHeaders ?? "off",
    toolResultPairing: request.toolResultPairing ?? server.toolResultPairing ?? "off",
    cacheControlLimit: request.cacheControlLimit ?? server.cacheControlLimit ?? "off",
    recordedEmbeddings: request.recordedEmbeddings ?? server.recordedEmbeddings ?? "first",
    ollamaToolCallIds: request.ollamaToolCallIds ?? server.ollamaToolCallIds ?? "off",
    cohereOutputDimension: request.cohereOutputDimension ?? server.cohereOutputDimension ?? "off",
    rerankTopN: request.rerankTopN ?? server.rerankTopN ?? "off",
    moderationArrayInput: request.moderationArrayInput ?? server.moderationArrayInput ?? "joined",
    authErrors: request.authErrors ?? server.authErrors ?? "legacy",
    truncatedResponses: request.truncatedResponses ?? server.truncatedResponses ?? "legacy",
    recordedFinishReason: request.recordedFinishReason ?? server.recordedFinishReason ?? "off",
    recordedStreamErrors: request.recordedStreamErrors ?? server.recordedStreamErrors ?? "off",
    modelCatalog: request.modelCatalog ?? server.modelCatalog ?? "legacy",
    developerMessages: request.developerMessages ?? server.developerMessages ?? "off",
    replayedFunctionCalls: request.replayedFunctionCalls ?? server.replayedFunctionCalls ?? "off",
    cohereContentStart: request.cohereContentStart ?? server.cohereContentStart ?? "legacy",
    cohereReasoning: request.cohereReasoning ?? server.cohereReasoning ?? "text",
  });
}

/** Preserve the legacy request strict header grammar and server fallback. */
export function resolveStrictMode(
  serverDefault: boolean | undefined,
  rawHeaders?: IncomingHttpHeaders,
): boolean {
  if (rawHeaders) {
    const header = rawHeaders["x-aimock-strict"];
    const rawVal =
      typeof header === "string" ? header : Array.isArray(header) ? header[0] : undefined;
    if (typeof rawVal === "string") {
      const val = rawVal.trim().toLowerCase();
      if (val === "true" || val === "1") return true;
      if (val === "false" || val === "0") return false;
    }
  }
  return serverDefault ?? false;
}

/** Journal fields retain their existing omitted-versus-overridden shape. */
export function strictOverrideField(
  serverDefault: boolean | undefined,
  rawHeaders?: IncomingHttpHeaders,
): { strictOverride?: boolean } {
  const effective = resolveStrictMode(serverDefault, rawHeaders);
  if (effective !== (serverDefault ?? false)) {
    return { strictOverride: effective };
  }
  return {};
}

/** Named legacy decisions share one header read at the caller's existing site. */
export function resolveRequestDecisions(
  serverDefault: boolean | undefined,
  rawHeaders?: IncomingHttpHeaders,
) {
  const strict = resolveStrictMode(serverDefault, rawHeaders);
  // A fixtures-only inbound key (`upstream: false`) is not strict: its miss
  // takes the "no upstream" path, the answer a server with no upstream
  // configured gives any key. Sites that read `upstream` skip the proxy
  // through upstreamForMiss, which logs the miss; proxyAndRecord and the fal walks refuse it there as not configured, and
  // every other egress is refused by the backstop. The key comes from the
  // server's own auth, never from a caller header.
  const noUpstream = hasNoUpstreamPolicy(rawHeaders);
  return Object.freeze({
    strict,
    fixtureMiss: strict,
    upstream: !strict && !noUpstream,
    reasoningSuppression: strict,
    thinkingRejection: strict,
    // Sampling parameters a model refuses together (sampling-params.ts).
    samplingRejection: strict,
    mcpRecordingStrict: strict,
    strictOverride: strict !== (serverDefault ?? false) ? strict : undefined,
  });
}

/**
 * The proxy decision at a site that reads `upstream` (a fixture miss, a
 * catalog list, a record job's poll): true when the request may go upstream.
 * When a fixtures-only key is all that keeps it from an upstream this site has
 * (`upstreamConfigured`), the refusal is logged here as an `upstream_disabled`
 * denial, as proxyAndRecord logs it on the routes that reach it. Strict mode
 * refuses on its own, so a strict refusal is not a denial.
 */
export function upstreamForMiss(
  req: IncomingMessage,
  decisions: { readonly strict: boolean; readonly upstream: boolean },
  upstreamConfigured: unknown,
): boolean {
  if (decisions.upstream) return true;
  if (!decisions.strict && upstreamConfigured) noteFixtureMiss(req);
  return false;
}
