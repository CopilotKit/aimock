import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, statSync } from "node:fs";
import { lookup as dnsLookup } from "node:dns/promises";
import { lookup as dnsLookupCb, type LookupAddress, type LookupOptions } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable, Transform, pipeline, type TransformCallback } from "node:stream";
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createInflateRaw,
  type Inflate,
  type InflateRaw,
} from "node:zlib";
import { homedir } from "node:os";
import { join, resolve as pathResolve } from "node:path";
import type { Logger } from "./logger.js";

export const REMOTE_FETCH_TIMEOUT_MS = 10_000;
export const REMOTE_MAX_BYTES = 50 * 1024 * 1024; // 50 MB

/**
 * Private / reserved address ranges blocked by default to prevent SSRF.
 *
 * The list covers RFC1918 / CGNAT / loopback / link-local / cloud-metadata /
 * ULA / multicast / unspecified — any destination that could let an attacker
 * pivot a fetch into the local network or cloud control plane via a hostile
 * `--fixtures` URL.  Set `AIMOCK_ALLOW_PRIVATE_URLS=1` to opt out (required
 * for local dev / tests that target 127.0.0.1).
 */
const PRIVATE_V4_RANGES: Array<[string, number]> = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // RFC1918
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local / cloud metadata
  ["172.16.0.0", 12], // RFC1918
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast (deprecated)
  ["192.168.0.0", 16], // RFC1918
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved
  ["255.255.255.255", 32], // broadcast
];

const PRIVATE_V6_RANGES: Array<[string, number]> = [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["fc00::", 7], // ULA
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated, RFC 3879)
  ["ff00::", 8], // multicast
  ["64:ff9b:1::", 48], // local-use NAT64 (RFC 8215)
  ["100::", 64], // discard-only (RFC 6666)
  ["2001:db8::", 32], // documentation
  ["2001::", 32], // Teredo (RFC 4380): tunnels to an arbitrary IPv4 endpoint
];

function buildBlockList(): BlockList {
  const bl = new BlockList();
  for (const [addr, prefix] of PRIVATE_V4_RANGES) bl.addSubnet(addr, prefix, "ipv4");
  for (const [addr, prefix] of PRIVATE_V6_RANGES) bl.addSubnet(addr, prefix, "ipv6");
  return bl;
}

const PRIVATE_BLOCKLIST: BlockList = buildBlockList();

/**
 * Normalizes a URL hostname or address for IP classification: strips the
 * surrounding brackets WHATWG `URL.hostname` keeps on IPv6 literals
 * (`[::1]`) and any `%zone` suffix, so `net.isIP` recognizes the literal.
 */
export function normalizeHost(host: string): string {
  let h = host;
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  const zone = h.indexOf("%");
  if (zone !== -1 && isIP(h.slice(0, zone)) === 6) h = h.slice(0, zone);
  return h;
}

/** Expands a valid IPv6 literal (as accepted by `net.isIP`) to 8 hextets. */
function ipv6Hextets(address: string): number[] {
  let addr = address.toLowerCase();
  // Embedded dotted-quad tail (e.g. ::ffff:127.0.0.1) → two hextets.
  const dotted = addr.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number);
    addr = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = addr.includes("::") ? addr.split("::") : [addr, undefined];
  const headParts = head ? head.split(":") : [];
  const tailParts = tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : Array(8 - headParts.length - tailParts.length).fill("0");
  return [...headParts, ...fill, ...tailParts].map((p) => parseInt(p, 16));
}

function v4FromHextets(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/**
 * Returns true if `address` is a literal IP (v4 or v6) that falls in any
 * blocked range (loopback, RFC1918, CGNAT, link-local, cloud-metadata,
 * ULA, multicast, unspecified, reserved).  Bracketed (`[::1]`) and
 * zone-scoped IPv6 literals are normalized first, and IPv6 forms that embed
 * an IPv4 address (IPv4-mapped, IPv4-compatible, NAT64, 6to4) are judged by
 * the embedded IPv4 address.  Returns false for public IPs and for
 * non-literal hostnames.
 */
export function isPrivateAddress(address: string): boolean {
  const addr = normalizeHost(address);
  const family = isIP(addr);
  if (family === 0) return false; // not a literal IP
  if (family === 4) return PRIVATE_BLOCKLIST.check(addr, "ipv4");

  // BlockList.check's "ipv6" bucket does not match IPv6 forms that embed an
  // IPv4 address — unwrap them and judge the underlying IPv4 address.
  const h = ipv6Hextets(addr);
  const zeroPrefix = (n: number) => h.slice(0, n).every((x) => x === 0);
  if (zeroPrefix(5) && h[5] === 0xffff) return isPrivateAddress(v4FromHextets(h[6], h[7])); // ::ffff:0:0/96 mapped
  if (zeroPrefix(4) && h[4] === 0xffff && h[5] === 0) return true; // ::ffff:0:0:0/96 SIIT IPv4-translated
  if (zeroPrefix(6)) return isPrivateAddress(v4FromHextets(h[6], h[7])); // ::/96 compatible (incl. ::, ::1)
  if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) {
    return isPrivateAddress(v4FromHextets(h[6], h[7])); // 64:ff9b::/96 NAT64
  }
  if (h[0] === 0x2002) return isPrivateAddress(v4FromHextets(h[1], h[2])); // 2002::/16 6to4
  return PRIVATE_BLOCKLIST.check(addr, "ipv6");
}

/**
 * Thrown (or passed to a lookup callback) when a host is refused because it
 * is, or resolves to, a private / reserved address.
 */
export class PrivateAddressError extends Error {
  override name = "PrivateAddressError";
}

function privateUrlsAllowed(): boolean {
  const v = process.env.AIMOCK_ALLOW_PRIVATE_URLS;
  return v === "1" || v === "true";
}

/**
 * Throws if `hostname` resolves to (or literally is) a private / reserved
 * address, unless `AIMOCK_ALLOW_PRIVATE_URLS=1` is set.  If the hostname is
 * not a literal IP, all resolved addresses are checked — any blocked
 * address in the set rejects the host.
 */
export async function assertAllowedHost(rawHostname: string): Promise<void> {
  if (privateUrlsAllowed()) return;

  // URL.hostname keeps brackets on IPv6 literals; without normalizing,
  // isIP("[::1]") === 0 and the literal would fall through to DNS.
  const hostname = normalizeHost(rawHostname);
  if (isIP(hostname) !== 0) {
    if (isPrivateAddress(hostname)) {
      throw new PrivateAddressError(
        `Refusing to fetch from private address ${hostname}: not allowed by default (set AIMOCK_ALLOW_PRIVATE_URLS=1 to override)`,
      );
    }
    return;
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await dnsLookup(hostname, { all: true });
  } catch (err) {
    // DNS failure is not an SSRF signal — let the fetch itself surface the
    // resolution error with its own (more detailed) message.
    void err;
    return;
  }
  for (const a of addresses) {
    if (isPrivateAddress(a.address)) {
      throw new PrivateAddressError(
        `Refusing to fetch from ${hostname}: resolves to private address ${a.address} (set AIMOCK_ALLOW_PRIVATE_URLS=1 to override)`,
      );
    }
  }
}

/**
 * `dns.lookup`-compatible resolver for `http(s).request` that refuses to
 * hand back a private / reserved address (unless AIMOCK_ALLOW_PRIVATE_URLS=1).
 * Because the socket connects to exactly the address returned here, this
 * closes the check-then-fetch window a DNS-rebinding host could exploit.
 */
export function guardedLookup(
  hostname: string,
  options: LookupOptions,
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | LookupAddress[],
    family?: number,
  ) => void,
): void {
  dnsLookupCb(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "");
    if (!privateUrlsAllowed()) {
      const bad = addresses.find((a) => isPrivateAddress(a.address));
      if (bad) {
        return callback(
          new PrivateAddressError(
            `Refusing to fetch from ${hostname}: resolves to private address ${bad.address} (set AIMOCK_ALLOW_PRIVATE_URLS=1 to override)`,
          ),
          "",
        );
      }
    }
    if (options.all) return callback(null, addresses);
    const first = addresses[0];
    if (!first) return callback(new Error(`DNS lookup for ${hostname} returned no addresses`), "");
    return callback(null, first.address, first.family);
  });
}

/**
 * Request headers that built-in `fetch` (undici) sends by default.  Hosts
 * that gate on them (for example, 403 without a User-Agent) then behave the
 * same as they did with built-in `fetch`.
 */
const DEFAULT_REQUEST_HEADERS: Readonly<Record<string, string>> = {
  accept: "*/*",
  "accept-language": "*",
  "sec-fetch-mode": "cors",
  "user-agent": "node",
  "accept-encoding": "gzip, deflate",
};

/**
 * Built-in `fetch` (undici) rejects a response that lists more codings than
 * this in `content-encoding`, so a hostile header cannot build an unbounded
 * chain of decoders.
 */
const MAX_CONTENT_ENCODINGS = 5;

/**
 * Number of codings in a `content-encoding` header, counted the way built-in
 * `fetch` counts them (every comma-separated entry, including empty ones).
 */
function contentCodingCount(header: string | undefined): number {
  return header ? header.split(",").length : 0;
}

/**
 * Decoder for `content-encoding: deflate`.  Like built-in `fetch`, it accepts
 * both zlib-wrapped and raw deflate data: the first byte selects the decoder
 * (a zlib header has compression method 8 in its low 4 bits).
 */
class DeflateDecoder extends Transform {
  private inner: Inflate | InflateRaw | null = null;

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    if (!this.inner) {
      if (chunk.length === 0) {
        callback();
        return;
      }
      const inner = (chunk[0] & 0x0f) === 0x08 ? createInflate() : createInflateRaw();
      inner.on("data", (data: Buffer) => {
        if (!this.push(data)) inner.pause();
      });
      inner.on("error", (err) => this.destroy(err));
      this.inner = inner;
    }
    this.inner.write(chunk, callback);
  }

  override _read(size: number): void {
    this.inner?.resume();
    super._read(size);
  }

  override _flush(callback: TransformCallback): void {
    if (!this.inner) {
      callback();
      return;
    }
    this.inner.once("end", () => callback());
    this.inner.end();
  }

  override _destroy(err: Error | null, callback: (error?: Error | null) => void): void {
    this.inner?.destroy();
    callback(err);
  }
}

/**
 * Decoders for a `content-encoding` header, in the order to apply them.
 * Codings are listed in the order the server applied them, so they are
 * decoded in reverse.  Returns `null` for an unknown coding: like built-in
 * `fetch`, the body then passes through undecoded.
 */
function contentDecoders(header: string | undefined): Transform[] | null {
  const codings = (header ?? "")
    .split(",")
    .map((c) => c.trim().toLowerCase())
    .filter((c) => c.length > 0 && c !== "identity");
  const decoders: Transform[] = [];
  for (const coding of codings.reverse()) {
    if (coding === "gzip" || coding === "x-gzip") decoders.push(createGunzip());
    else if (coding === "deflate") decoders.push(new DeflateDecoder());
    else if (coding === "br") decoders.push(createBrotliDecompress());
    else return null;
  }
  return decoders;
}

/**
 * Minimal `fetch` replacement built on `http(s).request` with
 * `guardedLookup`, so the resolved address is checked at connect time.
 * Supports GET with `signal` and optional `headers` (merged over the
 * defaults); it never follows redirects.
 * Like built-in `fetch`, it sends default request headers and decodes
 * gzip / deflate / br bodies, so the size limit in `fetchWithLimits`
 * applies to the decoded bytes.
 */
export const guardedFetch: typeof fetch = (input, init) =>
  new Promise<Response>((resolve, reject) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const requestFn = url.protocol === "https:" ? httpsRequest : httpRequest;
    const signal = init?.signal ?? undefined;
    // When the signal aborts, built-in fetch fails the body with the signal's
    // reason.  `http` instead fails it with a generic "aborted" (ECONNRESET),
    // which `fetchWithLimits` cannot tell apart from a dropped connection.
    // This listener is added before `http.request` adds its own, so it runs
    // first and `res` fails with the reason.
    let response: IncomingMessage | undefined;
    const onAbort = () => response?.destroy(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    const removeOnAbort = () => signal?.removeEventListener("abort", onAbort);
    const req = requestFn(
      url,
      {
        method: "GET",
        headers: { ...DEFAULT_REQUEST_HEADERS, ...Object.fromEntries(new Headers(init?.headers)) },
        lookup: guardedLookup,
        signal,
      },
      (res: IncomingMessage) => {
        // A throw here would escape the http callback as an uncaught exception
        // (crashing the process and leaving the promise unsettled), so every
        // failure is routed to `reject` instead.
        res.on("error", reject);
        response = res;
        res.once("close", removeOnAbort);
        try {
          const status = res.statusCode ?? 0;
          // `new Response()` throws RangeError outside 200–599; a hostile server
          // can send any 3-digit status (e.g. `HTTP/1.1 999 ...`).
          if (!Number.isInteger(status) || status < 200 || status > 599) {
            res.destroy();
            reject(new Error(`invalid HTTP status ${status} from upstream`));
            return;
          }
          const headers = new Headers();
          for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
            headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
          }
          const nullBody = status === 204 || status === 205 || status === 304;
          let body: ReadableStream<Uint8Array> | null = null;
          if (nullBody) {
            res.resume();
          } else {
            const contentEncoding = res.headers["content-encoding"];
            const codingCount = contentCodingCount(contentEncoding);
            if (codingCount > MAX_CONTENT_ENCODINGS) {
              res.destroy();
              reject(
                new Error(
                  `too many content-encodings in response: ${codingCount}, maximum allowed is ${MAX_CONTENT_ENCODINGS}`,
                ),
              );
              return;
            }
            const decoders = contentDecoders(contentEncoding);
            const last = decoders?.at(-1);
            if (decoders && last) {
              // pipeline() forwards decode errors to `last` and destroys `res`
              // if the reader cancels mid-stream.
              pipeline([res, ...decoders], () => {});
              // Pulling from the async iterator passes the zlib error through
              // as is.  Readable.toWeb() turns it into a TypeError with an
              // empty message, so the reason would be lost.  cancel() destroys
              // `last` explicitly: ReadableStream.from() does not when nothing
              // has been read yet, which leaves `res` and its socket open.
              const chunks = last[Symbol.asyncIterator]();
              body = new ReadableStream<Uint8Array>({
                async pull(controller) {
                  const { value, done } = await chunks.next();
                  if (done) controller.close();
                  else controller.enqueue(value);
                },
                cancel() {
                  last.destroy();
                },
              });
            } else {
              body = Readable.toWeb(res) as ReadableStream<Uint8Array>;
            }
          }
          resolve(
            new Response(body, {
              status,
              statusText: res.statusMessage ?? "",
              headers,
            }),
          );
        } catch (err) {
          res.destroy();
          reject(err);
        }
      },
    );
    req.on("error", (err) => {
      removeOnAbort();
      reject(err);
    });
    req.end();
  });

export interface RemoteResolveOptions {
  validateOnLoad: boolean;
  logger: Logger;
  /** Override fetch implementation (tests). */
  fetchImpl?: typeof fetch;
  /** Override cache root (tests). */
  cacheRoot?: string;
  /** Override timeout (tests). */
  timeoutMs?: number;
  /** Override max response size (tests). */
  maxBytes?: number;
}

export interface ResolvedLocalFixture {
  /** Original value as passed on the CLI (for logging). */
  source: string;
  /** Filesystem path — downstream code treats this identically to a --fixtures path. */
  path: string;
}

/**
 * Returns true if `value` looks like a URL (has a scheme followed by ://).
 * Path inputs like ./fixtures or /tmp/x never start with a scheme.
 */
export function looksLikeUrl(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value);
}

/**
 * Returns the default on-disk cache root for fetched fixtures.
 * Honors $XDG_CACHE_HOME when set, otherwise falls back to ~/.cache.
 */
export function defaultCacheRoot(): string {
  const xdg = process.env.XDG_CACHE_HOME;
  const base = xdg && xdg.length > 0 ? xdg : join(homedir(), ".cache");
  return join(base, "aimock", "fixtures");
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Resolve a single --fixtures value to a local filesystem path.
 *
 * Behavior:
 * - Filesystem path → return as-is.
 * - https://, http:// URL → fetch JSON (once) to the on-disk cache; return the cached path.
 *   On fetch failure, fall back to a pre-existing cached copy if present (warn + continue).
 *   If --validate-on-load is set and no cache is usable, throws.
 * - Any other scheme (file://, ftp://, ...) → throws.
 */
export async function resolveFixturesValue(
  value: string,
  opts: RemoteResolveOptions,
): Promise<ResolvedLocalFixture> {
  if (!looksLikeUrl(value)) {
    return { source: value, path: pathResolve(value) };
  }

  const lower = value.toLowerCase();
  if (!lower.startsWith("https://") && !lower.startsWith("http://")) {
    // Extract the scheme for a clearer error
    const match = value.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
    const scheme = match ? match[1] : "unknown";
    throw new Error(
      `Unsupported --fixtures URL scheme "${scheme}" in ${value} (only https:// and http:// are supported)`,
    );
  }

  return await resolveHttpFixture(value, opts);
}

async function resolveHttpFixture(
  url: string,
  opts: RemoteResolveOptions,
): Promise<ResolvedLocalFixture> {
  const fetchImpl = opts.fetchImpl ?? guardedFetch;
  const cacheRoot = opts.cacheRoot ?? defaultCacheRoot();
  const timeoutMs = opts.timeoutMs ?? REMOTE_FETCH_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? REMOTE_MAX_BYTES;

  const digest = sha256Hex(url);
  const cacheDir = join(cacheRoot, digest);
  const cacheFile = join(cacheDir, "fixtures.json");

  try {
    // SSRF defense: reject private / reserved destinations before any network
    // I/O, unless explicitly opted in via AIMOCK_ALLOW_PRIVATE_URLS=1.
    const parsed = new URL(url);
    await assertAllowedHost(parsed.hostname);

    const body = await fetchWithLimits(url, fetchImpl, timeoutMs, maxBytes);
    // Parse to verify it is valid JSON before caching — fail loud if not.
    JSON.parse(body);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(cacheFile, body, "utf-8");
    opts.logger.info(`Fetched ${url} (${body.length} bytes) → cached at ${cacheFile}`);
    return { source: url, path: cacheFile };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const cacheExists = cacheFileExists(cacheFile);
    if (cacheExists) {
      opts.logger.warn(
        `upstream fetch failed for ${url} (${msg}); using cached copy at ${cacheFile}`,
      );
      return { source: url, path: cacheFile };
    }
    if (opts.validateOnLoad) {
      throw new Error(`Failed to fetch ${url} and no cached copy available: ${msg}`);
    }
    opts.logger.warn(
      `upstream fetch failed for ${url} (${msg}); no cached copy available — skipping`,
    );
    // Signal "no path" by returning a sentinel with empty path — callers detect and skip.
    return { source: url, path: "" };
  }
}

function cacheFileExists(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Cancel an unread response body so its socket is released now instead of
 * when the upstream closes it.  Cancel errors are ignored: the caller is
 * already about to throw a more useful error.
 */
async function cancelBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // ignore cancel errors
  }
}

async function fetchWithLimits(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  maxBytes: number,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  try {
    // Redirects are disabled: following a 3xx into a different scheme or host
    // would bypass the scheme check and SSRF denylist.  Upstream services
    // should serve the final URL directly (e.g. GitHub raw content URLs).
    const res = await fetchImpl(url, {
      signal: controller.signal,
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      await cancelBody(res);
      const location = res.headers.get("location") ?? "<none>";
      throw new Error(
        `redirect not allowed: upstream returned ${res.status} → ${location} (configure the upstream to serve the final URL directly; redirects are disabled to prevent scheme-bypass)`,
      );
    }
    if (!res.ok) {
      await cancelBody(res);
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }
    // Early reject on over-large Content-Length when the server reports it.
    const len = res.headers.get("content-length");
    if (len) {
      const n = Number(len);
      if (Number.isFinite(n) && n > maxBytes) {
        throw new Error(`response too large: content-length ${n} exceeds limit ${maxBytes} bytes`);
      }
    }

    // Stream and enforce the limit incrementally in case Content-Length is absent/lying.
    if (!res.body) {
      const text = await res.text();
      if (Buffer.byteLength(text, "utf-8") > maxBytes) {
        throw new Error(`response too large: body exceeds limit ${maxBytes} bytes`);
      }
      return text;
    }

    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // ignore cancel errors
          }
          throw new Error(`response too large: body exceeds limit ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    }
    return Buffer.concat(chunks).toString("utf-8");
  } catch (err) {
    if (err instanceof Error && (err.name === "AbortError" || err.message === "timeout")) {
      throw new Error(`fetch timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
