/**
 * Signed thinking blocks on the Anthropic Messages API, as the real API checks them.
 *
 * Every `thinking` block aimock serves carries a signature aimock issued. The signature records
 * what the block was about: the model, the block's prefix (`system`, `tools` and every earlier
 * message, thinking blocks left out), the thinking block before it, and the thinking text. When a
 * request sends a thinking block back, aimock checks it the way the API does
 * (https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks and
 * https://platform.claude.com/docs/en/build-with-claude/thinking-troubleshooting, read 2026-12-11):
 *
 *  - a signature aimock never issued (and no loaded fixture carries) is refused:
 *    "Invalid `signature` in `thinking` block";
 *  - a block whose text changed is refused: "... cannot be modified";
 *  - on a model with preserved thinking, a block whose prefix changed, or that no longer follows
 *    the thinking block it followed, fails the prefix check. With
 *    `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` it is dropped and the request
 *    succeeds; otherwise the request is refused with the "bound to a different conversation"
 *    error. (On some models the API may let an unset request through; aimock takes the strict
 *    side, the one a client has to handle.)
 *
 * A recorded real signature is honoured: one aimock served from a fixture is bound to the request
 * it was served for; one that only appears in a loaded fixture is accepted as authentic.
 */

import { createHash, createHmac } from "node:crypto";
import { isDeferredTool } from "./claude-offered-tools.js";
import { recordedReasoning } from "./response/recorded-reasoning.js";

/** Recorded signatures a check accepts as authentic. */
export interface KnownValues {
  has(value: string): boolean;
}

export const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";

/** Claude models with preserved thinking: the ones that run the prefix check. */
const PRESERVED_THINKING = /claude-(?:fable|mythos)-5-[12]|claude-(?:opus|sonnet|haiku)-5-5/i;

export function preservesThinking(model: unknown): boolean {
  return typeof model === "string" && PRESERVED_THINKING.test(model);
}

interface Binding {
  /** Model that produced the block. */
  m: string;
  /** Hash of the block's prefix. */
  p: string;
  /** Hash of the signature of the thinking block before it, or null. */
  r: string | null;
  /** Hash of the thinking text. */
  t: string;
}

const MARK = "aimock-thinking-v1";
// A test double's key: what it proves is that the code under test sends back what it was given.
const KEY = "aimock-thinking-signature-key";

function sha(text: string): string {
  return createHash("sha256").update(text).digest("base64url").slice(0, 32);
}

function mac(payload: string): string {
  return createHmac("sha256", KEY).update(payload).digest("base64url").slice(0, 32);
}

/** A new signature for a served block: standard base64, as the real ones are. */
function mint(binding: Binding): string {
  const payload = JSON.stringify({ k: MARK, ...binding });
  return Buffer.from(JSON.stringify({ d: payload, s: mac(payload) })).toString("base64");
}

function parse(signature: string): Binding | undefined {
  try {
    const outer = JSON.parse(Buffer.from(signature, "base64").toString("utf8")) as {
      d?: unknown;
      s?: unknown;
    };
    if (typeof outer.d !== "string" || outer.s !== mac(outer.d)) return undefined;
    const inner = JSON.parse(outer.d) as Binding & { k?: string };
    if (inner.k !== MARK) return undefined;
    return { m: inner.m, p: inner.p, r: inner.r, t: inner.t };
  } catch {
    return undefined;
  }
}

/** Whether `signature` is one aimock issued (and nobody changed). */
export function isIssuedThinkingSignature(signature: unknown): boolean {
  return typeof signature === "string" && parse(signature) !== undefined;
}

/** Recorded signatures aimock served, with each request they were served for. */
const served = new Map<string, Binding[]>();
const SERVED_CAP = 20_000;

function remember(signature: string, binding: Binding): void {
  const list = served.get(signature) ?? [];
  list.push(binding);
  served.delete(signature);
  served.set(signature, list.slice(-8));
  if (served.size > SERVED_CAP) {
    const oldest = served.keys().next().value;
    if (oldest !== undefined) served.delete(oldest);
  }
}

// ─── The request as the prefix check sees it ────────────────────────────────

type Json = unknown;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isThinking(block: unknown): boolean {
  return isObject(block) && (block.type === "thinking" || block.type === "redacted_thinking");
}

/**
 * Parsed content, as the API compares it: `cache_control` markers and null fields left out, a
 * string content as its one text block, keys in a fixed order.
 */
function canonical(value: Json): string {
  const walk = (v: Json): Json => {
    if (Array.isArray(v)) return v.map(walk);
    if (!isObject(v)) return v;
    const out: Record<string, Json> = {};
    for (const key of Object.keys(v).sort()) {
      if (key === "cache_control" || v[key] === null || v[key] === undefined) continue;
      out[key] =
        key === "content" && typeof v[key] === "string" ? textBlocks(v[key]) : walk(v[key]);
    }
    return out;
  };
  return JSON.stringify(walk(value));
}

function textBlocks(text: unknown): Json {
  return [{ text, type: "text" }];
}

function blocksOf(message: unknown): unknown[] {
  if (!isObject(message)) return [];
  if (typeof message.content === "string") return [{ type: "text", text: message.content }];
  return Array.isArray(message.content) ? message.content : [];
}

interface Request {
  model?: unknown;
  system?: unknown;
  tools?: unknown;
  messages?: unknown;
  thinking?: unknown;
}

/** One incremental hash of `system`, `tools` and the messages so far. */
function prefixHasher(req: Request) {
  const head = canonical({
    system:
      typeof req.system === "string" ? (req.system ? textBlocks(req.system) : null) : req.system,
    tools: Array.isArray(req.tools) ? req.tools.filter((tool) => !isDeferredTool(tool)) : req.tools,
  });
  const hash = createHash("sha256").update(head);
  return {
    message(message: unknown): void {
      const role = isObject(message) ? message.role : undefined;
      hash.update(canonical(["message", role, blocksOf(message).filter((b) => !isThinking(b))]));
    },
    at(role: unknown, before: unknown[]): string {
      return hash
        .copy()
        .update(canonical(["at", role, before.filter((b) => !isThinking(b))]))
        .digest("base64url")
        .slice(0, 32);
    },
  };
}

function messagesOf(req: Request): unknown[] {
  return Array.isArray(req.messages) ? req.messages : [];
}

function lastSignature(req: Request): string | null {
  let last: string | null = null;
  for (const message of messagesOf(req)) {
    for (const block of blocksOf(message)) {
      if (isObject(block) && block.type === "thinking" && typeof block.signature === "string") {
        last = block.signature;
      }
    }
  }
  return last;
}

// ─── Serving ────────────────────────────────────────────────────────────────

/**
 * The signature to serve on the thinking block of the reply to `req`: the recorded one, bound to
 * this request, or a new one aimock issues.
 */
export function signThinking(req: Request, thinking: string, recorded?: string): string {
  return signThinkingBlocks(req, [{ thinking, recorded }])[0]!;
}

/**
 * The signatures to serve on several thinking blocks of one reply to `req`, in order: each the
 * recorded one or a new one, each bound to the block before it (the first to the last thinking
 * block `req` sent), as the API binds the blocks of a message.
 */
export function signThinkingBlocks(
  req: Request,
  blocks: readonly { thinking: string; recorded?: string }[],
): string[] {
  const hasher = prefixHasher(req);
  for (const message of messagesOf(req)) hasher.message(message);
  const p = hasher.at("assistant", []);
  let prev = lastSignature(req);
  return blocks.map(({ thinking, recorded }) => {
    const binding: Binding = {
      m: typeof req.model === "string" ? req.model : "",
      p,
      r: prev === null ? null : sha(prev),
      t: sha(thinking),
    };
    let signature: string;
    if (recorded) {
      remember(recorded, binding);
      signature = recorded;
    } else {
      signature = mint(binding);
    }
    prev = signature;
    return signature;
  });
}

// ─── Checking what comes back ───────────────────────────────────────────────

export type ThinkingCheck = { ok: true; dropped: string[] } | { ok: false; message: string };

function bindingBehavior(req: Request): unknown {
  const thinking = req.thinking;
  if (!isObject(thinking) || !isObject(thinking.block_binding)) return undefined;
  return thinking.block_binding.prefix_mismatch_behavior;
}

/**
 * Check every thinking block `req` sends back. `known` holds signatures that loaded fixtures
 * carry (recorded real ones). `hasBeta` says whether the binding-controls beta header came.
 */
function checkThinking(req: Request, known: KnownValues, hasBeta: boolean): ThinkingCheck {
  const messages = messagesOf(req);
  if (!messages.some((m) => blocksOf(m).some((b) => isObject(b) && b.type === "thinking"))) {
    return { ok: true, dropped: [] };
  }
  const preserved = preservesThinking(req.model);
  const hasher = prefixHasher(req);
  const mismatched: string[] = [];
  let previous: string | null = null;
  messages.forEach((message, i) => {
    const blocks = blocksOf(message);
    blocks.forEach((block, j) => {
      if (!isObject(block) || block.type !== "thinking") return;
      const path = `messages.${i}.content.${j}`;
      const signature = typeof block.signature === "string" ? block.signature : "";
      const minted = signature ? parse(signature) : undefined;
      const candidates = minted ? [minted] : (served.get(signature) ?? []);
      if (candidates.length === 0) {
        if (!signature || !known.has(signature)) {
          throw new Refusal(`${path}: Invalid \`signature\` in \`thinking\` block`);
        }
        previous = signature;
        return;
      }
      const text = typeof block.thinking === "string" ? block.thinking : "";
      const unchanged = candidates.filter((b) => b.t === sha(text));
      if (unchanged.length === 0) {
        throw new Refusal(
          `${path}: \`thinking\` or \`redacted_thinking\` blocks in the latest assistant message cannot be modified. These blocks must remain as they were in the original response.`,
        );
      }
      if (preserved && unchanged.some((b) => preservesThinking(b.m))) {
        const prefix = hasher.at(isObject(message) ? message.role : undefined, blocks.slice(0, j));
        const after = previous === null ? null : sha(previous);
        const bound = unchanged.some((b) => b.p === prefix && (previous === null || b.r === after));
        if (!bound) mismatched.push(path);
      }
      previous = signature;
    });
    hasher.message(message);
  });
  if (mismatched.length === 0) return { ok: true, dropped: [] };
  if (bindingBehavior(req) === "drop_block" && hasBeta) return { ok: true, dropped: mismatched };
  const header = hasBeta
    ? ""
    : ` That setting requires the \`${THINKING_BINDING_BETA}\` value in the \`anthropic-beta\` header.`;
  return {
    ok: false,
    message: `${mismatched[0]}: Invalid \`signature\` in \`thinking\` block. The block is bound to a different conversation. Remove the block, or set \`thinking.block_binding.prefix_mismatch_behavior\` to "drop_block".${header}`,
  };
}

class Refusal extends Error {}

/** `checkThinking`, with a refused signature as a result rather than a throw. */
export function checkThinkingBlocks(
  req: Request,
  known: KnownValues,
  hasBeta: boolean,
): ThinkingCheck {
  try {
    return checkThinking(req, known, hasBeta);
  } catch (err) {
    if (err instanceof Refusal) return { ok: false, message: err.message };
    throw err;
  }
}

/**
 * Recorded real thinking signatures: authentic by construction. Every signature a loaded fixture
 * carries, structured (`reasoningSignature`, each of `thinkingBlocks`' `signature`) or recorded raw
 * (a `thinking` block, a `signature_delta`, a Converse `reasoningContent`), and every one aimock
 * served from a response made at request time.
 */
export function fixtureThinkingSignatures(fixtures: readonly { response: unknown }[]): KnownValues {
  return recordedReasoning(fixtures);
}

/**
 * Put `signature` on the thinking block of an Anthropic-shaped reply: a body's `thinking` content
 * block, or the `signature_delta` of a stream's events (bare, or as Bedrock's `payload`).
 */
export function stampThinkingSignature<T>(served: T, signature: string | undefined): T {
  if (!signature) return served;
  if (Array.isArray(served)) {
    for (const event of served as unknown[]) {
      const payload = isObject(event) && isObject(event.payload) ? event.payload : event;
      if (
        isObject(payload) &&
        isObject(payload.delta) &&
        payload.delta.type === "signature_delta"
      ) {
        payload.delta.signature = signature;
      }
    }
    return served;
  }
  if (isObject(served) && Array.isArray(served.content)) {
    for (const block of served.content as unknown[]) {
      if (isObject(block) && block.type === "thinking") block.signature = signature;
    }
  }
  return served;
}

/**
 * The answer with `input_transformations`, as the Messages API gives it under the binding-controls
 * beta: beside `usage` in a body, in `message_start`'s message in a stream. Unchanged without it.
 */
export function withInputTransformations<T>(served: T, list: object[] | undefined): T {
  if (!list) return served;
  if (Array.isArray(served)) {
    const start = (served as unknown[]).find(
      (event) => isObject(event) && event.type === "message_start" && isObject(event.message),
    ) as { message: Record<string, unknown> } | undefined;
    if (start) start.message.input_transformations = list;
    return served;
  }
  if (isObject(served)) return { ...served, input_transformations: list } as T;
  return served;
}

/** Whether the request carries the binding-controls beta. */
export function hasThinkingBindingBeta(header: string | string[] | undefined): boolean {
  const text = Array.isArray(header) ? header.join(",") : (header ?? "");
  return text
    .split(",")
    .map((s) => s.trim())
    .includes(THINKING_BINDING_BETA);
}
