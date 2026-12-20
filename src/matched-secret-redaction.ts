/**
 * Masking of matched inbound secrets in log lines and journal paths.
 *
 * Name-based query redaction (credential-query.ts) masks the value of a
 * credential parameter. A caller can also put its aimock key under any other
 * name, in a bare query part, or in the path. Every inbound secret a request
 * has matched is noted here, and {@link redactMatchedSecrets} replaces each
 * occurrence of one with `[REDACTED]`, in any spelling a URL can give it:
 * raw, percent-encoded (either hex case, any mix of encoded and plain
 * characters) or form-encoded (`+` for a space).
 *
 * The set is process-wide: a secret matched by one server is masked in every
 * server's output too. It holds only configured inbound secrets, so its size
 * is bounded by the configured keys. Secrets are expected to be high-entropy:
 * a short or common secret (`test`) is masked wherever that text appears.
 */

const matched = new Map<string, RegExp>();

function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}

/** `%XX` for one byte, either hex case. */
function percentByte(byte: number): string {
  const hex = byte.toString(16).padStart(2, "0");
  const digit = (ch: string): string => (/[a-f]/.test(ch) ? `[${ch}${ch.toUpperCase()}]` : ch);
  return `%${digit(hex[0])}${digit(hex[1])}`;
}

/**
 * A pattern that matches `secret` with each character raw or percent-encoded
 * (its UTF-8 bytes), and a space also as `+`. One alternation per character
 * and no quantifiers, so a match attempt never backtracks past the secret's
 * length.
 */
function secretPattern(secret: string): RegExp {
  let source = "";
  for (const ch of secret) {
    const encoded = [...Buffer.from(ch, "utf8")].map(percentByte).join("");
    const forms = [escapeRegExp(ch), encoded];
    if (ch === " ") forms.push("\\+");
    source += `(?:${forms.join("|")})`;
  }
  return new RegExp(source, "g");
}

/** Note an inbound secret a request matched, so output masks it from now on. */
export function noteMatchedInboundSecret(secret: string | undefined): void {
  if (!secret || matched.has(secret)) return;
  matched.set(secret, secretPattern(secret));
}

/** `text` with every spelling of every matched inbound secret replaced by `[REDACTED]`. */
export function redactMatchedSecrets(text: string): string {
  let out = text;
  for (const pattern of matched.values()) out = out.replace(pattern, "[REDACTED]");
  return out;
}
