/**
 * In-memory request limiting: fixed-window requests per minute and
 * concurrency tickets, each keyed by a scope string (see `scopeKey`).
 *
 * Every check is synchronous, so a check-then-consume sequence across
 * several scopes is atomic on Node's event loop. A rate `consume` counts at
 * the time its `check` read, so the pair is atomic across a minute boundary
 * too. A denial never consumes.
 */

const MINUTE_MS = 60_000;

export type LimitReason = "rpm" | "concurrency";

/** A refused request: enough to build provider-native 429 headers. */
export interface LimitDenial {
  limited: true;
  reason: LimitReason;
  /** Whole seconds until a retry can succeed; at least 1. */
  retryAfterSeconds: number;
  limit: number;
  remaining: number;
  /** Epoch milliseconds when the limit resets. */
  resetAt: number;
}

/** An allowed request, with the state after it is counted. */
export interface LimitAllowed {
  limited: false;
  limit: number;
  remaining: number;
  /** Epoch milliseconds when the limit resets. */
  resetAt: number;
}

export type LimitResult = LimitAllowed | LimitDenial;

export type ScopeKind = "key" | "ip" | "global";

/** `key:<id>`, `ip:<addr>`, or `global`. */
export function scopeKey(kind: ScopeKind, id?: string): string {
  return kind === "global" ? "global" : `${kind}:${id ?? ""}`;
}

/** A positive safe integer (at most Number.MAX_SAFE_INTEGER), as config parsing requires. */
function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer, got ${value}`);
  }
}

function retryAfterSeconds(resetAt: number, now: number): number {
  return Math.max(1, Math.ceil((resetAt - now) / 1000));
}

export interface RequestRateLimiterOptions {
  /** Requests allowed per scope per fixed minute window. */
  rpm: number;
  now?: () => number;
}

/** Fixed-window request counts per minute, one bucket per scope. */
export class RequestRateLimiter {
  private readonly rpm: number;
  private readonly now: () => number;
  private readonly counts = new Map<string, number>();
  private windowStart = Number.NEGATIVE_INFINITY;
  /** The scope and time of the last `check`, for the `consume` that follows it. */
  private checked: { scope: string; now: number } | undefined;

  constructor(options: RequestRateLimiterOptions) {
    assertPositiveInteger("rpm", options.rpm);
    this.rpm = options.rpm;
    this.now = options.now ?? Date.now;
  }

  /** Rolls to the current window, dropping every expired count. */
  private roll(now: number): number {
    const start = Math.floor(now / MINUTE_MS) * MINUTE_MS;
    if (start !== this.windowStart) {
      this.windowStart = start;
      this.counts.clear();
    }
    return start + MINUTE_MS;
  }

  /**
   * Whether one more request in `scope` fits, without counting it. The time
   * it read is kept for the `consume` of the same scope that follows, so the
   * request is counted in the window it was checked against.
   */
  check(scope: string, now: number = this.now()): LimitResult {
    this.checked = { scope, now };
    const resetAt = this.roll(now);
    const used = this.counts.get(scope) ?? 0;
    if (used >= this.rpm) {
      return {
        limited: true,
        reason: "rpm",
        retryAfterSeconds: retryAfterSeconds(resetAt, now),
        limit: this.rpm,
        remaining: 0,
        resetAt,
      };
    }
    return { limited: false, limit: this.rpm, remaining: this.rpm - used - 1, resetAt };
  }

  /**
   * Counts one request in `scope`. Call only after `check` allowed it. With
   * no `now`, it uses the time of the last `check` of `scope` (it does not
   * read the clock again), so a minute boundary between the two cannot count
   * the request in a window it was not checked against. When that window has
   * already passed, nothing is counted: its counts are gone.
   */
  consume(scope: string, now?: number): void {
    const checked = this.checked;
    this.checked = undefined;
    const at = now ?? (checked?.scope === scope ? checked.now : this.now());
    if (Math.floor(at / MINUTE_MS) * MINUTE_MS < this.windowStart) return;
    this.roll(at);
    this.counts.set(scope, (this.counts.get(scope) ?? 0) + 1);
  }

  /** `check`, then `consume` when allowed, both at one clock reading. */
  hit(scope: string): LimitResult {
    const now = this.now();
    const result = this.check(scope, now);
    if (!result.limited) this.consume(scope, now);
    return result;
  }

  /** Requests counted in `scope` in the current window. */
  used(scope: string): number {
    this.roll(this.now());
    return this.counts.get(scope) ?? 0;
  }

  /** Scopes held in memory. */
  size(): number {
    this.roll(this.now());
    return this.counts.size;
  }
}

/** A held concurrency slot. `release` is idempotent. */
export interface ConcurrencyTicket {
  readonly scope: string;
  release(): void;
}

export type AcquireResult =
  | { limited: false; ticket: ConcurrencyTicket; limit: number; remaining: number }
  | LimitDenial;

export interface ConcurrencyLimiterOptions {
  /** Requests in flight allowed per scope. */
  max: number;
  now?: () => number;
}

/** In-flight request counters with tickets, one counter per scope. */
export class ConcurrencyLimiter {
  private readonly max: number;
  private readonly now: () => number;
  private readonly active = new Map<string, number>();

  constructor(options: ConcurrencyLimiterOptions) {
    assertPositiveInteger("max", options.max);
    this.max = options.max;
    this.now = options.now ?? Date.now;
  }

  /**
   * A ticket for one slot in `scope`, or a denial when `scope` is full.
   * A concurrency slot has no fixed reset time, so a denial suggests
   * retrying after 1 second.
   */
  acquire(scope: string): AcquireResult {
    const used = this.active.get(scope) ?? 0;
    if (used >= this.max) {
      return {
        limited: true,
        reason: "concurrency",
        retryAfterSeconds: 1,
        limit: this.max,
        remaining: 0,
        resetAt: this.now() + 1000,
      };
    }
    this.active.set(scope, used + 1);
    let released = false;
    const ticket: ConcurrencyTicket = {
      scope,
      release: () => {
        if (released) return;
        released = true;
        const current = this.active.get(scope) ?? 0;
        if (current <= 1) this.active.delete(scope);
        else this.active.set(scope, current - 1);
      },
    };
    return { limited: false, ticket, limit: this.max, remaining: this.max - used - 1 };
  }

  /** Tickets held in `scope`. */
  inFlight(scope: string): number {
    return this.active.get(scope) ?? 0;
  }

  /** Scopes with at least one ticket held. */
  size(): number {
    return this.active.size;
  }
}
