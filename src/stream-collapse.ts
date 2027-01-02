/**
 * Stream collapsing functions for record-and-replay.
 *
 * Each function takes a raw streaming response body (SSE, NDJSON, or binary
 * EventStream) and collapses it into a non-streaming fixture response
 * containing `{ content }`, `{ toolCalls }`, or both when the stream includes
 * text followed by tool calls.
 */

import { crc32 } from "node:zlib";
import { captureFinishReason } from "./response/finish.js";
import { captureUsage } from "./response/usage/recording.js";
import type {
  AimockPolicy,
  CustomToolCall,
  FixtureBlock,
  FixtureGeneratedFile,
  RecordProviderKey,
  ResponsesFixtureBlock,
  ToolCall,
  ToolSearch,
} from "./types.js";
import type { Logger } from "./logger.js";
import { isHarmonyContent, parseHarmonyContent } from "./harmony.js";
import { CitationRecording, isResponsesMessage } from "./citation-recording.js";
import { recordedToolSearches } from "./claude-tool-search.js";

// ---------------------------------------------------------------------------
// Accumulated-string cap (RangeError: Invalid string length guard)
// ---------------------------------------------------------------------------

/**
 * Hard ceiling (UTF-16 code units) for any SINGLE string a collapser
 * accumulates across deltas (`content`, `reasoning`, a tool call's
 * `arguments`, `audioB64`, `argsStr`, and the coalesced text of `orderAtoms`).
 *
 * V8's maximum string length on 64-bit is 2^29 - 1 (~536.8M UTF-16 code
 * units); appending past it throws `RangeError: Invalid string length`. The
 * proxy path bounds the raw BYTE buffer under `PROXY_BUFFER_HARD_CEILING`
 * (256 MiB) before collapse, but the collapser is ALSO reachable directly
 * (exported from index.ts) and — even on the proxy path — a single accumulator
 * can approach the byte budget in code units, so it needs its own guard rather
 * than relying on the byte cap alone. 256Mi code units is comfortably below
 * V8's limit while leaving huge headroom for any real completion (whose
 * accumulated content can never exceed the total streamed body).
 *
 * When an append would cross the ceiling the accumulator keeps the ceiling's
 * worth of characters, drops the overflow, and marks itself truncated — never
 * throwing — mirroring the proxy buffer's "bound then mark truncated, never
 * fail the client" discipline.
 */
export const MAX_COLLAPSE_STRING_LENGTH = 256 * 1024 * 1024; // 256 Mi UTF-16 code units

/**
 * Test-only override of {@link MAX_COLLAPSE_STRING_LENGTH}. Lets the cap suite
 * exercise the truncation path with a tiny budget instead of building a
 * multi-hundred-MB string. `undefined` (the default) uses the real ceiling.
 * NEVER set from production code.
 */
let collapseStringLimitOverride: number | undefined;

/** @internal test-only — see {@link collapseStringLimitOverride}. */
export function setCollapseStringLimitForTests(value: number | undefined): void {
  collapseStringLimitOverride = value;
}

/** Effective accumulated-string ceiling, honoring any active test-only override. */
function effectiveCollapseStringLimit(): number {
  return collapseStringLimitOverride ?? MAX_COLLAPSE_STRING_LENGTH;
}

/**
 * Guard a raw collapse-input body against V8's max string length BEFORE any
 * per-delta accumulation begins. Every collapser accumulates `content` /
 * `reasoning` / a tool call's `arguments` / `audioB64` / `argsStr` (and the
 * coalesced text of `orderAtoms`) from fragments of `body`; the sum of any one
 * of those accumulators can never exceed the total input length, so bounding
 * the INPUT under the ceiling bounds EVERY accumulator at once — no per-`+=`
 * site can then build a string past the limit and throw
 * `RangeError: Invalid string length` (the ~1/sec prod crash).
 *
 * Returns the body UNCHANGED when it is within the ceiling. When it exceeds the
 * ceiling this returns a hard-truncated prefix (never throwing) — the collapse
 * result the caller builds from it is marked incomplete via `truncated: true`
 * (see {@link isCollapseInputTruncated}). This mirrors the proxy buffer's
 * "bound then mark truncated, never fail the client" discipline: on the proxy
 * path a body this large has already tripped the byte cap and skipped recording,
 * so this is a defense-in-depth backstop that also covers the direct (exported)
 * collapse callers where no byte cap ran.
 */
function guardCollapseBody(body: string): string {
  const limit = effectiveCollapseStringLimit();
  if (body.length <= limit) return body;
  return body.slice(0, limit);
}

/**
 * True when a body exceeded the accumulated-string ceiling and had to be
 * truncated by {@link guardCollapseBody}. Collapsers stamp `truncated: true` on
 * their result in this case so the recorder skips journaling a partial fixture,
 * exactly like a transport-truncated stream.
 */
function isCollapseInputTruncated(body: string): boolean {
  return body.length > effectiveCollapseStringLimit();
}

// ---------------------------------------------------------------------------
// Result type shared by all collapse functions
// ---------------------------------------------------------------------------

export interface CollapseResult {
  content?: string;
  transcription?: {
    text: string;
    languages?: Array<{ code: string }>;
    usage?: Record<string, unknown>;
  };
  reasoning?: string;
  /**
   * The real cryptographic `signature` value captured from an Anthropic
   * `signature_delta`. Carried so a recorded real-provider thinking turn can
   * replay its ACTUAL signature instead of aimock's placeholder. Absent when the
   * stream carried no signature. Single-signature assumption: a turn with
   * MULTIPLE thinking blocks collapses to one merged `reasoning` string carrying
   * only the FINAL block's signature (last-signature-wins) — per-block fidelity
   * is not preserved. The recorder persists this only alongside a non-empty
   * `reasoning` (a bare signature has nothing to attach to on replay); see
   * `TextResponse.reasoningSignature` in types.ts.
   */
  reasoningSignature?: string;
  /**
   * The opaque `data` payload(s) of any Anthropic `redacted_thinking` blocks, in
   * stream order. Captured so a recorded redacted-thinking turn round-trips its
   * encrypted reasoning faithfully. Absent when none present.
   */
  redactedThinking?: string[];
  webSearches?: string[];
  /** Anthropic server-side tool searches in a tool-calling turn (see `ToolSearch`). */
  toolSearches?: ToolSearch[];
  /**
   * Provider-reported usage captured with each wire's merge rule. OpenAI and
   * OpenRouter preserve the last nonempty usage object, including cost fields.
   * Anthropic Messages and Bedrock Claude invoke merge message_start usage
   * with numeric message_delta updates; null keeps the earlier count. Cache
   * TTL objects come from message_start. Other wire families omit usage.
   * Absent when no usage was captured from the upstream stream.
   *
   * Kept as a loose record because the field set is provider-specific and
   * forward-extending; the recorder sanitizes it into the fixture
   * `response.usage` override shape before persisting.
   */
  usage?: Record<string, unknown>;
  /**
   * `"length"` when the provider's token limit cut the reply off; absent for every other reason
   * (internal collapse functions only; the exported ones never set it).
   */
  finishReason?: "length";
  /**
   * Function calls. An OpenAI Responses `function_call` item's `namespace` is
   * kept on its entry (internal {@link collapseOpenAISSEWithResponsesTools} only).
   */
  toolCalls?: ToolCall[];
  /**
   * OpenAI Responses custom tool calls (`custom_tool_call` items), in output
   * order (internal {@link collapseOpenAISSEWithResponsesTools} only). They are never part of `toolCalls`
   * or `blocks`.
   */
  customToolCalls?: CustomToolCall[];
  droppedChunks?: number;
  firstDroppedSample?: string;
  truncated?: boolean;
  audioB64?: string;
  audioMimeType?: string;
  /**
   * Files the model generated, in answer order: Gemini `inlineData` image
   * parts and OpenAI Responses `image_generation_call` results. The recorder
   * saves them as the fixture's `files`, which replay as the same parts/items.
   */
  files?: FixtureGeneratedFile[];
  /**
   * Set when harmony channel tokens were present in the accumulated content but
   * could NOT be parsed into a complete, valid harmony structure. The content
   * is preserved VERBATIM, so this is NOT transport loss — it is distinct from
   * `droppedChunks` / `truncated`, which are reserved for genuine transport loss
   * (malformed SSE/NDJSON frames, CRC mismatch). The caller surfaces this as a
   * dedicated warning rather than a dropped/truncated-chunk warning.
   */
  harmonyUnparsed?: true;
  /** Short human-readable note accompanying {@link harmonyUnparsed}. */
  harmonyNote?: string;
  /**
   * Set when native citation metadata could not be kept: an entry that is not
   * an object; an annotation whose offsets fall outside its text; one that
   * spans text the stream split into several blocks; or, in a harmony-parsed
   * turn, one whose offsets fall outside the parsed text or whose parsed text
   * was not found in the streamed text. The recorder logs it as a warning.
   */
  citationNote?: string;
  /**
   * Ordered cross-channel block list, in STREAM order, populated ONLY when the
   * stream is "interleaved" — i.e. a tool-call delta appeared STRICTLY BEFORE
   * the first content delta, OR a content delta appeared AFTER any tool-call
   * delta. The flat `content` / `toolCalls` fields stay populated UNCHANGED for
   * replay back-compat and non-block consumers; `blocks` is purely additive
   * positional instrumentation the recorder consults to decide whether to
   * persist the ordered shape. Absent (undefined) for text-first, text-only,
   * and tool-only streams — i.e. anything NOT interleaved — so the recorder
   * keeps the legacy `{ content, toolCalls }` shape byte-identical. A cited
   * OpenAI Responses or Anthropic turn always has `blocks`, in the order of
   * the uncited collapse, with its text split where one text part ends and
   * the next begins, so its text blocks can carry `annotations` / `citations`.
   *
   * Each text block coalesces all contiguous content deltas between tool
   * atoms. Each tool block sits in the position where its FIRST delta arrived:
   * a function call becomes a `toolCall` block with the fully-assembled
   * name/arguments/id, and an OpenAI Responses custom call becomes a
   * `customToolCall` block with name/input/id, where `input` is kept verbatim.
   * Custom calls are left out of `blocks` (which, like `toolCalls`, describes
   * function calls and text only); see {@link CollapseResult.responsesBlocks}.
   */
  blocks?: FixtureBlock[];
  /**
   * OpenAI Responses only: the full ordered output (text, function calls and
   * custom calls) when the stream carried a custom call whose position the
   * `content` + `toolCalls` + `customToolCalls` shape cannot express (it is
   * interleaved with text, or comes before a function call).
   */
  responsesBlocks?: ResponsesFixtureBlock[];
}

// ---------------------------------------------------------------------------
// Cross-channel block-order instrumentation (#274)
// ---------------------------------------------------------------------------

/**
 * Atom recorded during a collapse pass, in stream arrival order. A `text` atom
 * carries one content delta's text (contiguous text atoms are coalesced when
 * building blocks). A `toolCall` atom is a stable reference to a function-call
 * accumulator whose name/arguments/id are filled in across later deltas. A
 * `customToolCall` atom is a stable reference to a custom-call accumulator
 * whose name/input/id are filled in the same way. The `ref` is the SAME object stored in the collapser's `toolCallMap` (or pushed
 * to a flat `toolCalls` array), so block identity is reconciled with the flat
 * representation at finalize time — see {@link buildOrderedBlocks}.
 */
type OrderAtom =
  | { kind: "text"; text: string }
  | { kind: "toolCall"; ref: FunctionCallAcc }
  | { kind: "customToolCall"; ref: CustomCallAcc };

/** Accumulator for a function call. `namespace` is set only by the Responses API. */
interface FunctionCallAcc {
  name: string;
  arguments: string;
  id?: string;
  namespace?: string;
}

/** Accumulator for an OpenAI Responses `custom_tool_call` (free-text `input`). */
interface CustomCallAcc {
  name: string;
  input: string;
  id?: string;
  namespace?: string;
}

/**
 * A tool-call accumulator in {@link collapseOpenAISSEWithResponsesTools}'s `toolCallMap`. The
 * Responses API puts function and custom calls in one `output_index` space, so
 * the map holds both kinds.
 */
type ToolCallAcc = ({ kind: "function" } & FunctionCallAcc) | ({ kind: "custom" } & CustomCallAcc);

/** A Responses `namespace` field when it is a non-empty string, else undefined. */
function responsesNamespace(item: Record<string, unknown>): string | undefined {
  return typeof item.namespace === "string" && item.namespace !== "" ? item.namespace : undefined;
}

/**
 * Normalize a tool call's accumulated `arguments` into valid JSON exactly like
 * the flat-`toolCalls` recorder path: an empty / whitespace-only / missing
 * value becomes `"{}"`, never `""`. Mirrors `recorder.ts` `toToolCallArguments`
 * so a `blocks[].arguments` value is always parseable JSON and never disagrees
 * with the flat `toolCalls` entry for the same call.
 */
function normalizeToolArguments(args: string | undefined): string {
  if (args === undefined || args.trim() === "") return "{}";
  return args;
}

/**
 * Build a finalized {@link FixtureBlock.toolCall} from a tool-call accumulator,
 * normalizing `arguments` so the block agrees byte-for-byte with the flat
 * `toolCalls` entry built from the SAME accumulator object.
 */
function toToolCallBlock(ref: FunctionCallAcc): FixtureBlock & { type: "toolCall" } {
  return {
    type: "toolCall",
    name: ref.name,
    arguments: normalizeToolArguments(ref.arguments),
    ...(ref.id ? { id: ref.id } : {}),
    ...(ref.namespace ? { namespace: ref.namespace } : {}),
  };
}

/**
 * Build a `customToolCall` block from a custom-call accumulator. The `input` is
 * free text: it is kept as is, never normalized to `"{}"`.
 */
function toCustomToolCallBlock(ref: CustomCallAcc): ResponsesFixtureBlock {
  return {
    type: "customToolCall",
    name: ref.name,
    input: ref.input,
    ...(ref.id ? { id: ref.id } : {}),
    ...(ref.namespace ? { namespace: ref.namespace } : {}),
  };
}

/** Project a function-call accumulator to a flat fixture tool call. */
function toFunctionToolCall(ref: FunctionCallAcc): ToolCall {
  return {
    name: ref.name,
    arguments: normalizeToolArguments(ref.arguments),
    ...(ref.id ? { id: ref.id } : {}),
    ...(ref.namespace ? { namespace: ref.namespace } : {}),
  };
}

/** Project a custom-call accumulator to a flat fixture custom tool call. */
function toCustomToolCall(ref: CustomCallAcc): CustomToolCall {
  return {
    type: "custom",
    name: ref.name,
    input: ref.input,
    ...(ref.id ? { id: ref.id } : {}),
    ...(ref.namespace ? { namespace: ref.namespace } : {}),
  };
}

/**
 * Decide whether a recorded atom sequence is "interleaved" and, if so, build
 * the ordered {@link FixtureBlock} list. Returns `undefined` when NOT
 * interleaved (text-first, text-only, or tool-only) so callers leave
 * `CollapseResult.blocks` unset and the recorder keeps the legacy shape.
 *
 * Interleaved ⇔ (a tool atom appears strictly before the first text atom) OR
 * (a text atom appears after any tool atom). Tool atoms are `toolCall` and
 * `customToolCall` atoms. A stream with no tool atoms, or
 * with no text atoms, is never interleaved. Text-first-then-tools is the common
 * legacy case and is explicitly NOT interleaved.
 *
 * CONSISTENCY (#274): each tool block is derived from the SAME accumulator
 * object referenced by its atom. Because the atom `ref` is the very object the
 * flat list is built from, the block and its flat counterpart describe the same
 * call by identity — even when upstream tool-call indices do not match
 * stream-arrival order. A `toolCall` block is normalized identically to the
 * flat `toolCalls` path ({@link toToolCallBlock} / {@link normalizeToolArguments}):
 * empty/missing arguments become `"{}"` in BOTH representations, never `""`. A
 * `customToolCall` block ({@link toCustomToolCallBlock}) keeps `input` verbatim,
 * the same as the flat custom tool call ({@link toCustomToolCall}); it is never
 * normalized to `"{}"`.
 */
function buildOrderedBlocks(atoms: OrderAtom[]): FixtureBlock[] | undefined {
  return orderedBlocksFrom(atoms.filter((a) => a.kind !== "customToolCall"))?.filter(
    (block): block is FixtureBlock => block.type !== "customToolCall",
  );
}

/**
 * {@link buildOrderedBlocks} over every atom, custom calls included, for
 * `CollapseResult.responsesBlocks`. With `force`, the blocks are built even
 * when text and tools are not interleaved.
 */
function orderedBlocksFrom(atoms: OrderAtom[], force = false): ResponsesFixtureBlock[] | undefined {
  let firstTextIndex = -1;
  let firstToolIndex = -1;
  let textAfterTool = false;
  let sawTool = false;
  let sawText = false;
  for (let i = 0; i < atoms.length; i++) {
    const a = atoms[i];
    if (a.kind === "text") {
      sawText = true;
      if (firstTextIndex === -1) firstTextIndex = i;
      if (sawTool) textAfterTool = true;
    } else {
      sawTool = true;
      if (firstToolIndex === -1) firstToolIndex = i;
    }
  }
  // No cross-channel ordering to express unless BOTH channels appear.
  if (!force) {
    if (!sawTool || !sawText) return undefined;
    const toolBeforeText = firstToolIndex < firstTextIndex;
    if (!toolBeforeText && !textAfterTool) return undefined;
  }

  // Coalesce contiguous text atoms into one text block; emit each function-call
  // atom as a normalized toolCall block and each custom-call atom as a
  // customToolCall block with its input kept verbatim.
  const blocks: ResponsesFixtureBlock[] = [];
  let pendingText = "";
  let hasPendingText = false;
  const flushText = () => {
    if (hasPendingText) {
      blocks.push({ type: "text", text: pendingText });
      pendingText = "";
      hasPendingText = false;
    }
  };
  for (const a of atoms) {
    if (a.kind === "text") {
      pendingText += a.text;
      hasPendingText = true;
    } else {
      flushText();
      blocks.push(
        a.kind === "customToolCall" ? toCustomToolCallBlock(a.ref) : toToolCallBlock(a.ref),
      );
    }
  }
  flushText();
  return blocks;
}

/**
 * The opaque `data` of a non-empty Anthropic `redacted_thinking` block, or
 * `undefined` if `block` is not a redacted_thinking block or carries empty/no
 * data. NON-EMPTY is required: the replay-side validator rejects a leading
 * empty-data redacted_thinking block, so recording `data: ""` would yield a
 * fixture that 400s under strict replay. Shared by every capture site (SSE,
 * Anthropic-native binary, non-streaming recorder) so the rule stays in one
 * place.
 */
export function capturedRedactedData(
  block: Record<string, unknown> | undefined,
): string | undefined {
  if (
    block?.type === "redacted_thinking" &&
    typeof block.data === "string" &&
    block.data.length > 0
  ) {
    return block.data;
  }
  return undefined;
}

/**
 * Slice the first `max` UTF-16 code units of `s` for a diagnostic sample,
 * trimming a trailing lone high-surrogate so the resulting sample never ends on
 * a lone high surrogate (i.e. never mid-surrogate-pair).
 */
function surrogateSafeSlice(s: string, max: number): string {
  let out = s.slice(0, max);
  if (out.length > 0) {
    const last = out.charCodeAt(out.length - 1);
    // A high surrogate (U+D800..U+DBFF) at the end is the lead of a split pair.
    if (last >= 0xd800 && last <= 0xdbff) {
      out = out.slice(0, -1);
    }
  }
  return out;
}

/**
 * Split a raw SSE body into per-event blocks.
 *
 * Events are delimited by a blank line. Real HTTP/SSE transports use CRLF
 * (`\r\n`) line endings, so the inter-event delimiter is `\r\n\r\n` (which
 * contains no `\n\n` substring) and each line ends with a trailing `\r`.
 * Splitting on `/\r?\n\r?\n/` handles LF, CRLF, and mixed streams; per-line
 * `\r` trimming happens in {@link splitSSELines}. Blank blocks are dropped.
 */
export function splitSSEEvents(body: string): string[] {
  return body.split(/\r?\n\r?\n/).filter((block) => block.trim().length > 0);
}

/**
 * Split a single SSE event block into its lines, trimming a trailing `\r` so
 * CRLF streams parse identically to LF streams.
 */
export function splitSSELines(block: string): string[] {
  return block.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

/**
 * Extract the SSE `data` field from a single event block's lines.
 *
 * Per the SSE spec a single event may carry MULTIPLE `data:` lines; the field
 * value is every data line's content joined with "\n". Collecting only the
 * first `data:` line (e.g. via `.find`) corrupts payloads that a server split
 * across lines. Callers MUST pass lines produced by {@link splitSSELines} so
 * any trailing `\r` is already stripped. Returns the joined payload (with the
 * leading "data:" prefix and one optional leading space stripped per line), or
 * `undefined` when the block contains no `data:` line.
 */
export function extractSSEData(lines: string[]): string | undefined {
  const dataParts: string[] = [];
  for (const line of lines) {
    if (!line.startsWith("data:")) continue;
    // Strip "data:" then a single optional leading space, per the SSE spec.
    let part = line.slice(5);
    if (part.startsWith(" ")) part = part.slice(1);
    dataParts.push(part);
  }
  if (dataParts.length === 0) return undefined;
  return dataParts.join("\n");
}

// ---------------------------------------------------------------------------
// 1. OpenAI SSE
// ---------------------------------------------------------------------------

/**
 * Collapse OpenAI Chat Completions SSE stream into a single response.
 *
 * Format:
 *   data: {"id":"chatcmpl-123","choices":[{"delta":{"content":"Hello"}}]}\n\n
 *   data: [DONE]\n\n
 *
 * Public. An OpenAI Responses `namespace` and custom tool calls are dropped,
 * so for uncited input the result is unchanged from 1.44.0. For a cited
 * Responses turn the result also has ordered `blocks` whose text blocks carry
 * `annotations` (and `continuesMessage`). The recorder uses
 * {@link collapseOpenAISSEWithResponsesTools}.
 */
export function collapseOpenAISSE(rawBody: string): CollapseResult {
  return withoutFinishReason(
    withoutResponsesToolFields(collapseOpenAISSEWithResponsesTools(rawBody)),
  );
}

/** The result of the exported collapse functions, which do not report a `finishReason`. */
function withoutFinishReason(collapsed: CollapseResult): CollapseResult {
  if (collapsed.finishReason === undefined) return collapsed;
  const result: CollapseResult = { ...collapsed };
  delete result.finishReason;
  return result;
}

/**
 * A collapse result as 1.44.0 returned and recorded it: no `namespace` on a
 * function call or `toolCall` block, and no custom tool calls.
 */
export function withoutResponsesToolFields(collapsed: CollapseResult): CollapseResult {
  if (
    collapsed.customToolCalls === undefined &&
    collapsed.responsesBlocks === undefined &&
    !collapsed.toolCalls?.some((tc) => tc.namespace !== undefined) &&
    !collapsed.blocks?.some((block) => block.type !== "text" && block.namespace !== undefined)
  ) {
    return collapsed;
  }
  const result: CollapseResult = { ...collapsed };
  delete result.customToolCalls;
  delete result.responsesBlocks;
  if (result.toolCalls) {
    result.toolCalls = result.toolCalls.map((tc) => {
      if (tc.namespace === undefined) return tc;
      const copy = { ...tc };
      delete copy.namespace;
      return copy;
    });
  }
  if (result.blocks) {
    result.blocks = result.blocks.map((block) => {
      if (block.type === "text" || block.namespace === undefined) return block;
      const copy = { ...block };
      delete copy.namespace;
      return copy;
    });
  }
  return result;
}

/**
 * @internal {@link collapseOpenAISSE} keeping an OpenAI Responses `namespace`
 * and custom tool calls, for the recorder with `responsesTools: "extended"`.
 * `inputTruncated` says whether the source of `rawBody` is larger than the
 * collapse limit (by default, `rawBody` itself); only then is the stream cut
 * to the limit and the result marked `truncated`.
 */
export function collapseOpenAISSEWithResponsesTools(
  rawBody: string,
  inputTruncated = isCollapseInputTruncated(rawBody),
): CollapseResult {
  const body = inputTruncated ? guardCollapseBody(rawBody) : rawBody;
  const citations = new CitationRecording("responses");
  const lines = splitSSEEvents(body);
  let content = "";
  let transcript = "";
  let transcriptSeen = false;
  let transcriptLanguages: Array<{ code: string }> | undefined;
  let transcriptUsage: Record<string, unknown> | undefined;
  let reasoning = "";
  const webSearchQueries: string[] = [];
  // Responses `image_generation_call` pictures, in output order.
  const files: FixtureGeneratedFile[] = [];
  // Provider-reported usage from the stream's final usage frame (#368).
  let usage: Record<string, unknown> | undefined;
  let finishReason: "length" | undefined;
  let droppedChunks = 0;
  let firstDroppedSample: string | undefined;
  let harmonyUnparsed = false;
  let harmonyNote: string | undefined;
  const toolCallMap = new Map<number, ToolCallAcc>();
  // Fallback keying for deltas that OMIT `index`. Without this, every
  // index-less delta collapses under one `undefined`/NaN key, merging distinct
  // tool calls and corrupting arguments. Index-less fragments that share an
  // `id` correlate via `idKeyMap`; otherwise each gets a fresh synthetic key
  // assigned from a counter kept above any real index so sort order is stable.
  // The 1_000_000 sentinel assumes real provider tool-call indices stay below
  // it (they are small per-stream counters), so synthetic keys never collide.
  let nextSyntheticIndex = 1_000_000;
  const idKeyMap = new Map<string, number>();
  // The key of the most-recently-opened tool call (real, id-correlated, or
  // synthetic). A delta that omits BOTH `index` and `id` carries no identity of
  // its own; without a fallback each such fragment would mint a fresh synthetic
  // key, splitting one call's arguments streamed across multiple bare deltas
  // into separate tool-call entries with no drop/truncation signal. Correlate
  // it to the last-open call instead (real OpenAI always streams `index`, so
  // this only affects the degenerate index-and-id-less case).
  let lastToolCallKey: number | undefined;
  // Cross-channel order atoms (#274), in stream arrival order. A toolCall atom
  // references the same accumulator object stored in toolCallMap, so later arg
  // deltas mutate the block in place.
  const orderAtoms: OrderAtom[] = [];

  for (const line of lines) {
    const data = extractSSEData(splitSSELines(line));
    if (data === undefined) continue;

    const payload = data.trim();
    if (payload === "[DONE]") continue;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payload) as Record<string, unknown>;
    } catch (err) {
      droppedChunks++;
      if (droppedChunks === 1) {
        const msg = err instanceof Error ? err.message : "unknown";
        firstDroppedSample = `parse failed (${msg}): ${surrogateSafeSlice(payload, 200)}`;
      }
      continue;
    }

    citations.responsesEvent(parsed);
    finishReason = captureFinishReason(parsed, finishReason);

    // Responses API reasoning events
    if (parsed.type === "transcript.text.delta" && typeof parsed.delta === "string") {
      transcript += parsed.delta;
      transcriptSeen = true;
      continue;
    }
    if (parsed.type === "transcript.text.done" && typeof parsed.text === "string") {
      transcript = parsed.text;
      transcriptSeen = true;
      if (Array.isArray(parsed.languages)) {
        transcriptLanguages = parsed.languages
          .filter(
            (language): language is Record<string, unknown> =>
              typeof language === "object" &&
              language !== null &&
              typeof language.code === "string",
          )
          .map((language) => ({ code: language.code as string }));
      }
      // Only capture a real usage OBJECT. `typeof === "object"` alone admits an
      // array (a type lie once cast to Record) and an empty `{}` (meaningless);
      // guard against both, exactly like any chat usage capture would.
      transcriptUsage = captureUsage({
        provider: "openai",
        contentType: "text/event-stream",
        operation: "transcription",
        family: "transcription",
        stage: "stream",
        previous: transcriptUsage,
        observation: parsed,
      });
      continue;
    }
    if (
      parsed.type === "response.reasoning_summary_text.delta" &&
      typeof parsed.delta === "string"
    ) {
      reasoning += parsed.delta;
      continue;
    }

    // Responses API web search + function-call completion events
    if (parsed.type === "response.output_item.done") {
      const item = parsed.item as Record<string, unknown> | undefined;
      const generated = responsesGeneratedFile(item);
      if (generated) {
        files.push(generated);
        continue;
      }
      if (item?.type === "web_search_call") {
        const action = item.action as Record<string, unknown> | undefined;
        if (action && typeof action.query === "string") {
          webSearchQueries.push(action.query);
          continue;
        }
      }
      if (item?.type === "function_call" && typeof parsed.output_index === "number") {
        // Finalize the accumulated tool call. Fill id/name/namespace when the
        // opening `.added` event lacked them, and adopt the full `arguments`
        // ONLY when the delta stream produced none — never re-append, since the
        // deltas already carry the complete string.
        const entry = toolCallMap.get(parsed.output_index);
        if (entry) {
          if (entry.kind === "function") {
            if (!entry.id && typeof item.call_id === "string") entry.id = item.call_id;
            if (!entry.name && typeof item.name === "string") entry.name = item.name;
            if (!entry.namespace) entry.namespace = responsesNamespace(item);
            if (entry.arguments === "" && typeof item.arguments === "string") {
              entry.arguments = item.arguments;
            }
          }
        } else {
          const created: ToolCallAcc = {
            kind: "function",
            id: typeof item.call_id === "string" ? item.call_id : "",
            name: typeof item.name === "string" ? item.name : "",
            arguments: typeof item.arguments === "string" ? item.arguments : "",
            namespace: responsesNamespace(item),
          };
          toolCallMap.set(parsed.output_index, created);
          orderAtoms.push({ kind: "toolCall", ref: created });
        }
        continue;
      }
      if (item?.type === "custom_tool_call" && typeof parsed.output_index === "number") {
        // Same rules as a function call, for the free-text `input`.
        const entry = toolCallMap.get(parsed.output_index);
        if (entry) {
          if (entry.kind === "custom") {
            if (!entry.id && typeof item.call_id === "string") entry.id = item.call_id;
            if (!entry.name && typeof item.name === "string") entry.name = item.name;
            if (!entry.namespace) entry.namespace = responsesNamespace(item);
            if (entry.input === "" && typeof item.input === "string") entry.input = item.input;
          }
        } else {
          const created: ToolCallAcc = {
            kind: "custom",
            id: typeof item.call_id === "string" ? item.call_id : "",
            name: typeof item.name === "string" ? item.name : "",
            input: typeof item.input === "string" ? item.input : "",
            namespace: responsesNamespace(item),
          };
          toolCallMap.set(parsed.output_index, created);
          orderAtoms.push({ kind: "customToolCall", ref: created });
        }
        continue;
      }
    }

    // Responses API function-call streaming events. A tool call arrives as
    // `response.output_item.added` (a `function_call` item) → one or more
    // `response.function_call_arguments.delta` → `response.function_call_arguments.done`
    // (plus the closing `response.output_item.done` handled above). Mirror the
    // Chat-Completions tool-call accumulation below so a tool-call-only turn
    // collapses to `toolCalls` instead of being silently dropped by the
    // `response.*` catch-all. Key by `output_index` (present on every one of
    // these events); its integer space is disjoint from the Chat-Completions
    // `tool_calls[].index` space because a single stream is never both shapes.
    if (parsed.type === "response.output_item.added") {
      const item = parsed.item as Record<string, unknown> | undefined;
      if (item?.type === "function_call" && typeof parsed.output_index === "number") {
        if (!toolCallMap.has(parsed.output_index)) {
          const created: ToolCallAcc = {
            kind: "function",
            // The Responses API `call_id` is what a tool result references, so
            // capture THAT (not the internal `fc_…` item id) as the tool-call
            // id — matching what the replay path treats as `toolCall.id`.
            id: typeof item.call_id === "string" ? item.call_id : "",
            name: typeof item.name === "string" ? item.name : "",
            arguments: "",
            namespace: responsesNamespace(item),
          };
          toolCallMap.set(parsed.output_index, created);
          orderAtoms.push({ kind: "toolCall", ref: created });
        }
        continue;
      }
      // A custom (freeform) tool call: `output_item.added` (custom_tool_call)
      // → `custom_tool_call_input.delta`* → `custom_tool_call_input.done` →
      // `output_item.done`. It shares the function calls' `output_index` space.
      if (item?.type === "custom_tool_call" && typeof parsed.output_index === "number") {
        if (!toolCallMap.has(parsed.output_index)) {
          const created: ToolCallAcc = {
            kind: "custom",
            id: typeof item.call_id === "string" ? item.call_id : "",
            name: typeof item.name === "string" ? item.name : "",
            input: "",
            namespace: responsesNamespace(item),
          };
          toolCallMap.set(parsed.output_index, created);
          orderAtoms.push({ kind: "customToolCall", ref: created });
        }
        continue;
      }
    }
    if (
      parsed.type === "response.custom_tool_call_input.delta" &&
      typeof parsed.delta === "string" &&
      typeof parsed.output_index === "number"
    ) {
      let entry = toolCallMap.get(parsed.output_index);
      if (!entry) {
        entry = { kind: "custom", id: "", name: "", input: "" };
        toolCallMap.set(parsed.output_index, entry);
        orderAtoms.push({ kind: "customToolCall", ref: entry });
      }
      if (entry.kind === "custom") {
        entry.input += parsed.delta;
      }
      continue;
    }
    if (
      parsed.type === "response.custom_tool_call_input.done" &&
      typeof parsed.output_index === "number"
    ) {
      // Adopt the full `input` only when the deltas produced none.
      const entry = toolCallMap.get(parsed.output_index);
      if (entry) {
        if (entry.kind === "custom" && entry.input === "" && typeof parsed.input === "string") {
          entry.input = parsed.input;
        }
      } else if (typeof parsed.input === "string") {
        const created: ToolCallAcc = { kind: "custom", id: "", name: "", input: parsed.input };
        toolCallMap.set(parsed.output_index, created);
        orderAtoms.push({ kind: "customToolCall", ref: created });
      }
      continue;
    }
    if (
      parsed.type === "response.function_call_arguments.delta" &&
      typeof parsed.delta === "string" &&
      typeof parsed.output_index === "number"
    ) {
      let entry = toolCallMap.get(parsed.output_index);
      if (!entry) {
        entry = { kind: "function", id: "", name: "", arguments: "" };
        toolCallMap.set(parsed.output_index, entry);
        orderAtoms.push({ kind: "toolCall", ref: entry });
      }
      if (entry.kind === "function") entry.arguments += parsed.delta;
      continue;
    }
    if (
      parsed.type === "response.function_call_arguments.done" &&
      typeof parsed.output_index === "number"
    ) {
      // The `.done` event repeats the fully-assembled `arguments`; adopt it only
      // when the deltas produced nothing (a delta-less stream) so we never
      // double-append.
      const entry = toolCallMap.get(parsed.output_index);
      if (entry) {
        if (
          entry.kind === "function" &&
          entry.arguments === "" &&
          typeof parsed.arguments === "string"
        ) {
          entry.arguments = parsed.arguments;
        }
      } else if (typeof parsed.arguments === "string") {
        const created: ToolCallAcc = {
          kind: "function",
          id: "",
          name: "",
          arguments: parsed.arguments,
        };
        toolCallMap.set(parsed.output_index, created);
        orderAtoms.push({ kind: "toolCall", ref: created });
      }
      continue;
    }

    // Responses API text content events
    if (parsed.type === "response.output_text.delta" && typeof parsed.delta === "string") {
      content += parsed.delta;
      citations.text(citations.responsesKey(parsed), parsed.delta.length);
      if (parsed.delta.length > 0) {
        orderAtoms.push({ kind: "text", text: parsed.delta });
      }
      continue;
    }

    // A Responses stream reports usage once, on its terminal event's
    // `response.usage` (with the cache-read and reasoning breakdowns), so
    // the recorded fixture keeps it exactly as the non-streamed body does.
    if (
      (parsed.type === "response.completed" ||
        parsed.type === "response.incomplete" ||
        parsed.type === "response.failed") &&
      typeof parsed.response === "object" &&
      parsed.response !== null
    ) {
      usage = captureUsage({
        provider: "openai",
        contentType: "text/event-stream",
        operation: "responses",
        family: "openai",
        stage: "stream",
        previous: usage,
        observation: parsed.response,
      });
      continue;
    }

    // Skip other Responses API structural events
    if (typeof parsed.type === "string" && parsed.type.startsWith("response.")) {
      continue;
    }

    // Final usage frame (#368). OpenAI-compatible providers close an
    // include_usage stream with a `chat.completion.chunk` carrying EMPTY
    // `choices` and a populated `usage` — the only frame with the real token
    // counts, and on OpenRouter the only one with `cost`. Capture it BEFORE the
    // empty-`choices` guard below, which would otherwise skip the frame
    // entirely. Some providers also attach `usage` to the finish chunk (non-empty
    // choices), so this runs for every chat chunk, last-NON-EMPTY-usage-wins:
    // a trailing bare `usage: {}` frame must not clobber a good capture (#369).
    usage = captureUsage({
      provider: "openai",
      contentType: "text/event-stream",
      operation: "chat",
      family: "openai",
      stage: "stream",
      previous: usage,
      observation: parsed,
    });

    const choices = parsed.choices as Array<Record<string, unknown>> | undefined;
    if (!choices || choices.length === 0) continue;

    const delta = choices[0].delta as Record<string, unknown> | undefined;
    if (!delta) continue;

    // Reasoning text. DeepSeek-style streams use `reasoning_content`; OpenRouter
    // streams `reasoning` (mirrored in `reasoning_details`). A delta may carry
    // both with the same text, so take ONE source per delta to avoid
    // double-counting: `reasoning_content` when it is a string, else `reasoning`.
    if (typeof delta.reasoning_content === "string") {
      reasoning += delta.reasoning_content;
    } else if (typeof delta.reasoning === "string") {
      reasoning += delta.reasoning;
    }

    // Text content
    if (typeof delta.content === "string") {
      content += delta.content;
      // Chat Completions text carries no native citations; it is keyed only so
      // the citation recording sees all of `content`.
      citations.text("chat", delta.content.length);
      if (delta.content.length > 0) {
        orderAtoms.push({ kind: "text", text: delta.content });
      }
    }

    // Tool calls
    const toolCalls = delta.tool_calls as Array<Record<string, unknown>> | undefined;
    if (toolCalls) {
      for (const tc of toolCalls) {
        const fn = tc.function as Record<string, unknown> | undefined;
        const rawId = typeof tc.id === "string" ? tc.id : undefined;

        // Resolve a stable map key. Prefer the streamed `index`; when it is
        // absent, correlate by `id` if present, else mint a fresh synthetic
        // key so distinct index-less calls never merge.
        let index: number;
        if (typeof tc.index === "number") {
          index = tc.index;
        } else if (rawId !== undefined) {
          const existing = idKeyMap.get(rawId);
          if (existing !== undefined) {
            index = existing;
          } else {
            index = nextSyntheticIndex++;
            idKeyMap.set(rawId, index);
          }
        } else if (lastToolCallKey !== undefined) {
          // No `index` AND no `id`: correlate to the last-open tool call so a
          // call's arguments streamed across multiple bare deltas concatenate
          // into one entry instead of fragmenting under fresh synthetic keys.
          index = lastToolCallKey;
        } else {
          index = nextSyntheticIndex++;
        }
        // Remember this key so a following index-and-id-less delta correlates
        // to whichever call most recently opened.
        lastToolCallKey = index;

        if (!toolCallMap.has(index)) {
          const created: ToolCallAcc = {
            kind: "function",
            id: rawId ?? "",
            name: (fn?.name as string) ?? "",
            arguments: "",
          };
          toolCallMap.set(index, created);
          // Record the tool atom at the position its FIRST delta arrived; it
          // references `created` so later name/arg deltas fill it in place.
          orderAtoms.push({ kind: "toolCall", ref: created });
        }

        const entry = toolCallMap.get(index)!;
        if (fn?.name && typeof fn.name === "string" && !entry.name) {
          entry.name = fn.name;
        }
        if (tc.id && typeof tc.id === "string" && !entry.id) {
          entry.id = tc.id;
        }
        if (entry.kind === "function" && fn?.arguments && typeof fn.arguments === "string") {
          entry.arguments += fn.arguments;
        }
      }
    }
  }

  // Open-weight gpt-oss models (Ollama / vLLM / OpenRouter) stream tool calls
  // as raw harmony channel tokens inside delta.content rather than structured
  // delta.tool_calls. Harmony parsing is FALLBACK-ONLY: attempt it ONLY when
  // there are NO structured delta.tool_calls. If structured tool calls exist,
  // any harmony-looking content is prose — never merged (no phantom tool call),
  // never stamped as truncated/dropped. When harmony IS the only source, a
  // successful parse routes channels (content/reasoning/toolCalls); a failure
  // preserves content VERBATIM and surfaces the distinct `harmonyUnparsed`
  // signal (NOT droppedChunks/truncated — the bytes are not lost).
  const harmonyToolCalls: ToolCall[] = [];
  // The streamed text, kept for the citation recording when harmony parsing
  // replaces `content`.
  let harmonyRaw: string | undefined;
  // Custom tool calls do not count as structured calls here, as before they
  // were collapsed at all.
  const hasFunctionCalls = Array.from(toolCallMap.values()).some((tc) => tc.kind === "function");
  if (!hasFunctionCalls && isHarmonyContent(content)) {
    const parsed = parseHarmonyContent(content);
    if (parsed.failed) {
      harmonyUnparsed = true;
      harmonyNote = `harmony tokens present but unparseable; content preserved verbatim: ${surrogateSafeSlice(content, 200)}`;
    } else {
      harmonyRaw = content;
      content = parsed.content;
      if (parsed.reasoning) {
        reasoning += parsed.reasoning;
      }
      harmonyToolCalls.push(...parsed.toolCalls);
    }
  }

  // OpenAI Responses custom tool calls ride in their own fields, so
  // `toolCalls` and `blocks` describe exactly what earlier releases recorded
  // (function calls and text). `responsesBlocks` keeps the full order when the
  // flat fields cannot: a custom call interleaved with text, or placed before
  // a function call.
  const sortedEntries = Array.from(toolCallMap.entries()).sort(([a], [b]) => a - b);
  const customEntries = sortedEntries.flatMap(([, tc]) => (tc.kind === "custom" ? [tc] : []));
  const functionEntries = sortedEntries.flatMap(([, tc]) => (tc.kind === "function" ? [tc] : []));
  let customFields: Pick<CollapseResult, "customToolCalls" | "responsesBlocks"> = {};
  if (customEntries.length > 0) {
    const firstCustomAtom = orderAtoms.findIndex((a) => a.kind === "customToolCall");
    const customBeforeFunction = orderAtoms.some(
      (a, i) => a.kind === "toolCall" && i > firstCustomAtom,
    );
    const responsesBlocks = orderedBlocksFrom(orderAtoms, customBeforeFunction);
    customFields = {
      customToolCalls: responsesBlocks
        ? orderAtoms.flatMap((a) => (a.kind === "customToolCall" ? [toCustomToolCall(a.ref)] : []))
        : customEntries.map(toCustomToolCall),
      ...(responsesBlocks ? { responsesBlocks } : {}),
    };
  }

  if (functionEntries.length > 0 || harmonyToolCalls.length > 0) {
    const blocks = buildOrderedBlocks(orderAtoms);
    // When the stream is interleaved we persist ordered `blocks`; the flat
    // `toolCalls` MUST then describe the same calls in the same order so the two
    // representations never disagree (#274). The toolCall atoms reference the
    // same accumulator objects as `toolCallMap`, so derive the flat list from
    // those atoms (stream-arrival order, matching blocks) when blocks exist;
    // otherwise keep the legacy index-sorted order for byte-identical fixtures.
    // `namespace` is kept on a Responses function call.
    const orderedToolCalls = orderAtoms.flatMap((a) =>
      a.kind === "toolCall" ? [toFunctionToolCall(a.ref)] : [],
    );
    const indexSortedToolCalls = functionEntries.map(toFunctionToolCall);
    return citations.attach(
      {
        ...(transcriptSeen
          ? {
              transcription: {
                text: transcript,
                ...(transcriptLanguages ? { languages: transcriptLanguages } : {}),
                ...(transcriptUsage ? { usage: transcriptUsage } : {}),
              },
            }
          : {}),
        ...(blocks ? { blocks } : {}),
        ...(content ? { content } : {}),
        // Fallback-only: harmonyToolCalls are populated ONLY in the
        // no-structured-calls branch, so this is never a merge of both sources.
        toolCalls: [...(blocks ? orderedToolCalls : indexSortedToolCalls), ...harmonyToolCalls],
        ...customFields,
        ...(files.length > 0 ? { files } : {}),
        // Reasoning is preserved alongside tool calls for ALL structured streams
        // (DeepSeek/OpenRouter reasoning_content, harmony analysis channel), at
        // parity with every other collapser and the non-streaming path.
        ...(reasoning ? { reasoning } : {}),
        // webSearches parity with the text-only return branch.
        ...(webSearchQueries.length > 0 ? { webSearches: webSearchQueries } : {}),
        // Provider-reported usage parity with the text-only return branch (#368).
        ...(usage ? { usage } : {}),
        ...(finishReason ? { finishReason } : {}),
        ...(droppedChunks > 0 ? { droppedChunks } : {}),
        ...(firstDroppedSample ? { firstDroppedSample } : {}),
        ...(harmonyUnparsed ? { harmonyUnparsed: true } : {}),
        ...(harmonyNote ? { harmonyNote } : {}),
        ...(inputTruncated ? { truncated: true } : {}),
      },
      harmonyRaw,
    );
  }

  return citations.attach(
    {
      ...(transcriptSeen
        ? {
            transcription: {
              text: transcript,
              ...(transcriptLanguages ? { languages: transcriptLanguages } : {}),
              ...(transcriptUsage ? { usage: transcriptUsage } : {}),
            },
          }
        : {}),
      content,
      ...customFields,
      ...(files.length > 0 ? { files } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(webSearchQueries.length > 0 ? { webSearches: webSearchQueries } : {}),
      ...(usage ? { usage } : {}),
      ...(finishReason ? { finishReason } : {}),
      ...(droppedChunks > 0 ? { droppedChunks } : {}),
      ...(firstDroppedSample ? { firstDroppedSample } : {}),
      ...(harmonyUnparsed ? { harmonyUnparsed: true } : {}),
      ...(harmonyNote ? { harmonyNote } : {}),
      ...(inputTruncated ? { truncated: true } : {}),
    },
    harmonyRaw,
  );
}

/**
 * @internal An OpenAI Responses JSON body collapsed as the stream of the same
 * turn: each `output` item becomes the events that stream it (message text
 * parts with their annotations, reasoning summaries, function, custom and web
 * search calls), read by {@link collapseOpenAISSEWithResponsesTools}, plus the
 * body's sanitized `usage`. The
 * recorder uses it for a cited Responses JSON turn, so the JSON and the stream
 * recording of one turn are made by one collapse. The collapse limit applies
 * to the body itself, not to the events made from it, so a complete body
 * under the limit is never marked `truncated`.
 */
export function collapseResponsesJSON(body: Record<string, unknown>): CollapseResult {
  const events: Record<string, unknown>[] = [];
  const output = Array.isArray(body.output) ? body.output : [];
  output.forEach((raw, output_index) => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return;
    const item = raw as Record<string, unknown>;
    if (isResponsesMessage(item)) {
      events.push({ type: "response.output_item.added", output_index, item: { type: "message" } });
      const parts = Array.isArray(item.content) ? item.content : [];
      parts.forEach((part, content_index) => {
        const value = part as Record<string, unknown> | null;
        if (value?.type !== "output_text" || typeof value.text !== "string") return;
        // The part's text is streamed once, by its delta; its done event
        // carries only its annotations.
        const { text, ...done } = value;
        events.push(
          { type: "response.output_text.delta", output_index, content_index, delta: text },
          { type: "response.content_part.done", output_index, content_index, part: done },
        );
      });
    } else if (item.type === "reasoning") {
      const summary = Array.isArray(item.summary) ? item.summary : [];
      for (const part of summary as (Record<string, unknown> | null)[]) {
        if (part?.type === "summary_text" && typeof part.text === "string") {
          events.push({ type: "response.reasoning_summary_text.delta", delta: part.text });
        }
      }
      events.push({ type: "response.output_item.done", output_index, item });
    } else {
      events.push({ type: "response.output_item.done", output_index, item });
    }
  });
  const collapsed = collapseOpenAISSEWithResponsesTools(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    JSON.stringify(body).length > effectiveCollapseStringLimit(),
  );
  // The body's own usage, sanitized as a final usage.
  const usage = captureUsage({ family: "final", stage: "final", observation: body.usage });
  return usage ? { ...collapsed, usage } : collapsed;
}

// ---------------------------------------------------------------------------
// 2. Anthropic SSE
// ---------------------------------------------------------------------------

/**
 * Collapse Anthropic Claude Messages SSE stream into a single response.
 * Captures start usage and numeric delta updates; null keeps the start value.
 * Cache TTL objects are captured from message_start, alongside flat counts.
 *
 * Format:
 *   event: message_start\ndata: {...}\n\n
 *   event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"Hello"}}\n\n
 *
 * For uncited input the result is unchanged from 1.44.0. For a cited turn it
 * also has `blocks`, in the uncited result's order, whose text blocks carry
 * `citations`.
 */
export function collapseAnthropicSSE(rawBody: string): CollapseResult {
  return withoutFinishReason(collapseAnthropicSSEWithFinishReason(rawBody));
}

/** @internal {@link collapseAnthropicSSE} keeping `finishReason`, for the recorder. */
export function collapseAnthropicSSEWithFinishReason(rawBody: string): CollapseResult {
  const inputTruncated = isCollapseInputTruncated(rawBody);
  const body = guardCollapseBody(rawBody);
  const citations = new CitationRecording("anthropic");
  const blocks = splitSSEEvents(body);
  let usage: Record<string, unknown> | undefined;
  let finishReason: "length" | undefined;
  let content = "";
  let reasoning = "";
  // Real cryptographic signature captured from a `signature_delta`; stays
  // undefined when the stream carried none (e.g. aimock's own placeholder turns
  // or non-thinking turns). Carried so a recorded real-provider thinking turn
  // can replay its ACTUAL signature instead of aimock's placeholder.
  let reasoningSignature: string | undefined;
  // Opaque `data` payloads of any `redacted_thinking` content blocks, in stream
  // order. Stays empty when none present. Carried so a recorded redacted-thinking
  // turn round-trips its encrypted reasoning faithfully on replay.
  const redactedThinking: string[] = [];
  let droppedChunks = 0;
  let firstDroppedSample: string | undefined;
  const toolCallMap = new Map<number, { id: string; name: string; arguments: string }>();
  // Fallback keying for content blocks that OMIT `index` (mirrors the OpenAI /
  // Cohere / Bedrock guards). Without it, every index-less block collapses
  // under one `undefined` key, merging distinct tool_use blocks. Index-less
  // starts mint a fresh synthetic key (kept above any real index so sort order
  // is stable). Despite its name, `lastSyntheticIndex` tracks whichever
  // tool_use start most recently opened REGARDLESS of whether its index was
  // real or synthetic (it is set on every tool_use start; thinking /
  // redacted_thinking starts do not touch it), so an index-less delta
  // correlates to the most-recent tool_use start — not just to the last
  // synthetic one. The 1_000_000 sentinel assumes real provider indices stay
  // below it.
  let nextSyntheticIndex = 1_000_000;
  let lastSyntheticIndex: number | undefined;
  // Cross-channel order atoms (#274), in stream arrival order.
  const orderAtoms: OrderAtom[] = [];
  // Server tool blocks (`server_tool_use`, whose input streams in `input_json_delta`s like a
  // tool_use's, and the `tool_search_tool_result` that answers it, which arrives whole), in
  // arrival order, so a recorded tool search replays as the fixture's `toolSearches`.
  const serverBlocks: Record<string, unknown>[] = [];
  const serverToolInputs = new Map<number, { block: Record<string, unknown>; json: string }>();

  for (const block of blocks) {
    const lines = splitSSELines(block);
    const eventLine = lines.find((l) => l.startsWith("event:"));
    const data = extractSSEData(lines);
    if (data === undefined) continue;

    const eventType = eventLine ? eventLine.slice(6).trim() : "";
    const payload = data.trim();

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payload) as Record<string, unknown>;
    } catch (err) {
      droppedChunks++;
      if (droppedChunks === 1) {
        const msg = err instanceof Error ? err.message : "unknown";
        firstDroppedSample = `parse failed (${msg}): ${surrogateSafeSlice(payload, 200)}`;
      }
      continue;
    }

    const isObjectFrame = typeof parsed === "object" && parsed !== null;
    if (
      isObjectFrame &&
      eventType === "content_block_start" &&
      typeof parsed.content_block === "object" &&
      parsed.content_block !== null
    ) {
      const started = parsed.content_block as Record<string, unknown>;
      if (started.type === "server_tool_use" && typeof parsed.index === "number") {
        const serverBlock = { ...started };
        serverBlocks.push(serverBlock);
        serverToolInputs.set(parsed.index, { block: serverBlock, json: "" });
      } else if (started.type === "tool_search_tool_result") {
        serverBlocks.push(started);
      }
    }
    if (isObjectFrame && eventType === "content_block_delta" && typeof parsed.index === "number") {
      const serverInput = serverToolInputs.get(parsed.index);
      const delta = parsed.delta as Record<string, unknown> | undefined;
      if (serverInput && delta?.type === "input_json_delta") {
        if (typeof delta.partial_json === "string") serverInput.json += delta.partial_json;
        continue;
      }
    }

    finishReason = captureFinishReason(parsed, finishReason);
    usage = captureUsage({
      provider: "anthropic",
      contentType: "text/event-stream",
      operation: "chat",
      family: "anthropic",
      stage: "stream",
      previous: usage,
      observation: parsed,
    });
    // The citation recording reads the same event types as the code below
    // (only a frame with an `event:` line), and keys the text this collapse
    // appends to `content` to its content block.
    const citationKey =
      parsed !== null && typeof parsed === "object"
        ? citations.anthropicEvent(eventType, parsed)
        : undefined;

    if (eventType === "content_block_start") {
      const contentBlock = parsed.content_block as Record<string, unknown> | undefined;
      // A `redacted_thinking` block carries its encrypted reasoning in an opaque
      // `data` string on the start event (no deltas follow). Capture it so the
      // recorded turn can replay the redacted block faithfully
      // (see capturedRedactedData for the non-empty rule).
      const redactedData = capturedRedactedData(contentBlock);
      if (redactedData !== undefined) {
        redactedThinking.push(redactedData);
      }
      if (contentBlock?.type === "tool_use") {
        // Prefer the streamed `index`; when absent, mint a fresh synthetic key
        // so distinct index-less tool_use blocks never merge.
        let index: number;
        if (typeof parsed.index === "number") {
          index = parsed.index;
        } else {
          index = nextSyntheticIndex++;
        }
        lastSyntheticIndex = index;
        const created = {
          id: (contentBlock.id as string) ?? "",
          name: (contentBlock.name as string) ?? "",
          arguments: "",
        };
        toolCallMap.set(index, created);
        // Record the tool atom at the position the tool_use block opened; it
        // references `created` so later input_json_delta fragments fill it in.
        orderAtoms.push({ kind: "toolCall", ref: created });
      }
    }

    if (eventType === "content_block_delta") {
      const delta = parsed.delta as Record<string, unknown> | undefined;
      if (!delta) continue;

      if (delta.type === "text_delta" && typeof delta.text === "string") {
        content += delta.text;
        if (citationKey !== undefined) citations.text(citationKey, delta.text.length);
        if (delta.text.length > 0) {
          orderAtoms.push({ kind: "text", text: delta.text });
        }
      }

      if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
        reasoning += delta.thinking;
      }

      // The real cryptographic signature arrives via a trailing
      // `signature_delta` (the `content_block_start` carried ""). Capture the
      // last one seen so a recorded thinking turn replays its actual signature.
      // Last-signature-wins: a turn with MULTIPLE thinking blocks overwrites this
      // on each block, so the merged `reasoning` string ends up bound only to the
      // FINAL block's signature — per-block signatures are not preserved.
      if (delta.type === "signature_delta" && typeof delta.signature === "string") {
        reasoningSignature = delta.signature;
      }

      if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        // Use the streamed `index` when present; otherwise correlate to the
        // most recent tool_use start (mirrors the start-side fallback).
        const index = typeof parsed.index === "number" ? parsed.index : lastSyntheticIndex;
        // A delta that cannot correlate to any known start (no streamed index
        // AND no prior start, or a stale index with no entry) would otherwise
        // silently lose its args. Account for it as a dropped chunk instead of
        // vanishing (mirrors the Cohere uncorrelated-delta path).
        const entry = index !== undefined ? toolCallMap.get(index) : undefined;
        if (entry) {
          entry.arguments += delta.partial_json;
        } else {
          droppedChunks++;
          if (droppedChunks === 1) {
            firstDroppedSample = `input_json_delta with no correlating tool_use start: ${surrogateSafeSlice(
              payload,
              200,
            )}`;
          }
        }
      }
    }
  }

  for (const { block, json } of serverToolInputs.values()) {
    if (json === "") continue;
    try {
      block.input = JSON.parse(json) as unknown;
    } catch {
      droppedChunks++;
      if (droppedChunks === 1) {
        firstDroppedSample = `server_tool_use input is not JSON: ${surrogateSafeSlice(json, 200)}`;
      }
    }
  }
  const toolSearches = recordedToolSearches(serverBlocks);

  if (toolCallMap.size > 0) {
    const orderedBlocks = buildOrderedBlocks(orderAtoms);
    // When interleaved (`blocks` present) the flat `toolCalls` MUST match the
    // blocks' order/identity (#274). The toolCall atoms reference the same
    // accumulator objects as `toolCallMap`, so derive the flat list from those
    // atoms (stream-arrival order) when blocks exist; otherwise keep the legacy
    // index-sorted order for byte-identical fixtures.
    const orderedToolCalls = orderAtoms
      .filter(
        (a): a is { kind: "toolCall"; ref: { name: string; arguments: string; id?: string } } =>
          a.kind === "toolCall",
      )
      .map((a) => ({
        name: a.ref.name,
        arguments: normalizeToolArguments(a.ref.arguments),
        ...(a.ref.id ? { id: a.ref.id } : {}),
      }));
    const indexSortedToolCalls = Array.from(toolCallMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => ({
        name: tc.name,
        arguments: normalizeToolArguments(tc.arguments),
        ...(tc.id ? { id: tc.id } : {}),
      }));
    return citations.attach({
      ...(usage ? { usage } : {}),
      ...(finishReason ? { finishReason } : {}),
      ...(orderedBlocks ? { blocks: orderedBlocks } : {}),
      ...(content ? { content } : {}),
      toolCalls: orderedBlocks ? orderedToolCalls : indexSortedToolCalls,
      ...(reasoning ? { reasoning } : {}),
      ...(reasoningSignature ? { reasoningSignature } : {}),
      ...(redactedThinking.length > 0 ? { redactedThinking } : {}),
      ...(toolSearches.length > 0 ? { toolSearches } : {}),
      ...(droppedChunks > 0 ? { droppedChunks } : {}),
      ...(firstDroppedSample ? { firstDroppedSample } : {}),
      ...(inputTruncated ? { truncated: true } : {}),
    });
  }

  return citations.attach({
    ...(usage ? { usage } : {}),
    ...(finishReason ? { finishReason } : {}),
    content,
    ...(reasoning ? { reasoning } : {}),
    ...(reasoningSignature ? { reasoningSignature } : {}),
    ...(redactedThinking.length > 0 ? { redactedThinking } : {}),
    ...(droppedChunks > 0 ? { droppedChunks } : {}),
    ...(firstDroppedSample ? { firstDroppedSample } : {}),
    ...(inputTruncated ? { truncated: true } : {}),
  });
}

// ---------------------------------------------------------------------------
// 3. Gemini SSE
// ---------------------------------------------------------------------------

/**
 * Collapse Gemini SSE stream into a single response.
 *
 * Format (data-only, no event prefix, no [DONE]):
 *   data: {"candidates":[{"content":{"parts":[{"text":"Hello"}]}}]}\n\n
 */
/**
 * A Gemini part's generated file: an `inlineData` part whose `mimeType` is set
 * and is not audio (audio keeps its own `audio` fixture shape; a part with no
 * `mimeType` is audio, see the recorder). Undefined for any other part.
 */
export function geminiGeneratedFile(
  part: Record<string, unknown>,
): FixtureGeneratedFile | undefined {
  const inline = part.inlineData;
  if (inline === null || typeof inline !== "object") return undefined;
  const { mimeType, data } = inline as Record<string, unknown>;
  if (typeof mimeType !== "string" || mimeType.length === 0) return undefined;
  if (mimeType.toLowerCase().startsWith("audio/")) return undefined;
  if (typeof data !== "string" || data.length === 0) return undefined;
  return { mimeType, data };
}

/**
 * An OpenAI Responses `image_generation_call` item's picture, once completed
 * (`result` holds its base64 bytes). `output_format` names its type; the API
 * defaults to PNG.
 */
export function responsesGeneratedFile(
  item: Record<string, unknown> | undefined,
): FixtureGeneratedFile | undefined {
  if (item?.type !== "image_generation_call") return undefined;
  if (typeof item.result !== "string" || item.result.length === 0) return undefined;
  const format = typeof item.output_format === "string" ? item.output_format : "png";
  return { mimeType: `image/${format}`, data: item.result };
}

/** Collapse a Gemini `streamGenerateContent` SSE stream into a single response. */
export function collapseGeminiSSE(rawBody: string): CollapseResult {
  return withoutFinishReason(collapseGeminiSSEWithFinishReason(rawBody));
}

/** @internal {@link collapseGeminiSSE} keeping `finishReason`, for the recorder. */
export function collapseGeminiSSEWithFinishReason(rawBody: string): CollapseResult {
  const inputTruncated = isCollapseInputTruncated(rawBody);
  const body = guardCollapseBody(rawBody);
  const lines = splitSSEEvents(body);
  let usage: Record<string, unknown> | undefined;
  let finishReason: "length" | undefined;
  let content = "";
  let reasoning = "";
  let droppedChunks = 0;
  let firstDroppedSample: string | undefined;
  let audioB64 = "";
  let audioMimeType: string | undefined;
  const toolCalls: ToolCall[] = [];
  const files: FixtureGeneratedFile[] = [];
  // Cross-channel order atoms (#274), in stream arrival order.
  const orderAtoms: OrderAtom[] = [];

  for (const line of lines) {
    const data = extractSSEData(splitSSELines(line));
    if (data === undefined) continue;

    const payload = data.trim();

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payload) as Record<string, unknown>;
    } catch (err) {
      droppedChunks++;
      if (droppedChunks === 1) {
        const msg = err instanceof Error ? err.message : "unknown";
        firstDroppedSample = `parse failed (${msg}): ${surrogateSafeSlice(payload, 200)}`;
      }
      continue;
    }

    finishReason = captureFinishReason(parsed, finishReason);
    usage = captureUsage({
      provider: "gemini",
      contentType: "text/event-stream",
      operation: "chat",
      family: "gemini",
      stage: "stream",
      previous: usage,
      observation: parsed,
    });

    const candidates = parsed.candidates as Array<Record<string, unknown>> | undefined;
    if (!candidates || candidates.length === 0) continue;

    const candidateContent = candidates[0].content as Record<string, unknown> | undefined;
    if (!candidateContent) continue;

    const parts = candidateContent.parts as Array<Record<string, unknown>> | undefined;
    if (!parts || parts.length === 0) continue;

    for (const part of parts) {
      if (part.functionCall) {
        const fc = part.functionCall as Record<string, unknown>;
        const created: ToolCall = {
          name: String(fc.name ?? ""),
          // Default undefined/object args to a JSON object string (matches
          // collapseGeminiInteractionsSSE / Ollama). JSON.stringify(undefined)
          // would otherwise yield the VALUE undefined, violating the
          // ToolCall.arguments:string contract.
          arguments:
            typeof fc.args === "string" ? (fc.args as string) : JSON.stringify(fc.args ?? {}),
        };
        toolCalls.push(created);
        // Record the tool atom at the position this functionCall part arrived.
        orderAtoms.push({ kind: "toolCall", ref: created });
      } else if (
        part.inlineData &&
        typeof (part.inlineData as Record<string, unknown>).mimeType === "string" &&
        ((part.inlineData as Record<string, unknown>).mimeType as string).startsWith("audio/")
      ) {
        const inlineData = part.inlineData as Record<string, unknown>;
        if (!audioMimeType) {
          audioMimeType = inlineData.mimeType as string;
        }
        if (typeof inlineData.data === "string") {
          audioB64 += inlineData.data;
        }
      } else if (geminiGeneratedFile(part)) {
        files.push(geminiGeneratedFile(part) as FixtureGeneratedFile);
      } else if (typeof part.text === "string") {
        if (part.thought) {
          reasoning += part.text;
        } else {
          content += part.text;
          if (part.text.length > 0) {
            orderAtoms.push({ kind: "text", text: part.text });
          }
        }
      }
    }
  }

  // Normalize the flat tool calls' arguments identically to the block path so
  // the two representations never disagree (#274). The toolCall atoms reference
  // the same `created` objects pushed here, so blocks and flat describe the same
  // calls in the same order; this only reconciles empty/missing → "{}".
  const normalizedToolCalls = toolCalls.map((tc) => ({
    ...tc,
    arguments: normalizeToolArguments(tc.arguments),
  }));

  if (audioB64) {
    // Preserve any content / reasoning / tool calls accumulated in the same
    // stream — a Gemini turn can interleave audio with text and functionCall
    // parts, and the early return must not silently drop them.
    //
    // Deliberately do NOT build ordered `blocks` here (#274, R2-N2): the audio
    // collapse shape maps to AudioResponse, which has no `blocks` slot, and the
    // recorder's audio branch never persists `collapsed.blocks`. Producing block
    // ordering on this path would be silently produced-then-dropped, advertising
    // a field this result shape can't carry. Block ordering is built only on the
    // content+toolCalls path below, which can actually carry it.
    return {
      ...(usage ? { usage } : {}),
      audioB64,
      audioMimeType,
      ...(content ? { content } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(normalizedToolCalls.length > 0 ? { toolCalls: normalizedToolCalls } : {}),
      ...(droppedChunks > 0 ? { droppedChunks } : {}),
      ...(firstDroppedSample ? { firstDroppedSample } : {}),
      ...(inputTruncated ? { truncated: true } : {}),
    };
  }

  const filesSpread = files.length > 0 ? { files } : {};

  if (toolCalls.length > 0) {
    const blocks = buildOrderedBlocks(orderAtoms);
    return {
      ...(usage ? { usage } : {}),
      ...(finishReason ? { finishReason } : {}),
      ...(blocks ? { blocks } : {}),
      ...(content ? { content } : {}),
      toolCalls: normalizedToolCalls,
      ...filesSpread,
      ...(reasoning ? { reasoning } : {}),
      ...(droppedChunks > 0 ? { droppedChunks } : {}),
      ...(firstDroppedSample ? { firstDroppedSample } : {}),
      ...(inputTruncated ? { truncated: true } : {}),
    };
  }

  return {
    ...(usage ? { usage } : {}),
    ...(finishReason ? { finishReason } : {}),
    content,
    ...filesSpread,
    ...(reasoning ? { reasoning } : {}),
    ...(droppedChunks > 0 ? { droppedChunks } : {}),
    ...(firstDroppedSample ? { firstDroppedSample } : {}),
    ...(inputTruncated ? { truncated: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// 4. Ollama NDJSON
// ---------------------------------------------------------------------------

/**
 * Collapse Ollama NDJSON stream into a single response.
 *
 * /api/chat format:
 *   {"model":"llama3","message":{"role":"assistant","content":"Hello"},"done":false}\n
 *
 * /api/generate format:
 *   {"model":"llama3","response":"Hello","done":false}\n
 *
 * Open-weight gpt-oss served via Ollama streams harmony channel tokens inside
 * `message.content` (just like the OpenAI SSE path), so after accumulation the
 * content is run through the same fail-safe {@link parseHarmonyContent} gate to
 * capture structured tool calls / reasoning instead of leaking raw tokens.
 */
export function collapseOllamaNDJSON(rawBody: string): CollapseResult {
  const inputTruncated = isCollapseInputTruncated(rawBody);
  const body = guardCollapseBody(rawBody);
  const lines = body.split("\n").filter((l) => l.trim().length > 0);
  let usage: Record<string, unknown> | undefined;
  let content = "";
  let reasoning = "";
  let droppedChunks = 0;
  let firstDroppedSample: string | undefined;
  let harmonyUnparsed = false;
  let harmonyNote: string | undefined;
  const toolCalls: ToolCall[] = [];
  // Cross-channel order atoms (#274), in stream arrival order.
  const orderAtoms: OrderAtom[] = [];

  for (const line of lines) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line.trim()) as Record<string, unknown>;
    } catch (err) {
      droppedChunks++;
      if (droppedChunks === 1) {
        const msg = err instanceof Error ? err.message : "unknown";
        firstDroppedSample = `parse failed (${msg}): ${surrogateSafeSlice(line.trim(), 200)}`;
      }
      continue;
    }

    usage = captureUsage({
      provider: "ollama",
      contentType: "application/x-ndjson",
      operation: "chat",
      family: "ollama",
      stage: "stream",
      previous: usage,
      observation: parsed,
    });

    // /api/chat format
    const message = parsed.message as Record<string, unknown> | undefined;
    if (message) {
      // Thinking models stream their reasoning in `message.thinking`.
      if (typeof message.thinking === "string") {
        reasoning += message.thinking;
      }
      if (typeof message.content === "string") {
        content += message.content;
        if (message.content.length > 0) {
          orderAtoms.push({ kind: "text", text: message.content });
        }
      }

      // Tool calls
      if (Array.isArray(message.tool_calls)) {
        for (const tc of message.tool_calls as Array<Record<string, unknown>>) {
          const fn = tc.function as Record<string, unknown> | undefined;
          if (fn) {
            const created: ToolCall = {
              name: String(fn.name ?? ""),
              // Default undefined/object args to a JSON object (matching
              // collapseGeminiInteractionsSSE) — JSON.stringify(undefined)
              // would otherwise yield the literal string "undefined".
              arguments:
                typeof fn.arguments === "string"
                  ? fn.arguments
                  : JSON.stringify(fn.arguments ?? {}),
            };
            toolCalls.push(created);
            orderAtoms.push({ kind: "toolCall", ref: created });
          }
        }
      }
    }

    // /api/generate format
    else if (typeof parsed.response === "string") {
      // /api/generate puts reasoning in the top-level `thinking` field.
      if (typeof parsed.thinking === "string") {
        reasoning += parsed.thinking;
      }
      content += parsed.response;
      if (parsed.response.length > 0) {
        orderAtoms.push({ kind: "text", text: parsed.response });
      }
    }
  }

  // Open-weight gpt-oss served via Ollama streams harmony channel tokens inside
  // message.content (same as the OpenAI SSE path). Harmony parsing is
  // FALLBACK-ONLY: attempt it ONLY when there are NO structured message
  // tool_calls. If structured tool calls exist, harmony-looking content is
  // prose — never merged (no phantom), never stamped truncated/dropped. On a
  // harmony failure the content is preserved VERBATIM and surfaced via the
  // distinct `harmonyUnparsed` signal (NOT droppedChunks/truncated).
  if (toolCalls.length === 0 && isHarmonyContent(content)) {
    const parsedHarmony = parseHarmonyContent(content);
    if (parsedHarmony.failed) {
      harmonyUnparsed = true;
      harmonyNote = `harmony tokens present but unparseable; content preserved verbatim: ${surrogateSafeSlice(content, 200)}`;
    } else {
      content = parsedHarmony.content;
      if (parsedHarmony.reasoning) {
        reasoning += parsedHarmony.reasoning;
      }
      toolCalls.push(...parsedHarmony.toolCalls);
    }
  }

  if (toolCalls.length > 0) {
    const blocks = buildOrderedBlocks(orderAtoms);
    // Normalize flat arguments identically to the block path so the two
    // representations never disagree (#274); same `created` refs, same order.
    const normalizedToolCalls = toolCalls.map((tc) => ({
      ...tc,
      arguments: normalizeToolArguments(tc.arguments),
    }));
    return {
      ...(usage ? { usage } : {}),
      ...(blocks ? { blocks } : {}),
      ...(content ? { content } : {}),
      toolCalls: normalizedToolCalls,
      ...(reasoning ? { reasoning } : {}),
      ...(droppedChunks > 0 ? { droppedChunks } : {}),
      ...(firstDroppedSample ? { firstDroppedSample } : {}),
      ...(harmonyUnparsed ? { harmonyUnparsed: true } : {}),
      ...(harmonyNote ? { harmonyNote } : {}),
      ...(inputTruncated ? { truncated: true } : {}),
    };
  }

  return {
    ...(usage ? { usage } : {}),
    content,
    ...(reasoning ? { reasoning } : {}),
    ...(droppedChunks > 0 ? { droppedChunks } : {}),
    ...(firstDroppedSample ? { firstDroppedSample } : {}),
    ...(harmonyUnparsed ? { harmonyUnparsed: true } : {}),
    ...(harmonyNote ? { harmonyNote } : {}),
    ...(inputTruncated ? { truncated: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// 5. Cohere SSE
// ---------------------------------------------------------------------------

/**
 * Collapse Cohere SSE stream into a single response.
 *
 * Format:
 *   event: content-delta\ndata: {"type":"content-delta","delta":{"message":{"content":{"text":"Hello"}}}}\n\n
 */
export function collapseCohereSSE(rawBody: string): CollapseResult {
  return withoutFinishReason(collapseCohereSSEWithFinishReason(rawBody));
}

/**
 * @internal {@link collapseCohereSSE} keeping `finishReason` and with
 * `policy.cohereReasoning` applied, for the recorder.
 */
export function collapseCohereSSEWithFinishReason(
  rawBody: string,
  cohereReasoning: AimockPolicy["cohereReasoning"] = "text",
): CollapseResult {
  const inputTruncated = isCollapseInputTruncated(rawBody);
  const body = guardCollapseBody(rawBody);
  const blocks = splitSSEEvents(body);
  let usage: Record<string, unknown> | undefined;
  let finishReason: "length" | undefined;
  let content = "";
  // Reasoning text assembled from `thinking` content-delta blocks. Cohere's
  // reasoning models stream a `content.type === "thinking"` block carrying a
  // `thinking` string before the `text` block; capture it so a recorded
  // reasoning turn round-trips its reasoning instead of dropping it.
  let reasoning = "";
  let droppedChunks = 0;
  let firstDroppedSample: string | undefined;
  const toolCallMap = new Map<number, { id: string; name: string; arguments: string }>();
  // Fallback keying for tool-call events that OMIT `index` (mirrors the
  // OpenAI guard). Without it, every index-less tool-call-start collapses
  // under one `undefined`/NaN key, merging distinct calls. Index-less starts
  // mint a fresh synthetic key. `lastStartKey` tracks the most-recent
  // tool-call-start key REGARDLESS of whether it was real or synthetic, so an
  // index-less tool-call-delta correlates to whichever start most recently
  // opened — not just to the last synthetic one. The 1_000_000 sentinel
  // assumes real provider indices stay below it.
  let nextSyntheticIndex = 1_000_000;
  let lastStartKey: number | undefined;
  // Cross-channel order atoms (#274), in stream arrival order. Cohere v2 SSE is
  // a single ordered stream (content-delta / tool-call-start interleave on the
  // wire), so a toolCall atom references the same accumulator object stored in
  // toolCallMap and later tool-call-delta fragments mutate it in place.
  const orderAtoms: OrderAtom[] = [];

  for (const block of blocks) {
    const lines = splitSSELines(block);
    const eventLine = lines.find((l) => l.startsWith("event:"));
    const data = extractSSEData(lines);
    if (data === undefined) continue;

    const eventType = eventLine ? eventLine.slice(6).trim() : "";
    const payload = data.trim();

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payload) as Record<string, unknown>;
    } catch (err) {
      droppedChunks++;
      if (droppedChunks === 1) {
        const msg = err instanceof Error ? err.message : "unknown";
        firstDroppedSample = `parse failed (${msg}): ${surrogateSafeSlice(payload, 200)}`;
      }
      continue;
    }

    finishReason = captureFinishReason(parsed, finishReason);
    usage = captureUsage({
      provider: "cohere",
      contentType: "text/event-stream",
      operation: "chat",
      family: "cohere",
      stage: "stream",
      previous: usage,
      observation: parsed,
    });

    if (eventType === "content-delta") {
      const delta = parsed.delta as Record<string, unknown> | undefined;
      const message = delta?.message as Record<string, unknown> | undefined;
      const contentObj = message?.content as Record<string, unknown> | undefined;
      const thinking = typeof contentObj?.thinking === "string" ? contentObj.thinking : undefined;
      const typedThinking = contentObj?.type === "thinking" && thinking !== undefined;
      if (typedThinking || cohereReasoning === "thinking") reasoning += thinking ?? "";
      if (!typedThinking && typeof contentObj?.text === "string") {
        content += contentObj.text;
        // Reasoning (`thinking`) is intentionally NOT pushed as an order atom —
        // it is not a block channel (mirrors the other collapsers).
        if (contentObj.text.length > 0) {
          orderAtoms.push({ kind: "text", text: contentObj.text });
        }
      }
    }

    if (eventType === "tool-call-start") {
      let index: number;
      if (typeof parsed.index === "number") {
        index = parsed.index;
      } else {
        index = nextSyntheticIndex++;
      }
      const delta = parsed.delta as Record<string, unknown> | undefined;
      const message = delta?.message as Record<string, unknown> | undefined;
      const toolCalls = message?.tool_calls as Record<string, unknown> | undefined;
      if (toolCalls) {
        const fn = toolCalls.function as Record<string, unknown> | undefined;
        const created = {
          id: (toolCalls.id as string) ?? "",
          name: (fn?.name as string) ?? "",
          arguments: "",
        };
        toolCallMap.set(index, created);
        // Track the most-recent start key (real OR synthetic) so a following
        // index-less delta correlates to whichever call just opened. Advance it
        // ONLY after confirming this start actually carried a tool_calls payload
        // and created an entry; a payload-less start must not steal correlation
        // from a prior valid start (which would miscount the next index-less
        // delta as a dropped chunk).
        lastStartKey = index;
        // Record the tool atom at the position its tool-call-start arrived; it
        // references `created` so later tool-call-delta args fill it in place.
        orderAtoms.push({ kind: "toolCall", ref: created });
      }
    }

    if (eventType === "tool-call-delta") {
      // Use the streamed `index` when present; otherwise correlate to the most
      // recent tool-call-start (real or synthetic key).
      const index = typeof parsed.index === "number" ? parsed.index : lastStartKey;
      const delta = parsed.delta as Record<string, unknown> | undefined;
      const message = delta?.message as Record<string, unknown> | undefined;
      const toolCalls = message?.tool_calls as Record<string, unknown> | undefined;
      if (toolCalls) {
        const fn = toolCalls.function as Record<string, unknown> | undefined;
        if (fn && typeof fn.arguments === "string") {
          // A delta that cannot correlate to any known start (no streamed
          // index AND no prior start) would otherwise silently lose its args.
          // Account for it as a dropped chunk instead of vanishing.
          const entry = index !== undefined ? toolCallMap.get(index) : undefined;
          if (entry) {
            entry.arguments += fn.arguments;
          } else {
            droppedChunks++;
            if (droppedChunks === 1) {
              firstDroppedSample = `tool-call-delta with no correlating start: ${surrogateSafeSlice(
                payload,
                200,
              )}`;
            }
          }
        }
      }
    }
  }

  if (toolCallMap.size > 0) {
    const orderedBlocks = buildOrderedBlocks(orderAtoms);
    // When interleaved, persist ordered `blocks` and derive the flat `toolCalls`
    // from the SAME tool atoms (stream-arrival order) so the two never disagree
    // (#274 F4/F5). Otherwise keep the legacy index-sorted order so non-
    // interleaved fixtures stay byte-identical. Both paths normalize arguments
    // so a zero-arg call persists "{}" rather than "".
    const orderedToolCalls = orderAtoms
      .filter(
        (a): a is { kind: "toolCall"; ref: { name: string; arguments: string; id?: string } } =>
          a.kind === "toolCall",
      )
      .map((a) => ({
        name: a.ref.name,
        arguments: normalizeToolArguments(a.ref.arguments),
        ...(a.ref.id ? { id: a.ref.id } : {}),
      }));
    const indexSortedToolCalls = Array.from(toolCallMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => ({
        name: tc.name,
        arguments: normalizeToolArguments(tc.arguments),
        ...(tc.id ? { id: tc.id } : {}),
      }));
    return {
      ...(usage ? { usage } : {}),
      ...(finishReason ? { finishReason } : {}),
      ...(orderedBlocks ? { blocks: orderedBlocks } : {}),
      ...(content ? { content } : {}),
      toolCalls: orderedBlocks ? orderedToolCalls : indexSortedToolCalls,
      ...(reasoning ? { reasoning } : {}),
      ...(droppedChunks > 0 ? { droppedChunks } : {}),
      ...(firstDroppedSample ? { firstDroppedSample } : {}),
      ...(inputTruncated ? { truncated: true } : {}),
    };
  }

  return {
    ...(usage ? { usage } : {}),
    ...(finishReason ? { finishReason } : {}),
    content,
    ...(reasoning ? { reasoning } : {}),
    ...(droppedChunks > 0 ? { droppedChunks } : {}),
    ...(firstDroppedSample ? { firstDroppedSample } : {}),
    ...(inputTruncated ? { truncated: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// 6. Bedrock EventStream (binary)
// ---------------------------------------------------------------------------

/**
 * Decode AWS Event Stream binary frames and extract JSON payloads.
 *
 * Binary frame layout:
 *   [total_length: 4B uint32-BE]
 *   [headers_length: 4B uint32-BE]
 *   [prelude_crc32: 4B]
 *   [headers: variable]
 *   [payload: variable]
 *   [message_crc32: 4B]
 */
function decodeEventStreamFrames(buf: Buffer): {
  frames: Array<{ headers: Record<string, string>; payload: Buffer }>;
  truncated: boolean;
} {
  const frames: Array<{ headers: Record<string, string>; payload: Buffer }> = [];
  let offset = 0;

  while (offset < buf.length) {
    if (offset + 12 > buf.length) break;

    const totalLength = buf.readUInt32BE(offset);
    const headersLength = buf.readUInt32BE(offset + 4);

    // Validate bounds: ensure the full frame is within the buffer
    if (totalLength < 12 || offset + totalLength > buf.length) {
      return { frames, truncated: true };
    }

    // Validate prelude CRC
    const preludeCrc = buf.readUInt32BE(offset + 8);
    const computedPreludeCrc = crc32(buf.subarray(offset, offset + 8));
    if (preludeCrc >>> 0 !== computedPreludeCrc >>> 0) {
      return { frames, truncated: true }; // Prelude CRC mismatch — stop parsing
    }

    // Parse headers
    const headersStart = offset + 12;
    const headersEnd = headersStart + headersLength;
    const payloadEnd = offset + totalLength - 4; // minus message CRC

    // Validate the headers region fits inside the frame. A frame can carry a
    // valid prelude CRC yet declare a `headersLength` that overruns the payload
    // region (the prelude CRC only covers total/headers length, not the body).
    // Without this guard a per-header read walks off the buffer and throws an
    // uncaught RangeError; treat it as truncation instead.
    if (headersEnd > payloadEnd || headersEnd > buf.length) {
      return { frames, truncated: true };
    }

    const headers: Record<string, string> = {};
    let hOffset = headersStart;
    let headerOverrun = false;

    while (hOffset < headersEnd) {
      // Each read must stay within the declared headers region. Bail out
      // (truncated) on any overrun rather than reading past the boundary.
      if (hOffset + 1 > headersEnd) {
        headerOverrun = true;
        break;
      }
      const nameLen = buf.readUInt8(hOffset);
      hOffset += 1;
      if (hOffset + nameLen + 1 + 2 > headersEnd) {
        headerOverrun = true;
        break;
      }
      const name = buf.subarray(hOffset, hOffset + nameLen).toString("utf8");
      hOffset += nameLen;
      // Skip header type byte (type 7 = STRING)
      hOffset += 1;
      const valueLen = buf.readUInt16BE(hOffset);
      hOffset += 2;
      if (hOffset + valueLen > headersEnd) {
        headerOverrun = true;
        break;
      }
      const value = buf.subarray(hOffset, hOffset + valueLen).toString("utf8");
      hOffset += valueLen;
      headers[name] = value;
    }

    if (headerOverrun) {
      return { frames, truncated: true };
    }

    // Extract payload
    const payloadStart = headersEnd;
    const payload = buf.subarray(payloadStart, payloadEnd);

    // Validate message CRC (covers entire frame minus last 4 bytes)
    const messageCrc = buf.readUInt32BE(offset + totalLength - 4);
    const computedMessageCrc = crc32(buf.subarray(offset, offset + totalLength - 4));
    if (messageCrc >>> 0 !== computedMessageCrc >>> 0) {
      return { frames, truncated: true }; // Message CRC mismatch — stop parsing
    }

    frames.push({ headers, payload });
    offset += totalLength;
  }

  return { frames, truncated: false };
}

/**
 * Collapse Bedrock binary Event Stream into a single response.
 * Claude invoke events preserve usage with the Anthropic start/delta rules;
 * Converse usage remains omitted.
 *
 * Each frame contains a JSON payload with event types like:
 *   contentBlockDelta, contentBlockStart, etc.
 */
export function collapseBedrockEventStream(rawBody: Buffer): CollapseResult {
  return withoutFinishReason(collapseBedrockEventStreamWithFinishReason(rawBody));
}

/** @internal {@link collapseBedrockEventStream} keeping `finishReason`, for the recorder. */
export function collapseBedrockEventStreamWithFinishReason(rawBody: Buffer): CollapseResult {
  // Bound the input under V8's max string length before decoding: `content` /
  // `reasoning` / a tool call's `arguments` accumulate across frames and can
  // never exceed the total decoded bytes, so capping the input buffer bounds
  // every accumulator and prevents `RangeError: Invalid string length`. An
  // over-ceiling buffer is truncated (a partial trailing frame simply fails CRC
  // and stops parsing) and the result is marked `truncated`.
  const limit = effectiveCollapseStringLimit();
  const inputTruncated = rawBody.byteLength > limit;
  const body = inputTruncated ? rawBody.subarray(0, limit) : rawBody;
  const { frames, truncated: frameTruncated } = decodeEventStreamFrames(body);
  const truncated = frameTruncated || inputTruncated;
  let usage: Record<string, unknown> | undefined;
  let finishReason: "length" | undefined;
  let content = "";
  // Reasoning text assembled from Converse `reasoningContent.text` deltas. The
  // Bedrock Converse stream interleaves a `delta.reasoningContent` block carrying
  // the model's reasoning; capture it so a recorded reasoning turn round-trips
  // its reasoning instead of dropping it.
  let reasoning = "";
  // Anthropic-native extended-thinking fields (invoke-with-response-stream).
  // The native binary branch carries the same thinking/signature/redacted
  // channel as the Anthropic SSE collapser; it mirrors that path's
  // thinking/signature/redacted capture rules so a recorded reasoning turn
  // round-trips instead of silently dropping it. Unlike the SSE path, binary
  // tool_use correlation has no index-less fallback and relies on an explicit
  // `index`.
  let reasoningSignature: string | undefined;
  const redactedThinking: string[] = [];
  let droppedChunks = 0;
  let firstDroppedSample: string | undefined;
  const toolCallMap = new Map<number, { id: string; name: string; arguments: string }>();
  // Cross-channel order atoms (#274), in frame (stream) arrival order. Both the
  // Anthropic-native and Converse sub-protocols append text and tool deltas in
  // frame order, so a toolCall atom references the same accumulator object stored
  // in toolCallMap and later arg deltas mutate it in place.
  const orderAtoms: OrderAtom[] = [];

  for (const frame of frames) {
    const frameStr = frame.payload.toString("utf8");
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(frameStr) as Record<string, unknown>;
      if (
        frame.headers[":event-type"] === "chunk" &&
        parsed !== null &&
        typeof parsed === "object" &&
        Object.hasOwn(parsed, "bytes")
      ) {
        try {
          const bytes = parsed.bytes;
          if (
            typeof bytes !== "string" ||
            bytes.length === 0 ||
            !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(bytes)
          ) {
            throw new TypeError("bytes must be a nonempty base64 string");
          }
          const event: unknown = JSON.parse(Buffer.from(bytes, "base64").toString("utf8"));
          if (
            event === null ||
            typeof event !== "object" ||
            Array.isArray(event) ||
            !("type" in event) ||
            typeof event.type !== "string"
          ) {
            throw new TypeError("decoded bytes must contain a Claude event object");
          }
          parsed = event;
        } catch (err) {
          const message = err instanceof Error ? err.message : "unknown";
          throw new TypeError(`Invalid Invoke PayloadPart: ${message}`);
        }
      }
      // Real ConverseStream frames name their event in the `:event-type` header and carry a bare
      // payload (`{"contentBlockIndex":0,"delta":{"text":"..."},"p":"..."}`); the SDK's union shape
      // wraps it under the event name. Read both: wrap a bare payload under its header's name. An
      // Anthropic-native event (its own string `type`) is left as it is.
      const eventType = frame.headers[":event-type"];
      if (
        frame.headers[":message-type"] === "event" &&
        typeof eventType === "string" &&
        eventType !== "chunk" &&
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        typeof parsed.type !== "string" &&
        !Object.hasOwn(parsed, eventType)
      ) {
        parsed = { [eventType]: parsed };
      }
    } catch (err) {
      droppedChunks++;
      if (droppedChunks === 1) {
        const msg = err instanceof Error ? err.message : "unknown";
        firstDroppedSample = `parse failed (${msg}): ${surrogateSafeSlice(frameStr, 200)}`;
      }
      continue;
    }

    finishReason = captureFinishReason(parsed, finishReason);
    usage = captureUsage({
      provider: "bedrock",
      contentType: "application/vnd.amazon.eventstream",
      operation: "chat",
      family: typeof parsed.type === "string" ? "bedrock-invoke" : "bedrock-converse",
      stage: "stream",
      previous: usage,
      observation: parsed,
    });

    // InvokeModel Claude event: decoded PayloadPart or legacy flat payload with "type" field
    if (parsed.type === "content_block_delta") {
      const delta = parsed.delta as Record<string, unknown> | undefined;
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        content += delta.text;
        if (delta.text.length > 0) {
          orderAtoms.push({ kind: "text", text: delta.text });
        }
      }
      if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
        reasoning += delta.thinking;
      }
      // Last-signature-wins: a turn with MULTIPLE thinking blocks overwrites
      // this on each block, so the merged `reasoning` ends up bound only to the
      // FINAL block's signature (mirrors collapseAnthropicSSE).
      if (delta?.type === "signature_delta" && typeof delta.signature === "string") {
        reasoningSignature = delta.signature;
      }
      if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const index = parsed.index as number | undefined;
        // An arg delta that cannot correlate to a known tool_use start would
        // otherwise silently lose its args. Account for it as a dropped chunk
        // instead of vanishing (mirrors the Cohere uncorrelated-delta path).
        const entry = index !== undefined ? toolCallMap.get(index) : undefined;
        if (entry) {
          entry.arguments += delta.partial_json;
        } else {
          droppedChunks++;
          if (droppedChunks === 1) {
            firstDroppedSample = `input_json_delta with no correlating tool_use start: ${surrogateSafeSlice(
              frameStr,
              200,
            )}`;
          }
        }
      }
      continue;
    }
    if (parsed.type === "content_block_start") {
      const block = parsed.content_block as Record<string, unknown> | undefined;
      const index = parsed.index as number | undefined;
      // A `redacted_thinking` block carries its encrypted reasoning in an
      // opaque `data` string on the start event (no deltas follow). Capture it
      // so the recorded turn replays the redacted block faithfully
      // (mirrors collapseAnthropicSSE; see capturedRedactedData).
      const redactedData = capturedRedactedData(block);
      if (redactedData !== undefined) {
        redactedThinking.push(redactedData);
      }
      if (block?.type === "tool_use") {
        if (index !== undefined) {
          const created = {
            id: (block.id as string) ?? "",
            name: (block.name as string) ?? "",
            arguments: "",
          };
          toolCallMap.set(index, created);
          orderAtoms.push({ kind: "toolCall", ref: created });
        } else {
          // A tool_use start with no block index cannot be keyed, so no later
          // input_json_delta can ever correlate to it and the tool call's
          // identity is silently lost. Account for it as a dropped chunk —
          // matching the sibling uncorrelated arg-delta path below — rather
          // than vanishing without a trace.
          droppedChunks++;
          if (droppedChunks === 1) {
            firstDroppedSample = `tool_use content_block_start with no index — tool call identity lost: ${surrogateSafeSlice(
              frameStr,
              200,
            )}`;
          }
        }
      }
      continue;
    }

    // Converse format (converse-stream): camelCase wrapper keys
    // contentBlockStart — may initiate a tool_use block
    if (parsed.contentBlockStart) {
      const blockStart = parsed.contentBlockStart as Record<string, unknown>;
      const index = (parsed.contentBlockIndex ?? blockStart.contentBlockIndex) as
        number | undefined;
      const start = blockStart.start as Record<string, unknown> | undefined;
      if (start?.toolUse) {
        if (index !== undefined) {
          const toolUse = start.toolUse as Record<string, unknown>;
          const created = {
            id: (toolUse.toolUseId as string) ?? "",
            name: (toolUse.name as string) ?? "",
            arguments: "",
          };
          toolCallMap.set(index, created);
          orderAtoms.push({ kind: "toolCall", ref: created });
        } else {
          // Same accounting as the native path: an unkeyable toolUse start
          // would lose its identity, so count it as a dropped chunk rather
          // than dropping it silently.
          droppedChunks++;
          if (droppedChunks === 1) {
            firstDroppedSample = `contentBlockStart toolUse with no index — tool call identity lost: ${surrogateSafeSlice(
              frameStr,
              200,
            )}`;
          }
        }
      }
    }

    // contentBlockDelta
    if (parsed.contentBlockDelta) {
      const blockDelta = parsed.contentBlockDelta as Record<string, unknown>;
      const index = (parsed.contentBlockIndex ?? blockDelta.contentBlockIndex) as
        number | undefined;
      const delta = blockDelta.delta as Record<string, unknown> | undefined;
      if (!delta) continue;

      // Text delta
      if (typeof delta.text === "string") {
        content += delta.text;
        if (delta.text.length > 0) {
          orderAtoms.push({ kind: "text", text: delta.text });
        }
      }

      // Reasoning delta — Converse's ReasoningContentBlockDelta is a union of
      // `text`, `signature` and `redactedContent` (base64). A signature closes a
      // reasoning block (last-signature-wins, as the Anthropic-native branch);
      // a redacted block (xAI Grok sends one after its reasoning text) is kept
      // whole, in arrival order, as the Anthropic `redacted_thinking` channel is.
      if (typeof delta.reasoningContent === "object" && delta.reasoningContent !== null) {
        const reasoningDelta = delta.reasoningContent as Record<string, unknown>;
        if (typeof reasoningDelta.text === "string") {
          reasoning += reasoningDelta.text;
        }
        if (typeof reasoningDelta.signature === "string" && reasoningDelta.signature) {
          reasoningSignature = reasoningDelta.signature;
        }
        if (typeof reasoningDelta.redactedContent === "string" && reasoningDelta.redactedContent) {
          redactedThinking.push(reasoningDelta.redactedContent);
        }
      }

      // Tool use input JSON delta
      if (typeof delta.toolUse === "object" && delta.toolUse !== null) {
        const toolUseDelta = delta.toolUse as Record<string, unknown>;
        if (typeof toolUseDelta.input === "string") {
          // An arg delta that cannot correlate to a known tool_use start would
          // otherwise silently lose its args. Account for it as a dropped chunk
          // instead of vanishing (mirrors the Cohere uncorrelated-delta path).
          const entry = index !== undefined ? toolCallMap.get(index) : undefined;
          if (entry) {
            entry.arguments += toolUseDelta.input;
          } else {
            droppedChunks++;
            if (droppedChunks === 1) {
              firstDroppedSample = `toolUse.input delta with no correlating tool_use start: ${surrogateSafeSlice(
                frameStr,
                200,
              )}`;
            }
          }
        }
      }
    }
  }

  if (toolCallMap.size > 0) {
    const orderedBlocks = buildOrderedBlocks(orderAtoms);
    // When interleaved, persist ordered `blocks` and derive the flat `toolCalls`
    // from the SAME tool atoms (frame-arrival order) so the two never disagree
    // (#274 F4/F5); otherwise keep the legacy index-sorted order so non-
    // interleaved fixtures stay byte-identical. Both paths normalize arguments
    // so a zero-arg tool_use persists "{}" rather than "".
    const orderedToolCalls = orderAtoms
      .filter(
        (a): a is { kind: "toolCall"; ref: { name: string; arguments: string; id?: string } } =>
          a.kind === "toolCall",
      )
      .map((a) => ({
        name: a.ref.name,
        arguments: normalizeToolArguments(a.ref.arguments),
        ...(a.ref.id ? { id: a.ref.id } : {}),
      }));
    const indexSortedToolCalls = Array.from(toolCallMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => ({
        name: tc.name,
        arguments: normalizeToolArguments(tc.arguments),
        ...(tc.id ? { id: tc.id } : {}),
      }));
    return {
      ...(usage ? { usage } : {}),
      ...(finishReason ? { finishReason } : {}),
      ...(orderedBlocks ? { blocks: orderedBlocks } : {}),
      // A tool-bearing turn that ALSO streamed text previously DROPPED `content`
      // here. Spread it when present so the interleaved blocks are persistable
      // (the recorder only emits blocks when content+toolCalls coexist) and the
      // text is no longer silently lost (#274).
      ...(content ? { content } : {}),
      toolCalls: orderedBlocks ? orderedToolCalls : indexSortedToolCalls,
      ...(reasoning ? { reasoning } : {}),
      ...(reasoningSignature ? { reasoningSignature } : {}),
      ...(redactedThinking.length > 0 ? { redactedThinking } : {}),
      ...(droppedChunks > 0 ? { droppedChunks } : {}),
      ...(firstDroppedSample ? { firstDroppedSample } : {}),
      ...(truncated ? { truncated } : {}),
    };
  }

  return {
    ...(usage ? { usage } : {}),
    ...(finishReason ? { finishReason } : {}),
    content,
    ...(reasoning ? { reasoning } : {}),
    ...(reasoningSignature ? { reasoningSignature } : {}),
    ...(redactedThinking.length > 0 ? { redactedThinking } : {}),
    ...(droppedChunks > 0 ? { droppedChunks } : {}),
    ...(firstDroppedSample ? { firstDroppedSample } : {}),
    ...(truncated ? { truncated } : {}),
  };
}

// ---------------------------------------------------------------------------
// 7. Gemini Interactions SSE
// ---------------------------------------------------------------------------

/**
 * Collapse Gemini Interactions SSE stream into a single response.
 *
 * Handles the SDK 2.x event protocol (the "Interactions breaking changes,
 * May 2026" shapes):
 *   data: {"event_type":"step.start","index":1,"step":{"type":"function_call","id":"call_1","name":"fn","arguments":{}}}
 *   data: {"event_type":"step.delta","index":0,"delta":{"type":"text","text":"Hello"}}
 *   data: {"event_type":"step.delta","index":1,"delta":{"type":"arguments_delta","arguments":"{\"x\":1}"}}
 *   data: {"event_type":"interaction.completed","interaction":{"id":"...","usage":{...}}}
 *
 * The legacy SDK 1.x shapes (`content.delta` with an inline `function_call`
 * delta) are still accepted for backward compatibility with previously
 * recorded fixtures.
 */
export function collapseGeminiInteractionsSSE(rawBody: string): CollapseResult {
  const inputTruncated = isCollapseInputTruncated(rawBody);
  const body = guardCollapseBody(rawBody);
  const lines = splitSSEEvents(body);
  let usage: Record<string, unknown> | undefined;
  let content = "";
  let reasoning = "";
  let droppedChunks = 0;
  let firstDroppedSample: string | undefined;
  // Legacy 1.x tool calls arrive fully formed in a single content.delta.
  const toolCalls: ToolCall[] = [];
  // 2.x tool calls are assembled across step.start (identity) + arguments_delta
  // (string fragments), keyed by step index.
  const stepToolCalls = new Map<
    number,
    { id?: string; name: string; argsObj?: unknown; argsStr: string }
  >();
  // Synthetic keys for function_call step.start events that arrive without an
  // index (matches the sibling collapsers); seeded high to avoid colliding with
  // real step indices.
  let nextSyntheticStepIndex = 1_000_000;

  for (const line of lines) {
    const data = extractSSEData(splitSSELines(line));
    if (data === undefined) continue;

    const payload = data.trim();

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payload) as Record<string, unknown>;
    } catch (err) {
      droppedChunks++;
      if (droppedChunks === 1) {
        const msg = err instanceof Error ? err.message : "unknown";
        firstDroppedSample = `parse failed (${msg}): ${surrogateSafeSlice(payload, 200)}`;
      }
      continue;
    }

    usage = captureUsage({
      provider: "gemini-interactions",
      contentType: "text/event-stream",
      operation: "chat",
      family: "interactions",
      stage: "stream",
      previous: usage,
      observation: parsed,
    });

    const eventType = parsed.event_type as string | undefined;
    if (!eventType) continue;

    const index = typeof parsed.index === "number" ? parsed.index : undefined;

    if (eventType === "step.start") {
      // 2.x — tool-call identity lives on step.start, not in a delta.
      const step = parsed.step as Record<string, unknown> | undefined;
      if (step && step.type === "function_call") {
        // An index-less start can't correlate later arguments_delta fragments,
        // but minting a synthetic key preserves the call's identity instead of
        // dropping it silently.
        const key = index ?? nextSyntheticStepIndex++;
        stepToolCalls.set(key, {
          id: step.id ? String(step.id) : undefined,
          name: String(step.name ?? ""),
          // step.start may carry a fully-populated `arguments` object (non-
          // streamed calls) or an empty `{}` placeholder (streamed calls).
          argsObj: step.arguments,
          argsStr: "",
        });
      }
    } else if (eventType === "step.delta" || eventType === "content.delta") {
      const delta = parsed.delta as Record<string, unknown> | undefined;
      if (!delta) continue;

      if (delta.type === "text" && typeof delta.text === "string") {
        content += delta.text;
      } else if (delta.type === "arguments_delta") {
        // 2.x — argument fragment (a JSON string) keyed by step index.
        const entry = index !== undefined ? stepToolCalls.get(index) : undefined;
        if (entry) {
          if (typeof delta.arguments === "string") {
            entry.argsStr += delta.arguments;
          }
        } else {
          droppedChunks++;
          if (droppedChunks === 1) {
            firstDroppedSample = `arguments_delta with no correlating step.start: ${surrogateSafeSlice(
              payload,
              200,
            )}`;
          }
        }
      } else if (delta.type === "function_call") {
        // Legacy 1.x — full tool call inline in a content.delta. Normalize the
        // string branch so a literal `arguments: ""` persists "{}" not "".
        toolCalls.push({
          name: String(delta.name ?? ""),
          arguments:
            typeof delta.arguments === "string"
              ? normalizeToolArguments(delta.arguments)
              : JSON.stringify(delta.arguments ?? {}),
          ...(delta.id ? { id: String(delta.id) } : {}),
        });
      } else if (delta.type === "thought_summary") {
        // 2.x nests the text under `content.text`; 1.x used a flat `text`.
        const summaryContent = delta.content as Record<string, unknown> | undefined;
        if (summaryContent && typeof summaryContent.text === "string") {
          reasoning += summaryContent.text;
        } else if (typeof delta.text === "string") {
          reasoning += delta.text;
        }
      }
    }
  }

  // BLOCK-CAPTURE DECISION (#274): this collapser is ARGS-ONLY — it intentionally
  // does NOT emit `blocks`. Unlike the delta-stream collapsers, the 2.x protocol
  // is step/index-addressed: tool identity arrives on `step.start` and its args
  // on indexed `arguments_delta` fragments, finalized here in SORTED step-index
  // order — interleaved with legacy 1.x calls that are arrival-pushed above. That
  // hybrid flat order cannot be reconciled with arrival-order OrderAtoms by
  // identity, so any emitted `blocks` would risk disagreeing with the flat
  // `toolCalls` (violating the #274 F4/F5 byte-consistency invariant). We
  // therefore only normalize arguments and leave `blocks` unset. Revisit only if
  // the finalizer is reworked to a single arrival-ordered pass.

  // Finalize 2.x tool calls in step-index order.
  for (const [, tc] of Array.from(stepToolCalls.entries()).sort(([a], [b]) => a - b)) {
    let args: string;
    if (tc.argsStr !== "") {
      args = tc.argsStr;
      // The arguments_delta fragments must concatenate into valid JSON by
      // step.stop. A truncated/interrupted stream can leave them malformed;
      // surface that via droppedChunks rather than writing a corrupt fixture
      // silently (mirrors the per-chunk parse guard above). On failure we MUST
      // NOT persist the invalid-JSON string — it would fail `validateFixtures`
      // on reload (the loader does `JSON.parse(tc.arguments)`). Fall back to
      // "{}" so the persisted `arguments` is always valid JSON, exactly like
      // the empty/unusable-args path below (mirrors the OpenAI/Anthropic
      // sibling collapsers, which never persist unparseable tool args).
      try {
        JSON.parse(args);
      } catch {
        droppedChunks++;
        if (droppedChunks === 1) {
          firstDroppedSample = `assembled arguments_delta not valid JSON for "${tc.name}": ${surrogateSafeSlice(
            args,
            200,
          )}`;
        }
        args = "{}";
      }
    } else {
      args = typeof tc.argsObj === "string" ? tc.argsObj : JSON.stringify(tc.argsObj ?? {});
    }
    // Normalize so a step.start with no arguments / a whitespace-only argsStr
    // persists "{}" rather than "" (a valid-JSON non-empty argsStr is unchanged).
    toolCalls.push({
      name: tc.name,
      arguments: normalizeToolArguments(args),
      ...(tc.id ? { id: tc.id } : {}),
    });
  }

  if (toolCalls.length > 0) {
    return {
      ...(usage ? { usage } : {}),
      ...(content ? { content } : {}),
      toolCalls,
      ...(reasoning ? { reasoning } : {}),
      ...(droppedChunks > 0 ? { droppedChunks } : {}),
      ...(firstDroppedSample ? { firstDroppedSample } : {}),
      ...(inputTruncated ? { truncated: true } : {}),
    };
  }

  return {
    ...(usage ? { usage } : {}),
    content,
    ...(reasoning ? { reasoning } : {}),
    ...(droppedChunks > 0 ? { droppedChunks } : {}),
    ...(firstDroppedSample ? { firstDroppedSample } : {}),
    ...(inputTruncated ? { truncated: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Dispatch helper — pick the right collapse function by provider
// ---------------------------------------------------------------------------

/**
 * Collapse a streaming response body into a non-streaming fixture response.
 * Returns null if the content type is not a known streaming format.
 * Falls back to OpenAI SSE parsing for unrecognized provider keys with text/event-stream.
 *
 * Public. For uncited input the result is unchanged from 1.44.0; a cited
 * OpenAI Responses or Anthropic turn also gains the citation fields (see
 * {@link collapseOpenAISSE} and {@link collapseAnthropicSSE}). The recorder
 * uses {@link collapseStreamingResponseWithResponsesTools}.
 */
export function collapseStreamingResponse(
  contentType: string,
  providerKey: RecordProviderKey,
  body: string | Buffer,
  logger?: Logger,
): CollapseResult | null {
  const collapsed = collapseStreamingResponseWithResponsesTools(
    contentType,
    providerKey,
    body,
    logger,
  );
  return collapsed && withoutFinishReason(withoutResponsesToolFields(collapsed));
}

/**
 * @internal {@link collapseStreamingResponse} keeping an OpenAI Responses
 * `namespace` and custom tool calls.
 */
export function collapseStreamingResponseWithResponsesTools(
  contentType: string,
  providerKey: RecordProviderKey,
  body: string | Buffer,
  logger?: Logger,
  cohereReasoning?: AimockPolicy["cohereReasoning"],
): CollapseResult | null {
  const ct = contentType.toLowerCase();
  const complete = (result: CollapseResult): CollapseResult => {
    const usage = captureUsage({
      provider: providerKey,
      contentType,
      family: "stream-dispatch",
      stage: "collapsed",
      observation: result,
    });
    return usage ? { ...result, usage } : result;
  };

  if (ct.includes("application/vnd.amazon.eventstream")) {
    const buf = typeof body === "string" ? Buffer.from(body, "binary") : body;
    return complete(collapseBedrockEventStreamWithFinishReason(buf));
  }

  if (ct.includes("application/x-ndjson")) {
    const str = typeof body === "string" ? body : body.toString("utf8");
    return complete(collapseOllamaNDJSON(str));
  }

  if (ct.includes("text/event-stream")) {
    const str = typeof body === "string" ? body : body.toString("utf8");
    switch (providerKey) {
      // OpenRouter belongs here with OpenAI/Azure: it IS the OpenAI SSE wire
      // format (it is the OpenAI-compatible gateway), and `openrouter` is a
      // first-class RecordProviderKey set by every `/api/v1/chat/completions`
      // record. Without this case it fell to the `default` arm, which collapsed
      // it correctly but logged `unknown SSE provider "openrouter"` on EVERY
      // recorded OpenRouter stream — telling users aimock does not recognize a
      // provider it ships first-class support for.
      // `byteplus` joins them for the same reason: Ark's /chat/completions is
      // OpenAI-compatible and is driven through the OpenAI SDK
      // (@tanstack/ai-byteplus adapters/text.ts), so its SSE IS the OpenAI wire
      // format. Omitting the case would reintroduce the exact warn described
      // above for every recorded Ark chat stream.
      case "openai":
      case "azure":
      case "openrouter":
      case "byteplus":
        return complete(collapseOpenAISSEWithResponsesTools(str));
      case "anthropic":
        return complete(collapseAnthropicSSEWithFinishReason(str));
      case "gemini":
      case "vertexai":
        return complete(collapseGeminiSSEWithFinishReason(str));
      case "gemini-interactions":
        return complete(collapseGeminiInteractionsSSE(str));
      case "cohere":
        return complete(collapseCohereSSEWithFinishReason(str, cohereReasoning));
      case "bedrock":
        return complete(collapseAnthropicSSEWithFinishReason(str));
      default:
        logger?.warn(
          `[stream-collapse] unknown SSE provider "${providerKey}", falling back to OpenAI SSE format`,
        );
        return complete(collapseOpenAISSEWithResponsesTools(str));
    }
  }

  return null;
}
