import { randomBytes } from "node:crypto";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
// 248 is the largest multiple of 62 that fits in a byte. Bytes at or above it
// are dropped so that every character is equally likely.
const UNBIASED_BYTE_LIMIT = 248;

/** Random base62 string (`A-Za-z0-9`) of `length` characters, from crypto randomness. */
function randomBase62(length: number): string {
  let out = "";
  while (out.length < length) {
    for (const byte of randomBytes(length - out.length + 8)) {
      if (byte >= UNBIASED_BYTE_LIMIT) continue;
      out += BASE62[byte % 62];
      if (out.length === length) break;
    }
  }
  return out;
}

/**
 * Anthropic request id: `req_` plus 24 base62 characters, the live form
 * (e.g. `req_011CSHoEeqs5C35K2UUqR7Fy`). It has no `-`, and the random suffix
 * always follows a word character, so the drift secret filter (`\bsk-`,
 * `\bAIza`) cannot match it.
 */
export function anthropicRequestId(): string {
  return `req_${randomBase62(24)}`;
}
