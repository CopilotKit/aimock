/**
 * Anthropic Claude Messages API support.
 *
 * Translates incoming /v1/messages requests into the ChatCompletionRequest
 * format used by the fixture router, and converts fixture responses back into
 * the Claude Messages API streaming (or non-streaming) format.
 */

import type * as http from "node:http";
import { renderError } from "./response/errors.js";
import { serveRawResponse } from "./response/raw.js";
import { resolvePolicy, resolveRequestDecisions, strictOverrideField } from "./response/policy.js";
import { missingRequiredHeader } from "./response/profiles.js";
import type {
  ChatCompletionRequest,
  ChatMessage,
  Fixture,
  FixtureResponse,
  HandlerDefaults,
  FixtureBlock,
  ResponseOverrides,
  ToolCall,
  ToolSearch,
} from "./types.js";
import { offeredClaudeTools } from "./claude-offered-tools.js";
import {
  resolveClaudeToolSearches,
  serverToolResultViolation,
  toolSearchContentBlocks,
  toolSearchStreamEvents,
  type ServedToolSearch,
} from "./claude-tool-search.js";
import {
  toolArgsForWire,
  servedToolArgs,
  estimateTokens,
  generateMessageId,
  generateToolUseId,
  extractOverrides,
  requireEmittedFunctionToolCalls,
  rejectGeneratedFiles,
  resolveCitations,
  isTextResponse,
  isToolCallResponse,
  isCombinedFixtureResponse,
  isErrorResponse,
  isRawResponse,
  resolveFixtureBlockOutcome,
  flattenHeaders,
  resolveRequestId,
  isJsonObject,
  getTestId,
  resolveResponse,
  resolveReasoningForModel,
  resolveReasoningArtifactsForModel,
  getContext,
  strictNoMatchMessage,
  strictNoMatchLogLine,
  attachSentRequest,
  surrogateSafeChunks,
} from "./helpers.js";
import { claudeResponseFormat, responseFormatField } from "./response-format.js";
import { estimateRequestPromptTokens } from "./response/usage/estimate.js";
import { withEstimatedUsage } from "./response/usage/default-usage.js";
import { matchFixtureDiagnostic, recordMatchOptions } from "./router.js";
import { writeErrorResponse, typedSseCodec } from "./sse-writer.js";
import { deliverJson, deliverStream } from "./response/deliver.js";
import { proxyInterruption, withHangUpDetection } from "./response/proxy.js";
import { misbehaviorPayloadLength, servedPayloadLength } from "./response/timing.js";
import type { Journal } from "./journal.js";
import type { Logger } from "./logger.js";
import { applyChaosAsync } from "./chaos.js";
import {
  checkThinkingBlocks,
  fixtureThinkingSignatures,
  hasThinkingBindingBeta,
  signThinking,
  signThinkingBlocks,
  withInputTransformations,
} from "./thinking-binding.js";
import { samplingParamsViolation } from "./sampling-params.js";
import { toolResultPairingViolation } from "./tool-result-pairing.js";
import { cacheControlLimitViolation } from "./cache-control-limit.js";

/**
 * The blocks a reply serves ahead of its own thinking block (recorded `redacted_thinking`, then
 * `thinkingBlocks`), and that block's signature. Every thinking block of the reply is signed in
 * order, each bound to the one before it, so sending them back is checked as the API checks it.
 */
function servedThinking(
  claudeReq: { model?: unknown; system?: unknown; tools?: unknown; messages?: unknown },
  thinkingBlocks: readonly { thinking: string; signature?: string }[] | undefined,
  redacted: string[] | undefined,
  reasoning: string | undefined,
  recordedSignature: string | undefined,
): { leading: LeadingThinking[] | undefined; reasoningSignature: string | undefined } {
  const blocks = [
    ...(thinkingBlocks ?? []).map((block) => ({
      thinking: block.thinking,
      recorded: block.signature,
    })),
    ...(reasoning !== undefined ? [{ thinking: reasoning, recorded: recordedSignature }] : []),
  ];
  const signatures = blocks.length > 0 ? signThinkingBlocks(claudeReq, blocks) : [];
  const leading: LeadingThinking[] = [
    ...(redacted ?? []),
    ...(thinkingBlocks ?? []).map((block, i) => ({
      thinking: block.thinking,
      signature: signatures[i]!,
    })),
  ];
  return {
    leading: leading.length > 0 ? leading : undefined,
    reasoningSignature: reasoning !== undefined ? signatures.at(-1) : recordedSignature,
  };
}
import { proxyAndRecord } from "./recorder.js";
import { planMisbehavior, recordMisbehaviorOutcome } from "./misbehavior.js";
import type { MisbehaviorPlan } from "./misbehavior.js";
import { mapAnthropicFinish } from "./response/finish.js";
import {
  resolve as resolveAnthropicUsage,
  render as renderAnthropicUsage,
} from "./response/usage/codecs/anthropic.js";

/**
 * Non-empty placeholder signature written into emitted `thinking` blocks.
 *
 * The real Anthropic signature is a cryptographic value aimock cannot
 * reproduce, but extended-thinking invariant (b) requires a non-empty
 * `signature` on the leading thinking block of a tool-loop continuation turn.
 * Emitting "" would make a record→replay round-trip of an aimock thinking turn
 * self-trip that invariant under strict mode. A non-empty placeholder keeps
 * round-trips green; the invariant only checks for non-emptiness, not value.
 */
const PLACEHOLDER_SIGNATURE = "aimock-placeholder-signature";

// ─── Claude Messages API request types ──────────────────────────────────────

interface ClaudeContentBlock {
  type:
    "text" | "tool_use" | "tool_result" | "image" | "document" | "thinking" | "redacted_thinking";
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: string | ClaudeContentBlock[];
  is_error?: boolean;
  // Extended-thinking fields (Anthropic): `thinking` blocks carry the reasoning
  // text plus a cryptographic `signature`; `redacted_thinking` blocks carry an
  // opaque `data` payload instead.
  thinking?: string;
  signature?: string;
  data?: string;
}

interface ClaudeMessage {
  role: "user" | "assistant";
  content: string | ClaudeContentBlock[];
}

interface ClaudeToolDef {
  name: string;
  description?: string;
  input_schema?: object;
}

interface ClaudeRequest {
  model: string;
  messages: ClaudeMessage[];
  system?: string | ClaudeContentBlock[];
  tools?: ClaudeToolDef[];
  tool_choice?: unknown;
  stream?: boolean;
  max_tokens: number;
  temperature?: number;
  // Extended-thinking config. Explicitly modeled so it is no longer swallowed
  // by the index signature below; read defensively (may be a non-object).
  thinking?: { type?: "enabled" | "disabled"; budget_tokens?: number };
  [key: string]: unknown;
}

// ─── Extended-thinking request invariants (Anthropic) ───────────────────────

/**
 * A detected violation of the Anthropic extended-thinking request invariants on
 * a tool-loop continuation turn. `kind` distinguishes the three failure modes
 * so callers can template a per-kind error message and tests can assert without
 * string matching.
 */
interface ThinkingViolation {
  kind: "missing_thinking_first" | "missing_signature" | "dropped_redacted_thinking";
  messageIndex: number;
  observedFirstBlockType?: string;
}

// ─── Input conversion: Claude → ChatCompletions messages ────────────────────

function extractClaudeTextContent(content: string | ClaudeContentBlock[]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b != null && typeof b === "object" && b.type === "text")
    .map((b) => b.text ?? "")
    .join("");
}

function extractClaudeUserContent(content: string | ClaudeContentBlock[]): string | null {
  const hasText =
    !Array.isArray(content) ||
    content.length === 0 ||
    content.some((b) => b != null && typeof b === "object" && b.type === "text");
  return hasText ? extractClaudeTextContent(content) : null;
}

export function claudeToCompletionRequest(req: ClaudeRequest): ChatCompletionRequest {
  const messages: ChatMessage[] = [];

  // system field → system message
  if (req.system) {
    const systemText =
      typeof req.system === "string"
        ? req.system
        : Array.isArray(req.system)
          ? req.system
              .filter((b) => b != null && typeof b === "object" && b.type === "text")
              .map((b) => b.text ?? "")
              .join("")
          : "";
    if (systemText) {
      messages.push({ role: "system", content: systemText });
    }
  }

  const reqMessages = Array.isArray(req.messages) ? req.messages : [];
  for (const msg of reqMessages) {
    // `req.messages` is untrusted JSON; entries may be null / non-object.
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "user") {
      // Check for tool_result blocks
      if (typeof msg.content !== "string" && Array.isArray(msg.content)) {
        // Content blocks are equally untrusted; skip null / non-object entries.
        const blocks = msg.content.filter((b) => b != null && typeof b === "object");
        const toolResults = blocks.filter((b) => b.type === "tool_result");
        const textBlocks = blocks.filter((b) => b.type === "text");

        if (toolResults.length > 0) {
          // Anthropic bundles a leg-2 tool_result and any accompanying user text
          // into ONE user-role message. We emit the accompanying text FIRST, then
          // the tool message(s), so the normalized shape is
          // `[..., user(text), tool]` — the tool message trails the last user
          // message and the current-turn `hasToolResult` predicate
          // ({@link currentTurnHasToolResult}) correctly classifies it `true`
          // (this IS a leg-2 turn that carries a tool result). Emitting the tool
          // FIRST would produce `[..., tool, user(text)]`, which is byte-identical
          // to a genuine turn-N leg-1 (a fresh user question after a completed
          // tool turn) and would be misclassified `false`. The source-message
          // grouping — that this text and this tool_result came from the SAME
          // Anthropic message — is only available here, so this ordering is the
          // only place the two cases can be told apart. The common
          // tool_result-only follow-up (no text blocks) is unaffected.
          if (textBlocks.length > 0) {
            messages.push({
              role: "user",
              content: textBlocks.map((b) => b.text ?? "").join(""),
            });
          }
          // Each tool_result → tool message
          for (const tr of toolResults) {
            const resultContent =
              typeof tr.content === "string"
                ? tr.content
                : Array.isArray(tr.content)
                  ? tr.content
                      .filter((b) => b != null && typeof b === "object" && b.type === "text")
                      .map((b) => b.text ?? "")
                      .join("")
                  : "";
            messages.push({
              role: "tool",
              content: resultContent,
              tool_call_id: tr.tool_use_id,
            });
          }
          continue;
        }
      }
      // Regular user message
      messages.push({
        role: "user",
        content: extractClaudeUserContent(msg.content),
      });
    } else if (msg.role === "assistant") {
      if (typeof msg.content === "string") {
        messages.push({ role: "assistant", content: msg.content });
      } else if (Array.isArray(msg.content)) {
        const toolUseBlocks = msg.content.filter(
          (b) => b != null && typeof b === "object" && b.type === "tool_use",
        );
        // Only `text` blocks feed fixture matching; `thinking` /
        // `redacted_thinking` blocks are intentionally excluded from the
        // matchable content.
        const textContent = extractClaudeTextContent(msg.content);

        if (toolUseBlocks.length > 0) {
          messages.push({
            role: "assistant",
            content: textContent || null,
            tool_calls: toolUseBlocks.map((b) => ({
              id: b.id ?? generateToolUseId(),
              type: "function" as const,
              function: {
                name: b.name ?? "",
                arguments: typeof b.input === "string" ? b.input : JSON.stringify(b.input ?? {}),
              },
            })),
          });
        } else {
          messages.push({ role: "assistant", content: textContent || null });
        }
      } else {
        // null/undefined content — tool-only assistant turn
        messages.push({ role: "assistant", content: null });
      }
    }
  }

  // The tools the model is offered where the conversation ends: not a deferred tool no search has
  // surfaced, and with what mid-conversation system messages added or withdrew.
  const tools = offeredClaudeTools(req.tools, req.messages);

  return {
    model: req.model,
    messages,
    stream: req.stream,
    temperature: req.temperature,
    max_tokens: req.max_tokens,
    tools,
    ...responseFormatField(claudeResponseFormat(req)),
    _endpointType: "chat",
  };
}

// ─── Extended-thinking invariant validation ─────────────────────────────────

/** True iff `req.thinking` is an object with `type === "enabled"`. */
function isThinkingEnabled(req: ClaudeRequest): boolean {
  const t = req.thinking;
  return typeof t === "object" && t !== null && (t as { type?: unknown }).type === "enabled";
}

/**
 * True iff the user turn at `req.messages[userIndex]` carries a `tool_result`
 * referencing one of `toolUseIds` — i.e. it answers the preceding assistant
 * turn's `tool_use` block(s), making that assistant turn a tool-loop
 * continuation point.
 */
function userTurnAnswersToolUse(msg: ClaudeMessage | undefined, toolUseIds: Set<string>): boolean {
  if (!msg || msg.role !== "user" || !Array.isArray(msg.content)) return false;
  return msg.content.some(
    (b) =>
      b != null &&
      typeof b === "object" &&
      b.type === "tool_result" &&
      typeof b.tool_use_id === "string" &&
      toolUseIds.has(b.tool_use_id),
  );
}

/**
 * Validate the Anthropic extended-thinking request invariants on tool-loop
 * continuation turns. Pure: returns the first detected `ThinkingViolation` or
 * `null` when thinking is disabled or every in-scope turn is well-formed.
 *
 * Scope: an assistant turn is in-scope only when it (a) is array content
 * carrying at least one `tool_use` block and (b) is followed by a matching
 * `tool_result` on the next user turn. Text-only / `end_turn` turns, string or
 * empty turns, and trailing unanswered `tool_use` turns are all exempt.
 *
 * Scope detection assumes well-formed Anthropic transcripts: `tool_use` ids are
 * unique, and a tool_use turn is answered by the immediately-following user
 * turn's `tool_result` (adjacency). Malformed shapes — non-adjacent answers,
 * idless `tool_use` blocks, or a `tool_result` separated from its `tool_use` by
 * intervening turns — are intentionally treated as out-of-scope (and therefore
 * not 400'd) rather than validated, since the real Anthropic API would never
 * have produced them.
 */
export function validateThinkingInvariants(req: ClaudeRequest): ThinkingViolation | null {
  if (!isThinkingEnabled(req)) return null;

  const messages = Array.isArray(req.messages) ? req.messages : [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    // `req.messages` is untrusted JSON; entries may be null / non-object.
    if (!msg || typeof msg !== "object") continue;
    if (msg.role !== "assistant" || !Array.isArray(msg.content) || msg.content.length === 0) {
      continue;
    }

    const toolUseIds = new Set<string>();
    for (const b of msg.content) {
      // Content blocks are equally untrusted; skip null / non-object entries.
      if (!b || typeof b !== "object") continue;
      if (b.type === "tool_use" && typeof b.id === "string") toolUseIds.add(b.id);
    }
    // Not a tool_use-bearing turn → not a reasoning-bearing continuation turn.
    if (toolUseIds.size === 0) continue;
    // Trailing/unanswered tool_use (no matching tool_result follows) → out of scope.
    if (!userTurnAnswersToolUse(messages[i + 1], toolUseIds)) continue;

    const first = msg.content[0];

    // A null / non-object leading block cannot be a thinking block → it
    // violates invariant (a) just as a wrong-typed block would.
    if (!first || typeof first !== "object") {
      return {
        kind: "missing_thinking_first",
        messageIndex: i,
        observedFirstBlockType: undefined,
      };
    }

    // (a) The in-scope turn must lead with a thinking / redacted_thinking block.
    if (first.type !== "thinking" && first.type !== "redacted_thinking") {
      return {
        kind: "missing_thinking_first",
        messageIndex: i,
        observedFirstBlockType: first.type,
      };
    }

    // (b) A leading `thinking` block must carry a non-empty string `signature`.
    if (first.type === "thinking") {
      if (typeof first.signature !== "string" || first.signature.length === 0) {
        return { kind: "missing_signature", messageIndex: i };
      }
    }

    // (c) A leading `redacted_thinking` block must preserve a non-empty `data`.
    if (first.type === "redacted_thinking") {
      if (typeof first.data !== "string" || first.data.length === 0) {
        return { kind: "dropped_redacted_thinking", messageIndex: i };
      }
    }
  }

  return null;
}

/** Render the Anthropic-shaped 400 error message for a thinking violation. */
function thinkingViolationMessage(v: ThinkingViolation): string {
  const prefix = `messages.${v.messageIndex}.content.0`;
  switch (v.kind) {
    case "missing_thinking_first":
      return `${prefix}: when \`thinking\` is enabled, a tool-loop continuation assistant turn must begin with a \`thinking\` block; got \`${v.observedFirstBlockType ?? "unknown"}\`.`;
    case "missing_signature":
      return `${prefix}: the leading \`thinking\` block is missing a non-empty \`signature\`.`;
    case "dropped_redacted_thinking":
      return `${prefix}: the leading \`redacted_thinking\` block must preserve its \`data\`.`;
  }
}

// ─── Response building: fixture → Claude Messages API format ────────────────

function claudeStopReason(finishReason: string | undefined, defaultReason: string): string {
  if (!finishReason) return defaultReason;
  return mapAnthropicFinish(finishReason);
}

interface ClaudeSSEEvent {
  type: string;
  [key: string]: unknown;
}

/**
 * A block served ahead of the answer's own thinking block: a recorded `redacted_thinking` block's
 * opaque data, or a thinking block of `thinkingBlocks` with the signature it is served with.
 */
type LeadingThinking = string | { thinking: string; signature: string };

/**
 * Emit faithful Anthropic `redacted_thinking` content-block events at the head
 * of a streamed turn — one `content_block_start` (carrying the opaque `data`)
 * and `content_block_stop` per recorded block, with NO deltas (real Anthropic
 * delivers the encrypted reasoning entirely on the start event). Returns the
 * next free block index. When `redactedThinking` is empty/absent this is a
 * no-op, so no events are added.
 *
 * Leading placement keeps the turn round-trip-safe for the extended-thinking
 * leading-block invariant (a thinking / redacted_thinking block must come
 * first). It does NOT reproduce real Anthropic's stream order: aimock joins all
 * plaintext reasoning into one block and emits all redacted blocks ahead of it,
 * whereas real Anthropic interleaves `thinking` and `redacted_thinking` in the
 * order they occurred. The interleaving between the two is not preserved.
 */
function pushRedactedThinkingStreamEvents(
  events: ClaudeSSEEvent[],
  startIndex: number,
  redactedThinking: LeadingThinking[] | undefined,
): number {
  let blockIndex = startIndex;
  for (const block of redactedThinking ?? []) {
    if (typeof block !== "string") {
      // A leading thinking block (`thinkingBlocks`), streamed as Anthropic streams one: opened
      // empty, its text, then its signature.
      events.push({
        type: "content_block_start",
        index: blockIndex,
        content_block: { type: "thinking", thinking: "", signature: "" },
      });
      if (block.thinking) {
        events.push({
          type: "content_block_delta",
          index: blockIndex,
          delta: { type: "thinking_delta", thinking: block.thinking },
        });
      }
      events.push({
        type: "content_block_delta",
        index: blockIndex,
        delta: { type: "signature_delta", signature: block.signature },
      });
      events.push({ type: "content_block_stop", index: blockIndex });
      blockIndex++;
      continue;
    }
    events.push({
      type: "content_block_start",
      index: blockIndex,
      content_block: { type: "redacted_thinking", data: block },
    });
    events.push({
      type: "content_block_stop",
      index: blockIndex,
    });
    blockIndex++;
  }
  return blockIndex;
}

/**
 * Fixture `citations` as Anthropic `web_search_result_location` citations, the
 * URL-sourced citation type (see `CitationsWebSearchResultLocation` in
 * `@anthropic-ai/sdk`), grouped per text block. `texts` are the turn's text
 * blocks in order; citation offsets index their joined text, the same
 * convention as Chat Completions and Gemini. Each citation goes only to the
 * last text block whose start offset in the joined text is at or before the
 * citation's `startIndex`, with `cited_text` sliced from that block's own text
 * (cut off at the block's end).
 * `web_search_result_location` carries no offsets, so nothing is rebased.
 * `encrypted_index` is opaque on the real wire, so aimock fills a stable
 * base64 placeholder. File citations are skipped (see {@link resolveCitations}):
 * Anthropic has no citation type for an OpenAI file ID.
 */
function claudeBlockCitations(texts: string[], overrides?: ResponseOverrides): object[][] {
  const starts: number[] = [];
  let offset = 0;
  for (const text of texts) {
    starts.push(offset);
    offset += text.length;
  }
  const perBlock: object[][] = texts.map(() => []);
  if (texts.length === 0) {
    // Blocks with no text block: a turn with no text for `citations` to point at.
    resolveCitations("", overrides?.citations);
    return perBlock;
  }
  resolveCitations(texts.join(""), overrides?.citations).forEach((c, i) => {
    let owner = 0;
    for (let k = 1; k < starts.length; k++) if (starts[k] <= c.startIndex) owner = k;
    const start = starts[owner];
    perBlock[owner].push({
      type: "web_search_result_location",
      cited_text: texts[owner].slice(c.startIndex - start, c.endIndex - start),
      url: c.url,
      title: c.title,
      encrypted_index: Buffer.from(`aimock-citation:${i}:${c.url}`).toString("base64"),
    });
  });
  return perBlock;
}

/** {@link claudeBlockCitations} for a turn with a single text block. */
function claudeCitations(text: string, overrides?: ResponseOverrides): object[] {
  return claudeBlockCitations([text], overrides)[0];
}

/** A text content block; `citations` is added only when it has some. */
function claudeTextBlock(text: string, citations: object[]): object {
  return citations.length > 0 ? { type: "text", text, citations } : { type: "text", text };
}

/**
 * Streamed form of a text block's citations: one `citations_delta` per
 * citation, after the block's text deltas and before its `content_block_stop`,
 * as in the Anthropic citations streaming example. Nothing when it has none.
 */
function claudeCitationDeltas(citations: object[], index: number): ClaudeSSEEvent[] {
  return citations.map((citation) => ({
    type: "content_block_delta",
    index,
    delta: { type: "citations_delta", citation },
  }));
}

function buildClaudeTextStreamEvents(
  content: string,
  model: string,
  chunkSize: number,
  reasoning?: string,
  overrides?: ResponseOverrides,
  reasoningSignature?: string,
  redactedThinking?: LeadingThinking[],
): ClaudeSSEEvent[] {
  const msgId = overrides?.id ?? generateMessageId();
  const effectiveModel = overrides?.model ?? model;
  // Prefer a recorded real signature when one was captured; otherwise fall back
  // to the round-trip-safe placeholder.
  const signature = reasoningSignature ?? PLACEHOLDER_SIGNATURE;
  const events: ClaudeSSEEvent[] = [];

  // message_start
  events.push({
    type: "message_start",
    message: {
      id: msgId,
      type: "message",
      role: overrides?.role ?? "assistant",
      content: [],
      model: effectiveModel,
      stop_reason: null,
      stop_sequence: null,
      usage: renderAnthropicUsage(resolveAnthropicUsage(overrides), "messages-start"),
    },
  });

  let blockIndex = 0;

  // Redacted-thinking blocks lead the turn (before any thinking / text) to
  // satisfy the leading-block invariant on replay; see the helper for the
  // ordering caveat.
  blockIndex = pushRedactedThinkingStreamEvents(events, blockIndex, redactedThinking);

  // Thinking block (emitted before text when reasoning is present)
  if (reasoning !== undefined) {
    // Real Anthropic emits an empty `signature` on the thinking
    // `content_block_start`; the cryptographic signature arrives only via the
    // trailing `signature_delta`. Mirror that wire shape here.
    events.push({
      type: "content_block_start",
      index: blockIndex,
      content_block: { type: "thinking", thinking: "", signature: "" },
    });

    for (const slice of surrogateSafeChunks(reasoning, chunkSize)) {
      events.push({
        type: "content_block_delta",
        index: blockIndex,
        delta: { type: "thinking_delta", thinking: slice },
      });
    }

    events.push({
      type: "content_block_delta",
      index: blockIndex,
      delta: { type: "signature_delta", signature },
    });

    events.push({
      type: "content_block_stop",
      index: blockIndex,
    });

    blockIndex++;
  }

  // content_block_start (text)
  events.push({
    type: "content_block_start",
    index: blockIndex,
    content_block: { type: "text", text: "" },
  });

  // content_block_delta — text chunks
  for (const slice of surrogateSafeChunks(content, chunkSize)) {
    events.push({
      type: "content_block_delta",
      index: blockIndex,
      delta: { type: "text_delta", text: slice },
    });
  }

  events.push(...claudeCitationDeltas(claudeCitations(content, overrides), blockIndex));

  // content_block_stop
  events.push({
    type: "content_block_stop",
    index: blockIndex,
  });

  // message_delta
  events.push({
    type: "message_delta",
    delta: {
      stop_reason: claudeStopReason(overrides?.finishReason, "end_turn"),
      stop_sequence: null,
    },
    usage: renderAnthropicUsage(resolveAnthropicUsage(overrides), "messages-delta"),
  });

  // message_stop
  events.push({ type: "message_stop" });

  return events;
}

function buildClaudeToolCallStreamEvents(
  toolCalls: ToolCall[],
  model: string,
  chunkSize: number,
  logger: Logger,
  reasoning?: string,
  overrides?: ResponseOverrides,
  reasoningSignature?: string,
  redactedThinking?: LeadingThinking[],
  toolSearches: ServedToolSearch[] = [],
): ClaudeSSEEvent[] {
  // A tool-only turn has no text for `citations` to point at.
  resolveCitations("", overrides?.citations);
  const msgId = overrides?.id ?? generateMessageId();
  const effectiveModel = overrides?.model ?? model;
  // Prefer a recorded real signature when one was captured; otherwise fall back
  // to the round-trip-safe placeholder.
  const signature = reasoningSignature ?? PLACEHOLDER_SIGNATURE;
  const events: ClaudeSSEEvent[] = [];

  // message_start
  events.push({
    type: "message_start",
    message: {
      id: msgId,
      type: "message",
      role: overrides?.role ?? "assistant",
      content: [],
      model: effectiveModel,
      stop_reason: null,
      stop_sequence: null,
      usage: renderAnthropicUsage(resolveAnthropicUsage(overrides), "messages-start"),
    },
  });

  let blockIndex = 0;

  // Redacted-thinking blocks lead the turn (before thinking / tool_use blocks)
  // to satisfy the extended-thinking leading-block invariant on replay; see the
  // helper for the ordering caveat.
  blockIndex = pushRedactedThinkingStreamEvents(events, blockIndex, redactedThinking);

  // Optional thinking block (emitted before the tool_use blocks when reasoning
  // is present). Mirrors buildClaudeContentWithToolCallsStreamEvents exactly so
  // a pure-tool-call turn under extended thinking emits a leading thinking
  // block — without it, replaying the emitted turn under strict self-trips
  // `missing_thinking_first`.
  if (reasoning !== undefined) {
    // Real Anthropic emits an empty `signature` on the thinking
    // `content_block_start`; the cryptographic signature arrives only via the
    // trailing `signature_delta`. Mirror that wire shape here.
    events.push({
      type: "content_block_start",
      index: blockIndex,
      content_block: { type: "thinking", thinking: "", signature: "" },
    });

    for (const slice of surrogateSafeChunks(reasoning, chunkSize)) {
      events.push({
        type: "content_block_delta",
        index: blockIndex,
        delta: { type: "thinking_delta", thinking: slice },
      });
    }

    events.push({
      type: "content_block_delta",
      index: blockIndex,
      delta: { type: "signature_delta", signature },
    });

    events.push({
      type: "content_block_stop",
      index: blockIndex,
    });

    blockIndex++;
  }

  // Server-side tool searches, after the thinking and before the calls to the tools they found.
  events.push(...toolSearchStreamEvents(toolSearches, blockIndex, chunkSize));
  blockIndex += 2 * toolSearches.length;

  for (const tc of toolCalls) {
    const toolUseId = tc.id || generateToolUseId();

    // Preserve malformed arguments on the streaming string wire.
    const args = servedToolArgs(tc, "string", logger);
    const argsJson = args.text;

    // content_block_start
    events.push({
      type: "content_block_start",
      index: blockIndex,
      content_block: {
        type: "tool_use",
        id: toolUseId,
        name: tc.name,
        input: {},
      },
    });

    // content_block_delta — input_json_delta chunks
    for (const slice of surrogateSafeChunks(argsJson, chunkSize)) {
      events.push({
        type: "content_block_delta",
        index: blockIndex,
        delta: { type: "input_json_delta", partial_json: slice },
      });
    }

    // content_block_stop
    events.push({
      type: "content_block_stop",
      index: blockIndex,
    });

    blockIndex++;
  }

  // message_delta
  events.push({
    type: "message_delta",
    delta: {
      stop_reason: claudeStopReason(overrides?.finishReason, "tool_use"),
      stop_sequence: null,
    },
    usage: renderAnthropicUsage(resolveAnthropicUsage(overrides), "messages-delta"),
  });

  // message_stop
  events.push({ type: "message_stop" });

  return events;
}

// Non-streaming response builders

/**
 * Push faithful Anthropic `redacted_thinking` content blocks (each a
 * `{ type: "redacted_thinking", data }`) onto a non-streaming content array, in
 * recorded order. No-op when `redactedThinking` is empty/absent, so no blocks
 * are added.
 *
 * Leading placement keeps the turn round-trip-safe for the extended-thinking
 * leading-block invariant. It does NOT reproduce real Anthropic's block order:
 * aimock joins all plaintext reasoning into one block and emits all redacted
 * blocks ahead of it, whereas real Anthropic interleaves `thinking` and
 * `redacted_thinking` in occurrence order. The interleaving is not preserved.
 */
function pushRedactedThinkingBlocks(
  contentBlocks: object[],
  redactedThinking: LeadingThinking[] | undefined,
): void {
  for (const block of redactedThinking ?? []) {
    contentBlocks.push(
      typeof block === "string"
        ? { type: "redacted_thinking", data: block }
        : { type: "thinking", thinking: block.thinking, signature: block.signature },
    );
  }
}

function buildClaudeTextResponse(
  content: string,
  model: string,
  reasoning?: string,
  overrides?: ResponseOverrides,
  reasoningSignature?: string,
  redactedThinking?: LeadingThinking[],
): object {
  const contentBlocks: object[] = [];

  // Redacted-thinking blocks lead the content array (before thinking / text);
  // see the helper for the ordering caveat.
  pushRedactedThinkingBlocks(contentBlocks, redactedThinking);

  if (reasoning !== undefined) {
    contentBlocks.push({
      type: "thinking",
      thinking: reasoning,
      // Prefer a recorded real signature; otherwise the round-trip-safe placeholder.
      signature: reasoningSignature ?? PLACEHOLDER_SIGNATURE,
    });
  }

  contentBlocks.push(claudeTextBlock(content, claudeCitations(content, overrides)));

  return {
    id: overrides?.id ?? generateMessageId(),
    type: "message",
    role: overrides?.role ?? "assistant",
    content: contentBlocks,
    model: overrides?.model ?? model,
    stop_reason: claudeStopReason(overrides?.finishReason, "end_turn"),
    stop_sequence: null,
    usage: renderAnthropicUsage(resolveAnthropicUsage(overrides), "messages-final"),
  };
}

function buildClaudeToolCallResponse(
  toolCalls: ToolCall[],
  model: string,
  logger: Logger,
  reasoning?: string,
  overrides?: ResponseOverrides,
  reasoningSignature?: string,
  redactedThinking?: LeadingThinking[],
  toolSearches: ServedToolSearch[] = [],
): object {
  // A tool-only turn has no text for `citations` to point at.
  resolveCitations("", overrides?.citations);
  const contentBlocks: object[] = [];

  // Redacted-thinking blocks lead the content array (before thinking / tool_use)
  // to satisfy the leading-block invariant on replay; see the helper for the
  // ordering caveat.
  pushRedactedThinkingBlocks(contentBlocks, redactedThinking);

  // Leading thinking block when reasoning is present — mirrors
  // buildClaudeContentWithToolCallsResponse so a pure-tool-call turn under
  // extended thinking carries the same leading thinking block.
  if (reasoning !== undefined) {
    contentBlocks.push({
      type: "thinking",
      thinking: reasoning,
      // Prefer a recorded real signature; otherwise the round-trip-safe placeholder.
      signature: reasoningSignature ?? PLACEHOLDER_SIGNATURE,
    });
  }

  // Server-side tool searches, after the thinking and before the calls to the tools they found.
  contentBlocks.push(...toolSearches.flatMap(toolSearchContentBlocks));

  for (const tc of toolCalls) {
    const args = servedToolArgs(tc, "object", logger);
    const argsObj = args.value;
    contentBlocks.push({
      type: "tool_use",
      id: tc.id || generateToolUseId(),
      name: tc.name,
      input: argsObj,
    });
  }

  return {
    id: overrides?.id ?? generateMessageId(),
    type: "message",
    role: overrides?.role ?? "assistant",
    content: contentBlocks,
    model: overrides?.model ?? model,
    stop_reason: claudeStopReason(overrides?.finishReason, "tool_use"),
    stop_sequence: null,
    usage: renderAnthropicUsage(resolveAnthropicUsage(overrides), "messages-final"),
  };
}

function buildClaudeContentWithToolCallsStreamEvents(
  content: string,
  toolCalls: ToolCall[],
  model: string,
  chunkSize: number,
  logger: Logger,
  reasoning?: string,
  overrides?: ResponseOverrides,
  reasoningSignature?: string,
  redactedThinking?: LeadingThinking[],
  blocks?: FixtureBlock[],
  toolSearches: ServedToolSearch[] = [],
): ClaudeSSEEvent[] {
  const msgId = overrides?.id ?? generateMessageId();
  const effectiveModel = overrides?.model ?? model;
  // Prefer a recorded real signature when one was captured; otherwise fall back
  // to the round-trip-safe placeholder.
  const signature = reasoningSignature ?? PLACEHOLDER_SIGNATURE;
  const events: ClaudeSSEEvent[] = [];

  // message_start
  events.push({
    type: "message_start",
    message: {
      id: msgId,
      type: "message",
      role: overrides?.role ?? "assistant",
      content: [],
      model: effectiveModel,
      stop_reason: null,
      stop_sequence: null,
      usage: renderAnthropicUsage(resolveAnthropicUsage(overrides), "messages-start"),
    },
  });

  let blockIndex = 0;

  // Redacted-thinking blocks lead the turn (before thinking / text / tool_use);
  // see the helper for the ordering caveat. Applies to both the legacy and the
  // ordered-`blocks` paths.
  blockIndex = pushRedactedThinkingStreamEvents(events, blockIndex, redactedThinking);

  // Optional thinking block — also shared by both paths.
  if (reasoning !== undefined) {
    // Real Anthropic emits an empty `signature` on the thinking
    // `content_block_start`; the cryptographic signature arrives only via the
    // trailing `signature_delta`. Mirror that wire shape here.
    events.push({
      type: "content_block_start",
      index: blockIndex,
      content_block: { type: "thinking", thinking: "", signature: "" },
    });

    for (const slice of surrogateSafeChunks(reasoning, chunkSize)) {
      events.push({
        type: "content_block_delta",
        index: blockIndex,
        delta: { type: "thinking_delta", thinking: slice },
      });
    }

    events.push({
      type: "content_block_delta",
      index: blockIndex,
      delta: { type: "signature_delta", signature },
    });

    events.push({
      type: "content_block_stop",
      index: blockIndex,
    });

    blockIndex++;
  }

  if (blocks && blocks.length > 0) {
    // NEW PATH: stream `text`/`tool_use` content blocks in the fixture's array
    // order. Anthropic is fully tool-first capable — a `toolCall` block can take
    // a lower `index` than a `text` block. Content-block indices are assigned in
    // encounter order, continuing from any leading thinking/redacted blocks.
    const outcome = resolveFixtureBlockOutcome(blocks);
    const ordered = outcome.ordered;
    // Citation offsets index the joined text of every text block; each text
    // block carries only the citations that start inside it.
    const textCitations = claudeBlockCitations(
      ordered.flatMap((b) => (b.type === "text" ? [b.text] : [])),
      overrides,
    );
    let textPos = 0;
    // Server-side tool searches follow the turn's opening text block, or open the turn.
    const pushSearches = (): void => {
      events.push(...toolSearchStreamEvents(toolSearches, blockIndex, chunkSize));
      blockIndex += 2 * toolSearches.length;
    };
    if (ordered[0]?.type !== "text") pushSearches();

    for (const [position, block] of ordered.entries()) {
      if (block.type === "text") {
        events.push({
          type: "content_block_start",
          index: blockIndex,
          content_block: { type: "text", text: "" },
        });

        for (const slice of surrogateSafeChunks(block.text, chunkSize)) {
          events.push({
            type: "content_block_delta",
            index: blockIndex,
            delta: { type: "text_delta", text: slice },
          });
        }

        const citations = block.citations ?? textCitations[textPos];
        textPos++;
        events.push(...claudeCitationDeltas(citations ?? [], blockIndex));

        events.push({
          type: "content_block_stop",
          index: blockIndex,
        });

        blockIndex++;
        if (position === 0) pushSearches();
      } else {
        const toolUseId = block.id || generateToolUseId();

        const args = servedToolArgs(block, "string", logger);
        const argsJson = args.text;

        events.push({
          type: "content_block_start",
          index: blockIndex,
          content_block: {
            type: "tool_use",
            id: toolUseId,
            name: block.name,
            input: {},
          },
        });

        for (const slice of surrogateSafeChunks(argsJson, chunkSize)) {
          events.push({
            type: "content_block_delta",
            index: blockIndex,
            delta: { type: "input_json_delta", partial_json: slice },
          });
        }

        events.push({
          type: "content_block_stop",
          index: blockIndex,
        });

        blockIndex++;
      }
    }

    // message_delta
    events.push({
      type: "message_delta",
      delta: {
        stop_reason: claudeStopReason(
          overrides?.finishReason,
          outcome.hasToolCalls ? "tool_use" : "end_turn",
        ),
        stop_sequence: null,
      },
      usage: renderAnthropicUsage(resolveAnthropicUsage(overrides), "messages-delta"),
    });

    // message_stop
    events.push({ type: "message_stop" });

    return events;
  }

  // LEGACY PATH: text content block, then tool_use blocks in `toolCalls`
  // order. Reached only when `blocks` is absent; the leading
  // redacted-thinking/thinking blocks above are shared with the new path and
  // produce identical wire output here. Unchanged except that the text block
  // now ends with one `citations_delta` per fixture URL citation, if any.
  // Text content block
  events.push({
    type: "content_block_start",
    index: blockIndex,
    content_block: { type: "text", text: "" },
  });

  for (const slice of surrogateSafeChunks(content, chunkSize)) {
    events.push({
      type: "content_block_delta",
      index: blockIndex,
      delta: { type: "text_delta", text: slice },
    });
  }

  events.push(...claudeCitationDeltas(claudeCitations(content, overrides), blockIndex));

  events.push({
    type: "content_block_stop",
    index: blockIndex,
  });

  blockIndex++;

  // Server-side tool searches, between the text and the calls to the tools they found.
  events.push(...toolSearchStreamEvents(toolSearches, blockIndex, chunkSize));
  blockIndex += 2 * toolSearches.length;

  // Tool use blocks
  for (const tc of toolCalls) {
    const toolUseId = tc.id || generateToolUseId();

    const args = servedToolArgs(tc, "string", logger);
    const argsJson = args.text;

    events.push({
      type: "content_block_start",
      index: blockIndex,
      content_block: {
        type: "tool_use",
        id: toolUseId,
        name: tc.name,
        input: {},
      },
    });

    for (const slice of surrogateSafeChunks(argsJson, chunkSize)) {
      events.push({
        type: "content_block_delta",
        index: blockIndex,
        delta: { type: "input_json_delta", partial_json: slice },
      });
    }

    events.push({
      type: "content_block_stop",
      index: blockIndex,
    });

    blockIndex++;
  }

  // message_delta
  events.push({
    type: "message_delta",
    delta: {
      stop_reason: claudeStopReason(overrides?.finishReason, "tool_use"),
      stop_sequence: null,
    },
    usage: renderAnthropicUsage(resolveAnthropicUsage(overrides), "messages-delta"),
  });

  // message_stop
  events.push({ type: "message_stop" });

  return events;
}

function buildClaudeContentWithToolCallsResponse(
  content: string,
  toolCalls: ToolCall[],
  model: string,
  logger: Logger,
  reasoning?: string,
  overrides?: ResponseOverrides,
  reasoningSignature?: string,
  redactedThinking?: LeadingThinking[],
  blocks?: FixtureBlock[],
  toolSearches: ServedToolSearch[] = [],
): object {
  const contentBlocks: object[] = [];
  const searchBlocks = toolSearches.flatMap(toolSearchContentBlocks);

  // Redacted-thinking blocks lead the content array (before thinking / text /
  // tool_use); see the helper for the ordering caveat.
  pushRedactedThinkingBlocks(contentBlocks, redactedThinking);

  if (reasoning !== undefined) {
    contentBlocks.push({
      type: "thinking",
      thinking: reasoning,
      // Prefer a recorded real signature; otherwise the round-trip-safe placeholder.
      signature: reasoningSignature ?? PLACEHOLDER_SIGNATURE,
    });
  }

  // Build a tool_use content block from a fixture tool call, parsing its
  // string `arguments` into the object `input` Anthropic emits. Malformed
  // JSON cannot be represented on this object wire and must fail explicitly.
  const toolUseBlock = (tc: { name: string; arguments: string; id?: string }): object => {
    const args = servedToolArgs(tc, "object", logger);
    const argsObj = args.value;
    return {
      type: "tool_use",
      id: tc.id || generateToolUseId(),
      name: tc.name,
      input: argsObj,
    };
  };

  let blockHasTools: boolean | undefined;
  if (blocks && blocks.length > 0) {
    // NEW PATH: the non-streaming `content[]` array is positionally observable,
    // so emit `text`/`tool_use` content blocks in the fixture's ARRAY ORDER
    // (after any leading redacted/thinking blocks). A toolCall block before a
    // text block therefore yields a tool_use ahead of the text — matching the
    // streaming path for the same `blocks` fixture.
    const outcome = resolveFixtureBlockOutcome(blocks);
    const ordered = outcome.ordered;
    // Citation offsets index the joined text of every text block; each text
    // block carries only the citations that start inside it.
    const textCitations = claudeBlockCitations(
      ordered.flatMap((b) => (b.type === "text" ? [b.text] : [])),
      overrides,
    );
    let textPos = 0;
    blockHasTools = outcome.hasToolCalls;
    // Server-side tool searches follow the turn's opening text block, or open the turn.
    if (ordered[0]?.type !== "text") contentBlocks.push(...searchBlocks);
    for (const [position, block] of ordered.entries()) {
      if (block.type === "text") {
        const citations = block.citations ?? textCitations[textPos];
        textPos++;
        contentBlocks.push(claudeTextBlock(block.text, citations ?? []));
        if (position === 0) contentBlocks.push(...searchBlocks);
      } else {
        contentBlocks.push(
          toolUseBlock({ name: block.name, arguments: block.arguments, id: block.id }),
        );
      }
    }
  } else {
    // LEGACY PATH: text content block, then tool_use blocks. Unchanged except
    // that the text block now carries `citations` when the fixture has URL
    // citations.
    contentBlocks.push(claudeTextBlock(content, claudeCitations(content, overrides)));
    // Server-side tool searches, between the text and the calls to the tools they found.
    contentBlocks.push(...searchBlocks);
    for (const tc of toolCalls) {
      contentBlocks.push(toolUseBlock(tc));
    }
  }

  return {
    id: overrides?.id ?? generateMessageId(),
    type: "message",
    role: overrides?.role ?? "assistant",
    content: contentBlocks,
    model: overrides?.model ?? model,
    stop_reason: claudeStopReason(
      overrides?.finishReason,
      blockHasTools === false ? "end_turn" : "tool_use",
    ),
    stop_sequence: null,
    usage: renderAnthropicUsage(resolveAnthropicUsage(overrides), "messages-final"),
  };
}

/** Internal Claude-family prepared output; the transport owns delivery and journaling. */
export type PreparedClaudeMisbehavior = {
  plan: MisbehaviorPlan;
  /** The reasoning the reply serves: the fault's for reasoning-only, else the model-gated fixture reasoning. */
  reasoning: string | undefined;
  usage: { input_tokens: number; output_tokens: number };
} & ({ stream: true; events: ClaudeSSEEvent[] } | { stream: false; body: object });

/**
 * Prepare an already-selected Claude fault once for Messages or InvokeModel.
 * IDs, canonical served arguments and usage describe the full emitted output,
 * even when the transport later interrupts delivery. Never mutates the plan.
 */
export function prepareClaudeMisbehavior(
  plan: MisbehaviorPlan,
  context: {
    request: ChatCompletionRequest;
    stream: boolean;
    chunkSize: number;
    logger: Logger;
    strict: boolean;
    /**
     * Emit fixture `citations`. Only the Anthropic Messages endpoint does;
     * Bedrock InvokeModel shares these builders but serves no citations.
     */
    citations: boolean;
    /** Sign the served thinking block (Messages: bound to the request; see thinking-binding.ts). */
    sign?: (thinking: string, recorded?: string) => string;
    /** Server-side tool searches the reply serves (Messages only; see claude-tool-search.ts). */
    toolSearches?: ServedToolSearch[];
  },
): PreparedClaudeMisbehavior {
  const response = plan.response;
  if (!(
    isTextResponse(response) ||
    isToolCallResponse(response) ||
    isCombinedFixtureResponse(response)
  )) {
    throw new TypeError("Claude misbehavior requires a chat response");
  }
  const outcome =
    isCombinedFixtureResponse(response) && response.blocks?.length
      ? resolveFixtureBlockOutcome(response.blocks)
      : undefined;
  const calls = outcome?.toolCalls ?? ("toolCalls" in response ? (response.toolCalls ?? []) : []);
  const toolCalls = calls.map((call, index) => ({
    ...call,
    // Captured Claude max_tokens tool output has input {}, even for a cut JSON prefix.
    ...(!context.stream &&
    plan.summary.fault === "stop-length-mid-tool" &&
    index === plan.summary.target?.index
      ? { arguments: "{}" }
      : {}),
    ...(index === plan.duplicateId?.destinationIndex ? {} : { id: call.id || generateToolUseId() }),
  }));
  if (plan.duplicateId) {
    toolCalls[plan.duplicateId.destinationIndex].id = toolCalls[plan.duplicateId.sourceIndex].id;
  }
  let preparedResponse: FixtureResponse = { ...response };
  delete preparedResponse.usage;
  if (outcome) {
    let index = 0;
    preparedResponse = {
      ...preparedResponse,
      content: outcome.content,
      toolCalls,
      blocks: outcome.ordered.map((block) => {
        if (block.type !== "text") return { ...block, ...toolCalls[index++] };
        // A text block's native citations follow the same `citations` rule.
        const { citations, ...text } = block;
        return context.citations && citations !== undefined ? { ...text, citations } : text;
      }),
    };
  } else if ("toolCalls" in response) {
    preparedResponse = { ...preparedResponse, toolCalls };
  }
  const servedToolCalls = toolCalls.map((call) => {
    const args = toolArgsForWire(call);
    return {
      name: call.name,
      id: call.id,
      arguments: args.kind === "parsed" ? args.text : args.raw,
    };
  });
  const preparedPlan: MisbehaviorPlan = {
    ...plan,
    response: preparedResponse,
    summary: { ...plan.summary, servedToolCalls },
  };
  const reasoning =
    plan.summary.fault === "reasoning-only"
      ? (plan.reasoning ?? "")
      : resolveReasoningForModel(
          response.reasoning,
          context.request.model,
          context.strict,
          context.logger,
          response.reasoningSignature,
        );
  const resolvedArtifacts = resolveReasoningArtifactsForModel(
    response.reasoningSignature,
    response.redactedThinking,
    context.request.model,
    context.strict,
    context.logger,
  );
  const artifacts =
    context.sign &&
    reasoning !== undefined &&
    (reasoning || plan.summary.fault === "reasoning-only")
      ? {
          ...resolvedArtifacts,
          reasoningSignature: context.sign(reasoning, resolvedArtifacts.reasoningSignature),
        }
      : resolvedArtifacts;
  const content = outcome?.content ?? ("content" in response ? (response.content ?? "") : "");
  const resolvedUsage = resolveAnthropicUsage(undefined, {
    inputTokens: estimateRequestPromptTokens(context.request),
    outputTokens: estimateTokens(
      content +
        servedToolCalls.map((call) => call.name + call.arguments).join("") +
        (reasoning ?? "") +
        (plan.refusal ?? ""),
    ),
  });
  const usage = renderAnthropicUsage(resolvedUsage, "messages-final", "applied-misbehavior");
  const { citations, ...rest } = extractOverrides(response);
  const overrides = {
    ...rest,
    ...(context.citations ? { citations } : {}),
    ...(plan.stop === "length" ? { finishReason: "length" } : {}),
    usage,
  };
  const model = context.request.model;
  if (plan.summary.fault === "reasoning-only") {
    // Approved modeled K9: native thinking-only exhaustion was not captured.
    // Preserve an explicitly empty thought as a thinking block, never text.
    const thought = reasoning ?? "";
    const signature = artifacts.reasoningSignature ?? PLACEHOLDER_SIGNATURE;
    const body = {
      id: overrides.id ?? generateMessageId(),
      type: "message",
      role: overrides.role ?? "assistant",
      content: [{ type: "thinking", thinking: thought, signature }],
      model: overrides.model ?? model,
      stop_reason: "max_tokens",
      stop_sequence: null,
      usage,
    };
    if (!context.stream) return { reasoning, stream: false, body, plan: preparedPlan, usage };
    const events: ClaudeSSEEvent[] = [
      { type: "message_start", message: { ...body, content: [], stop_reason: null } },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "", signature: "" },
      },
    ];
    const size = Math.max(1, context.chunkSize);
    for (const slice of surrogateSafeChunks(thought, size)) {
      events.push({
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: slice },
      });
    }
    events.push(
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature } },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "max_tokens", stop_sequence: null },
        usage: renderAnthropicUsage(resolvedUsage, "messages-delta", "applied-misbehavior"),
      },
      { type: "message_stop" },
    );
    return { reasoning, stream: true, events, plan: preparedPlan, usage };
  }
  const empty = plan.summary.fault === "empty-response" || plan.summary.fault === "refusal";
  if (empty) {
    const stop = plan.stop === "refusal" ? "refusal" : "end_turn";
    const detail =
      plan.stop === "refusal"
        ? {
            stop_details: {
              type: "refusal",
              category: plan.refusalCategory ?? null,
              explanation: plan.refusal ?? "",
            },
          }
        : {};
    const body = {
      id: overrides.id ?? generateMessageId(),
      type: "message",
      role: overrides.role ?? "assistant",
      content: [],
      model: overrides.model ?? model,
      stop_reason: stop,
      stop_sequence: null,
      ...detail,
      usage,
    };
    if (!context.stream) return { reasoning, stream: false, body, plan: preparedPlan, usage };
    const events: ClaudeSSEEvent[] = [
      {
        type: "message_start",
        message: {
          ...body,
          stop_reason: null,
          ...("stop_details" in detail ? { stop_details: undefined } : {}),
        },
      },
      {
        type: "message_delta",
        delta: { stop_reason: stop, stop_sequence: null, ...detail },
        usage: renderAnthropicUsage(resolvedUsage, "messages-delta", "applied-misbehavior"),
      },
      { type: "message_stop" },
    ];
    return { reasoning, stream: true, events, plan: preparedPlan, usage };
  }
  if (context.stream) {
    const args = [
      reasoning,
      overrides,
      artifacts.reasoningSignature,
      artifacts.redactedThinking,
    ] as const;
    const events = isCombinedFixtureResponse(preparedResponse)
      ? buildClaudeContentWithToolCallsStreamEvents(
          preparedResponse.content ?? "",
          toolCalls,
          model,
          Math.max(1, context.chunkSize),
          context.logger,
          ...args,
          preparedResponse.blocks,
          context.toolSearches,
        )
      : isToolCallResponse(preparedResponse)
        ? buildClaudeToolCallStreamEvents(
            toolCalls,
            model,
            Math.max(1, context.chunkSize),
            context.logger,
            ...args,
            context.toolSearches,
          )
        : buildClaudeTextStreamEvents(content, model, Math.max(1, context.chunkSize), ...args);
    if (plan.summary.fault === "stop-length-mid-tool") {
      // Captured Claude max_tokens output omits the cut tool's block stop.
      // Earlier completed blocks retain their stops, including when IDs repeat.
      const cutIndex = events.filter(
        (event) =>
          event.type === "content_block_start" &&
          isJsonObject(event.content_block) &&
          event.content_block.type === "tool_use",
      )[plan.target?.index ?? 0]?.index;
      return {
        reasoning,
        stream: true,
        events: events.filter(
          (event) => !(event.type === "content_block_stop" && event.index === cutIndex),
        ),
        plan: preparedPlan,
        usage,
      };
    }
    return { reasoning, stream: true, events, plan: preparedPlan, usage };
  }
  const args = [
    reasoning,
    overrides,
    artifacts.reasoningSignature,
    artifacts.redactedThinking,
  ] as const;
  const body = isCombinedFixtureResponse(preparedResponse)
    ? buildClaudeContentWithToolCallsResponse(
        preparedResponse.content ?? "",
        toolCalls,
        model,
        context.logger,
        ...args,
        preparedResponse.blocks,
        context.toolSearches,
      )
    : isToolCallResponse(preparedResponse)
      ? buildClaudeToolCallResponse(toolCalls, model, context.logger, ...args, context.toolSearches)
      : buildClaudeTextResponse(content, model, ...args);
  return { reasoning, stream: false, body, plan: preparedPlan, usage };
}

// ─── Request handler ────────────────────────────────────────────────────────

export async function handleMessages(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  raw: string,
  fixtures: Fixture[],
  journal: Journal,
  defaults: HandlerDefaults,
  setCorsHeaders: (res: http.ServerResponse) => void,
): Promise<void> {
  const { logger } = defaults;
  setCorsHeaders(res);

  // Resolve here so exported direct calls obey the same policy as server routes.
  const policy = resolvePolicy(defaults, req.headers);
  const missingHeader =
    policy.requiredHeaders === "enforce"
      ? missingRequiredHeader("messages", req.headers)
      : undefined;
  if (missingHeader) {
    const { id: requestId } = resolveRequestId(req.headers);
    req.headers["x-request-id"] = requestId;
    res.setHeader("X-Request-Id", requestId);
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/messages",
      headers: flattenHeaders(req.headers),
      body: null,
      response: {
        status: 400,
        fixture: null,
        source: "internal",
        ...strictOverrideField(defaults.strict, req.headers),
      },
    });
    writeErrorResponse(
      res,
      400,
      renderError("messages", "thinking", {
        message: `${missingHeader}: header is required`,
        requestId,
      }).body,
    );
    return;
  }

  let claudeReq: ClaudeRequest;
  try {
    claudeReq = JSON.parse(raw) as ClaudeRequest;
  } catch (parseErr) {
    const detail = parseErr instanceof Error ? parseErr.message : "unknown";
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/messages",
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("messages", "validation", {
        message: `Malformed JSON: ${detail}`,
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // Reject bodies that parsed but are not a JSON object (e.g. `null`) before
  // touching fields — otherwise `claudeReq.thinking` throws a TypeError that
  // surfaces as a 500 instead of a 400.
  if (!isJsonObject(claudeReq)) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/messages",
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("messages", "validation", {
        message: "Request body must be a JSON object",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // From here on, each journal entry keeps the body as the client sent it.
  journal = journal.withEntryFields({ requestBody: claudeReq });

  const messagesError = !Array.isArray(claudeReq.messages)
    ? "messages must be an array"
    : claudeReq.messages.some((message) => !isJsonObject(message))
      ? "messages entries must be JSON objects"
      : claudeReq.messages.some(
            (message) =>
              (message.role === "user" || message.role === "assistant") &&
              typeof message.content === "number",
          )
        ? "messages content must be a string or an array of content blocks"
        : null;
  if (messagesError) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/messages",
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("messages", "validation", {
        message: messagesError,
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // `policy.toolResultPairing` and `policy.cacheControlLimit`: refuse unpaired tool results and too
  // many `cache_control` blocks as the API does. Not when a fixture miss would be proxied to
  // Anthropic: there the real API is the judge.
  const checksPairing = policy.toolResultPairing === "enforce";
  const checksCacheControl = policy.cacheControlLimit === "enforce";
  const judgedHere =
    (checksPairing || checksCacheControl) &&
    !(
      defaults.record?.providers.anthropic &&
      resolveRequestDecisions(defaults.strict, req.headers).upstream
    );
  const pairingViolation =
    judgedHere && checksPairing ? toolResultPairingViolation(claudeReq) : undefined;
  const policyViolation =
    pairingViolation ??
    (judgedHere && checksCacheControl ? cacheControlLimitViolation(claudeReq) : undefined);
  if (policyViolation) {
    const { id: requestId } = resolveRequestId(req.headers);
    req.headers["x-request-id"] = requestId;
    res.setHeader("X-Request-Id", requestId);
    logger.error(`${pairingViolation ? "TOOL RESULTS" : "CACHE CONTROL"}: ${policyViolation}`);
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/messages",
      headers: flattenHeaders(req.headers),
      body: null,
      response: {
        status: 400,
        fixture: null,
        source: "internal",
        ...strictOverrideField(defaults.strict, req.headers),
      },
    });
    writeErrorResponse(
      res,
      400,
      renderError("messages", "thinking", { message: policyViolation, requestId }).body,
    );
    return;
  }

  // Sampling parameters the model refuses: any but a default `temperature` from Claude 4.7 on, and
  // `temperature` with `top_p` on Opus 4.1 to 4.6 (sampling-params.ts):
  // strict ON → 400 as the API answers, strict OFF → warn + replay. In record mode the real API is
  // the judge.
  const samplingViolation = defaults.record ? null : samplingParamsViolation(claudeReq);
  if (samplingViolation) {
    if (resolveRequestDecisions(defaults.strict, req.headers).samplingRejection) {
      logger.error(`SAMPLING: ${samplingViolation}`);
      journal.add({
        method: req.method ?? "POST",
        path: req.url ?? "/v1/messages",
        headers: flattenHeaders(req.headers),
        body: null,
        response: {
          status: 400,
          fixture: null,
          ...strictOverrideField(defaults.strict, req.headers),
        },
      });
      writeErrorResponse(
        res,
        400,
        renderError("messages", "thinking", { message: samplingViolation }).body,
      );
      return;
    }
    logger.warn(`SAMPLING: ${samplingViolation} (strict off — replaying anyway)`);
  }

  // Extended-thinking invariant validation. The validator runs whenever
  // thinking is enabled (it self-short-circuits to null otherwise). On a
  // detected violation: strict ON → 400, strict OFF → warn + replay. Mirrors
  // the real Anthropic API, which 400s on these.
  const thinkingViolation = validateThinkingInvariants(claudeReq);
  if (thinkingViolation) {
    const effectiveStrict = resolveRequestDecisions(defaults.strict, req.headers).thinkingRejection;
    const violationMessage = thinkingViolationMessage(thinkingViolation);
    if (effectiveStrict) {
      logger.error(`THINKING: ${violationMessage}`);
      journal.add({
        method: req.method ?? "POST",
        path: req.url ?? "/v1/messages",
        headers: flattenHeaders(req.headers),
        body: null,
        response: {
          status: 400,
          fixture: null,
          ...strictOverrideField(defaults.strict, req.headers),
        },
      });
      writeErrorResponse(
        res,
        400,
        renderError("messages", "thinking", { message: violationMessage }).body,
      );
      return;
    }
    logger.warn(`THINKING: ${violationMessage} (strict off — replaying anyway)`);
    // Fall through to existing match/replay behavior.
  }

  // Signed thinking sent back: a signature aimock issued (or a recorded one), unchanged, about the
  // same conversation (see thinking-binding.ts). In record mode the real API is the judge.
  // Under the binding-controls beta the answer lists what was dropped (`input_transformations`).
  const bindingBeta = hasThinkingBindingBeta(req.headers["anthropic-beta"]);
  let inputTransformations: { type: string; path: string; reason: string }[] | undefined =
    bindingBeta ? [] : undefined;
  if (!defaults.record) {
    const check = checkThinkingBlocks(claudeReq, fixtureThinkingSignatures(fixtures), bindingBeta);
    if (check.ok && check.dropped.length > 0) {
      inputTransformations = check.dropped.map((path) => ({
        type: "thinking_dropped",
        path,
        reason: "prefix_binding_mismatch",
      }));
      journal = journal.withEntryFields({ requestBody: claudeReq, inputTransformations });
    }
    if (!check.ok) {
      if (resolveRequestDecisions(defaults.strict, req.headers).thinkingRejection) {
        logger.error(`THINKING: ${check.message}`);
        journal.add({
          method: req.method ?? "POST",
          path: req.url ?? "/v1/messages",
          headers: flattenHeaders(req.headers),
          body: null,
          response: {
            status: 400,
            fixture: null,
            ...strictOverrideField(defaults.strict, req.headers),
          },
        });
        writeErrorResponse(
          res,
          400,
          renderError("messages", "thinking", { message: check.message }).body,
        );
        return;
      }
      logger.warn(`THINKING: ${check.message} (strict off — replaying anyway)`);
    }
  }

  // A `tool_result` for a server tool's `srvtoolu_...` id: the API rejects the request (the
  // server tool's result is the API's own block). Strict ON → that 400; strict OFF → warn + replay.
  const serverToolResult = serverToolResultViolation(claudeReq.messages);
  if (serverToolResult) {
    if (resolveRequestDecisions(defaults.strict, req.headers).strict) {
      logger.error(`SERVER TOOL: ${serverToolResult}`);
      journal.add({
        method: req.method ?? "POST",
        path: req.url ?? "/v1/messages",
        headers: flattenHeaders(req.headers),
        body: null,
        response: {
          status: 400,
          fixture: null,
          ...strictOverrideField(defaults.strict, req.headers),
        },
      });
      // The "thinking" template is Anthropic's own 400 shape: `{ type: "error", error: {...} }`.
      writeErrorResponse(
        res,
        400,
        renderError("messages", "thinking", { message: serverToolResult }).body,
      );
      return;
    }
    logger.warn(`SERVER TOOL: ${serverToolResult} (strict off — replaying anyway)`);
  }

  // Mirror the converter's consumption gate: inert tools values remain tolerated.
  // Reject only shapes that would throw while mapping native tool definitions.
  if (claudeReq.tools && claudeReq.tools.length > 0) {
    const toolsError = !Array.isArray(claudeReq.tools)
      ? "tools must be an array"
      : claudeReq.tools.some((tool) => tool === null)
        ? "tools entries must not be null"
        : null;
    if (toolsError) {
      journal.add({
        method: req.method ?? "POST",
        path: req.url ?? "/v1/messages",
        headers: flattenHeaders(req.headers),
        body: null,
        response: { status: 400, fixture: null },
      });
      writeErrorResponse(
        res,
        400,
        renderError("messages", "validation", {
          message: toolsError,
          type: "invalid_request_error",
        }).body,
      );
      return;
    }
  }

  // Convert to ChatCompletionRequest for fixture matching
  const completionReq = claudeToCompletionRequest(claudeReq);
  completionReq._context = getContext(req);
  attachSentRequest(completionReq, req, claudeReq, raw);

  const testId = getTestId(req);
  const { fixture, skippedBySequenceOrTurn } = matchFixtureDiagnostic(
    fixtures,
    completionReq,
    journal.getFixtureMatchCountsForTest(testId),
    defaults.requestTransform,
    // Record mode proxies on a miss to capture a fresh turn (see record gate
    // below), so keep turnIndex strict to prevent an earlier-turn fixture from
    // shadowing a longer request and skipping the new turn's recording.
    { ...recordMatchOptions(!!defaults.record, defaults.logger), wire: "anthropic" },
  );

  if (fixture) {
    journal.incrementFixtureMatchCount(fixture, fixtures, testId);
    logger.debug(`Fixture matched: ${JSON.stringify(fixture.match).slice(0, 120)}`);
  } else {
    const lastUserMsg = completionReq.messages.filter((m) => m.role === "user").pop();
    const snippet =
      typeof lastUserMsg?.content === "string" ? lastUserMsg.content.slice(0, 80) : "";
    logger.debug(
      `No fixture matched for request (model=${completionReq.model ?? "?"}, msg="${snippet}")`,
    );
  }

  if (
    await applyChaosAsync(
      res,
      fixture,
      defaults.chaos,
      req.headers,
      req.url,
      journal,
      {
        method: req.method ?? "POST",
        path: req.url ?? "/v1/messages",
        headers: flattenHeaders(req.headers),
        body: completionReq,
      },
      fixture ? "fixture" : "proxy",
      defaults.registry,
      defaults.logger,
    )
  )
    return;

  if (!fixture) {
    const effectiveStrict = resolveRequestDecisions(defaults.strict, req.headers).fixtureMiss;
    if (effectiveStrict) {
      const strictStatus = 503;
      const strictMessage = strictNoMatchMessage(skippedBySequenceOrTurn);
      logger.error(
        strictNoMatchLogLine(
          req.method ?? "POST",
          req.url ?? "/v1/messages",
          skippedBySequenceOrTurn,
        ),
      );
      journal.add({
        method: req.method ?? "POST",
        path: req.url ?? "/v1/messages",
        headers: flattenHeaders(req.headers),
        body: completionReq,
        response: {
          status: strictStatus,
          fixture: null,
          ...strictOverrideField(defaults.strict, req.headers),
        },
      });
      writeErrorResponse(
        res,
        strictStatus,
        renderError("messages", "strict-miss", {
          message: strictMessage,
          type: "invalid_request_error",
        }).body,
      );
      return;
    }
    if (defaults.record) {
      const { outcome, clientHungUp } = await withHangUpDetection(req, res, () =>
        proxyAndRecord(
          req,
          res,
          completionReq,
          "anthropic",
          req.url ?? "/v1/messages",
          fixtures,
          defaults,
          raw,
        ),
      );
      if (outcome === "handled_by_hook") return;
      if (outcome !== "not_configured") {
        journal.add({
          method: req.method ?? "POST",
          path: req.url ?? "/v1/messages",
          headers: flattenHeaders(req.headers),
          body: completionReq,
          response: {
            status: res.statusCode ?? 200,
            fixture: null,
            source: "proxy",
            ...proxyInterruption(res, clientHungUp),
          },
        });
        return;
      }
    }
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/messages",
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: {
        status: 404,
        fixture: null,
        ...strictOverrideField(defaults.strict, req.headers),
      },
    });
    writeErrorResponse(
      res,
      404,
      renderError("messages", "fixture-miss", {
        message: "No fixture matched",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  const response = await resolveResponse(fixture, completionReq);
  const misbehavior = planMisbehavior({
    wire: "anthropic",
    fixture,
    response,
    request: completionReq,
    stream: claudeReq.stream === true,
    emitsToolCallIds: true,
    defaults,
    rawHeaders: req.headers,
    url: req.url,
  });
  if (misbehavior.kind === "error") {
    const entry = journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/messages",
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: misbehavior.status, fixture },
    });
    recordMisbehaviorOutcome({ entry, summary: misbehavior.summary, defaults, testId });
    if (!misbehavior.summary?.evaluations.length) {
      logger.error(`POST /v1/messages: ${misbehavior.message}`);
    }
    writeErrorResponse(
      res,
      misbehavior.status,
      renderError("messages", "misbehavior", {
        type: misbehavior.status === 400 ? "invalid_request_error" : "api_error",
        code: misbehavior.code,
        message: misbehavior.message,
      }).body,
    );
    return;
  }
  const latency = fixture.latency ?? defaults.latency;
  const chunkSize = Math.max(1, fixture.chunkSize ?? defaults.chunkSize);
  const replaySpeed = fixture.replaySpeed ?? defaults.replaySpeed;
  const streamTiming = {
    latency,
    streamingProfile: fixture.streamingProfile,
    recordedTimings: fixture.recordedTimings,
    replaySpeed,
  };
  const jsonOpts = (payloadLength: number, duplicateId = false) => ({
    surface: "other" as const,
    payloadLength,
    chunkSize,
    recordedTimings: fixture.recordedTimings,
    duplicateId,
    replaySpeed,
  });

  if (misbehavior.kind === "applied") {
    // Journal first, as the success branches do, so a fixture error thrown
    // below leaves a 500 entry that keeps the fixture. Record the fault only
    // once the reply is built: a thrown error is not a fault that was served.
    const entry = journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/messages",
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: 200, fixture },
    });
    // Safety net: the planner already skips a fixture with generated `files`
    // (they have no Anthropic Messages projection), so it is never faulted.
    // Reject here anyway, before any byte is written, if one gets through.
    rejectGeneratedFiles(misbehavior.response, "Anthropic Messages");
    const prepared = prepareClaudeMisbehavior(misbehavior, {
      request: completionReq,
      stream: claudeReq.stream === true,
      chunkSize,
      logger,
      strict: resolveRequestDecisions(defaults.strict, req.headers).reasoningSuppression,
      citations: true,
      sign: (thinking, recorded) => signThinking(claudeReq, thinking, recorded),
      toolSearches: resolveClaudeToolSearches(
        (misbehavior.response as { toolSearches?: ToolSearch[] }).toolSearches,
        claudeReq.tools,
        logger,
      ),
    });
    recordMisbehaviorOutcome({ entry, summary: prepared.plan.summary, defaults, testId });
    if (!prepared.stream) {
      const preparedBody = prepared.body;
      await deliverJson(
        res,
        entry,
        fixture,
        () => preparedBody,
        jsonOpts(
          misbehaviorPayloadLength(
            misbehavior,
            misbehavior.reasoning === undefined ? prepared.reasoning : undefined,
          ),
          !!misbehavior.duplicateId,
        ),
      );
    } else {
      await deliverStream(res, entry, fixture, typedSseCodec(), prepared.events, streamTiming);
    }
    return;
  }

  // Raw passthrough (#549): the authored events or JSON, framed for this wire.
  if (isRawResponse(response)) {
    await serveRawResponse({
      wire: "anthropic",
      stream: claudeReq.stream === true,
      req,
      res,
      fixture,
      response,
      body: completionReq,
      journal,
      defaults,
      testId,
      misbehaviorSummary: misbehavior.summary,
      errorWire: "messages",
    });
    return;
  }

  // Error response
  if (isErrorResponse(response)) {
    const status = response.status ?? 500;
    const journalEntry = journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/messages",
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status, fixture },
    });
    recordMisbehaviorOutcome({
      entry: journalEntry,
      summary: misbehavior.summary,
      defaults,
      testId,
    });
    // Anthropic-style error format: { type: "error", error: { type, message } }
    writeErrorResponse(res, status, renderError("messages", "fixture", response.error).body, {
      retryAfter: response.retryAfter,
    });
    return;
  }

  // Content + tool calls response (must be checked before text/tool-only branches)
  if (isCombinedFixtureResponse(response)) {
    if (response.webSearches?.length) {
      logger.warn(
        "webSearches in fixture response are not supported for Claude Messages API — ignoring",
      );
    }
    const fixtureOverrides = extractOverrides(response);
    const effectiveStrict = resolveRequestDecisions(
      defaults.strict,
      req.headers,
    ).reasoningSuppression;
    const effReasoning = resolveReasoningForModel(
      response.reasoning,
      completionReq.model,
      effectiveStrict,
      defaults.logger,
      response.reasoningSignature,
    );
    const { reasoningSignature: recordedSignature, redactedThinking: recordedRedacted } =
      resolveReasoningArtifactsForModel(
        response.reasoningSignature,
        response.redactedThinking,
        completionReq.model,
        effectiveStrict,
        defaults.logger,
      );
    // The served thinking blocks' signatures: issued by aimock (or the recorded ones), bound to
    // this request, so sending them back is checked as the API checks it.
    const { leading: effRedactedThinking, reasoningSignature: effReasoningSignature } =
      servedThinking(
        claudeReq,
        response.thinkingBlocks,
        recordedRedacted,
        effReasoning,
        recordedSignature,
      );
    // The real API always reports what the request cost: estimate it when the fixture scripts none.
    const overrides = withEstimatedUsage(
      fixtureOverrides,
      completionReq,
      servedPayloadLength(response, effReasoning),
    );
    const journalEntry = journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/messages",
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: 200, fixture },
    });
    recordMisbehaviorOutcome({
      entry: journalEntry,
      summary: misbehavior.summary,
      defaults,
      testId,
    });
    // Generated `files` have no Anthropic Messages projection: reject before any byte is written.
    rejectGeneratedFiles(response, "Anthropic Messages");
    const functionToolCalls = requireEmittedFunctionToolCalls(response, "Anthropic Messages");
    const toolSearches = resolveClaudeToolSearches(response.toolSearches, claudeReq.tools, logger);
    if (claudeReq.stream !== true) {
      await deliverJson(
        res,
        journalEntry,
        fixture,
        () =>
          withInputTransformations(
            buildClaudeContentWithToolCallsResponse(
              response.content ?? "",
              functionToolCalls,
              completionReq.model,
              logger,
              effReasoning,
              overrides,
              effReasoningSignature,
              effRedactedThinking,
              response.blocks,
              toolSearches,
            ),
            inputTransformations,
          ),
        jsonOpts(servedPayloadLength(response, effReasoning)),
      );
    } else {
      const events = buildClaudeContentWithToolCallsStreamEvents(
        response.content ?? "",
        functionToolCalls,
        completionReq.model,
        chunkSize,
        logger,
        effReasoning,
        overrides,
        effReasoningSignature,
        effRedactedThinking,
        response.blocks,
        toolSearches,
      );
      await deliverStream(
        res,
        journalEntry,
        fixture,
        typedSseCodec(),
        withInputTransformations(events, inputTransformations),
        streamTiming,
      );
    }
    return;
  }

  // Text response
  if (isTextResponse(response)) {
    if (response.webSearches?.length) {
      logger.warn(
        "webSearches in fixture response are not supported for Claude Messages API — ignoring",
      );
    }
    const fixtureOverrides = extractOverrides(response);
    const effectiveStrict = resolveRequestDecisions(
      defaults.strict,
      req.headers,
    ).reasoningSuppression;
    const effReasoning = resolveReasoningForModel(
      response.reasoning,
      completionReq.model,
      effectiveStrict,
      defaults.logger,
      response.reasoningSignature,
    );
    const { reasoningSignature: recordedSignature, redactedThinking: recordedRedacted } =
      resolveReasoningArtifactsForModel(
        response.reasoningSignature,
        response.redactedThinking,
        completionReq.model,
        effectiveStrict,
        defaults.logger,
      );
    // The served thinking blocks' signatures: issued by aimock (or the recorded ones), bound to
    // this request, so sending them back is checked as the API checks it.
    const { leading: effRedactedThinking, reasoningSignature: effReasoningSignature } =
      servedThinking(
        claudeReq,
        response.thinkingBlocks,
        recordedRedacted,
        effReasoning,
        recordedSignature,
      );
    // The real API always reports what the request cost: estimate it when the fixture scripts none.
    const overrides = withEstimatedUsage(
      fixtureOverrides,
      completionReq,
      servedPayloadLength(response, effReasoning),
    );
    const journalEntry = journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/messages",
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: 200, fixture },
    });
    recordMisbehaviorOutcome({
      entry: journalEntry,
      summary: misbehavior.summary,
      defaults,
      testId,
    });
    // Generated `files` have no Anthropic Messages projection: reject before any byte is written.
    rejectGeneratedFiles(response, "Anthropic Messages");
    if (claudeReq.stream !== true) {
      await deliverJson(
        res,
        journalEntry,
        fixture,
        () =>
          withInputTransformations(
            buildClaudeTextResponse(
              response.content,
              completionReq.model,
              effReasoning,
              overrides,
              effReasoningSignature,
              effRedactedThinking,
            ),
            inputTransformations,
          ),
        jsonOpts(servedPayloadLength(response, effReasoning)),
      );
    } else {
      const events = buildClaudeTextStreamEvents(
        response.content,
        completionReq.model,
        chunkSize,
        effReasoning,
        overrides,
        effReasoningSignature,
        effRedactedThinking,
      );
      await deliverStream(
        res,
        journalEntry,
        fixture,
        typedSseCodec(),
        withInputTransformations(events, inputTransformations),
        streamTiming,
      );
    }
    return;
  }

  // Tool call response
  if (isToolCallResponse(response)) {
    if (response.webSearches?.length) {
      logger.warn(
        "webSearches in fixture response are not supported for Claude Messages API — ignoring",
      );
    }
    const fixtureOverrides = extractOverrides(response);
    const effectiveStrict = resolveRequestDecisions(
      defaults.strict,
      req.headers,
    ).reasoningSuppression;
    const effReasoning = resolveReasoningForModel(
      response.reasoning,
      completionReq.model,
      effectiveStrict,
      defaults.logger,
      response.reasoningSignature,
    );
    const { reasoningSignature: recordedSignature, redactedThinking: recordedRedacted } =
      resolveReasoningArtifactsForModel(
        response.reasoningSignature,
        response.redactedThinking,
        completionReq.model,
        effectiveStrict,
        defaults.logger,
      );
    // The served thinking blocks' signatures: issued by aimock (or the recorded ones), bound to
    // this request, so sending them back is checked as the API checks it.
    const { leading: effRedactedThinking, reasoningSignature: effReasoningSignature } =
      servedThinking(
        claudeReq,
        response.thinkingBlocks,
        recordedRedacted,
        effReasoning,
        recordedSignature,
      );
    // The real API always reports what the request cost: estimate it when the fixture scripts none.
    const overrides = withEstimatedUsage(
      fixtureOverrides,
      completionReq,
      servedPayloadLength(response, effReasoning),
    );
    const journalEntry = journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/messages",
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: 200, fixture },
    });
    recordMisbehaviorOutcome({
      entry: journalEntry,
      summary: misbehavior.summary,
      defaults,
      testId,
    });
    // Generated `files` have no Anthropic Messages projection: reject before any byte is written.
    rejectGeneratedFiles(response, "Anthropic Messages");
    const functionToolCalls = requireEmittedFunctionToolCalls(response, "Anthropic Messages");
    const toolSearches = resolveClaudeToolSearches(response.toolSearches, claudeReq.tools, logger);
    if (claudeReq.stream !== true) {
      await deliverJson(
        res,
        journalEntry,
        fixture,
        () =>
          withInputTransformations(
            buildClaudeToolCallResponse(
              functionToolCalls,
              completionReq.model,
              logger,
              effReasoning,
              overrides,
              effReasoningSignature,
              effRedactedThinking,
              toolSearches,
            ),
            inputTransformations,
          ),
        jsonOpts(servedPayloadLength(response, effReasoning)),
      );
    } else {
      const events = buildClaudeToolCallStreamEvents(
        functionToolCalls,
        completionReq.model,
        chunkSize,
        logger,
        effReasoning,
        overrides,
        effReasoningSignature,
        effRedactedThinking,
        toolSearches,
      );
      await deliverStream(
        res,
        journalEntry,
        fixture,
        typedSseCodec(),
        withInputTransformations(events, inputTransformations),
        streamTiming,
      );
    }
    return;
  }

  // Unknown response type
  const journalEntry = journal.add({
    method: req.method ?? "POST",
    path: req.url ?? "/v1/messages",
    headers: flattenHeaders(req.headers),
    body: completionReq,
    response: { status: 500, fixture },
  });
  recordMisbehaviorOutcome({ entry: journalEntry, summary: misbehavior.summary, defaults, testId });
  writeErrorResponse(
    res,
    500,
    renderError("messages", "unknown-response", {
      message: "Fixture response did not match any known type",
      type: "server_error",
    }).body,
  );
}
