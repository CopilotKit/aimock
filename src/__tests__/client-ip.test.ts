import { describe, it, expect } from "vitest";
import { normalizeIp, resolveClientIp } from "../client-ip.js";

describe("normalizeIp", () => {
  it("strips the ::ffff: prefix from IPv4-mapped addresses", () => {
    expect(normalizeIp("::ffff:10.0.0.1")).toBe("10.0.0.1");
    expect(normalizeIp("::FFFF:10.0.0.1")).toBe("10.0.0.1");
  });

  it("keeps plain IPv4 and IPv6 addresses, trimmed and lowercased", () => {
    expect(normalizeIp(" 10.0.0.1 ")).toBe("10.0.0.1");
    expect(normalizeIp("2001:DB8::1")).toBe("2001:db8::1");
  });

  it("does not strip ::ffff: from a non-IPv4 suffix", () => {
    expect(normalizeIp("::ffff:abcd")).toBe("::ffff:abcd");
  });
});

describe("resolveClientIp", () => {
  const xff = "1.1.1.1, 2.2.2.2";
  const peer = "3.3.3.3";

  it("returns the socket peer and ignores X-Forwarded-For when hops is 0 or undefined", () => {
    expect(resolveClientIp(peer, xff, 0)).toBe(peer);
    expect(resolveClientIp(peer, xff, undefined)).toBe(peer);
    expect(resolveClientIp(peer, xff)).toBe(peer);
  });

  it("matches Express numeric trust proxy semantics", () => {
    expect(resolveClientIp(peer, xff, 1)).toBe("2.2.2.2");
    expect(resolveClientIp(peer, xff, 2)).toBe("1.1.1.1");
  });

  it("clamps to the leftmost entry when hops exceeds the chain", () => {
    expect(resolveClientIp(peer, xff, 5)).toBe("1.1.1.1");
  });

  it("returns the peer when hops > 0 but there is no X-Forwarded-For", () => {
    expect(resolveClientIp(peer, undefined, 1)).toBe(peer);
    expect(resolveClientIp(peer, "", 1)).toBe(peer);
  });

  it("joins repeated X-Forwarded-For headers in order", () => {
    expect(resolveClientIp(peer, ["1.1.1.1", "2.2.2.2"], 2)).toBe("1.1.1.1");
    expect(resolveClientIp(peer, ["1.1.1.1", "2.2.2.2"], 1)).toBe("2.2.2.2");
  });

  it("skips empty entries like Express proxy-addr", () => {
    expect(resolveClientIp(peer, "1.1.1.1,, 2.2.2.2 ,", 2)).toBe("1.1.1.1");
  });

  it("normalizes IPv4-mapped addresses in the peer and the chain", () => {
    expect(resolveClientIp("::ffff:3.3.3.3", undefined, 0)).toBe("3.3.3.3");
    expect(resolveClientIp("::ffff:3.3.3.3", "::ffff:1.1.1.1", 1)).toBe("1.1.1.1");
  });

  it("treats a negative or non-finite hop count as 0", () => {
    expect(resolveClientIp(peer, xff, -1)).toBe(peer);
    expect(resolveClientIp(peer, xff, Number.NaN)).toBe(peer);
  });

  it("returns an empty string when there is no socket peer and no trusted chain", () => {
    expect(resolveClientIp(undefined, xff, 0)).toBe("");
  });

  it("strips a port from a forwarded IPv4 entry", () => {
    expect(resolveClientIp(peer, "1.2.3.4:5678", 1)).toBe("1.2.3.4");
  });

  it("strips the brackets and port from a forwarded IPv6 entry", () => {
    expect(resolveClientIp(peer, "[::1]:443", 1)).toBe("::1");
    expect(resolveClientIp(peer, "[2001:DB8::1]", 1)).toBe("2001:db8::1");
  });

  it("falls back to the socket peer when the selected forwarded entry is not an IP", () => {
    expect(resolveClientIp(peer, "not-an-ip", 1)).toBe(peer);
    expect(resolveClientIp(peer, "1.1.1.1, not-an-ip", 1)).toBe(peer);
    expect(resolveClientIp(peer, "1.1.1.1:99999", 1)).toBe(peer);
    // A bracketed IPv6 entry shares the port check.
    expect(resolveClientIp(peer, "[::1]:99999", 1)).toBe(peer);
    expect(resolveClientIp(peer, "[::1]:443", 1)).toBe("::1");
    expect(resolveClientIp(peer, "999.1.1.1", 1)).toBe(peer);
  });

  it("unwraps an IPv4-mapped forwarded entry", () => {
    expect(resolveClientIp(peer, "::ffff:1.2.3.4", 1)).toBe("1.2.3.4");
  });
});
