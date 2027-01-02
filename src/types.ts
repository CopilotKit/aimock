import type { MisbehaviorSummary } from "./misbehavior.js";
import type * as http from "node:http";
import type * as net from "node:net";
import type { Journal } from "./journal.js";
import type { LiveFixtureResponse, LiveOptions } from "./live-types.js";
import type { Logger } from "./logger.js";
import type { MetricsRegistry } from "./metrics.js";
import type { McpFakeAddOrigin, McpFakeAddResult } from "./mcp-fakes.js";
import type { StreamHoldRegistry } from "./response/hold.js";
import type { NormalizeRule } from "./normalize.js";

// aimock type definitions — shared across all provider adapters and the fixture router.

export interface Mountable {
  handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ): Promise<boolean>;
  handleUpgrade?(socket: net.Socket, head: Buffer, pathname: string): Promise<boolean>;
  health?(): { status: string; [key: string]: unknown };
  setJournal?(journal: Journal): void;
  setBaseUrl?(url: string): void;
  setRegistry?(registry: MetricsRegistry): void;
  /**
   * MCP fakes. A mount "is an MCPMock" for fakes if and only if it
   * implements `addMcpFakes`. Always appends. `origin` picks the entry-id
   * source and its counter: `file` keeps each block's `source` (`@<k>` load
   * counter); `code` / `control-api` is one run-time addition (`code#<n>` /
   * `control-api#<n>`). Returns the shadowed-entry warnings with the real
   * entry ids. When any block is bad, or the input holds no blocks, throws one
   * `FixtureLoadError` (an `McpFakesAddError` carrying every error found and
   * the warnings) and adds nothing.
   */
  addMcpFakes?(blocks: McpFakeSource[], origin: McpFakeAddOrigin): McpFakeAddResult;
  /** Unload every fake on this mount. The entry-id counters are kept. */
  clearMcpFakes?(): void;
  /** Reset fake consumption state for one test id, or for all when omitted. */
  resetScenarioState?(testId?: string): void;
  /** Hands an MCP mount a `Logger`. Nothing in the server calls it. */
  setLogger?(logger: Logger): void;
  /**
   * Hands a mount the host's stream hold registry, so its held streams are
   * listed and released through the host's `/__aimock/streams` routes.
   */
  setStreamHoldRegistry?(registry: StreamHoldRegistry): void;
}

/**
 * Stream hold: pause a streamed reply after `afterFrames` counted frames until
 * it is released through `POST /__aimock/streams/{id}/release` or
 * `releaseStream()`.
 */
export interface FixtureHold {
  /** Counted frames to send before the first hold. 0 = hold before the first counted frame. Required. */
  afterFrames: number;
  /** How long each hold may last before the stream is aborted. Default 30000, range 1..600000. */
  timeoutMs?: number;
}

/** The state of a stream that has a hold. */
export type StreamState = "streaming" | "held" | "completed" | "interrupted";

/** The surface a held stream is served on. */
export type StreamSurface =
  | "openai-chat"
  | "openai-responses"
  | "openai-responses-ws"
  | "anthropic-messages"
  | "gemini"
  | "gemini-interactions"
  | "bedrock-invoke"
  | "bedrock-converse"
  | "cohere"
  | "ollama"
  | "transcription"
  | "raw"
  | "openai-realtime"
  | "gemini-live"
  | "openai-live"
  | "a2a"
  | "mcp";

/** A snapshot of one stream that has a hold. */
export interface StreamInfo {
  id: string;
  journalId: string | null;
  surface: StreamSurface;
  testId: string;
  method: string;
  path: string;
  state: StreamState;
  framesSent: number;
  totalFrames: number;
  holdCount: number;
  heldSince: number | null;
  timeoutMs: number;
  interruptReason?: string;
}

/** Selects streams for `streams()` and `waitForHeld()`. */
export interface StreamFilter {
  id?: string;
  testId?: string;
  state?: StreamState;
  surface?: StreamSurface;
}

export interface ContentPart {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[] | null;
  name?: string;
  tool_calls?: ToolCallMessage[];
  /**
   * OpenAI Responses `custom_tool_call` history items. Set only when the
   * server runs with `responsesTools: "extended"`; the default ignores
   * custom tool call history, as earlier releases did.
   */
  custom_tool_calls?: CustomToolCallMessage[];
  tool_call_id?: string;
}

export interface ToolCallMessage {
  id: string;
  type: "function";
  /**
   * OpenAI Responses namespace of the called tool. Set only with
   * `responsesTools: "extended"`, when the history item had one.
   */
  namespace?: string;
  function: { name: string; arguments: string };
}

/**
 * An OpenAI Responses `custom_tool_call` history item, normalized for fixture
 * matching. Produced only with `responsesTools: "extended"`.
 */
export interface CustomToolCallMessage {
  id: string;
  type: "custom";
  name: string;
  /** Free-text input of the call ("" when the history item had none). */
  input: string;
  namespace?: string;
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  /**
   * OpenRouter fallback model list. When present (and the request arrived on
   * the OpenRouter `/api/v1/...` base), the candidate list `[model, ...models]`
   * is attempted in order. A NON-error fixture match wins; an ERROR fixture
   * candidate falls through to the next candidate by default — UNLESS it is
   * terminal, in which case that error is served with no failover. An error is
   * terminal when its fixture sets `fallthrough: false` (per-error-class gate)
   * or when the request sets `provider.allow_fallbacks: false` (request-level
   * gate). A winning (non-error) slug is echoed back as the response `model`;
   * when the chain terminates on an error, the response is the OpenRouter error
   * envelope (`{ error: { code, message, metadata? } }`), which carries no
   * `model` field. Purely additive: a request without `models` behaves as a
   * single-model match. Every other
   * OpenRouter request extension (`route`, `reasoning`, `plugins`,
   * `prediction`, `usage`, and any unknown key) is accepted and journaled via
   * the index signature below — never required, never rejected. aimock does not
   * model those sub-shapes; unknown body keys pass straight through.
   */
  models?: string[];
  /**
   * OpenRouter provider-routing preferences. Accepted loosely and journaled
   * verbatim; the ONLY sub-field aimock reads behaviorally is
   * `allow_fallbacks`. When `allow_fallbacks === false` on an OpenRouter
   * request, the `models[]` fallback loop is suppressed — only the primary is
   * tried, and a primary error fixture is served as terminal instead of
   * falling through (the fail-CLOSED half of the feature). Absent/`true` keeps
   * the default fall-through behavior. Every other provider-prefs key
   * (`order`, `only`, `ignore`, `sort`, …) passes straight through unread.
   */
  provider?: { allow_fallbacks?: boolean; [key: string]: unknown };
  stream_options?: { include_usage?: boolean; [key: string]: unknown };
  temperature?: number;
  max_tokens?: number;
  tools?: ToolDefinition[];
  /**
   * OpenAI Responses `custom` tools offered by the request (top level, inside
   * a `namespace` tool, or in an `additional_tools` / `tool_search_output`
   * input item). Set only with `responsesTools: "extended"`; `toolName`
   * matches these as well as `tools`.
   */
  customTools?: CustomToolDefinition[];
  tool_choice?: string | object;
  response_format?: { type: string; [key: string]: unknown };
  /** Embedding input text, set by the embeddings handler for fixture matching. */
  embeddingInput?: string;
  /** Endpoint type, set by handlers for fixture endpoint filtering. */
  _endpointType?: string;
  /** Context identifier, set by handlers for fixture context routing. */
  _context?: string;
  /**
   * Video-provider discriminator, set by the async video handlers for journal
   * and dispatch clarity only. NOT a fixture match key — `buildFixtureMatch`
   * derives the endpoint from `_endpointType` and never reads this field; the
   * model string is the provider disambiguator (veo-* / grok-imagine-* /
   * openrouter ids do not overlap).
   */
  _videoProvider?: "openrouter" | "veo" | "grok" | "byteplus";
  [key: string]: unknown;
}

/**
 * aimock's normalized request function tool. The OpenAI Responses adapter
 * keeps only top-level `function` tools here by default. With
 * `responsesTools: "extended"` it also adds the function tools inside a
 * `namespace` tool (with `namespace` set) and those from `additional_tools` /
 * `tool_search_output` input items.
 */
export interface ToolDefinition {
  type: "function";
  function: { name: string; description?: string; parameters?: object };
  /** OpenAI Responses namespace the tool was offered in (extended mode only). */
  namespace?: string;
}

/**
 * An OpenAI Responses `custom` (freeform) tool offered by a request. See
 * {@link ChatCompletionRequest.customTools}.
 */
export interface CustomToolDefinition {
  type: "custom";
  name: string;
  description?: string;
  /** OpenAI Responses namespace the tool was offered in, when inside a `namespace` tool. */
  namespace?: string;
  /** Custom-tool input format (grammar or text), carried verbatim. */
  format?: unknown;
}

// Fixture matching

export interface FixtureMatch {
  userMessage?: string | RegExp;
  /**
   * Substring, regexp, or array of substrings matched against the concatenated
   * text content of every `system` role message in the request. Gates fixture
   * activation on values the host plumbs in via system messages (agent
   * context, persona, dynamic config) instead of the user-typed prompt — so
   * changing context state in the calling app causes stale fixtures to fall
   * through to a real upstream instead of silently returning a baked response
   * that no longer reflects reality.
   *
   * When given an array of strings, ALL substrings must be present (AND
   * semantics). Useful when the gate must combine multiple non-adjacent
   * tokens — e.g., a default name AND a default activity list whose JSON
   * positions vary across requests.
   */
  systemMessage?: string | string[] | RegExp;
  inputText?: string | RegExp;
  /**
   * Exact embedding operation, input shape and requested dimensions. Recordings
   * set this to keep batches and widths distinct across Ollama and OpenAI wire
   * formats. Omit this field for broad fixtures. Values preserve the wire JSON,
   * including invalid arguments when recording an upstream error response.
   */
  embeddingRequest?: {
    operation: "/api/embed" | "/api/embeddings" | "/v1/embeddings";
    input: unknown;
    dimensions?: unknown;
  };
  toolCallId?: string;
  /**
   * Substring matched against the text content of the LAST message when that
   * message is a `tool` result (same last-message rule as `toolCallId`).
   * Discriminates fixtures whose requests differ ONLY inside the tool-result
   * payload — e.g. a human-in-the-loop tool where approve and cancel resume
   * with the same toolCallId but different result JSON.
   */
  toolResultContains?: string;
  toolName?: string;
  /**
   * Exact OpenAI Responses tool namespace. Alone, it matches when any offered
   * tool sits in this namespace; with `toolName`, a single offered tool must
   * carry both the name and the namespace. Applies only when the server runs
   * with `responsesTools: "extended"`; otherwise it is ignored, as in 1.44.0.
   */
  toolNamespace?: string;
  model?: string | RegExp;
  responseFormat?: string;
  /**
   * Matches when it returns true. `sent` is the request as the client sent it (path, headers,
   * body), on the wires that record it (see {@link SentRequest}); `req` is the request as
   * fixtures match it.
   */
  predicate?: (req: ChatCompletionRequest, sent?: SentRequest) => boolean;
  /** Which occurrence of this match to respond to (0-indexed). Undefined means match any. */
  sequenceIndex?: number;
  turnIndex?: number;
  /**
   * Turn-scoped tool-result presence gate: matches on whether the CURRENT turn
   * (the messages after the last `role: "user"` message) contains a `role: "tool"`
   * message. Scoping to the current turn — rather than the whole conversation —
   * lets a leg-1 (`false`) / leg-2 (`true`) fixture pair keep discriminating on
   * later turns whose history still carries earlier turns' tool results. If the
   * request has no user message, it falls back to scanning the whole conversation.
   */
  hasToolResult?: boolean;
  /**
   * Hash of the whole request ({@link RecordConfig.matchOn} `"request"`): every
   * message (system prompt and tool results included), the tools, `tool_choice`,
   * `response_format`, `temperature`, `max_tokens` and the model without its
   * date suffix, taken after `requestTransform`. When set, a request matches
   * only if it hashes the same. Written by the recorder; rarely hand-written.
   */
  requestHash?: string;
  endpoint?:
    | "chat"
    | "image"
    | "speech"
    | "transcription"
    | "translation"
    | "video"
    | "embedding"
    | "audio-gen"
    | "elevenlabs-tts"
    | "elevenlabs-voice-design"
    | "elevenlabs-voice"
    | "elevenlabs-voice-get"
    | "elevenlabs-voice-delete"
    | "elevenlabs-stt"
    | "elevenlabs-audio-isolation"
    | "byteplus-tts"
    | "fal-audio"
    | "fal"
    | "realtime"
    | "realtime-transcription"
    | "realtime-translation"
    | "openai-live"
    | "catalog";
  /**
   * The catalog GET a `catalog` fixture answers (`endpoint: "catalog"`
   * required): a model listing, a model detail or a key check. The recorder
   * writes it for every catalog GET it forwards; see {@link CatalogRequestMatch}.
   */
  catalogRequest?: CatalogRequestMatch;
  context?: string;
}

/**
 * The providers whose catalog GETs aimock can record and replay.
 */
export type CatalogProvider = "openai" | "anthropic" | "gemini" | "openrouter" | "ollama";

/**
 * One catalog GET, as a `catalog` fixture matches it. Credentials are never
 * part of it: the `key` query parameter is dropped, and no header is kept.
 */
export interface CatalogRequestMatch {
  /** The provider's dialect. On `/v1/models` Anthropic headers select `anthropic`. */
  provider: CatalogProvider;
  /** Only `"GET"`. Default `"GET"`. */
  method?: "GET";
  /** The request path without its query, e.g. `/v1/models` or `/v1beta/models/gemini-2.5-flash`. */
  path: string;
  /**
   * The query without `key` and `testId`, compared in any order
   * (`limit=1&after_id=x` equals `after_id=x&limit=1`). Absent means no query.
   */
  query?: string;
  /** The request's `X-Test-Id`. Absent matches every test id. */
  testId?: string;
}

// Fixture response types

/**
 * A web source citation attached to a text response. Served as `url_citation`
 * annotations on OpenAI Responses (`output_text.annotations`) and Chat
 * Completions (`message.annotations` / `delta.annotations`), as
 * `web_search_result_location` citations on Anthropic text blocks, and as
 * Gemini `groundingMetadata` (`groundingChunks` + `groundingSupports`).
 */
export interface FixtureUrlCitation {
  /**
   * Optional discriminator; a citation without `type` is a URL citation. A
   * citation that also sets file citation fields (`fileId`, `filename`,
   * `index`) is rejected: set `type: "file"` or remove the stray fields.
   */
  type?: "url";
  url: string;
  title?: string;
  /**
   * Offsets of the cited span, as UTF-16 string indices (JavaScript string
   * positions) into the joined text of all the response's text blocks. Chat
   * Completions, Anthropic, Gemini and Responses read them the same way;
   * Gemini converts them to the UTF-8 byte offsets its wire carries. Default
   * to the whole text.
   */
  startIndex?: number;
  endIndex?: number;
}

/**
 * A citation of an uploaded file, served as a `file_citation` annotation on
 * OpenAI Responses (`output_text.annotations`, streamed through
 * `response.output_text.annotation.added`). Chat Completions, Anthropic
 * Messages and Gemini have no file-citation wire shape, so they skip it and
 * serve only the fixture's URL citations.
 */
export interface FixtureFileCitation {
  type: "file";
  /** Wire `file_id`, e.g. `file-abc123`. */
  fileId: string;
  /** Wire `filename` of the cited file. */
  filename: string;
  /**
   * Character position cited: a UTF-16 string index into the joined text of
   * all the response's text blocks; defaults to the end of the text. The wire
   * `index` is not this value: the annotation goes on the `output_text` whose
   * text holds the position, and its `index` counts from the start of that
   * `output_text`.
   */
  index?: number;
}

/** A source citation attached to a text response: a web page or an uploaded file. */
export type FixtureCitation = FixtureUrlCitation | FixtureFileCitation;

/**
 * A model-generated file (e.g. an inline image). Served on Gemini as
 * `inlineData` parts and on the OpenAI Responses API as
 * `image_generation_call` output items (`image/*` files only; another
 * `mimeType` is rejected). Chat Completions (OpenAI, Azure OpenAI, OpenRouter
 * and BytePlus ModelArk) and Anthropic Messages cannot carry one and reject
 * the request. Every rejection is a coded 500,
 * `aimock_unsupported_generated_file`, sent before any content. Every other
 * wire (Bedrock, Cohere, Ollama, Gemini Interactions and the rest) drops
 * `files` without an error.
 */
export interface FixtureGeneratedFile {
  mimeType: string;
  /** Base64-encoded file bytes. */
  data: string;
}

/**
 * Fields that override auto-generated envelope values in the built response.
 * Scalar fields (finishReason, role) use OpenAI-canonical values — provider
 * handlers translate automatically. For usage, provide field names native to
 * your target provider (OpenAI Chat: prompt_tokens, completion_tokens;
 * Responses API: input_tokens, output_tokens; Anthropic: input_tokens,
 * output_tokens; Gemini: promptTokenCount, candidatesTokenCount).
 *
 * When total_tokens (or provider equivalent) is omitted, it is auto-computed
 * from the component fields.
 *
 * Provider support: seven envelope fields are common (id, created, model,
 * usage, systemFingerprint, finishReason, role); provider and
 * nativeFinishReason are OpenRouter-only and ignored elsewhere; `citations`
 * and `files` are content fields (see their docs). OpenAI Chat honors the
 * seven common fields plus `citations` (it rejects `files`); OpenRouter
 * additionally honors provider/nativeFinishReason; Responses API honors five
 * common fields (no role, systemFingerprint) plus optional phase, `citations`
 * and `files`; Claude honors five (no created, systemFingerprint) plus
 * `citations` (it rejects `files`); Gemini honors two (only finishReason,
 * usage) plus `citations` and `files`.
 */
export interface ResponseOverrides {
  /**
   * Model-generated files emitted before the response text and tool calls.
   * Served on Gemini and the OpenAI Responses API (`image/*` only); Chat
   * Completions and Anthropic Messages reject them; every other wire drops
   * them without an error (see {@link FixtureGeneratedFile}).
   */
  files?: FixtureGeneratedFile[];
  /**
   * Source citations for the response text (OpenAI Responses, Chat Completions, Anthropic, Gemini).
   * File citations are served on OpenAI Responses only; the other three skip them.
   * Every other wire ignores `citations`.
   */
  citations?: FixtureCitation[];
  id?: string;
  created?: number;
  model?: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
    /**
     * OpenRouter per-request cost (USD/credits). Fixture-scriptable — powers
     * budget-guard demos ("assert the guard trips at $5 without spending $5").
     * Emitted on OpenRouter-shaped responses only, and ONLY when supplied —
     * `cost`/`cost_details` are nullable and omitted by default (never 0).
     */
    cost?: number;
    /**
     * OpenRouter cost breakdown. When the response emits `cost_details` at all
     * it MUST carry all three upstream fields (the canonical `@openrouter/sdk`
     * throws on a partial object); a fixture may supply any subset and the rest
     * default to 0. Only emitted when the fixture supplies a `cost`.
     */
    cost_details?: {
      upstream_inference_cost?: number;
      upstream_inference_prompt_cost?: number;
      upstream_inference_completions_cost?: number;
      [key: string]: unknown;
    };
    /**
     * OpenRouter prompt-token breakdown. Emitted ONLY when overridden — the
     * default response never asserts a fake cache state.
     */
    prompt_tokens_details?: {
      cached_tokens?: number;
      cache_write_tokens?: number;
      audio_tokens?: number;
      [key: string]: unknown;
    };
    /**
     * OpenRouter completion-token breakdown. Emitted ONLY when overridden.
     */
    completion_tokens_details?: { reasoning_tokens?: number; [key: string]: unknown };
    /**
     * OpenRouter bring-your-own-key flag on the usage object. Emitted ONLY when
     * overridden (avoids asserting a fake BYOK state by default).
     */
    is_byok?: boolean;
    /**
     * Forward-compat escape hatch for provider usage fields aimock does not
     * model (OpenRouter `native_tokens_prompt` / `native_tokens_completion`,
     * future breakdowns, …). The recorder persists such fields when an upstream
     * usage frame carries them, and OpenRouter-shaped replays pass any extra key
     * through verbatim onto the emitted `usage` object. The load-time validator
     * still requires extra scalars to be numbers (see fixture-loader.ts), so a
     * typo'd field is caught rather than silently emitted as a string.
     *
     * Anthropic Messages and Bedrock invoke accept cache_read_input_tokens and
     * cache_creation_input_tokens here. cache_creation accepts a number
     * (unrendered) or an object with ephemeral_5m_input_tokens and
     * ephemeral_1h_input_tokens. Missing object members render as zero in final
     * and message_start usage; message_delta emits only the flat cache fields.
     * Record mode preserves Anthropic token counts and cache usage for replay.
     *
     * OpenAI Responses accepts input_tokens_details (cached_tokens,
     * cache_write_tokens, a nested cache_write_tokens_details object) and
     * output_tokens_details (reasoning_tokens); Chat Completions accepts
     * prompt_tokens_details and completion_tokens_details. Each is emitted as
     * supplied, and record mode keeps them as the provider sent them. The
     * Responses API always carries both of its breakdowns, as OpenAI's does:
     * zeros when the fixture supplies none.
     */
    [key: string]: unknown;
  };
  systemFingerprint?: string;
  finishReason?: string;
  role?: string;
  /**
   * OpenAI Responses message phase (HTTP and WebSocket). Applied to each
   * emitted assistant message, never to reasoning or tool-call items. Omitted
   * unless supplied; aimock does not infer a phase from content or stop reason.
   * Ignored by other providers.
   */
  phase?: "commentary" | "final_answer";
  /**
   * OpenRouter top-level `provider` override. When omitted, OpenRouter-shaped
   * responses default it to the author segment of the winning model slug
   * (`openai/gpt-4o` → `"openai"`). Ignored for OpenAI (`/v1/...`) responses.
   */
  provider?: string;
  /**
   * OpenRouter `native_finish_reason` override (the raw upstream finish reason).
   * When omitted, OpenRouter-shaped responses mirror `finish_reason`. Ignored
   * for OpenAI responses.
   */
  nativeFinishReason?: string;
}

export interface TextResponse extends ResponseOverrides {
  content: string;
  reasoning?: string;
  /**
   * The real cryptographic `signature` captured from a recorded Anthropic
   * thinking turn. When present it is emitted on the replayed thinking block;
   * otherwise replay falls back to aimock's round-trip-safe placeholder.
   * Kept with or without plaintext `reasoning`: Claude's newer models default to
   * `thinking.display: "omitted"`, a thinking block with empty text and the
   * whole thinking in its signature, which replays as a thinking block with
   * empty text and this signature (Anthropic Messages, Bedrock InvokeModel and
   * Converse).
   */
  reasoningSignature?: string;
  /**
   * Opaque `data` payload(s) of any Anthropic `redacted_thinking` blocks
   * captured from a recorded thinking turn, in stream order. When present they
   * are replayed as faithful `redacted_thinking` content blocks so the encrypted
   * reasoning round-trips; absent for non-Anthropic providers and turns without
   * redacted thinking. Recorded redacted blocks replay as a leading group: the
   * original interleaving of `thinking` and `redacted_thinking` blocks is not
   * preserved (see the CHANGELOG fidelity caveat).
   */
  redactedThinking?: string[];
  /**
   * Anthropic Messages only: further thinking blocks served ahead of the answer's own thinking
   * block (`reasoning`), in order, as a reply with several thinking blocks gives them (interleaved
   * thinking, progress updates under `thinking.display: "updates"`). Each carries its recorded
   * `signature`, or one aimock issues, and is checked when a request sends it back. Other wires
   * ignore it.
   */
  thinkingBlocks?: { thinking: string; signature?: string }[];
  webSearches?: string[];
}

export interface ToolCall {
  name: string;
  arguments: string;
  id?: string;
  /**
   * OpenAI Responses API only: emitted as `function_call.namespace` when the
   * server runs with `responsesTools: "extended"`. Ignored otherwise, and by
   * every other wire.
   */
  namespace?: string;
  /**
   * Gemini 3 and later only: the thought signature served on this call when it is the first call
   * of the reply (a recorded real one). Without it aimock issues its own. Served as the
   * `functionCall` part's `thoughtSignature` (native API, Vertex AI) or the tool call's
   * `extra_content.google.thought_signature` (Google's OpenAI-compatible Chat Completions), and
   * accepted when a request sends it back. Ignored by every other model and wire.
   */
  thoughtSignature?: string;
}

/**
 * An OpenAI Responses custom (freeform) tool call, emitted as a
 * `custom_tool_call` item. Fixtures carry it in `customToolCalls` (or as a
 * `customToolCall` block in `responsesBlocks`). Only the Responses API (HTTP
 * and WebSocket) can serve it; every other wire rejects it with
 * `UnsupportedToolCallError`.
 */
export interface CustomToolCall {
  type: "custom";
  name: string;
  /** Free-text input. Never parsed, never stringified. */
  input: string;
  id?: string;
  /** OpenAI Responses API only: emitted as `custom_tool_call.namespace`. */
  namespace?: string;
}

/**
 * A tool call the OpenAI Responses API serves: a function call (from
 * `toolCalls`) or a custom tool call (from `customToolCalls`).
 */
export type FixtureToolCall = (ToolCall & { type?: undefined }) | CustomToolCall;

/**
 * A single ordered streaming block for a {@link ContentWithToolCallsResponse}.
 *
 * When a combined content+toolCalls fixture sets the optional `blocks` field,
 * builders stream the blocks in array order — enabling tool-call-before-text
 * and interleaved orderings that the legacy `{ content, toolCalls }` shape
 * (always text-first) cannot express. A `text` block carries a text segment; a
 * `toolCall` block mirrors {@link ToolCall} (`name` + JSON-string `arguments`,
 * optional `id`).
 */
export type FixtureBlock =
  | {
      type: "text";
      text: string;
      annotations?: Record<string, unknown>[];
      citations?: Record<string, unknown>[];
      /**
       * OpenAI Responses API only: `true` serves this text as a further
       * `output_text` part of the message item opened by the preceding text
       * block, as recorded from a multi-part upstream message. Other providers
       * ignore it.
       */
      continuesMessage?: boolean;
    }
  | {
      type: "toolCall";
      name: string;
      arguments: string;
      id?: string;
      namespace?: string;
      /** Gemini 3 and later: see {@link ToolCall.thoughtSignature}. */
      thoughtSignature?: string;
    };

/**
 * An ordered block for {@link ContentWithToolCallsResponse.responsesBlocks}:
 * a {@link FixtureBlock}, or a `customToolCall` block that mirrors
 * {@link CustomToolCall} (`name` + free-text `input`, optional `id` and
 * `namespace`). Only the OpenAI Responses API serves `responsesBlocks`.
 */
export type ResponsesFixtureBlock =
  | FixtureBlock
  | { type: "customToolCall"; name: string; input: string; id?: string; namespace?: string };

/**
 * One search by Anthropic's server-side tool search tool
 * (https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool), served on the
 * Claude Messages wire as a `server_tool_use` block calling the request's tool search tool and the
 * `tool_search_tool_result` block that answers it, after the turn's opening text block (if any)
 * and before its tool calls. The search tool's name and input key come from the request: `query`
 * for `tool_search_tool_bm25_*`, `pattern` for `tool_search_tool_regex_*`. A request without a
 * tool search tool gets no search blocks (a warning is logged), and every other wire ignores
 * the field with a warning.
 */
export interface ToolSearch {
  /** The search's input: the BM25 `query`, or the regex `pattern`. */
  query: string;
  /** The tools the search found, as `tool_reference` blocks, in order. May be empty. */
  found: string[];
  /** The `srvtoolu_...` id; generated when omitted. */
  id?: string;
  /** The search's optional `limit` input (1 to 10,000). */
  limit?: number;
}

export interface ToolCallResponse extends ResponseOverrides {
  toolCalls: ToolCall[];
  /**
   * OpenAI Responses custom tool calls, emitted after `toolCalls`. A turn with
   * only custom calls sets `toolCalls: []`. Every other wire rejects a fixture
   * with a non-empty `customToolCalls` (`UnsupportedToolCallError`). Applies
   * only with `responsesTools: "extended"`; otherwise it is ignored.
   */
  customToolCalls?: CustomToolCall[];
  reasoning?: string;
  /** Real Anthropic thinking-block signature; see {@link TextResponse.reasoningSignature}. */
  reasoningSignature?: string;
  /** Anthropic redacted_thinking block data; see {@link TextResponse.redactedThinking}. */
  redactedThinking?: string[];
  /**
   * Anthropic Messages only: further thinking blocks served ahead of the answer's own thinking
   * block (`reasoning`), in order, as a reply with several thinking blocks gives them (interleaved
   * thinking, progress updates under `thinking.display: "updates"`). Each carries its recorded
   * `signature`, or one aimock issues, and is checked when a request sends it back. Other wires
   * ignore it.
   */
  thinkingBlocks?: { thinking: string; signature?: string }[];
  webSearches?: string[];
  /** Anthropic server-side tool searches; see {@link ToolSearch}. */
  toolSearches?: ToolSearch[];
}

export interface ContentWithToolCallsResponse extends ResponseOverrides {
  /**
   * Combined-turn text. Required for the legacy `{ content, toolCalls }` shape
   * and the combined `{ content, toolCalls, blocks }` shape. OPTIONAL only for a
   * BLOCKS-ONLY fixture (`{ blocks: [...] }` with no `content`/`toolCalls`),
   * where the ordered `blocks` array is the sole source of streamed output and
   * the legacy text-first builder branch is never taken. The runtime guard
   * `isContentWithToolCallsResponse` enforces this: it matches when BOTH
   * `content` + `toolCalls` are present (legacy/combined) OR when a non-empty
   * `blocks` array is present (blocks-only).
   */
  content?: string;
  /** See {@link ContentWithToolCallsResponse.content} — optional only for the blocks-only shape. */
  toolCalls?: ToolCall[];
  /** OpenAI Responses custom tool calls; see {@link ToolCallResponse.customToolCalls}. */
  customToolCalls?: CustomToolCall[];
  /**
   * Optional ordered streaming blocks. When present, builders stream these in
   * array order (tool-first / interleaved); when absent, the legacy
   * `{ content, toolCalls }` text-first path runs unchanged. Purely additive.
   * A non-empty `blocks` array also makes this a FIRST-CLASS blocks-only
   * response even without `content`/`toolCalls` (see those fields above).
   */
  blocks?: FixtureBlock[];
  /**
   * OpenAI Responses only: ordered blocks that may include `customToolCall`
   * blocks. On the Responses API they replace `blocks`; a fixture may not set
   * both. Every other wire rejects a `customToolCall` block here
   * (`UnsupportedToolCallError`) and otherwise ignores this field. Applies
   * only with `responsesTools: "extended"`; otherwise it is ignored.
   */
  responsesBlocks?: ResponsesFixtureBlock[];
  reasoning?: string;
  /** Real Anthropic thinking-block signature; see {@link TextResponse.reasoningSignature}. */
  reasoningSignature?: string;
  /** Anthropic redacted_thinking block data; see {@link TextResponse.redactedThinking}. */
  redactedThinking?: string[];
  /**
   * Anthropic Messages only: further thinking blocks served ahead of the answer's own thinking
   * block (`reasoning`), in order, as a reply with several thinking blocks gives them (interleaved
   * thinking, progress updates under `thinking.display: "updates"`). Each carries its recorded
   * `signature`, or one aimock issues, and is checked when a request sends it back. Other wires
   * ignore it.
   */
  thinkingBlocks?: { thinking: string; signature?: string }[];
  webSearches?: string[];
  /** Anthropic server-side tool searches; see {@link ToolSearch}. */
  toolSearches?: ToolSearch[];
}

export interface ErrorResponse {
  error: {
    message: string;
    type?: string;
    param?: string | null;
    code?: string;
    /**
     * OpenRouter error metadata. Emitted verbatim inside the OpenRouter error
     * envelope (`{ error: { code, message, metadata } }`) when the request
     * arrived on the OpenRouter base. Moderation blocks carry
     * `{ reasons, flagged_input, provider_name, model_slug }` on a 403.
     * Ignored for OpenAI-shaped error responses.
     */
    metadata?: Record<string, unknown>;
  };
  status?: number;
  /** Override the Retry-After header value on 429 responses. Default: 1. */
  retryAfter?: number;
  /**
   * OpenRouter `models[]` failover eligibility for THIS error class. Real
   * OpenRouter fails over INCONSISTENTLY by error class — a `403 budget-exceeded`
   * or a generic "provider returned error" is served as terminal (it does NOT
   * advance to the next `models[]` candidate), while 429/503 usually do fail
   * over (openclaw #60191). This flag lets a fixture reproduce that:
   * - absent / `true` (default) — the error candidate FALLS THROUGH to the next
   *   `models[]` candidate (backward-compatible; existing fixtures unchanged).
   * - `false` — the error is TERMINAL: the fallback loop stops and serves this
   *   error with no failover, even if a later candidate would match.
   *
   * Composes with the request-level `provider.allow_fallbacks`: fall-through
   * happens only when BOTH allow it (if EITHER says don't, don't). Only
   * consulted for OpenRouter `models[]` fallback; ignored elsewhere.
   */
  fallthrough?: boolean;
}

export interface EmbeddingResponse {
  embedding: number[];
  /**
   * One vector per input, in input order, with the reply's usage. `/v1/embeddings`
   * serves it when it holds as many vectors as the request has inputs, each as
   * long as `embedding`; otherwise every input gets `embedding`, and a malformed
   * value is ignored. The recorder writes it when
   * `policy.recordedEmbeddings` is "all".
   *
   * Shape: `{ embeddings: number[][]; usage?: { prompt_tokens, total_tokens } }`.
   * It is `unknown` because earlier releases accepted any value under this key.
   */
  embeddingBatch?: unknown;
  /**
   * Exact Cohere integer embeddings keyed by `embedding_types` name, one
   * vector per type (the first text's, like `embedding`). Cohere replay
   * serves these for their keys instead of deriving them from `embedding`.
   * The recorder writes it when a reply has integer types next to float or
   * base64.
   */
  embeddingsByType?: { int8?: number[]; uint8?: number[]; binary?: number[]; ubinary?: number[] };
}

export interface ImageItem {
  url?: string;
  b64Json?: string;
  revisedPrompt?: string;
}

export interface ImageResponse {
  image?: ImageItem;
  images?: ImageItem[];
}

// ORDERING CONTRACT: audio fixtures MUST be discriminated by `isAudioResponse`
// BEFORE the `isContentWithToolCallsResponse` / `isToolCallResponse` / text
// guards, because the optional companion fields below make these shapes
// structurally overlap (an AudioResponse with `toolCalls`/`content` would also
// satisfy those guards otherwise).
export interface VoiceDesignPreview {
  generated_voice_id: string;
  // Optional like its siblings below: `voiceDesignToJson` substitutes `""`
  // when it is absent, so requiring it here made that documented fallback
  // unreachable from TypeScript.
  audio_base_64?: string;
  media_type?: string;
  duration_secs?: number;
  language?: string | null;
}

/**
 * Convenience shape for `LLMock.onElevenLabsVoiceDesign`. Stored as a
 * {@link RawJSONResponse} wrapping `{ previews, text }` — the ElevenLabs
 * `/v1/text-to-voice/design` envelope.
 */
export interface VoiceDesignResponse {
  previews: VoiceDesignPreview[];
  text?: string;
}

export interface AudioResponse {
  audio: string | { b64Json: string; contentType?: string };
  format?: string;
  /**
   * Companion modalities that can accompany streamed audio. A single Gemini turn
   * may interleave inlineData audio with a functionCall and/or text/thought
   * parts; the recorder preserves them here so the tool call / content / reasoning
   * are not silently discarded when audio is also present.
   */
  toolCalls?: ToolCall[];
  content?: string;
  reasoning?: string;
}

export interface TranscriptionResponse {
  transcription: {
    text: string;
    language?: string;
    languages?: Array<{ code: string }>;
    duration?: number;
    usage?: Record<string, unknown>;
    words?: Array<{ word: string; start: number; end: number }>;
    segments?: Array<{ id: number; text: string; start: number; end: number }>;
  };
}

export interface VideoResponse {
  video: {
    id: string;
    status: "processing" | "completed" | "failed";
    url?: string;
    /** Failure message surfaced by async video jobs (e.g. OpenRouter `error`). */
    error?: string;
    /** Base64-encoded video bytes served by content-download endpoints. */
    b64?: string;
    /** Generation cost surfaced in usage envelopes (e.g. OpenRouter `usage.cost`). */
    cost?: number;
    /** Clip duration in seconds surfaced by some providers (e.g. Grok `video.duration`). */
    duration?: number;
  };
}

/**
 * Pass-through JSON response. Used by handlers (e.g. fal.ai) that record
 * arbitrary upstream JSON payloads and replay them verbatim, without the
 * provider-specific shape coercion the other response types impose.
 */
export interface RawJSONResponse extends ResponseOverrides {
  json: unknown;
  status?: number;
  /**
   * Billed quantity surfaced on the completed fal `queue-result` response via
   * the `x-fal-billable-units` header (emitted alongside `x-fal-request-id` on
   * the completed result). Real fal sets this header on its queue responses;
   * recent versions of `@tanstack/ai-fal` read it to populate a consumer-side
   * billed-units field (e.g. `usage.unitsBilled`). Omit it to preserve the
   * header-less default — present only to let a fixture opt into exercising a
   * consumer's cost/billing accounting path on replay.
   */
  billableUnits?: number;
}

/**
 * Pass-through LLM response. aimock sends `events` (streaming) or `json`
 * (non-streaming) as written, adding only the named wire's framing. No
 * overrides, reasoning gating, provider shaping or drift checks apply.
 */
export interface RawResponse {
  /**
   * The passthrough body for one wire: `events` for a streaming request,
   * `json` for a non-streaming one, plus optional `status`, `headers` and
   * (`openai-chat` only) `done`. The router offers the fixture only to the
   * handler for `wire`. Checked at load (`validateFixtures`) and again when
   * served; a fixture that fails when served gets a 500 with the code
   * `aimock_raw_fixture_invalid`.
   */
  raw: {
    /**
     * The wire these events belong to. The router skips the fixture on every
     * other wire; a factory that returns it for another wire gets a 500.
     */
    wire: RawWireId;
    /** Streamed body: one entry per frame, each framed per `wire`. */
    events?: Record<string, unknown>[];
    /** Non-streaming body, sent as `JSON.stringify(json)`. */
    json?: unknown;
    /** HTTP status. Default 200. */
    status?: number;
    /**
     * Extra response headers. Without a Content-Type here, a stream gets the
     * wire's own type and a non-streaming reply gets `application/json`.
     */
    headers?: Record<string, string>;
    /** `openai-chat` only: send the terminal `data: [DONE]`. Default true. */
    done?: boolean;
  };
}

/**
 * The wires a {@link RawResponse} can target: every HTTP LLM wire. Ollama has
 * two: `ollama` is `/api/chat` and `ollama-generate` is `/api/generate`, whose
 * frames have a different shape.
 */
export type RawWireId = Exclude<WireId, "openai-realtime" | "gemini-live"> | "ollama-generate";

export type FixtureResponse =
  | TextResponse
  | ToolCallResponse
  | ContentWithToolCallsResponse
  | ErrorResponse
  | EmbeddingResponse
  | ImageResponse
  | AudioResponse
  | TranscriptionResponse
  | VideoResponse
  | RawJSONResponse
  | RawResponse
  | LiveFixtureResponse;

// GA Realtime session types

export type RealtimePhase = "final_answer" | "commentary";

export interface GASessionAudioConfig {
  voice: string | null;
  input_audio_format: { type: string; rate?: number; [key: string]: unknown } | null;
  output_audio_format: { type: string; rate?: number; [key: string]: unknown } | null;
  input_audio_noise_reduction: { type: string } | null;
  input_audio_transcription: { model: string } | null;
}

export interface GASessionConfig {
  model: string;
  modalities: string[];
  instructions: string;
  tools: unknown[];
  temperature: number;
  max_response_output_tokens: number | "inf";
  audio: GASessionAudioConfig;
  turn_detection: unknown | null;
  input_audio_transcription: { model: string } | null;
  type: "conversation" | "transcription" | "translation";
  reasoning: { effort: string } | null;
}

// Streaming physics

export interface StreamingProfile {
  ttft?: number; // Time to first token (ms)
  tps?: number; // Tokens per second
  jitter?: number; // Random variance factor (0-1), default 0
}

/**
 * Per-frame arrival timestamps captured during proxy recording.
 * Used during replay to reproduce real-world streaming timing instead of
 * the synthetic model (StreamingProfile / flat latency).
 */
export interface RecordedTimings {
  ttftMs: number;
  interChunkDelaysMs: number[];
  totalDurationMs: number;
}

/**
 * Probabilistic chaos injection rates.
 *
 * Rates are evaluated sequentially per request — drop → malformed → rateLimit
 * → disconnect — as four separate draws in that order, and the first draw that
 * hits wins and short-circuits the rest. Each rate is therefore the probability
 * that its OWN draw hits GIVEN that no earlier rate fired, not the share of
 * requests that end in that fault; only `dropRate`, first in the chain, is
 * unconditional. A config of `{ dropRate: 0.5, malformedRate: 0.5 }` yields a
 * ~25 % effective malformed rate, not 50 %, and the same compounding applies to
 * `{ dropRate: 0.5, rateLimitRate: 0.5 }` (~25 % rate limits).
 */
/**
 * Probabilistic (and one deterministic) fault injection knobs.
 *
 * VALIDATION — ONE policy, whatever the source. Each numeric field is a finite
 * number in its range: the rates in [0, 1], `latencyMs` in [0, 30000]. `seed`
 * is a finite number or a string (see the field). A value outside its range,
 * or one that is not a number at all (`"0.5abc"`, `"Infinity"`, `NaN`), is
 * REJECTED, never clamped — silent clamping substitutes a fault rate nobody
 * asked for and hides the misconfiguration that produced it.
 *
 * Rejection is reported in the loudest way each source allows, and the three
 * agree: `POST /__aimock/chaos` answers 400, the `--chaos-*` CLI flags refuse
 * to start, and a per-request header or a fixture/server value is refused with
 * a `[chaos]` warning and left unset so the next level of precedence (header >
 * fixture > server) applies.
 */
export interface ChaosConfig {
  dropRate?: number;
  malformedRate?: number;
  disconnectRate?: number;
  /**
   * Deterministic delay (ms) injected before the request is handled.
   * Applied when > 0 — header > fixture > server precedence, same as rates.
   * Unlike rates it is not probabilistic: a set latency always fires so
   * timeout/retry suites get a stable signal. Must be in [0, 30000]; a value
   * outside that range is rejected, not clamped (see above).
   */
  latencyMs?: number;
  /**
   * Chance of a 429 rate-limit rejection with `Retry-After`, CONDITIONAL on
   * neither `dropRate` nor `malformedRate` having fired first: it is the third
   * draw in the drop → malformed → rateLimit → disconnect order, and the first
   * hit wins. Paired with a 0.5 `dropRate` a 0.5 `rateLimitRate` produces ~25 %
   * rate limits, not 50 % (see the interface docstring above).
   */
  rateLimitRate?: number;
  /**
   * Seed that makes the verdicts above reproducible. Omit it and chaos rolls
   * `Math.random()` exactly as before. Set it and each verdict is a pure function
   * of the seed, the request (method, target and body), the action kind and how
   * many times that request was seen before, so the same seed and the same
   * requests give the same faults on a fresh server, and unrelated requests do
   * not shift each other. Same precedence as the rates (header >
   * fixture > server). A number is used as `String(value)` (so `42` and `"42"`
   * are one seed). A string is trimmed, then must be 1-128 visible ASCII
   * characters; it must not contain spaces or commas. Streaming jitter on a
   * seeded request is drawn from the seed too, where streaming jitter applies.
   */
  seed?: string | number;
}

/**
 * Server-level chaos as the handlers see it: a baseline plus per-`X-Test-Id`
 * overrides installed at runtime via `POST /__aimock/chaos`.
 *
 * Chaos is the LAST link in the precedence chain (request headers > fixture >
 * server), and this makes that last link test-scoped, the way every other
 * mutable axis in aimock is (fixture match-counts, video job maps). Under the
 * shipped topology — one shared `aimock` process serving a parallel suite — a
 * purely global switch would mean one test's chaos failing every other test.
 *
 * Scoping is by testId on BOTH sides: the traffic being evaluated and the
 * control request that installed the override. Both resolve the tag the way
 * `getTestId` does — the `X-Test-Id` header, else `?testId=` in the query
 * string — so a harness that can only tag one of those two ways still lands in
 * the same scope on both sides, and the two can never silently disagree.
 */
export interface ChaosScope {
  /** Server-wide baseline: the construction config, or the untagged override. */
  base?: ChaosConfig;
  /**
   * Per-testId overrides, consulted INSTEAD OF `base` — never merged over it.
   *
   * An installed override REPLACES the baseline wholesale for that testId: a
   * server started with `--chaos-latency 500` whose test `t1` installs
   * `{ dropRate: 1 }` gives `t1` traffic a drop and NO latency, because
   * `latencyMs` is not restated. To keep a baseline field, restate it in the
   * override body.
   *
   * Replacement — not a field-wise merge — is deliberate, and it is what makes
   * `POST /__aimock/chaos {}` ("explicitly no chaos for my test") different
   * from `DELETE /__aimock/chaos` ("forget I said anything, fall back to the
   * baseline"). Under a merge, `POST {}` would be a no-op and that distinction
   * would collapse. It also matches the untagged case, where an override
   * likewise replaces the construction-time config rather than layering on it.
   *
   * The two chain links ABOVE this one — fixture chaos over server chaos, and
   * request headers over both — DO merge field-wise (see `resolveChaosConfig`).
   * Only the scope lookup replaces, because it selects a config rather than
   * refining one. `GET /__aimock/chaos` with the same testId always reports the
   * config actually in effect for that scope, so the replacement is auditable.
   */
  byTestId?: ReadonlyMap<string, ChaosConfig>;
}

/**
 * What `evaluateChaos` / `applyChaos` accept as server defaults. A plain
 * `ChaosConfig` still works (it is what external callers pass); the server
 * itself passes a `ChaosScope`.
 */
export type ChaosDefaults = ChaosConfig | ChaosScope;

export type ChaosAction = "drop" | "malformed" | "rateLimit" | "disconnect";

// Response factory — allows dynamic fixture responses based on the incoming request

/**
 * A request as the client sent it, beside the normalised `ChatCompletionRequest` fixtures match:
 * what a fixture needs when it answers on something the normalised request leaves out, such as a
 * header (`anthropic-beta`), a field only one provider has (`thinking`, `context_management`,
 * `store`, `include`), or the path a gateway put in front. Given to a `predicate` and a response
 * factory on OpenAI Chat Completions, OpenAI Responses (HTTP), Anthropic Messages and Gemini
 * `generateContent` / `streamGenerateContent`; `undefined` on every other surface.
 */
export interface SentRequest {
  /** The request path, query included, as it arrived. */
  path: string;
  /** The request headers, as sent: never redacted (the journal redacts its copy). */
  headers: Record<string, string>;
  /** The parsed request body, untouched by aimock. Read it; do not change it. */
  body: unknown;
  /** The request body's text, byte for byte as it arrived. */
  raw: string;
}

export type ResponseFactory = (
  req: ChatCompletionRequest,
  sent?: SentRequest,
) => FixtureResponse | Promise<FixtureResponse>;

// Fixture

/** Provider wire identifiers, independent of endpoint response families. */
export type WireId =
  | "openai-chat"
  | "openai-responses"
  | "openai-realtime"
  | "anthropic"
  | "bedrock-invoke"
  | "bedrock-converse"
  | "gemini"
  | "gemini-live"
  | "gemini-interactions"
  | "cohere"
  | "ollama";

interface MisbehaviorCommon {
  rate?: number;
  times?: number;
  tool?: string;
  providers?: WireId[];
}

export type MisbehaviorFault = MisbehaviorCommon &
  (
    | { fault: "tool-args-invalid-json"; style?: "truncated" | "trailing-comma" | "single-quotes" }
    | {
        fault: "tool-args-schema-violation";
        violation?:
          "missing-required" | "wrong-type" | "extra-property" | "enum-mismatch" | "not-object";
        property?: string;
      }
    | { fault: "tool-unknown-name"; name?: string }
    | { fault: "tool-call-id-duplicate" }
    | { fault: "stop-length-mid-tool"; at?: number }
    | { fault: "empty-response" }
    | { fault: "refusal"; message?: string; category?: string | null }
    | { fault: "content-filter" }
    | { fault: "reasoning-only"; reasoning?: string }
  );

export type MisbehaviorFaultId = MisbehaviorFault["fault"];
export interface MisbehaviorConfig {
  seed?: number | "random";
  faults: MisbehaviorFault[];
}

export interface MisbehaviorCounterKey {
  testId: string;
  sourceKey: string;
  entryIndex: number;
}
export interface MisbehaviorCounters {
  getFiringCount(key: MisbehaviorCounterKey): number;
  nextOrdinal(key: MisbehaviorCounterKey): number;
  recordFiring(key: MisbehaviorCounterKey): void;
  clearMisbehaviorCounters(testId?: string): void;
}
export interface MisbehaviorScope {
  baseline?: MisbehaviorConfig;
  byTestId: Map<string, MisbehaviorConfig>;
}

/** How an interrupted stream drops: see {@link Fixture.interruptWith}. */
export type InterruptWith = "close" | "reset";

/** How streamed Chat Completions tool calls are chunked: see {@link Fixture.toolCallChunks}. */
export type ToolCallChunks = "split" | "atomic" | "batched" | "interleaved";

export interface Fixture {
  match: FixtureMatch;
  response: FixtureResponse | ResponseFactory;
  latency?: number;
  chunkSize?: number;
  truncateAfterChunks?: number;
  disconnectAfterMs?: number;
  /**
   * How a stream that `truncateAfterChunks` or `disconnectAfterMs` interrupts drops, after the
   * chunks it let through: `"close"` (default) closes the connection, which a client reads as a
   * body that ended early; `"reset"` resets it (a TCP RST), which a client reads as `ECONNRESET`,
   * as a connection a provider or a proxy in front of it dropped part way usually reads.
   */
  interruptWith?: InterruptWith;
  /**
   * OpenAI Chat Completions streams only: how a reply's tool calls are laid out in chunks, which
   * providers do differently. `"split"` (default): a call's id and name with empty arguments,
   * then its arguments in `chunkSize` slices, call after call. `"atomic"`: each call whole in one
   * chunk. `"batched"`: every call whole in one chunk. `"interleaved"`: every call's id and name
   * first, then argument slices alternating between the calls by index.
   */
  toolCallChunks?: ToolCallChunks;
  streamingProfile?: StreamingProfile;
  recordedTimings?: RecordedTimings;
  replaySpeed?: number;
  misbehavior?: MisbehaviorConfig | MisbehaviorFaultId;
  chaos?: ChaosConfig;
  /** Stream hold: pause the streamed reply after `hold.afterFrames` counted frames. */
  hold?: FixtureHold;
  /**
   * Opt into OpenRouter's `: OPENROUTER PROCESSING` SSE keepalive comment
   * lines on this fixture's streamed OpenRouter responses (default OFF).
   * A faithful client skips `:`-prefixed lines before JSON-parsing; enabling
   * this exercises that path. No effect on non-streaming or OpenAI responses.
   */
  openRouterProcessing?: boolean;
  /**
   * Opt into `streamingProfile` / `recordedTimings` timing on this fixture's
   * non-streaming (`stream: false`) OpenAI chat completion replies (default OFF).
   * When enabled, the single JSON reply waits about as long as the streamed
   * reply would. Without it, non-streaming replies return immediately. Bare
   * `latency` never delays non-streaming replies. Other providers ignore it; to
   * delay them too, use {@link Fixture.nonStreamingTimingAllProviders}.
   */
  nonStreamingTiming?: boolean;
  /**
   * Opt into `streamingProfile` / `recordedTimings` timing on this fixture's
   * non-streaming (`stream: false`) replies on these providers (default OFF):
   * OpenAI Chat Completions, Anthropic Messages, OpenAI Responses, Gemini and
   * Vertex AI `generateContent`, Gemini Interactions, Cohere v2 chat, Bedrock
   * InvokeModel and Converse, Ollama `/api/chat` and `/api/generate`, and
   * OpenRouter chat completions (`/api/v1/chat/completions`), which is served
   * as OpenAI Chat Completions, so `nonStreamingTiming` also delays it.
   * Audio transcription replies are not delayed. The delay is the same as
   * {@link Fixture.nonStreamingTiming} gives on OpenAI Chat Completions: the
   * single JSON reply waits about as long as the streamed reply would. It
   * needs a `streamingProfile` or `recordedTimings`. Bare `latency` never delays
   * non-streaming replies, and error replies are never delayed. Setting it to
   * `false` does not turn off `nonStreamingTiming: true`.
   */
  nonStreamingTimingAllProviders?: boolean;
  metadata?: {
    systemHash?: string;
    toolsHash?: string;
    /**
     * Hash of the request this fixture was recorded on, written by the
     * recorder when the request has a system prompt or tools. At replay, a
     * matching request that hashes differently is flagged in the journal
     * ({@link JournalEntry} `response.staleFixture`) and logged; it is still
     * served. Fixtures without it are never checked.
     */
    requestHash?: string;
  };
}

export type FixtureOpts = Omit<Fixture, "match" | "response">;
export type EmbeddingFixtureOpts = Pick<FixtureOpts, "latency" | "chaos">;
/**
 * Options for the fal queue/run fixture builders. Adds `billableUnits`, which
 * is emitted as the `x-fal-billable-units` header on the completed
 * `queue-result` response (see {@link RawJSONResponse.billableUnits}).
 */
export type FalQueueOpts = FixtureOpts & { billableUnits?: number };

// Fixture file format (JSON on disk)
//
// File-entry types are intentionally relaxed compared to their runtime
// counterparts so that fixture authors can write JSON objects where the
// API ultimately expects a JSON *string*.  The fixture loader auto-
// stringifies these before building the runtime Fixture.

export interface FixtureFileToolCall {
  name: string;
  /** Accepts a JSON object or array for convenience — the loader will JSON.stringify it. */
  arguments: string | Record<string, unknown> | unknown[];
  id?: string;
  /** OpenAI Responses namespace; see {@link ToolCall.namespace}. */
  namespace?: string;
  /** Gemini 3 and later; see {@link ToolCall.thoughtSignature}. */
  thoughtSignature?: string;
}

/** On-disk counterpart of {@link CustomToolCall} (`customToolCalls` entries). */
export interface FixtureFileCustomToolCall {
  /** Optional in a file: every `customToolCalls` entry is a custom call. */
  type?: "custom";
  name: string;
  /** Free-text input, never parsed or stringified. */
  input: string;
  id?: string;
  namespace?: string;
}

/**
 * On-disk counterpart of {@link FixtureBlock}. A `toolCall` block's
 * `arguments` is relaxed exactly like {@link FixtureFileToolCall} so authors
 * may write a JSON object/array; the loader JSON.stringifies it into the
 * runtime string form. Normalizes to a {@link FixtureBlock}.
 */
export type FixtureFileBlock =
  | {
      type: "text";
      text: string;
      annotations?: Record<string, unknown>[];
      citations?: Record<string, unknown>[];
      /**
       * OpenAI Responses API only: `true` serves this text as a further
       * `output_text` part of the message item opened by the preceding text
       * block, as recorded from a multi-part upstream message. Other providers
       * ignore it.
       */
      continuesMessage?: boolean;
    }
  | {
      type: "toolCall";
      name: string;
      /** Accepts a JSON object or array for convenience — the loader will JSON.stringify it. */
      arguments: string | Record<string, unknown> | unknown[];
      id?: string;
      namespace?: string;
      /** Gemini 3 and later; see {@link ToolCall.thoughtSignature}. */
      thoughtSignature?: string;
    };

/** On-disk counterpart of {@link ResponsesFixtureBlock} (`responsesBlocks` entries). */
export type FixtureFileResponsesBlock =
  | FixtureFileBlock
  | { type: "customToolCall"; name: string; input: string; id?: string; namespace?: string };

export interface FixtureFileToolCallResponse extends ResponseOverrides {
  toolCalls: FixtureFileToolCall[];
  /** See {@link ToolCallResponse.customToolCalls}. */
  customToolCalls?: FixtureFileCustomToolCall[];
  reasoning?: string;
  /** Real Anthropic thinking-block signature; see {@link TextResponse.reasoningSignature}. */
  reasoningSignature?: string;
  /** Anthropic redacted_thinking block data; see {@link TextResponse.redactedThinking}. */
  redactedThinking?: string[];
  /**
   * Anthropic Messages only: further thinking blocks served ahead of the answer's own thinking
   * block (`reasoning`), in order, as a reply with several thinking blocks gives them (interleaved
   * thinking, progress updates under `thinking.display: "updates"`). Each carries its recorded
   * `signature`, or one aimock issues, and is checked when a request sends it back. Other wires
   * ignore it.
   */
  thinkingBlocks?: { thinking: string; signature?: string }[];
  webSearches?: string[];
  /** See {@link ToolCallResponse.toolSearches}. */
  toolSearches?: ToolSearch[];
}

export interface FixtureFileTextResponse extends ResponseOverrides {
  /** Accepts a JSON object or array (structured output) — the loader will JSON.stringify it. */
  content: string | Record<string, unknown> | unknown[];
  reasoning?: string;
  /** Real Anthropic thinking-block signature; see {@link TextResponse.reasoningSignature}. */
  reasoningSignature?: string;
  /** Anthropic redacted_thinking block data; see {@link TextResponse.redactedThinking}. */
  redactedThinking?: string[];
  /**
   * Anthropic Messages only: further thinking blocks served ahead of the answer's own thinking
   * block (`reasoning`), in order, as a reply with several thinking blocks gives them (interleaved
   * thinking, progress updates under `thinking.display: "updates"`). Each carries its recorded
   * `signature`, or one aimock issues, and is checked when a request sends it back. Other wires
   * ignore it.
   */
  thinkingBlocks?: { thinking: string; signature?: string }[];
  webSearches?: string[];
}

export interface FixtureFileContentWithToolCallsResponse extends ResponseOverrides {
  /**
   * Accepts a JSON object or array (structured output) — the loader will
   * JSON.stringify it. OPTIONAL only for a BLOCKS-ONLY fixture (mirrors
   * {@link ContentWithToolCallsResponse.content}); required for the
   * legacy/combined shapes.
   */
  content?: string | Record<string, unknown> | unknown[];
  /** See {@link FixtureFileContentWithToolCallsResponse.content} — optional only for the blocks-only shape. */
  toolCalls?: FixtureFileToolCall[];
  /** See {@link ToolCallResponse.customToolCalls}. */
  customToolCalls?: FixtureFileCustomToolCall[];
  /**
   * Optional ordered streaming blocks (mirrors the in-memory
   * {@link ContentWithToolCallsResponse.blocks}). When present, builders stream
   * these in array order (tool-first / interleaved); a `toolCall` block's
   * object `arguments` is auto-stringified just like `toolCalls[].arguments`.
   * Absent → legacy text-first path runs unchanged. Purely additive. Uses the
   * on-disk {@link FixtureFileBlock} shape with relaxed `arguments`. A non-empty
   * `blocks` array alone makes this a first-class blocks-only fixture.
   */
  blocks?: FixtureFileBlock[];
  /** See {@link ContentWithToolCallsResponse.responsesBlocks}. */
  responsesBlocks?: FixtureFileResponsesBlock[];
  reasoning?: string;
  /** Real Anthropic thinking-block signature; see {@link TextResponse.reasoningSignature}. */
  reasoningSignature?: string;
  /** Anthropic redacted_thinking block data; see {@link TextResponse.redactedThinking}. */
  redactedThinking?: string[];
  /**
   * Anthropic Messages only: further thinking blocks served ahead of the answer's own thinking
   * block (`reasoning`), in order, as a reply with several thinking blocks gives them (interleaved
   * thinking, progress updates under `thinking.display: "updates"`). Each carries its recorded
   * `signature`, or one aimock issues, and is checked when a request sends it back. Other wires
   * ignore it.
   */
  thinkingBlocks?: { thinking: string; signature?: string }[];
  webSearches?: string[];
  /** See {@link ToolCallResponse.toolSearches}. */
  toolSearches?: ToolSearch[];
}

export type FixtureFileResponse =
  | FixtureFileTextResponse
  | FixtureFileToolCallResponse
  | FixtureFileContentWithToolCallsResponse
  | ErrorResponse
  | EmbeddingResponse
  | ImageResponse
  | AudioResponse
  | TranscriptionResponse
  | VideoResponse
  | RawJSONResponse
  | RawResponse
  | LiveFixtureResponse;

export interface FixtureFile {
  fixtures: FixtureFileEntry[];
}

export interface FixtureFileEntry {
  match: {
    userMessage?: string;
    /**
     * String (single substring) or array of strings (all must be present).
     * Mirrors the runtime FixtureMatch.systemMessage but without the RegExp
     * form, which JSON cannot express.
     */
    systemMessage?: string | string[];
    inputText?: string;
    /** Mirrors the exact embedding request match in FixtureMatch. */
    embeddingRequest?: FixtureMatch["embeddingRequest"];
    toolCallId?: string;
    /**
     * Substring matched against the last tool-result message's text content.
     * Mirrors the runtime FixtureMatch.toolResultContains.
     */
    toolResultContains?: string;
    toolName?: string;
    /** Mirrors the runtime FixtureMatch.toolNamespace. */
    toolNamespace?: string;
    model?: string;
    responseFormat?: string;
    sequenceIndex?: number;
    turnIndex?: number;
    /**
     * Turn-scoped tool-result presence gate: matches on whether the CURRENT turn
     * (the messages after the last `role: "user"` message) contains a `role: "tool"`
     * message, not the whole conversation. Falls back to scanning the whole
     * conversation when the request has no user message. Mirrors the runtime
     * `FixtureMatch.hasToolResult`.
     */
    hasToolResult?: boolean;
    /** Mirrors the runtime FixtureMatch.requestHash. */
    requestHash?: string;
    endpoint?:
      | "chat"
      | "image"
      | "speech"
      | "transcription"
      | "translation"
      | "video"
      | "embedding"
      | "audio-gen"
      | "elevenlabs-tts"
      | "elevenlabs-voice-design"
      | "elevenlabs-voice"
      | "elevenlabs-voice-get"
      | "elevenlabs-voice-delete"
      | "elevenlabs-stt"
      | "elevenlabs-audio-isolation"
      | "byteplus-tts"
      | "fal-audio"
      | "fal"
      | "realtime"
      | "realtime-transcription"
      | "realtime-translation"
      | "openai-live"
      | "catalog";
    /** Mirrors the runtime FixtureMatch.catalogRequest. */
    catalogRequest?: CatalogRequestMatch;
    context?: string;
    // predicate not supported in JSON files
  };
  response: FixtureFileResponse;
  latency?: number;
  chunkSize?: number;
  truncateAfterChunks?: number;
  disconnectAfterMs?: number;
  /** See {@link Fixture.interruptWith}. */
  interruptWith?: InterruptWith;
  /** See {@link Fixture.toolCallChunks}. */
  toolCallChunks?: ToolCallChunks;
  streamingProfile?: StreamingProfile;
  recordedTimings?: RecordedTimings;
  replaySpeed?: number;
  misbehavior?: MisbehaviorConfig | MisbehaviorFaultId;
  chaos?: ChaosConfig;
  /** See {@link Fixture.hold}. */
  hold?: FixtureHold;
  /** See {@link Fixture.openRouterProcessing}. */
  openRouterProcessing?: boolean;
  /** See {@link Fixture.nonStreamingTiming}. */
  nonStreamingTiming?: boolean;
  /** See {@link Fixture.nonStreamingTimingAllProviders}. */
  nonStreamingTimingAllProviders?: boolean;
  metadata?: {
    systemHash?: string;
    toolsHash?: string;
    /**
     * Hash of the request this fixture was recorded on, written by the
     * recorder when the request has a system prompt or tools. At replay, a
     * matching request that hashes differently is flagged in the journal
     * ({@link JournalEntry} `response.staleFixture`) and logged; it is still
     * served. Fixtures without it are never checked.
     */
    requestHash?: string;
  };
}

// Request journal

/**
 * A recorded request body.
 *
 * Most journal entries carry a chat-completion request, but every service
 * journals through one entry type and several of them record a body that is
 * not one: the fine-tuning create payload is recorded verbatim so the journal
 * reports what the caller actually sent, and the journal's own size cap
 * substitutes a truncation marker for an oversized body. Neither shape has a
 * `model`/`messages` pair, so typing the field as `ChatCompletionRequest`
 * alone forces those writers through a cast that claims fields that are not
 * there — the second member exists so they do not have to lie.
 *
 * TypeScript collapses the two for ASSIGNMENT (`ChatCompletionRequest` has an
 * index signature, so it is itself a `Record<string, unknown>`); the union is
 * kept two-membered because it is what the field means, not because it narrows
 * anything. For READING, treat the body as opaque JSON — that is already how
 * every consumer uses it (the journal cap re-serializes it, `GET
 * /__aimock/journal` hands it back) — and property-check before reaching for a
 * chat-request field.
 */
export type JournalBody = ChatCompletionRequest | Record<string, unknown>;

export interface JournalEntry {
  id: string;
  timestamp: number;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: JournalBody | null;
  /**
   * The request body exactly as the client sent it (parsed JSON), on the Anthropic Messages,
   * OpenAI Responses, Chat Completions (OpenAI, Google's OpenAI-compatible endpoint, OpenRouter,
   * Azure OpenAI, BytePlus) and native Gemini / Vertex AI endpoints. `body` is the request as
   * fixtures match it, which leaves out what a test of the client must see: thinking blocks and
   * their signatures, reasoning items and their encrypted content, Gemini thought signatures,
   * `cache_control` marks, `thinking`, `store` and `include`.
   *
   * Capped like `body`: a request whose JSON is over 64 KB is kept as the truncation marker
   * `{ __aimock_truncated: true, originalByteSize, note }`, so a long session does not hold every
   * conversation it answered. A fixture's `predicate` and response factory get the whole request
   * as sent ({@link SentRequest}), uncapped.
   */
  requestBody?: unknown;
  /**
   * What aimock did to the request before answering it, as the Messages API reports it in
   * `input_transformations` under the `thinking-binding-controls-2026-08-01` beta: each thinking
   * block dropped for `thinking.block_binding.prefix_mismatch_behavior: "drop_block"`. Set only
   * when a block was dropped, so a test can tell that reasoning it sent back was not used.
   */
  inputTransformations?: { type: string; path: string; reason: string }[];
  service?: string;
  /**
   * Resolved test id of an MCP request (`"__default__"` when none), for an
   * MCP mount to set. Journal test-id filtering does not read it: it
   * re-derives the id from the headers and path (`journalEntryTestId`).
   */
  testId?: string;
  /** Resolved context of an MCP request, `null` when none; for an MCP mount to set. */
  context?: string | null;
  response: {
    status: number;
    fixture: Fixture | null;
    /** For an MCP mount to set on `tools/call` entries a fake answered or failed. */
    mcpFake?: { id: string | null; outcome: McpFakeOutcome };
    /**
     * What was going to serve this request. "fixture" = a fixture matched (or
     * would have, before chaos intervened). "proxy" = no fixture matched and
     * proxy was configured. "internal" = entries where the request was served
     * by aimock's own synthetic logic — neither a matched fixture nor a
     * configured proxy: chaos-path entries (e.g. chaos on the OpenRouter
     * video lifecycle endpoints; in REPLAY mode their normal 200/400/401/404
     * entries omit source, while record-mode 200s on those endpoints carry
     * source:"proxy"), the OpenRouter video models listing synthesized as the
     * fallback after a FAILED proxy attempt, and the services whose responses
     * are synthesized outright — every fine-tuning entry carries it, success
     * and error alike, since that store is aimock's own and no fixture or
     * proxy ever serves it. Absent when the distinction doesn't apply
     * (e.g. 404/503 fallback where nothing was going to serve).
     */
    source?: "fixture" | "proxy" | "internal";
    interrupted?: boolean;
    interruptReason?: string;
    /**
     * The error message of a failed request, set in two cases:
     * - The request failed before any content was sent, and `status` is 500:
     *   a fixture tool-call error (HTTP or WebSocket), or any builder error on
     *   the WebSocket Responses transport.
     * - The handler crashed AFTER the response completed. The client received
     *   `status` in full, so this is not an interruption.
     */
    error?: string;
    chaosAction?: ChaosAction;
    /**
     * Where a SEEDED `chaosAction` came from, so a failure seen in the journal can be
     * replayed: the effective seed, the request identity key and the occurrence of
     * that key. Present only when the request resolved a chaos seed; an unseeded
     * chaos entry never carries it.
     */
    chaosOrigin?: { seed: string; key: string; occurrence: number };
    /** Full prepared fault output; interrupted delivery is recorded separately above. */
    misbehavior?: MisbehaviorSummary;
    /** When the X-AIMock-Strict header overrode the server default. */
    strictOverride?: boolean;
    /** MR8 / MR11 / MR14: why a forwarded MCP record-mode message was not recorded. */
    recordSkipped?: string;
    /**
     * Set when the served fixture has a recorded `metadata.requestHash` and
     * this request hashes differently: the request changed since the
     * recording. `expected` is the recorded hash, `actual` the request's.
     * The fixture was still served. Absent otherwise.
     */
    staleFixture?: { expected: string; actual: string };
  };
}

// SSE chunk types (OpenAI format)

/**
 * OpenRouter-only additions layered onto a `usage` object when a response is
 * shaped for the OpenRouter `/api/v1/...` base. `cost`/`cost_details` are
 * NULLABLE and emitted only when a fixture supplies a cost (default: omitted).
 * When `cost_details` is emitted it carries all three upstream fields (partial
 * objects break the canonical SDK). The detail breakdowns and `is_byok` appear
 * only when a fixture overrides them; an emitted `prompt_tokens_details` always
 * carries `cached_tokens` and an emitted `completion_tokens_details` always
 * carries `reasoning_tokens` (required-if-present in the AI SDK provider).
 */
export interface OpenRouterUsageExtras {
  cost?: number;
  cost_details?: {
    upstream_inference_cost: number;
    upstream_inference_prompt_cost: number;
    upstream_inference_completions_cost: number;
    [key: string]: unknown;
  };
  prompt_tokens_details?: {
    cached_tokens: number;
    cache_write_tokens?: number;
    audio_tokens?: number;
    [key: string]: unknown;
  };
  completion_tokens_details?: { reasoning_tokens: number; [key: string]: unknown };
  is_byok?: boolean;
  /**
   * Provider usage fields aimock does not model, passed through verbatim from a
   * fixture's `response.usage` (typically written by the recorder from a real
   * upstream usage frame — e.g. OpenRouter `native_tokens_prompt`).
   */
  [key: string]: unknown;
}

export interface SSEChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: SSEChoice[];
  /** Nullable: OpenRouter shaping emits this on every chunk (null when unset). */
  system_fingerprint?: string | null;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  } & OpenRouterUsageExtras;
  /** OpenRouter top-level provider that served the chunk. OpenRouter shaping only. */
  provider?: string;
  /** OpenRouter emits `service_tier: null` on the final (usage-bearing) chunk. Shaping only. */
  service_tier?: string | null;
}

export interface SSEChoice {
  index: number;
  delta: SSEDelta;
  logprobs: null;
  finish_reason: string | null;
  /** OpenRouter raw upstream finish reason, alongside the normalized one. */
  native_finish_reason?: string | null;
}

/** OpenRouter text reasoning detail, paired with the same logical reasoning text. */
export interface ReasoningTextDetail {
  type: "reasoning.text";
  text: string;
  format: "unknown";
  index: number;
}

export interface SSEDelta {
  role?: string;
  content?: string | null;
  reasoning?: string;
  reasoning_details?: ReasoningTextDetail[];
  reasoning_content?: string;
  tool_calls?: SSEToolCallDelta[];
  /**
   * Fixture URL `citations`, sent once on their own chunk just before the
   * finish chunk: after the content chunks and after any tool-call chunks.
   */
  annotations?: ChatCompletionAnnotation[];
}

/** A Chat Completions `url_citation` annotation (`message.annotations` / `delta.annotations`). */
export interface ChatCompletionAnnotation {
  type: "url_citation";
  url_citation: { url: string; title: string; start_index: number; end_index: number };
}

export interface SSEToolCallDelta {
  index: number;
  id?: string;
  type?: "function";
  function?: { name?: string; arguments?: string };
}

// Non-streaming completion response types (OpenAI format)

export interface ChatCompletion {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: ChatCompletionChoice[];
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  } & OpenRouterUsageExtras;
  /**
   * Nullable: OpenRouter shaping always emits this on the non-streaming
   * response (null when no override) because the canonical `@openrouter/sdk`
   * requires the field. OpenAI responses omit it unless overridden.
   */
  system_fingerprint?: string | null;
  /** OpenRouter top-level provider that served the request. OpenRouter shaping only. */
  provider?: string;
  /** OpenRouter emits `service_tier: null` on the non-streaming response. Shaping only. */
  service_tier?: string | null;
}

export interface ChatCompletionChoice {
  index: number;
  message: ChatCompletionMessage;
  logprobs: null;
  finish_reason: string;
  /** OpenRouter raw upstream finish reason, alongside the normalized one. */
  native_finish_reason?: string;
}

export interface ChatCompletionMessage {
  role: string;
  content: string | null;
  refusal: string | null;
  reasoning_details?: ReasoningTextDetail[];
  reasoning_content?: string;
  /**
   * OpenRouter emits `reasoning` (null when absent) on the response message.
   * OpenRouter shaping mirrors `reasoning_content` here (or null). Omitted for
   * OpenAI responses.
   */
  reasoning?: string | null;
  tool_calls?: ToolCallMessage[];
  /**
   * Fixture URL `citations`; omitted when the fixture sets none, or only file
   * citations (Chat Completions has no `file_citation` annotation).
   */
  annotations?: ChatCompletionAnnotation[];
}

// Server options

export type RecordProviderKey =
  | "openai"
  | "anthropic"
  | "gemini"
  | "gemini-interactions"
  | "vertexai"
  | "bedrock"
  | "azure"
  | "ollama"
  | "cohere"
  | "elevenlabs"
  | "fal"
  | "openrouter"
  | "veo"
  | "grok"
  | "byteplus"
  | "byteplus-speech";

/** See {@link RecordConfig.matchOn}. */
export type RecordMatchOn = "lastMessage" | "request";

export interface RecordConfig {
  providers: Partial<Record<RecordProviderKey, string>>;
  /**
   * aimock's own built-in upstream API keys, keyed by provider. Opt-in and
   * backward-compatible: when set for a provider, aimock injects the key on a
   * fixture-miss passthrough IF the caller sent no credential or a dummy
   * placeholder (see `applyProviderAuth`); a real caller key always overrides.
   * Only static-key providers are eligible: OpenAI/OpenRouter/Cohere/Grok/BytePlus/Ollama
   * (bearer), Anthropic (x-api-key), Gemini/Gemini-Interactions/Veo
   * (x-goog-api-key), Azure OpenAI (api-key), ElevenLabs (xi-api-key), and fal
   * (Authorization: Key). Signed/OAuth providers (Bedrock SigV4, Vertex AI
   * OAuth) are never rewritten. Sourced from AIMOCK_PROVIDER_*_KEY env vars by
   * the CLI (secrets stay out of `ps`).
   */
  providerKeys?: Partial<Record<RecordProviderKey, string>>;
  fixturePath?: string;
  /** Proxy unmatched requests without saving fixtures or caching in memory. */
  proxyOnly?: boolean;
  /**
   * When true, record the exact model version string returned by the provider
   * (e.g. "gpt-4o-2024-08-06") instead of stripping the date suffix to a
   * canonical alias (e.g. "gpt-4o"). Default: false.
   */
  recordFullModelVersion?: boolean;
  /**
   * What a recorded chat fixture matches on. `"lastMessage"` (the default)
   * keeps the match as before: the last user message, model, turnIndex,
   * hasToolResult and context. `"request"` also saves `match.requestHash`, a
   * hash of the whole request after `requestTransform` (every message, the
   * system prompt, tools and sampling settings), so two conversations that end
   * on the same words but differ earlier each record and replay their own
   * answer. Fixtures recorded without it replay exactly as before.
   */
  matchOn?: RecordMatchOn;
  /**
   * fal-specific recording knobs for the queue-walk recorder. During recording
   * the queue handler POSTs submit, polls `status_url` until COMPLETED, then
   * GETs `response_url` for the final job body — saved as the fixture. Tune
   * the poll cadence and timeout here if upstream is unusually slow or fast.
   */
  fal?: FalRecordConfig;
  /**
   * OpenRouter-video-specific recording knobs for the live lifecycle proxy on
   * `/api/v1/videos` (submit/poll proxied 1:1; completed jobs are captured
   * eagerly as fixtures).
   */
  openRouterVideo?: OpenRouterVideoRecordConfig;
  /**
   * Connection idle timeout (ms) on the upstream request socket — fires if the
   * socket is inactive for this duration at any point before the response body
   * begins. Default: 30_000 (30s). Increase for upstreams with slow initial
   * responses (reasoning models, queue-backed providers).
   *
   * Nuance on the OpenRouter video surface: the small-JSON lifecycle fetches
   * (submit, status poll, models listing) apply this value as a TOTAL
   * deadline on the whole fetch — indistinguishable from an idle timeout for
   * envelope-sized bodies. The byte-bearing content fetches (eager capture,
   * proxy-only content relay) gate only the response HEADERS on this value;
   * their body progress is governed by `bodyTimeoutMs` idle semantics.
   *
   * Ceiling note: the fetch-based OpenRouter proxy paths run on Node's
   * built-in undici dispatcher, which carries its own ~300s
   * headers/body-timeout defaults — values above that ceiling do not take
   * effect on those paths without installing a custom undici dispatcher
   * (out of aimock's scope).
   */
  upstreamTimeoutMs?: number;
  /**
   * Idle timeout (ms) on the upstream response body — fires if the upstream
   * goes silent (no bytes) for this long after the response has started.
   * Default: 30_000 (30s). Reasoning models under concurrent load can leave
   * 30s+ gaps between streaming chunks while the model is thinking; lift this
   * to e.g. 180_000 in those setups. The OpenRouter video content fetches use
   * the same idle semantics: the timer re-arms on every chunk, so a steadily
   * downloading multi-minute video never times out — only a silent stall does.
   */
  bodyTimeoutMs?: number;
  /**
   * Maximum number of bytes aimock will accumulate in memory from a single
   * proxied upstream response on the record/proxy path. The full response is
   * still relayed to the client byte-for-byte; this cap only bounds the
   * in-memory buffer used to collapse/journal the response. Once the cap is
   * exceeded aimock stops appending to the buffer, marks the response as
   * truncated, and skips collapse/recording — preventing both unbounded heap
   * growth and the `RangeError: Invalid string length` that a >512MB string
   * would otherwise throw. Default: 64 MiB.
   */
  maxProxyBufferBytes?: number;
  /**
   * Maximum number of SSE/NDJSON/EventStream frames whose per-frame state
   * (`frameTimestamps`, parse buffers) aimock retains for a single proxied
   * response. Frame state is count-indexed, not byte-sized, so a long-lived or
   * never-ending stream accumulates it unbounded even when `maxProxyBufferBytes`
   * is generous. Tripping truncation on EITHER bytes OR frame count bounds both;
   * on the trip the accumulated frame state is freed and collapse/recording is
   * skipped (the full response is still relayed to the client byte-for-byte).
   * Default: 5,000,000 frames.
   */
  maxProxyBufferFrames?: number;
}

export interface OpenRouterVideoRecordConfig {
  /**
   * Maximum decoded video size (bytes) embedded as `b64` in a recorded
   * fixture. Captures larger than the cap are persisted WITHOUT `b64` (with a
   * `_warning` in the fixture file) so a multi-hundred-MB video cannot bloat
   * the fixture directory. The cap is also a memory guard: an upstream
   * response that DECLARES an over-cap Content-Length is skipped without
   * downloading, and a response with no declared length is streamed with the
   * byte count enforced during the read — on exceed the download is aborted
   * and nothing oversized is retained in memory. In both cases the
   * same-session job serves the placeholder MP4. Default: 33554432 (32 MB
   * decoded). Set 0 for unlimited. Negative or non-integer values are treated
   * as the default (createServer warns at startup).
   */
  maxContentBytes?: number;
}

export interface FalRecordConfig {
  /** Interval between status polls upstream during recording. Default: 1000ms. */
  pollIntervalMs?: number;
  /** Total budget for an upstream queue walk before aborting. Default: 900000ms (15 min) to accommodate video generation. */
  timeoutMs?: number;
}

/** See {@link MockServerOptions.responsesTools}. */
export type ResponsesToolsMode = "legacy" | "extended";

export interface AimockPolicy {
  /** Reject requests missing a provider's required headers. Default "off"; independent of strict. */
  requiredHeaders?: "off" | "enforce";
  /**
   * Whether Anthropic `/v1/messages` and its `count_tokens`, and Bedrock InvokeModel and Converse
   * (streaming or not) check that tool results match tool calls. Default "off" accepts any
   * history. "enforce" answers a missing, duplicate or unknown tool result with the provider's
   * 400 before fixture matching. Independent of strict.
   */
  toolResultPairing?: "off" | "enforce";
  /**
   * Whether Anthropic `/v1/messages` limits `cache_control` blocks. Default "off" accepts any
   * number. "enforce" answers more than 4 in `tools`, `system` and `messages` with Anthropic's
   * 400 before fixture matching. Independent of strict.
   */
  cacheControlLimit?: "off" | "enforce";
  /**
   * What record mode saves from an OpenAI `/v1/embeddings` reply. Default "first" saves only
   * the first vector, which replay repeats for every input. "all" also saves every vector and
   * the usage in `embeddingBatch`, which replay serves without this option.
   */
  recordedEmbeddings?: "first" | "all";
  /**
   * How Ollama `/api/chat` requests read tool call ids. Default "off" numbers the calls
   * `call_0`, `call_1`, ... and gives tool results no id. "keep" uses the ids the client sent
   * and pairs each result with its call by `tool_call_id` or `tool_name`, so `match.toolCallId` works.
   */
  ollamaToolCallIds?: "off" | "keep";
  /**
   * Whether Cohere `/v2/embed` vectors that aimock generates follow `output_dimension`.
   * Default "off" always generates 1024 values. "honor" generates 256, 512, 768, 1024, 1536
   * or 2048 values as requested. Fixture vectors never change.
   */
  cohereOutputDimension?: "off" | "honor";
  /**
   * Whether `/v2/rerank` applies the request's `top_n`. Default "off" returns every fixture
   * result. "limit" returns at most `top_n` results when it is a positive integer, and ignores
   * any other value.
   */
  rerankTopN?: "off" | "limit";
  /**
   * How `/v1/moderations` reads an array of strings. Default "joined" joins them with spaces
   * and returns one result. "each" matches every string on its own and returns one result per
   * string, in order; in strict mode any string without a fixture fails the request. An array
   * of multimodal parts is one input either way.
   */
  moderationArrayInput?: "joined" | "each";
  /**
   * Inbound-auth 401 body. Default "legacy" keeps the 1.45 body on every route:
   * `{"error":{"message","type":"authentication_error","code":"invalid_api_key"}}`.
   * "native" returns provider-native bodies on Anthropic Messages/count_tokens and
   * Gemini/Vertex routes. WebSocket upgrade rejections always use the legacy body.
   */
  authErrors?: "legacy" | "native";
  /**
   * How the OpenAI Responses API ends a fixture turn with `finishReason: "length"`.
   * Default "legacy" ends the stream on `response.completed` with status "incomplete".
   * "native" ends it on `response.incomplete` and adds `incomplete_details`, as OpenAI does.
   */
  truncatedResponses?: "legacy" | "native";
  /**
   * Whether record mode saves that the provider's token limit cut a reply off. Default "off"
   * saves no finish reason, so the recording replays as a complete reply. "keep" saves
   * `finishReason: "length"`, which replay serves without this option.
   */
  recordedFinishReason?: "off" | "keep";
  /**
   * How record mode saves a stream in which the provider sent an error after its 200. Default
   * "off" saves what came before the error as a complete reply. "keep" saves the stream with its
   * error as a raw fixture, and sends the same request to the provider again while recording, as
   * for an error status. Replay serves the fixture without this option.
   */
  recordedStreamErrors?: "off" | "keep";
  /**
   * Shared `GET /v1/models` list body format. Default "legacy" keeps the 1.45
   * OpenAI-format list for every request. "native" returns the Anthropic-format list
   * when the request sends `anthropic-version`, or `x-api-key` without `Authorization`.
   * `GET /v1/models/{id}` and the Gemini catalog routes always select by request.
   */
  modelCatalog?: "legacy" | "native";
  /**
   * Whether `match.systemMessage` also reads `developer` messages on OpenAI-style
   * Chat Completions requests. Default "off" reads only `system` messages. "match"
   * joins `system` and `developer` text in request order.
   */
  developerMessages?: "off" | "match";
  /**
   * Whether Gemini Interactions requests keep the top-level `function_call` steps a
   * stateless client sends back. Default "off" ignores them. "keep" reads them as
   * assistant tool calls, so they count as a turn and are part of the request hash.
   */
  replayedFunctionCalls?: "off" | "keep";
  /**
   * The `content-start` event of a streamed Cohere v2 chat. Default "legacy" sends
   * `{"type":"text"}`. "native" adds the empty `text` field that Cohere sends.
   */
  cohereContentStart?: "legacy" | "native";
  cohereReasoning?: "text" | "thinking";
}

export interface MockServerOptions {
  live?: LiveOptions;
  /**
   * Optional inbound test-client access keys. Omit to preserve permissive
   * behavior. For named keys only, set `apiKeys: []` next to `keys`.
   */
  auth?: ApiKeyAuthConfig;
  /**
   * Reverse proxies in front of aimock whose X-Forwarded-For entries are
   * trusted when resolving the client IP for the access log. A non-negative
   * safe integer (at most Number.MAX_SAFE_INTEGER); anything else, including
   * `null`, fails startup. Default 0: the socket peer. The
   * server does not read the environment: the CLI and config file read
   * `AIMOCK_TRUST_PROXY` (see `AimockConfig.trustProxy`).
   */
  trustProxy?: number;
  /**
   * Print one access-log line per request that goes upstream or is denied,
   * and one sampled `auth_failure` line for a rejected inbound credential
   * (normally at most one per client IP per minute, with a count of the lines
   * it suppressed; a pending count is also written when the IP is forgotten
   * or the server closes). Default: on when `auth.keys` names a key, else
   * off. An explicit `false` turns it off even with named keys. The
   * server does not read the environment: the CLI and config file read
   * `AIMOCK_ACCESS_LOG` (see `AimockConfig.accessLog`).
   */
  accessLog?: boolean;
  port?: number;
  host?: string;
  /**
   * Bind a port and accept connections (default: true). With `false` the server
   * never listens and no port is taken: serve requests by calling
   * `requestHandler(req, res)` from an HTTP server you already run. WebSocket
   * endpoints are not served in this mode. `port` is not used.
   */
  listen?: boolean;
  /**
   * The URL clients use to reach this server when `listen` is `false`, without
   * a trailing slash (for example `http://localhost:3000/api/aimock`). It is
   * reported as the server's `url` and given to mounted services. Ignored when
   * the server listens: `url` is then the bound address.
   */
  baseUrl?: string;
  latency?: number;
  chunkSize?: number;
  /**
   * Divides every replay delay (2 = twice as fast). Recorded answers replay
   * at once unless this is set: a fixture's `recordedTimings` (captured by
   * the recorder) pace a replay only when a replay speed is set here, on the
   * CLI (`--replay-speed`), in the config file or on the fixture. `1` replays
   * the recorded pace. Explicit `latency` and `streamingProfile` delays apply
   * either way, scaled by this (default 1).
   */
  replaySpeed?: number;
  /** Log verbosity. CLI default is "info"; programmatic default (when omitted) is "silent". */
  logLevel?: "silent" | "warn" | "info" | "debug";
  /**
   * Opt in to model misbehavior. Without it, the `misbehavior` option, a
   * fixture's `misbehavior` key and the `X-AIMock-Misbehavior` header are
   * ignored, as in 1.44.0. CLI: `--misbehavior`.
   *
   * When on, addFixture, addFixtures and prependFixture store a per-addition
   * copy, so getFixtures()[i] is the copy. findByFixture, the match-count APIs
   * and journal entry.response.fixture still name the caller's object. A field
   * assigned on that object later (for example `fixture.response = ...`) has no
   * effect; add the fixture again. When off, the caller's object is stored.
   */
  enableMisbehavior?: boolean;
  /** Server-wide misbehavior baseline; read only with `enableMisbehavior: true`. */
  misbehavior?: MisbehaviorConfig | MisbehaviorFaultId;
  chaos?: ChaosConfig;
  /** Enable Prometheus-compatible /metrics endpoint. */
  metrics?: boolean;
  /**
   * Let any web origin use the `/__aimock/*` control API and the legacy
   * `/v1/_requests` route (default: false). When off, the control API answers
   * CORS only for loopback origins (`localhost`, `*.localhost`, `[::1]`, any
   * `127.0.0.0/8` address, IPv4-mapped loopback such as `[::ffff:127.0.0.1]`,
   * and `0.0.0.0`), rejects a request whose `Origin` is not loopback, and
   * rejects a `Host` header that is not an allowed name, on every bind address
   * (see `allowedHosts`).
   * WebSocket upgrades on control paths get the same check; provider routes and
   * provider WebSocket endpoints are not affected. Requests without an `Origin`
   * header (SDKs, curl) pass the `Origin` check but still get the `Host` check.
   * Must be a boolean: any other value fails startup. When omitted,
   * `AIMOCK_ALLOW_CROSS_ORIGIN=1` (or `true`) turns it on.
   */
  allowCrossOrigin?: boolean;
  /**
   * Extra `Host` names the control API accepts (`/__aimock/*`, `/v1/_requests`).
   * The `Host` check blocks DNS rebinding on every bind address. Without this
   * option it accepts: `localhost` and `*.localhost`; IPv4 and bracketed IPv6
   * literals; single-label names such as `aimock`; names ending in `.internal`,
   * `.local`, `.svc` or `.svc.cluster.local`; the bind host; and the machine
   * host name. Port and trailing dot are ignored, and case does not matter.
   * Entries are exact names (no wildcards). `AIMOCK_ALLOWED_HOSTS` (comma
   * separated) adds more. A value other than an array of host names fails
   * startup.
   */
  allowedHosts?: string[];
  /** Strict mode: return 503 instead of 404 when no fixture matches. */
  strict?: boolean;
  /** Optional request policy. Invalid entries warn and are ignored. */
  policy?: AimockPolicy;
  /**
   * Reject fixture tool calls whose `arguments` are not valid JSON instead of
   * serving them as `{}`. Off by default (the 1.44.0 behavior). When on, wires
   * that carry arguments as an object (Anthropic and Bedrock non-streaming,
   * Converse non-streaming, Gemini, Vertex AI, Gemini Interactions
   * non-streaming, Gemini Live, Ollama) answer 500 `aimock_invalid_tool_arguments`
   * (Gemini Live: an error frame), and wires that carry them as a string
   * (Cohere and the streaming Anthropic, Bedrock, Converse and Gemini
   * Interactions paths) serve the authored text unchanged.
   */
  strictToolArguments?: boolean;
  /**
   * OpenAI Responses tool handling. `"legacy"` (the default) matches,
   * counts and journals Responses requests exactly as earlier releases did:
   * only top-level function tools are visible, custom tool call history is not
   * counted, and a `namespace` on a `toolCalls` entry or `toolCall` block is
   * not emitted. `"extended"` makes namespaced, custom and `additional_tools`
   * / `tool_search_output` tools visible to `toolName` and predicates, counts
   * custom tool call rounds for `turnIndex` / `hasToolResult` / `toolCallId`,
   * emits fixture namespaces, applies `match.toolNamespace`,
   * `customToolCalls` and `responsesBlocks` (which `"legacy"` ignores), and
   * makes the recorder keep namespaces and custom tool calls. The mode is
   * fixed when the server starts; changing `responsesTools` on the options
   * object after `createServer` or `LLMock.start()` is unsupported.
   */
  responsesTools?: ResponsesToolsMode;
  /** Record-and-replay: proxy unmatched requests to upstream and save fixtures. */
  record?: RecordConfig;
  /**
   * Maximum number of request/response entries to retain in the in-memory
   * journal. Oldest entries are dropped FIFO when the cap is exceeded.
   * Set to 0 (or omit) for unbounded retention. Negative values are
   * rejected at the CLI parse layer; programmatically they are treated
   * as 0 (unbounded) for back-compat.
   *
   * Default: 1000 (applied by `createServer` when omitted). The CLI passes
   * through its own default. Short-lived test harnesses that want every
   * request recorded can opt in to unbounded retention by passing 0.
   */
  journalMaxEntries?: number;
  /**
   * Maximum UTF-8 byte size of each copy of a request a journal entry keeps (`body` and
   * `requestBody`). A bigger one is kept as the truncation marker
   * `{ __aimock_truncated: true, originalByteSize, note }`.
   *
   * Default: 65536 (64 KB). 0 keeps every body whole, for a short-lived test server whose tests
   * read requests over 64 KB back from the journal; a long-running server should keep a cap, as
   * each request of a tool loop carries the whole conversation so far. CLI:
   * `--journal-body-cap <bytes>`.
   */
  journalBodyCapBytes?: number;
  /**
   * Maximum number of unique testIds retained in the journal's fixture
   * match-count map. Oldest testIds are dropped FIFO when the cap is
   * exceeded. Set to 0 (or omit) for unbounded retention. Negative values
   * are rejected at the CLI parse layer; programmatically they are treated
   * as 0 (unbounded) for back-compat.
   *
   * Default: 500 (applied by `createServer` when omitted). Without a cap
   * this map can grow over time in long-running servers that see many
   * unique testIds.
   */
  fixtureCountsMaxTestIds?: number;
  /**
   * Maximum number of per-request occurrence counters kept for SEEDED chaos
   * (one per distinct testId, seed and request key). Past the cap the least
   * recently used counter is evicted, and that request starts its sequence again
   * at occurrence 0. Must be a positive integer; anything else uses the default.
   * Unseeded chaos keeps no counters.
   *
   * Default: 10000.
   */
  chaosKeysMax?: number;
  /**
   * Normalize requests before matching and recording. Useful for stripping
   * dynamic data (timestamps, UUIDs, session IDs) that would cause fixture
   * mismatches on replay.
   *
   * When set, string matching for `userMessage` and `inputText` uses exact
   * equality (`===`) instead of substring (`includes`) to prevent false
   * positives from shortened keys.
   */
  requestTransform?: (req: ChatCompletionRequest) => ChatCompletionRequest;
  /**
   * Declarative normalisation: each rule's regular expression is replaced (by
   * default removed) in the text of every message, before matching and before
   * recording, so a value that changes between a recording and its replay (a
   * date or time note, a generated id) does not make the replay miss. The
   * request forwarded upstream while recording is left as sent. Runs before
   * `requestTransform`, and like it switches `userMessage` / `inputText`
   * matching to exact equality. Also set by the CLI's repeatable
   * `--normalize` and the config file's `llm.normalize`. An invalid rule fails
   * at startup.
   */
  normalize?: NormalizeRule[];
  /**
   * Configure fal.ai queue polling progression. By default a job completes
   * on submit (preserves the legacy `COMPLETED`-on-submit shape). Opt into a
   * realistic `IN_QUEUE → IN_PROGRESS → COMPLETED` progression by setting
   * positive poll thresholds — useful for exercising client code that polls
   * `/status` and reacts to intermediate states.
   *
   * Applies to the general fal handler (`x-fal-target-host`-routed); the
   * legacy `/fal/queue/...` audio handler is unaffected.
   */
  falQueue?: FalQueueConfig;
  /**
   * Configure OpenRouter async video job polling progression
   * (`pending → in_progress → completed | failed` on `GET /api/v1/videos/{id}`).
   * Same threshold semantics as `falQueue`. By default (0/0) the job is
   * seeded terminal at submit — content is downloadable with zero polls, and
   * the first status poll merely reports the already-terminal status.
   */
  openRouterVideo?: FalQueueConfig;
  /**
   * Configure Google Veo async video job polling progression
   * (`done:false → done:true` on `GET /v1beta/operations/{name}`). Same
   * threshold semantics as `openRouterVideo`; the internal
   * `pending → in_progress → completed | failed` model is serialized to the
   * two-state Veo wire.
   */
  veoVideo?: FalQueueConfig;
  /**
   * Configure xAI Grok Imagine async video job polling progression
   * (`pending → done | failed` on `GET /v1/videos/{request_id}`). Same
   * threshold semantics as `openRouterVideo`; progress is synthesized from the
   * poll count.
   */
  grokVideo?: FalQueueConfig;
  /**
   * Configure BytePlus Ark (Seedance) async video task polling progression
   * (`queued → running → <recorded terminal status>` on
   * `GET /api/v3/contents/generations/tasks/{id}`). Same threshold semantics as
   * `grokVideo`; unlike the others the TERMINAL status is not synthesized — it
   * is whatever the recorded/authored envelope carries.
   */
  bytePlusVideo?: FalQueueConfig;
}

export interface ApiKeyAuthConfig {
  /**
   * Unrestricted inbound keys with no name (logged with key id `anonymous`).
   * Must not be empty, unless `keys` names at least one key: then `[]` is
   * allowed. A config file or env may omit it next to `keys`; it reads as `[]`.
   */
  apiKeys: readonly string[];
  /** Named inbound keys, each with its own upstream policy and limits. Must not be empty when set. */
  keys?: readonly NamedApiKeyConfig[];
}

/**
 * One named inbound key. Its policy applies only to requests that would go to
 * a real upstream provider; fixture replays are never limited or denied.
 * An invalid entry fails startup, and the error never prints a secret.
 */
export interface NamedApiKeyConfig {
  /**
   * Stable name for the access log: 1-64 letters, digits, `.`, `_` or `-`,
   * unique among the keys. `anonymous` is reserved for `apiKeys` entries.
   */
  id: string;
  /**
   * The key value. Give exactly one of this or `secretEnv`. Use a high-entropy
   * secret: the access log prints an unsalted fingerprint of it, and the
   * fingerprint of a weak secret can be guessed offline.
   */
  secret?: string;
  /** Name of an environment variable that holds the key value. */
  secretEnv?: string;
  /**
   * `false`: fixtures only. A fixture miss gets the answer aimock gives when no
   * upstream is configured, not the strict mode answer: other routes give
   * their usual no-fixture 404, and Live fails the session as a fixture
   * mismatch (503). When the miss would have gone upstream (a record upstream
   * is configured for its provider), it is logged as an `upstream_disabled`
   * denial; only then is the access line written. Default: true.
   */
  upstream?: boolean;
  /**
   * Upstream providers this key may use, as aimock provider keys
   * ({@link RecordProviderKey}, for example `openai`, `anthropic`, `gemini`).
   * Names are lower case (surrounding whitespace is trimmed): an unknown name
   * fails startup. Omit to allow every provider; an empty list fails startup.
   */
  providers?: readonly RecordProviderKey[];
  /**
   * Upstream models this key may use: exact names, or a prefix ending in one
   * `*` (no other `*`); surrounding whitespace is trimmed. Omit to allow
   * every model; an empty list or an empty entry fails startup.
   *
   * Applied where aimock proxies a request itself (chat, messages, responses
   * and the other proxyAndRecord routes) and on Live. fal queue walks, video
   * and catalog egress check only `upstream` and `providers`.
   */
  models?: readonly string[];
  /**
   * Upstream requests per minute for this key, counted once per inbound
   * request in fixed wall-clock minute windows. Applied where `models` is;
   * fal queue walks, video and catalog egress are not counted.
   */
  rpm?: number;
  /**
   * Upstream requests in flight at once for this key. Applied where `models`
   * is; fal queue walks, video and catalog egress are not counted.
   */
  concurrency?: number;
}

/**
 * Poll-progression thresholds, documented below in fal queue terms; when used
 * as `openRouterVideo` the states map to `pending` / `in_progress` /
 * `completed | failed`.
 */
export interface FalQueueConfig {
  /**
   * Status polls before transitioning `IN_QUEUE → IN_PROGRESS`. Unset and an
   * explicit `0` differ: when BOTH fields are unset the job completes
   * synchronously on submit (no IN_QUEUE / IN_PROGRESS polls emitted), but
   * explicitly setting this field — even to `0` — enables progression when
   * `pollsBeforeCompleted` is unset, with `pollsBeforeCompleted` defaulting
   * to `pollsBeforeInProgress + 1` so the job passes through IN_PROGRESS
   * (an explicit `pollsBeforeCompleted: 0` completes on submit only when
   * `pollsBeforeInProgress` is `0` or unset — otherwise the clamp below
   * lifts it to `pollsBeforeInProgress`).
   */
  pollsBeforeInProgress?: number;
  /**
   * Status polls before transitioning to `COMPLETED`. Default: 0 when
   * `pollsBeforeInProgress` is also unset (no progression), otherwise
   * `pollsBeforeInProgress + 1` so the job spends one poll in IN_PROGRESS.
   * An explicit value lower than `pollsBeforeInProgress` is clamped up so
   * IN_PROGRESS is never skipped. When equal to a nonzero
   * `pollsBeforeInProgress` — or when `pollsBeforeInProgress` is unset or 0
   * and this field is 1 (the IN_PROGRESS branch consumes the first poll) —
   * the job still spends one poll in IN_PROGRESS, so the terminal status
   * lands one poll later than configured.
   */
  pollsBeforeCompleted?: number;
}

// Handler defaults — the common shape passed from server.ts to every handler

export interface HandlerDefaults {
  /** Present only when misbehavior is enabled; without it no fault is planned. */
  misbehavior?: MisbehaviorScope;
  misbehaviorCounters?: MisbehaviorCounters;
  /** The server journal, set only when the upstream gate is on (see upstream-gate.ts). */
  journal?: Journal;
  latency: number;
  chunkSize: number;
  /**
   * The replay speed the user set, if any. Undefined means recorded timings
   * replay at once; explicit delays scale by 1.
   */
  replaySpeed?: number;
  logger: Logger;
  /**
   * Reads resolve to a `ChaosScope` on a real server (baseline + per-testId
   * overrides); assigning `undefined` drops every runtime override.
   */
  chaos?: ChaosDefaults;
  /**
   * Live per-testId chaos overrides, owned by the server instance so the
   * control API can install one without reaching through the getter.
   */
  chaosByTestId?: Map<string, ChaosConfig>;
  registry?: MetricsRegistry;
  record?: RecordConfig;
  strict?: boolean;
  /** See {@link MockServerOptions.policy}. Request headers override each valid key. */
  policy?: AimockPolicy;
  /** See {@link MockServerOptions.strictToolArguments}. */
  strictToolArguments?: boolean;
  /** See {@link MockServerOptions.responsesTools}. Absent means `"legacy"`. */
  responsesTools?: ResponsesToolsMode;
  requestTransform?: (req: ChatCompletionRequest) => ChatCompletionRequest;
  falQueue?: FalQueueConfig;
  openRouterVideo?: FalQueueConfig;
  veoVideo?: FalQueueConfig;
  grokVideo?: FalQueueConfig;
  /**
   * Configure BytePlus Ark (Seedance) async video task polling progression
   * (`queued → running → <recorded terminal status>` on
   * `GET /api/v3/contents/generations/tasks/{id}`). Same threshold semantics as
   * `grokVideo`; unlike the others the TERMINAL status is not synthesized — it
   * is whatever the recorded/authored envelope carries.
   */
  bytePlusVideo?: FalQueueConfig;
}

// MCP fakes — scenario-scoped MCP tool fakes in fixture files (`mcpFakes`)

/**
 * Block scope: `"shared"`, or exact test id and/or context (at least one;
 * `{}` is not a scope). Readonly: validated scopes are frozen.
 */
export type McpFakeScope =
  | "shared"
  | Readonly<{ testId: string; context?: string }>
  | Readonly<{ testId?: string; context: string }>;

/**
 * `T` with every nested property and array read-only: the type of a value the
 * MCP fakes store deep-freezes before it hands it out.
 */
export type McpFakeDeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends object
    ? { readonly [K in keyof T]: McpFakeDeepReadonly<T[K]> }
    : T;

/** MCP `Annotations` on a content block. */
export interface McpFakeAnnotations {
  audience?: Array<"user" | "assistant">;
  /** From 0 (least) to 1 (most important). */
  priority?: number;
  /** RFC 3339 date-time with seconds and a `Z` or `±hh:mm` offset. */
  lastModified?: string;
}

/** MCP `Icon` on a `resource_link` content block. */
export interface McpFakeIcon {
  src: string;
  mimeType?: string;
  sizes?: string[];
  theme?: "light" | "dark";
}

/** MCP `TextResourceContents` / `BlobResourceContents`: exactly one of `text` / `blob`. */
export type McpFakeResourceContents = {
  uri: string;
  mimeType?: string;
  _meta?: Record<string, unknown>;
} & ({ text: string; blob?: never } | { blob: string; text?: never });

type McpFakeContentCommon = {
  annotations?: McpFakeAnnotations;
  _meta?: Record<string, unknown>;
};

/** One MCP content block of a tool result (`ContentBlock`); `data` and `blob` are base64. */
export type McpFakeContentBlock = McpFakeContentCommon &
  (
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
    | { type: "audio"; data: string; mimeType: string }
    | {
        type: "resource_link";
        uri: string;
        name: string;
        title?: string;
        description?: string;
        mimeType?: string;
        size?: number;
        icons?: McpFakeIcon[];
      }
    | { type: "resource"; resource: McpFakeResourceContents }
  );

/** A full MCP `CallToolResult`, served unchanged. No other keys. */
export interface McpFakeFullResult {
  content: McpFakeContentBlock[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

/**
 * Structured data: any JSON object without the `CallToolResult`
 * keys, served as text plus `structuredContent`.
 */
export type McpFakeStructuredResult = Record<string, unknown> & {
  content?: never;
  isError?: never;
  structuredContent?: never;
  _meta?: never;
};

/**
 * A call entry's `result` value. Validation also checks what the type cannot
 * say: base64 `data` / `blob`, `priority` from 0 to 1, the `lastModified`
 * format, and plain JSON throughout. Unknown keys inside a content item are
 * allowed and served as given.
 */
export type McpFakeResult =
  string | McpFakeContentBlock[] | McpFakeFullResult | McpFakeStructuredResult;

/** How a call entry matches: exactly one of `args` / `anyArgs`. */
export type McpFakeCallMatch =
  { args: Record<string, unknown>; anyArgs?: never } | { anyArgs: true; args?: never };

/** What a call entry answers: exactly one of `result` / `error`. */
export type McpFakeCallAnswer =
  { result: McpFakeResult; error?: never } | { error: string; result?: never };

/** One ordered answer for a tool. */
export type McpFakeCall = McpFakeCallMatch &
  McpFakeCallAnswer & {
    id?: string;
    /** FA3: the notifications the upstream sent on the call's stream before the response. */
    notifications?: McpFakeNotification[];
    /** FA4: the recorded response time in ms (a number >= 0). */
    durationMs?: number;
    /** Stream hold on this call's SSE answer. */
    hold?: FixtureHold;
  };

/** One faked tool in a block. */
export interface McpFakeTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  calls: McpFakeCall[];
}

/** One `mcpFakes` block. */
export interface McpFakeBlock {
  scope: McpFakeScope;
  mount?: string;
  undeclaredTools?: McpFakeUndeclaredPolicy;
  tools: McpFakeTool[];
  /** FA1: the recorded `tools/list` (MCP `Tool` objects, kept verbatim). */
  list?: Record<string, unknown>[];
  /** FA2: provenance of a recording. Never used for matching. */
  recorded?: McpFakeRecorded;
  /** FA5: `"recorded"` (default) plays FA3/FA4 timing; `"immediate"` ignores it. */
  timing?: "recorded" | "immediate";
}

/** FA2 `recorded`: where and when a block was recorded. */
export interface McpFakeRecorded {
  /** The upstream origin only. */
  upstream: string;
  protocolVersion: string;
  serverInfo?: Record<string, unknown>;
  aimockVersion: string;
  /** ISO 8601 date-time with seconds and an offset. */
  at: string;
}

/** MR1 `MCPMock.enableRecording` options. */
export interface McpRecordConfig {
  upstream: string;
  fixturePath?: string;
  proxyOnly?: boolean;
  maxRecordBufferBytes?: number;
  /** MR14 `"Name: value"`; env AIMOCK_MCP_UPSTREAM_AUTH (AM6). */
  upstreamAuth?: string;
  /** S2 (d); env AIMOCK_RECORD_SECRET_VALUES (newline-separated). */
  secretValues?: string[];
  /** MR5 (b): the server's strict default; X-AIMock-Strict still overrides per request. */
  strict?: boolean;
}

/** FA3: one recorded notification of a call entry. */
export interface McpFakeNotification {
  atMs: number;
  method: string;
  params: Record<string, unknown>;
}

export type McpFakeUndeclaredPolicy = "allow" | "deny";

/**
 * The resolved identity of one MCP request: test id, context and undeclared
 * override, each from the request or else from the session.
 * `null` means "not supplied". The identity shape the fake store's matching
 * methods take (`applicable`, `selectTier`, `claim`, `policy`, `declaredTools`,
 * `listTools`).
 */
export interface McpFakeIdentity {
  testId: string | null;
  context: string | null;
  undeclared: McpFakeUndeclaredPolicy | null;
}

/**
 * One raw block as a loader hands it off, before validation. `source` is the
 * entry-id source string; `blockIndex` is `null` when `mcpFakes` is a single object.
 */
export interface McpFakeSource {
  source: string;
  blockIndex: number | null;
  raw: unknown;
}

/**
 * `response.mcpFake.outcome` on a `tools/call` journal entry. `evicted`:
 * the request's test id lost its consumption state to the FIFO test-id cap.
 */
export type McpFakeOutcome = "answered" | "mismatch" | "exhausted" | "not_declared" | "evicted";

/**
 * JSON-RPC error codes of the four fake failures, keyed by
 * `error.data.aimock.code`. `-31010` and `-31011` sit outside the JSON-RPC
 * reserved range. `MCP_FAKE_EVICTED` is for a lookup of a declared tool by a
 * test id whose state the FIFO test-id cap evicted, until it is reset.
 */
export const MCP_FAKE_ERROR_CODES = {
  MCP_FAKE_NOT_DECLARED: -32602,
  MCP_FAKE_MISMATCH: -32602,
  MCP_FAKE_EXHAUSTED: -31010,
  MCP_FAKE_EVICTED: -31011,
} as const;

export type McpFakeErrorCode = keyof typeof MCP_FAKE_ERROR_CODES;
