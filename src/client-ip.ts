/**
 * Client IP resolution behind trusted reverse proxies.
 *
 * Matches Express `trust proxy` numeric semantics: with `n` trusted hops,
 * the client is the address `n` steps back from the socket peer along the
 * X-Forwarded-For chain, clamped to the leftmost entry.
 */

import { isIP } from "node:net";

const IPV4_MAPPED = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i;
/** `a.b.c.d:port`; the address part is validated afterwards. */
const IPV4_WITH_PORT = /^([\d.]+):(\d{1,5})$/;
/** `[v6]` or `[v6]:port`. */
const BRACKETED_IPV6 = /^\[([^\]]+)\](?::(\d{1,5}))?$/;
const MAX_PORT = 65_535;

/** Trim, lowercase, and unwrap `::ffff:a.b.c.d` IPv4-mapped IPv6 addresses. */
export function normalizeIp(ip: string): string {
  const trimmed = ip.trim();
  const mapped = IPV4_MAPPED.exec(trimmed);
  return mapped ? mapped[1] : trimmed.toLowerCase();
}

/** X-Forwarded-For entries left to right, empty entries dropped (as proxy-addr does). */
function parseForwardedFor(header: string | string[] | undefined): string[] {
  if (header === undefined) return [];
  const joined = Array.isArray(header) ? header.join(",") : header;
  return joined
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * The address in one X-Forwarded-For entry, port stripped and normalized, or
 * `null` when the entry is not an IP address.
 */
function forwardedAddress(entry: string): string | null {
  const match = IPV4_WITH_PORT.exec(entry) ?? BRACKETED_IPV6.exec(entry);
  if (match && match[2] !== undefined && Number(match[2]) > MAX_PORT) return null;
  const ip = normalizeIp(match ? match[1] : entry);
  return isIP(ip) === 0 ? null : ip;
}

/**
 * The client IP for a request.
 *
 * - `trustProxyHops` 0, undefined, negative or non-finite: the socket peer;
 *   X-Forwarded-For is ignored.
 * - `trustProxyHops` n: with addrs = [...XFF left to right, socketPeer], the
 *   client is addrs[addrs.length - 1 - n], clamped to index 0. A port on the
 *   selected entry (`1.2.3.4:80`, `[::1]:443`) is dropped; an entry that is
 *   not an IP address falls back to the socket peer.
 *
 * Returns an empty string when the resolved address is unknown.
 */
export function resolveClientIp(
  socketPeer: string | undefined,
  xffHeader: string | string[] | undefined,
  trustProxyHops?: number,
): string {
  const peer = normalizeIp(socketPeer ?? "");
  const hops =
    trustProxyHops !== undefined && Number.isFinite(trustProxyHops) && trustProxyHops > 0
      ? Math.floor(trustProxyHops)
      : 0;
  if (hops === 0) return peer;
  const forwarded = parseForwardedFor(xffHeader);
  // addrs = [...forwarded, peer]; index forwarded.length is the peer itself.
  const index = Math.max(0, forwarded.length - hops);
  if (index === forwarded.length) return peer;
  return forwardedAddress(forwarded[index]) ?? peer;
}
