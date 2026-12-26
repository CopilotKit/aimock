import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import {
  ACCESS_LOG_PREFIX,
  AuthFailureSampler,
  type AuthFailureFlush,
  buildAccessLogEntry,
  buildAccessLogLine,
  buildFixtureLogLine,
  FIXTURE_LOG_PREFIX,
  fingerprintSecret,
  redactCredentialQuery,
  type AccessLogInput,
} from "../access-log.js";

const CANARY = "sk-canary-DO-NOT-LOG-0123456789abcdef";
const T0 = Date.UTC(2026, 11, 20, 0, 0, 0);
/** The sampler's default cap on IPs held in memory. */
const SAMPLER_CAP = 10_000;

describe("fingerprintSecret", () => {
  it("returns the first 12 hex chars of sha256(secret)", () => {
    const want = createHash("sha256").update(CANARY).digest("hex").slice(0, 12);
    expect(fingerprintSecret(CANARY)).toBe(want);
    expect(fingerprintSecret(CANARY)).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe("redactCredentialQuery", () => {
  it("masks every credential parameter, case-insensitively", () => {
    const out = redactCredentialQuery(
      "/v1beta/models/g:streamGenerateContent?alt=sse&key=AAA&API_KEY=B&apikey=C&token=D&access_token=E&auth=F&signature=G",
    );
    expect(out).toBe(
      "/v1beta/models/g:streamGenerateContent?alt=sse&key=[REDACTED]&API_KEY=[REDACTED]&apikey=[REDACTED]&token=[REDACTED]&access_token=[REDACTED]&auth=[REDACTED]&signature=[REDACTED]",
    );
  });

  it("leaves paths without a query and non-credential params unchanged", () => {
    expect(redactCredentialQuery("/v1/chat/completions")).toBe("/v1/chat/completions");
    expect(redactCredentialQuery("/x?alt=sse&keys=1&monkey=2")).toBe("/x?alt=sse&keys=1&monkey=2");
  });

  it("works on full URLs and keeps the fragment", () => {
    expect(redactCredentialQuery("https://h.example/p?key=S#frag")).toBe(
      "https://h.example/p?key=[REDACTED]#frag",
    );
  });

  it("catches percent-encoded parameter names", () => {
    expect(redactCredentialQuery("/p?ap%69_key=S")).toBe("/p?ap%69_key=[REDACTED]");
  });

  it("masks a credential name that has an empty value or repeats", () => {
    expect(redactCredentialQuery("/p?key=&key=S")).toBe("/p?key=[REDACTED]&key=[REDACTED]");
  });
});

function base(): AccessLogInput {
  return {
    event: "request",
    ip: "203.0.113.9",
    keyId: "showcase-web",
    keyFingerprint: fingerprintSecret(CANARY),
    method: "POST",
    route: `/v1beta/models/gemini-2.5-flash:generateContent?key=${CANARY}`,
    provider: "gemini",
    model: "gemini-2.5-flash",
    status: 200,
    latencyMs: 2310,
    upstream: true,
  };
}

describe("buildAccessLogEntry: client-supplied text", () => {
  it("caps the model at 128 characters with a truncation marker", () => {
    const entry = buildAccessLogEntry({ ...base(), model: "m".repeat(10_000) }, () => T0);
    expect(entry.model).toBe(`${"m".repeat(128)}...`);
    const exact = buildAccessLogEntry({ ...base(), model: "m".repeat(128) }, () => T0);
    expect(exact.model).toBe("m".repeat(128));
  });

  it("strips control characters from model, route, method and ip", () => {
    const entry = buildAccessLogEntry(
      {
        ...base(),
        model: "gpt\n-4o\u0000\u001b[31m\u007f\u0085",
        route: "/v1/chat\r\n/completions\u0007",
        method: "PO\tST",
        ip: "203.0.113.9\n",
      },
      () => T0,
    );
    expect(entry.model).toBe("gpt-4o[31m");
    expect(entry.route).toBe("/v1/chat/completions");
    expect(entry.method).toBe("POST");
    expect(entry.ip).toBe("203.0.113.9");
  });

  it("caps the route, method and ip", () => {
    const entry = buildAccessLogEntry(
      { ...base(), route: `/${"r".repeat(5000)}`, method: "M".repeat(100), ip: "1".repeat(100) },
      () => T0,
    );
    expect(entry.route).toBe(`/${"r".repeat(2047)}...`);
    expect(entry.method).toBe(`${"M".repeat(32)}...`);
    expect(entry.ip).toBe(`${"1".repeat(64)}...`);
  });

  it("strips control characters before redacting, so none can hide a credential name", () => {
    const entry = buildAccessLogEntry({ ...base(), route: `/p?ke\ny=${CANARY}` }, () => T0);
    expect(entry.route).toBe("/p?key=[REDACTED]");
  });

  it("keeps a null model as null", () => {
    expect(buildAccessLogEntry({ ...base(), model: null }, () => T0).model).toBeNull();
  });
});

describe("buildAccessLogEntry / buildAccessLogLine", () => {
  it("builds a full entry with an ISO timestamp and a redacted route", () => {
    const entry = buildAccessLogEntry(base(), () => T0);
    expect(entry).toEqual({
      ts: "2026-12-20T00:00:00.000Z",
      event: "request",
      ip: "203.0.113.9",
      keyId: "showcase-web",
      keyFingerprint: fingerprintSecret(CANARY),
      method: "POST",
      route: "/v1beta/models/gemini-2.5-flash:generateContent?key=[REDACTED]",
      provider: "gemini",
      model: "gemini-2.5-flash",
      status: 200,
      latencyMs: 2310,
      upstream: true,
    });
  });

  it("emits one line of JSON", () => {
    const line = buildAccessLogLine(base(), () => T0);
    expect(line.includes("\n")).toBe(false);
    expect(JSON.parse(line).event).toBe("request");
    expect(ACCESS_LOG_PREFIX).toBe("[aimock] access");
  });

  it("leaves unknown optional fields unset", () => {
    const entry = buildAccessLogEntry(
      { event: "auth_failure", ip: "1.1.1.1", method: "GET", route: "/v1/models", status: 401 },
      () => T0,
    );
    expect(Object.keys(entry).sort()).toEqual(
      ["event", "ip", "method", "route", "status", "ts"].sort(),
    );
  });

  it("carries reason and suppressed when given", () => {
    const entry = buildAccessLogEntry(
      {
        event: "limited",
        ip: "1.1.1.1",
        method: "POST",
        route: "/v1/chat/completions",
        status: 429,
        reason: "rpm",
        suppressed: 3,
      },
      () => T0,
    );
    expect(entry.reason).toBe("rpm");
    expect(entry.suppressed).toBe(3);
  });

  it("never emits a secret value, even when extra properties sneak in", () => {
    const sneaky = {
      ...base(),
      authorization: `Bearer ${CANARY}`,
      apiKey: CANARY,
      headers: { "x-api-key": CANARY },
      body: { prompt: CANARY },
    };
    const line = buildAccessLogLine(sneaky, () => T0);
    expect(line).not.toContain(CANARY);
    expect(line).not.toContain("authorization");
  });
});

describe("buildFixtureLogLine", () => {
  it("is a distinct prefix and kind, cleaned and masked as an access line, with no upstream field", () => {
    expect(FIXTURE_LOG_PREFIX).toBe("[aimock] fixture");
    expect(FIXTURE_LOG_PREFIX).not.toBe(ACCESS_LOG_PREFIX);
    const line = buildFixtureLogLine(
      {
        ip: "10.0.0.1\u0000",
        keyId: "ci",
        keyFingerprint: fingerprintSecret(CANARY),
        method: "PO\nST",
        route: `/v1/chat/completions?api_key=${CANARY}&x=${"a".repeat(3000)}`,
        provider: "openai",
        model: `m\u0007${"b".repeat(200)}`,
        status: 200,
        latencyMs: 3,
      },
      () => T0,
    );
    expect(line).not.toContain(CANARY);
    const entry = JSON.parse(line) as Record<string, unknown>;
    expect(entry).toMatchObject({
      ts: new Date(T0).toISOString(),
      kind: "fixture",
      ip: "10.0.0.1",
      keyId: "ci",
      method: "POST",
      provider: "openai",
      status: 200,
      latencyMs: 3,
    });
    expect(entry.route).toMatch(/\.\.\.$/);
    expect((entry.route as string).length).toBe(2048 + 3);
    expect(entry.model).toBe(`m${"b".repeat(127)}...`);
    for (const field of ["event", "upstream", "reason", "aborted", "suppressed"]) {
      expect(entry).not.toHaveProperty(field);
    }
  });
});

describe("AuthFailureSampler", () => {
  function clock(start: number): { now: () => number; advance: (ms: number) => void } {
    let t = start;
    return {
      now: () => t,
      advance: (ms: number) => {
        t += ms;
      },
    };
  }

  it("logs the first failure per IP per minute and counts the rest as suppressed", () => {
    const c = clock(T0);
    const s = new AuthFailureSampler({ now: c.now });
    expect(s.record("1.1.1.1", 401)).toEqual({ suppressed: 0, status: 401 });
    expect(s.record("1.1.1.1", 401)).toBeNull();
    expect(s.record("1.1.1.1", 403)).toBeNull();
    c.advance(30_000);
    expect(s.record("1.1.1.1", 401)).toBeNull();
    c.advance(30_000);
    expect(s.record("1.1.1.1", 401)).toEqual({ suppressed: 3, status: 401 });
  });

  it("samples each IP independently", () => {
    const s = new AuthFailureSampler({ now: () => T0 });
    expect(s.record("1.1.1.1", 401)).not.toBeNull();
    expect(s.record("2.2.2.2", 401)).not.toBeNull();
    expect(s.record("1.1.1.1", 401)).toBeNull();
  });

  it("flush() reports suppressed counts from expired windows and forgets them", () => {
    const c = clock(T0);
    const s = new AuthFailureSampler({ now: c.now });
    s.record("1.1.1.1", 401);
    s.record("1.1.1.1", 403);
    s.record("2.2.2.2", 401);
    expect(s.flush()).toEqual([]);
    c.advance(60_000);
    expect(s.flush()).toEqual([
      { ip: "1.1.1.1", suppressed: 1, status: 403, route: "", reason: "" },
    ]);
    expect(s.size()).toBe(0);
    expect(s.record("1.1.1.1", 401)).toEqual({ suppressed: 0, status: 401 });
  });

  it("evicts expired IPs on record() and emits their suppressed counts", () => {
    const c = clock(T0);
    const flushed: AuthFailureFlush[] = [];
    const s = new AuthFailureSampler({ now: c.now, onFlush: (f) => flushed.push(f) });
    s.record("1.1.1.1", 401, "/v1/chat/completions", "invalid");
    s.record("1.1.1.1", 403, "/v1/messages", "missing");
    s.record("2.2.2.2", 401);
    c.advance(60_000);
    expect(s.record("3.3.3.3", 401)).toEqual({ suppressed: 0, status: 401 });
    expect(flushed).toEqual([
      { ip: "1.1.1.1", suppressed: 1, status: 403, route: "/v1/messages", reason: "missing" },
    ]);
    expect(s.size()).toBe(1);
  });

  it("an IP's own expired window still reports through its next line, not a flush", () => {
    const c = clock(T0);
    const flushed: AuthFailureFlush[] = [];
    const s = new AuthFailureSampler({ now: c.now, onFlush: (f) => flushed.push(f) });
    s.record("1.1.1.1", 401);
    s.record("1.1.1.1", 401);
    c.advance(60_000);
    expect(s.record("1.1.1.1", 401)).toEqual({ suppressed: 1, status: 401 });
    expect(flushed).toEqual([]);
  });

  it("stays bounded across 100,000 distinct IPs and loses no suppressed count", () => {
    const c = clock(T0);
    let emitted = 0;
    const s = new AuthFailureSampler({
      now: c.now,
      onFlush: (f) => {
        emitted += f.suppressed;
      },
    });
    let maxSize = 0;
    for (let i = 0; i < 100_000; i++) {
      const ip = `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
      s.record(ip, 401);
      s.record(ip, 401); // suppressed
      maxSize = Math.max(maxSize, s.size());
      c.advance(1); // 100 s in all: windows expire along the way
    }
    expect(maxSize).toBeLessThanOrEqual(SAMPLER_CAP);
    c.advance(60_000);
    for (const f of s.flush()) emitted += f.suppressed;
    expect(emitted).toBe(100_000);
    expect(s.size()).toBe(0);
  });

  it("stays at its cap under 1,000,000 distinct IPs inside one window", () => {
    let emitted = 0;
    const s = new AuthFailureSampler({
      now: () => T0,
      onFlush: (f) => {
        emitted += f.suppressed;
      },
    });
    for (let i = 0; i < 1_000_000; i++) {
      const ip = `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
      s.record(ip, 401);
      if (i % 10 === 0) s.record(ip, 401); // suppressed
    }
    expect(s.size()).toBe(SAMPLER_CAP);
    // Entries pushed out by the cap report their pending count when evicted.
    expect(s.flush()).toEqual([]); // still inside the window: nothing expires
    expect(emitted).toBe(100_000 - SAMPLER_CAP / 10);
  });

  it("honours a custom cap", () => {
    const s = new AuthFailureSampler({ now: () => T0, maxIps: 3 });
    for (const ip of ["1.1.1.1", "2.2.2.2", "3.3.3.3", "4.4.4.4"]) s.record(ip, 401);
    expect(s.size()).toBe(3);
    // The oldest IP was evicted, so it logs again.
    expect(s.record("1.1.1.1", 401)).toEqual({ suppressed: 0, status: 401 });
  });
});
