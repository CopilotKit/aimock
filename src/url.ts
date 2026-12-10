/**
 * Thrown when a request path would move a proxied request off the configured
 * upstream origin. Callers map it to a 4xx: the request itself is malformed.
 */
export class UnsafeUpstreamPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeUpstreamPathError";
  }
}

// A URL scheme at the start of a path segment (`http:`, `https:`, `javascript:`).
const SCHEME_PREFIX_RE = /^[a-z][a-z0-9+.-]*:/i;
// The WHATWG URL parser strips ASCII tab and newline anywhere, and C0 controls
// and spaces at either end, before it parses. Match it before checking.
const URL_STRIPPED_RE = /[\t\n\r]/g;
// eslint-disable-next-line no-control-regex -- matching C0 controls is the point
const LEADING_C0_RE = /^[\u0000- ]+/;
// Bound on repeated percent-decoding (catches double and triple encoding).
// A path that still changes after this many rounds is treated as unsafe.
const MAX_DECODE_ROUNDS = 4;

/**
 * The path and each of its percent-decoded forms, or `undefined` when the
 * path is still changing after MAX_DECODE_ROUNDS decodes (fail closed).
 * A form that does not decode (a stray `%`) is final.
 */
function decodeRounds(value: string): string[] | undefined {
  const forms = [value];
  let current = value;
  for (let i = 0; i <= MAX_DECODE_ROUNDS; i++) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return forms;
    }
    if (next === current) return forms;
    if (i === MAX_DECODE_ROUNDS) return undefined;
    forms.push(next);
    current = next;
  }
  return undefined;
}

/**
 * True when `pathname`, joined to an upstream base, could name a different
 * origin: it is absolute (`scheme:`), protocol-relative (`//`, `/\`, `\\`),
 * or one of those once percent-decoded. A path still changing after
 * MAX_DECODE_ROUNDS decodes is unsafe too.
 */
export function isUnsafeUpstreamPath(pathname: string): boolean {
  const forms = decodeRounds(pathname);
  if (!forms) return true;
  for (const form of forms) {
    const cleaned = form.replace(URL_STRIPPED_RE, "").replace(LEADING_C0_RE, "");
    // Mirror resolveUpstreamUrl: at most one leading "/" is stripped, so what
    // remains must not begin with another separator or a scheme.
    // The parser also strips leading controls and spaces from that remainder.
    const rest = (
      cleaned.startsWith("/") || cleaned.startsWith("\\") ? cleaned.slice(1) : cleaned
    ).replace(LEADING_C0_RE, "");
    if (rest.startsWith("/") || rest.startsWith("\\")) return true;
    if (SCHEME_PREFIX_RE.test(rest)) return true;
  }
  return false;
}

/**
 * Resolve an upstream URL by joining a base URL with a request pathname.
 *
 * Uses RFC 3986 relative resolution: the base URL's path prefix is preserved
 * by ensuring a trailing slash (marking it as a "directory") and stripping the
 * leading slash from the pathname (making it relative, not absolute).
 *
 * Without this, `new URL("/v1/chat/completions", "https://openrouter.ai/api")`
 * resolves to `https://openrouter.ai/v1/chat/completions` — losing the `/api` prefix.
 *
 * The result is pinned to the base's origin and base path. A pathname that is
 * absolute or protocol-relative (in any spelling) throws
 * `UnsafeUpstreamPathError`, and so does any result whose origin differs from
 * the base's, or whose path leaves the base path (dot segments) or begins
 * with an empty segment (`//host`). This fails closed, so a request path can
 * never send a provider credential to another host or another base path.
 *
 * Error messages are fixed text: they never echo the request path or a host.
 */
export function resolveUpstreamUrl(base: string, pathname: string): URL {
  const baseOrigin = new URL(base).origin;
  if (isUnsafeUpstreamPath(pathname)) {
    throw new UnsafeUpstreamPathError(
      "Request path is an absolute or protocol-relative URL; refusing to proxy off the configured upstream",
    );
  }
  const normalizedBase = base.endsWith("/") ? base : base + "/";
  const relativePath = pathname.startsWith("/") ? pathname.slice(1) : pathname;
  const resolved = new URL(relativePath, normalizedBase);
  if (resolved.origin !== baseOrigin) {
    throw new UnsafeUpstreamPathError("Request path resolves off the configured upstream origin");
  }
  // Dot segments are resolved above, so this checks the normalized path. It
  // must stay under the base path, and what follows the base path must not
  // start with another "/" (a `//host` request-target).
  const basePath = new URL(normalizedBase).pathname;
  if (!resolved.pathname.startsWith(basePath) || resolved.pathname[basePath.length] === "/") {
    throw new UnsafeUpstreamPathError("Request path leaves the configured upstream base path");
  }
  return resolved;
}
