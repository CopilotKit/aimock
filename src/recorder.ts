import * as http from "node:http";
import * as https from "node:https";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type {
  AimockPolicy,
  ChatCompletionRequest,
  EmbeddingResponse,
  Fixture,
  FixtureMatch,
  FixtureResponse,
  RawWireId,
  ResponsesToolsMode,
  RecordConfig,
  RecordedTimings,
  RecordProviderKey,
  ResponseOverrides,
  ToolCall,
} from "./types.js";
import { getLastMessageByRole, getTextContent, currentTurnHasToolResult } from "./router.js";
import { normalizeModelName } from "./model-utils.js";
import { computeRequestHash, systemPromptHash, toolDefinitionsHash } from "./request-hash.js";
import type { Logger } from "./logger.js";
import {
  collapseStreamingResponseWithResponsesTools,
  capturedRedactedData,
  collapseResponsesJSON,
  geminiGeneratedFile,
  withoutResponsesToolFields,
  type CollapseResult,
} from "./stream-collapse.js";
import { CitationRecording, hasNativeCitations } from "./citation-recording.js";
import { writeErrorResponse } from "./sse-writer.js";
import { resolveUpstreamUrl, UnsafeUpstreamPathError } from "./url.js";
import {
  applyConfiguredProviderAuth,
  applyProviderAuth,
  isProviderOrigin,
} from "./provider-auth.js";
import { isAuthenticatedRequest, isRecognizedApiKeyHeader } from "./api-key-auth.js";
import type { Journal } from "./journal.js";
import {
  DENIAL_REASONS,
  egressPermitted,
  gateUpstreamHttp,
  getSecurityContext,
  hasNoUpstreamPolicy,
  noteFixtureMiss,
  noteUpstreamEgress,
  settleUpstream,
  upstreamModel,
} from "./upstream-gate.js";
import { redactUrlCredentials, stripForwardedCredentialQuery } from "./credential-query.js";
import {
  getTestId,
  slugifyTestId,
  slugifyContext,
  hasMintedRequestId,
  isEmbeddingResponse,
  isPlainObject,
  decodeFloat32Base64,
  COHERE_INTEGER_EMBEDDING_TYPES,
  exactRequestBody,
} from "./helpers.js";
import { DEFAULT_TEST_ID } from "./constants.js";
import { holdRecordedError, nextErrorSequenceIndex } from "./recorded-errors.js";
import { isStreamErrorFrame, rawStreamError } from "./stream-errors.js";
import { captureFinishReason } from "./response/finish.js";
import { resolvePolicy } from "./response/policy.js";
import { captureUsage } from "./response/usage/recording.js";
import { recordedToolSearches } from "./claude-tool-search.js";
import { renderError } from "./response/errors.js";
import { getEmbeddingRequest } from "./embedding-request.js";

/**
 * The event types that end an OpenAI stream which sends no `[DONE]`: a transcription's, and the
 * Responses API's, which ends on exactly one of `response.completed`, `response.failed` or
 * `response.incomplete` and then closes. A client that stops reading at that event (the Vercel AI
 * SDK and TanStack AI do) closes before upstream's `end`, and the response must still be recorded.
 */
const TERMINAL_EVENT_TYPES = new Set([
  "transcript.text.done",
  "response.completed",
  "response.failed",
  "response.incomplete",
]);

/** True when an SSE frame completes an OpenAI stream. */
function isTerminalSSEFrame(frame: string): boolean {
  const data = frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trimStart())
    .join("\n")
    .trim();

  if (data === "[DONE]") return true;

  try {
    const type = (JSON.parse(data) as { type?: unknown }).type;
    return typeof type === "string" && TERMINAL_EVENT_TYPES.has(type);
  } catch {
    return false;
  }
}

/** Headers to strip when proxying — hop-by-hop (RFC 2616 §13.5.1) + client-set. */
/**
 * Default ceiling (bytes) for the in-memory proxy-path buffer. Chosen well
 * under V8's ~512 MiB max string length so `rawBuffer.toString()` cannot throw
 * `RangeError: Invalid string length`, and so a single huge proxied response
 * cannot spike the heap unbounded. Overridable via
 * `RecordConfig.maxProxyBufferBytes` / `--max-proxy-buffer-bytes`.
 *
 * NOTE: this byte cap bounds the RAW BUFFER only. `stream-collapse` accumulates
 * its own per-channel strings (`content`/`reasoning`/tool `arguments`/etc.) from
 * that buffer and is ALSO reachable directly (exported from index.ts), so it
 * carries its OWN independent guard (`MAX_COLLAPSE_STRING_LENGTH`) rather than
 * relying on this cap — an earlier version of this comment wrongly asserted
 * stream-collapse "never throws Invalid string length", which was false for the
 * unbounded `content += delta` accumulators (the ~1/sec prod RangeError).
 */
export const DEFAULT_MAX_PROXY_BUFFER_BYTES = 64 * 1024 * 1024; // 64 MiB

/**
 * Default ceiling for the number of SSE/NDJSON/EventStream frames whose
 * per-frame state (`frameTimestamps`, parse buffers) aimock retains for a
 * single proxied response. Frame state is count-indexed, not byte-sized, so a
 * long-lived / never-ending stream accumulates `frameTimestamps` entries (and,
 * if a frame never completes, parse-buffer bytes) UNBOUNDED even when the byte
 * cap is generous — observed as multi-GB heap growth over many hours from a few
 * long nested-sub-agent streams. Tripping truncation on EITHER bytes OR frame
 * count bounds both. 5M frames is generous for any real response (a normal
 * completion is hundreds-to-thousands of frames) while still bounding a runaway
 * stream to ~tens of MB of frame state. Overridable via
 * `RecordConfig.maxProxyBufferFrames` / `--max-proxy-buffer-frames`.
 */
export const DEFAULT_MAX_PROXY_BUFFER_FRAMES = 5_000_000;

/**
 * Absolute hard ceiling (bytes) for any in-memory proxy buffer, independent of
 * the configurable `maxProxyBufferBytes`. V8's maximum STRING length on 64-bit
 * is 2^29 - 1 (~512 MiB of UTF-16 code units), and the proxy buffer is
 * eventually stringified via `rawBuffer.toString()` for collapse/relay — so the
 * BYTE buffer must stay safely under that string limit or the toString throws
 * `RangeError: Invalid string length`. 256 MiB of bytes is well under the
 * ~512 MiB string-length boundary (these are different units — bytes vs UTF-16
 * code units — but 256 MiB of bytes can never decode to more than 256 Mi code
 * units, comfortably below 2^29 - 1). Used to clamp the configurable cap AND to
 * bound the non-progressive relay buffer that must be retained past a cap trip.
 */
export const PROXY_BUFFER_HARD_CEILING = 256 * 1024 * 1024; // 256 MiB

/**
 * Test-only override of the effective hard ceiling. Lets the proxy-buffer
 * enforcement suite exercise the >hard-ceiling fail-loud path with a small
 * body instead of streaming 256 MiB. `undefined` (the default) uses the real
 * `PROXY_BUFFER_HARD_CEILING`. NEVER set from production code.
 */
let proxyBufferHardCeilingOverride: number | undefined;

/** @internal test-only — see `proxyBufferHardCeilingOverride`. */
export function setProxyBufferHardCeilingForTests(value: number | undefined): void {
  proxyBufferHardCeilingOverride = value;
}

/** Effective hard ceiling, honoring any active test-only override. */
function effectiveHardCeiling(): number {
  return proxyBufferHardCeilingOverride ?? PROXY_BUFFER_HARD_CEILING;
}

const STRIP_HEADERS = new Set([
  // Hop-by-hop (RFC 2616 §13.5.1)
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authorization",
  "proxy-authenticate",
  // Set by HTTP client from the target URL / body
  "host",
  "content-length",
  // Not relevant for LLM APIs; avoid leaking or mismatched encoding
  "cookie",
  "accept-encoding",
  // Mock-internal control headers — meaningless (and potentially confusing
  // or leaky) on a real provider's wire. x-aimock-chaos-* is stripped by
  // prefix in buildForwardHeaders below.
  "x-test-id",
  "x-aimock-strict",
  "x-aimock-policy",
  "x-aimock-context",
]);

/**
 * Headers stripped on egress ONLY when aimock minted the value. A
 * caller-supplied `x-request-id` is the caller's own trace key and forwards
 * verbatim; the id aimock invents for its access log and journal is
 * meaningless on a real provider's wire and must not be transmitted.
 */
const MINTED_ONLY_STRIP_HEADERS = new Set(["x-request-id"]);

/**
 * Build the header set forwarded to an upstream provider from an incoming
 * request: everything except hop-by-hop, client-set, and mock-internal
 * headers (STRIP_HEADERS, plus the x-aimock-chaos-* prefix family, plus
 * MINTED_ONLY_STRIP_HEADERS when aimock minted the value). Shared
 * by the generic recorder proxy and the OpenRouter-video live lifecycle
 * proxy.
 */
export function buildForwardHeaders(req: http.IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, val] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    if (
      val === undefined ||
      STRIP_HEADERS.has(lower) ||
      (MINTED_ONLY_STRIP_HEADERS.has(lower) && hasMintedRequestId(req)) ||
      lower.startsWith("x-aimock-chaos-") ||
      (isAuthenticatedRequest(req) && isRecognizedApiKeyHeader(lower))
    ) {
      continue;
    }
    out[name] = Array.isArray(val) ? val.join(", ") : val;
  }
  return out;
}

/** Remove every casing of a header from an egress map. */
export function removeForwardHeader(headers: Record<string, string>, name: string): void {
  const lowerName = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lowerName) delete headers[key];
  }
}

/**
 * Copy an egress map without any credential: every recognized API-key header
 * (Authorization, x-api-key, x-goog-api-key, ...) and Cookie. Used before a
 * request is sent to a host that is not the configured provider origin.
 */
export function stripCredentialHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === "cookie" || isRecognizedApiKeyHeader(lower)) continue;
    out[name] = value;
  }
  return out;
}

/**
 * Set a header on an egress map ONLY if the inbound request did not already
 * supply it (in any casing). Used for content-negotiation defaults the mock
 * wants when the caller was not explicit. Never overwrites: a caller-sent
 * header may be covered by a request signature (AWS SigV4 and friends sign a
 * named subset of headers), so replacing one silently invalidates the request
 * upstream.
 */
export function setForwardHeaderDefault(
  headers: Record<string, string>,
  name: string,
  value: string,
): void {
  const lowerName = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lowerName) return;
  }
  headers[name] = value;
}

/**
 * Construct the only safe egress map when inbound access control is enabled.
 * Test credentials are always removed; a static configured provider credential
 * is mandatory so an accepted test credential can never become an upstream one.
 *
 * The configured credential is attached only when `target` is on the origin of
 * `providerBase` (the configured upstream). Off that origin the headers carry
 * no configured credential: with inbound auth on they carry none at all.
 *
 * @returns the headers to send, or `undefined` when no upstream request may be
 * sent: the upstream gate's egress backstop denied the request's key
 * (`upstream: false` or a provider outside its allowlist), or inbound auth is
 * on and no usable provider credential is configured. Callers answer
 * `undefined` with {@link egressRefusedMessage}, which tells the two apart.
 */
export function prepareEgressHeaders(
  req: http.IncomingMessage,
  target: URL,
  providerKey: RecordProviderKey,
  configuredKey: string | undefined,
  providerBase: string | undefined,
): Record<string, string> | undefined {
  const headers = permittedEgressHeaders(req, target, providerKey, configuredKey, providerBase);
  // Headers are ready: these callers send the request right away.
  if (headers) noteUpstreamEgress(req, { provider: providerKey });
  return headers;
}

/**
 * The client message and log text for an egress the upstream gate's backstop
 * refused because of the request's key policy (not a missing credential):
 * `Upstream not permitted for this API key (<reason>)`, where the reason is
 * `upstream_disabled` for a fixtures-only key and `provider_not_allowed`
 * otherwise. It names no key and no secret. Call it only after
 * `egressPermitted` returned false.
 */
export function upstreamNotPermittedMessage(req: http.IncomingMessage): string {
  const reason = hasNoUpstreamPolicy(req) ? DENIAL_REASONS.upstream : DENIAL_REASONS.provider;
  return `Upstream not permitted for this API key (${reason})`;
}

/**
 * The client message and log text for a {@link prepareEgressHeaders} that
 * returned `undefined`: {@link upstreamNotPermittedMessage} when the egress
 * backstop refused the request's key, else "No configured provider
 * credential". The backstop logs its denial once per request, so asking it
 * again here writes no second line.
 */
export function egressRefusedMessage(
  req: http.IncomingMessage,
  providerKey: RecordProviderKey,
): string {
  return egressPermitted(req, providerKey)
    ? "No configured provider credential"
    : upstreamNotPermittedMessage(req);
}

/**
 * {@link prepareEgressHeaders} without noting the egress: for a caller that
 * notes it itself, right before it dispatches the request.
 */
function permittedEgressHeaders(
  req: http.IncomingMessage,
  target: URL,
  providerKey: RecordProviderKey,
  configuredKey: string | undefined,
  providerBase: string | undefined,
): Record<string, string> | undefined {
  // The egress backstop (upstream-gate.ts): a permission check only. Limits
  // and the model allowlist are enforced by the core admission in
  // proxyAndRecord, never here.
  if (!egressPermitted(req, providerKey)) return undefined;
  return egressHeaders(req, target, providerKey, configuredKey, providerBase);
}

function egressHeaders(
  req: http.IncomingMessage,
  target: URL,
  providerKey: RecordProviderKey,
  configuredKey: string | undefined,
  providerBase: string | undefined,
): Record<string, string> | undefined {
  const headers = buildForwardHeaders(req);
  if (!isAuthenticatedRequest(req)) {
    applyProviderAuth(headers, target, providerKey, configuredKey, providerBase);
    return headers;
  }
  for (const name of Object.keys(headers)) {
    if (isRecognizedApiKeyHeader(name)) delete headers[name];
  }
  if (!configuredKey) return undefined;
  // Off the provider origin (e.g. a CDN content URL), egress carries no credential.
  if (!isProviderOrigin(target, providerBase)) return headers;
  return applyConfiguredProviderAuth(headers, target, providerKey, configuredKey, providerBase)
    ? headers
    : undefined;
}

/**
 * Captured upstream response, exposed to the `beforeWriteResponse` hook so
 * callers can decide whether to relay it or mutate it (e.g. chaos injection).
 */
export interface ProxyCapturedResponse {
  status: number;
  contentType: string;
  body: Buffer;
}

export interface ProxyOptions {
  /** `policy.recordedEmbeddings` of an OpenAI `/v1/embeddings` request. */
  recordedEmbeddings?: "first" | "all";
  /**
   * Called after the upstream response has been captured and recorded, but
   * before the relay to the client. Contract when the hook returns `true`:
   *   1. It wrote its own response body on `res`.
   *   2. It journaled the outcome (proxyAndRecord will NOT journal it).
   *   3. proxyAndRecord skips its default relay and returns `"handled_by_hook"`.
   *
   * Returning `false` (or omitting the hook) lets proxyAndRecord relay the
   * upstream response normally and leaves journaling to the caller via the
   * `"relayed"` outcome. Rejected promises propagate and leave the response
   * unwritten.
   *
   * NOT invoked when the upstream response was streamed progressively to the
   * client (SSE, NDJSON, or binary event streams) — the bytes are already on
   * the wire and can't be mutated.
   * Callers that need to observe the bypass should pass `onHookBypassed`.
   */
  beforeWriteResponse?: (response: ProxyCapturedResponse) => boolean | Promise<boolean>;
  /**
   * Called when `beforeWriteResponse` was provided but could not be invoked
   * because the upstream response was streamed to the client progressively.
   * The hook was rolled + wired but the bytes left before it could fire.
   * Intended for observability (log/metric/journal annotation) — proxyAndRecord
   * still returns `"relayed"`.
   */
  onHookBypassed?: (reason: "sse_streamed" | "ndjson_streamed" | "binary_streamed") => void;
  cohereReasoning?: AimockPolicy["cohereReasoning"];
}

/**
 * Outcome of a proxyAndRecord call, returned so the caller can decide whether
 * to journal, fall through, or stop — without sharing a mutable flag with the
 * `beforeWriteResponse` hook.
 *
 * - `"not_configured"` — no upstream URL for this provider; caller should fall
 *    through to its next branch (typically strict/404).
 * - `"relayed"` — the default code path wrote a response (upstream success or
 *    synthesized 502 error). Caller should journal the outcome.
 * - `"handled_by_hook"` — the hook wrote + journaled its own response. Caller
 *    should not double-journal.
 */
export type ProxyOutcome = "not_configured" | "relayed" | "handled_by_hook";

/**
 * Result of `persistFixture`:
 * - `"skipped"` — proxy-only mode; the caller has nothing else to do.
 * - `"written"` — fixture saved to `filepath` and (unless the match was empty)
 *    registered into the in-memory cache so the next identical request matches.
 * - `"failed"` — filesystem write failed. Caller decides how to surface it
 *    (e.g. setting `X-AIMock-Record-Error` on a relay response).
 */
export type PersistFixtureResult =
  { kind: "skipped" } | { kind: "written"; filepath: string } | { kind: "failed"; error: string };

/**
 * Make an arbitrary string safe to set as an HTTP header value. Node's
 * `res.setHeader` throws ERR_INVALID_CHAR on anything outside Latin-1 (plus
 * control characters) — and persist errors embed filesystem paths verbatim,
 * so a Unicode fixture path would turn a recoverable record failure into a
 * 500. Out-of-range characters are replaced with `?` rather than stripped so
 * the value's shape stays legible.
 */
export function sanitizeHeaderValue(value: string): string {
  return value.replace(/[^\t\x20-\x7e\x80-\xff]/g, "?");
}

/**
 * Resolve a `content-type` header value to a single string. Node's
 * `http.IncomingHttpHeaders` types `content-type` as `string | string[]`, and
 * a constructed/proxied header object CAN carry an array (e.g. duplicated
 * header lines surfaced by some HTTP stacks). `join(", ")`-ing such an array
 * produces a malformed `Content-Type: application/json, text/html` value — pick
 * the FIRST element instead, which is the value the client should act on.
 * Returns `""` when the header is absent or an empty array.
 */
export function pickContentType(contentType: string | string[] | undefined): string {
  if (Array.isArray(contentType)) {
    return contentType.length > 0 ? contentType[0] : "";
  }
  return contentType ?? "";
}

let lastRecordingFileMs = 0;

/**
 * The timestamp part of a recorded fixture's file name. Each call in this
 * process is at least one millisecond after the previous one, so the files
 * sort (and load, see `loadFixturesFromDir`) in the order they were recorded.
 * Two answers recorded in the same millisecond (a provider's error and the
 * retry's success) would otherwise sort by their random suffix, and replay
 * could serve the success before the error that came first.
 */
export function recordingFileTimestamp(): string {
  lastRecordingFileMs = Math.max(Date.now(), lastRecordingFileMs + 1);
  return new Date(lastRecordingFileMs).toISOString().replace(/[:.]/g, "-");
}

/**
 * Write a built fixture to disk (snapshot vs. timestamp file layout) and, when
 * the match is non-empty, register it in the in-memory cache so subsequent
 * identical requests match. Extracted from `proxyAndRecord` so the fal
 * queue-walk recorder (which makes multiple upstream calls before knowing the
 * final body) can share the same persistence behavior without re-implementing
 * snapshot-mode merging and warnings.
 */
export function persistFixture(opts: {
  record: RecordConfig;
  providerKey: RecordProviderKey;
  testId: string;
  /** Separate Live captures from HTTP OpenAI snapshots. */
  filePrefix?: "openai-live";
  fixture: Fixture;
  fixtures: Fixture[];
  warnings?: string[];
  logger: Logger;
}): PersistFixtureResult {
  const { record, providerKey, testId, fixture, fixtures, warnings = [], logger } = opts;
  const fileKey = opts.filePrefix ?? providerKey;

  // Match criteria with no userMessage / inputText / endpoint will not match
  // any future request — warn, then save to disk for inspection but skip the
  // in-memory registration so a defective fixture doesn't shadow real ones.
  // turnIndex/hasToolResult are pure multi-turn disambiguators on their own.
  const m = fixture.match;
  const isEmptyMatch =
    m.userMessage === undefined && m.inputText === undefined && m.endpoint === undefined;

  if (record.proxyOnly) {
    logger.info(`Proxied ${providerKey} request (proxy-only mode)`);
    return { kind: "skipped" };
  }

  // Warned only past the proxy-only early-return: under proxy-only nothing is
  // persisted or registered, so an empty match has no consequence there.
  if (isEmptyMatch) {
    logger.warn("Recorded fixture has empty match criteria — skipping in-memory registration");
  }

  const fixturePath = record.fixturePath ?? "./fixtures/recorded";
  let isSnapshotMode = testId !== DEFAULT_TEST_ID;
  let filepath: string;
  let mergeExisting = false;

  if (isSnapshotMode) {
    const slug = slugifyTestId(testId);
    if (!slug) {
      // Slug resolved to empty (e.g. testId was all punctuation) — fall back
      // to timestamp-based recording so we still capture the fixture.
      isSnapshotMode = false;
      const timestamp = recordingFileTimestamp();
      filepath = path.join(
        fixturePath,
        `${fileKey}-${timestamp}-${crypto.randomUUID().slice(0, 8)}.json`,
      );
    } else {
      filepath = path.join(fixturePath, slug, `${fileKey}.json`);
      mergeExisting = true;
    }
  } else {
    const timestamp = recordingFileTimestamp();
    const timestampFile = `${fileKey}-${timestamp}-${crypto.randomUUID().slice(0, 8)}.json`;
    // The context becomes a directory segment, but it originates from the
    // attacker-controllable `X-AIMock-Context` header — slugify it (mirroring
    // testId above) so `../`, separators, and absolute prefixes can't escape
    // the fixtures base dir. An empty slug → no context segment.
    const contextSegment = fixture.match.context
      ? slugifyContext(fixture.match.context)
      : undefined;
    filepath = contextSegment
      ? path.join(fixturePath, contextSegment, timestampFile)
      : path.join(fixturePath, timestampFile);
  }

  const fileWarnings = [
    ...(isEmptyMatch ? ["Empty match criteria — this fixture will not match any request"] : []),
    ...warnings,
  ];

  let tmpPath: string | undefined;
  try {
    fs.mkdirSync(path.dirname(filepath), { recursive: true });

    // Auth headers are forwarded to upstream but excluded from saved fixtures.
    // The persisted fixture is always the real upstream response, even when
    // chaos later mutates the relay; replay must see what upstream said.
    // Warnings are persisted as a `_warnings` JSON array (authoritative,
    // non-fragmenting) AND a legacy "; "-joined `_warning` string (kept for
    // backward-compatible readers). The array is the source of truth on a
    // snapshot merge: a single warning that itself contains "; " (e.g.
    // "captured A; then B") would be fragmented into two bogus entries if the
    // joined string were split back apart on merge. Carrying the array forward
    // avoids that round-trip fragmentation entirely.
    let fileContent: {
      [key: string]: unknown;
      fixtures: unknown[];
      _warning?: string;
      _warnings?: string[];
    };
    if (mergeExisting && fs.existsSync(filepath)) {
      try {
        const existing = JSON.parse(fs.readFileSync(filepath, "utf-8"));
        // Guard the spread: a non-array `fixtures` (e.g. a string from a
        // hand-edited file) would silently spread into single characters and
        // mangle the merged file. Treat it like the corrupt-JSON case below.
        const existingFixtures = Array.isArray(existing.fixtures)
          ? (existing.fixtures as unknown[])
          : undefined;
        if (existingFixtures === undefined && existing.fixtures !== undefined) {
          logger.warn(
            `Existing fixture file ${filepath} has a non-array "fixtures" — discarding it and starting fresh`,
          );
        }
        // Keep every top-level key the recorder does not own (e.g. a
        // hand-added `mcpFakes` block). The recorder owns `fixtures`,
        // `_warnings` and `_warning`; those are rebuilt below, so a stale
        // copy is never carried over verbatim.
        const keptKeys: Record<string, unknown> = {};
        if (existing !== null && typeof existing === "object" && !Array.isArray(existing)) {
          for (const [key, value] of Object.entries(existing as Record<string, unknown>)) {
            if (key === "fixtures" || key === "_warnings" || key === "_warning") continue;
            keptKeys[key] = value;
          }
        }
        fileContent = { ...keptKeys, fixtures: [...(existingFixtures ?? []), fixture] };
        // Carry existing warnings forward — a later clean capture merging into
        // the same snapshot file must not erase an earlier capture's warning
        // (e.g. an over-cap b64 omission). Prefer the new `_warnings` array;
        // fall back to the legacy "; "-joined `_warning` string for files
        // written before this format change. The legacy split can still
        // fragment an embedded-"; " warning in a pre-existing file, but new
        // captures no longer create that hazard.
        if (Array.isArray(existing._warnings)) {
          fileWarnings.unshift(
            ...(existing._warnings as unknown[]).filter((w): w is string => typeof w === "string"),
          );
        } else if (typeof existing._warning === "string" && existing._warning) {
          fileWarnings.unshift(...existing._warning.split("; "));
        }
      } catch (mergeErr) {
        const msg = mergeErr instanceof Error ? mergeErr.message : "unknown";
        logger.warn(`Could not read existing fixture file ${filepath} (${msg}) — overwriting`);
        fileContent = { fixtures: [fixture] };
      }
    } else {
      fileContent = { fixtures: [fixture] };
    }
    if (fileWarnings.length > 0) {
      // Exact-duplicate warnings (e.g. repeated over-cap captures merging into
      // the same snapshot file) collapse to one entry. Emit BOTH the
      // authoritative array and the legacy joined string.
      const dedupedWarnings = [...new Set(fileWarnings)];
      fileContent._warnings = dedupedWarnings;
      fileContent._warning = dedupedWarnings.join("; ");
    }
    // Atomic write: write to temp file then rename to avoid read-modify-write
    // races. Keep synchronous — for streamed responses the HTTP reply is
    // already on the wire, so async writes would race with callers checking
    // the filesystem before the fixture has landed.
    tmpPath = filepath + ".tmp." + crypto.randomUUID();
    fs.writeFileSync(tmpPath, JSON.stringify(fileContent, null, 2), {
      encoding: "utf-8",
      flag: "wx",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, filepath);
    tmpPath = undefined;

    if (!isEmptyMatch) {
      fixtures.push(fixture);
    }
    logger.warn(`Response recorded → ${filepath}`);
    return { kind: "written", filepath };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown filesystem error";
    logger.error(`Failed to save fixture to disk: ${msg}`);
    return { kind: "failed", error: msg };
  } finally {
    if (tmpPath) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        /* Preserve the original persistence error. */
      }
    }
  }
}

/**
 * Proxy an unmatched request to the real upstream provider, record the
 * response as a fixture on disk and in memory, then relay the response
 * back to the original client.
 */
export async function proxyAndRecord(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  request: ChatCompletionRequest,
  providerKey: RecordProviderKey,
  pathname: string,
  fixtures: Fixture[],
  defaults: {
    record?: RecordConfig;
    logger: Logger;
    requestTransform?: (req: ChatCompletionRequest) => ChatCompletionRequest;
    responsesTools?: ResponsesToolsMode;
    policy?: AimockPolicy;
    /** With a journal, an upstream-gate denial is journaled here ("handled_by_hook"). */
    journal?: Journal;
  },
  rawBody?: string | Buffer,
  options?: ProxyOptions,
): Promise<ProxyOutcome> {
  const record = defaults.record;
  if (!record) return "not_configured";

  const providers = record.providers;
  // Gemini Interactions uses the same upstream API as Gemini (identical base URL
  // and auth), so we remap the provider key to reuse the configured Gemini URL.
  const lookupKey = providerKey === "gemini-interactions" ? "gemini" : providerKey;
  const upstreamUrl = providers[lookupKey];

  if (!upstreamUrl) {
    defaults.logger.warn(`No upstream URL configured for provider "${providerKey}" — cannot proxy`);
    return "not_configured";
  }

  // A fixtures-only key (`upstream: false`) has no upstream: the caller answers
  // its miss as it answers one with no upstream configured. The miss would
  // have gone upstream, so the gate logs it as an `upstream_disabled` denial.
  if (hasNoUpstreamPolicy(req)) {
    noteFixtureMiss(req);
    return "not_configured";
  }

  // When inbound auth is on, the caller's `?key=` query parameter (Gemini's
  // credential) and any query part that contains the inbound secret this
  // request matched (raw or decoded; see stripForwardedCredentialQuery) are
  // dropped: they are aimock test
  // credentials. Other parameters, including `token` and `api_key` with any
  // other value, are forwarded. With auth off the path is forwarded unchanged.
  const forwardPath = stripForwardedCredentialQuery(req, pathname);

  let target: URL;
  try {
    target = resolveUpstreamUrl(upstreamUrl, forwardPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof UnsafeUpstreamPathError) {
      defaults.logger.warn(`Refusing to proxy provider "${providerKey}" request: ${msg}`);
      writeErrorResponse(
        res,
        400,
        renderError("openai", "route-failure", {
          message: "Invalid request target",
          type: "invalid_request_error",
        }).body,
      );
      return "relayed";
    }
    const shownUpstream = redactUrlCredentials(upstreamUrl);
    defaults.logger.error(
      `Invalid upstream URL for provider "${providerKey}": ${shownUpstream} (${redactUrlCredentials(msg)})`,
    );
    writeErrorResponse(
      res,
      502,
      renderError("openai", "transport-failure", {
        message: `Invalid upstream URL: ${shownUpstream}`,
        type: "proxy_error",
      }).body,
    );
    return "relayed";
  }

  // The bytes the client sent, when the route passes on what it read: a
  // multipart upload's picture or audio must reach the provider byte for byte
  // (readBody's text would turn every non-UTF-8 byte into U+FFFD).
  const requestBody = exactRequestBody(req, rawBody) ?? JSON.stringify(request);
  // Read before admission: from admission on, every path must reach a
  // settleUpstream, so everything after admission that can throw (the log
  // line, the header build) runs inside a try whose finally settles.
  const maxProxyBufferBytes = clampMaxBufferBytes(record.maxProxyBufferBytes);
  const maxProxyBufferFrames = clampMaxBufferFrames(record.maxProxyBufferFrames);

  // The upstream gate (upstream-gate.ts): key policy and limits, checked on the
  // body that is forwarded. Without a security context this is skipped.
  if (getSecurityContext(req)) {
    const gate = gateUpstreamHttp(req, res, {
      provider: providerKey,
      // The source of the model is decided by the provider and the inbound
      // route (`pathname`); a path-borne model (native Gemini/Vertex, Azure
      // deployment, Bedrock modelId) is read from the URL sent. See upstreamModel.
      model: upstreamModel(requestBody, target.pathname, providerKey, pathname),
      pathname,
      journal: defaults.journal,
      journalBody: request,
    });
    if (!gate.admitted) return gate.journaled ? "handled_by_hook" : "relayed";
  }

  // Forward all request headers except hop-by-hop and client-set ones.
  let forwardHeaders: Record<string, string> | undefined;
  try {
    // A caller-supplied logger can throw: inside the try, it cannot leak the slot.
    defaults.logger.warn(
      `NO FIXTURE MATCH — proxying to ${redactUrlCredentials(`${upstreamUrl}${forwardPath}`)}`,
    );
    forwardHeaders = permittedEgressHeaders(
      req,
      target,
      providerKey,
      record.providerKeys?.[lookupKey],
      upstreamUrl,
    );
  } finally {
    // No upstream call without headers: release gate slots (also on a throw).
    if (!forwardHeaders) settleUpstream(req);
  }
  if (!forwardHeaders) {
    writeErrorResponse(
      res,
      502,
      renderError("openai", "transport-failure", {
        message: "No configured provider credential",
        type: "proxy_error",
      }).body,
    );
    return "relayed";
  }

  // Make upstream request
  let upstreamStatus: number;
  let upstreamHeaders: http.IncomingHttpHeaders;
  let upstreamBody: string;
  let rawBuffer: Buffer;
  let bufferTruncated = false;
  let truncationCap: "byte" | "frame" | undefined;
  let totalBytes = 0;
  let hardCeilingExceeded = false;

  // Track whether we streamed SSE progressively to the client; if so,
  // skip the final res.writeHead/res.end relay at the bottom of this fn.
  let streamedToClient = false;
  let clientDisconnected = false;
  let sawDone = false;
  let frameTimestamps: number[] = [];
  let streamStartTime = 0;
  // The wire a provider error is recorded on, as the provider sent it.
  const wire = rawWireForProxy(providerKey, pathname);
  // Read only for a stream with a provider error in it.
  const keepStreamErrors = () =>
    resolvePolicy(defaults, req.headers).recordedStreamErrors === "keep";
  try {
    // The request is dispatched now: its access line says upstream: true.
    noteUpstreamEgress(req, { provider: providerKey });
    const result = await makeUpstreamRequest(
      target,
      forwardHeaders,
      requestBody,
      res,
      req.method,
      defaults.logger,
      { upstreamTimeoutMs: record.upstreamTimeoutMs, bodyTimeoutMs: record.bodyTimeoutMs },
      maxProxyBufferBytes,
      maxProxyBufferFrames,
      (frame) => wire !== undefined && isStreamErrorFrame(wire, frame) && keepStreamErrors(),
    );
    upstreamStatus = result.status;
    upstreamHeaders = result.headers;
    upstreamBody = result.body;
    rawBuffer = result.rawBuffer;
    streamedToClient = result.streamedToClient;
    clientDisconnected = result.clientDisconnected;
    sawDone = result.sawDone;
    frameTimestamps = result.frameTimestamps;
    streamStartTime = result.streamStartTime;
    bufferTruncated = result.bufferTruncated;
    truncationCap = result.truncationCap;
    totalBytes = result.totalBytes;
    hardCeilingExceeded = result.hardCeilingExceeded;
  } catch (err) {
    // An error message can carry the upstream URL: never print its credentials.
    const msg = redactUrlCredentials(err instanceof Error ? err.message : "Unknown proxy error");
    defaults.logger.error(`Proxy request failed: ${msg}`);
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(
        renderError("openai", "transport-failure", {
          message: `Proxy to upstream failed: ${msg}`,
          type: "proxy_error",
        }).body,
      );
    } else {
      // Streaming headers (200) are already on the wire, so we cannot change the
      // status — but we MUST NOT call res.end(), which the client reads as a
      // clean EOF and treats as a complete (silently truncated) response.
      // Destroy the connection instead so the client sees an aborted stream and
      // can surface the upstream failure rather than acting on partial data.
      res.destroy();
    }
    return "relayed";
  } finally {
    // The upstream exchange is over: a concurrency slot held for it can go
    // once the client response has closed too (never on client close alone).
    settleUpstream(req);
  }

  // Buffer cap tripped: skip collapse + recording (the in-memory buffer can't
  // be safely/faithfully journaled), but ALWAYS deliver a faithful response to
  // the client. The cap means "don't journal", not "don't answer".
  //  - PROGRESSIVE stream: the bytes were already teed to the client live, so
  //    nothing more to write — just end if still open.
  //  - NON-progressive response, UNDER the hard ceiling: makeUpstreamRequest
  //    kept the FULL body (bounded by PROXY_BUFFER_HARD_CEILING) precisely so we
  //    can relay it here. Relay the real status and body so a large single-shot
  //    JSON (embeddings / fal / image-b64) reaches the client intact, exactly
  //    like every other relay path.
  //  - NON-progressive response, OVER the hard ceiling: the retained buffer is
  //    PARTIAL (we stopped buffering at the ceiling and there is no live tee),
  //    so relaying it would present a truncated body as success. FAIL LOUD with
  //    a 502 instead — never deliver a silently-truncated body as 2xx.
  if (bufferTruncated) {
    const capDetail =
      truncationCap === "frame"
        ? `the ${maxProxyBufferFrames}-frame cap`
        : `the ${maxProxyBufferBytes}-byte cap`;
    if (!streamedToClient && hardCeilingExceeded && !res.headersSent) {
      const ceilingMiB = Math.round(PROXY_BUFFER_HARD_CEILING / (1024 * 1024));
      defaults.logger.error(
        `Upstream response exceeded the ${ceilingMiB} MiB proxy hard ceiling (saw ${totalBytes} bytes) on a non-progressive body — cannot relay the full body and refusing to relay a truncated one; returning 502`,
      );
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(
        renderError("openai", "transport-failure", {
          message: `Upstream response exceeds ${ceilingMiB}MiB proxy ceiling`,
          type: "proxy_error",
        }).body,
      );
      return "relayed";
    }
    defaults.logger.warn(
      `Upstream response exceeded ${capDetail} (saw ${totalBytes} bytes) — relayed to client, recording skipped`,
    );
    if (!streamedToClient && !res.headersSent) {
      // The provider's real status and full body (under the hard ceiling), as
      // the under-cap relay paths send them.
      const relayHeaders: Record<string, string> = {};
      const ct = upstreamHeaders["content-type"];
      const ctStr = Array.isArray(ct) ? ct.join(", ") : (ct ?? "");
      relayHeaders["Content-Type"] = ctStr || "application/json";
      res.writeHead(upstreamStatus, relayHeaders);
      res.end(rawBuffer);
    } else if (!res.writableEnded) {
      res.end();
    }
    return "relayed";
  }

  // Detect streaming response and collapse if necessary.
  // NOTE: collapse buffers the upstream body in memory up to maxProxyBufferBytes
  // (see makeUpstreamRequest). Over-cap responses short-circuit above, so the
  // buffer reaching here is bounded and safe to stringify/collapse.
  const contentType = upstreamHeaders["content-type"];
  const ctString = pickContentType(contentType);
  const isBinaryStream = ctString.toLowerCase().includes("application/vnd.amazon.eventstream");
  // OpenAI Responses namespaces and custom tool calls are recorded only with
  // responsesTools "extended"; otherwise the recording is what earlier
  // releases wrote (namespaces dropped, custom calls not recorded).
  const collapsedRaw = collapseStreamingResponseWithResponsesTools(
    ctString,
    providerKey,
    isBinaryStream ? rawBuffer : upstreamBody,
    defaults.logger,
    options?.cohereReasoning,
  );
  const collapsed =
    collapsedRaw && defaults.responsesTools !== "extended"
      ? withoutResponsesToolFields(collapsedRaw)
      : collapsedRaw;

  // Read only for a reply that was cut off.
  const keepFinishReason = () =>
    resolvePolicy(defaults, req.headers).recordedFinishReason === "keep";

  let fixtureResponse: FixtureResponse;

  // TTS response — binary audio, not JSON. Classify on the audio content-type
  // when upstream succeeded (2xx), regardless of body length: a zero-length
  // audio body is still an audio response (empty audio), NOT an opaque
  // proxy_error — letting it fall through to the JSON path would mis-record it.
  // A non-2xx audio response (error JSON in the body) is left to the JSON/error
  // path below.
  const isAudioResponse = ctString.toLowerCase().startsWith("audio/");
  const isAudioSuccess = upstreamStatus >= 200 && upstreamStatus < 300;
  if (isAudioResponse && isAudioSuccess) {
    // Derive format from Content-Type (audio/mpeg→mp3, audio/opus→opus, etc.)
    const audioFormat = ctString
      .toLowerCase()
      .replace("audio/", "")
      .replace("mpeg", "mp3")
      .split(";")[0]
      .trim();
    if (rawBuffer.length === 0) {
      defaults.logger.warn(
        "Audio response had a zero-length body — recording an empty audio fixture",
      );
    }
    fixtureResponse = {
      audio: rawBuffer.toString("base64"),
      ...(audioFormat && audioFormat !== "mp3" ? { format: audioFormat } : {}),
    };
  } else if (collapsed) {
    // Streaming response — use collapsed result
    defaults.logger.warn(`Streaming response detected (${ctString}) — collapsing to fixture`);
    logCollapseWarnings(
      defaults.logger,
      collapsed,
      "Bedrock EventStream: CRC mismatch — response may be truncated",
    );
    // Provider-reported usage captured from the stream's final usage frame
    // (#368). Persisted on the text / toolCall fixture shapes so replay serves
    // the REAL token counts instead of the `ceil(len/4)` estimate, and so
    // OpenRouter's `usage.cost` round-trips to the replayed usage chunk /
    // completion envelope. Omitted when the stream carried no usage, keeping
    // every pre-#368 recorded fixture byte-identical. Transcription fixtures
    // carry their own `usage` slot, so the transcription branch below is left
    // untouched. The audio shape (`AudioResponse` in types.ts) has NO usage
    // field, so the audio branch cannot carry `usage` at all — inert today (a
    // collapse never yields both `audioB64` and a stream usage frame), but a
    // future collapser that set both would drop the usage on the audio path
    // with no compiler signal.
    const collapsedUsage = captureUsage({
      provider: providerKey,
      contentType: ctString,
      operation: request._endpointType,
      family: "final",
      stage: "final",
      observation: collapsed.usage,
    });
    const usageSpread = collapsedUsage ? { usage: collapsedUsage } : {};
    // Audio from streamed inlineData (e.g. Gemini SSE with audio parts).
    // A single Gemini turn can interleave audio with a functionCall and/or
    // text/thought parts; preserve those companion modalities so the tool call
    // / content / reasoning are not silently dropped when audio is present.
    if (collapsed.transcription) {
      fixtureResponse = { transcription: collapsed.transcription };
    } else if (collapsed.audioB64) {
      const audioToolCallsSpread =
        collapsed.toolCalls && collapsed.toolCalls.length > 0
          ? {
              toolCalls: collapsed.toolCalls.map((tc) => ({
                ...tc,
                name: tc.name ?? "",
                arguments: tc.arguments ?? "{}",
              })),
            }
          : {};
      const audioContentSpread = collapsed.content ? { content: collapsed.content } : {};
      const audioReasoningSpread = collapsed.reasoning ? { reasoning: collapsed.reasoning } : {};
      fixtureResponse = {
        audio: {
          b64Json: collapsed.audioB64,
          contentType: collapsed.audioMimeType ?? "audio/mpeg",
        },
        ...audioToolCallsSpread,
        ...audioContentSpread,
        ...audioReasoningSpread,
      };
    } else if (
      collapsed.content === "" &&
      (!collapsed.toolCalls || collapsed.toolCalls.length === 0) &&
      !collapsed.customToolCalls?.length
    ) {
      // A cited empty-text turn is complete: its citations ride on `blocks`.
      if (!collapsed.blocks?.some(hasNativeCitations)) {
        defaults.logger.warn("Stream collapse produced empty content — fixture may be incomplete");
      }
      const reasoningSpread = collapsed.reasoning ? { reasoning: collapsed.reasoning } : {};
      // Carry the real thinking-block signature, so a recorded thinking turn
      // replays its actual signature instead of the round-trip-safe placeholder.
      // A signature with no plaintext is a whole thinking block: Claude's newer
      // models omit the thinking text by default and send it encrypted in the
      // signature alone (`thinking.display: "omitted"`).
      const reasoningSignatureSpread = collapsed.reasoningSignature
        ? { reasoningSignature: collapsed.reasoningSignature }
        : {};
      // Redacted-thinking blocks carry their OWN encrypted reasoning, so they are
      // carried independently of any plaintext `reasoning` (a turn can have only
      // redacted thinking) so the recorded turn round-trips its redacted blocks.
      const redactedThinkingSpread = collapsed.redactedThinking?.length
        ? { redactedThinking: collapsed.redactedThinking }
        : {};
      const webSearchesSpread = collapsed.webSearches?.length
        ? { webSearches: collapsed.webSearches }
        : {};
      fixtureResponse = {
        content: collapsed.content ?? "",
        ...reasoningSpread,
        ...reasoningSignatureSpread,
        ...redactedThinkingSpread,
        ...webSearchesSpread,
        ...usageSpread,
      };
    } else {
      const reasoningSpread = collapsed.reasoning ? { reasoning: collapsed.reasoning } : {};
      // Carry the real thinking-block signature, with or without plaintext; see
      // the empty-content branch above.
      const reasoningSignatureSpread = collapsed.reasoningSignature
        ? { reasoningSignature: collapsed.reasoningSignature }
        : {};
      // Redacted-thinking blocks carry their OWN encrypted reasoning, so they are
      // carried independently of any plaintext `reasoning`; see the empty-content
      // branch above.
      const redactedThinkingSpread = collapsed.redactedThinking?.length
        ? { redactedThinking: collapsed.redactedThinking }
        : {};
      const webSearchesSpread = collapsed.webSearches?.length
        ? { webSearches: collapsed.webSearches }
        : {};
      if (collapsed.customToolCalls?.length) {
        // responsesTools "extended" only: a turn with OpenAI Responses custom
        // tool calls. `toolCalls` (possibly empty) keeps the function calls,
        // so earlier releases replay the recording exactly as they replay
        // their own (they ignore the new keys). `responsesBlocks` replaces
        // `blocks` when the collapser needed it to keep the order.
        const toolCalls = (collapsed.toolCalls ?? []).map(sanitizeRecordedToolCall);
        const customToolCalls = collapsed.customToolCalls.map((tc) => ({
          ...tc,
          name: tc.name ?? "",
          input: tc.input ?? "",
        }));
        const orderSpread = collapsed.responsesBlocks?.length
          ? { responsesBlocks: collapsed.responsesBlocks }
          : collapsed.blocks?.length
            ? { blocks: collapsed.blocks }
            : {};
        fixtureResponse = {
          ...(collapsed.content ? { content: collapsed.content } : {}),
          toolCalls,
          customToolCalls,
          ...orderSpread,
          ...reasoningSpread,
          ...reasoningSignatureSpread,
          ...redactedThinkingSpread,
          ...webSearchesSpread,
          ...usageSpread,
        };
      } else if (collapsed.toolCalls && collapsed.toolCalls.length > 0) {
        const sanitizedToolCalls = collapsed.toolCalls.map(sanitizeRecordedToolCall);
        // Anthropic server-side tool searches, served before the calls to the tools they found.
        const toolSearchesSpread = collapsed.toolSearches?.length
          ? { toolSearches: collapsed.toolSearches }
          : {};
        if (collapsed.content) {
          // Both content and toolCalls present — save as ContentWithToolCallsResponse.
          //
          // Ordered `blocks` (#274) is persisted ONLY when the collapser
          // classified the stream as interleaved — a tool-call delta appeared
          // strictly before the first content delta, OR a content delta
          // appeared after any tool-call delta. The collapser encodes exactly
          // that rule: it sets `collapsed.blocks` only in those cases and
          // leaves it undefined otherwise. So the recorder simply spreads it
          // when present; an ordinary text-then-tools (or text-only) stream has
          // no `blocks` and persists the legacy shape byte-identically.
          const blocksSpread = collapsed.blocks?.length ? { blocks: collapsed.blocks } : {};
          fixtureResponse = {
            content: collapsed.content,
            toolCalls: sanitizedToolCalls,
            ...blocksSpread,
            ...reasoningSpread,
            ...reasoningSignatureSpread,
            ...redactedThinkingSpread,
            ...webSearchesSpread,
            ...toolSearchesSpread,
            ...usageSpread,
          };
        } else {
          fixtureResponse = {
            toolCalls: sanitizedToolCalls,
            ...reasoningSpread,
            ...reasoningSignatureSpread,
            ...redactedThinkingSpread,
            ...webSearchesSpread,
            ...toolSearchesSpread,
            ...usageSpread,
          };
        }
      } else {
        fixtureResponse = {
          content: collapsed.content ?? "",
          ...reasoningSpread,
          ...reasoningSignatureSpread,
          ...redactedThinkingSpread,
          ...webSearchesSpread,
          ...usageSpread,
        };
      }
    }
    // Pictures the model generated (Gemini inlineData image parts, Responses
    // image_generation_call items) ride on the text / tool-call shape as
    // `files`, which replay as the same parts and items.
    if (
      collapsed.files?.length &&
      ("content" in fixtureResponse || "toolCalls" in fixtureResponse)
    ) {
      fixtureResponse = { ...fixtureResponse, files: collapsed.files };
    }
    if (collapsed.finishReason && keepFinishReason()) {
      fixtureResponse = withFinishReason(fixtureResponse, collapsed.finishReason);
    }
    // A cited turn is the shape above plus its citations, which ride on the
    // ordered `blocks` (or on `responsesBlocks`, which the custom-tool branch
    // above already took). Uncited turns never enter here.
    if (
      collapsed.blocks?.some(hasNativeCitations) &&
      !("responsesBlocks" in fixtureResponse) &&
      ("content" in fixtureResponse || "toolCalls" in fixtureResponse)
    ) {
      fixtureResponse = { ...fixtureResponse, blocks: collapsed.blocks };
    }
  } else {
    // Non-streaming — try to parse as JSON
    let parsedResponse: unknown = null;
    try {
      parsedResponse = JSON.parse(upstreamBody);
    } catch (parseErr) {
      const msg = parseErr instanceof Error ? parseErr.message : "unknown";
      defaults.logger.warn(`Upstream response is not valid JSON (${msg})`);
    }
    // Modern Ollama embeddings retain distinct batch vectors and usage metadata.
    // fal.ai and ElevenLabs Voice Design/create/get/delete return arbitrary JSON shapes
    // (previews with embedded base64 audio, voice objects). Round-trip the
    // payload verbatim instead of letting buildFixtureResponse mis-classify
    // them as ImageResponse / VideoResponse / TranscriptionResponse.
    if (
      ((providerKey === "ollama" &&
        new URL(pathname, "http://localhost").pathname === "/api/embed") ||
        request._endpointType === "fal" ||
        request._endpointType === "elevenlabs-voice-design" ||
        request._endpointType === "elevenlabs-voice" ||
        request._endpointType === "elevenlabs-voice-get" ||
        request._endpointType === "elevenlabs-voice-delete" ||
        request._endpointType === "elevenlabs-stt" ||
        request._endpointType === "elevenlabs-audio-isolation" ||
        request._endpointType === "byteplus-tts") &&
      parsedResponse !== null
    ) {
      const obj = parsedResponse as Record<string, unknown>;
      const isErrorShape =
        typeof obj.error === "object" &&
        obj.error !== null &&
        typeof (obj.error as Record<string, unknown>).message === "string";
      if (isErrorShape) {
        const err = obj.error as Record<string, unknown>;
        fixtureResponse = {
          error: {
            message: String(err.message ?? "Unknown error"),
            type: String(err.type ?? "api_error"),
            code: err.code ? String(err.code) : undefined,
          },
          status: upstreamStatus,
        };
      } else {
        fixtureResponse = { json: parsedResponse, status: upstreamStatus };
      }
    } else {
      // NOTE: base64 embeddings are decoded unconditionally inside
      // buildFixtureResponse regardless of the request's `encoding_format`, so
      // there is no need to re-parse it here — it was a dead param.
      fixtureResponse = buildFixtureResponse(
        parsedResponse,
        upstreamStatus,
        defaults.logger,
        request,
        { provider: providerKey, contentType: ctString, operation: request._endpointType },
        defaults.responsesTools,
        options?.cohereReasoning,
      );
      const finishReason = captureFinishReason(parsedResponse);
      if (finishReason && keepFinishReason()) {
        fixtureResponse = withFinishReason(fixtureResponse, finishReason);
      }
    }
    // A provider's JSON error on an LLM wire is recorded as the provider sent
    // it: a raw fixture replays its status and its own error body as is
    // (Anthropic's `request_id`, Gemini's `code`/`status`, OpenAI's `param`),
    // where the typed `{ error, status }` shape would be re-rendered in
    // aimock's words. Other endpoints keep the typed error shape.
    const errorWire = upstreamStatus >= 400 && parsedResponse !== null ? wire : undefined;
    if (errorWire) {
      fixtureResponse = { raw: { wire: errorWire, status: upstreamStatus, json: parsedResponse } };
    }
    if (options?.recordedEmbeddings === "all" && isEmbeddingResponse(fixtureResponse)) {
      fixtureResponse = withEmbeddingBatch(fixtureResponse, parsedResponse, defaults.logger);
    }
  }

  // A provider error inside a 200 stream is recorded as the provider sent it,
  // like an error status; collapsed, it would replay as a finished answer.
  const rawError =
    wire && collapsed && upstreamStatus < 400 ? rawStreamError(wire, upstreamBody) : undefined;
  const streamError = rawError && keepStreamErrors() ? rawError : undefined;
  if (streamError) fixtureResponse = streamError;

  // Client may have closed its socket before upstream fired `end`.
  // Distinguish two cases based on whether an SSE terminal frame was seen:
  //   - sawDone=true: client closed after consuming `data: [DONE]` or a typed
  //     `transcript.text.done` event.
  //     Upstream ran to completion; the buffered body is intact. Log and
  //     proceed to persist the full fixture.
  //   - sawDone=false: genuine mid-stream abort. The buffered body is partial;
  //     saving it would produce a corrupt fixture. Skip fixture persistence.
  if (clientDisconnected) {
    if (!sawDone) {
      defaults.logger.warn(
        "Client disconnected mid-stream — skipping fixture save to avoid truncated data",
      );
      return "relayed";
    }
    defaults.logger.warn(
      "Client closed connection before upstream end — upstream response completed, recording full fixture",
    );
  }

  // Build RecordedTimings from frame timestamps captured during streaming.
  // Requires at least 2 timestamps (first frame + at least one more) to
  // produce meaningful timing data.
  let recordedTimings: RecordedTimings | undefined;
  if (frameTimestamps.length > 1) {
    const ts = frameTimestamps;
    recordedTimings = {
      ttftMs: ts[0] - streamStartTime,
      interChunkDelaysMs: ts.slice(1).map((t, i) => t - ts[i]),
      totalDurationMs: ts[ts.length - 1] - streamStartTime,
    };
  }

  const matchRequest = defaults.requestTransform ? defaults.requestTransform(request) : request;
  const metadata = buildFixtureMetadata(request, matchRequest, defaults.logger);
  const embeddingRequest = getEmbeddingRequest(request);
  const match: FixtureMatch = {
    ...buildFixtureMatch(matchRequest, defaults.record, defaults.logger),
    ...(embeddingRequest && {
      embeddingRequest: structuredClone(embeddingRequest),
      ...(matchRequest.model !== undefined && { model: matchRequest.model }),
    }),
  };
  // A provider error is one answer in a sequence, never a cached answer: the
  // same request sent again (a retry) goes to the provider and is recorded
  // after it, and replay plays the recorded errors once each, in order, before
  // the answer that followed them (as VCR-style recorders play each recorded
  // interaction once). Successes stay unsequenced and keep answering repeats.
  const upstreamError = upstreamStatus >= 400 || streamError !== undefined;
  if (upstreamError && !record.proxyOnly) {
    match.sequenceIndex = nextErrorSequenceIndex(fixtures, match);
  }
  const fixture: Fixture = {
    match,
    response: fixtureResponse,
    ...(recordedTimings && { recordedTimings }),
    ...(metadata && { metadata }),
  };

  const persistWarnings: string[] = [];
  if (collapsed?.truncated) {
    persistWarnings.push("Stream response was truncated — fixture may be incomplete");
  }
  // Held before it is registered, so no request can match it in between.
  if (upstreamError) holdRecordedError(fixture);
  const persistResult = persistFixture({
    record,
    providerKey,
    testId: getTestId(req),
    fixture,
    fixtures,
    warnings: persistWarnings,
    logger: defaults.logger,
  });
  if (persistResult.kind === "failed") {
    if (!res.headersSent) {
      res.setHeader("X-AIMock-Record-Error", sanitizeHeaderValue(persistResult.error));
    } else {
      defaults.logger.warn(`Cannot set X-AIMock-Record-Error header — headers already sent`);
    }
    defaults.logger.warn(`Response relayed but NOT saved to disk — see error above`);
  }

  // Relay upstream response to client (skip when the response was already
  // streamed progressively by makeUpstreamRequest — headers and body are
  // already on the wire).
  if (streamedToClient) {
    // The hook can't run because the body is already on the wire. Surface
    // the bypass so the caller (typically the chaos layer) can record it —
    // otherwise a configured chaos action silently no-ops on streamed traffic.
    if (options?.beforeWriteResponse && options.onHookBypassed) {
      const bypassReason: "sse_streamed" | "ndjson_streamed" | "binary_streamed" = isBinaryStream
        ? "binary_streamed"
        : ctString.toLowerCase().includes("application/x-ndjson")
          ? "ndjson_streamed"
          : "sse_streamed";
      try {
        options.onHookBypassed(bypassReason);
      } catch (err) {
        defaults.logger.warn(
          `onHookBypassed callback threw: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } else {
    // Give the caller a chance to mutate or replace the response before relay.
    // Used by the chaos layer to turn a successful proxy into a malformed body.
    // `body` is the raw upstream bytes so binary payloads survive round-tripping.
    if (options?.beforeWriteResponse) {
      let handled: boolean | undefined;
      try {
        handled = await options.beforeWriteResponse({
          status: upstreamStatus,
          contentType: ctString,
          body: rawBuffer,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`beforeWriteResponse hook failed for ${providerKey}: ${msg}`);
      }
      if (handled) return "handled_by_hook";
    }

    // A mock answers as the provider did: the client gets the provider's real
    // status, body and content type, success and error alike (a 201 stays
    // 201, a 429 stays 429), as every record/replay tool relays them. Only
    // aimock's OWN failures (upstream unreachable, invalid upstream URL, body
    // over the hard ceiling, no credential) answer with aimock's own 502.
    const relayHeaders: Record<string, string> = {
      "Content-Type": ctString || "application/json",
    };
    res.writeHead(upstreamStatus, relayHeaders);
    // The provider's bytes as sent: `upstreamBody` is their UTF-8 decoding,
    // which would corrupt any binary answer (an image, a file, audio).
    res.end(rawBuffer);
  }

  return "relayed";
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * The raw-fixture wire of a proxied LLM request, from its provider and path:
 * the same wire the LLM handler passes the router, so a recorded raw fixture
 * is offered back to that handler. `undefined` for every other endpoint
 * (embeddings, images, audio, video, ...), which keep the typed error shape.
 */
function rawWireForProxy(providerKey: RecordProviderKey, pathname: string): RawWireId | undefined {
  const p = new URL(pathname, "http://localhost").pathname;
  switch (providerKey) {
    case "openai":
    case "azure":
    case "openrouter":
    case "byteplus":
      if (p.endsWith("/chat/completions")) return "openai-chat";
      if (p.endsWith("/responses")) return "openai-responses";
      return undefined;
    case "anthropic":
      return p.endsWith("/messages") ? "anthropic" : undefined;
    case "gemini":
    case "vertexai":
      return /:(stream)?generateContent$/i.test(p) ? "gemini" : undefined;
    case "gemini-interactions":
      return "gemini-interactions";
    case "bedrock":
      if (/\/converse(-stream)?$/.test(p)) return "bedrock-converse";
      if (/\/invoke(-with-response-stream)?$/.test(p)) return "bedrock-invoke";
      return undefined;
    case "cohere":
      return p.endsWith("/chat") ? "cohere" : undefined;
    case "ollama":
      if (p.endsWith("/api/chat")) return "ollama";
      if (p.endsWith("/api/generate")) return "ollama-generate";
      return undefined;
    default:
      return undefined;
  }
}

/**
 * Decodes a sequence of byte chunks to UTF-8 text for SSE/NDJSON frame
 * splitting on the streamed-capture path. Wraps Node's StringDecoder so a
 * multibyte UTF-8 character (CJK, emoji, ...) whose bytes are split across a
 * TCP chunk boundary buffers across chunks instead of decoding to U+FFFD
 * replacement characters — decoding each chunk independently with
 * Buffer#toString() would corrupt the recorded frame text.
 */
export class StreamingFrameDecoder {
  private decoder = new StringDecoder("utf8");
  /** Decode a chunk, holding back any trailing partial multibyte sequence. */
  write(chunk: Buffer): string {
    return this.decoder.write(chunk);
  }
  /** Flush any buffered bytes once the stream has ended. */
  end(): string {
    return this.decoder.end();
  }
}

/**
 * Sanitize a configured timeout: non-finite or non-positive values fall back
 * to the default. Shared with the OpenRouter-video live lifecycle proxy so
 * `record.upstreamTimeoutMs` is clamped identically on every proxy path.
 */
export function clampTimeout(value: number | undefined, fallback: number): number {
  if (value == null || !Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

/**
 * Sanitize the configured proxy-buffer cap: non-finite or non-positive values
 * fall back to the default. Also hard-clamps to just under V8's max string
 * length so a misconfigured large value can never permit an over-string-limit
 * buffer to reach `.toString()`.
 */
export function clampMaxBufferBytes(value: number | undefined): number {
  if (value == null || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_MAX_PROXY_BUFFER_BYTES;
  }
  return Math.min(value, PROXY_BUFFER_HARD_CEILING);
}

/**
 * Sanitize the configured proxy-buffer frame cap: non-finite or non-positive
 * values fall back to the default. Bounds the count-indexed per-frame state
 * (`frameTimestamps` + parse buffers) that the byte cap cannot bound on its own.
 */
export function clampMaxBufferFrames(value: number | undefined): number {
  // INTENTIONAL DIVERGENCE from journal-max's `0 = unbounded` convention: here
  // 0 (and any non-positive / non-finite value) maps to the DEFAULT cap, never
  // "unbounded". The frame cap exists as leak-safety for never-ending proxy
  // streams; allowing 0 to disable it would reintroduce the exact unbounded
  // per-frame-state growth this cap guards against. Do NOT make 0 mean
  // unbounded.
  if (value == null || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_MAX_PROXY_BUFFER_FRAMES;
  }
  return Math.floor(value);
}

function makeUpstreamRequest(
  target: URL,
  headers: Record<string, string>,
  body: string | Buffer,
  clientRes?: http.ServerResponse,
  method: string = "POST",
  logger?: Logger,
  timeouts?: Pick<RecordConfig, "upstreamTimeoutMs" | "bodyTimeoutMs">,
  maxBufferBytes: number = DEFAULT_MAX_PROXY_BUFFER_BYTES,
  maxBufferFrames: number = DEFAULT_MAX_PROXY_BUFFER_FRAMES,
  /** Whether a frame is a provider error to record: a client may stop reading there. */
  isRecordedError?: (frame: string) => boolean,
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  rawBuffer: Buffer;
  streamedToClient: boolean;
  clientDisconnected: boolean;
  frameTimestamps: number[];
  streamStartTime: number;
  /**
   * True when the upstream response exceeded `maxBufferBytes`. The client still
   * received every byte (the relay is independent of this buffer), but the
   * in-memory buffer was capped, so `body`/`rawBuffer` are partial and the
   * caller MUST skip collapse/recording.
   */
  bufferTruncated: boolean;
  /**
   * Which cap tripped truncation (`"byte"` or `"frame"`), or `undefined` when
   * not truncated. Lets the caller log accurately which budget was exceeded
   * rather than conflating the two.
   */
  truncationCap?: "byte" | "frame";
  /** Total bytes seen from upstream (may exceed the buffered amount when capped). */
  totalBytes: number;
  /**
   * True when a NON-progressive (non-teed) upstream body exceeded the proxy
   * hard ceiling, so the retained `rawBuffer` is PARTIAL. The caller MUST fail
   * loud (502) rather than relay this truncated body as a success status.
   */
  hardCeilingExceeded: boolean;
  /**
   * True when a terminal SSE frame was observed in the upstream stream before
   * the client disconnected. The terminal may be legacy `data: [DONE]` or the
   * typed OpenAI transcription event `transcript.text.done`. When
   * `clientDisconnected` is true AND `sawDone` is true, the stream was
   * logically complete, so the fixture SHOULD be persisted. When `sawDone` is
   * false the disconnect was a genuine mid-stream abort and the fixture MUST
   * NOT be persisted.
   */
  sawDone: boolean;
}> {
  return new Promise((resolve, reject) => {
    const transport = target.protocol === "https:" ? https : http;
    const UPSTREAM_TIMEOUT_MS = clampTimeout(timeouts?.upstreamTimeoutMs, 30_000);
    const BODY_TIMEOUT_MS = clampTimeout(timeouts?.bodyTimeoutMs, 30_000);
    // Capture the moment the request is dispatched (set just before
    // `req.write` below). ttft/total durations are measured from request SEND,
    // not from when upstream HEADERS arrive — basing them on headers-received
    // time would exclude the upstream's time-to-first-byte and understate the
    // recorded time-to-first-token.
    let requestSendTime = 0;
    const req = transport.request(
      target,
      {
        method,
        timeout: UPSTREAM_TIMEOUT_MS,
        headers: {
          ...headers,
          "Content-Length": Buffer.byteLength(body).toString(),
        },
      },
      (res) => {
        res.setTimeout(BODY_TIMEOUT_MS, () => {
          req.destroy(new Error(`Upstream response timed out after ${BODY_TIMEOUT_MS / 1000}s`));
        });
        // Detect streaming content types so we can tee upstream chunks to the
        // client as they arrive rather than buffering the entire stream and
        // replaying it in a single res.end() at the bottom of proxyAndRecord.
        // Buffering collapses every frame into one client-visible write,
        // which defeats progressive rendering in downstream consumers and
        // can trip HTTP idle timeouts on slow calls.
        const ct = res.headers["content-type"];
        const ctStr = pickContentType(ct);
        const ctLower = ctStr.toLowerCase();
        const isSSE = ctLower.includes("text/event-stream");
        const isNDJSON = ctLower.includes("application/x-ndjson");
        const isBinaryEventStream = ctLower.includes("application/vnd.amazon.eventstream");
        const isProgressiveStream = isSSE || isNDJSON || isBinaryEventStream;
        // SSE/NDJSON frame timing capture — timestamps each complete frame
        // so proxyAndRecord can build RecordedTimings for the fixture.
        const frameTimestamps: number[] = [];
        // Measure from request send (see requestSendTime above), falling back to
        // now only if it was somehow not set before the response callback fired.
        const streamStartTime = requestSendTime || Date.now();
        let frameBuffer = "";
        // Decode chunks through a streaming-aware decoder so a multibyte UTF-8
        // character split across a TCP chunk boundary buffers across chunks
        // instead of decoding to U+FFFD replacement characters.
        const frameDecoder = new StreamingFrameDecoder();
        let binaryFrameBuffer = Buffer.alloc(0);

        let streamedToClient = false;
        let clientDisconnected = false;
        // A terminal can be legacy `[DONE]` or typed `transcript.text.done`.
        // Either means a client close before upstream `res.end` is complete.
        let sawDone = false;
        let sawRecordedError = false;
        if (isProgressiveStream && clientRes && !clientRes.headersSent) {
          const relayHeaders: Record<string, string> = {
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
          };
          if (ctStr) relayHeaders["Content-Type"] = ctStr;
          // The provider's real status, as on every relay path.
          clientRes.writeHead(res.statusCode ?? 200, relayHeaders);
          // Flush headers immediately so the client starts parsing frames
          // before the first data chunk arrives.
          if (typeof clientRes.flushHeaders === "function") clientRes.flushHeaders();
          streamedToClient = true;
          clientRes.on("close", () => {
            if (!clientRes.writableFinished) {
              clientDisconnected = true;
              if (!sawDone) {
                // Genuine mid-stream abort — tear down upstream so it stops
                // producing data, and clear all parse state so no partial
                // fixture is persisted. Mirrors the pre-#288 behavior.
                req.destroy();
                res.removeListener("data", onUpstreamData);
                chunks.length = 0;
                bufferedBytes = 0;
                frameTimestamps.length = 0;
                frameBuffer = "";
                binaryFrameBuffer = Buffer.alloc(0);
              } else if (sawRecordedError) {
                // The provider failed and nobody reads on: record what arrived
                // and close upstream, which may never end the stream itself.
                onUpstreamEnd();
                req.destroy();
              }
              // If sawDone is true: client closed after consuming a terminal
              // frame. The upstream is logically complete; let it run to
              // `res.end` so the full body is
              // buffered and the fixture can be persisted. The
              // `!clientDisconnected` guard inside `onUpstreamData` already
              // prevents further writes to the now-closed client socket.
            }
          });
        }
        const chunks: Buffer[] = [];
        // Bound the in-memory buffer used to collapse/journal the response so a
        // single huge proxied stream can neither spike the heap nor build a
        // string past V8's ~512 MiB limit (RangeError: Invalid string length).
        // The client relay below is independent of this buffer, so capping it
        // does NOT truncate what the client receives.
        let bufferedBytes = 0;
        let totalBytes = 0;
        let bufferTruncated = false;
        /** Which cap tripped truncation — surfaced to the caller for an accurate warning. */
        let truncationCap: "byte" | "frame" | undefined;
        // Snapshot the effective hard ceiling once for this request (honors the
        // test-only override). Bounds the non-progressive relay buffer; when the
        // body would exceed it we can neither buffer the full copy nor safely
        // relay the partial one, so the caller fails loud instead of truncating.
        const hardCeiling = effectiveHardCeiling();
        /**
         * True when a NON-progressive upstream body exceeded `hardCeiling`, so
         * the buffered `rawBuffer` is a PARTIAL copy that must NOT be relayed as
         * success. Distinct from `bufferTruncated` (which also covers the
         * under-ceiling over-soft-cap case where the full body IS retained).
         */
        let hardCeilingExceeded = false;
        // Trip truncation: mark the response over-cap so the caller skips
        // collapse/recording, and eagerly drop the accumulated PARSE state
        // (frameTimestamps + frame/binary parse buffers) which only ever feeds
        // recording. Reused by the top-of-callback byte guard AND the per-frame
        // guards inside the SSE/NDJSON and binary splitter loops, so a single
        // coalesced chunk carrying many complete frames cannot overshoot the
        // frame cap before the next data event re-checks.
        //
        // The raw `chunks` array is handled differently by stream shape:
        //  - progressive streams (SSE/NDJSON/binary) are teed to the client
        //    live, so the bytes are already on the wire — `chunks` is freed
        //    immediately and the partial buffer is never relayed.
        //  - non-progressive responses (a single non-stream body) are NOT teed;
        //    the only copy the client can receive is `chunks`, so we KEEP
        //    accumulating it (bounded by HARD_CEILING below) and relay it in
        //    full. We still skip recording — the cap means "don't journal", not
        //    "don't answer the client".
        const tripTruncation = (cap: "byte" | "frame") => {
          bufferTruncated = true;
          truncationCap = cap;
          frameTimestamps.length = 0;
          frameBuffer = "";
          // Intentional: the returned flush string is discarded (frameBuffer was
          // just cleared and recording is skipped), but `.end()` releases any
          // partial-multibyte bytes the StringDecoder is internally holding — so
          // this frees decoder state rather than being dead cleanup.
          frameDecoder.end();
          binaryFrameBuffer = Buffer.alloc(0);
          if (isProgressiveStream) {
            chunks.length = 0;
            bufferedBytes = 0;
          }
          // State which cap tripped accurately (do not conflate the two caps),
          // and report the relay truthfully — the client received every byte on
          // the streamed path and, post-fix, on the non-streamed path too.
          const detail =
            cap === "byte"
              ? `byte cap (${maxBufferBytes} bytes)`
              : `frame cap (${maxBufferFrames} frames)`;
          logger?.warn(
            `Upstream response exceeded the proxy buffer ${detail} — relaying full body to client, but skipping in-memory collapse/recording to bound memory`,
          );
        };
        const onUpstreamData = (chunk: Buffer) => {
          totalBytes += chunk.length;
          // Trip truncation on EITHER bytes OR frame count. The byte cap alone
          // never bounds `frameTimestamps` (count-indexed, not byte-sized) nor a
          // never-completing parse buffer, so a long-lived / never-ending stream
          // would otherwise grow per-frame state forever. `frameTimestamps.length`
          // is the running complete-frame count. `>=` (not `>`) so we never
          // retain MORE than `maxBufferFrames` frames — see the "maximum N
          // frames retained" contract on DEFAULT_MAX_PROXY_BUFFER_FRAMES.
          if (!bufferTruncated && bufferedBytes + chunk.length > maxBufferBytes) {
            tripTruncation("byte");
          } else if (!bufferTruncated && frameTimestamps.length >= maxBufferFrames) {
            tripTruncation("frame");
          }
          // Buffer the raw bytes. Under cap: always. Over cap on a progressive
          // stream: never (bytes are already teed live; chunks was freed). Over
          // cap on a NON-progressive response: keep buffering for the relay —
          // it has no live tee, so `chunks` is the only copy the client can get
          // — but hard-cap it at HARD_CEILING (well under V8's max string
          // length) so the eventual rawBuffer.toString() relay can never throw
          // RangeError: Invalid string length.
          if (!bufferTruncated) {
            chunks.push(chunk);
            bufferedBytes += chunk.length;
          } else if (!isProgressiveStream) {
            if (bufferedBytes + chunk.length <= hardCeiling) {
              chunks.push(chunk);
              bufferedBytes += chunk.length;
            } else {
              // The non-progressive relay copy would exceed the hard ceiling.
              // We CANNOT relay the full body (it can't be buffered safely) and
              // MUST NOT relay the partial buffer as a success — flag it so the
              // caller fails loud (502) instead of presenting a truncated 2xx.
              hardCeilingExceeded = true;
            }
          }

          // Capture per-frame timestamps for SSE/NDJSON streams. Gated on
          // !bufferTruncated so per-frame parse/timing state stops growing once
          // the cap trips (the byte/frame guard above already freed it).
          // TCP data events don't align with SSE frames — buffer and
          // split on the protocol delimiter to timestamp each complete frame.
          if (!bufferTruncated && (isSSE || isNDJSON)) {
            frameBuffer += frameDecoder.write(chunk);
            // Split on the protocol delimiter, tolerating CRLF line endings.
            // The SSE spec permits CRLF, and some upstreams/proxies emit
            // \r\n\r\n (SSE) or \r\n (NDJSON) frame boundaries. An LF-only
            // split would see the whole CRLF stream as a single frame and
            // lose per-frame timing. The last split element (a partial frame
            // tail) stays buffered, exactly as with a string delimiter.
            const delimiter = isNDJSON ? /\r?\n/ : /\r?\n\r?\n/;
            const parts = frameBuffer.split(delimiter);
            // All complete frames (everything except the last part which
            // may be incomplete). Enforce the frame cap PER-FRAME: a single
            // coalesced chunk can carry many complete frames, so checking only
            // at the top of the callback would let one event push them all and
            // overshoot the cap unbounded. Trip + bail mid-loop instead.
            for (let fi = 0; fi < parts.length - 1; fi++) {
              if (frameTimestamps.length >= maxBufferFrames) {
                tripTruncation("frame");
                break;
              }
              const frame = parts[fi].trim();
              if (frame.length > 0) {
                frameTimestamps.push(Date.now());
                // Track typed and legacy terminal frames so the client-close
                // handler can distinguish a complete stream from an abort.
                if (isRecordedError?.(frame)) sawRecordedError = true;
                if (sawRecordedError || isTerminalSSEFrame(frame)) sawDone = true;
              }
            }
            // Last part stays in buffer (may be incomplete). Skip when the
            // per-frame guard just tripped — tripTruncation already cleared it.
            if (!bufferTruncated) {
              frameBuffer = parts[parts.length - 1];
            }
          }

          // Binary EventStream frame boundary detection — parse the 4-byte
          // total-length prefix to detect complete frames without decoding
          // frame contents (CRC validation happens in stream-collapse).
          // Also gated on !bufferTruncated so binaryFrameBuffer stops growing
          // once the cap trips.
          if (!bufferTruncated && isBinaryEventStream) {
            // Count the binary parse buffer's growth toward the byte cap.
            // binaryFrameBuffer is a SECOND, parallel copy of the bytes (the
            // raw `chunks` array also holds them), so without this a
            // never-completing / malformed (`totalLen<12`) frame — which pushes
            // no frameTimestamps — would let a full second copy accumulate up
            // to the byte cap, peaking at ~2× the configured cap. Trip on the
            // COMBINED footprint so the byte cap bounds both copies together.
            // NOTE: `bufferedBytes` ALREADY includes the current `chunk.length`
            // (added in the raw-buffer accumulation above), so the combined
            // footprint is `bufferedBytes + binaryFrameBuffer.length`. Adding
            // `chunk.length` again would double-count it and trip the cap one
            // chunk early (matching the L<byte-guard> accounting at the top).
            if (bufferedBytes + binaryFrameBuffer.length > maxBufferBytes) {
              tripTruncation("byte");
            } else {
              binaryFrameBuffer = Buffer.concat([binaryFrameBuffer, chunk]);
              while (binaryFrameBuffer.length >= 4) {
                if (frameTimestamps.length >= maxBufferFrames) {
                  // Per-frame cap: a single chunk can complete many binary
                  // frames; trip mid-loop rather than overshoot.
                  tripTruncation("frame");
                  break;
                }
                const totalLen = binaryFrameBuffer.readUInt32BE(0);
                if (totalLen < 12 || binaryFrameBuffer.length < totalLen) break;
                frameTimestamps.push(Date.now());
                binaryFrameBuffer = binaryFrameBuffer.subarray(totalLen);
              }
            }
          }

          if (
            streamedToClient &&
            clientRes &&
            !clientDisconnected &&
            !clientRes.destroyed &&
            !clientRes.writableEnded
          ) {
            try {
              clientRes.write(chunk);
            } catch (writeErr) {
              logger?.debug(
                `Failed to relay chunk to client: ${writeErr instanceof Error ? writeErr.message : "unknown"}`,
              );
              clientDisconnected = true;
            }
          }
        };
        const onUpstreamEnd = () => {
          if (res.socket) res.setTimeout(0);
          // Flush remaining text frame buffer — captures the last frame if
          // the stream ended without a trailing delimiter. Binary EventStream
          // frames are length-prefixed so partial frames at end-of-stream are
          // genuinely incomplete and should not be timestamped. Skipped when
          // truncated: the decoder/parse buffer were already drained+cleared on
          // the trip, and recording is skipped, so there is nothing to flush.
          if (!bufferTruncated && (isSSE || isNDJSON)) {
            // Drain any bytes the decoder buffered for an incomplete multibyte
            // sequence so the final frame text is complete before we test it.
            frameBuffer += frameDecoder.end();
            if (frameBuffer.trim().length > 0) {
              frameTimestamps.push(Date.now());
            }
          }
          const rawBuffer = Buffer.concat(chunks);
          if (
            streamedToClient &&
            clientRes &&
            !clientDisconnected &&
            !clientRes.destroyed &&
            !clientRes.writableEnded
          ) {
            try {
              clientRes.end();
            } catch (endErr) {
              logger?.debug(
                `Failed to end client response: ${endErr instanceof Error ? endErr.message : "unknown"}`,
              );
            }
          }
          // Decide the string `body`:
          //  - not truncated: stringify the full buffer as usual.
          //  - truncated PROGRESSIVE stream: `chunks` was freed on the trip, so
          //    rawBuffer is empty; skip toString to keep the path allocation-free
          //    (the client already got every byte via the live tee).
          //  - truncated NON-progressive response: we deliberately kept the full
          //    bytes (bounded by HARD_CEILING) so they can be relayed — stringify
          //    them so proxyAndRecord can `res.end(body)` the real response.
          const bodyString =
            !bufferTruncated || (bufferTruncated && !streamedToClient) ? rawBuffer.toString() : "";
          resolve({
            status: res.statusCode ?? 500,
            headers: res.headers,
            body: bodyString,
            rawBuffer,
            streamedToClient,
            clientDisconnected,
            frameTimestamps,
            streamStartTime,
            bufferTruncated,
            truncationCap,
            totalBytes,
            hardCeilingExceeded,
            sawDone,
          });
        };
        res.on("data", onUpstreamData);
        res.on("error", reject);
        res.on("end", onUpstreamEnd);
      },
    );
    req.on("timeout", () => {
      req.destroy(
        new Error(
          // This message reaches the log and the client's 502 body: a credential
          // query parameter forwarded with inbound auth off must not appear.
          `Upstream request timed out after ${UPSTREAM_TIMEOUT_MS / 1000}s: ${redactUrlCredentials(target.href)}`,
        ),
      );
    });
    req.on("error", reject);
    // Stamp the send time immediately before dispatching the body so ttft and
    // total-duration are measured from request send, not headers-received.
    requestSendTime = Date.now();
    req.write(body);
    req.end();
  });
}

/**
 * Warn about what a collapse could not keep: a truncated input (with
 * `truncatedWarning`), dropped chunks, unparseable harmony tokens and native
 * citation metadata that was not recorded.
 */
function logCollapseWarnings(
  logger: Logger | undefined,
  collapsed: CollapseResult,
  truncatedWarning: string,
): void {
  if (collapsed.truncated) {
    logger?.warn(truncatedWarning);
  }
  if (collapsed.droppedChunks && collapsed.droppedChunks > 0) {
    logger?.warn(
      `${collapsed.droppedChunks} chunk(s) dropped during stream collapse${collapsed.firstDroppedSample ? ` — first: ${collapsed.firstDroppedSample}` : ""}`,
    );
  }
  if (collapsed.harmonyUnparsed) {
    logger?.warn(
      `Harmony tokens present but unparseable — content preserved verbatim${collapsed.harmonyNote ? ` (${collapsed.harmonyNote})` : ""}`,
    );
  }
  if (collapsed.citationNote) {
    logger?.warn(`Native citation metadata not recorded — ${collapsed.citationNote}`);
  }
}

/** Sanitize a collapsed function call before it is persisted: string `name` and `arguments`. */
function sanitizeRecordedToolCall(tc: ToolCall): ToolCall {
  return { ...tc, name: tc.name ?? "", arguments: tc.arguments ?? "{}" };
}

/**
 * Coerce a tool call's `arguments` field into the string the fixture contract
 * requires (types.ts `ToolCall.arguments: string`). When the upstream omits the
 * arguments field entirely, `JSON.stringify(undefined)` yields the JS value
 * `undefined` (not a string), which then gets dropped on disk-write and breaks
 * cross-provider replay through the OpenAI streaming path. Coalesce to "{}" so
 * `arguments` is ALWAYS a string, matching the streaming recorder's behavior.
 */
function toToolCallArguments(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw === undefined || raw === null) return "{}";
  return JSON.stringify(raw);
}

/**
 * Sanitize a provider-reported `usage` object into the fixture
 * `response.usage` override shape (#368).
 *
 * The recorder persists real upstream usage so replay can serve the provider's
 * ACTUAL token counts (instead of the `ceil(len/4)` estimate) and OpenRouter's
 * `cost` — which previously never survived recording at all. Upstream usage is
 * provider-specific and forward-extending, so this passes fields through rather
 * than whitelisting them, but only in the shapes the fixture contract accepts:
 *
 * - numeric scalars (`prompt_tokens`, `cost`, `native_tokens_prompt`, …) — kept
 * - `is_byok` boolean — kept
 * - the documented breakdown objects — kept, with non-numeric inner fields
 *   dropped (the load-time validator rejects those, and a fixture the recorder
 *   writes must always load)
 * - anything else (strings, arrays, nulls, unknown objects) — DROPPED, because
 *   `fixture-loader.ts` errors on a non-numeric extra `usage` key and a recorded
 *   fixture that fails validation is worse than one missing an exotic field
 *
 * Returns `undefined` when nothing survives, so the caller omits `usage`
 * entirely and keeps pre-#368 fixtures byte-identical.
 */
export function sanitizeRecordedUsage(raw: unknown): ResponseOverrides["usage"] | undefined {
  return captureUsage({ family: "final", stage: "final", observation: raw });
}

/** Adds the recorded finish reason to a text or tool-call response, so a cut-off reply replays as one. */
function withFinishReason(response: FixtureResponse, finishReason?: "length"): FixtureResponse {
  const isTurn = "content" in response || "toolCalls" in response;
  // An audio response can carry text and tool calls too, but no finish reason.
  if (!finishReason || !isTurn || "audio" in response) return response;
  return { ...response, finishReason };
}

/**
 * Add every vector of an OpenAI embeddings list, and its usage, to the recorded
 * response. Vectors follow `data[].index` when the indexes are exactly 0..n-1,
 * else the order of the list. A list with an unreadable vector stays as recorded.
 */
function withEmbeddingBatch(
  response: EmbeddingResponse,
  parsed: unknown,
  logger: Logger,
): EmbeddingResponse {
  const { data, usage: rawUsage } = parsed as { data?: unknown; usage?: unknown };
  if (!Array.isArray(data)) return response;
  const items = data as Array<{ index?: unknown; embedding?: unknown } | null>;
  const byIndex = items.map((_, i) => items.find((item) => item?.index === i));
  const ordered = byIndex.every((item) => item !== undefined) ? byIndex : items;

  const embeddings: number[][] = [];
  for (const [i, item] of ordered.entries()) {
    const raw = item?.embedding;
    const vector = typeof raw === "string" ? decodeFloat32Base64(raw) : raw;
    if (!Array.isArray(vector) || !vector.every(Number.isFinite)) {
      logger.warn(`Could not read embedding ${i} of ${items.length}, recording only the first`);
      return response;
    }
    embeddings.push(vector as number[]);
  }
  const usage = sanitizeRecordedUsage(rawUsage);
  return {
    ...response,
    embedding: embeddings[0],
    embeddingBatch: { embeddings, ...(usage && { usage }) },
  };
}

/**
 * Detect the response format from the parsed upstream JSON and convert
 * it into an aimock FixtureResponse.
 */
function buildFixtureResponse(
  parsed: unknown,
  status: number,
  logger?: Logger,
  request?: ChatCompletionRequest,
  captureContext: { provider?: RecordProviderKey; contentType?: string; operation?: string } = {},
  responsesTools?: ResponsesToolsMode,
  cohereReasoning?: AimockPolicy["cohereReasoning"],
): FixtureResponse {
  if (parsed === null || parsed === undefined) {
    // Raw / unparseable response — save as error
    return {
      error: { message: "Upstream returned non-JSON response", type: "proxy_error" },
      status,
    };
  }

  const obj = parsed as Record<string, unknown>;

  // Error response — only match the actual { error: { message: "..." } } shape
  // used by OpenAI/Anthropic/etc., not arbitrary truthy `.error` fields.
  if (
    typeof obj.error === "object" &&
    obj.error !== null &&
    typeof (obj.error as Record<string, unknown>).message === "string"
  ) {
    const err = obj.error as Record<string, unknown>;
    return {
      error: {
        message: String(err.message ?? "Unknown error"),
        type: String(err.type ?? "api_error"),
        code: err.code ? String(err.code) : undefined,
      },
      status,
    };
  }

  // OpenAI embeddings: { data: [{ embedding: [...] }] }
  if (Array.isArray(obj.data) && obj.data.length > 0) {
    const first = obj.data[0] as Record<string, unknown>;
    if (Array.isArray(first.embedding)) {
      return { embedding: first.embedding as number[] };
    }
    // A string embedding is a base64-packed Float32 array. Decode it regardless
    // of whether the request echoed `encoding_format: "base64"` — some providers
    // return base64 without the client having asked for it, and gating on the
    // request echo silently drops a valid embedding into the error fixture.
    if (typeof first.embedding === "string") {
      const buf = Buffer.from(first.embedding, "base64");
      if (buf.byteLength === 0 || buf.byteLength % 4 !== 0) {
        // Malformed base64 (not a whole number of Float32s). Don't silently
        // return a valid-looking zero-dimension embedding — log it and fall
        // through to the generic error fixture so the loss is diagnosable.
        logger?.warn(
          `Could not decode base64 embedding (byteLength=${buf.byteLength} is not a positive multiple of 4)`,
        );
      } else {
        // Uint8Array constructor copies Buffer data to a fresh ArrayBuffer at offset 0,
        // guaranteeing the alignment Float32Array requires.
        const copied = new Uint8Array(buf);
        const floats = new Float32Array(copied.buffer, 0, buf.byteLength / 4);
        return { embedding: Array.from(floats) };
      }
    }
    // OpenAI image generation: { created, data: [{ url, b64_json, revised_prompt }] }
    // Enter the branch when ANY item carries media — not just data[0]. A batch
    // whose first element lacks both url and b64_json (e.g. a partial/placeholder
    // entry) but whose later element HAS one would otherwise skip the branch and
    // fall through to the error fixture, silently dropping every captured image.
    if ((obj.data as Array<Record<string, unknown>>).some((item) => item.url || item.b64_json)) {
      // Map only items that actually carry media (url or b64_json). A later item
      // lacking both — including one whose `b64_json` is an empty string — would
      // otherwise produce an empty {} image entry (all the conditional spreads
      // are skipped) — silent fidelity loss.
      const dataItems = obj.data as Array<Record<string, unknown>>;
      const images = dataItems
        .filter((item) => item.url || item.b64_json)
        .map((item) => ({
          ...(item.url ? { url: String(item.url) } : {}),
          ...(item.b64_json ? { b64Json: String(item.b64_json) } : {}),
          ...(item.revised_prompt ? { revisedPrompt: String(item.revised_prompt) } : {}),
        }));
      // Surface any dropped items (e.g. empty-string b64_json placeholders) so
      // the fidelity loss is diagnosable rather than silent.
      const droppedCount = dataItems.length - images.length;
      if (droppedCount > 0) {
        logger?.warn(
          `Dropped ${droppedCount} image item(s) from batch lacking a non-empty url or b64_json`,
        );
      }
      if (images.length === 1) {
        return { image: images[0] };
      }
      return { images };
    }
  }

  // Gemini Imagen: { predictions: [...] }
  if (Array.isArray(obj.predictions)) {
    const images = (obj.predictions as Array<Record<string, unknown>>).map((p) => ({
      ...(p.bytesBase64Encoded ? { b64Json: String(p.bytesBase64Encoded) } : {}),
      ...(p.mimeType ? { mimeType: String(p.mimeType) } : {}),
    }));
    if (images.length === 1) {
      return { image: images[0] };
    }
    return { images };
  }

  // OpenAI transcription: { text: "...", ... }. Modern gpt-transcribe
  // responses may be the minimal { text, languages?, usage? } shape, so trust
  // that shape only on an audio transcription/translation request. Other
  // endpoints still need the legacy markers to avoid misclassifying text APIs.
  const isTranscriptionRequest =
    request?._endpointType === "transcription" || request?._endpointType === "translation";
  const looksLikeTranscription =
    typeof obj.text === "string" &&
    (isTranscriptionRequest ||
      obj.task === "transcribe" ||
      (obj.language !== undefined && obj.duration !== undefined)) &&
    !("choices" in obj) &&
    !("candidates" in obj) &&
    !("object" in obj) &&
    !("message" in obj) &&
    !("outputs" in obj);
  if (looksLikeTranscription) {
    const transcriptionUsage = captureUsage({
      ...captureContext,
      family: "transcription",
      stage: "nonstream",
      observation: obj,
    });
    const transcriptionUsageSpread = transcriptionUsage ? { usage: transcriptionUsage } : {};
    return {
      transcription: {
        text: obj.text as string,
        ...(obj.language ? { language: String(obj.language) } : {}),
        ...(Array.isArray(obj.languages)
          ? {
              languages: obj.languages
                .filter(
                  (language): language is Record<string, unknown> =>
                    typeof language === "object" &&
                    language !== null &&
                    typeof language.code === "string",
                )
                .map((language) => ({ code: language.code as string })),
            }
          : {}),
        ...(obj.duration !== undefined ? { duration: Number(obj.duration) } : {}),
        ...transcriptionUsageSpread,
        ...(Array.isArray(obj.words) ? { words: obj.words } : {}),
        ...(Array.isArray(obj.segments) ? { segments: obj.segments } : {}),
      },
    };
  }

  // Gemini Interactions: { id, status, outputs: [{ type: "text", text }, { type: "function_call", name, arguments }] }
  if (
    Array.isArray(obj.outputs) &&
    obj.outputs.length > 0 &&
    !("choices" in obj) &&
    !("content" in obj) &&
    !("candidates" in obj)
  ) {
    const capturedUsage = captureUsage({
      ...captureContext,
      family: "interactions",
      stage: "nonstream",
      observation: obj,
    });
    const usageSpread = capturedUsage ? { usage: capturedUsage } : {};
    const outputs = obj.outputs as Array<Record<string, unknown>>;
    const fnCallOutputs = outputs.filter((o) => o.type === "function_call");
    const textOutputs = outputs.filter((o) => o.type === "text" && typeof o.text === "string");
    const hasToolCalls = fnCallOutputs.length > 0;
    const joinedText = textOutputs.map((o) => String(o.text ?? "")).join("");
    const hasContent = joinedText.length > 0;

    if (hasToolCalls) {
      const toolCalls: ToolCall[] = fnCallOutputs.map((o) => ({
        name: String(o.name),
        arguments: toToolCallArguments(o.arguments),
        ...(o.id ? { id: String(o.id) } : {}),
      }));
      if (hasContent) {
        return { ...usageSpread, content: joinedText, toolCalls };
      }
      return { ...usageSpread, toolCalls };
    }
    if (hasContent) {
      return { ...usageSpread, content: joinedText };
    }
    // Recognized Gemini Interactions shape but empty content
    return { ...usageSpread, content: "" };
  }

  // OpenAI video generation: { id, status, ... }
  // Guard against false positives: many API responses have `id` + `status` fields
  // (e.g. chat completions, Anthropic messages). Reject if the response has fields
  // that indicate a known non-video format.
  if (
    typeof obj.id === "string" &&
    typeof obj.status === "string" &&
    (obj.status === "completed" || obj.status === "in_progress" || obj.status === "failed") &&
    !("choices" in obj) &&
    !("content" in obj) &&
    !("candidates" in obj) &&
    !("message" in obj) &&
    !("data" in obj) &&
    !("object" in obj) &&
    !("outputs" in obj) &&
    !("model" in obj) &&
    !("response" in obj) &&
    !("done" in obj) &&
    !("usage" in obj) &&
    !("error" in obj)
  ) {
    if (obj.status === "completed" && obj.url) {
      return {
        video: {
          id: String(obj.id),
          status: "completed" as const,
          url: String(obj.url),
        },
      };
    }
    return {
      video: {
        id: String(obj.id),
        status: obj.status === "failed" ? ("failed" as const) : ("processing" as const),
      },
    };
  }

  // Direct embedding: { embedding: [...] }
  if (Array.isArray(obj.embedding)) {
    return { embedding: obj.embedding as number[] };
  }

  // gemini
  const geminiEmbedding = obj.embedding as Record<string, unknown> | null | undefined;
  if (typeof geminiEmbedding === "object" && Array.isArray(geminiEmbedding?.values)) {
    return { embedding: geminiEmbedding.values as number[] };
  }

  // cohere: float wins, then base64 (little-endian float32) decoded back to
  // floats, then the first array-valued type (an integer-only reply). Next
  // to float or base64, the integer types are kept exactly in
  // embeddingsByType; an integer-only reply records `embedding` alone.
  if (typeof obj.embeddings === "object" && obj.embeddings !== null) {
    const byType = obj.embeddings as Record<string, unknown>;
    const first = (vectors: unknown) => (Array.isArray(vectors) ? vectors[0] : undefined);
    const float = first(byType.float);
    const base64 = first(byType.base64);
    const decoded = typeof base64 === "string" ? decodeFloat32Base64(base64) : null;
    const vector = Array.isArray(float)
      ? float
      : (decoded ?? Object.values(byType).map(first).find(Array.isArray));
    if (vector) {
      const exact =
        Array.isArray(float) || decoded
          ? COHERE_INTEGER_EMBEDDING_TYPES.flatMap((type) => {
              const values = first(byType[type]);
              return Array.isArray(values) ? [[type, values as number[]] as const] : [];
            })
          : [];
      return exact.length > 0
        ? { embedding: vector as number[], embeddingsByType: Object.fromEntries(exact) }
        : { embedding: vector as number[] };
    }
  }

  // OpenAI chat completion: { choices: [{ message: { content, tool_calls } }] }
  if (Array.isArray(obj.choices) && obj.choices.length > 0) {
    const choice = obj.choices[0] as Record<string, unknown>;
    const message = choice.message as Record<string, unknown> | undefined;
    if (message) {
      const hasToolCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
      const hasContent = typeof message.content === "string" && message.content.length > 0;

      // Reasoning is exposed under different keys across OpenAI-compatible
      // providers: OpenAI/vLLM use `reasoning_content`, while DeepSeek and
      // OpenRouter use `reasoning`. Read both (preferring `reasoning_content`)
      // so a reasoning turn is not silently dropped on the latter providers.
      const openaiReasoning =
        typeof message.reasoning_content === "string" && message.reasoning_content.length > 0
          ? message.reasoning_content
          : typeof message.reasoning === "string" && message.reasoning.length > 0
            ? message.reasoning
            : undefined;

      // Provider-reported usage from the non-streaming envelope (#368), at
      // parity with the collapsed-stream path (both capture usage for
      // OpenAI-compatible providers only — only `collapseOpenAISSE` sets
      // `CollapseResult.usage`): replay then serves the real token counts rather
      // than the `ceil(len/4)` estimate, and OpenRouter's `usage.cost` survives
      // recording. Omitted when upstream sent no usage.
      const openaiUsage = captureUsage({
        ...captureContext,
        family: "openai",
        stage: "nonstream",
        observation: obj,
      });
      const usageSpread = openaiUsage ? { usage: openaiUsage } : {};

      if (hasToolCalls) {
        const toolCalls: ToolCall[] = (message.tool_calls as Array<Record<string, unknown>>).map(
          (tc) => {
            const fn = tc.function as Record<string, unknown>;
            return {
              name: String(fn.name),
              arguments: toToolCallArguments(fn.arguments),
              ...(tc.id ? { id: String(tc.id) } : {}),
            };
          },
        );
        if (hasContent) {
          return {
            content: message.content as string,
            toolCalls,
            ...(openaiReasoning ? { reasoning: openaiReasoning } : {}),
            ...usageSpread,
          };
        }
        return {
          toolCalls,
          ...(openaiReasoning ? { reasoning: openaiReasoning } : {}),
          ...usageSpread,
        };
      }
      // Text content only
      if (hasContent) {
        return {
          content: message.content as string,
          ...(openaiReasoning ? { reasoning: openaiReasoning } : {}),
          ...usageSpread,
        };
      }
      // Recognized OpenAI shape but empty content (e.g. content filtering, zero max_tokens)
      return {
        content: "",
        ...(openaiReasoning ? { reasoning: openaiReasoning } : {}),
        ...usageSpread,
      };
    }
  }

  // responses
  if (Array.isArray(obj.output)) {
    const collapsed = collapseResponsesJSON(obj);
    logCollapseWarnings(
      logger,
      collapsed,
      "Responses JSON body exceeded the collapse limit — response may be truncated",
    );
    const shaped =
      responsesTools === "extended" ? collapsed : withoutResponsesToolFields(collapsed);
    const hasTools = !!shaped.toolCalls?.length || !!shaped.customToolCalls?.length;
    // A cited empty-text turn is complete: its citations ride on the blocks.
    if (
      !shaped.content &&
      !hasTools &&
      !shaped.files?.length &&
      ![...(shaped.blocks ?? []), ...(shaped.responsesBlocks ?? [])].some(hasNativeCitations)
    ) {
      logger?.warn("Responses JSON collapse produced empty content — fixture may be incomplete");
    }
    return {
      ...(shaped.content || !hasTools ? { content: shaped.content ?? "" } : {}),
      ...(hasTools ? { toolCalls: (shaped.toolCalls ?? []).map(sanitizeRecordedToolCall) } : {}),
      ...(shaped.customToolCalls?.length ? { customToolCalls: shaped.customToolCalls } : {}),
      ...(shaped.responsesBlocks
        ? { responsesBlocks: shaped.responsesBlocks }
        : shaped.blocks
          ? { blocks: shaped.blocks }
          : {}),
      ...(shaped.files?.length ? { files: shaped.files } : {}),
      ...(shaped.reasoning ? { reasoning: shaped.reasoning } : {}),
      ...(shaped.webSearches?.length ? { webSearches: shaped.webSearches } : {}),
      ...(shaped.usage ? { usage: shaped.usage } : {}),
    };
  }

  // Anthropic: { content: [{ type: "text", text: "..." }] } or tool_use
  if (Array.isArray(obj.content) && (obj.content.length > 0 || obj.type === "message")) {
    const capturedUsage = captureUsage({
      ...captureContext,
      family: "anthropic",
      stage: "nonstream",
      observation: obj,
    });
    const usageSpread = capturedUsage ? { usage: capturedUsage } : {};
    const blocks = obj.content as Array<Record<string, unknown>>;
    const toolUseBlocks = blocks.filter((b) => b.type === "tool_use");
    const textBlocks = blocks.filter((b) => b.type === "text" && typeof b.text === "string");
    const thinkingBlocks = blocks.filter((b) => b.type === "thinking");
    // A `redacted_thinking` block carries its encrypted reasoning in an opaque
    // `data` string; collect the SURVIVING (non-empty) payloads in content-array
    // order for the persisted fixture so the recorded turn round-trips its
    // redacted blocks (mirrors the streaming collapse path; see
    // capturedRedactedData for the non-empty rule — empty-data blocks are dropped
    // from the payload).
    const redactedThinking = blocks
      .map((b) => capturedRedactedData(b))
      .filter((data): data is string => data !== undefined);
    const hasToolCalls = toolUseBlocks.length > 0;
    const joinedText = textBlocks.map((b) => String(b.text ?? "")).join("");
    const hasContent = joinedText.length > 0;
    const anthropicReasoning =
      thinkingBlocks.length > 0
        ? thinkingBlocks.map((b) => String(b.thinking ?? "")).join("")
        : undefined;
    // The real cryptographic signature is carried with or without plaintext
    // (Claude's newer models omit the thinking text by default and send it
    // encrypted in the signature alone), matching the streaming recorder.
    // Multi-thinking-block parity: collapseAnthropicSSE
    // overwrites reasoningSignature on every signature_delta (last-signature-wins),
    // and a thinking block that streams NO signature_delta leaves the prior value
    // intact. Mirror both: take the LAST block that actually carries a signature, so
    // a block missing one does not clobber an earlier signature.
    const anthropicReasoningSignature = (() => {
      let sig: string | undefined;
      for (const b of thinkingBlocks) {
        if (typeof b.signature === "string") sig = String(b.signature);
      }
      return sig;
    })();
    // Carry the real Anthropic thinking-block signature; redacted blocks carry
    // their OWN encrypted reasoning so they are carried independently of any
    // plaintext `reasoning`. Both mirror the streaming spreads in proxyAndRecord.
    const reasoningSignatureSpread = anthropicReasoningSignature
      ? { reasoningSignature: anthropicReasoningSignature }
      : {};
    const redactedThinkingSpread = redactedThinking.length > 0 ? { redactedThinking } : {};
    const toToolCall = (b: Record<string, unknown>): ToolCall => ({
      name: String(b.name),
      arguments: toToolCallArguments(b.input),
      ...(b.id ? { id: String(b.id) } : {}),
    });
    // A cited turn adds `blocks`: the text and tool calls below, in that
    // order, with each text block's citations.
    const citations = new CitationRecording("anthropic");
    citations.anthropicJSON(blocks);
    const cited = citations.attach({
      content: joinedText,
      ...(hasToolCalls ? { toolCalls: toolUseBlocks.map(toToolCall) } : {}),
    });
    if (cited.citationNote) {
      logger?.warn(`Native citation metadata not recorded — ${cited.citationNote}`);
    }
    const citedSpread = cited.blocks?.some(hasNativeCitations) ? { blocks: cited.blocks } : {};

    if (hasToolCalls) {
      const toolCalls: ToolCall[] = toolUseBlocks.map(toToolCall);
      // Anthropic server-side tool searches, served before the calls to the tools they found.
      const toolSearches = recordedToolSearches(blocks);
      const toolSearchesSpread = toolSearches.length > 0 ? { toolSearches } : {};
      if (hasContent) {
        return {
          ...usageSpread,
          content: joinedText,
          toolCalls,
          ...(anthropicReasoning ? { reasoning: anthropicReasoning } : {}),
          ...reasoningSignatureSpread,
          ...redactedThinkingSpread,
          ...toolSearchesSpread,
          ...citedSpread,
        };
      }
      return {
        ...usageSpread,
        toolCalls,
        ...(anthropicReasoning ? { reasoning: anthropicReasoning } : {}),
        ...reasoningSignatureSpread,
        ...redactedThinkingSpread,
        ...toolSearchesSpread,
        ...citedSpread,
      };
    }
    if (hasContent) {
      return {
        ...usageSpread,
        content: joinedText,
        ...(anthropicReasoning ? { reasoning: anthropicReasoning } : {}),
        ...reasoningSignatureSpread,
        ...redactedThinkingSpread,
        ...citedSpread,
      };
    }
    // A cited empty-text turn is complete: its citations ride on the blocks.
    if (!citedSpread.blocks) {
      logger?.warn("Anthropic JSON collapse produced empty content — fixture may be incomplete");
    }
    return {
      ...usageSpread,
      content: "",
      ...(anthropicReasoning ? { reasoning: anthropicReasoning } : {}),
      ...reasoningSignatureSpread,
      ...redactedThinkingSpread,
      ...citedSpread,
    };
  }

  // Gemini: { candidates: [{ content: { parts: [{ text: "..." }] } }] }
  if (Array.isArray(obj.candidates) || isPlainObject(obj.promptFeedback)) {
    const candidate = (obj.candidates as unknown[] | undefined)?.[0];
    const content = isPlainObject(candidate) ? candidate.content : undefined;
    const capturedUsage = captureUsage({
      ...captureContext,
      family: "gemini",
      stage: "nonstream",
      observation: obj,
    });
    const usageSpread = capturedUsage ? { usage: capturedUsage } : {};
    const parts: Array<Record<string, unknown>> =
      isPlainObject(content) && Array.isArray(content.parts) ? content.parts : [];

    // Audio inlineData parts take priority over text. Key on the PRESENCE of
    // `inlineData.data` rather than solely on the mimeType: an audio part can
    // arrive with a missing or unexpected mimeType, and filtering strictly on
    // an `audio/` prefix would then drop a part that genuinely carries audio
    // bytes, producing an empty b64Json. A NON-audio mimeType (e.g. `image/`)
    // still routes elsewhere, so image inlineData is not misclassified — only
    // an explicit `audio/` prefix OR a missing/blank mimeType counts as audio.
    const audioParts = parts.filter((p: Record<string, unknown>) => {
      const inline = p.inlineData as Record<string, unknown> | undefined;
      if (
        inline === undefined ||
        inline === null ||
        typeof inline.data !== "string" ||
        inline.data.length === 0
      ) {
        return false;
      }
      const mt = inline.mimeType;
      if (typeof mt === "string" && mt.length > 0) {
        return mt.startsWith("audio/");
      }
      // Missing/blank mimeType but data present → treat as audio.
      return true;
    });
    if (audioParts.length > 0) {
      const inlineData = audioParts[0].inlineData as Record<string, unknown>;
      return {
        ...usageSpread,
        audio: {
          b64Json: String(inlineData.data ?? ""),
          contentType:
            typeof inlineData.mimeType === "string" && inlineData.mimeType.length > 0
              ? inlineData.mimeType
              : "audio/mpeg",
        },
      };
    }

    const fnCallParts = parts.filter((p) => p.functionCall);
    const textParts = parts.filter((p) => typeof p.text === "string" && !p.thought);
    const thoughtParts = parts.filter((p) => p.thought === true && typeof p.text === "string");
    // Generated pictures (inlineData image parts) replay as the same parts
    // from the fixture's `files`.
    const files = parts.flatMap((p) => geminiGeneratedFile(p) ?? []);
    const filesSpread = files.length > 0 ? { files } : {};
    const hasToolCalls = fnCallParts.length > 0;
    const joinedText = textParts.map((p) => String(p.text ?? "")).join("");
    const hasContent = joinedText.length > 0;
    const geminiReasoning =
      thoughtParts.length > 0 ? thoughtParts.map((p) => String(p.text ?? "")).join("") : undefined;

    if (hasToolCalls) {
      const toolCalls: ToolCall[] = fnCallParts.map((p) => {
        const fc = p.functionCall as Record<string, unknown>;
        return {
          name: String(fc.name),
          arguments: toToolCallArguments(fc.args),
        };
      });
      if (hasContent) {
        return {
          ...usageSpread,
          content: joinedText,
          toolCalls,
          ...filesSpread,
          ...(geminiReasoning ? { reasoning: geminiReasoning } : {}),
        };
      }
      return {
        ...usageSpread,
        toolCalls,
        ...filesSpread,
        ...(geminiReasoning ? { reasoning: geminiReasoning } : {}),
      };
    }
    if (hasContent || files.length > 0) {
      return {
        ...usageSpread,
        content: joinedText,
        ...filesSpread,
        ...(geminiReasoning ? { reasoning: geminiReasoning } : {}),
      };
    }
    // Recognized Gemini shape but empty content
    logger?.warn("Gemini JSON collapse produced empty content — fixture may be incomplete");
    return {
      ...usageSpread,
      content: "",
      ...(geminiReasoning ? { reasoning: geminiReasoning } : {}),
    };
  }

  // Bedrock Converse: { output: { message: { role, content: [{ text }, { toolUse }] } } }
  if (obj.output && typeof obj.output === "object") {
    const output = obj.output as Record<string, unknown>;
    const msg = output.message as Record<string, unknown> | undefined;
    if (msg && Array.isArray(msg.content)) {
      const capturedUsage = captureUsage({
        ...captureContext,
        family: "bedrock-converse",
        stage: "nonstream",
        observation: obj,
      });
      const usageSpread = capturedUsage ? { usage: capturedUsage } : {};
      const blocks = msg.content as Array<Record<string, unknown>>;
      const toolUseBlocks = blocks.filter((b) => b.toolUse);
      const textBlocks = blocks.filter((b) => typeof b.text === "string");
      const reasoningBlocks = blocks.filter((b) => b.reasoningContent);
      const hasToolCalls = toolUseBlocks.length > 0;
      const joinedText = textBlocks.map((b) => String(b.text ?? "")).join("");
      const hasContent = joinedText.length > 0;
      const bedrockReasoning =
        reasoningBlocks.length > 0
          ? reasoningBlocks
              .map((b) => {
                const rc = b.reasoningContent as Record<string, unknown>;
                const rt = rc?.reasoningText as Record<string, unknown> | undefined;
                return String(rt?.text ?? "");
              })
              .join("")
          : undefined;
      // The reasoning block's signature (last-signature-wins) and each redacted
      // block (`reasoningContent.redactedContent`, base64), as a real Converse
      // answer carries them (xAI Grok returns both), so a replay hands back
      // what the model would check.
      const converseSignature = reasoningBlocks
        .map((b) => {
          const rt = (b.reasoningContent as Record<string, unknown>)?.reasoningText as
            Record<string, unknown> | undefined;
          return typeof rt?.signature === "string" ? rt.signature : undefined;
        })
        .filter((one): one is string => !!one)
        .at(-1);
      const converseRedacted = reasoningBlocks
        .map((b) => (b.reasoningContent as Record<string, unknown>)?.redactedContent)
        .filter((one): one is string => typeof one === "string" && one.length > 0);
      const reasoningSpread = {
        ...(bedrockReasoning ? { reasoning: bedrockReasoning } : {}),
        ...(converseSignature ? { reasoningSignature: converseSignature } : {}),
        ...(converseRedacted.length > 0 ? { redactedThinking: converseRedacted } : {}),
      };

      if (hasToolCalls) {
        const toolCalls: ToolCall[] = toolUseBlocks.map((b) => {
          const tu = b.toolUse as Record<string, unknown>;
          return {
            name: String(tu.name ?? ""),
            arguments: toToolCallArguments(tu.input),
            ...(tu.toolUseId ? { id: String(tu.toolUseId) } : {}),
          };
        });
        if (hasContent) {
          return {
            ...usageSpread,
            content: joinedText,
            toolCalls,
            ...reasoningSpread,
          };
        }
        return {
          ...usageSpread,
          toolCalls,
          ...reasoningSpread,
        };
      }
      if (hasContent) {
        return {
          ...usageSpread,
          content: joinedText,
          ...reasoningSpread,
        };
      }
      // Recognized Bedrock Converse shape but empty content
      return {
        ...usageSpread,
        content: "",
        ...reasoningSpread,
      };
    }
  }

  // Cohere v2 chat: { finish_reason: "...", message: { content: [{ type: "text", text: "..." }] } }
  // Must come before Ollama since both have `message`, but Cohere has `finish_reason` at top level
  // (not nested in `choices`) and `message.content` as an array of typed objects.
  if (
    typeof obj.finish_reason === "string" &&
    obj.message &&
    typeof obj.message === "object" &&
    Array.isArray((obj.message as Record<string, unknown>).content)
  ) {
    const capturedUsage = captureUsage({
      ...captureContext,
      family: "cohere",
      stage: "nonstream",
      observation: obj,
    });
    const usageSpread = capturedUsage ? { usage: capturedUsage } : {};
    const msg = obj.message as Record<string, unknown>;
    const contentBlocks = msg.content as Array<Record<string, unknown>>;
    // Join ALL text blocks, not just the first — a multi-block Cohere response
    // would otherwise be truncated to its leading segment.
    const joinedText = contentBlocks
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => String(b.text ?? ""))
      .join("");
    const hasContent = joinedText.length > 0;
    const reasoning =
      cohereReasoning === "thinking"
        ? contentBlocks
            .filter((b) => b.type === "thinking" && typeof b.thinking === "string")
            .map((b) => String(b.thinking))
            .join("")
        : "";
    const reasoningSpread = reasoning ? { reasoning } : {};
    const toolCallBlocks = contentBlocks.filter((b) => b.type === "tool_call");

    // Also check message-level tool_calls (Cohere v2 puts tool calls here, not in content blocks)
    const msgToolCalls = Array.isArray(msg.tool_calls)
      ? (msg.tool_calls as Array<Record<string, unknown>>)
      : [];

    if (toolCallBlocks.length > 0) {
      const toolCalls: ToolCall[] = toolCallBlocks.map((b) => ({
        name: String(b.name ?? (b.function as Record<string, unknown>)?.name ?? ""),
        arguments:
          typeof b.parameters === "string"
            ? b.parameters
            : typeof b.parameters === "object"
              ? JSON.stringify(b.parameters)
              : typeof (b.function as Record<string, unknown>)?.arguments === "string"
                ? String((b.function as Record<string, unknown>).arguments)
                : toToolCallArguments((b.function as Record<string, unknown>)?.arguments),
        ...(b.id ? { id: String(b.id) } : {}),
      }));
      if (hasContent) {
        return { ...usageSpread, content: joinedText, toolCalls, ...reasoningSpread };
      }
      return { ...usageSpread, toolCalls, ...reasoningSpread };
    }
    if (msgToolCalls.length > 0) {
      const toolCalls: ToolCall[] = msgToolCalls.map((tc) => {
        const fn = tc.function as Record<string, unknown> | undefined;
        return {
          name: String(tc.name ?? fn?.name ?? ""),
          arguments:
            typeof tc.parameters === "string"
              ? tc.parameters
              : typeof tc.parameters === "object"
                ? JSON.stringify(tc.parameters)
                : typeof fn?.arguments === "string"
                  ? String(fn.arguments)
                  : toToolCallArguments(fn?.arguments),
          ...(tc.id ? { id: String(tc.id) } : {}),
        };
      });
      if (hasContent) {
        return { ...usageSpread, content: joinedText, toolCalls, ...reasoningSpread };
      }
      return { ...usageSpread, toolCalls, ...reasoningSpread };
    }
    if (hasContent) {
      return { ...usageSpread, content: joinedText, ...reasoningSpread };
    }
    // Recognized Cohere v2 shape (finish_reason + message.content array) with
    // no text and no tool calls. Own the empty turn here and return an
    // empty-content fixture rather than falling through to the Ollama branch
    // below, which would re-handle `message.content` and mis-route it.
    return { ...usageSpread, content: "", ...reasoningSpread };
  }

  // Ollama: { message: { content: "...", tool_calls: [...] } }
  if (obj.message && typeof obj.message === "object") {
    const capturedUsage = captureUsage({
      ...captureContext,
      family: "ollama",
      stage: "nonstream",
      observation: obj,
    });
    const usageSpread = capturedUsage ? { usage: capturedUsage } : {};
    const msg = obj.message as Record<string, unknown>;
    const hasOllamaToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
    const hasOllamaContent = typeof msg.content === "string" && msg.content.length > 0;
    // Thinking models return their reasoning in `message.thinking`.
    const ollamaReasoning =
      typeof msg.thinking === "string" && msg.thinking.length > 0 ? msg.thinking : undefined;
    const reasoningSpread = ollamaReasoning ? { reasoning: ollamaReasoning } : {};

    if (hasOllamaToolCalls) {
      const toolCalls: ToolCall[] = (msg.tool_calls as Array<Record<string, unknown>>)
        .filter((tc) => tc.function != null)
        .map((tc) => {
          const fn = tc.function as Record<string, unknown>;
          return {
            name: String(fn.name ?? ""),
            arguments: toToolCallArguments(fn.arguments),
          };
        });
      if (hasOllamaContent) {
        return { ...usageSpread, content: msg.content as string, toolCalls, ...reasoningSpread };
      }
      return { ...usageSpread, toolCalls, ...reasoningSpread };
    }
    if (hasOllamaContent) {
      return { ...usageSpread, content: msg.content as string, ...reasoningSpread };
    }
    if (msg.content === "" && typeof obj.done === "boolean") {
      logger?.warn("Ollama JSON collapse produced empty content — fixture may be incomplete");
      return { ...usageSpread, content: "", ...reasoningSpread };
    }
    // Ollama message with content array (like Cohere)
    if (Array.isArray(msg.content) && msg.content.length > 0) {
      const first = msg.content[0] as Record<string, unknown>;
      if (typeof first.text === "string") {
        return { ...usageSpread, content: first.text };
      }
    }
  }

  // Ollama /api/generate: { response: "...", done: true/false }
  // Narrowed: require `done` to be a boolean — Ollama always sends a boolean
  // here, and gating merely on `"done" in obj` would capture unrelated payloads
  // that happen to carry a `response` string and some other `done`-keyed value.
  if (typeof obj.response === "string" && typeof obj.done === "boolean") {
    const capturedUsage = captureUsage({
      ...captureContext,
      family: "ollama",
      stage: "nonstream",
      observation: obj,
    });
    // /api/generate puts reasoning in the top-level `thinking` field.
    const ollamaReasoning =
      typeof obj.thinking === "string" && obj.thinking.length > 0 ? obj.thinking : undefined;
    return {
      ...(capturedUsage ? { usage: capturedUsage } : {}),
      content: obj.response,
      ...(ollamaReasoning ? { reasoning: ollamaReasoning } : {}),
    };
  }

  // unrecognized
  logger?.warn(
    `Could not detect response format from upstream (status=${status}); top-level keys: [${Object.keys(
      obj,
    ).join(", ")}]`,
  );
  return {
    error: {
      message: "Could not detect response format from upstream",
      type: "proxy_error",
    },
    status,
  };
}

/**
 * Throw on an unknown `record.matchOn`. A typo such as "Request" would
 * otherwise record last-message fixtures silently, and the collision it was
 * meant to prevent would only show at replay.
 */
export function assertRecordMatchOn(record: RecordConfig): void {
  const matchOn: unknown = record.matchOn;
  if (matchOn !== undefined && matchOn !== "lastMessage" && matchOn !== "request") {
    throw new Error(
      `record.matchOn must be "lastMessage" or "request", got ${JSON.stringify(matchOn)}`,
    );
  }
}

/**
 * Derive fixture match criteria from the original request.
 */
type EndpointType = NonNullable<FixtureMatch["endpoint"]>;

export function buildFixtureMatch(
  request: ChatCompletionRequest,
  recordConfig?: RecordConfig,
  logger?: { warn(...args: unknown[]): void },
): {
  userMessage?: string;
  inputText?: string;
  model?: string;
  endpoint?: EndpointType;
  turnIndex?: number;
  hasToolResult?: boolean;
  requestHash?: string;
  context?: string;
} {
  const match: {
    userMessage?: string;
    inputText?: string;
    model?: string;
    endpoint?: EndpointType;
    turnIndex?: number;
    hasToolResult?: boolean;
    requestHash?: string;
    context?: string;
  } = {};

  // Include endpoint type for multimedia fixtures
  if (request._endpointType && request._endpointType !== "chat") {
    match.endpoint = request._endpointType as EndpointType;
  }

  // Embedding request
  if (request.embeddingInput) {
    match.inputText = request.embeddingInput;
    return match;
  }

  // Chat/multimedia request — match on the last user message
  const lastUser = getLastMessageByRole(request.messages ?? [], "user");
  if (lastUser) {
    const text = getTextContent(lastUser.content);
    if (text) {
      match.userMessage = text;
    }
  }

  // Record normalized model for all requests so fixtures disambiguate
  // calls that share the same userMessage but target different models.
  if (request.model) {
    match.model =
      normalizeModelName(request.model, recordConfig?.recordFullModelVersion) ?? request.model;
  }

  // Multi-turn disambiguation: writing only `userMessage` lets the recorder's
  // in-memory cache shadow follow-up turns that share it (initial tool call
  // vs. text reply after the tool result). turnIndex + hasToolResult give
  // each call a distinct, matcher-aware key. Skip for non-chat (no messages).
  //
  // hasToolResult MUST be stamped with the SAME current-turn predicate the
  // matcher uses ({@link currentTurnHasToolResult}) — NOT a whole-conversation
  // `messages.some(role === "tool")`. A whole-conversation stamp on a genuine
  // turn-2 leg-1 request (a fresh user question whose history still carries an
  // earlier turn's tool result) writes `true`, but the matcher computes the
  // turn-scoped `false` for that same request, so the fixture could never match
  // its own recorded request. Sharing the one helper is what keeps record and
  // replay symmetric.
  const messages = request.messages ?? [];
  if (
    messages.length > 0 &&
    (request._endpointType === "chat" || request._endpointType === undefined)
  ) {
    match.turnIndex = messages.filter((m) => m.role === "assistant").length;
    match.hasToolResult = currentTurnHasToolResult(messages);
    // Whole-request matching (opt-in): the router requires the same hash, so
    // conversations that share a last message but differ earlier (or only in
    // the system prompt or tools) each keep their own answer. `request` here
    // is the request after `requestTransform`, as the router hashes it.
    if (recordConfig?.matchOn === "request") {
      const requestHash = computeRequestHash(request, logger);
      if (requestHash !== undefined) match.requestHash = requestHash;
      else logger?.warn("matchOn request: this recording matches on the last message only");
    }
  }

  if (request._context) {
    match.context = request._context;
  }

  return match;
}

/**
 * Build optional metadata for drift detection. Contains 8-char SHA-256
 * hashes of the system prompt and tool definitions present in the request.
 * When either is present it also carries `requestHash`
 * ({@link computeRequestHash}) of the request after `requestTransform`
 * (`matchRequest`), for stale-fixture detection at replay, unless that
 * request cannot be hashed. Returns undefined when neither is present, so
 * those recordings stay exactly as before.
 */
function buildFixtureMetadata(
  request: ChatCompletionRequest,
  matchRequest: ChatCompletionRequest,
  logger: Logger,
): { systemHash?: string; toolsHash?: string; requestHash?: string } | undefined {
  const meta: { systemHash?: string; toolsHash?: string } = {};

  const systemHash = systemPromptHash(request);
  if (systemHash !== undefined) meta.systemHash = systemHash;
  const toolsHash = toolDefinitionsHash(request);
  if (toolsHash !== undefined) meta.toolsHash = toolsHash;

  if (Object.keys(meta).length === 0) return undefined;
  const requestHash = computeRequestHash(matchRequest, logger);
  return requestHash === undefined ? meta : { ...meta, requestHash };
}

// ─── Service fakes persistence (MCP recorder, MR11) ─────────────────────────

/**
 * Outcome of `persistServiceFakes`. `failed.stage` says where it failed:
 * `read` (the existing file is not JSON or not an object), `validate` (the
 * merged file is invalid; `error` is the validator's text) or `write` (a
 * filesystem error).
 */
export type PersistServiceFakesResult =
  | { kind: "written"; filepath: string; sha256: string; content: Record<string, unknown> }
  | { kind: "failed"; stage: "read" | "validate" | "write"; error: string };

/**
 * MR11: read-merge-validate-write one service fakes file atomically (temp +
 * rename, 0o600). Synchronous, so writes to one path never interleave in this
 * process. Keeps unknown top-level keys (fakes:F9). `validate` returns a
 * problem text, or null when the whole merged file is valid. Logs RL4 on a
 * write; a failure is returned, never logged here (the caller logs RL1 with
 * its own context).
 */
export function persistServiceFakes(opts: {
  filepath: string;
  merge: (existing: Record<string, unknown> | null) => Record<string, unknown>;
  validate: (content: Record<string, unknown>) => string | null;
  logger: Logger;
}): PersistServiceFakesResult {
  const { filepath, merge, validate, logger } = opts;
  let existing: Record<string, unknown> | null = null;
  let text: string | null = null;
  try {
    text = fs.readFileSync(filepath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      const msg = err instanceof Error ? err.message : "Unknown filesystem error";
      return { kind: "failed", stage: "write", error: msg };
    }
  }
  if (text !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { kind: "failed", stage: "read", error: `${filepath} is not valid JSON` };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { kind: "failed", stage: "read", error: `${filepath} is not a JSON object` };
    }
    existing = parsed as Record<string, unknown>;
  }
  const content = merge(existing);
  const problem = validate(content);
  if (problem !== null) return { kind: "failed", stage: "validate", error: problem };

  let tmpPath: string | undefined;
  try {
    fs.mkdirSync(path.dirname(filepath), { recursive: true });
    const bytes = Buffer.from(JSON.stringify(content, null, 2), "utf-8");
    tmpPath = filepath + ".tmp." + crypto.randomUUID();
    fs.writeFileSync(tmpPath, bytes, { flag: "wx", mode: 0o600 });
    fs.renameSync(tmpPath, filepath);
    tmpPath = undefined;
    logger.warn(`Response recorded → ${filepath}`);
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    return { kind: "written", filepath, sha256, content };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown filesystem error";
    return { kind: "failed", stage: "write", error: msg };
  } finally {
    if (tmpPath) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        /* Preserve the original persistence error. */
      }
    }
  }
}
