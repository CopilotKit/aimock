/**
 * The one gate in front of every upstream provider request.
 *
 * When named inbound keys or the access log are configured, the server
 * attaches a security context to each request that passes inbound auth (with
 * inbound auth off, every request past the public probes and the preflight
 * short-circuits). Two layers use it:
 *
 * - Full admission (`admitUpstream`, `gateUpstreamHttp`) at the core paths
 *   (proxyAndRecord and Live): the key's `upstream: false`, provider and model
 *   allowlists on every egress, then its requests-per-minute and concurrency
 *   limits once per request.
 * - The egress backstop (`egressPermitted`), reached from every site that
 *   attaches a provider key through prepareEgressHeaders/permittedEgressHeaders
 *   (proxyAndRecord included, where it repeats the admission's permission
 *   check) and from the fal queue walks: a permission check only (`upstream:
 *   false` and the provider allowlist). It never charges a limit or checks a
 *   model. Live attaches its key under full admission only.
 *
 * Fixture replays never reach the gate, so they are never limited or denied.
 * With the access log on, each one gets an `[aimock] fixture` line, never an
 * `[aimock] access` line (`noteFixtureAnswer`).
 * With nothing configured no context is attached: every function here is a
 * no-op, and behavior is unchanged.
 */

import type * as http from "node:http";
import {
  hasNamedKeys,
  inboundKeyEntry,
  type ApiKeyPolicy,
  type KeyPolicy,
} from "./api-key-auth.js";
import {
  ACCESS_LOG_PREFIX,
  AuthFailureSampler,
  FIXTURE_LOG_PREFIX,
  buildAccessLogLine,
  buildFixtureLogLine,
  validateAccessLogOption,
  type AccessLogInput,
} from "./access-log.js";
import {
  ConcurrencyLimiter,
  RequestRateLimiter,
  scopeKey,
  type ConcurrencyTicket,
  type LimitDenial,
} from "./limiter.js";
import { renderError } from "./response/errors.js";
import { flattenHeaders } from "./helpers.js";
import { anthropicRequestId } from "./request-id.js";
import type { Journal } from "./journal.js";
import type { JournalBody } from "./types.js";

/**
 * What is known about the caller of one request. The key identity and policy
 * come from aimock's own auth and config. `clientIp` is the socket peer, or,
 * under `--trust-proxy`, an `X-Forwarded-For` entry: then it is only as
 * trustworthy as the configured proxy hops, so it is used for logging only.
 */
export interface SecurityContext {
  /** The key's id, `anonymous` for an `apiKeys` key, or null with auth off. */
  readonly keyId: string | null;
  readonly keyFingerprint: string | null;
  readonly policy: KeyPolicy;
  readonly clientIp: string;
}

export type UpstreamDenial =
  | { readonly kind: "upstream" | "provider"; readonly status: 403 }
  | { readonly kind: "model"; readonly status: 404 }
  | {
      readonly kind: "rpm" | "concurrency";
      readonly status: 429;
      readonly retryAfterSeconds: number;
      readonly limit: number;
    };

export type AdmitResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly denial: UpstreamDenial };

export interface UpstreamRequestInfo {
  /** The provider the request goes to (a RecordProviderKey). */
  provider: string;
  /** The model named in the forwarded request; undefined when unknown. */
  model?: string;
}

const ADMITTED: AdmitResult = Object.freeze({ ok: true });

/**
 * The access-log `reason` and journal `error` of each denial, shared by the
 * HTTP paths and Live. It is also the OpenAI `code` of a 403 denial (an
 * OpenAI 429 and model 404 use OpenAI's own codes), and the `code` of every
 * non-429 Ollama or Bedrock denial, the model 404 included.
 */
export const DENIAL_REASONS: Readonly<Record<UpstreamDenial["kind"], string>> = {
  upstream: "upstream_disabled",
  provider: "provider_not_allowed",
  model: "model_not_allowed",
  rpm: "rpm_limit",
  concurrency: "concurrency_limit",
};

interface RequestState {
  readonly gate: UpstreamGate;
  readonly ctx: SecurityContext;
  readonly res?: http.ServerResponse;
  readonly method: string;
  readonly route: string;
  /** When the request was attached (ms, from `now`): the latency's start. */
  readonly attachedMs: number;
  /** The rpm and concurrency verdict: charged once, on the first core admission. */
  limits?: AdmitResult;
  /** A core path admitted at least one egress. */
  admitted: boolean;
  /** Provider and model of the last admitted egress (the access line's). */
  info?: UpstreamRequestInfo;
  tickets: ConcurrencyTicket[];
  /** Admitted core egresses whose upstream exchange has not settled yet. */
  inflight: number;
  /** An upstream request was actually dispatched. */
  sent: boolean;
  closed: boolean;
  watchingClose: boolean;
  finished: boolean;
  /** A WebSocket session the client (or a server shutdown) ended before it completed. */
  sessionAborted: boolean;
  /** A denial was recorded for this request (at most one is). */
  denialLogged: boolean;
  /**
   * A denial whose line is left to `finish`: the request already has an
   * admitted or sent egress, and its one line is written when it closes.
   */
  pendingDenial?: UpstreamDenial;
  /** The provider and model of the egress `pendingDenial` refused, when known. */
  pendingDenialInfo?: UpstreamRequestInfo;
  /** The request's one access line has been written. */
  lineWritten: boolean;
  /** A WebSocket session's failure status, reported by its handler at the end. */
  sessionStatus?: number;
  /** The request was answered from a fixture: the provider and model its fixture line shows. */
  fixture?: FixtureAnswerInfo;
  /** The request's one fixture line has been written. */
  fixtureWritten: boolean;
}

/** The provider and model shown on a fixture line; null when not known. */
export interface FixtureAnswerInfo {
  provider: string | null;
  model: string | null;
}

/**
 * Keyed by the request, and by its headers object: a WebSocket handler holds
 * only the upgrade request's headers, and `resolveRequestDecisions` reads them.
 */
const states = new WeakMap<object, RequestState>();

export type GateKey = http.IncomingMessage | http.IncomingHttpHeaders;

export interface UpstreamGateOptions {
  accessLog: boolean;
  /** Where access-log lines go. Default: `console.log(ACCESS_LOG_PREFIX, line)`. */
  log?: (line: string) => void;
  /** Where fixture lines go. Default: `console.log(FIXTURE_LOG_PREFIX, line)`. */
  fixtureLog?: (line: string) => void;
  now?: () => number;
}

interface KeyLimiters {
  rate?: RequestRateLimiter;
  concurrency?: ConcurrencyLimiter;
}

/** One per server: holds the limit counters and writes the access log. */
export class UpstreamGate {
  readonly accessLog: boolean;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly fixtureLog: (line: string) => void;
  private readonly keyLimiters = new Map<string, KeyLimiters>();
  private readonly sampler: AuthFailureSampler;

  constructor(options: UpstreamGateOptions) {
    this.now = options.now ?? Date.now;
    this.accessLog = options.accessLog;
    this.log = options.log ?? ((line) => console.log(ACCESS_LOG_PREFIX, line));
    this.fixtureLog = options.fixtureLog ?? ((line) => console.log(FIXTURE_LOG_PREFIX, line));
    this.sampler = new AuthFailureSampler({
      now: this.now,
      onFlush: (f) => this.write({ event: "auth_failure", ...f }),
    });
  }

  /** Attach a request's security context. Call once, right after auth passes. */
  attach(
    req: http.IncomingMessage,
    res: http.ServerResponse | undefined,
    identity: Omit<SecurityContext, "clientIp">,
    clientIp: string,
  ): SecurityContext {
    const ctx: SecurityContext = Object.freeze({ ...identity, clientIp });
    const state: RequestState = {
      gate: this,
      ctx,
      res,
      method: req.method ?? "GET",
      route: req.url ?? "/",
      attachedMs: this.now(),
      admitted: false,
      tickets: [],
      inflight: 0,
      sent: false,
      closed: false,
      watchingClose: false,
      finished: false,
      sessionAborted: false,
      denialLogged: false,
      lineWritten: false,
      fixtureWritten: false,
    };
    states.set(req, state);
    states.set(req.headers, state);
    return ctx;
  }

  /**
   * Full admission of one egress at a core path. Permission, provider and
   * model are checked on every egress; rpm and concurrency are charged once
   * per request. An admitted egress holds the request's slot until
   * `settleUpstream` reports its end and the response has closed, in either
   * order (also when the response had already closed before admission, and
   * when the request had already finished: `finish` then only releases).
   * An egress admitted after `finish` released the request's ticket takes a
   * fresh concurrency ticket (rpm is not charged again), or is refused when
   * the key has no free slot.
   * @internal
   */
  admit(state: RequestState, info: UpstreamRequestInfo): AdmitResult {
    const denial = permissionDenial(state.ctx.policy, info.provider) ?? modelDenial(state, info);
    if (denial) return { ok: false, denial };
    // The cached verdict's ticket is gone once `finish` released it.
    const released = state.limits !== undefined && state.finished && state.tickets.length === 0;
    state.limits ??= this.chargeLimits(state);
    if (!state.limits.ok) return state.limits;
    if (released) {
      const refused = this.reacquire(state);
      if (refused) return { ok: false, denial: refused };
    }
    state.admitted = true;
    state.info = info;
    state.inflight += 1;
    this.watchClose(state);
    return ADMITTED;
  }

  /**
   * An upstream request is being dispatched for this request: its access line
   * says `upstream: true`. A core admission's provider and model stay the
   * line's; otherwise (a backstop-only site) this egress's are used.
   * @internal
   */
  noteSent(state: RequestState, info: UpstreamRequestInfo): void {
    state.sent = true;
    if (!state.admitted) state.info = info;
    this.watchClose(state);
  }

  /** Finish the request (release, log) once its response closes. */
  private watchClose(state: RequestState): void {
    if (state.watchingClose) return;
    state.watchingClose = true;
    // The response's 'close' fires after it finished or was destroyed. A
    // keep-alive socket stays open, so the socket's own close is not used.
    const res = state.res;
    if (!res) return;
    if (res.closed) markClosed(state);
    else res.once("close", () => markClosed(state));
  }

  /** The rpm and concurrency verdict for the request's key (charges on success). */
  private chargeLimits(state: RequestState): AdmitResult {
    const denial = this.check(state);
    return denial ? { ok: false, denial } : ADMITTED;
  }

  private check(state: RequestState): UpstreamDenial | undefined {
    const { policy, keyId } = state.ctx;
    if (keyId === null) return undefined;
    const limiters = this.limitersFor(keyId, policy);
    if (!limiters) return undefined;
    const scope = scopeKey("key", keyId);
    // Check the rate before taking a ticket: a denial consumes nothing.
    const rate = limiters.rate?.check(scope);
    if (rate?.limited) return limited(rate);
    const ticket = limiters.concurrency?.acquire(scope);
    if (ticket?.limited) return limited(ticket);
    if (ticket) state.tickets = [ticket.ticket];
    if (rate) limiters.rate?.consume(scope);
    return undefined;
  }

  /** A fresh concurrency ticket for a request whose ticket was released (no rpm charge). */
  private reacquire(state: RequestState): UpstreamDenial | undefined {
    const { policy, keyId } = state.ctx;
    if (keyId === null) return undefined;
    const ticket = this.limitersFor(keyId, policy)?.concurrency?.acquire(scopeKey("key", keyId));
    if (ticket?.limited) return limited(ticket);
    if (ticket) state.tickets = [ticket.ticket];
    return undefined;
  }

  private limitersFor(keyId: string, policy: KeyPolicy): KeyLimiters | undefined {
    if (policy.rpm === undefined && policy.concurrency === undefined) return undefined;
    let limiters = this.keyLimiters.get(keyId);
    if (!limiters) {
      limiters = {
        rate:
          policy.rpm !== undefined
            ? new RequestRateLimiter({ rpm: policy.rpm, now: this.now })
            : undefined,
        concurrency:
          policy.concurrency !== undefined
            ? new ConcurrencyLimiter({ max: policy.concurrency, now: this.now })
            : undefined,
      };
      this.keyLimiters.set(keyId, limiters);
    }
    return limiters;
  }

  /**
   * Record a denial (once per request), with the specific reason:
   * `upstream_disabled`, `provider_not_allowed`, `model_not_allowed`,
   * `rpm_limit` or `concurrency_limit`. `status` is the status the client got,
   * when it differs from the denial's own (the backstop's 502, a Live
   * fixtures-only miss's 503; an HTTP fixtures-only miss goes through
   * `deferDenial` and carries the status the client got).
   *
   * Each request gets one access line. When the request already has an
   * admitted or sent egress, its line is written when it finishes and carries
   * this reason and the denied egress's provider and model (when given); on a
   * WebSocket request, only an admitted egress defers it. Otherwise the
   * denial's line is written here.
   */
  logDenial(
    key: GateKey,
    denial: UpstreamDenial,
    info?: UpstreamRequestInfo,
    status: number = denial.status,
  ): void {
    const state = states.get(key);
    if (!state || !this.accessLog || state.denialLogged) return;
    state.denialLogged = true;
    if (state.lineWritten) return;
    if (state.watchingClose && (state.res !== undefined || state.admitted)) {
      state.pendingDenial = denial;
      state.pendingDenialInfo = info;
      return;
    }
    state.lineWritten = true;
    const shown = info ?? state.info;
    this.write({
      ...this.base(state),
      provider: shown?.provider ?? null,
      model: shown?.model ?? null,
      event: denial.status === 429 ? "limited" : "request",
      status,
      upstream: false,
      reason: DENIAL_REASONS[denial.kind],
    });
  }

  /**
   * Record a denial whose line waits for the HTTP response to close, so that
   * it carries the status the client got. Once per request, as `logDenial`.
   * @internal
   */
  deferDenial(state: RequestState, denial: UpstreamDenial): void {
    if (!this.accessLog || state.denialLogged || state.lineWritten) return;
    state.denialLogged = true;
    state.pendingDenial = denial;
    this.watchClose(state);
  }

  /**
   * A sampled line for a rejected credential: reason, status, ip and route
   * only. Normally at most one per IP per window, carrying the suppressed
   * count; the sampler also writes a flush line for a suppressed count it
   * forgets (an expired or evicted IP, or `flushAuthFailures`).
   */
  logAuthFailure(ip: string, route: string, status: number, reason: string): void {
    if (!this.accessLog) return;
    const sample = this.sampler.record(ip, status, route, reason);
    if (!sample) return;
    this.write({
      event: "auth_failure",
      ip,
      route,
      status,
      reason,
      ...(sample.suppressed > 0 ? { suppressed: sample.suppressed } : {}),
    });
  }

  /**
   * Write every pending suppressed auth-failure count, including those of
   * windows still open. Call when the server closes.
   */
  flushAuthFailures(): void {
    if (!this.accessLog) return;
    for (const f of this.sampler.flush({ includeOpen: true })) {
      this.write({ event: "auth_failure", ...f });
    }
  }

  /**
   * Release the request's concurrency tickets, then write its access line
   * (once). A ticket taken after an earlier finish (by a core admission that
   * came after the response closed) is released by the next call.
   * @internal
   */
  finish(state: RequestState): void {
    for (const ticket of state.tickets) ticket.release();
    state.tickets = [];
    if (state.finished) return;
    state.finished = true;
    if (!this.accessLog || state.lineWritten) return;
    state.lineWritten = true;
    const res = state.res;
    const denial = state.pendingDenial;
    // A denied egress's provider and model, not those of the last admitted one.
    const denied = denial ? state.pendingDenialInfo : undefined;
    this.write({
      ...this.base(state),
      ...(denied ? { provider: denied.provider, model: denied.model ?? null } : {}),
      event: denial?.status === 429 ? "limited" : "request",
      // The status the client got: 0 when the response was destroyed before
      // its headers were sent. A WebSocket session has no HTTP status of its
      // own: 101 Switching Protocols, or the failure status its handler reported.
      status: res ? (res.headersSent ? res.statusCode : 0) : (state.sessionStatus ?? 101),
      latencyMs: Math.max(0, this.now() - state.attachedMs),
      // True only when an upstream request was actually dispatched.
      upstream: state.sent,
      ...(denial ? { reason: DENIAL_REASONS[denial.kind] } : {}),
      // The response closed without finishing, or the session was ended
      // before it completed: the client saw it cut off.
      ...((res ? !res.writableFinished : state.sessionAborted) ? { aborted: true } : {}),
    });
  }

  /**
   * Note that the request was answered from a fixture. Its fixture line is
   * written when the HTTP response closes (or, for a WebSocket session, when
   * the session ends), unless the request has an access line by then. No
   * limit is charged and no ticket is taken.
   * @internal
   */
  noteFixture(state: RequestState, info: FixtureAnswerInfo): void {
    if (!this.accessLog || state.fixture) return;
    state.fixture = info;
    const res = state.res;
    if (!res) return;
    if (res.closed) this.writeFixture(state);
    else res.once("close", () => this.writeFixture(state));
  }

  /**
   * Write the request's one fixture line. A request with any upstream or
   * denial activity (an admitted or sent egress, a recorded denial, or an
   * access line) is upstream traffic: its access line covers it, and it gets
   * no fixture line.
   * @internal
   */
  writeFixture(state: RequestState, sessionStatus?: number, sessionAborted = false): void {
    const info = state.fixture;
    if (!info || !this.accessLog || state.fixtureWritten) return;
    if (state.lineWritten || state.watchingClose || state.denialLogged) return;
    if (state.admitted || state.sent) return;
    state.fixtureWritten = true;
    const res = state.res;
    this.fixtureLog(
      buildFixtureLogLine(
        {
          ip: state.ctx.clientIp,
          keyId: state.ctx.keyId,
          keyFingerprint: state.ctx.keyFingerprint,
          method: state.method,
          route: state.route,
          provider: info.provider,
          model: info.model,
          // As on an access line: the status the client got (0 when none was
          // sent); a WebSocket session is 101 or its handler's failure status.
          status: res ? (res.headersSent ? res.statusCode : 0) : (sessionStatus ?? 101),
          latencyMs: Math.max(0, this.now() - state.attachedMs),
          aborted: res ? !res.writableFinished : sessionAborted,
        },
        this.now,
      ),
    );
  }

  private base(state: RequestState): Omit<AccessLogInput, "event" | "status"> {
    return {
      ip: state.ctx.clientIp,
      keyId: state.ctx.keyId,
      keyFingerprint: state.ctx.keyFingerprint,
      method: state.method,
      route: state.route,
      provider: state.info?.provider ?? null,
      model: state.info?.model ?? null,
    };
  }

  private write(input: AccessLogInput): void {
    this.log(buildAccessLogLine(input, this.now));
  }
}

function limited(denial: LimitDenial): UpstreamDenial {
  return {
    kind: denial.reason,
    status: 429,
    retryAfterSeconds: denial.retryAfterSeconds,
    limit: denial.limit,
  };
}

function markClosed(state: RequestState): void {
  state.closed = true;
  if (state.inflight === 0) state.gate.finish(state);
}

/** `upstream: false` or a provider outside the key's allowlist. */
function permissionDenial(policy: KeyPolicy, provider: string): UpstreamDenial | undefined {
  if (!policy.upstream) return { kind: "upstream", status: 403 };
  if (policy.providers && !providerAllowed(policy.providers, provider)) {
    return { kind: "provider", status: 403 };
  }
  return undefined;
}

function modelDenial(state: RequestState, info: UpstreamRequestInfo): UpstreamDenial | undefined {
  const { models } = state.ctx.policy;
  if (models && !matchesModelPattern(models, info.model)) return { kind: "model", status: 404 };
  return undefined;
}

function providerAllowed(allowed: readonly string[], provider: string): boolean {
  if (allowed.includes(provider)) return true;
  // Gemini Interactions is the Gemini API under another path.
  return provider === "gemini-interactions" && allowed.includes("gemini");
}

/** Exact names, or a prefix when the pattern ends in `*`. An unknown model never matches. */
export function matchesModelPattern(
  patterns: readonly string[],
  model: string | undefined,
): boolean {
  if (model === undefined || model.length === 0) return false;
  return patterns.some((pattern) =>
    pattern.endsWith("*") ? model.startsWith(pattern.slice(0, -1)) : model === pattern,
  );
}

/**
 * The model of the request that is forwarded upstream.
 *
 * Which source applies is decided from the provider and from `inboundPath`,
 * the route aimock matched, with its dot segments resolved as the router and
 * the URL sent resolve them. The upstream path is not used for this decision,
 * because a configured upstream base can prefix it. The model itself is
 * always read from `upstreamPath`, the URL actually sent, so the model
 * checked is the model in that URL.
 *
 * - Native Gemini or Vertex route (provider gemini or vertexai, the route
 *   ends in `.../models/{id}:{action}`): the model is read from the URL sent
 *   (path component only, anchored at its end). An encoded or backslashed
 *   model is no model, and so is any model when the raw inbound path holds a
 *   dot segment, `%2e` or `%2f`.
 * - Azure deployment route (`/openai/deployments/{id}/{operation}`, any
 *   operation: chat, embeddings, images, audio, completions, responses), with
 *   whichever provider key the route proxies under: the deployment id, read
 *   from the URL sent (the segment before the route's operation, which the
 *   URL sent must end in). Azure runs the deployment and ignores the body's
 *   `model`. A raw inbound path with a dot segment, `%2e` or `%2f` has no
 *   model.
 * - Bedrock (chosen by the provider; `/model/{modelId}/invoke`,
 *   `invoke-with-response-stream`, `converse`, `converse-stream`): the
 *   modelId, read from the URL sent and URL-decoded once. A modelId still
 *   holding `%` or `\`, or holding a dot segment, is no model, and so is any
 *   modelId when the raw inbound path holds a dot segment or `%2e`.
 * - Every other route, including Gemini's `/v1beta/openai/` and Vertex's
 *   OpenAI-compatible endpoint: the JSON body's `model`.
 *
 * A request with no model found this way (multipart, none sent) has no
 * model, so a model allowlist denies it.
 */
export function upstreamModel(
  body: string | Buffer | undefined,
  upstreamPath: string,
  provider: string,
  inboundPath: string,
): string | undefined {
  // The raw route as the client sent it, and the route aimock matched: the
  // router and the URL sent both resolve dot segments (`..`, `%2e%2e`).
  const rawRoute = routeOf(inboundPath);
  const route = normalizedRoute(rawRoute);
  if ((provider === "gemini" || provider === "vertexai") && isNativeModelRoute(route)) {
    // A dot segment or an encoded separator in the raw path can make the URL
    // sent name a model other than the one a reader of the raw path sees:
    // no model, which an allowlist denies.
    if (hasPathTrick(rawRoute, true)) return undefined;
    const query = upstreamPath.indexOf("?");
    const pathname = query === -1 ? upstreamPath : upstreamPath.slice(0, query);
    const fromPath = /\/models\/([^/:?]+):[A-Za-z]+$/.exec(pathname)?.[1];
    // An encoded or backslashed segment could name a different model after the
    // provider normalizes it: treat it as no model, which an allowlist denies.
    if (fromPath === undefined || /[%\\]/.test(fromPath)) return undefined;
    return fromPath;
  }
  const operation = azureDeploymentOperation(route);
  if (operation !== undefined) {
    // Azure runs the deployment named in the path and ignores the body's
    // `model`, so the deployment is the model that is checked. It is read from
    // the URL actually sent, right before the route's operation; a URL that
    // does not end in that operation, or a raw path with a dot segment or an
    // encoded separator, has no model.
    if (hasPathTrick(rawRoute, true)) return undefined;
    const query = upstreamPath.indexOf("?");
    const pathname = query === -1 ? upstreamPath : upstreamPath.slice(0, query);
    const suffix = `/${operation}`;
    if (!pathname.endsWith(suffix)) return undefined;
    const deployment = /\/openai\/deployments\/([^/]+)$/.exec(
      pathname.slice(0, pathname.length - suffix.length),
    )?.[1];
    return deployment === undefined || /[%\\]/.test(deployment) ? undefined : deployment;
  }
  if (provider === "bedrock") {
    // Bedrock runs the modelId named in the path and has no body `model`. The
    // SDK percent-encodes it (":" as %3A, an ARN's "/" as %2F), so it is read
    // from the URL actually sent and decoded once. Anything still encoded or
    // backslashed after that could name a different model: no model. So could
    // a dot segment, raw or (as an ARN's "/" is encoded) inside the modelId.
    if (hasPathTrick(rawRoute, false)) return undefined;
    const query = upstreamPath.indexOf("?");
    const pathname = query === -1 ? upstreamPath : upstreamPath.slice(0, query);
    const encoded = BEDROCK_MODEL_ROUTE_RE.exec(pathname)?.[1];
    if (encoded === undefined) return undefined;
    let modelId: string;
    try {
      modelId = decodeURIComponent(encoded);
    } catch {
      return undefined;
    }
    return modelId.length === 0 || /[%\\]/.test(modelId) || DOT_SEGMENT_RE.test(modelId)
      ? undefined
      : modelId;
  }
  if (body !== undefined) {
    const text = typeof body === "string" ? body : body.toString("utf8");
    // A provider may read the first of two `model` keys where JSON.parse keeps
    // the last: with a duplicate the model is unknown.
    if (topLevelKeyCount(text, "model") > 1) return undefined;
    if (text.trimStart().startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed !== null && typeof parsed === "object" && "model" in parsed) {
          const model = (parsed as { model?: unknown }).model;
          if (typeof model === "string") return model;
        }
      } catch {
        // Not JSON: no model.
      }
    }
  }
  return undefined;
}

/** A Bedrock runtime route (`/model/{modelId}/{operation}`), anchored at the end of the URL sent. */
const BEDROCK_MODEL_ROUTE_RE =
  /\/model\/([^/]+)\/(?:invoke|invoke-with-response-stream|converse|converse-stream)$/;

/** An inbound route without its query and fragment. */
function routeOf(inboundPath: string): string {
  const end = inboundPath.search(/[?#]/);
  return end === -1 ? inboundPath : inboundPath.slice(0, end);
}

/**
 * An inbound route as the router matched it and as the URL sent resolves it
 * (a WHATWG URL parse): dot segments (`.`, `..`, `%2e`, `%2e%2e`) removed, a
 * `\` read as `/` (so `\..\` is a dot segment too), and a leading
 * `//authority` dropped. The raw route when it does not parse.
 */
function normalizedRoute(rawRoute: string): string {
  try {
    return new URL(rawRoute, "http://aimock.invalid").pathname;
  } catch {
    return rawRoute;
  }
}

/** A `.` or `..` path segment. */
const DOT_SEGMENT_RE = /(?:^|\/)\.\.?(?:\/|$)/;

/**
 * True when a raw route holds a dot segment between `/` separators or an
 * encoded dot (`%2e`), or, with `encodedSlash`, an encoded slash (`%2f`): the
 * path a reader of the raw route sees can then differ from the path that is
 * sent. A `\`-separated dot segment (`\..\`) is not matched here; the URL
 * parse resolves it, and the model is then read from the URL sent, where a
 * captured `\` or `%` is no model (see upstreamModel).
 */
function hasPathTrick(rawRoute: string, encodedSlash: boolean): boolean {
  return (
    DOT_SEGMENT_RE.test(rawRoute) ||
    /%2e/i.test(rawRoute) ||
    (encodedSlash && /%2f/i.test(rawRoute))
  );
}

/** True when an inbound route is a native model route (`.../models/{id}:{action}`). */
function isNativeModelRoute(inboundPath: string): boolean {
  return /\/models\/[^/]+:[A-Za-z]+$/.test(routeOf(inboundPath));
}

/**
 * The operation of an Azure deployment route (`/openai/deployments/{id}/{operation}`):
 * everything after the deployment segment, which Azure routes by. Undefined
 * for any other route.
 */
function azureDeploymentOperation(inboundPath: string): string | undefined {
  return /^\/openai\/deployments\/[^/]+\/(.+)$/.exec(routeOf(inboundPath))?.[1];
}

/**
 * How many times `name` is a key of the top-level JSON object in `text`. Key
 * strings are decoded with JSON.parse, so escaped spellings count too. Only
 * string boundaries and nesting depth are tracked; the text is not validated.
 */
function topLevelKeyCount(text: string, name: string): number {
  let depth = 0;
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      const start = i;
      for (i += 1; i < text.length && text[i] !== '"'; i += 1) {
        if (text[i] === "\\") i += 1;
      }
      if (depth !== 1) continue;
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j += 1;
      if (text[j] !== ":") continue;
      try {
        if (JSON.parse(text.slice(start, i + 1)) === name) count += 1;
      } catch {
        // Not a valid string token: not a key.
      }
    } else if (ch === "{" || ch === "[") {
      depth += 1;
    } else if (ch === "}" || ch === "]") {
      depth -= 1;
    }
  }
  return count;
}

const UNRESTRICTED: KeyPolicy = Object.freeze({ upstream: true });
/** The policy of an accepted key that has no entry: fixtures only. */
const NO_ENTRY: KeyPolicy = Object.freeze({ upstream: false });

/**
 * The server's gate, or undefined when nothing asks for one: no named keys and
 * no access log. Then no request gets a context, and every gate function is a
 * no-op. The access log is on when `accessLog` is true, or when it is unset
 * and named keys are configured; an explicit `false` turns it off, and named
 * keys are still enforced. Any other `accessLog` value is a TypeError, so a
 * bad programmatic value fails startup instead of being read as truthy.
 */
export function createUpstreamGate(
  policy: ApiKeyPolicy,
  options: { accessLog?: boolean; log?: (line: string) => void } = {},
): UpstreamGate | undefined {
  const named = hasNamedKeys(policy);
  const accessLog = validateAccessLogOption(options.accessLog, "options.accessLog") ?? named;
  if (!named && !accessLog) return undefined;
  return new UpstreamGate({ accessLog, log: options.log });
}

/** Attach the context for a request that passed auth (key index from validateRequestApiKey). */
export function attachSecurityContext(
  gate: UpstreamGate,
  policy: ApiKeyPolicy,
  keyIndex: number | undefined,
  req: http.IncomingMessage,
  res: http.ServerResponse | undefined,
  clientIp: string,
): SecurityContext {
  const entry = inboundKeyEntry(policy, keyIndex);
  return gate.attach(
    req,
    res,
    {
      keyId: entry?.id ?? null,
      keyFingerprint: entry?.fingerprint ?? null,
      // With inbound auth on, an accepted key always has an entry. One without
      // (keys and entries out of step) fails closed: no upstream, never the
      // unrestricted policy of auth off.
      policy: entry?.policy ?? (policy.enabled ? NO_ENTRY : UNRESTRICTED),
    },
    clientIp,
  );
}

/** The security context attached to a request (or its headers), if any. */
export function getSecurityContext(key: GateKey | undefined): SecurityContext | undefined {
  return key === undefined ? undefined : states.get(key)?.ctx;
}

/** True when the request's key is fixtures-only (`upstream: false`). */
export function hasNoUpstreamPolicy(key: GateKey | undefined): boolean {
  return getSecurityContext(key)?.policy.upstream === false;
}

/**
 * Full admission of one egress at a core path (proxyAndRecord, Live). Without
 * a security context (nothing configured) the answer is always yes.
 * Permission, provider and model are checked on every call, so a second
 * upstream call of the same request (another provider or model) is checked
 * too; rpm and concurrency are charged once per request. Every admitted call
 * must be followed by `settleUpstream` when its upstream exchange ends.
 */
export function admitUpstream(key: GateKey | undefined, info: UpstreamRequestInfo): AdmitResult {
  const state = key === undefined ? undefined : states.get(key);
  if (!state) return ADMITTED;
  return state.gate.admit(state, info);
}

/**
 * The egress backstop, for every site that attaches a provider key (catalog,
 * video, fal, and proxyAndRecord after its core admission): a permission
 * check only, `upstream: false` and the provider allowlist. It charges no
 * limit and checks no model. A denial is written to the access log here.
 * True without a security context.
 */
export function egressPermitted(key: GateKey | undefined, provider: string): boolean {
  if (key === undefined) return true;
  const state = states.get(key);
  if (!state) return true;
  const denial = permissionDenial(state.ctx.policy, provider);
  if (!denial) return true;
  // The client gets the site's 502, "Upstream not permitted for this API key (...)".
  state.gate.logDenial(key, denial, { provider }, 502);
  return false;
}

/**
 * An upstream request is being dispatched for this request: call it right
 * before the request is sent, after everything that can fail first. Only then
 * does its access line say `upstream: true`.
 */
export function noteUpstreamEgress(key: GateKey | undefined, info: UpstreamRequestInfo): void {
  const state = key === undefined ? undefined : states.get(key);
  if (state) state.gate.noteSent(state, info);
}

/**
 * The upstream exchange of one admitted egress has ended (success, failure,
 * timeout, or no call made). The request's slot is released once all its
 * admitted egresses have settled and its response has closed.
 */
export function settleUpstream(key: GateKey): void {
  const state = states.get(key);
  if (!state || state.inflight === 0) return;
  state.inflight -= 1;
  if (state.inflight === 0 && state.closed) state.gate.finish(state);
}

/**
 * A WebSocket session ended: its client side and its upstream are both closed.
 * `failureStatus` is the status of a failed session (default: 101, success).
 * `sent` is false when no upstream connection was attempted (default: true).
 * `aborted` marks a session the client (or a server shutdown) ended before it
 * completed: not a failure, but cut short.
 *
 * Only an admitted session is finished here. A session answered from fixtures
 * (`noteFixtureAnswer`) gets its one fixture line here instead. For any other
 * this is a no-op: a denied session or a fixtures-only miss is logged when it
 * happens.
 */
export function endUpstreamSession(
  key: GateKey | undefined,
  failureStatus?: number,
  sent = true,
  aborted = false,
): void {
  const state = key === undefined ? undefined : states.get(key);
  if (!state) return;
  if (!state.admitted) {
    state.gate.writeFixture(state, failureStatus, aborted);
    return;
  }
  if (sent) state.sent = true;
  state.sessionStatus = failureStatus;
  state.sessionAborted = aborted;
  state.closed = true;
  state.inflight = 0;
  state.gate.finish(state);
}

/**
 * The request was answered from a fixture. With the access log on, it gets
 * one `[aimock] fixture` line (never an `[aimock] access` line): on HTTP when
 * its response closes, for a WebSocket session at `endUpstreamSession`. A
 * request that also reached, or was denied, an upstream gets its access line
 * only. A fixture answer is never charged against a key's limits.
 */
export function noteFixtureAnswer(key: GateKey | undefined, info: FixtureAnswerInfo): void {
  const state = key === undefined ? undefined : states.get(key);
  if (state) state.gate.noteFixture(state, info);
}

/**
 * Record a denial in the access log (once per request), with the provider and
 * model of the denied egress when given. `status` is the status the client
 * got, when it differs from the denial's own (default: the denial's).
 */
export function logUpstreamDenial(
  key: GateKey | undefined,
  denial: UpstreamDenial,
  info?: UpstreamRequestInfo,
  status?: number,
): void {
  if (key === undefined) return;
  states.get(key)?.gate.logDenial(key, denial, info, status);
}

/**
 * A fixture miss that a fixtures-only key (`upstream: false`) kept from going
 * upstream: the miss was not strict, and this route's provider has a record
 * upstream to proxy it to. The caller (the site that would have proxied)
 * decides that; here the miss is logged as an `upstream_disabled` denial,
 * unless the request reached an upstream after all. On HTTP the line is
 * written when the response closes, with the status the client got; a
 * WebSocket caller passes the session's failure status.
 */
export function noteFixtureMiss(key: GateKey | undefined, status?: number): void {
  if (key === undefined) return;
  const state = states.get(key);
  if (!state || state.ctx.policy.upstream !== false || state.admitted || state.sent) return;
  const denial: UpstreamDenial = { kind: "upstream", status: 403 };
  if (status === undefined && state.res) state.gate.deferDenial(state, denial);
  else state.gate.logDenial(key, denial, undefined, status);
}

type DenialWire = "openai" | "messages" | "gemini" | "interactions" | "ollama" | "bedrock";

/**
 * The error dialect for a denial, from the provider the request would go to.
 * Ollama and Bedrock use their routes' own error writers: the Ollama client
 * reads `{"error":"<text>"}`, and the AWS SDK classifies an error by its
 * `x-amzn-errortype` header.
 */
export function denialWire(provider: string): DenialWire {
  if (provider === "anthropic") return "messages";
  if (provider === "gemini-interactions") return "interactions";
  if (provider === "gemini" || provider === "vertexai") return "gemini";
  if (provider === "ollama") return "ollama";
  if (provider === "bedrock") return "bedrock";
  return "openai";
}

/** The AWS error type of a Bedrock denial, which the AWS SDK maps to its exception class. */
function bedrockErrorType(denial: UpstreamDenial): string {
  if (denial.status === 429) return "ThrottlingException";
  if (denial.status === 404) return "ResourceNotFoundException";
  return "AccessDeniedException";
}

/**
 * The provider-native error body for a denial. Headers: `Content-Type`,
 * `retry-after` on a 429, `request-id` on the Anthropic wire, and
 * `x-amzn-errortype` on the Bedrock wire. `pathname` is the inbound route; a
 * Gemini, Vertex or Interactions model denial names its API version (default
 * `v1beta`). Ollama and Bedrock denials use those routes' own error writers.
 */
export function renderUpstreamDenial(
  denial: UpstreamDenial,
  info: UpstreamRequestInfo,
  wire: DenialWire,
  pathname?: string,
): { status: number; body: string; headers: Record<string, string> } {
  const model = info.model ?? "";
  const apiVersion = /^\/(v\d+[a-z0-9]*)\//.exec(pathname ?? "")?.[1] ?? "v1beta";
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  let message: string;
  if (denial.status === 429) {
    headers["retry-after"] = String(denial.retryAfterSeconds);
    message =
      denial.kind === "rpm"
        ? `Rate limit reached for this API key: ${denial.limit} requests per minute. Try again in ${denial.retryAfterSeconds}s.`
        : `Too many concurrent requests for this API key: limit ${denial.limit}. Try again in ${denial.retryAfterSeconds}s.`;
  } else if (denial.kind === "model") {
    message =
      wire === "messages"
        ? `model: ${model}`
        : wire === "gemini" || wire === "interactions"
          ? `models/${model} is not found for API version ${apiVersion}, or is not supported for this API key.`
          : `The model \`${model}\` does not exist or you do not have access to it.`;
  } else {
    // Gemini Interactions is the Gemini API: the client sees the public
    // provider name, not aimock's internal key for the route.
    const provider = info.provider === "gemini-interactions" ? "gemini" : info.provider;
    message =
      denial.kind === "provider"
        ? `This API key may not use the ${provider} provider.`
        : "This API key may not send requests upstream.";
  }
  let body: string;
  if (wire === "messages") {
    const type =
      denial.status === 429
        ? "rate_limit_error"
        : denial.status === 404
          ? "not_found_error"
          : "permission_error";
    // Anthropic returns the same request id in the request-id header and the
    // body (as the auth rejection does); the SDK reads it as `requestID`.
    const requestId = anthropicRequestId();
    headers["request-id"] = requestId;
    const native = JSON.parse(renderError("messages", "fixture", { message, type }).body) as object;
    body = JSON.stringify({ ...native, request_id: requestId });
  } else if (wire === "gemini" || wire === "interactions") {
    const status =
      denial.status === 429
        ? "RESOURCE_EXHAUSTED"
        : denial.status === 404
          ? "NOT_FOUND"
          : "PERMISSION_DENIED";
    // Interactions uses its own profile: {"error":{"code":"<STATUS>","message":...}}.
    body =
      wire === "interactions"
        ? renderError("interactions", "fixture", { message, code: status }).body
        : renderError("gemini", "fixture", { message, bodyCode: denial.status, status }).body;
  } else if (wire === "ollama" || wire === "bedrock") {
    // The routes' own writer for a provider error (the misbehavior profile).
    const code = denial.status === 429 ? "rate_limit_exceeded" : DENIAL_REASONS[denial.kind];
    const type = wire === "bedrock" ? bedrockErrorType(denial) : undefined;
    const rendered = renderError(wire, "misbehavior", { message, code, type });
    body = rendered.body;
    Object.assign(headers, rendered.headers);
  } else {
    const [type, code] =
      denial.status === 429
        ? ["requests", "rate_limit_exceeded"]
        : denial.status === 404
          ? ["invalid_request_error", "model_not_found"]
          : ["invalid_request_error", DENIAL_REASONS[denial.kind]];
    body = renderError("openai", "fixture", { message, type, code }).body;
  }
  return { status: denial.status, body, headers };
}

/**
 * Admit an HTTP request at a core upstream path, or deny it: answer it here
 * (writeHead with renderUpstreamDenial's status and headers, then the native
 * body) and log the denial.
 *
 * When an earlier egress of the same request already sent the response
 * headers, the denial cannot be written. A response still open is destroyed,
 * so the client sees an aborted response rather than a hang, and the journal
 * records the status already sent with `interrupted: true`. A response
 * already ended is left as it is, and the journal records the status the
 * client got, as the access line does.
 *
 * With a journal, the denial is journaled here (credential headers masked, as
 * on every journal entry) and `journaled` is true. Without one, the caller
 * journals it as it journals any other relayed response.
 */
export function gateUpstreamHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  info: UpstreamRequestInfo & {
    pathname: string;
    journal?: Journal;
    journalBody?: JournalBody | null;
  },
): { readonly admitted: true } | { readonly admitted: false; readonly journaled: boolean } {
  const result = admitUpstream(req, info);
  if (result.ok) return { admitted: true };
  const rendered = renderUpstreamDenial(
    result.denial,
    info,
    denialWire(info.provider),
    info.pathname,
  );
  logUpstreamDenial(req, result.denial, { provider: info.provider, model: info.model });
  const reason = DENIAL_REASONS[result.denial.kind];
  // The client got an earlier egress's status, not the denial's.
  const answered = res.headersSent || res.writableEnded;
  let aborted = false;
  if (!answered) {
    res.writeHead(rendered.status, rendered.headers);
    res.end(rendered.body);
  } else if (!res.writableEnded) {
    res.destroy();
    aborted = true;
  }
  if (!info.journal) return { admitted: false, journaled: false };
  info.journal.add({
    method: req.method ?? "POST",
    path: req.url ?? info.pathname,
    // The shared journal header map: credential headers are masked.
    headers: flattenHeaders(req.headers),
    body: info.journalBody ?? null,
    response: {
      // After an earlier egress sent the headers, the client got that status
      // (then an aborted body, when the response was still open), never the
      // denial's own.
      status: answered ? res.statusCode : rendered.status,
      fixture: null,
      source: "internal",
      error: reason,
      ...(aborted ? { interrupted: true, interruptReason: reason } : {}),
    },
  });
  return { admitted: false, journaled: true };
}
