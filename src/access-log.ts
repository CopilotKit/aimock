/**
 * Access-log line building. One JSON object per request, never carrying a
 * secret value: credentials appear only as a key id and a fingerprint, and
 * credential query parameters in routes are masked.
 */

import { createHash } from "node:crypto";
import { redactCredentialQuery } from "./credential-query.js";

/** Prefix for printing a line, following the logger's `[aimock]` convention. */
export const ACCESS_LOG_PREFIX = "[aimock] access";

export type AccessLogEvent = "request" | "auth_failure" | "limited";

/**
 * First 12 hex characters of sha256(secret). Safe to log; the secret is not.
 * It is unsalted on purpose, so one key has the same fingerprint across
 * restarts and hosts. Use high-entropy secrets: the fingerprint of a weak
 * secret can be guessed offline.
 */
export function fingerprintSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex").slice(0, 12);
}

/**
 * A printable form of any value for an error message; it never throws. It is
 * not length-capped: a function prints its source and a large object prints
 * in full.
 */
function describeValue(value: unknown): string {
  if (typeof value === "bigint") return `${value}n`;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

/**
 * A programmatic `accessLog` option: `undefined` (unset), `true` or `false`.
 * Any other value is a TypeError naming `label`, so a bad value fails startup
 * instead of being read as truthy or falsy. An explicit `false` is returned
 * as `false`: it turns the log off even when named keys would turn it on.
 */
export function validateAccessLogOption(value: unknown, label = "accessLog"): boolean | undefined {
  if (value === undefined || typeof value === "boolean") return value;
  throw new TypeError(`${label} must be true or false, got ${describeValue(value)}.`);
}

/** The one credential-query redactor, shared with log lines and the journal. */
export { redactCredentialQuery };

/**
 * What a caller supplies for one line. There is deliberately no field for a
 * secret: pass `keyFingerprint` from `fingerprintSecret`. Properties not
 * listed here are dropped, never copied into the line.
 */
export interface AccessLogInput {
  event: AccessLogEvent;
  ip: string;
  keyId?: string | null;
  keyFingerprint?: string | null;
  /** Omitted on sampled `auth_failure` lines. */
  method?: string;
  /** Path plus query; credential query values are masked. */
  route: string;
  provider?: string | null;
  model?: string | null;
  status: number;
  latencyMs?: number;
  /**
   * True when the request went to the real upstream provider. For a
   * WebSocket or Live session: true once an upstream connection was tried.
   */
  upstream?: boolean;
  reason?: string;
  /**
   * True when the exchange was cut short. HTTP: the response closed before it
   * finished, and `status` is the status already sent, or 0 when none was.
   * WebSocket or Live: the client (or a server shutdown) ended the session
   * before it completed; `status` is then 101, as for a session that ended
   * normally.
   */
  aborted?: boolean;
  /** For sampled `auth_failure` lines: failures not logged since the last line. */
  suppressed?: number;
}

export interface AccessLogEntry {
  ts: string;
  event: AccessLogEvent;
  ip: string;
  keyId?: string | null;
  keyFingerprint?: string | null;
  method?: string;
  route: string;
  provider?: string | null;
  model?: string | null;
  status: number;
  latencyMs?: number;
  upstream?: boolean;
  reason?: string;
  aborted?: boolean;
  suppressed?: number;
}

/** The longest route kept in a line, in characters. */
const ROUTE_MAX = 2048;
/** The longest model kept in a line, in characters. */
const MODEL_MAX = 128;
/** The longest method kept in a line, in characters. */
const METHOD_MAX = 32;
/** The longest client IP kept in a line, in characters (IPv6 needs 45). */
const IP_MAX = 64;
/** `value` without C0 controls, DEL and C1 controls. */
function stripControls(value: string): string {
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code > 0x1f && (code < 0x7f || code > 0x9f)) out += value[index];
  }
  return out;
}

/**
 * Client-supplied text for a line: control characters (C0, DEL, C1) removed,
 * then cut to `max` characters with a `...` marker, so one request cannot
 * write an unbounded line or inject control characters. Other format
 * characters (U+2028, U+2029, bidi overrides) are kept.
 */
function clientText(value: string, max: number, redact = false): string {
  // Strip before redacting, so a control character cannot split a credential
  // parameter name past the redactor and then vanish.
  const stripped = stripControls(value);
  const text = redact ? redactCredentialQuery(stripped) : stripped;
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/**
 * The entry for one line. Only the fields of `AccessLogInput` are copied;
 * fields left undefined are omitted. `ts` is ISO-8601 from `now`. The fields
 * a client can set (`ip`, `method`, `route`, `model`) have control characters
 * removed and are cut to a maximum length, marked with `...`.
 */
export function buildAccessLogEntry(
  input: AccessLogInput,
  now: () => number = Date.now,
): AccessLogEntry {
  const entry: AccessLogEntry = {
    ts: new Date(now()).toISOString(),
    event: input.event,
    ip: clientText(input.ip, IP_MAX),
    ...(input.method !== undefined ? { method: clientText(input.method, METHOD_MAX) } : {}),
    route: clientText(input.route, ROUTE_MAX, true),
    status: input.status,
  };
  if (input.keyId !== undefined) entry.keyId = input.keyId;
  if (input.keyFingerprint !== undefined) entry.keyFingerprint = input.keyFingerprint;
  if (input.provider !== undefined) entry.provider = input.provider;
  if (input.model !== undefined) {
    entry.model = input.model === null ? null : clientText(input.model, MODEL_MAX);
  }
  if (input.latencyMs !== undefined) entry.latencyMs = input.latencyMs;
  if (input.upstream !== undefined) entry.upstream = input.upstream;
  if (input.reason !== undefined) entry.reason = input.reason;
  if (input.aborted !== undefined) entry.aborted = input.aborted;
  if (input.suppressed !== undefined) entry.suppressed = input.suppressed;
  return entry;
}

/** One line of JSON (no prefix, no newline) for `input`. */
export function buildAccessLogLine(input: AccessLogInput, now: () => number = Date.now): string {
  return JSON.stringify(buildAccessLogEntry(input, now));
}

/**
 * Prefix for a request answered from fixtures. It is never `[aimock] access`,
 * so anything that reads or counts access lines does not see fixture answers.
 */
export const FIXTURE_LOG_PREFIX = "[aimock] fixture";

/**
 * What a caller supplies for one fixture line: the identity fields of an
 * access line, and no upstream field. There is no field for a secret.
 */
export interface FixtureLogInput {
  ip: string;
  keyId: string | null;
  keyFingerprint: string | null;
  method: string;
  /** Path plus query; credential query values are masked. */
  route: string;
  provider: string | null;
  model: string | null;
  /** The status the client got: 0 when nothing was sent; 101 for a Live session. */
  status: number;
  latencyMs: number;
  /** True when the client saw the answer cut off (as on an access line). */
  aborted?: boolean;
}

export interface FixtureLogEntry extends FixtureLogInput {
  ts: string;
  kind: "fixture";
}

/**
 * The entry for one fixture line. Client-supplied fields are cleaned and
 * capped exactly as on an access line, and credential query values in the
 * route are masked.
 */
export function buildFixtureLogEntry(
  input: FixtureLogInput,
  now: () => number = Date.now,
): FixtureLogEntry {
  return {
    ts: new Date(now()).toISOString(),
    kind: "fixture",
    ip: clientText(input.ip, IP_MAX),
    keyId: input.keyId,
    keyFingerprint: input.keyFingerprint,
    method: clientText(input.method, METHOD_MAX),
    route: clientText(input.route, ROUTE_MAX, true),
    provider: input.provider,
    model: input.model === null ? null : clientText(input.model, MODEL_MAX),
    status: input.status,
    latencyMs: input.latencyMs,
    ...(input.aborted ? { aborted: true } : {}),
  };
}

/** One fixture line of JSON (no prefix, no newline) for `input`. */
export function buildFixtureLogLine(input: FixtureLogInput, now: () => number = Date.now): string {
  return JSON.stringify(buildFixtureLogEntry(input, now));
}

export interface AuthFailureSample {
  /** Failures from this IP not logged since its previous line. */
  suppressed: number;
  status: number;
}

/** Suppressed failures from one IP that no later line of that IP reported. */
export interface AuthFailureFlush extends AuthFailureSample {
  ip: string;
  /** Route and reason of the IP's last suppressed failure. */
  route: string;
  reason: string;
}

/** Default cap on IPs the sampler holds in memory. */
const DEFAULT_MAX_IPS = 10_000;
/** The longest route or reason kept per IP, in characters. */
const HELD_TEXT_MAX = 256;

export interface AuthFailureSamplerOptions {
  now?: () => number;
  /** Sampling window per IP; default one minute. */
  windowMs?: number;
  /** Most IPs held in memory; the oldest is evicted past it. Default 10,000. */
  maxIps?: number;
  /**
   * Called with the pending suppressed count of an IP the sampler forgets
   * (window expired, or evicted by the cap), so the count is still logged.
   */
  onFlush?: (flush: AuthFailureFlush) => void;
}

interface SamplerState {
  ip: string;
  windowStart: number;
  suppressed: number;
  lastStatus: number;
  lastRoute: string;
  lastReason: string;
}

/**
 * Logs at most one `auth_failure` line per IP per window. The first failure
 * in a window is logged, carrying the count suppressed in the previous
 * window; later ones in the same window are counted only.
 *
 * Memory is bounded without a timer: each `record()` forgets IPs whose window
 * expired, and past `maxIps` the oldest IP is evicted early. A forgotten IP's
 * pending suppressed count goes to `onFlush` rather than being lost.
 */
export class AuthFailureSampler {
  private readonly now: () => number;
  private readonly windowMs: number;
  private readonly maxIps: number;
  private readonly onFlush: ((flush: AuthFailureFlush) => void) | undefined;
  private readonly byIp = new Map<string, SamplerState>();
  /**
   * States in window-start order, oldest at `head`. An entry is stale once
   * `byIp` no longer maps its IP to it; stale entries are skipped. (Iterating
   * the Map itself from the front is O(deleted slots) in V8, so it is not
   * used for eviction.)
   */
  private order: SamplerState[] = [];
  private head = 0;

  constructor(options: AuthFailureSamplerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.windowMs = options.windowMs ?? 60_000;
    this.maxIps = Math.max(1, Math.floor(options.maxIps ?? DEFAULT_MAX_IPS));
    this.onFlush = options.onFlush;
  }

  /** A sample to log for this failure, or `null` when it is suppressed. */
  record(ip: string, status: number, route = "", reason = ""): AuthFailureSample | null {
    const now = this.now();
    const state = this.byIp.get(ip);
    if (state && now - state.windowStart < this.windowMs) {
      state.suppressed += 1;
      state.lastStatus = status;
      state.lastRoute = route.slice(0, HELD_TEXT_MAX);
      state.lastReason = reason.slice(0, HELD_TEXT_MAX);
      this.evictExpired(now);
      return null;
    }
    // This IP's own expired count rides on the line returned below.
    const suppressed = state?.suppressed ?? 0;
    if (state) this.byIp.delete(ip);
    this.evictExpired(now);
    while (this.byIp.size >= this.maxIps) this.evictOldest();
    const fresh: SamplerState = {
      ip,
      windowStart: now,
      suppressed: 0,
      lastStatus: status,
      lastRoute: "",
      lastReason: "",
    };
    this.byIp.set(ip, fresh);
    this.order.push(fresh);
    this.compact();
    return { suppressed, status };
  }

  /**
   * Suppressed counts from expired windows that no later failure reported,
   * so they can still be logged. Expired IPs are forgotten. With
   * `includeOpen` (at shutdown) windows still open are flushed and forgotten
   * too.
   */
  flush(options: { includeOpen?: boolean } = {}): AuthFailureFlush[] {
    const now = this.now();
    const out: AuthFailureFlush[] = [];
    for (const [ip, state] of this.byIp) {
      if (!options.includeOpen && now - state.windowStart < this.windowMs) continue;
      const pending = toFlush(state);
      if (pending) out.push(pending);
      this.byIp.delete(ip);
    }
    return out;
  }

  /** Forget expired IPs from the front of the window-start order. */
  private evictExpired(now: number): void {
    while (this.head < this.order.length) {
      const state = this.order[this.head];
      if (this.isLive(state) && now - state.windowStart < this.windowMs) return;
      this.head += 1;
      if (this.isLive(state)) this.forget(state);
    }
  }

  private evictOldest(): void {
    while (this.head < this.order.length) {
      const state = this.order[this.head];
      this.head += 1;
      if (this.isLive(state)) {
        this.forget(state);
        return;
      }
    }
  }

  private isLive(state: SamplerState): boolean {
    return this.byIp.get(state.ip) === state;
  }

  private forget(state: SamplerState): void {
    this.byIp.delete(state.ip);
    const pending = toFlush(state);
    if (pending) this.onFlush?.(pending);
  }

  /** Drop consumed and stale entries so `order` stays O(maxIps). */
  private compact(): void {
    if (this.head > 1024 && this.head * 2 > this.order.length) {
      this.order = this.order.slice(this.head);
      this.head = 0;
    }
    if (this.order.length - this.head > 2 * this.maxIps + 1024) {
      this.order = this.order.slice(this.head).filter((s) => this.isLive(s));
      this.head = 0;
    }
  }

  /** IPs held in memory. */
  size(): number {
    return this.byIp.size;
  }
}

function toFlush(state: SamplerState): AuthFailureFlush | null {
  if (state.suppressed === 0) return null;
  return {
    ip: state.ip,
    suppressed: state.suppressed,
    status: state.lastStatus,
    route: state.lastRoute,
    reason: state.lastReason,
  };
}
