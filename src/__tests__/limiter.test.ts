import { describe, it, expect } from "vitest";
import { ConcurrencyLimiter, RequestRateLimiter, scopeKey } from "../limiter.js";

function clock(start: number): { now: () => number; advance: (ms: number) => void } {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

// 2026-12-20T00:00:00.000Z, a minute boundary.
const T0 = Date.UTC(2026, 11, 20, 0, 0, 0);

describe("scopeKey", () => {
  it("builds per-key, per-IP and global scope strings", () => {
    expect(scopeKey("key", "web")).toBe("key:web");
    expect(scopeKey("ip", "1.2.3.4")).toBe("ip:1.2.3.4");
    expect(scopeKey("global")).toBe("global");
  });
});

describe("RequestRateLimiter", () => {
  it("allows up to rpm requests per fixed minute window, then denies", () => {
    const c = clock(T0 + 10_000);
    const rl = new RequestRateLimiter({ rpm: 2, now: c.now });
    expect(rl.hit("key:a")).toEqual({
      limited: false,
      limit: 2,
      remaining: 1,
      resetAt: T0 + 60_000,
    });
    expect(rl.hit("key:a").limited).toBe(false);
    expect(rl.hit("key:a")).toEqual({
      limited: true,
      reason: "rpm",
      retryAfterSeconds: 50,
      limit: 2,
      remaining: 0,
      resetAt: T0 + 60_000,
    });
  });

  it("does not consume when a request is denied", () => {
    const c = clock(T0);
    const rl = new RequestRateLimiter({ rpm: 1, now: c.now });
    rl.hit("s");
    rl.hit("s");
    rl.hit("s");
    expect(rl.used("s")).toBe(1);
  });

  it("resets at the next minute boundary", () => {
    const c = clock(T0 + 59_999);
    const rl = new RequestRateLimiter({ rpm: 1, now: c.now });
    expect(rl.hit("s").limited).toBe(false);
    expect(rl.hit("s").limited).toBe(true);
    c.advance(1);
    expect(rl.hit("s").limited).toBe(false);
  });

  it("keeps separate buckets per scope", () => {
    const c = clock(T0);
    const rl = new RequestRateLimiter({ rpm: 1, now: c.now });
    expect(rl.hit("key:a").limited).toBe(false);
    expect(rl.hit("key:b").limited).toBe(false);
    expect(rl.hit("ip:1.1.1.1").limited).toBe(false);
    expect(rl.hit("key:a").limited).toBe(true);
  });

  it("check() reports without consuming, so callers can check several scopes then consume all", () => {
    const c = clock(T0);
    const rl = new RequestRateLimiter({ rpm: 1, now: c.now });
    expect(rl.check("s").limited).toBe(false);
    expect(rl.check("s").limited).toBe(false);
    rl.consume("s");
    expect(rl.check("s").limited).toBe(true);
  });

  it("retryAfterSeconds is at least 1", () => {
    const c = clock(T0 + 59_999);
    const rl = new RequestRateLimiter({ rpm: 1, now: c.now });
    rl.hit("s");
    const d = rl.hit("s");
    expect(d.limited && d.retryAfterSeconds).toBe(1);
  });

  it("forgets expired windows", () => {
    const c = clock(T0);
    const rl = new RequestRateLimiter({ rpm: 5, now: c.now });
    rl.hit("a");
    rl.hit("b");
    c.advance(60_000);
    rl.hit("c");
    expect(rl.size()).toBe(1);
  });

  it("rejects a non-positive or non-integer rpm", () => {
    expect(() => new RequestRateLimiter({ rpm: 0 })).toThrow(RangeError);
    expect(() => new RequestRateLimiter({ rpm: 1.5 })).toThrow(RangeError);
  });
});

describe("ConcurrencyLimiter", () => {
  it("hands out tickets up to max, then denies", () => {
    const c = clock(T0);
    const cl = new ConcurrencyLimiter({ max: 2, now: c.now });
    const a = cl.acquire("key:a");
    const b = cl.acquire("key:a");
    expect(a.limited).toBe(false);
    expect(b.limited).toBe(false);
    expect(cl.acquire("key:a")).toEqual({
      limited: true,
      reason: "concurrency",
      retryAfterSeconds: 1,
      limit: 2,
      remaining: 0,
      resetAt: T0 + 1000,
    });
    expect(cl.inFlight("key:a")).toBe(2);
  });

  it("release() frees a slot and is idempotent", () => {
    const cl = new ConcurrencyLimiter({ max: 1 });
    const a = cl.acquire("s");
    if (a.limited) throw new Error("expected a ticket");
    expect(cl.acquire("s").limited).toBe(true);
    a.ticket.release();
    a.ticket.release();
    a.ticket.release();
    expect(cl.inFlight("s")).toBe(0);
    const b = cl.acquire("s");
    expect(b.limited).toBe(false);
    expect(cl.inFlight("s")).toBe(1);
    // A second release of the old ticket must not free b's slot.
    a.ticket.release();
    expect(cl.inFlight("s")).toBe(1);
  });

  it("reports remaining slots on success", () => {
    const cl = new ConcurrencyLimiter({ max: 3 });
    const a = cl.acquire("s");
    expect(a.limited === false && a.remaining).toBe(2);
  });

  it("keeps separate counters per scope", () => {
    const cl = new ConcurrencyLimiter({ max: 1 });
    expect(cl.acquire("key:a").limited).toBe(false);
    expect(cl.acquire("global").limited).toBe(false);
    expect(cl.acquire("key:a").limited).toBe(true);
  });

  it("drops a scope from memory when its last ticket is released", () => {
    const cl = new ConcurrencyLimiter({ max: 1 });
    const a = cl.acquire("s");
    if (a.limited) throw new Error("expected a ticket");
    a.ticket.release();
    expect(cl.size()).toBe(0);
  });

  it("rejects a non-positive or non-integer max", () => {
    expect(() => new ConcurrencyLimiter({ max: 0 })).toThrow(RangeError);
    expect(() => new ConcurrencyLimiter({ max: 2.5 })).toThrow(RangeError);
  });
});

describe("limiter: a minute boundary between check and consume (K4)", () => {
  /** A clock that returns each reading in turn, then keeps the last one. */
  function readings(...times: number[]): { now: () => number; reads: () => number } {
    let i = 0;
    return {
      now: () => times[Math.min(i++, times.length - 1)],
      reads: () => i,
    };
  }

  it("check then consume counts the request in the window it was checked against", () => {
    // check reads 1 ms before the boundary; a second clock read would be past it.
    const c = readings(T0 + 59_999, T0 + 60_000, T0 + 60_001);
    const rl = new RequestRateLimiter({ rpm: 1, now: c.now });
    expect(rl.check("key:a").limited).toBe(false);
    rl.consume("key:a");
    // The new window has not admitted anything: its first request fits.
    expect(rl.check("key:a").limited).toBe(false);
  });

  it("hit reads the clock once", () => {
    const c = readings(T0 + 59_999, T0 + 60_000, T0 + 60_001);
    const rl = new RequestRateLimiter({ rpm: 1, now: c.now });
    expect(rl.hit("key:a").limited).toBe(false);
    expect(c.reads()).toBe(1);
    expect(rl.hit("key:a").limited).toBe(false);
  });

  it("an explicit now is used by both calls", () => {
    const rl = new RequestRateLimiter({ rpm: 1, now: () => T0 + 60_000 });
    expect(rl.check("key:a", T0 + 59_999).limited).toBe(false);
    rl.consume("key:a", T0 + 59_999);
    expect(rl.check("key:a", T0 + 59_999).limited).toBe(true);
    expect(rl.check("key:a").limited).toBe(false);
  });

  it("a consume whose window has passed counts nothing", () => {
    const c = clock(T0 + 59_999);
    const rl = new RequestRateLimiter({ rpm: 1, now: c.now });
    expect(rl.check("key:a").limited).toBe(false);
    c.advance(1);
    // Something else rolls the window before the consume.
    expect(rl.used("key:a")).toBe(0);
    rl.consume("key:a");
    expect(rl.used("key:a")).toBe(0);
    expect(rl.check("key:a").limited).toBe(false);
  });
});

describe("limiter: limits above Number.MAX_SAFE_INTEGER (K5)", () => {
  it("rejects an rpm or max that is not a safe integer", () => {
    expect(() => new RequestRateLimiter({ rpm: 2 ** 53 })).toThrow(RangeError);
    expect(() => new ConcurrencyLimiter({ max: 1e300 })).toThrow(RangeError);
    expect(() => new RequestRateLimiter({ rpm: Number.MAX_SAFE_INTEGER })).not.toThrow();
    expect(() => new ConcurrencyLimiter({ max: Number.MAX_SAFE_INTEGER })).not.toThrow();
  });
});
