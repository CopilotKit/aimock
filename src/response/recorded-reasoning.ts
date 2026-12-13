/**
 * Opaque reasoning values a recording carries: what a provider signs or encrypts so that a client
 * can hand its reasoning back on the next turn. aimock cannot verify them (only the provider holds
 * the key), so a value a loaded fixture carries, or one aimock served, counts as authentic when a
 * client sends it back. This is the single place every wire's "was this issued?" check asks, so a
 * replayed recording's next turn is accepted the way the provider accepted it.
 *
 * The values, by wire:
 *  - Anthropic Messages and Bedrock InvokeModel: a `thinking` block's `signature` (also streamed as
 *    a `signature_delta`) and a `redacted_thinking` block's `data`;
 *  - Bedrock Converse: `reasoningContent.reasoningText.signature` (streamed as
 *    `reasoningContent.signature`) and `redactedContent`;
 *  - OpenAI Responses: a reasoning item's `encrypted_content`;
 *  - Gemini: a part's `thoughtSignature`;
 *  - structured fixtures: `reasoningSignature` and `redactedThinking`.
 */

const VALUE_KEYS = new Set([
  "signature",
  "encrypted_content",
  "thoughtSignature",
  "thought_signature",
  "reasoningSignature",
  "redactedContent",
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Every opaque reasoning value anywhere in `value`, added to `into`. */
function collect(value: unknown, into: Set<string>, depth = 0): void {
  if (depth > 64) return;
  if (Array.isArray(value)) {
    for (const item of value) collect(item, into, depth + 1);
    return;
  }
  if (!isObject(value)) return;
  for (const [key, member] of Object.entries(value)) {
    if (typeof member === "string") {
      if (member.length === 0) continue;
      if (VALUE_KEYS.has(key)) into.add(member);
      else if (key === "data" && value.type === "redacted_thinking") into.add(member);
      continue;
    }
    if (key === "redactedThinking" && Array.isArray(member)) {
      for (const item of member) if (typeof item === "string" && item) into.add(item);
      continue;
    }
    collect(member, into, depth + 1);
  }
}

/** What each fixture's response carries, worked out once per response object. */
const byResponse = new WeakMap<object, Set<string>>();

function fixtureValues(response: unknown): Set<string> | undefined {
  if (!isObject(response)) return undefined;
  let values = byResponse.get(response);
  if (!values) {
    values = new Set();
    collect(response, values);
    byResponse.set(response, values);
  }
  return values;
}

/** Values aimock served from a response produced at request time (a factory's, a raw body's). */
const served = new Set<string>();
const SERVED_CAP = 50_000;

/** Note the reasoning values a reply aimock is about to serve carries. */
export function noteServedReasoning(reply: unknown): void {
  const values = new Set<string>();
  collect(reply, values);
  for (const value of values) {
    served.delete(value);
    served.add(value);
    if (served.size > SERVED_CAP) {
      const oldest = served.values().next().value;
      if (oldest !== undefined) served.delete(oldest);
    }
  }
}

/**
 * Whether `value` is a recorded reasoning value: carried by one of `fixtures`, or served by aimock
 * from a response made at request time.
 */
export function isRecordedReasoning(
  value: unknown,
  fixtures: readonly { response: unknown }[],
): boolean {
  if (typeof value !== "string" || value.length === 0) return false;
  if (served.has(value)) return true;
  for (const fixture of fixtures) {
    if (fixtureValues(fixture.response)?.has(value)) return true;
  }
  return false;
}

/** The recorded reasoning values of `fixtures` and of what aimock served, as a lookup. */
export function recordedReasoning(fixtures: readonly { response: unknown }[]): {
  has(value: string): boolean;
} {
  return { has: (value) => isRecordedReasoning(value, fixtures) };
}
