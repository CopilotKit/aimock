import type * as http from "node:http";
import * as os from "node:os";
import { renderError } from "./response/errors.js";
import { writeErrorResponse } from "./sse-writer.js";

// ---------------------------------------------------------------------------
// Local-only access for the control paths (/__aimock/*, /v1/_requests and its
// provider-prefixed forms), HTTP and WebSocket upgrades alike, on every bind
// address. Off with `allowCrossOrigin` / AIMOCK_ALLOW_CROSS_ORIGIN=1. The
// LLMock server and the standalone MCPMock and A2AMock servers share it.
// ---------------------------------------------------------------------------

/**
 * Host name suffixes that public DNS does not serve, so a DNS-rebinding page
 * cannot use them: Docker (`host.docker.internal`), mDNS (`.local`) and
 * Kubernetes Service names (`<svc>.<ns>.svc`, `<svc>.<ns>.svc.cluster.local`).
 */
const INTERNAL_HOST_SUFFIXES = [".internal", ".local", ".svc", ".svc.cluster.local"];

const IPV4_LITERAL = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

function crossOriginAllowedByEnv(): boolean {
  const v = process.env.AIMOCK_ALLOW_CROSS_ORIGIN;
  return v === "1" || v === "true";
}

/**
 * The validated `allowCrossOrigin` server option. It turns a security control
 * off, so only a real boolean is accepted: a string such as "false" is truthy
 * and fails startup, as it does in a config file.
 */
function allowCrossOriginOption(value: unknown): boolean | undefined {
  if (value === undefined || typeof value === "boolean") return value;
  throw new TypeError(`allowCrossOrigin must be true or false, got ${JSON.stringify(value)}.`);
}

/** The IPv4 loopback range 127.0.0.0/8, in the dotted form URL gives. */
const IPV4_LOOPBACK = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/** 127.0.0.0/8 mapped into IPv6 (`[::ffff:127.0.0.1]`), in the hex form URL gives. */
const IPV4_MAPPED_LOOPBACK = /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/;

/** A URL host name in lower case, without a trailing dot. `null` if empty. */
function normalizeHostName(hostname: string): string | null {
  const name = hostname.toLowerCase();
  const trimmed = name.endsWith(".") ? name.slice(0, -1) : name;
  return trimmed === "" ? null : trimmed;
}

/**
 * True for a normalized host name that names only the local machine:
 * `localhost` and `*.localhost` (RFC 6761), 127.0.0.0/8, 0.0.0.0, `[::1]` and
 * IPv4-mapped 127.0.0.0/8. Browsers connect to the local machine for 0.0.0.0,
 * and dev servers bound to all interfaces (such as `vite --host`) print it as
 * their URL. The Origin check and the Host check both use this predicate, so
 * they accept the same loopback names.
 */
function isLoopbackHostName(name: string): boolean {
  return (
    name === "localhost" ||
    name.endsWith(".localhost") ||
    name === "0.0.0.0" ||
    IPV4_LOOPBACK.test(name) ||
    name === "[::1]" ||
    IPV4_MAPPED_LOOPBACK.test(name)
  );
}

/** An http(s) origin on a loopback host name (see isLoopbackHostName), any port. */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const name = normalizeHostName(url.hostname);
    return name !== null && isLoopbackHostName(name);
  } catch {
    return false;
  }
}

/**
 * The host name of a `Host` header value (or an `allowedHosts` entry): port
 * removed, lower case, no trailing dot. IPv4 literals are in dotted form and
 * IPv6 literals keep their brackets. `null` if it will not parse as a host.
 */
function hostHeaderName(host: string): string | null {
  if (host === "" || /[\s/\\@?#]/.test(host)) return null;
  try {
    return normalizeHostName(new URL(`http://${host}`).hostname);
  } catch {
    return null;
  }
}

/**
 * An `allowedHosts` or AIMOCK_ALLOWED_HOSTS entry, normalized. Wildcards such
 * as `*.example.com` are not supported, so an entry with `*` is invalid.
 */
function allowedHostEntry(entry: string): string | null {
  return entry.includes("*") ? null : hostHeaderName(bracketBareIPv6(entry));
}

/**
 * A bare IPv6 literal (`::1`) in brackets, as a `Host` header carries it.
 * An IPv6 literal has two or more colons; `name:port` has one and is kept.
 */
function bracketBareIPv6(host: string): string {
  return !host.startsWith("[") && host.indexOf(":") !== host.lastIndexOf(":") ? `[${host}]` : host;
}

/** A value for an error message. JSON.stringify gives `{}` for a Set or Map. */
function describeValue(value: unknown): string {
  if (value instanceof Set) return `a Set (${JSON.stringify([...value])})`;
  if (value instanceof Map) return "a Map";
  return JSON.stringify(value) ?? String(value);
}

/**
 * The validated `allowedHosts` server option. A value other than an array of
 * host names fails startup, as an invalid `allowCrossOrigin` does in a config.
 */
function allowedHostsOption(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new TypeError(
      `allowedHosts must be an array of host names, got ${describeValue(value)}.`,
    );
  }
  // Array.from visits the holes of a sparse array (as undefined); map skips them.
  return Array.from(value, (entry: unknown) => {
    const name = typeof entry === "string" ? allowedHostEntry(entry.trim()) : null;
    if (name === null) {
      throw new TypeError(`allowedHosts: invalid host name ${describeValue(entry)}.`);
    }
    return name;
  });
}

/** The comma-separated AIMOCK_ALLOWED_HOSTS list. An invalid entry fails startup. */
function allowedHostsFromEnv(): string[] {
  const raw = process.env.AIMOCK_ALLOWED_HOSTS;
  if (raw === undefined) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => {
      const name = allowedHostEntry(entry);
      if (name === null) {
        throw new TypeError(`AIMOCK_ALLOWED_HOSTS: invalid host name ${JSON.stringify(entry)}.`);
      }
      return name;
    });
}

export interface LocalAccessPolicy {
  /** The opt-out: keep the permissive `*` behaviour. */
  allowCrossOrigin: boolean;
  /**
   * Extra `Host` names to accept: the listen host, the machine host name,
   * `allowedHosts` and AIMOCK_ALLOWED_HOSTS (all normalized by hostHeaderName).
   */
  allowedHosts: ReadonlySet<string>;
}

/**
 * True when a page on this host name cannot be a DNS-rebinding attack: the
 * attacker needs a public DNS name, and none of these is one.
 */
function isAllowedControlHost(name: string, policy: LocalAccessPolicy): boolean {
  return (
    isLoopbackHostName(name) ||
    IPV4_LITERAL.test(name) ||
    name.startsWith("[") ||
    !name.includes(".") ||
    INTERNAL_HOST_SUFFIXES.some((suffix) => name.endsWith(suffix)) ||
    policy.allowedHosts.has(name)
  );
}

/** The most characters of a refused header value that a refusal message quotes. */
const REFUSED_VALUE_MAX = 200;

/** C0 controls, DEL, C1 controls and the line and paragraph separators. */
// eslint-disable-next-line no-control-regex -- matching control chars is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/**
 * A refused `Origin` or `Host` value, safe to put in a response and a log:
 * control characters (C0, DEL, C1) and line or paragraph separators are
 * removed, the value is cut to REFUSED_VALUE_MAX characters, and it is
 * JSON-quoted so quotes and backslashes are escaped.
 */
function quoteRefusedValue(value: string): string {
  const clean = value.replace(CONTROL_CHARS, "");
  const chars = Array.from(clean);
  const cut =
    chars.length > REFUSED_VALUE_MAX ? `${chars.slice(0, REFUSED_VALUE_MAX).join("")}...` : clean;
  return JSON.stringify(cut);
}

/**
 * Why a control-API request (HTTP or WebSocket upgrade) is refused, or `null`
 * when allowed. The reason names the refused value and every way to allow it:
 * the CLI flag (llmock and aimock CLIs), and the server option or environment
 * variable (programmatic LLMock, MCPMock and A2AMock, which have no flags).
 * A missing `Origin` (non-browser client) and a missing `Host` pass.
 */
export function localAccessViolation(
  req: http.IncomingMessage,
  policy: LocalAccessPolicy,
): string | null {
  if (policy.allowCrossOrigin === true) return null;
  const origin = req.headers.origin;
  if (origin !== undefined && !isLoopbackOrigin(origin)) {
    return (
      `Forbidden: cross-origin access to aimock is disabled; Origin ${quoteRefusedValue(origin)} ` +
      "is not loopback (to allow it: --allow-cross-origin on the CLI, or the " +
      "allowCrossOrigin option or AIMOCK_ALLOW_CROSS_ORIGIN=1)"
    );
  }
  const host = req.headers.host;
  if (host !== undefined) {
    const name = hostHeaderName(host);
    if (name === null || !isAllowedControlHost(name, policy)) {
      return (
        `Forbidden: Host header ${quoteRefusedValue(host)} is not an allowed name ` +
        "(to allow it: --allowed-hosts on the CLI, or the allowedHosts option or " +
        "AIMOCK_ALLOWED_HOSTS)"
      );
    }
  }
  return null;
}

/** The options that set a server's local-access policy. */
export interface LocalAccessOptions {
  allowCrossOrigin?: boolean;
  allowedHosts?: string[];
}

/**
 * The local-access policy for a server bound to `host`: the options, else
 * AIMOCK_ALLOW_CROSS_ORIGIN; the bind host, the machine host name,
 * `allowedHosts` and AIMOCK_ALLOWED_HOSTS. A non-boolean `allowCrossOrigin`
 * and an invalid `allowedHosts` or AIMOCK_ALLOWED_HOSTS name throw; a bind
 * host or machine host name that does not parse is left out.
 */
export function resolveLocalAccessPolicy(
  host: string,
  options?: LocalAccessOptions,
): LocalAccessPolicy {
  return {
    allowCrossOrigin:
      allowCrossOriginOption(options?.allowCrossOrigin) ?? crossOriginAllowedByEnv(),
    allowedHosts: new Set(
      [
        hostHeaderName(bracketBareIPv6(host)),
        hostHeaderName(os.hostname()),
        ...allowedHostsOption(options?.allowedHosts),
        ...allowedHostsFromEnv(),
      ].filter((name): name is string => name !== null),
    ),
  };
}

/** The CORS headers of the provider routes, and of the control API when it is opened up. */
const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  // Every method the dispatcher serves: PUT is dispatched for
  // `/fal/queue/requests/{requestId}` (status/cancel/result), so a preflight
  // that omits it makes browsers refuse that call.
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  // Response headers are invisible to cross-origin JS unless exposed. The
  // journal's pagination total is a response header (the body stays a bare
  // array for back-compat), so a browser harness needs this to read it.
  "Access-Control-Expose-Headers": "X-Total-Count, X-Request-Id",
};

export function setCorsHeaders(res: http.ServerResponse): void {
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    res.setHeader(key, value);
  }
}

/**
 * CORS for the control API. With the opt-out on it is the provider `*` set.
 * Otherwise a loopback `Origin` is reflected and any other gets no ACAO.
 * The LLMock server and the standalone MCPMock and A2AMock servers share it.
 */
export function setControlCorsHeaders(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  policy: LocalAccessPolicy,
): void {
  if (policy.allowCrossOrigin === true) {
    setCorsHeaders(res);
    return;
  }
  res.setHeader("Vary", "Origin");
  const origin = req.headers.origin;
  if (origin === undefined || !isLoopbackOrigin(origin)) return;
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    res.setHeader(key, key === "Access-Control-Allow-Origin" ? origin : value);
  }
}

/**
 * Remove the headers `setControlCorsHeaders` set, before a response that
 * is relayed from somewhere else. A relayed response then carries only
 * the CORS headers of its source, never a mix of two sets.
 */
export function clearControlCorsHeaders(res: http.ServerResponse): void {
  res.removeHeader("Vary");
  for (const key of Object.keys(CORS_HEADERS)) res.removeHeader(key);
}

/**
 * A real CORS preflight: OPTIONS with an `Origin` and an
 * `Access-Control-Request-Method`. A standalone MCPMock or A2AMock answers
 * only this with 204 under /__aimock; any other OPTIONS goes to its handler.
 */
export function isCorsPreflight(req: http.IncomingMessage): boolean {
  return (
    req.method === "OPTIONS" &&
    req.headers.origin !== undefined &&
    req.headers["access-control-request-method"] !== undefined
  );
}

export function writeLocalAccessRejection(res: http.ServerResponse, message: string): void {
  res.writeHead(403, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: message }));
}

/**
 * The path of a request to a standalone MCPMock or A2AMock server, parsed
 * against a fixed base: the `Host` header is the client's and may not
 * parse. A request target that will not parse (such as `http://[/`) is
 * answered 400 with JSON and the control CORS headers, as on LLMock (the
 * path is unknown, so it may be a control request), and the result is
 * `null`.
 */
export function standalonePathname(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  policy: LocalAccessPolicy,
): string | null {
  try {
    return new URL(req.url ?? "/", "http://standalone.invalid").pathname;
  } catch {
    setControlCorsHeaders(req, res, policy);
    writeErrorResponse(
      res,
      400,
      renderError("openai", "route-failure", {
        message: "Invalid request target",
        type: "invalid_request_error",
      }).body,
    );
    return null;
  }
}
