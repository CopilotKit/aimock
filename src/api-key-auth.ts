import { timingSafeEqual } from "node:crypto";
import type * as http from "node:http";
import type * as net from "node:net";
import type { ApiKeyAuthConfig } from "./types.js";
import {
  GOOGLE_API_KEY_REJECTIONS,
  renderError,
  type GoogleApiKeyRejection,
} from "./response/errors.js";
import { authErrorDialectForPath, isGeminiDeveloperApiPath } from "./response/profiles.js";
import { anthropicRequestId } from "./request-id.js";

export const INBOUND_API_KEY_HEADERS = [
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "api-key",
  "xi-api-key",
] as const;

const RECOGNIZED_HEADERS = new Set<string>(INBOUND_API_KEY_HEADERS);

export const API_KEY_ERROR_BODY = renderError("openai", "legacy-auth", {
  message: "Invalid API key",
}).body;

/** @internal */
export interface ApiKeyPolicy {
  readonly enabled: boolean;
  readonly keys: readonly Buffer[];
}

/** @internal */
export interface ResolvedInboundAuth {
  readonly publicConfig?: ApiKeyAuthConfig;
  readonly policy: ApiKeyPolicy;
}

/**
 * Why an inbound request was rejected. `missing`: no usable credential.
 * `invalid`: a malformed credential or a key not in the policy. `conflict`:
 * credentials that match two different configured keys (two copies of the
 * same key pass). `unauthenticated` (Gemini Developer API only): an
 * `Authorization: Bearer` token that is malformed or not in the policy. On
 * the Gemini Developer API only `x-goog-api-key` and bearer tokens count as
 * credentials, and a bad non-Google header next to one valid Google key also
 * picks a reason (see googleApiKeyRejectionReason).
 */
export type AuthRejectionReason = GoogleApiKeyRejection;

/** Every rejection carries a reason, so no caller has to guess one. */
export type AuthResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: AuthRejectionReason };

const DISABLED_POLICY: ApiKeyPolicy = { enabled: false, keys: [] };
const authenticatedRequests = new WeakSet<http.IncomingMessage>();
const OWS_EDGES = /^[ \t]+|[ \t]+$/g;

function fail(label: string, suffix: string): never {
  throw new Error(`${label}${suffix}`);
}

function hasControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizeKey(value: unknown, label: string): string {
  if (typeof value !== "string") fail(label, " must be a string");
  const normalized = value.replace(OWS_EDGES, "");
  if (normalized.length === 0) fail(label, " must not be empty");
  if (hasControl(normalized)) fail(label, " must not contain control characters");
  return normalized;
}

/** Parse a public auth source once and construct its private server policy. */
export function resolveInboundAuth(source: { value: unknown; label: string }): ResolvedInboundAuth {
  if (source.value === undefined) return { policy: DISABLED_POLICY };
  if (source.value === null || typeof source.value !== "object" || Array.isArray(source.value)) {
    fail(source.label, " must be an object");
  }
  const apiKeys = (source.value as { apiKeys?: unknown }).apiKeys;
  if (!Array.isArray(apiKeys)) fail(`${source.label}.apiKeys`, " must be an array");
  if (apiKeys.length === 0) fail(`${source.label}.apiKeys`, " must not be empty");
  const keys = apiKeys.map((value, index) =>
    normalizeKey(value, `${source.label}.apiKeys[${index}]`),
  );
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) fail(source.label, " must not contain duplicate API keys");
    seen.add(key);
  }
  return {
    publicConfig: { apiKeys: keys },
    policy: { enabled: true, keys: keys.map((key) => Buffer.from(key, "utf8")) },
  };
}

/** Select configuration without parsing it, so an environment override bypasses malformed JSON auth. */
export function selectInboundAuthSource(
  configAuth: unknown,
  env: NodeJS.ProcessEnv = process.env,
): { value: unknown; label: string } {
  if (Object.prototype.hasOwnProperty.call(env, "AIMOCK_API_KEYS")) {
    return { value: { apiKeys: (env.AIMOCK_API_KEYS ?? "").split(",") }, label: "AIMOCK_API_KEYS" };
  }
  return { value: configAuth, label: "aimock.json.auth" };
}

export function isRecognizedApiKeyHeader(name: string): boolean {
  return RECOGNIZED_HEADERS.has(name.toLowerCase());
}

function rawCandidates(
  req: http.IncomingMessage,
):
  | { readonly candidates: string[] }
  | { readonly candidates?: undefined; readonly reason: "missing" | "invalid" } {
  const candidates: string[] = [];
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    const name = req.rawHeaders[index];
    const value = req.rawHeaders[index + 1] ?? "";
    const lower = name.toLowerCase();
    if (!isRecognizedApiKeyHeader(lower)) continue;
    if (hasControl(value)) return { reason: "invalid" };
    if (lower === "authorization") {
      const match = /^(?:Bearer|Key)[ \t]+(.+)$/i.exec(value.replace(OWS_EDGES, ""));
      if (!match) return { reason: "invalid" };
      const candidate = match[1].replace(OWS_EDGES, "");
      if (candidate.length === 0 || hasControl(candidate)) return { reason: "invalid" };
      candidates.push(candidate);
    } else {
      const candidate = value.replace(OWS_EDGES, "");
      if (candidate.length === 0) return { reason: "invalid" };
      candidates.push(candidate);
    }
  }
  return candidates.length > 0 ? { candidates } : { reason: "missing" };
}

function matchingIndex(candidate: string, keys: readonly Buffer[]): number | undefined {
  const encoded = Buffer.from(candidate, "utf8");
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    if (encoded.length === key.length && timingSafeEqual(encoded, key)) return index;
  }
  return undefined;
}

export function validateRequestApiKey(req: http.IncomingMessage, policy: ApiKeyPolicy): AuthResult {
  if (!policy.enabled) return { ok: true };
  const extracted = rawCandidates(req);
  if (!extracted.candidates) return { ok: false, reason: extracted.reason };
  let resolved: number | undefined;
  for (const candidate of extracted.candidates) {
    const index = matchingIndex(candidate, policy.keys);
    if (index === undefined) return { ok: false, reason: "invalid" };
    if (resolved !== undefined && resolved !== index) return { ok: false, reason: "conflict" };
    resolved = index;
  }
  return { ok: true };
}

/**
 * The native Gemini Developer API rejection reason for a request that
 * `validateRequestApiKey` already rejected. It never accepts: only
 * `validateRequestApiKey` decides accept or reject, under every auth error
 * policy. This function picks the body only, from the request headers alone,
 * so the result does not depend on which check ran first.
 *
 * Live Google reads only `x-goog-api-key` as an API key and an
 * `Authorization: Bearer` token as an OAuth token. It ignores `x-api-key`,
 * `api-key`, `xi-api-key`, and other `Authorization` schemes. By those rules:
 * a rejected bearer token is `unauthenticated` (401, before any 400), a
 * rejected `x-goog-api-key` is `invalid` (400 API_KEY_INVALID), two different
 * valid keys are `conflict` (400 INVALID_ARGUMENT), and no Google credential is
 * `missing` (403 PERMISSION_DENIED).
 *
 * When the Google rules alone would accept (one valid Google key), a
 * non-Google header made the generic check reject. Live Google has no answer
 * for this case, so aimock picks one deterministic body:
 * - a bad `x-api-key`, `api-key`, or `xi-api-key` is `invalid` (400
 *   API_KEY_INVALID), because it is a key header with a key that is not valid;
 * - else a bad non-Bearer `Authorization` header (for example `Basic x`) is
 *   `unauthenticated` (401), because it is a bad authentication credential;
 * - else every non-Google credential matched, but a different key than the
 *   Google one, so it is `conflict` (the generic 400).
 */
export function googleApiKeyRejectionReason(
  req: http.IncomingMessage,
  policy: ApiKeyPolicy,
): AuthRejectionReason {
  const bearers: string[] = [];
  const apiKeys: string[] = [];
  let badKeyHeader = false;
  let badAuthorization = false;
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    const lower = req.rawHeaders[index].toLowerCase();
    const value = (req.rawHeaders[index + 1] ?? "").replace(OWS_EDGES, "");
    if (lower === "authorization") {
      const bearer = /^Bearer[ \t]+(.+)$/i.exec(value);
      if (bearer) {
        bearers.push(bearer[1].replace(OWS_EDGES, ""));
        continue;
      }
      const key = /^Key[ \t]+(.+)$/i.exec(value)?.[1].replace(OWS_EDGES, "");
      if (key === undefined || !isUsableKey(key, policy)) badAuthorization = true;
    } else if (lower === "x-goog-api-key") {
      apiKeys.push(value);
    } else if (isRecognizedApiKeyHeader(lower) && !isUsableKey(value, policy)) {
      badKeyHeader = true;
    }
  }
  const resolved = new Set<number>();
  for (const bearer of bearers) {
    const index = hasControl(bearer) ? undefined : matchingIndex(bearer, policy.keys);
    if (index === undefined) return "unauthenticated";
    resolved.add(index);
  }
  for (const apiKey of apiKeys) {
    const index = isUsableKey(apiKey, policy) ? matchingIndex(apiKey, policy.keys) : undefined;
    if (index === undefined) return "invalid";
    resolved.add(index);
  }
  if (resolved.size === 0) return "missing";
  if (resolved.size > 1) return "conflict";
  if (badKeyHeader) return "invalid";
  if (badAuthorization) return "unauthenticated";
  return "conflict";
}

function isUsableKey(value: string, policy: ApiKeyPolicy): boolean {
  return value.length > 0 && !hasControl(value) && matchingIndex(value, policy.keys) !== undefined;
}

/** Live Gemini ErrorInfo `method` for a path, when the path names one. */
function googleMethodForPath(pathname: string): string | undefined {
  if (pathname === "/v1beta/models")
    return "google.ai.generativelanguage.v1beta.ModelService.ListModels";
  const action = /^\/v1beta\/models\/[^/:]+:([A-Za-z]+)$/.exec(pathname)?.[1];
  if (action === undefined) return undefined;
  return `google.ai.generativelanguage.v1beta.GenerativeService.${action[0].toUpperCase()}${action.slice(1)}`;
}

/** @internal Opaque egress marker; it deliberately carries no key material. */
export function markAuthenticatedRequest(req: http.IncomingMessage, policy: ApiKeyPolicy): void {
  if (policy.enabled) authenticatedRequests.add(req);
}

/** @internal Used by egress paths to select safe credential handling. */
export function isAuthenticatedRequest(req: http.IncomingMessage): boolean {
  return authenticatedRequests.has(req);
}

export function writeApiKeyHttpRejection(
  res: http.ServerResponse,
  setCorsHeaders: (res: http.ServerResponse) => void,
  pathname = "",
  authErrors: "legacy" | "native" = "legacy",
  reason: AuthRejectionReason,
): void {
  setCorsHeaders(res);
  // The 1.45 body stays the default on every route; native bodies are opt-in.
  const dialect = authErrors === "native" ? authErrorDialectForPath(pathname) : "openai";
  // On the Gemini Developer API the reason comes from googleApiKeyRejectionReason:
  // 403 for no x-goog-api-key or bearer token, 400 API_KEY_INVALID for a wrong
  // or malformed x-goog-api-key, 401 UNAUTHENTICATED for a wrong bearer token,
  // and 400 INVALID_ARGUMENT for two different valid keys. That last body uses
  // an aimock-written message, not a live Google string. A bad non-Google
  // header next to one valid Google key gets 400 or 401 by the same function.
  // Vertex and /v1beta/openai/ paths keep the 401 UNAUTHENTICATED body.
  const googleApiKeyRejection: GoogleApiKeyRejection | undefined =
    dialect === "gemini" && isGeminiDeveloperApiPath(pathname) ? reason : undefined;
  const googleMethod =
    googleApiKeyRejection === "unauthenticated" ? googleMethodForPath(pathname) : undefined;
  // Anthropic returns the same request id in the request-id header and the body.
  const requestId = dialect === "messages" ? anthropicRequestId() : undefined;
  const rendered = renderError(dialect, "authentication", {
    message: "Invalid API key",
    googleApiKeyRejection,
    googleMethod,
    requestId,
  });
  const status =
    googleApiKeyRejection === undefined
      ? 401
      : GOOGLE_API_KEY_REJECTIONS[googleApiKeyRejection].code;
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(rendered.body),
    // Send WWW-Authenticate only on 401, to match live Google, which sends none
    // on its 403/400 key rejections.
    ...(status === 401 ? { "WWW-Authenticate": 'Bearer realm="aimock"' } : {}),
    ...(requestId !== undefined ? { "request-id": requestId } : {}),
  });
  res.end(rendered.body);
}

export function writeApiKeyUpgradeRejection(socket: net.Socket): void {
  socket.write(
    [
      "HTTP/1.1 401 Unauthorized",
      "Content-Type: application/json",
      `Content-Length: ${Buffer.byteLength(API_KEY_ERROR_BODY)}`,
      'WWW-Authenticate: Bearer realm="aimock"',
      "Connection: close",
      "",
      API_KEY_ERROR_BODY,
    ].join("\r\n"),
  );
  socket.destroy();
}
