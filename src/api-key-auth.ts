import { timingSafeEqual } from "node:crypto";
import type * as http from "node:http";
import type * as net from "node:net";
import type { ApiKeyAuthConfig, NamedApiKeyConfig, RecordProviderKey } from "./types.js";
import { fingerprintSecret } from "./access-log.js";
import {
  GOOGLE_API_KEY_REJECTIONS,
  renderError,
  type GoogleApiKeyRejection,
} from "./response/errors.js";
import { authErrorDialectForPath, isGeminiDeveloperApiPath } from "./response/profiles.js";
import { GEMINI_V1_ACTION_RE } from "./route-registry.js";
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

/**
 * @internal What one inbound key may do upstream. It never changes fixture
 * replays: it applies only where aimock would send a request to a provider.
 */
export interface KeyPolicy {
  /** false: the key never causes an upstream request (fixtures only). */
  readonly upstream: boolean;
  readonly providers?: readonly string[];
  readonly models?: readonly string[];
  readonly rpm?: number;
  readonly concurrency?: number;
}

/** @internal One inbound key, in the same order as `ApiKeyPolicy.keys`. */
export interface InboundKeyEntry {
  /** The configured id, or `anonymous` for an `apiKeys` entry. */
  readonly id: string;
  /** true for an `auth.keys` entry. */
  readonly named: boolean;
  /** `fingerprintSecret(secret)`: safe to log. */
  readonly fingerprint: string;
  readonly policy: KeyPolicy;
}

/** @internal */
export interface ApiKeyPolicy {
  readonly enabled: boolean;
  readonly keys: readonly Buffer[];
  /**
   * Metadata per key, index for index with `keys`. A key with no entry fails
   * closed at the upstream gate (attachSecurityContext): no upstream.
   */
  readonly entries?: readonly InboundKeyEntry[];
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

/**
 * Every rejection carries a reason, so no caller has to guess one. An accepted
 * request carries the index of the key it used, when auth is enabled.
 */
export type AuthResult =
  | { readonly ok: true; readonly index?: number }
  | { readonly ok: false; readonly reason: AuthRejectionReason };

const DISABLED_POLICY: ApiKeyPolicy = { enabled: false, keys: [] };
/**
 * Authenticated requests, each with the inbound secret it matched (when the
 * caller knows the key index). Module-private: nothing on the request object
 * carries key material.
 */
const authenticatedRequests = new WeakMap<http.IncomingMessage, string | undefined>();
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

const UNRESTRICTED_POLICY: KeyPolicy = Object.freeze({ upstream: true });
const NAMED_KEY_FIELDS = new Set([
  "id",
  "secret",
  "secretEnv",
  "upstream",
  "providers",
  "models",
  "rpm",
  "concurrency",
]);
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
/** The key id of every `apiKeys` entry, so no named key may use it. */
const ANONYMOUS_KEY_ID = "anonymous";
/** Every provider key the upstream gate can see; `satisfies` keeps it in step with the type. */
const UPSTREAM_PROVIDERS: ReadonlySet<string> = new Set(
  Object.keys({
    openai: true,
    anthropic: true,
    gemini: true,
    "gemini-interactions": true,
    vertexai: true,
    bedrock: true,
    azure: true,
    ollama: true,
    cohere: true,
    elevenlabs: true,
    fal: true,
    openrouter: true,
    veo: true,
    grok: true,
    byteplus: true,
    "byteplus-speech": true,
  } satisfies Record<RecordProviderKey, true>),
);

function isUpstreamProvider(value: string): value is RecordProviderKey {
  return UPSTREAM_PROVIDERS.has(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A non-empty allowlist: an empty one would deny everything, so omitting the field allows all. */
function stringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) fail(label, " must be an array of strings");
  if (value.length === 0) {
    fail(label, " must not be empty: it would deny every request. Omit it to allow all");
  }
  return value.map((item, index) => {
    if (typeof item !== "string" || item.trim().length === 0) {
      fail(`${label}[${index}]`, " must be a non-empty string");
    }
    return item.trim();
  });
}

/** A positive safe integer: above Number.MAX_SAFE_INTEGER, counts and limits lose precision. */
function positiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    fail(label, ` must be a positive integer, at most ${Number.MAX_SAFE_INTEGER}`);
  }
  return value;
}

/** One `auth.keys` entry, with its secret read and checked. Errors never print a secret. */
function parseNamedKey(
  value: unknown,
  label: string,
  env: NodeJS.ProcessEnv,
): { config: NamedApiKeyConfig; secret: string; policy: KeyPolicy } {
  if (!isPlainObject(value)) fail(label, " must be an object");
  for (const field of Object.keys(value)) {
    if (!NAMED_KEY_FIELDS.has(field)) fail(`${label}.${field}`, " is not a known key field");
  }
  const id = value.id;
  if (typeof id !== "string" || !KEY_ID.test(id)) {
    fail(`${label}.id`, " must be 1-64 letters, digits, '.', '_' or '-'");
  }
  if (id === ANONYMOUS_KEY_ID) {
    fail(`${label}.id`, ` must not be "${ANONYMOUS_KEY_ID}": it is reserved for apiKeys entries`);
  }
  const hasSecret = value.secret !== undefined;
  const hasSecretEnv = value.secretEnv !== undefined;
  if (hasSecret === hasSecretEnv) fail(label, " must set exactly one of secret or secretEnv");
  let secret: string;
  if (hasSecretEnv) {
    const envName = value.secretEnv;
    if (typeof envName !== "string" || envName.length === 0) {
      fail(`${label}.secretEnv`, " must be a non-empty string");
    }
    const fromEnv = env[envName];
    if (fromEnv === undefined) fail(`${label}.secretEnv`, ` names ${envName}, which is not set`);
    secret = normalizeKey(fromEnv, `${label} (from ${envName})`);
  } else {
    secret = normalizeKey(value.secret, `${label}.secret`);
  }
  if (value.upstream !== undefined && typeof value.upstream !== "boolean") {
    fail(`${label}.upstream`, " must be a boolean");
  }
  const providers =
    value.providers === undefined
      ? undefined
      : stringList(value.providers, `${label}.providers`).map((provider, index) => {
          if (!isUpstreamProvider(provider)) {
            fail(
              `${label}.providers[${index}]`,
              ` (key "${id}") is ${JSON.stringify(provider)}, which is not an aimock provider. ` +
                `Use one of: ${[...UPSTREAM_PROVIDERS].join(", ")}`,
            );
          }
          return provider;
        });
  const models =
    value.models === undefined ? undefined : stringList(value.models, `${label}.models`);
  models?.forEach((pattern, index) => {
    if (pattern.slice(0, -1).includes("*")) {
      fail(`${label}.models[${index}]`, " may use '*' only as its last character");
    }
  });
  const rpm = value.rpm === undefined ? undefined : positiveInteger(value.rpm, `${label}.rpm`);
  const concurrency =
    value.concurrency === undefined
      ? undefined
      : positiveInteger(value.concurrency, `${label}.concurrency`);
  const policy: KeyPolicy = Object.freeze({
    upstream: value.upstream !== false,
    ...(providers !== undefined ? { providers: Object.freeze(providers) } : {}),
    ...(models !== undefined ? { models: Object.freeze(models) } : {}),
    ...(rpm !== undefined ? { rpm } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
  });
  const config: NamedApiKeyConfig = {
    id,
    secret,
    ...(value.upstream !== undefined ? { upstream: value.upstream } : {}),
    ...(providers !== undefined ? { providers } : {}),
    ...(models !== undefined ? { models } : {}),
    ...(rpm !== undefined ? { rpm } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
  };
  return { config, secret, policy };
}

/** Parse a public auth source once and construct its private server policy. */
export function resolveInboundAuth(
  source: { value: unknown; label: string; keysLabel?: string },
  env: NodeJS.ProcessEnv = process.env,
): ResolvedInboundAuth {
  if (source.value === undefined) return { policy: DISABLED_POLICY };
  if (!isPlainObject(source.value)) fail(source.label, " must be an object");
  const rawApiKeys = source.value.apiKeys;
  const rawKeys = source.value.keys;
  const keysLabel = source.keysLabel ?? `${source.label}.keys`;
  // apiKeys stays required and non-empty unless named keys are given, so old
  // errors read the same. Next to named keys it may be [] or omitted (as [])
  // in a config file or env.
  if (rawApiKeys !== undefined || rawKeys === undefined) {
    if (!Array.isArray(rawApiKeys)) fail(`${source.label}.apiKeys`, " must be an array");
    if (rawApiKeys.length === 0 && rawKeys === undefined) {
      fail(`${source.label}.apiKeys`, " must not be empty");
    }
  }
  const apiKeys = ((rawApiKeys as unknown[] | undefined) ?? []).map((value, index) =>
    normalizeKey(value, `${source.label}.apiKeys[${index}]`),
  );
  let named: ReturnType<typeof parseNamedKey>[] | undefined;
  if (rawKeys !== undefined) {
    if (!Array.isArray(rawKeys)) fail(keysLabel, " must be an array");
    if (rawKeys.length === 0) fail(keysLabel, " must not be empty");
    named = rawKeys.map((value, index) => parseNamedKey(value, `${keysLabel}[${index}]`, env));
    const ids = new Set<string>();
    for (const key of named) {
      if (ids.has(key.config.id)) fail(keysLabel, ` must not repeat the id "${key.config.id}"`);
      ids.add(key.config.id);
    }
  }
  const secrets = [...apiKeys, ...(named ?? []).map((key) => key.secret)];
  const seen = new Set<string>();
  for (const key of secrets) {
    if (seen.has(key)) fail(source.label, " must not contain duplicate API keys");
    seen.add(key);
  }
  const entries: InboundKeyEntry[] = [
    ...apiKeys.map((key) => ({
      id: ANONYMOUS_KEY_ID,
      named: false,
      fingerprint: fingerprintSecret(key),
      policy: UNRESTRICTED_POLICY,
    })),
    ...(named ?? []).map((key) => ({
      id: key.config.id,
      named: true,
      fingerprint: fingerprintSecret(key.secret),
      policy: key.policy,
    })),
  ];
  const namedConfigs = named?.map((key) => key.config);
  const publicConfig: ApiKeyAuthConfig = {
    apiKeys,
    ...(namedConfigs !== undefined ? { keys: namedConfigs } : {}),
  };
  return {
    publicConfig,
    policy: {
      enabled: true,
      keys: secrets.map((key) => Buffer.from(key, "utf8")),
      entries,
    },
  };
}

/** A V8 JSON.parse message that ends in a position, as `... at position 5 (line 1 column 6)`. */
const JSON_POSITION = /\bat position (\d{1,12})(?: \(line (\d{1,12}) column (\d{1,12})\))?$/;

/**
 * A detail for a JSON.parse error that cannot carry any of the input. V8
 * quotes the input in many forms (`Unexpected token 's', "sk-live-ab"... is
 * not valid JSON`, `..."context"...`, and others), and the input may hold a
 * secret. So no text of the V8 message is passed on: the detail is only the
 * numbers of a trailing position, rebuilt here, or a fixed phrase.
 */
function jsonParseDetail(err: unknown): string {
  const message = err instanceof Error ? err.message : "";
  if (message === "Unexpected end of JSON input") return "unexpected end of input";
  const position = JSON_POSITION.exec(message);
  if (position === null) return "parse error";
  const [, offset, line, column] = position;
  return line !== undefined && column !== undefined
    ? `at position ${offset} (line ${line} column ${column})`
    : `at position ${offset}`;
}

/**
 * Select the auth source. `AIMOCK_API_KEYS` alone bypasses a malformed config auth.
 * `AIMOCK_KEYS_JSON` is parsed here and keeps the config's `apiKeys`, so a config auth that is
 * set must then be an object. `AIMOCK_API_KEYS` replaces `auth.apiKeys` and `AIMOCK_KEYS_JSON`
 * replaces `auth.keys`; each variable replaces only its own field. A malformed
 * `AIMOCK_KEYS_JSON` is an error that names the variable and gives only the parse position,
 * never any of its text. An empty
 * `AIMOCK_API_KEYS` is `apiKeys: []` when `AIMOCK_KEYS_JSON` is also set; alone it is one empty
 * key, which fails startup, as it did before named keys.
 */
export function selectInboundAuthSource(
  configAuth: unknown,
  env: NodeJS.ProcessEnv = process.env,
): { value: unknown; label: string; keysLabel?: string } {
  const hasApiKeys = Object.prototype.hasOwnProperty.call(env, "AIMOCK_API_KEYS");
  const hasKeysJson = Object.prototype.hasOwnProperty.call(env, "AIMOCK_KEYS_JSON");
  if (!hasApiKeys && !hasKeysJson) return { value: configAuth, label: "aimock.json.auth" };
  // AIMOCK_API_KEYS alone bypasses a malformed config auth, as before named
  // keys. AIMOCK_KEYS_JSON keeps the config apiKeys, so a config auth that is
  // set but not an object fails rather than silently losing them.
  if (hasKeysJson && !hasApiKeys && configAuth !== undefined && !isPlainObject(configAuth)) {
    fail("aimock.json.auth", " must be an object");
  }
  const config = isPlainObject(configAuth) ? configAuth : {};
  let keys: unknown = config.keys;
  if (hasKeysJson) {
    try {
      keys = JSON.parse(env.AIMOCK_KEYS_JSON ?? "");
    } catch (err) {
      fail(
        "AIMOCK_KEYS_JSON",
        ` is not valid JSON (${jsonParseDetail(err)}): it must be a JSON array of key objects`,
      );
    }
  }
  const apiKeysText = env.AIMOCK_API_KEYS ?? "";
  // With named keys from the env an empty AIMOCK_API_KEYS means no anonymous
  // keys. Without them it stays [""] and fails, exactly as before named keys.
  const apiKeys = !hasApiKeys
    ? config.apiKeys
    : hasKeysJson && apiKeysText === ""
      ? []
      : apiKeysText.split(",");
  return {
    value: {
      ...(apiKeys !== undefined ? { apiKeys } : {}),
      ...(keys !== undefined ? { keys } : {}),
    },
    label: hasApiKeys ? "AIMOCK_API_KEYS" : "aimock.json.auth",
    keysLabel: hasKeysJson ? "AIMOCK_KEYS_JSON" : "aimock.json.auth.keys",
  };
}

/** @internal The key entry for an accepted request's key index. */
export function inboundKeyEntry(
  policy: ApiKeyPolicy,
  index: number | undefined,
): InboundKeyEntry | undefined {
  return index === undefined ? undefined : policy.entries?.[index];
}

/** @internal True when at least one `auth.keys` entry is configured. */
export function hasNamedKeys(policy: ApiKeyPolicy): boolean {
  return policy.entries?.some((entry) => entry.named) ?? false;
}

/** @internal Every inbound secret (apiKeys and named keys), so egress can strip each one. */
export function inboundSecrets(config: ApiKeyAuthConfig | undefined): string[] {
  if (!config) return [];
  return [
    ...config.apiKeys,
    ...(config.keys ?? []).flatMap((key) => (key.secret !== undefined ? [key.secret] : [])),
  ];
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
  return { ok: true, index: resolved };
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
  const match = /^\/(v1beta|v1)\/models\/[^/:]+:([A-Za-z]+)$/.exec(pathname);
  if (match === null) return undefined;
  const [, version, action] = match;
  // A /v1/ path names a Gemini method only for the actions aimock serves there.
  if (version === "v1" && !GEMINI_V1_ACTION_RE.test(pathname)) return undefined;
  return `google.ai.generativelanguage.${version}.GenerativeService.${action[0].toUpperCase()}${action.slice(1)}`;
}

/**
 * @internal Egress marker. `index` is the policy key the request matched
 * (`AuthResult.index`); its secret is kept in a module-private map so the
 * forwarding rule can drop it from the query (see
 * {@link matchedInboundSecret}). Nothing is added to the request object.
 */
export function markAuthenticatedRequest(
  req: http.IncomingMessage,
  policy: ApiKeyPolicy,
  index?: number,
): void {
  if (!policy.enabled) return;
  const key = index === undefined ? undefined : policy.keys[index];
  const secret = key?.toString("utf8");
  authenticatedRequests.set(req, secret);
}

/** @internal Used by egress paths to select safe credential handling. */
export function isAuthenticatedRequest(req: http.IncomingMessage): boolean {
  return authenticatedRequests.has(req);
}

/** @internal The inbound secret an authenticated request matched, when known. */
export function matchedInboundSecret(req: http.IncomingMessage): string | undefined {
  return authenticatedRequests.get(req);
}

export function writeApiKeyHttpRejection(
  res: http.ServerResponse,
  setCorsHeaders: (res: http.ServerResponse) => void,
  pathname = "",
  authErrors: "legacy" | "native" = "legacy",
  reason: AuthRejectionReason,
  method?: string,
): void {
  setCorsHeaders(res);
  // The 1.45 body stays the default on every route; native bodies are opt-in.
  const dialect = authErrors === "native" ? authErrorDialectForPath(pathname, method) : "openai";
  // On the Gemini Developer API the reason comes from googleApiKeyRejectionReason:
  // 403 for no x-goog-api-key or bearer token, 400 API_KEY_INVALID for a wrong
  // or malformed x-goog-api-key, 401 UNAUTHENTICATED for a wrong bearer token,
  // and 400 INVALID_ARGUMENT for two different valid keys. That last body uses
  // an aimock-written message, not a live Google string. A bad non-Google
  // header next to one valid Google key gets 400 or 401 by the same function.
  // Vertex and /v1beta/openai/ paths keep the 401 UNAUTHENTICATED body.
  const googleApiKeyRejection: GoogleApiKeyRejection | undefined =
    dialect === "gemini" && isGeminiDeveloperApiPath(pathname, method) ? reason : undefined;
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
