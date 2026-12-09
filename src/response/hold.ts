/**
 * Stream hold: pause a streamed reply after a set number of counted frames
 * and keep it paused until a test releases it.
 *
 * One module owns the validator, the registry of held streams, the per-stream
 * gate the surfaces call, the control routes (`GET /__aimock/streams`,
 * `POST /__aimock/streams/{id}/release`) and the JS controls (`streams`,
 * `waitForHeld`, `releaseStream`).
 */

import type * as http from "node:http";
import { DEFAULT_TEST_ID } from "../constants.js";
import { generateId, readBody } from "../helpers.js";
import type {
  FixtureHold,
  StreamFilter,
  StreamInfo,
  StreamState,
  StreamSurface,
} from "../types.js";
import type { WebSocketConnection } from "../ws-framing.js";
import type { FrameCodec } from "./frame-loop.js";
import type { DeliveryLifecycle } from "./lifecycle.js";

// ─── Validation ─────────────────────────────────────────────────────────────

/** The default and the bounds of `hold.timeoutMs`. */
export const HOLD_DEFAULT_TIMEOUT_MS = 30_000;
const HOLD_MAX_TIMEOUT_MS = 600_000;
const HOLD_KEYS = new Set(["afterFrames", "timeoutMs"]);

/** One finding of {@link validateHold}. */
export interface HoldIssue {
  severity: "error" | "warning";
  message: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Check one `hold` value. `path` names it in the messages (for example `hold`). */
export function validateHold(value: unknown, path: string): HoldIssue[] {
  if (!isPlainObject(value)) return [{ severity: "error", message: `${path} must be an object` }];
  const issues: HoldIssue[] = [];
  const afterFrames = value.afterFrames;
  if (typeof afterFrames !== "number" || !Number.isInteger(afterFrames) || afterFrames < 0) {
    issues.push({ severity: "error", message: `${path}.afterFrames must be an integer >= 0` });
  }
  const timeoutMs = value.timeoutMs;
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== "number" ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > HOLD_MAX_TIMEOUT_MS)
  ) {
    issues.push({
      severity: "error",
      message: `${path}.timeoutMs must be an integer between 1 and ${HOLD_MAX_TIMEOUT_MS}`,
    });
  }
  for (const key of Object.keys(value)) {
    if (!HOLD_KEYS.has(key)) {
      issues.push({
        severity: "warning",
        message: `${path}.${key} is not recognized and is ignored`,
      });
    }
  }
  return issues;
}

/** The error messages of {@link validateHold}, or `undefined` when there are none. */
export function holdErrorMessage(value: unknown, path: string): string | undefined {
  const errors = validateHold(value, path).filter((issue) => issue.severity === "error");
  return errors.length === 0 ? undefined : errors.map((issue) => issue.message).join("; ");
}

/** The error when a fixture has `hold` but its delivery has no registry to hold in. */
export const HOLD_UNBOUND_MESSAGE =
  "aimock: fixture has hold, but no stream hold registry is bound";

/**
 * The registry a delivery registers its hold in, or `undefined` when the
 * fixture has no hold. A hold is never ignored (spec 5.6): an invalid hold
 * throws, and so does a hold with no registry bound (a handler called
 * outside an aimock server).
 */
export function boundHoldRegistry(
  hold: FixtureHold | undefined,
  registry: StreamHoldRegistry | undefined,
): StreamHoldRegistry | undefined {
  if (hold === undefined) return undefined;
  const invalid = holdErrorMessage(hold, "hold");
  if (invalid !== undefined) throw new Error(`invalid fixture hold: ${invalid}`);
  if (registry === undefined) throw new Error(HOLD_UNBOUND_MESSAGE);
  return registry;
}

// ─── Errors ─────────────────────────────────────────────────────────────────

/** Why a release or a `waitForHeld` failed. */
export type HoldErrorCode = "unknown_stream" | "not_held" | "finished";

/** A failed release (or `waitForHeld`), with the record when one exists. */
export class HoldError extends Error {
  readonly code: HoldErrorCode | undefined;
  readonly stream: StreamInfo | undefined;
  constructor(message: string, code?: HoldErrorCode, stream?: StreamInfo) {
    super(message);
    this.name = "HoldError";
    this.code = code;
    this.stream = stream;
  }
}

// ─── Gate ───────────────────────────────────────────────────────────────────

/** The per-stream hold point every surface calls. */
export interface StreamGate {
  /** Synchronous: whether the next gate position holds (armed and budget 0). */
  mustWait(): boolean;
  /** Hold until release (`true`) or abort (`false`). */
  wait(): Promise<boolean>;
  /** After a counted frame is written. */
  frameWritten(): void;
  /** After the completion frame is written: nothing is held after it. */
  completionWritten(): void;
  /** Called on every hold (`true`) and release (`false`, with the held time). */
  onHeldChange(cb: (held: boolean, heldMs: number) => void): void;
}

/** One registered stream. */
export interface HoldRecord {
  readonly id: string;
  readonly gate: StreamGate;
  /** False for a reply with no completion frame (raw): the trailer gate applies. */
  readonly hasCompletion: boolean;
  setJournalId(id: string): void;
  /** Mark the stream finished. Never re-inserts a record the registry dropped. */
  finish(state: "completed" | "interrupted", reason?: string): void;
}

/** What {@link StreamHoldRegistry.register} takes. */
export interface HoldRegistration {
  surface: StreamSurface;
  testId: string;
  method: string;
  path: string;
  hold: FixtureHold;
  totalFrames: number;
  preCompletionFrames: number;
  hasCompletion: boolean;
  owner: object;
  lifecycle: DeliveryLifecycle;
  journalId?: string;
}

/** A stream release: some frames, or the rest of the reply. */
export type StreamRelease = { frames: number } | { all: true };

class Stream implements HoldRecord, StreamGate {
  readonly id = generateId("stream");
  readonly hasCompletion: boolean;
  readonly owner: object;
  readonly lifecycle: DeliveryLifecycle;
  journalId: string | null;
  state: StreamState = "streaming";
  framesSent = 0;
  holdCount = 0;
  heldSince: number | null = null;
  interruptReason: string | undefined;
  private budget: number;
  private armed = true;
  /** The hold in progress: its promise, and the step that ends it. */
  private pending: { promise: Promise<boolean>; settle(released: boolean): void } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private heldListeners: Array<(held: boolean, heldMs: number) => void> = [];

  constructor(
    private readonly registry: StreamHoldRegistry,
    private readonly opts: HoldRegistration,
  ) {
    this.hasCompletion = opts.hasCompletion;
    this.owner = opts.owner;
    this.lifecycle = opts.lifecycle;
    this.journalId = opts.journalId ?? null;
    this.budget = Math.min(opts.hold.afterFrames, opts.preCompletionFrames);
  }

  get gate(): StreamGate {
    return this;
  }

  get finished(): boolean {
    return this.state === "completed" || this.state === "interrupted";
  }

  get timeoutMs(): number {
    return this.opts.hold.timeoutMs ?? HOLD_DEFAULT_TIMEOUT_MS;
  }

  info(): StreamInfo {
    return {
      id: this.id,
      journalId: this.journalId,
      surface: this.opts.surface,
      testId: this.opts.testId,
      method: this.opts.method,
      path: this.opts.path,
      state: this.state,
      framesSent: this.framesSent,
      totalFrames: this.opts.totalFrames,
      holdCount: this.holdCount,
      heldSince: this.heldSince,
      timeoutMs: this.timeoutMs,
      ...(this.interruptReason !== undefined ? { interruptReason: this.interruptReason } : {}),
    };
  }

  mustWait(): boolean {
    return this.armed && this.budget === 0 && !this.finished;
  }

  wait(): Promise<boolean> {
    // A second wait while one is pending joins it: one hold, one timer.
    if (this.pending !== undefined) return this.pending.promise;
    const signal = this.lifecycle.signal;
    if (signal.aborted || this.finished) return Promise.resolve(false);
    let resolveWait: (released: boolean) => void = () => {};
    const promise = new Promise<boolean>((resolve) => {
      resolveWait = resolve;
    });
    // An aborted hold (timeout, reset, shutdown, client close) ends the
    // stream at once: it is interrupted, never left listed as held.
    const onAbort = (): void => this.finish("interrupted", this.lifecycle.reason());
    const settle = (released: boolean): void => {
      if (this.pending?.settle !== settle) return;
      this.pending = undefined;
      signal.removeEventListener("abort", onAbort);
      if (this.timer !== undefined) clearTimeout(this.timer);
      this.timer = undefined;
      const heldMs = this.heldSince === null ? 0 : Date.now() - this.heldSince;
      this.state = "streaming";
      this.heldSince = null;
      for (const cb of this.heldListeners) cb(false, heldMs);
      resolveWait(released);
    };
    this.pending = { promise, settle };
    signal.addEventListener("abort", onAbort, { once: true });
    this.timer = setTimeout(() => this.lifecycle.abortHold("hold timeout"), this.timeoutMs);
    this.timer.unref?.();
    this.state = "held";
    this.heldSince = Date.now();
    this.holdCount++;
    for (const cb of this.heldListeners) cb(true, 0);
    this.registry.changed(this);
    return promise;
  }

  frameWritten(): void {
    if (this.budget > 0) this.budget--;
    this.framesSent++;
  }

  completionWritten(): void {
    this.armed = false;
  }

  onHeldChange(cb: (held: boolean, heldMs: number) => void): void {
    this.heldListeners.push(cb);
  }

  /**
   * The synchronous release step: clear the timer, mark the stream streaming,
   * set the budget, and resolve the pending hold with `true`.
   */
  release(r: StreamRelease): void {
    this.budget = "all" in r ? Infinity : r.frames;
    this.pending?.settle(true);
    this.registry.changed(this);
  }

  setJournalId(id: string): void {
    this.journalId = id;
  }

  finish(state: "completed" | "interrupted", reason?: string): void {
    if (this.finished) return;
    // A hold still pending ends here, so its wait settles and its listeners go.
    this.pending?.settle(false);
    this.state = state;
    if (state === "interrupted" && reason !== undefined) this.interruptReason = reason;
    this.registry.finished(this);
  }
}

// ─── Registry ───────────────────────────────────────────────────────────────

/** How a parked waiter settled. */
export type WaiterOutcome =
  | { kind: "match"; streams: StreamInfo[] }
  | { kind: "timeout" }
  | { kind: "finished"; stream: StreamInfo }
  | { kind: "aborted" };

interface Waiter {
  filter: StreamFilter;
  scope: string | undefined;
  settle(outcome: WaiterOutcome): void;
}

/** Finished records kept so a release can tell 404 from 410. */
const FINISHED_CAP = 1000;

/**
 * The held streams of one owner (an LLMock server, or a standalone A2A/MCP
 * mock). Records are listed oldest first.
 */
export class StreamHoldRegistry {
  private readonly records = new Map<string, Stream>();
  private readonly finishedOrder: string[] = [];
  private readonly waiters = new Set<Waiter>();
  /** Set by {@link close}: a waiter added later settles `aborted` at once. */
  private closed = false;

  /** Register one stream that has a hold. Wakes matching waiters. */
  register(opts: HoldRegistration): HoldRecord {
    const stream = new Stream(this, opts);
    this.records.set(stream.id, stream);
    this.changed(stream);
    return stream;
  }

  /**
   * Snapshots of the streams that match `filter`, oldest first. `scope` is the
   * caller's test id: with one, only that test's streams are visible.
   */
  list(filter: StreamFilter = {}, scope?: string): StreamInfo[] {
    const out: StreamInfo[] = [];
    for (const stream of this.records.values()) {
      if (this.matches(stream, filter, scope)) out.push(stream.info());
    }
    return out;
  }

  /** The visible record with this id, if any. */
  find(id: string, scope?: string): StreamInfo | undefined {
    const stream = this.records.get(id);
    return stream && visible(stream, scope) ? stream.info() : undefined;
  }

  /** Release a held stream. Throws {@link HoldError} when it cannot. */
  release(id: string, scope: string | undefined, r: StreamRelease): StreamInfo {
    const stream = this.records.get(id);
    if (!stream || !visible(stream, scope)) {
      throw new HoldError(`No stream with id '${id}'`, "unknown_stream");
    }
    if (stream.finished) {
      throw new HoldError(`Stream '${id}' is ${stream.state}`, "finished", stream.info());
    }
    if (stream.state !== "held") {
      throw new HoldError(`Stream '${id}' is not held`, "not_held", stream.info());
    }
    stream.release(r);
    return stream.info();
  }

  /**
   * Park a waiter until a stream matches `filter`, the `filter.id` stream
   * finishes without matching, `timeoutMs` passes, or {@link abortAll} runs.
   * On a closed registry it settles `aborted` at once. Returns the function
   * that removes it without settling.
   */
  addWaiter(
    filter: StreamFilter,
    scope: string | undefined,
    timeoutMs: number,
    onSettle: (outcome: WaiterOutcome) => void,
  ): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const remove = (): void => {
      this.waiters.delete(waiter);
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    const waiter: Waiter = {
      filter,
      scope,
      settle: (outcome) => {
        if (!this.waiters.has(waiter)) return;
        remove();
        onSettle(outcome);
      },
    };
    this.waiters.add(waiter);
    if (this.closed) {
      waiter.settle({ kind: "aborted" });
      return remove;
    }
    timer = setTimeout(() => waiter.settle({ kind: "timeout" }), timeoutMs);
    timer.unref?.();
    return remove;
  }

  /** Abort every active stream and settle every waiter (reset, shutdown). */
  abortAll(): void {
    for (const stream of [...this.records.values()]) {
      if (!stream.finished) stream.lifecycle.abortHold("hold aborted");
    }
    for (const waiter of [...this.waiters]) waiter.settle({ kind: "aborted" });
  }

  /** {@link abortAll} for good (shutdown): later waiters settle `aborted` at once. */
  close(): void {
    this.closed = true;
    this.abortAll();
  }

  /** Abort only the active streams `owner` registered (a mounted mock's reset). */
  abortOwnedBy(owner: object): void {
    for (const stream of [...this.records.values()]) {
      if (!stream.finished && stream.owner === owner) {
        stream.lifecycle.abortHold("hold aborted");
      }
    }
  }

  /** Forget every record (after {@link abortAll}, on reset). */
  clear(): void {
    this.records.clear();
    this.finishedOrder.length = 0;
  }

  /** @internal Counts for leak checks in tests. */
  debugCounts(): { active: number; finished: number; waiters: number } {
    let active = 0;
    for (const stream of this.records.values()) if (!stream.finished) active++;
    return { active, finished: this.finishedOrder.length, waiters: this.waiters.size };
  }

  /** @internal A record changed state: wake the waiters it now matches. */
  changed(stream: Stream): void {
    for (const waiter of [...this.waiters]) {
      if (!visible(stream, waiter.scope)) continue;
      const matches = this.list(waiter.filter, waiter.scope);
      if (matches.length > 0) {
        waiter.settle({ kind: "match", streams: matches });
      } else if (waiter.filter.id === stream.id && stream.finished) {
        waiter.settle({ kind: "finished", stream: stream.info() });
      }
    }
  }

  /** @internal A record finished: cap the finished records, then wake waiters. */
  finished(stream: Stream): void {
    if (this.records.get(stream.id) !== stream) return;
    this.finishedOrder.push(stream.id);
    while (this.finishedOrder.length > FINISHED_CAP) {
      const dropped = this.finishedOrder.shift();
      if (dropped !== undefined) this.records.delete(dropped);
    }
    this.changed(stream);
  }

  private matches(stream: Stream, filter: StreamFilter, scope: string | undefined): boolean {
    if (!visible(stream, scope)) return false;
    if (filter.id !== undefined && stream.id !== filter.id) return false;
    if (filter.testId !== undefined && stream.info().testId !== filter.testId) return false;
    if (filter.state !== undefined && stream.state !== filter.state) return false;
    if (filter.surface !== undefined && stream.info().surface !== filter.surface) return false;
    return true;
  }
}

/**
 * A caller with no test id, or with the default one (`__default__`), sees
 * every stream; one with another test id sees only its own.
 */
function visible(stream: Stream, scope: string | undefined): boolean {
  return scope === undefined || scope === DEFAULT_TEST_ID || stream.info().testId === scope;
}

// ─── Registry lookup ────────────────────────────────────────────────────────

const hostRegistries = new WeakMap<object, StreamHoldRegistry>();
const responseRegistries = new WeakMap<http.ServerResponse, StreamHoldRegistry>();
const wsRegistries = new WeakMap<WebSocketConnection, StreamHoldRegistry>();

/** The registry of one LLMock server, keyed by its `HandlerDefaults`; created on first use. */
export function hostHoldRegistry(defaults: object): StreamHoldRegistry {
  let registry = hostRegistries.get(defaults);
  if (!registry) {
    registry = new StreamHoldRegistry();
    hostRegistries.set(defaults, registry);
  }
  return registry;
}

/** The registry of one LLMock server, if it was created. */
export function existingHostHoldRegistry(defaults: object): StreamHoldRegistry | undefined {
  return hostRegistries.get(defaults);
}

/** Bind an HTTP response to its server's registry (in the request listener). */
export function bindResponseHoldRegistry(
  res: http.ServerResponse,
  registry: StreamHoldRegistry,
): void {
  responseRegistries.set(res, registry);
}

/** The registry an HTTP delivery registers its hold in, if any. */
export function holdRegistryForResponse(res: http.ServerResponse): StreamHoldRegistry | undefined {
  return responseRegistries.get(res);
}

/** Bind a WS connection to its server's registry (at the upgrade dispatch). */
export function bindWsHoldRegistry(ws: WebSocketConnection, registry: StreamHoldRegistry): void {
  wsRegistries.set(ws, registry);
}

/** The registry a WS turn registers its hold in, if any. */
export function holdRegistryForWs(ws: WebSocketConnection): StreamHoldRegistry | undefined {
  return wsRegistries.get(ws);
}

// ─── Frame-loop helpers ─────────────────────────────────────────────────────

const rawCodecs = new WeakSet<object>();

/** Mark a codec `rawCodec` built, so a delivery with it reports `surface: "raw"`. */
export function markRawCodec<F>(codec: FrameCodec<F>): FrameCodec<F> {
  rawCodecs.add(codec);
  return codec;
}

/** Whether `rawCodec` built this codec. */
export function isRawCodec<F>(codec: FrameCodec<F>): boolean {
  return rawCodecs.has(codec);
}

/** The counted frames and the counted frames before the completion frame. */
export function countHoldFrames<F>(
  codec: FrameCodec<F>,
  frames: readonly F[],
): { totalFrames: number; preCompletionFrames: number } {
  let totalFrames = 0;
  let preCompletionFrames: number | undefined;
  for (const frame of frames) {
    if (preCompletionFrames === undefined && codec.completes?.(frame) === true) {
      preCompletionFrames = totalFrames;
    }
    if (codec.counts?.(frame) !== false) totalFrames++;
  }
  return { totalFrames, preCompletionFrames: preCompletionFrames ?? totalFrames };
}

/**
 * The surface of a `deliverStream` reply: `raw` for a codec `rawCodec` built,
 * else from the journaled request path.
 */
export function surfaceForDelivery<F>(path: string, codec: FrameCodec<F>): StreamSurface {
  if (isRawCodec(codec)) return "raw";
  const pathname = path.split("?")[0];
  if (pathname.endsWith("/chat/completions")) return "openai-chat";
  if (pathname.endsWith("/responses")) return "openai-responses";
  if (pathname.endsWith("/messages")) return "anthropic-messages";
  if (/:(stream)?generateContent$/i.test(pathname)) return "gemini";
  if (pathname.endsWith("/interactions")) return "gemini-interactions";
  if (/\/invoke(-with-response-stream)?$/.test(pathname)) return "bedrock-invoke";
  if (/\/converse(-stream)?$/.test(pathname)) return "bedrock-converse";
  if (pathname.endsWith("/audio/transcriptions")) return "transcription";
  if (pathname.endsWith("/api/chat") || pathname.endsWith("/api/generate")) return "ollama";
  if (pathname.endsWith("/v2/chat")) return "cohere";
  return "openai-chat";
}

// ─── Control routes ─────────────────────────────────────────────────────────

const STREAM_PARAMS = new Set(["testId", "state", "id", "surface", "waitMs"]);
const STREAM_STATES: ReadonlySet<string> = new Set<StreamState>([
  "streaming",
  "held",
  "completed",
  "interrupted",
]);
const STREAM_SURFACES: ReadonlySet<string> = new Set<StreamSurface>([
  "openai-chat",
  "openai-responses",
  "openai-responses-ws",
  "anthropic-messages",
  "gemini",
  "gemini-interactions",
  "bedrock-invoke",
  "bedrock-converse",
  "cohere",
  "ollama",
  "transcription",
  "raw",
  "openai-realtime",
  "gemini-live",
  "openai-live",
  "a2a",
  "mcp",
]);
const MAX_WAIT_MS = 30_000;
const MAX_RELEASE_FRAMES = 1_000_000;
const RELEASE_PATH_RE = /^\/streams\/([^/]+)\/release$/;

function isStreamState(value: string): value is StreamState {
  return STREAM_STATES.has(value);
}

function isStreamSurface(value: string): value is StreamSurface {
  return STREAM_SURFACES.has(value);
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
  return true;
}

/**
 * The caller's test id: `?testId=` wins over `X-Test-Id`. A header or a
 * query value that is present but blank is an error (a 400).
 */
function callerScope(
  req: http.IncomingMessage,
  params: URLSearchParams,
): string | undefined | { error: string } {
  const headerValue = req.headers["x-test-id"];
  const header = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof header === "string" && header.trim() === "") {
    return { error: "Invalid 'X-Test-Id': header is present but empty" };
  }
  const query = params.get("testId");
  if (query !== null && query.trim() === "") {
    return { error: "Invalid 'testId': the query parameter is present but empty" };
  }
  return query ?? header ?? undefined;
}

/**
 * Serve `GET /__aimock/streams` and `POST /__aimock/streams/{id}/release`.
 * `subPath` is the path after `/__aimock`. Returns `true` when it handled the
 * route.
 */
export async function handleStreamControl(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  subPath: string,
  registry: StreamHoldRegistry,
): Promise<boolean> {
  const params = new URL(req.url ?? "/", "http://localhost").searchParams;
  if (subPath === "/streams" && req.method === "GET") {
    listStreams(req, res, params, registry);
    return true;
  }
  const release = subPath.match(RELEASE_PATH_RE);
  if (release && req.method === "POST") {
    let id: string;
    try {
      id = decodeURIComponent(release[1]);
    } catch {
      // A malformed escape cannot name any stream.
      writeJson(res, 404, { error: `No stream with id '${release[1]}'`, code: "unknown_stream" });
      return true;
    }
    await releaseStreamRoute(req, res, id, params, registry);
    return true;
  }
  return false;
}

function listStreams(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  params: URLSearchParams,
  registry: StreamHoldRegistry,
): void {
  for (const key of params.keys()) {
    if (!STREAM_PARAMS.has(key)) {
      writeJson(res, 400, {
        error: `Unknown query parameter: '${key}'. Supported: ${[...STREAM_PARAMS].join(", ")}`,
      });
      return;
    }
  }
  const scope = callerScope(req, params);
  if (typeof scope === "object") {
    writeJson(res, 400, scope);
    return;
  }
  const filter: StreamFilter = {};
  const state = params.get("state");
  if (state !== null) {
    if (!isStreamState(state)) {
      writeJson(res, 400, {
        error: `Invalid 'state': must be one of ${[...STREAM_STATES].join(", ")}`,
      });
      return;
    }
    filter.state = state;
  }
  const surface = params.get("surface");
  if (surface !== null) {
    if (!isStreamSurface(surface)) {
      writeJson(res, 400, { error: `Invalid 'surface': '${surface}' is not a stream surface` });
      return;
    }
    filter.surface = surface;
  }
  const id = params.get("id");
  if (id !== null) filter.id = id;
  const waitRaw = params.get("waitMs");
  let waitMs = 0;
  if (waitRaw !== null) {
    if (!/^\d+$/.test(waitRaw) || Number(waitRaw) > MAX_WAIT_MS) {
      writeJson(res, 400, {
        error: `Invalid 'waitMs': must be an integer between 0 and ${MAX_WAIT_MS}`,
      });
      return;
    }
    waitMs = Number(waitRaw);
  }

  const streams = registry.list(filter, scope);
  if (waitMs === 0 || streams.length > 0) {
    writeJson(res, 200, { streams });
    return;
  }
  // A visible `id` stream that already finished without matching answers at once.
  if (id !== null) {
    const record = registry.find(id, scope);
    if (record && (record.state === "completed" || record.state === "interrupted")) {
      writeJson(res, 200, { streams: [record] });
      return;
    }
  }
  const onClose = (): void => {
    removeWaiter();
    req.off("close", onClose);
    res.off("close", onClose);
  };
  const removeWaiter = registry.addWaiter(filter, scope, waitMs, (outcome) => {
    req.off("close", onClose);
    res.off("close", onClose);
    if (res.destroyed || res.writableEnded) return;
    const answer =
      outcome.kind === "match"
        ? outcome.streams
        : outcome.kind === "finished"
          ? [outcome.stream]
          : [];
    writeJson(res, 200, { streams: answer });
  });
  req.on("close", onClose);
  res.on("close", onClose);
}

async function releaseStreamRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  id: string,
  params: URLSearchParams,
  registry: StreamHoldRegistry,
): Promise<void> {
  const scope = callerScope(req, params);
  if (typeof scope === "object") {
    writeJson(res, 400, scope);
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    writeJson(res, 400, { error: "Invalid JSON body" });
    return;
  }
  const parsed = parseRelease(body);
  if (typeof parsed === "string") {
    writeJson(res, 400, { error: parsed });
    return;
  }
  try {
    const stream = registry.release(id, scope, parsed);
    writeJson(res, 200, { released: "all" in parsed ? "all" : parsed.frames, stream });
  } catch (err) {
    if (!(err instanceof HoldError)) throw err;
    const status = err.code === "unknown_stream" ? 404 : err.code === "not_held" ? 409 : 410;
    writeJson(res, status, {
      error: err.message,
      code: err.code,
      ...(err.stream ? { stream: err.stream } : {}),
    });
  }
}

/** The release body, or the 400 message. */
function parseRelease(body: unknown): StreamRelease | string {
  if (!isPlainObject(body)) return "Body must be a JSON object with 'frames' or 'all'";
  const hasFrames = "frames" in body;
  const hasAll = "all" in body;
  if (hasFrames === hasAll) return "Body must contain exactly one of 'frames' or 'all'";
  for (const key of Object.keys(body)) {
    if (key !== "frames" && key !== "all") return `Unknown body field: '${key}'`;
  }
  if (hasAll) {
    if (body.all !== true) return "'all' must be true";
    return { all: true };
  }
  const frames = body.frames;
  if (
    typeof frames !== "number" ||
    !Number.isInteger(frames) ||
    frames < 1 ||
    frames > MAX_RELEASE_FRAMES
  ) {
    return `'frames' must be an integer between 1 and ${MAX_RELEASE_FRAMES}`;
  }
  return { frames };
}

// ─── JS controls ────────────────────────────────────────────────────────────

const DEFAULT_WAIT_FOR_HELD_MS = 5000;

/** `streams`, `waitForHeld` and `releaseStream`, over whatever registry is bound. */
export class StreamHoldControls {
  constructor(private readonly registry: () => StreamHoldRegistry | undefined) {}

  streams(filter?: StreamFilter): StreamInfo[] {
    return this.registry()?.list(filter ?? {}) ?? [];
  }

  waitForHeld(filter?: StreamFilter & { timeoutMs?: number }): Promise<StreamInfo> {
    const registry = this.registry();
    if (!registry) {
      return Promise.reject(new HoldError("waitForHeld: no stream hold registry is bound"));
    }
    const { timeoutMs = DEFAULT_WAIT_FOR_HELD_MS, ...rest } = filter ?? {};
    const held: StreamFilter = { ...rest, state: "held" };
    const now = registry.list(held);
    if (now.length > 0) return Promise.resolve(now[0]);
    if (held.id !== undefined) {
      const record = registry.find(held.id);
      if (record && (record.state === "completed" || record.state === "interrupted")) {
        return Promise.reject(
          new HoldError(`waitForHeld: stream '${held.id}' is ${record.state}`, "finished", record),
        );
      }
    }
    return new Promise<StreamInfo>((resolve, reject) => {
      registry.addWaiter(held, undefined, timeoutMs, (outcome) => {
        switch (outcome.kind) {
          case "match":
            resolve(outcome.streams[0]);
            return;
          case "finished":
            reject(
              new HoldError(
                `waitForHeld: stream '${outcome.stream.id}' is ${outcome.stream.state}`,
                "finished",
                outcome.stream,
              ),
            );
            return;
          case "timeout":
            reject(new HoldError(`waitForHeld: no held stream within ${timeoutMs}ms`));
            return;
          case "aborted":
            reject(new HoldError("waitForHeld: aborted by a reset or shutdown"));
            return;
        }
      });
    });
  }

  releaseStream(id: string, release: StreamRelease): StreamInfo {
    // The same rules as the HTTP route: JavaScript callers can pass anything.
    const parsed = parseRelease(release);
    if (typeof parsed === "string") throw new TypeError(`releaseStream: ${parsed}`);
    const registry = this.registry();
    if (!registry) throw new HoldError(`No stream with id '${id}'`, "unknown_stream");
    return registry.release(id, undefined, parsed);
  }
}
