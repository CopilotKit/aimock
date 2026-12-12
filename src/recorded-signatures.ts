/**
 * Provider reasoning signatures aimock vouches for when a request sends them back.
 *
 * Providers sign the reasoning they hand out and refuse a request that sends back a signature they
 * did not issue: Anthropic (and Claude on Bedrock) the `signature` of a `thinking` block, Gemini 3
 * the `thoughtSignature` of a function call (`extra_content.google.thought_signature` on Google's
 * OpenAI-compatible endpoint), OpenAI the `encrypted_content` of a Responses `reasoning` item.
 * aimock checks each the same way. A signature it issued itself it verifies by its own key. A real
 * one, recorded from the provider, it cannot verify, so it accepts it when it is one aimock could
 * have served: one a loaded fixture carries, in any shape (structured fields or a raw fixture's
 * events and body, wherever it sits), or one aimock did serve (a response factory's, or a fixture
 * added after the request that served it). Anything else is refused, as the provider refuses it.
 *
 * This is the one place every check asks, so a recording replays on every wire the way it was
 * recorded.
 */

/** The fields a provider's signed reasoning travels in, on every wire aimock serves. */
const SIGNATURE_FIELDS = new Set([
  // Anthropic and Bedrock thinking blocks, OpenRouter `reasoning_details`, Bedrock Converse.
  "signature",
  // Gemini: native API and Vertex AI, and Google's OpenAI-compatible Chat Completions.
  "thoughtSignature",
  "thought_signature",
  // OpenAI Responses reasoning items.
  "encrypted_content",
  // aimock's own structured fixture field for a recorded Anthropic signature.
  "reasoningSignature",
]);

/** Every signature in `value`, at any depth, added to `into`. */
function collect(value: unknown, into: Set<string>, depth = 0): void {
  if (depth > 64 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collect(item, into, depth + 1);
    return;
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (SIGNATURE_FIELDS.has(key) && typeof item === "string" && item !== "") into.add(item);
    else collect(item, into, depth + 1);
  }
}

/** The signatures one fixture response carries, read once per response object. */
const carried = new WeakMap<object, ReadonlySet<string>>();
const NONE: ReadonlySet<string> = new Set();

function signaturesOf(response: unknown): ReadonlySet<string> {
  if (response === null || typeof response !== "object") return NONE;
  let found = carried.get(response);
  if (!found) {
    const set = new Set<string>();
    collect(response, set);
    found = set;
    carried.set(response, found);
  }
  return found;
}

/** Signatures aimock served, most recent last. Bounded, oldest dropped first. */
const served = new Set<string>();
const SERVED_CAP = 20_000;

function remember(signature: string): void {
  served.delete(signature);
  served.add(signature);
  if (served.size > SERVED_CAP) {
    const oldest = served.values().next().value;
    if (oldest !== undefined) served.delete(oldest);
  }
}

/**
 * Note every signature a response aimock is serving carries, so it is honoured when it comes back.
 * Called for each fixture response as it is resolved for a request.
 */
export function noteServedSignatures(response: unknown): void {
  for (const signature of signaturesOf(response)) remember(signature);
}

/** Note one signature aimock is serving. Returns it, for use inline. */
export function noteServedSignature(signature: string | undefined): string | undefined {
  if (signature) remember(signature);
  return signature;
}

/** The signatures a check may accept as authentic: see the module comment. */
export interface KnownSignatures {
  has(signature: string): boolean;
}

/**
 * The recorded signatures `fixtures` (the server's live list) and aimock's own serving vouch for.
 * Read when asked, so a fixture added after startup counts.
 */
export function knownSignatures(fixtures: readonly { response: unknown }[]): KnownSignatures {
  return {
    has(signature: string): boolean {
      if (!signature) return false;
      if (served.has(signature)) return true;
      for (const fixture of fixtures) {
        if (signaturesOf(fixture.response).has(signature)) return true;
      }
      return false;
    },
  };
}
