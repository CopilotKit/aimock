/**
 * Credential query parameters: one list, one redactor for logs and the
 * journal, and one rule for what a proxy route forwards upstream.
 *
 * A caller can put a credential in the query string (Gemini's `?key=` is the
 * common case). Every name in the list below has its value masked in log
 * lines and the journal, and so is every inbound secret a request has
 * matched, wherever it appears. Forwarding is narrower: when inbound auth is
 * on, a proxy route drops the `key` parameter (the caller's aimock test key)
 * and any query part that contains the inbound secret the request matched.
 * Every other parameter, including the other names in the list, still
 * reaches the upstream unchanged. With inbound auth off nothing is dropped.
 */
import type * as http from "node:http";
import { isAuthenticatedRequest, matchedInboundSecret } from "./api-key-auth.js";
import { redactMatchedSecrets } from "./matched-secret-redaction.js";

/**
 * Query parameter names (lower case; matched case-insensitively) whose values
 * are masked in logs and the journal. Forwarding drops by name only `key`.
 */
const CREDENTIAL_QUERY_PARAMS: ReadonlySet<string> = new Set([
  "key",
  "api_key",
  "apikey",
  "api-key",
  "subscription-key",
  "x-goog-api-key",
  "token",
  "access_token",
  "auth",
  "signature",
  "client_secret",
  "password",
]);

function decodeQueryComponent(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    // Malformed percent-encoding: use the raw text.
    return raw;
  }
}

/** True for whitespace and control characters (C0, DEL). */
function isBlankOrControl(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code <= 0x20 || code === 0x7f || /\s/.test(ch);
}

/** `name` without leading and trailing whitespace or control characters (`key%00` → `key`). */
function trimName(name: string): string {
  let start = 0;
  let end = name.length;
  while (start < end && isBlankOrControl(name[start])) start += 1;
  while (end > start && isBlankOrControl(name[end - 1])) end -= 1;
  return name.slice(start, end);
}

/**
 * The query name a proxy route drops from an authenticated forward: `key`
 * only (Gemini's `?key=`). Matched on the decoded, trimmed name, case
 * insensitively, so `KEY`, `k%65y` and `key%00` are dropped too. Other
 * credential-looking names (`token`, `signature`, …) are ordinary parameters
 * of some APIs and are forwarded.
 */
function isForwardedCredentialName(rawName: string): boolean {
  return trimName(decodeQueryComponent(rawName)).toLowerCase() === "key";
}

/**
 * Percent-decode every run of valid escapes in `text` and keep everything
 * else as it is, so one malformed escape (`%ZZ`) cannot stop the rest of
 * the text from being decoded.
 */
function decodeLeniently(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      // Not valid UTF-8 as a whole: decode its ASCII escapes one by one.
      return run.replace(/%([0-7][0-9A-Fa-f])/g, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      );
    }
  });
}

/**
 * True when one raw query part (the text between two `&`) contains `secret`
 * as a substring under any reading an upstream parser may make: the raw
 * text, the percent-decoded text with `+` kept, or the form-decoded text
 * (`+` read as a space). Decoding is lenient (see {@link decodeLeniently}).
 * Containment, not an exact match: matched secrets are high-entropy, and an
 * upstream may split a part on `;` or `,`, trim it, or read a name, so the
 * secret is dropped wherever it sits (`?S`, `?S=1`, `?x[S]=1`, `?a=S;b=1`,
 * `?x=S,y`, `?x=S%00`, `?x=%20S`, a raw `+` or a literal `%XX` in the
 * secret, a secret that contains `;`).
 */
function partCarriesSecret(part: string, secret: string): boolean {
  return [part, decodeLeniently(part), decodeLeniently(part.replace(/\+/g, " "))].some((reading) =>
    reading.includes(secret),
  );
}

/**
 * Drop the raw query parts of `path` (the texts between `&`) for which
 * `drops(part)` is true. Kept parts, their order and their encoding stay
 * byte for byte. The fragment is kept as it was. Returns `path` itself when
 * nothing changed.
 */
function dropQueryParts(path: string, drops: (part: string) => boolean): string {
  const q = path.indexOf("?");
  if (q === -1) return path;
  const hash = path.indexOf("#", q);
  const end = hash === -1 ? path.length : hash;
  let changed = false;
  const parts: string[] = [];
  for (const part of path.slice(q + 1, end).split("&")) {
    if (drops(part)) {
      changed = true;
      continue;
    }
    parts.push(part);
  }
  if (!changed) return path;
  const query = parts.join("&");
  return `${path.slice(0, q)}${query ? `?${query}` : ""}${path.slice(end)}`;
}

/**
 * True when a raw query name is a credential name under a lenient reading,
 * for log redaction only: the decoded name is trimmed of whitespace and
 * control characters, and a leading `$` and a trailing `[]` are dropped
 * (`$key`, `key+`, `%20key`, `key%00`, `key[]` all read as `key`). A parser
 * upstream may read such a name as the credential, so a log must not show its
 * value. The forwarding rule does not use this.
 */
function isLogCredentialQueryParam(rawName: string): boolean {
  let name = trimName(decodeQueryComponent(rawName));
  if (name.endsWith("[]")) name = trimName(name.slice(0, -2));
  if (name.startsWith("$")) name = trimName(name.slice(1));
  return CREDENTIAL_QUERY_PARAMS.has(name.toLowerCase());
}

/**
 * Replace the values of credential query parameters in a request path or URL
 * with `[REDACTED]`. Use it for every log line and journal entry that prints a
 * request path or an upstream URL. Request handling reads the original URL.
 *
 * Names are matched leniently (see {@link isLogCredentialQueryParam}). The
 * scan covers the query and the fragment: a parameter starts after `?`, `#`,
 * `&` or `;`, so a raw request target such as `/p?a=1#&key=S` or `/p#key=S`
 * is masked too. A credential's value runs to the next `&` or `#`, the
 * separators the forwarding parser and URLSearchParams use: a `;` inside it
 * is part of the value (`?key=abc;def` masks `abc;def`). Everything else is
 * kept byte for byte.
 *
 * Then every inbound secret a request has matched is masked wherever it
 * appears, under any name, in a bare part or in the path, raw or encoded
 * (see {@link redactMatchedSecrets}).
 */
export function redactCredentialQuery(path: string): string {
  return redactMatchedSecrets(redactCredentialQueryNames(path));
}

/** {@link redactCredentialQuery}'s name-based step. */
function redactCredentialQueryNames(path: string): string {
  const start = path.search(/[?#]/);
  if (start === -1) return path;
  const isStart = (ch: string): boolean => ch === "?" || ch === "#" || ch === "&" || ch === ";";
  let changed = false;
  let out = path.slice(0, start + 1);
  let i = start + 1;
  while (i <= path.length) {
    // One parameter: its name runs to the first `=` or separator.
    let nameEnd = i;
    while (nameEnd < path.length && path[nameEnd] !== "=" && !isStart(path[nameEnd])) nameEnd += 1;
    let end: number;
    if (path[nameEnd] === "=" && isLogCredentialQueryParam(path.slice(i, nameEnd))) {
      end = nameEnd + 1;
      while (end < path.length && path[end] !== "&" && path[end] !== "#") {
        end += 1;
      }
      out += `${path.slice(i, nameEnd)}=[REDACTED]`;
      changed = true;
    } else {
      end = nameEnd;
      while (end < path.length && !isStart(path[end])) end += 1;
      out += path.slice(i, end);
    }
    if (end >= path.length) break;
    // The separator is kept as it was.
    out += path[end];
    i = end + 1;
  }
  return changed ? out : path;
}

/**
 * Mask the userinfo of every URL in `text`: `https://user:token@host/…`
 * becomes `https://[REDACTED]@host/…`. The userinfo runs from `//` to the
 * last `@` before the path, query or fragment, as a URL parser reads it.
 * Everything else is kept byte for byte.
 */
export function redactUrlUserinfo(text: string): string {
  return text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/?#\\]*@/gi, "$1[REDACTED]@");
}

/**
 * {@link redactCredentialQuery} plus {@link redactUrlUserinfo}: use it for an
 * upstream URL, or a message that can carry one, in a log line or an error
 * body.
 */
export function redactUrlCredentials(text: string): string {
  return redactCredentialQuery(redactUrlUserinfo(text));
}

/**
 * True when the forwarding rules of {@link stripForwardedCredentialQuery}
 * apply to this request: inbound auth is on, so the caller's credentials are
 * aimock test credentials (aimock sends its configured provider key in a
 * header instead). With inbound auth off nothing is dropped, so auth-off
 * forwarding is unchanged.
 */
export function dropsForwardedCredential(req: http.IncomingMessage): boolean {
  return isAuthenticatedRequest(req);
}

/**
 * The request path a proxy route forwards upstream. When
 * {@link dropsForwardedCredential} says so, two rules drop a query part (the
 * text between two `&`):
 *
 * - it is `name=value` and its name is `key` (see
 *   {@link isForwardedCredentialName});
 * - it contains the inbound secret this request matched anywhere, read raw,
 *   percent-decoded (`+` kept) or form-decoded (see {@link partCarriesSecret}):
 *   `?S`, `?a=1&S`, `?S=1`, `?x[S]=1`, `api_key=S`, `key[]=S`, `a=S;b=1`,
 *   `a=1;S`, `x=S,y`, `x=Sx` and a secret with a raw `+` are all dropped.
 *
 * All other parameters (`testId`, `alt`, `token`, another key's secret under
 * a name other than `key`, …) are kept byte for byte.
 */
export function stripForwardedCredentialQuery(req: http.IncomingMessage, path: string): string {
  if (!dropsForwardedCredential(req)) return path;
  const secret = matchedInboundSecret(req);
  return dropQueryParts(path, (part) => {
    const eq = part.indexOf("=");
    if (eq !== -1 && isForwardedCredentialName(part.slice(0, eq))) return true;
    return secret !== undefined && secret !== "" && partCarriesSecret(part, secret);
  });
}
