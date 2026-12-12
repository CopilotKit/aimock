/**
 * Gemini thought signatures, served and checked as Google serves and checks them.
 *
 * Gemini 3 and later put a thought signature on the first function call of each model step, and
 * refuse a request whose current turn sends a step's first call back without it
 * (https://ai.google.dev/gemini-api/docs/thought-signatures, now served at
 * https://aistudio.google.com/docs/thought-signatures?generate-content=true, and
 * https://docs.cloud.google.com/vertex-ai/generative-ai/docs/thought-signatures, read 2026-12-12):
 *
 *  - the current turn is everything after the newest user message with standard content (text,
 *    not a function response); earlier turns are not checked;
 *  - in it, the first function call of each model step must carry its signature: 400
 *    INVALID_ARGUMENT otherwise. Calls after the first in a step carry none and are not checked;
 *  - a call the API did not generate may carry one of Google's documented placeholders instead,
 *    `skip_thought_signature_validator` or `context_engineering_is_the_way_to_go`;
 *  - a truncated or corrupted signature is refused with 400 INVALID_ARGUMENT.
 *
 * Gemini 1.x and 2.x never asked for a signature back: nothing is issued or checked for them.
 *
 * On the native API (`generateContent`, Vertex AI) the signature is the function call part's
 * `thoughtSignature`. On Google's OpenAI-compatible Chat Completions it is the tool call's
 * `extra_content.google.thought_signature`.
 *
 * A signature aimock issues names the call it was issued for (its function), so one moved onto
 * another function's call is refused as corrupted. A signature a loaded fixture carries (a recorded
 * real one, `thoughtSignature` on a tool call) is accepted as authentic.
 */

import { createHmac, randomUUID } from "node:crypto";

/** Google's documented values for a call whose signature is not available. */
export const GEMINI_PLACEHOLDER_SIGNATURES: readonly string[] = [
  "skip_thought_signature_validator",
  "context_engineering_is_the_way_to_go",
];

const GEMINI = /^gemini-/i;
const BEFORE_SIGNATURES = /^gemini-[12][.-]/i;

/**
 * Whether a model checks thought signatures: a Gemini model from 3 on, by Google's name after any
 * namespace or resource prefix (`google/gemini-3-flash`, `models/gemini-3-pro`).
 */
export function checksThoughtSignatures(model: unknown): boolean {
  if (typeof model !== "string") return false;
  const name = model.trim().split("/").pop() ?? "";
  return GEMINI.test(name) && !BEFORE_SIGNATURES.test(name);
}

// ─── Issuing ────────────────────────────────────────────────────────────────

const MARK = "aimock-gemini-thought-v1";
// A test double's key: what it proves is that the client sends back what it was given.
const KEY = "aimock-gemini-thought-signature-key";

function mac(payload: string): string {
  return createHmac("sha256", KEY).update(payload).digest("base64url").slice(0, 32);
}

/** A new signature for the call to `name` (or for an answer in words, ""): standard base64. */
export function issueThoughtSignature(name: string): string {
  const payload = JSON.stringify({ k: MARK, n: name, r: randomUUID() });
  return Buffer.from(JSON.stringify({ d: payload, s: mac(payload) })).toString("base64");
}

/** The function name an aimock-issued signature was issued for, or undefined when it is not one. */
function issuedFor(signature: string): string | undefined {
  try {
    const outer = JSON.parse(Buffer.from(signature, "base64").toString("utf8")) as {
      d?: unknown;
      s?: unknown;
    };
    if (typeof outer.d !== "string" || outer.s !== mac(outer.d)) return undefined;
    const inner = JSON.parse(outer.d) as { k?: unknown; n?: unknown };
    return inner.k === MARK && typeof inner.n === "string" ? inner.n : undefined;
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Recorded thought signatures the loaded fixtures carry: authentic by construction. */
export function fixtureThoughtSignatures(fixtures: readonly { response: unknown }[]): Set<string> {
  const known = new Set<string>();
  const add = (call: unknown) => {
    if (isObject(call) && typeof call.thoughtSignature === "string" && call.thoughtSignature) {
      known.add(call.thoughtSignature);
    }
  };
  for (const fixture of fixtures) {
    const response = fixture.response;
    if (!isObject(response)) continue;
    if (Array.isArray(response.toolCalls)) response.toolCalls.forEach(add);
    if (Array.isArray(response.blocks)) response.blocks.forEach(add);
  }
  return known;
}

/**
 * Recorded signatures aimock served, so one a response factory returned (which no loaded fixture
 * carries) is accepted when it comes back, as a static fixture's is. Bounded.
 */
const servedRecorded = new Set<string>();
const SERVED_CAP = 20_000;

/** The recorded `signature` aimock is serving, remembered as authentic. */
function rememberServed(signature: string | undefined): string | undefined {
  if (signature) {
    servedRecorded.delete(signature);
    servedRecorded.add(signature);
    if (servedRecorded.size > SERVED_CAP) {
      const oldest = servedRecorded.values().next().value;
      if (oldest !== undefined) servedRecorded.delete(oldest);
    }
  }
  return signature;
}

/** The signature a fixture sets on the first call it serves, if any. */
export function fixtureFirstCallSignature(response: unknown): string | undefined {
  if (!isObject(response)) return undefined;
  const first = Array.isArray(response.blocks)
    ? response.blocks.find((block) => isObject(block) && block.type === "toolCall")
    : Array.isArray(response.toolCalls)
      ? response.toolCalls[0]
      : undefined;
  return isObject(first) && typeof first.thoughtSignature === "string" && first.thoughtSignature
    ? first.thoughtSignature
    : undefined;
}

// ─── Refusals ───────────────────────────────────────────────────────────────

/** Which Google service answers: the Gemini API or Vertex AI (their messages differ). */
export type GeminiService = "gemini" | "vertex";

const VERTEX_DOCS = "https://docs.cloud.google.com/vertex-ai/generative-ai/docs/thought-signatures";

function missingMessage(service: GeminiService, name: string, position: number): string {
  if (service === "vertex") {
    return `Unable to submit request because function call \`default_api:${name}\` in the ${position}. content block is missing a \`thought_signature\`. Learn more: ${VERTEX_DOCS}`;
  }
  return `Function call is missing a thought_signature in functionCall parts. This is required for tools to work correctly, and missing thought_signature may lead to degraded model performance. Additional data, function call \`default_api:${name}\` , position ${position}. Please refer to https://ai.google.dev/gemini-api/docs/thought-signatures for more details.`;
}

function corruptedMessage(service: GeminiService): string {
  return service === "vertex"
    ? `Unable to submit request because Thought signature is not valid. Learn more: ${VERTEX_DOCS}`
    : "Corrupted thought signature.";
}

/** A refused request: Google's 400 INVALID_ARGUMENT message. */
export interface ThoughtSignatureRefusal {
  message: string;
}

function checkCall(
  signature: unknown,
  name: string,
  position: number,
  known: Set<string>,
  service: GeminiService,
): ThoughtSignatureRefusal | undefined {
  if (typeof signature !== "string" || signature === "") {
    return { message: missingMessage(service, name, position) };
  }
  if (
    GEMINI_PLACEHOLDER_SIGNATURES.includes(signature) ||
    known.has(signature) ||
    servedRecorded.has(signature)
  ) {
    return undefined;
  }
  return issuedFor(signature) === name ? undefined : { message: corruptedMessage(service) };
}

// ─── Native Gemini (`contents`) ─────────────────────────────────────────────

function partSignature(part: Record<string, unknown>): unknown {
  return part.thoughtSignature ?? part.thought_signature;
}

function callOf(part: unknown): Record<string, unknown> | undefined {
  if (!isObject(part)) return undefined;
  const call = part.functionCall ?? part.function_call;
  return isObject(call) ? call : undefined;
}

/** A user content with standard content (text, a file), not only function responses. */
function startsTurn(content: unknown): boolean {
  if (!isObject(content) || (content.role !== undefined && content.role !== "user")) return false;
  const parts = Array.isArray(content.parts) ? content.parts : [];
  return parts.some(
    (part) =>
      isObject(part) &&
      part.functionResponse === undefined &&
      part.function_response === undefined &&
      ((typeof part.text === "string" && part.text.trim() !== "") ||
        part.inlineData !== undefined ||
        part.inline_data !== undefined ||
        part.fileData !== undefined ||
        part.file_data !== undefined),
  );
}

/** Check a native request's `contents` as Gemini 3 does. */
export function checkGeminiContents(
  contents: unknown,
  known: Set<string>,
  service: GeminiService,
): ThoughtSignatureRefusal | undefined {
  if (!Array.isArray(contents)) return undefined;
  let start = -1;
  contents.forEach((content, i) => {
    if (startsTurn(content)) start = i;
  });
  for (let i = start + 1; i < contents.length; i++) {
    const content = contents[i];
    if (!isObject(content) || content.role !== "model" || !Array.isArray(content.parts)) continue;
    const first = content.parts.find((part) => callOf(part) !== undefined) as
      | Record<string, unknown>
      | undefined;
    if (!first) continue;
    const name = String(callOf(first)?.name ?? "");
    const refusal = checkCall(partSignature(first), name, i, known, service);
    if (refusal) return refusal;
  }
  return undefined;
}

/**
 * Put `signature` on the first function call part of a native reply: a body, or a stream's chunks.
 * The signature is issued for that call unless the fixture set one (`recorded`).
 */
export function stampGeminiParts<T>(served: T, recorded: string | undefined): T {
  const chunks = Array.isArray(served) ? (served as unknown[]) : [served];
  for (const chunk of chunks) {
    const candidates = isObject(chunk) && Array.isArray(chunk.candidates) ? chunk.candidates : [];
    for (const candidate of candidates) {
      const parts =
        isObject(candidate) && isObject(candidate.content) && Array.isArray(candidate.content.parts)
          ? candidate.content.parts
          : [];
      for (const part of parts) {
        const call = callOf(part);
        if (call && isObject(part)) {
          part.thoughtSignature =
            rememberServed(recorded) ?? issueThoughtSignature(String(call.name ?? ""));
          return served;
        }
      }
    }
  }
  return served;
}

// ─── OpenAI-compatible Chat Completions (`messages`) ────────────────────────

function says(message: Record<string, unknown>): boolean {
  const content = message.content;
  if (typeof content === "string") return content.trim() !== "";
  if (!Array.isArray(content)) return false;
  return content.some(
    (part) =>
      isObject(part) &&
      ((typeof part.text === "string" && part.text.trim() !== "") ||
        (part.type !== undefined && part.type !== "text")),
  );
}

/**
 * Where a message lands in the `contents` Google builds from Chat Completions messages: system
 * messages move to the system instruction, and consecutive tool results share one content.
 */
function contentsIndex(messages: unknown[], index: number): number {
  let position = -1;
  let previous: unknown;
  for (let i = 0; i <= index; i++) {
    const message = messages[i];
    const role = isObject(message) ? message.role : undefined;
    if (role === "system" || role === "developer") continue;
    if (!(role === "tool" && previous === "tool")) position++;
    previous = role;
  }
  return position;
}

function chatSignature(call: Record<string, unknown>): unknown {
  const extra = call.extra_content;
  const google = isObject(extra) ? extra.google : undefined;
  return isObject(google) ? google.thought_signature : undefined;
}

/** Check a Chat Completions request's `messages` as Google's OpenAI-compatible endpoint does. */
export function checkChatMessages(
  messages: unknown,
  known: Set<string>,
  service: GeminiService = "gemini",
): ThoughtSignatureRefusal | undefined {
  if (!Array.isArray(messages)) return undefined;
  let start = -1;
  messages.forEach((message, i) => {
    if (isObject(message) && message.role === "user" && says(message)) start = i;
  });
  for (let i = start + 1; i < messages.length; i++) {
    const message = messages[i];
    if (!isObject(message) || message.role !== "assistant") continue;
    const calls = message.tool_calls;
    if (!Array.isArray(calls) || calls.length === 0 || !isObject(calls[0])) continue;
    const first = calls[0];
    const fn = isObject(first.function) ? first.function : {};
    const name = String(fn.name ?? "");
    const refusal = checkCall(
      chatSignature(first),
      name,
      contentsIndex(messages, i),
      known,
      service,
    );
    if (refusal) return refusal;
  }
  return undefined;
}

/** Google's OpenAI-compatible error body: a JSON list holding one Google error. */
export function chatRefusalBody(message: string): string {
  return JSON.stringify([{ error: { code: 400, message, status: "INVALID_ARGUMENT" } }]);
}

interface ChatToolCall {
  id?: string;
  type?: string;
  index?: number;
  function?: { name?: string; arguments?: string };
  extra_content?: unknown;
}

interface ChatCompletionLike {
  id: string;
  created: number;
  model: string;
  choices: { message: object }[];
  usage?: unknown;
}

/** Put a signature on the first tool call of a Chat Completions reply (issued, or the fixture's). */
export function stampChatCompletion<T>(completion: T, recorded: string | undefined): T {
  const choice =
    isObject(completion) && Array.isArray(completion.choices) ? completion.choices[0] : undefined;
  const message = isObject(choice) && isObject(choice.message) ? choice.message : undefined;
  const calls = message && Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const first = calls[0];
  if (isObject(first)) {
    const fn = isObject(first.function) ? first.function : {};
    first.extra_content = {
      google: {
        thought_signature: rememberServed(recorded) ?? issueThoughtSignature(String(fn.name ?? "")),
      },
    };
  }
  return completion;
}

/**
 * A Chat Completions reply streamed in the shape Google's OpenAI-compatible endpoint streams it,
 * as captured from generativelanguage.googleapis.com on 2026-12-10 (gemini-3.8-flash) and as
 * reported on Google's forum (https://discuss.ai.google.dev/t/109823, 2025-11-20): the whole answer
 * or the whole call in the first chunk, tool calls with no `index`, `usage` on every chunk, and a
 * last chunk that finishes with "stop" even after a call. When the answer was words, the last
 * chunk carries the answer's own thought signature.
 */
export function googleChatChunks(completion: ChatCompletionLike): Record<string, unknown>[] {
  const choice = completion.choices[0];
  const message: Record<string, unknown> = { ...(choice?.message ?? {}) };
  const head = {
    id: completion.id,
    object: "chat.completion.chunk",
    created: completion.created,
    model: completion.model,
    ...(completion.usage !== undefined ? { usage: completion.usage } : {}),
  };
  const delta: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(message)) {
    if (value === null || value === undefined || key === "refusal") continue;
    if (key === "tool_calls" && Array.isArray(value)) {
      delta.tool_calls = (value as ChatToolCall[]).map((call) => {
        const copy = { ...call };
        delete copy.index;
        return copy;
      });
      continue;
    }
    delta[key] = value;
  }
  const last: Record<string, unknown> = { role: "assistant" };
  if (!Array.isArray(delta.tool_calls) || delta.tool_calls.length === 0) {
    last.extra_content = { google: { thought_signature: issueThoughtSignature("") } };
  }
  return [
    { ...head, choices: [{ delta, index: 0 }] },
    { ...head, choices: [{ delta: last, finish_reason: "stop", index: 0 }] },
  ];
}
