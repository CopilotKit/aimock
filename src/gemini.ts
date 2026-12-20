/**
 * Google Gemini GenerateContent API support.
 *
 * Translates incoming Gemini requests into the ChatCompletionRequest format
 * used by the fixture router, and converts fixture responses back into the
 * Gemini GenerateContent streaming (or non-streaming) format.
 */
import {
  resolveRequestDecisions,
  strictOverrideField,
  upstreamForMiss,
} from "./response/policy.js";
import { renderError } from "./response/errors.js";
import { serveRawResponse } from "./response/raw.js";

import type * as http from "node:http";
import type {
  AudioResponse,
  ChatCompletionRequest,
  ChatMessage,
  Fixture,
  FixtureBlock,
  HandlerDefaults,
  RecordProviderKey,
  ResponseOverrides,
  ToolCall,
  ToolDefinition,
} from "./types.js";
import {
  isTextResponse,
  isToolCallResponse,
  isCombinedFixtureResponse,
  isErrorResponse,
  isRawResponse,
  isAudioResponse,
  extractOverrides,
  requireServedFunctionToolCalls,
  requireEmittedFunctionToolCalls,
  validateToolsField,
  formatToMime,
  flattenHeaders,
  isJsonObject,
  getContext,
  getTestId,
  resolveFixtureBlockOutcome,
  resolveCitations,
  resolveResponse,
  resolveReasoningForModel,
  strictNoMatchMessage,
  strictNoMatchLogLine,
  servedToolArgs,
  fixtureFiles,
  type ResolvedCitation,
  surrogateSafeChunks,
  attachSentRequest,
} from "./helpers.js";
import { redactCredentialQuery } from "./credential-query.js";
import { geminiResponseFormat, responseFormatField } from "./response-format.js";
import { requestPromptText } from "./response/usage/estimate.js";
import { matchFixtureDiagnostic, recordMatchOptions } from "./router.js";
import { writeErrorResponse, sseCodec } from "./sse-writer.js";
import type { Journal } from "./journal.js";
import { Logger } from "./logger.js";
import { applyChaosAsync } from "./chaos.js";
import { proxyAndRecord } from "./recorder.js";
import { planMisbehavior, recordMisbehaviorOutcome, type MisbehaviorPlan } from "./misbehavior.js";
import { mapGeminiFinish } from "./response/finish.js";
import { deliverJson, deliverStream } from "./response/deliver.js";
import { proxyInterruption, withHangUpDetection } from "./response/proxy.js";
import { misbehaviorPayloadLength, servedPayloadLength } from "./response/timing.js";
import { render as renderGeminiUsage } from "./response/usage/codecs/gemini.js";
import {
  checkGeminiContents,
  checksThoughtSignatures,
  fixtureFirstCallSignature,
  fixtureThoughtSignatures,
  stampGeminiParts,
} from "./gemini-thought-signatures.js";

// ─── Gemini request types ───────────────────────────────────────────────────

interface GeminiPart {
  text?: string;
  thought?: boolean;
  functionCall?: { name: string; args: Record<string, unknown>; id?: string };
  functionResponse?: { name: string; response: unknown; id?: string };
  inlineData?: { mimeType: string; data: string };
  /** Gemini 3 and later: the signature on the first function call of a step. */
  thoughtSignature?: string;
  // Snake_case spellings the Gemini API also accepts (#658).
  function_call?: GeminiPart["functionCall"];
  function_response?: GeminiPart["functionResponse"];
}

// Map the snake_case function_call / function_response keys onto their
// camelCase names. Parts that already use camelCase are returned unchanged.
function normalizeGeminiPart<T extends object>(p: T): T {
  if (p === null || typeof p !== "object") return p;
  return withCamelKey(
    withCamelKey(p, "function_call", "functionCall"),
    "function_response",
    "functionResponse",
  );
}

interface GeminiContent {
  role?: string;
  parts: GeminiPart[];
}

// Copy `obj[snake]` onto `obj[camel]` when only the snake_case key is set.
// Returns the same object when there is nothing to copy.
function withCamelKey<T extends object>(obj: T, snake: string, camel: string): T {
  const rec = obj as Record<string, unknown>;
  if (rec[camel] !== undefined || rec[snake] === undefined) return obj;
  return { ...obj, [camel]: rec[snake] };
}

// Map the snake_case top-level request keys that the parser reads onto their
// camelCase names (#658): system_instruction, tools[].function_declarations
// (and each declaration's parameters_json_schema), and generation_config
// with the fields read from it. camelCase wins when both spellings are set.
// A camelCase request is returned as the same object.
export function normalizeGeminiRequest<T extends object>(req: T): T {
  if (!isJsonObject(req)) return req;
  let out = withCamelKey(req, "system_instruction", "systemInstruction");
  out = withCamelKey(out, "generation_config", "generationConfig");
  const rec = out as Record<string, unknown>;

  const config = rec.generationConfig;
  if (isJsonObject(config)) {
    let next = withCamelKey(config, "max_output_tokens", "maxOutputTokens");
    next = withCamelKey(next, "top_p", "topP");
    next = withCamelKey(next, "top_k", "topK");
    next = withCamelKey(next, "response_mime_type", "responseMimeType");
    next = withCamelKey(next, "response_schema", "responseSchema");
    next = withCamelKey(next, "response_json_schema", "responseJsonSchema");
    if (next !== config) out = { ...out, generationConfig: next };
  }

  const tools = rec.tools;
  if (Array.isArray(tools)) {
    let changed = false;
    const nextTools = tools.map((tool: unknown) => {
      if (!isJsonObject(tool)) return tool;
      let next = withCamelKey(tool, "function_declarations", "functionDeclarations");
      const decls = next.functionDeclarations;
      if (Array.isArray(decls)) {
        const nextDecls = decls.map((d: unknown) =>
          isJsonObject(d) ? withCamelKey(d, "parameters_json_schema", "parametersJsonSchema") : d,
        );
        if (nextDecls.some((d, i) => d !== decls[i])) {
          next = { ...next, functionDeclarations: nextDecls };
        }
      }
      if (next !== tool) changed = true;
      return next;
    });
    if (changed) out = { ...out, tools: nextTools };
  }
  return out;
}

// Map `rec[key]` through `fn` when it is a JSON object, and return a copy of
// `rec` only when `fn` changed it.
function mapObjectKey<T extends object>(
  rec: T,
  key: string,
  fn: (v: Record<string, unknown>) => Record<string, unknown>,
): T {
  const v = (rec as Record<string, unknown>)[key];
  if (!isJsonObject(v)) return rec;
  const next = fn(v);
  return next === v ? rec : { ...rec, [key]: next };
}

// Map `rec[key]` element-wise through `fn` when it is an array, and return a
// copy of `rec` only when `fn` changed an element.
function mapArrayKey<T extends object>(rec: T, key: string, fn: (v: unknown) => unknown): T {
  const v = (rec as Record<string, unknown>)[key];
  if (!Array.isArray(v)) return rec;
  const next = v.map(fn);
  return next.some((x, i) => x !== v[i]) ? { ...rec, [key]: next } : rec;
}

// Map the snake_case keys of one Gemini Live client frame onto their
// camelCase names (#736). Proto JSON accepts both spellings, and Google's
// Python SDK sends `client_content` / `tool_response` / `realtime_input` at
// the top level. Covers the setup body (through normalizeGeminiRequest), the
// `client_content` turns (turn_complete, function_call / function_response
// parts) and `tool_response.function_responses`. camelCase wins when both
// spellings are set. A camelCase frame is returned as the same object.
export function normalizeGeminiLiveMessage<T extends object>(msg: T): T {
  if (!isJsonObject(msg)) return msg;
  let out = withCamelKey(msg, "client_content", "clientContent");
  out = withCamelKey(out, "tool_response", "toolResponse");
  out = withCamelKey(out, "realtime_input", "realtimeInput");

  // `config` is aimock's alias for `setup`.
  for (const key of ["setup", "config"]) {
    out = mapObjectKey(out, key, normalizeGeminiRequest);
  }

  out = mapObjectKey(out, "clientContent", (content) =>
    mapArrayKey(withCamelKey(content, "turn_complete", "turnComplete"), "turns", (turn) =>
      isJsonObject(turn)
        ? mapArrayKey(turn, "parts", (p) => (isJsonObject(p) ? normalizeGeminiPart(p) : p))
        : turn,
    ),
  );

  out = mapObjectKey(out, "toolResponse", (resp) =>
    withCamelKey(resp, "function_responses", "functionResponses"),
  );
  return out;
}

interface GeminiFunctionDeclaration {
  name: string;
  description?: string;
  parameters?: object;
  parametersJsonSchema?: object;
}

interface GeminiToolDef {
  functionDeclarations?: GeminiFunctionDeclaration[];
}

interface GeminiRequest {
  contents?: GeminiContent[];
  systemInstruction?: GeminiContent;
  tools?: GeminiToolDef[];
  generationConfig?: {
    temperature?: number;
    maxOutputTokens?: number;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

// ─── Input conversion: Gemini → ChatCompletions messages ────────────────────

/**
 * Validate the shape of a Gemini `generateContent` body.
 *
 * Returns an error detail string when the shape is wrong, or null when
 * `geminiToCompletionRequest` can safely consume it. Wrong types here used
 * to throw inside the converter (`parts.filter` on a missing `parts`,
 * iterating the characters of a string `contents`, `.flatMap` on a string
 * `tools`) and surface as 500s. A present-but-part-less content or
 * systemInstruction is tolerated (treated as no text) rather than rejected.
 */
function validateGeminiBody(req: GeminiRequest): string | null {
  if (req.contents !== undefined && req.contents !== null && !Array.isArray(req.contents)) {
    return "contents must be an array";
  }
  if (Array.isArray(req.contents)) {
    for (let i = 0; i < req.contents.length; i++) {
      const content = req.contents[i] as unknown;
      if (content === null || typeof content !== "object" || Array.isArray(content)) {
        return `contents[${i}] must be an object`;
      }
      const parts = (content as { parts?: unknown }).parts;
      if (parts !== undefined && parts !== null && !Array.isArray(parts)) {
        return `contents[${i}].parts must be an array`;
      }
    }
  }
  if (req.systemInstruction !== undefined && req.systemInstruction !== null) {
    if (typeof req.systemInstruction !== "object" || Array.isArray(req.systemInstruction)) {
      return "systemInstruction must be an object";
    }
    const parts = req.systemInstruction.parts as unknown;
    if (parts !== undefined && parts !== null && !Array.isArray(parts)) {
      return "systemInstruction.parts must be an array";
    }
  }
  const toolsError = validateToolsField(req.tools);
  if (toolsError) return toolsError;
  if (Array.isArray(req.tools)) {
    for (const [toolIndex, tool] of req.tools.entries()) {
      if (!Array.isArray(tool.functionDeclarations)) continue;
      const declarationIndex = tool.functionDeclarations.findIndex(
        (declaration) => declaration === null,
      );
      if (declarationIndex !== -1) {
        return `tools[${toolIndex}].functionDeclarations[${declarationIndex}] must not be null`;
      }
    }
  }
  return null;
}

export function geminiSystemText(
  instruction: { parts?: GeminiPart[] | null } | null | undefined,
): string {
  return (instruction?.parts ?? [])
    .filter((p) => p !== null && p !== undefined && p.text !== undefined)
    .map((p) => p.text!)
    .join("");
}

export function geminiToCompletionRequest(
  rawReq: GeminiRequest,
  model: string,
  stream: boolean,
): ChatCompletionRequest {
  const req = normalizeGeminiRequest(rawReq);
  const messages: ChatMessage[] = [];

  const systemText = geminiSystemText(req.systemInstruction);
  if (systemText) {
    messages.push({ role: "system", content: systemText });
  }

  if (req.contents) {
    let callCounter = 0;
    for (const content of req.contents) {
      const role = content.role ?? "user";

      if (role === "user") {
        // Check for functionResponse parts
        const parts = (content.parts ?? []).map(normalizeGeminiPart);
        const funcResponses = parts.filter(
          (p) => p !== null && p !== undefined && p.functionResponse,
        );
        const textParts = parts.filter(
          (p) => p !== null && p !== undefined && p.text !== undefined && !p.thought,
        );

        if (funcResponses.length > 0) {
          // Preserve explicit functionResponse.id; fall back to matching
          // unmatched tool_calls on the preceding assistant message by name.
          let lastAssistantIdx = -1;
          for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i].role === "assistant" && messages[i].tool_calls) {
              lastAssistantIdx = i;
              break;
            }
          }
          const lastAssistant = lastAssistantIdx >= 0 ? messages[lastAssistantIdx] : undefined;
          const matchedToolCallIds = new Set<string>();
          if (lastAssistantIdx >= 0) {
            for (let i = lastAssistantIdx + 1; i < messages.length; i++) {
              const existingId = messages[i].tool_call_id;
              if (messages[i].role === "tool" && existingId) {
                matchedToolCallIds.add(existingId);
              }
            }
          }
          for (const part of funcResponses) {
            const explicitId = nonEmptyToolCallId(part.functionResponse!.id);
            if (explicitId) matchedToolCallIds.add(explicitId);
          }
          // Emit accompanying text BEFORE the tool message(s), the same order
          // claudeToCompletionRequest uses, so the tool message trails the last
          // user message and currentTurnHasToolResult classifies this turn true.
          if (textParts.length > 0) {
            messages.push({
              role: "user",
              content: textParts.map((p) => p.text!).join(""),
            });
          }
          for (const part of funcResponses) {
            const fr = part.functionResponse!;
            const explicitId = nonEmptyToolCallId(fr.id);
            let toolCallId: string;
            if (explicitId) {
              toolCallId = explicitId;
            } else {
              const matchingCall = lastAssistant?.tool_calls?.find(
                (tc) => tc.function.name === fr.name && !matchedToolCallIds.has(tc.id),
              );
              if (matchingCall) matchedToolCallIds.add(matchingCall.id);
              toolCallId = matchingCall?.id ?? `call_gemini_${fr.name}_${callCounter++}`;
            }
            messages.push({
              role: "tool",
              content: typeof fr.response === "string" ? fr.response : JSON.stringify(fr.response),
              tool_call_id: toolCallId,
            });
          }
        } else {
          // Regular user text
          const text = textParts.map((p) => p.text!).join("");
          const hasText = textParts.length > 0 || parts.length === 0;
          messages.push({ role: "user", content: hasText ? text : null });
        }
      } else if (role === "model") {
        // Check for functionCall parts
        const parts = (content.parts ?? []).map(normalizeGeminiPart);
        const funcCalls = parts.filter((p) => p !== null && p !== undefined && p.functionCall);
        const textParts = parts.filter(
          (p) => p !== null && p !== undefined && p.text !== undefined && !p.thought,
        );

        if (funcCalls.length > 0) {
          const text = textParts.map((p) => p.text!).join("");
          messages.push({
            role: "assistant",
            content: text || null,
            tool_calls: funcCalls.map((fc, i) => ({
              id:
                nonEmptyToolCallId(fc.functionCall!.id) ??
                `call_gemini_${fc.functionCall!.name}_${i}`,
              type: "function" as const,
              function: {
                name: fc.functionCall!.name,
                arguments: JSON.stringify(fc.functionCall!.args ?? {}),
              },
            })),
          });
        } else {
          const text = textParts.map((p) => p.text!).join("");
          messages.push({ role: "assistant", content: text });
        }
      }
      // Unrecognized roles (not "user" or "model") are silently dropped.
      // Gemini only defines "user" and "model"; any other value indicates
      // a malformed request or an unsupported future role.
    }
  }

  // Convert tools
  let tools: ToolDefinition[] | undefined;
  if (req.tools && req.tools.length > 0) {
    const decls = req.tools.flatMap((t) => t.functionDeclarations ?? []);
    if (decls.length > 0) {
      tools = decls.map((d) => ({
        type: "function" as const,
        function: {
          name: d.name,
          description: d.description,
          parameters: d.parameters ?? d.parametersJsonSchema,
        },
      }));
    }
  }

  return {
    model,
    messages,
    stream,
    temperature: req.generationConfig?.temperature,
    max_tokens: req.generationConfig?.maxOutputTokens,
    top_p: req.generationConfig?.topP as number | undefined,
    top_k: req.generationConfig?.topK as number | undefined,
    tools,
    ...responseFormatField(geminiResponseFormat(req.generationConfig)),
  };
}

function nonEmptyToolCallId(id: unknown): string | undefined {
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

// ─── Response building: fixture → Gemini format ─────────────────────────────

function geminiFinishReason(finishReason: string | undefined, defaultReason: string): string {
  if (!finishReason) return defaultReason;
  return mapGeminiFinish(finishReason);
}

function geminiUsageMetadata(overrides?: ResponseOverrides): {
  promptTokenCount: number;
  candidatesTokenCount: number;
  totalTokenCount: number;
} {
  return renderGeminiUsage(overrides);
}

interface GeminiResponseChunk {
  candidates: {
    content?: { role: string; parts: GeminiPart[] };
    finishReason?: string;
    finishMessage?: string;
    safetyRatings?: { category: string; probability: string; blocked: boolean }[];
    groundingMetadata?: GeminiGroundingMetadata;
    index: number;
  }[];
  usageMetadata?: {
    promptTokenCount: number;
    candidatesTokenCount: number;
    totalTokenCount: number;
  };
}

interface GeminiGroundingMetadata {
  groundingChunks: { web: { uri: string; title: string } }[];
  groundingSupports: {
    segment: { partIndex: number; startIndex: number; endIndex: number; text: string };
    groundingChunkIndices: number[];
  }[];
}

// A text part of the Content that carries the grounding: its index in that
// Content's `parts`, and the character span [start, end) of the cited text
// it holds.
interface GeminiCitedTextPart {
  partIndex: number;
  start: number;
  end: number;
}

type GeminiGroundingSupport = GeminiGroundingMetadata["groundingSupports"][number];

// The whole cited text as the single text part `partIndex`.
function geminiWholeTextPart(text: string, partIndex: number): GeminiCitedTextPart[] {
  return [{ partIndex, start: 0, end: text.length }];
}

// Fixture `citations` as Gemini grounding supports, one or more per citation,
// each pointing at grounding chunk `i` (the citation's index). The @google/genai
// `Segment` type documents `startIndex` / `endIndex` as byte offsets "in the
// given Part" — the Part at `partIndex` within its parent Content — so every
// segment holds UTF-8 byte offsets into the text of one part. A citation that
// spans several text parts becomes one support per part, in text order, all
// naming the same grounding chunk; a client joining their segments gets the
// whole cited text. An empty citation names the part holding its start.
function geminiGroundingSupports(
  text: string,
  citations: ResolvedCitation[],
  textParts: GeminiCitedTextPart[],
): GeminiGroundingSupport[] {
  const segment = (
    part: GeminiCitedTextPart,
    from: number,
    to: number,
  ): GeminiGroundingSupport["segment"] => {
    const partText = text.slice(part.start, part.end);
    const start = Math.min(Math.max(from - part.start, 0), partText.length);
    const end = Math.min(Math.max(to - part.start, start), partText.length);
    const byteOffset = (charIndex: number) =>
      Buffer.byteLength(partText.slice(0, charIndex), "utf8");
    return {
      partIndex: part.partIndex,
      startIndex: byteOffset(start),
      endIndex: byteOffset(end),
      text: partText.slice(start, end),
    };
  };
  return citations.flatMap((c, i) => {
    const spanned = textParts.filter(
      (p) => Math.max(c.startIndex, p.start) < Math.min(c.endIndex, p.end),
    );
    const parts =
      spanned.length > 0
        ? spanned
        : [textParts.find((p) => c.startIndex < p.end) ?? textParts[textParts.length - 1]];
    return parts.map((p) => ({
      segment: segment(p, c.startIndex, c.endIndex),
      groundingChunkIndices: [i],
    }));
  });
}

// Fixture `citations` as Gemini `groundingMetadata` for one Content holding
// `textParts`: one `web` grounding chunk per citation and the supports from
// {@link geminiGroundingSupports}. File citations are skipped (see
// resolveCitations): grounding chunks carry no file IDs. Nothing when the
// fixture has no URL citations or the Content has no text part to cite.
function geminiGroundingMetadata(
  text: string,
  overrides: ResponseOverrides | undefined,
  textParts: GeminiCitedTextPart[],
): GeminiGroundingMetadata | undefined {
  const citations = resolveCitations(text, overrides?.citations);
  if (citations.length === 0 || textParts.length === 0) return undefined;
  return {
    groundingChunks: geminiGroundingChunks(citations),
    groundingSupports: geminiGroundingSupports(text, citations, textParts),
  };
}

function geminiGroundingChunks(
  citations: ResolvedCitation[],
): GeminiGroundingMetadata["groundingChunks"] {
  return citations.map((c) => ({ web: { uri: c.url, title: c.title } }));
}

// `{ groundingMetadata }` for the candidate holding `textParts`, or nothing
// when {@link geminiGroundingMetadata} yields none.
function geminiGroundingField(
  text: string,
  overrides: ResponseOverrides | undefined,
  textParts: GeminiCitedTextPart[],
): { groundingMetadata?: GeminiGroundingMetadata } {
  const groundingMetadata = geminiGroundingMetadata(text, overrides, textParts);
  return groundingMetadata ? { groundingMetadata } : {};
}

// Streaming form of {@link geminiGroundingField}. `spans` are the character
// spans of `text` that the streamed text chunks carry, in stream order, each
// as part 0 of its own chunk. Each chunk's Content holds only that chunk's
// text, so, per the `Segment` contract above, a chunk's supports must index
// that chunk's part. (Neither @google/genai nor Google's public Gemini API
// docs say streamed segments index the accumulated text instead.) Every chunk
// holding some cited text carries groundingMetadata whose supports cover just
// its part (partIndex 0, byte offsets into the chunk's text), splitting a
// citation across chunks as across parts. Each grounded chunk lists every grounding
// chunk, so `groundingChunkIndices` mean the same in every chunk and in the
// non-streaming response. Returns one field per span; empty for a span that
// holds no cited text.
function geminiStreamGroundingFields(
  text: string,
  overrides: ResponseOverrides | undefined,
  spans: { start: number; end: number }[],
): { groundingMetadata?: GeminiGroundingMetadata }[] {
  const fields: { groundingMetadata?: GeminiGroundingMetadata }[] = spans.map(() => ({}));
  const citations = resolveCitations(text, overrides?.citations);
  if (citations.length === 0 || spans.length === 0) return fields;
  // Number the spans as parts so each support says which chunk it belongs to.
  const textParts = spans.map((s, k) => ({ partIndex: k, start: s.start, end: s.end }));
  const groundingChunks = geminiGroundingChunks(citations);
  for (const support of geminiGroundingSupports(text, citations, textParts)) {
    const k = support.segment.partIndex;
    const metadata = (fields[k].groundingMetadata ??= { groundingChunks, groundingSupports: [] });
    metadata.groundingSupports.push({ ...support, segment: { ...support.segment, partIndex: 0 } });
  }
  return fields;
}

// The [start, end) spans of the chunks that streaming `text` as
// {@link surrogateSafeChunks} yields, as offsets into the joined text, where
// `text` starts at `offset`. Empty `text` yields one empty span at `offset`.
function geminiTextChunkSpans(
  text: string,
  chunkSize: number,
  offset = 0,
): { start: number; end: number }[] {
  if (text.length === 0) return [{ start: offset, end: offset }];
  const spans: { start: number; end: number }[] = [];
  let start = offset;
  for (const slice of surrogateSafeChunks(text, chunkSize)) {
    spans.push({ start, end: start + slice.length });
    start += slice.length;
  }
  return spans;
}

// Fixture `files` as Gemini `inlineData` parts. Every text and tool-call builder
// emits these after any thought parts and before the text / functionCall parts.
function geminiFileParts(overrides?: ResponseOverrides): GeminiPart[] {
  return fixtureFiles(overrides?.files).map((f) => ({
    inlineData: { mimeType: f.mimeType, data: f.data },
  }));
}

// Streaming form of {@link geminiFileParts}: one chunk holding every file part,
// or nothing when the fixture has no files.
function geminiFileChunks(overrides?: ResponseOverrides): GeminiResponseChunk[] {
  const parts = geminiFileParts(overrides);
  if (parts.length === 0) return [];
  return [{ candidates: [{ content: { role: "model", parts }, index: 0 }] }];
}

function buildGeminiTextStreamChunks(
  content: string,
  chunkSize: number,
  reasoning?: string,
  overrides?: ResponseOverrides,
): GeminiResponseChunk[] {
  const chunks: GeminiResponseChunk[] = [];
  const effectiveFinish = geminiFinishReason(overrides?.finishReason, "STOP");
  const usage = geminiUsageMetadata(overrides);

  // Reasoning chunks (thought: true)
  if (reasoning) {
    for (const slice of surrogateSafeChunks(reasoning, chunkSize)) {
      chunks.push({
        candidates: [
          {
            content: { role: "model", parts: [{ text: slice, thought: true }] },
            index: 0,
          },
        ],
      });
    }
  }

  chunks.push(...geminiFileChunks(overrides));

  // Each content chunk carries the grounding for the cited text it holds.
  const grounding = geminiStreamGroundingFields(
    content,
    overrides,
    geminiTextChunkSpans(content, chunkSize),
  );

  // Content chunks, never cutting a surrogate pair, so each chunk is valid
  // UTF-16 and its grounding byte offsets count whole characters.
  const contentSlices = surrogateSafeChunks(content, chunkSize);
  contentSlices.forEach((slice, k) => {
    const isLast = k === contentSlices.length - 1;
    const chunk: GeminiResponseChunk = {
      candidates: [
        {
          content: { role: "model", parts: [{ text: slice }] },
          index: 0,
          ...(isLast ? { finishReason: effectiveFinish } : {}),
          ...grounding[k],
        },
      ],
      ...(isLast ? { usageMetadata: usage } : {}),
    };
    chunks.push(chunk);
  });

  // Handle empty content
  if (content.length === 0) {
    chunks.push({
      candidates: [
        {
          content: { role: "model", parts: [{ text: "" }] },
          finishReason: effectiveFinish,
          ...grounding[0],
          index: 0,
        },
      ],
      usageMetadata: usage,
    });
  }

  return chunks;
}

function parseToolCallPart(tc: ToolCall, logger: Logger): GeminiPart {
  const args = servedToolArgs(tc, "object", logger);
  // Surface the fixture's tool_call.id on the Gemini functionCall response
  // so clients can preserve it across the round-trip and any
  // toolCallId-keyed follow-up fixtures match. Pairs with v1.23.1's
  // INGEST-direction fix (#196) which preserves the id when aimock parses
  // an incoming Gemini request — that fix only helps if the id was in the
  // response body to begin with. Without this egress fix, aimock emits
  // `{ functionCall: { name, args } }` (no id), so even clients that
  // diligently preserve `functionCall.id` across the round-trip never see
  // an id to preserve. Backward-compatible: fixtures that don't pin a
  // tc.id continue to serialize without one (the ingest path's fallback
  // generator handles those).
  const functionCall: GeminiPart["functionCall"] = {
    name: tc.name,
    args: args.value as Record<string, unknown>,
  };
  if (tc.id) {
    functionCall.id = tc.id;
  }
  return { functionCall };
}

function buildGeminiToolCallStreamChunks(
  toolCalls: ToolCall[],
  chunkSize: number,
  logger: Logger,
  reasoning?: string,
  overrides?: ResponseOverrides,
): GeminiResponseChunk[] {
  const chunks: GeminiResponseChunk[] = [];

  // Reasoning chunks (thought: true) — mirror the content+tool / text paths so a
  // tool-only fixture on a reasoning-capable model still emits its thought channel.
  if (reasoning) {
    for (const slice of surrogateSafeChunks(reasoning, chunkSize)) {
      chunks.push({
        candidates: [
          {
            content: { role: "model", parts: [{ text: slice, thought: true }] },
            index: 0,
          },
        ],
      });
    }
  }

  chunks.push(...geminiFileChunks(overrides));

  // A tool-only turn has no text for `citations` to point at.
  resolveCitations("", overrides?.citations);
  const parts: GeminiPart[] = toolCalls.map((tc) => parseToolCallPart(tc, logger));

  // Gemini sends all tool calls in a single response chunk
  chunks.push({
    candidates: [
      {
        content: { role: "model", parts },
        finishReason: geminiFinishReason(overrides?.finishReason, "STOP"),
        index: 0,
      },
    ],
    usageMetadata: geminiUsageMetadata(overrides),
  });

  return chunks;
}

// Non-streaming response builders

function buildGeminiTextResponse(
  content: string,
  reasoning?: string,
  overrides?: ResponseOverrides,
): GeminiResponseChunk {
  const parts: GeminiPart[] = [];
  if (reasoning) {
    parts.push({ text: reasoning, thought: true });
  }
  parts.push(...geminiFileParts(overrides));
  const textParts = geminiWholeTextPart(content, parts.length);
  parts.push({ text: content });

  return {
    candidates: [
      {
        content: { role: "model", parts },
        finishReason: geminiFinishReason(overrides?.finishReason, "STOP"),
        ...geminiGroundingField(content, overrides, textParts),
        index: 0,
      },
    ],
    usageMetadata: geminiUsageMetadata(overrides),
  };
}

function buildGeminiToolCallResponse(
  toolCalls: ToolCall[],
  logger: Logger,
  reasoning?: string,
  overrides?: ResponseOverrides,
): GeminiResponseChunk {
  // A tool-only turn has no text for `citations` to point at.
  resolveCitations("", overrides?.citations);
  const parts: GeminiPart[] = [];
  if (reasoning) {
    parts.push({ text: reasoning, thought: true });
  }
  parts.push(...geminiFileParts(overrides));
  parts.push(...toolCalls.map((tc) => parseToolCallPart(tc, logger)));

  return {
    candidates: [
      {
        content: { role: "model", parts },
        finishReason: geminiFinishReason(overrides?.finishReason, "STOP"),
        index: 0,
      },
    ],
    usageMetadata: geminiUsageMetadata(overrides),
  };
}

function buildGeminiContentWithToolCallsStreamChunks(
  content: string,
  toolCalls: ToolCall[],
  chunkSize: number,
  logger: Logger,
  reasoning?: string,
  overrides?: ResponseOverrides,
  blocks?: FixtureBlock[],
): GeminiResponseChunk[] {
  const chunks: GeminiResponseChunk[] = [];

  // Reasoning chunks (thought: true)
  if (reasoning) {
    for (const slice of surrogateSafeChunks(reasoning, chunkSize)) {
      chunks.push({
        candidates: [
          {
            content: { role: "model", parts: [{ text: slice, thought: true }] },
            index: 0,
          },
        ],
      });
    }
  }

  chunks.push(...geminiFileChunks(overrides));

  if (blocks && blocks.length > 0) {
    // NEW path (#274): stream chunks whose parts follow the blocks' ARRAY ORDER,
    // so a tool-first / interleaved fixture emits its functionCall part before
    // its text part. Gemini's ordered `parts` make this fully expressible. The
    // terminal block carries the finishReason regardless of its type. Legacy
    // fixtures (no `blocks`) never enter here — see the else branch below.
    // The grounding rides on the text chunks holding the cited text, never on
    // a functionCall chunk: each text block streams as chunks whose part 0 is
    // the text their offsets refer to.
    const outcome = resolveFixtureBlockOutcome(blocks);
    const resolved = outcome.ordered;
    const spans: { start: number; end: number }[] = [];
    let offset = 0;
    for (const block of resolved) {
      if (block.type !== "text") continue;
      spans.push(...geminiTextChunkSpans(block.text, chunkSize, offset));
      offset += block.text.length;
    }
    const grounding = geminiStreamGroundingFields(outcome.content, overrides, spans);
    let textChunk = 0;
    resolved.forEach((block, i) => {
      const isLast = i === resolved.length - 1;
      const finishReason = isLast ? geminiFinishReason(overrides?.finishReason, "STOP") : undefined;
      if (block.type === "toolCall") {
        const part = parseToolCallPart(
          { name: block.name, arguments: block.arguments, id: block.id },
          logger,
        );
        chunks.push({
          candidates: [
            {
              content: { role: "model", parts: [part] },
              ...(finishReason ? { finishReason } : {}),
              index: 0,
            },
          ],
          ...(isLast ? { usageMetadata: geminiUsageMetadata(overrides) } : {}),
        });
      } else {
        const text = block.text;
        if (text.length === 0) {
          chunks.push({
            candidates: [
              {
                content: { role: "model", parts: [{ text: "" }] },
                ...(finishReason ? { finishReason } : {}),
                ...grounding[textChunk++],
                index: 0,
              },
            ],
            ...(isLast ? { usageMetadata: geminiUsageMetadata(overrides) } : {}),
          });
        } else {
          const slices = surrogateSafeChunks(text, chunkSize);
          slices.forEach((slice, j) => {
            const lastSlice = j === slices.length - 1;
            const sliceFinish = isLast && lastSlice ? finishReason : undefined;
            chunks.push({
              candidates: [
                {
                  content: { role: "model", parts: [{ text: slice }] },
                  ...(sliceFinish ? { finishReason: sliceFinish } : {}),
                  ...grounding[textChunk++],
                  index: 0,
                },
              ],
              ...(isLast && lastSlice ? { usageMetadata: geminiUsageMetadata(overrides) } : {}),
            });
          });
        }
      }
    });

    return chunks;
  }

  // The grounding rides on the text chunks holding the cited text, not on the
  // functionCall chunk, so their part 0 is the text the offsets refer to.
  const grounding = geminiStreamGroundingFields(
    content,
    overrides,
    geminiTextChunkSpans(content, chunkSize),
  );
  if (content.length === 0) {
    chunks.push({
      candidates: [
        {
          content: { role: "model", parts: [{ text: "" }] },
          ...grounding[0],
          index: 0,
        },
      ],
    });
  } else {
    surrogateSafeChunks(content, chunkSize).forEach((slice, k) => {
      chunks.push({
        candidates: [
          {
            content: { role: "model", parts: [{ text: slice }] },
            ...grounding[k],
            index: 0,
          },
        ],
      });
    });
  }

  const parts: GeminiPart[] = toolCalls.map((tc) => parseToolCallPart(tc, logger));

  chunks.push({
    candidates: [
      {
        content: { role: "model", parts },
        finishReason: geminiFinishReason(overrides?.finishReason, "STOP"),
        index: 0,
      },
    ],
    usageMetadata: geminiUsageMetadata(overrides),
  });

  return chunks;
}

function buildGeminiContentWithToolCallsResponse(
  content: string,
  toolCalls: ToolCall[],
  logger: Logger,
  reasoning?: string,
  overrides?: ResponseOverrides,
  blocks?: FixtureBlock[],
): GeminiResponseChunk {
  const parts: GeminiPart[] = [];
  if (reasoning) {
    parts.push({ text: reasoning, thought: true });
  }
  parts.push(...geminiFileParts(overrides));

  let groundingText = content;
  // Each text part, with the span of `groundingText` it holds.
  const textParts: GeminiCitedTextPart[] = [];
  if (blocks && blocks.length > 0) {
    // NEW PATH: the non-streaming `parts[]` array is positionally observable, so
    // emit parts in the fixture's ARRAY ORDER (after any leading thought part).
    // A toolCall block before a text block therefore yields a functionCall part
    // ahead of the text — matching the streaming path for the same `blocks`.
    const outcome = resolveFixtureBlockOutcome(blocks);
    const resolved = outcome.ordered;
    groundingText = outcome.content;
    for (const block of resolved) {
      if (block.type === "toolCall") {
        parts.push(
          parseToolCallPart({ name: block.name, arguments: block.arguments, id: block.id }, logger),
        );
      } else {
        const start = textParts.length > 0 ? textParts[textParts.length - 1].end : 0;
        textParts.push({ partIndex: parts.length, start, end: start + block.text.length });
        parts.push({ text: block.text });
      }
    }
  } else {
    // LEGACY PATH: text part first, then functionCall parts.
    textParts.push(...geminiWholeTextPart(content, parts.length));
    parts.push({ text: content });
    parts.push(...toolCalls.map((tc) => parseToolCallPart(tc, logger)));
  }

  return {
    candidates: [
      {
        content: { role: "model", parts },
        finishReason: geminiFinishReason(overrides?.finishReason, "STOP"),
        ...geminiGroundingField(groundingText, overrides, textParts),
        index: 0,
      },
    ],
    usageMetadata: geminiUsageMetadata(overrides),
  };
}

// ─── Audio response builders ────────────────────────────────────────────────

function resolveAudioInlineData(audio: AudioResponse): { mimeType: string; data: string } {
  if (typeof audio.audio === "string") {
    return { mimeType: formatToMime(audio.format ?? "mp3"), data: audio.audio };
  }
  return {
    mimeType: audio.audio.contentType ?? "audio/mpeg",
    data: audio.audio.b64Json,
  };
}

// Build the ordered Gemini parts for an audio turn: inlineData audio first,
// then any companion modalities (reasoning/thought, text content, tool calls)
// the recorder preserved on the AudioResponse. Without this, a recorded turn
// that interleaves audio with a functionCall and/or text silently drops the
// companions on replay.
// NOTE: audio companions are only re-emitted on this Gemini replay path because
// `audioB64` collapse is currently Gemini-only — a cross-provider audio fixture
// would not replay its companions.
// `effReasoning` is the capability-gated reasoning string (already passed
// through resolveReasoningForModel at the dispatch). When the requested model
// is not reasoning-capable (and strict mode is on), it is undefined and the
// companion `thought` part is suppressed — mirroring the text/content+tool
// branches so the audio path does not replay reasoning a real Gemini model
// would never emit.
function buildGeminiAudioParts(
  audio: AudioResponse,
  toolCalls: ToolCall[],
  logger: Logger,
  effReasoning: string | undefined,
): GeminiPart[] {
  const inlineData = resolveAudioInlineData(audio);
  const parts: GeminiPart[] = [{ inlineData }];
  if (effReasoning) {
    parts.push({ text: effReasoning, thought: true });
  }
  if (audio.content) {
    parts.push({ text: audio.content });
  }
  if (toolCalls.length) {
    parts.push(...toolCalls.map((tc) => parseToolCallPart(tc, logger)));
  }
  return parts;
}

function buildGeminiAudioResponse(
  audio: AudioResponse,
  toolCalls: ToolCall[],
  logger: Logger,
  effReasoning: string | undefined,
): GeminiResponseChunk {
  return {
    candidates: [
      {
        content: {
          role: "model",
          parts: buildGeminiAudioParts(audio, toolCalls, logger, effReasoning),
        },
        finishReason: "STOP",
        index: 0,
      },
    ],
    usageMetadata: renderGeminiUsage(),
  };
}

function buildGeminiAudioStreamChunks(
  audio: AudioResponse,
  toolCalls: ToolCall[],
  chunkSize: number,
  logger: Logger,
  effReasoning: string | undefined,
): GeminiResponseChunk[] {
  // One entry per streamed frame. Each text slice (thought or reply, cut to
  // chunkSize) opens a new frame; any other part (audio inlineData, a
  // functionCall) joins the frame open at that point. So the audio, which
  // comes first, is in frame 0, and tool calls, which come last, ride in the
  // final frame with finishReason and usageMetadata.
  const frames: GeminiPart[][] = [[]];
  for (const part of buildGeminiAudioParts(audio, toolCalls, logger, effReasoning)) {
    if (part.text === undefined) {
      frames[frames.length - 1].push(part);
      continue;
    }
    for (const text of surrogateSafeChunks(part.text, chunkSize)) {
      frames.push([{ ...part, text }]);
    }
  }
  return frames.map((frameParts, index) => {
    const isLast = index === frames.length - 1;
    return {
      candidates: [
        {
          content: { role: "model", parts: frameParts },
          ...(isLast ? { finishReason: "STOP" } : {}),
          index: 0,
        },
      ],
      ...(isLast ? { usageMetadata: renderGeminiUsage() } : {}),
    };
  });
}

// ─── SSE writer for Gemini streaming ────────────────────────────────────────

// Gemini streams data-only SSE frames (no `event:` prefix) and sends no
// `[DONE]` trailer.
const GEMINI_SSE = sseCodec<GeminiResponseChunk>({
  done: false,
  completes: (frame) => frame.candidates?.some((c) => c.finishReason !== undefined) === true,
});

const SILENT_LOGGER = new Logger("silent");

/**
 * The reasoning a misbehavior reply's non-streaming wait is sized with: the
 * plan response's reasoning through the same model and strict gate the
 * builders apply. The gate runs with a silent logger, so the builder's own
 * warning stays the only one. A reasoning-only plan carries its reasoning on
 * the plan, and `misbehaviorPayloadLength` reads it there.
 */
function misbehaviorPayloadReasoning(
  plan: MisbehaviorPlan,
  model: string | undefined,
  strict: boolean,
): string | undefined {
  const response = plan.response;
  if (
    plan.reasoning !== undefined ||
    !(
      isCombinedFixtureResponse(response) ||
      isTextResponse(response) ||
      isToolCallResponse(response)
    )
  ) {
    return undefined;
  }
  return resolveReasoningForModel(response.reasoning, model, strict, SILENT_LOGGER);
}

/** Prepare native fault output once; the journal describes these exact parts. */
function prepareGeminiMisbehavior(
  plan: MisbehaviorPlan,
  request: ChatCompletionRequest,
  streaming: boolean,
  chunkSize: number,
  logger: Logger,
  strict: boolean,
): { chunks: GeminiResponseChunk[]; summary: MisbehaviorPlan["summary"] } {
  const response = plan.response;
  const combined = isCombinedFixtureResponse(response);
  if (!(combined || isToolCallResponse(response) || isTextResponse(response))) {
    throw new Error("Applied Gemini misbehavior requires a chat response");
  }
  const outcome =
    combined && response.blocks?.length ? resolveFixtureBlockOutcome(response.blocks) : undefined;
  const content = outcome?.content ?? ("content" in response ? (response.content ?? "") : "");
  // The planner skips a custom-call fixture on this wire, so this narrowing
  // never throws; the normal path's guard rejects it instead.
  const calls = outcome?.toolCalls ?? ("toolCalls" in response ? (response.toolCalls ?? []) : []);
  const overrides = extractOverrides(response);
  delete overrides.usage;
  const fault = plan.summary.fault;
  const candidate: GeminiResponseChunk["candidates"][number] & { content: GeminiContent } = {
    content: { role: "model", parts: [] },
    index: 0,
  };
  let chunks: GeminiResponseChunk[];
  if (fault === "tool-args-invalid-json") {
    const target = calls[plan.target?.index ?? 0];
    if (!target) throw new Error("Gemini malformed-call plan requires its selected tool call");
    chunks = [
      {
        candidates: [
          {
            index: 0,
            finishReason: "MALFORMED_FUNCTION_CALL",
            finishMessage: `Malformed function call: ${target.name}(${target.arguments})`,
          },
        ],
      },
    ];
  } else if (fault === "tool-unknown-name" && !request.tools?.length) {
    candidate.finishReason = "UNEXPECTED_TOOL_CALL";
    chunks = [{ candidates: [candidate] }];
  } else if (fault === "stop-length-mid-tool") {
    // Object arguments cannot be partial; preserve only text preceding the cut.
    // The fixture's files precede that text, as on the normal path.
    const parts = geminiFileParts(overrides);
    const textPartIndex = parts.length;
    if (content) parts.push({ text: content });
    candidate.content.parts = parts;
    // The planner drops `citations` whenever the fault changes the served
    // text in any way, not only when the cut removes cited text.
    if (content)
      Object.assign(
        candidate,
        geminiGroundingField(content, overrides, geminiWholeTextPart(content, textPartIndex)),
      );
    candidate.finishReason = "MAX_TOKENS";
    chunks = [{ candidates: [candidate] }];
  } else if (fault === "empty-response") {
    candidate.content.parts = [{ text: "" }];
    candidate.finishReason = "STOP";
    chunks = [{ candidates: [candidate] }];
  } else if (fault === "content-filter") {
    candidate.finishReason = "SAFETY";
    candidate.safetyRatings = [
      { category: "HARM_CATEGORY_DANGEROUS_CONTENT", probability: "HIGH", blocked: true },
    ];
    chunks = [{ candidates: [candidate] }];
  } else if (fault === "reasoning-only") {
    candidate.content.parts = [{ text: plan.reasoning ?? "", thought: true }];
    candidate.finishReason = "MAX_TOKENS";
    chunks = [{ candidates: [candidate] }];
  } else {
    const reasoning = resolveReasoningForModel(response.reasoning, request.model, strict, logger);
    if (fault === "tool-unknown-name") overrides.finishReason = "stop";
    if (combined) {
      chunks = streaming
        ? buildGeminiContentWithToolCallsStreamChunks(
            content,
            calls,
            chunkSize,
            logger,
            reasoning,
            overrides,
            response.blocks,
          )
        : [
            buildGeminiContentWithToolCallsResponse(
              content,
              calls,
              logger,
              reasoning,
              overrides,
              response.blocks,
            ),
          ];
    } else if (isToolCallResponse(response)) {
      chunks = streaming
        ? buildGeminiToolCallStreamChunks(calls, chunkSize, logger, reasoning, overrides)
        : [buildGeminiToolCallResponse(calls, logger, reasoning, overrides)];
    } else {
      chunks = streaming
        ? buildGeminiTextStreamChunks(content, chunkSize, reasoning, overrides)
        : [buildGeminiTextResponse(content, reasoning, overrides)];
    }
  }
  const parts = chunks.flatMap((chunk) =>
    chunk.candidates.flatMap((item) => item.content?.parts ?? []),
  );
  const servedToolCalls = parts.flatMap((part) =>
    part.functionCall
      ? [
          {
            name: part.functionCall.name,
            arguments: JSON.stringify(part.functionCall.args),
            ...(part.functionCall.id ? { id: part.functionCall.id } : {}),
          },
        ]
      : [],
  );
  const prompt = requestPromptText(request);
  const output = parts
    .map(
      (part) =>
        part.text ??
        (part.functionCall ? part.functionCall.name + JSON.stringify(part.functionCall.args) : ""),
    )
    .join("");
  for (const chunk of chunks) delete chunk.usageMetadata;
  chunks[chunks.length - 1].usageMetadata = renderGeminiUsage(undefined, {
    kind: "applied-misbehavior",
    promptText: prompt,
    completionText: output,
  });
  return { chunks, summary: { ...plan.summary, servedToolCalls } };
}

// ─── Request handler ────────────────────────────────────────────────────────

export async function handleGemini(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  raw: string,
  model: string,
  streaming: boolean,
  fixtures: Fixture[],
  journal: Journal,
  defaults: HandlerDefaults,
  setCorsHeaders: (res: http.ServerResponse) => void,
  providerKey: RecordProviderKey = "gemini",
): Promise<void> {
  const { logger } = defaults;
  const wire = providerKey === "vertexai" ? "Vertex AI" : "Gemini";
  setCorsHeaders(res);

  let geminiReq: GeminiRequest;
  try {
    geminiReq = JSON.parse(raw) as GeminiRequest;
  } catch (parseErr) {
    const detail = parseErr instanceof Error ? parseErr.message : "unknown";
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? `/v1beta/models/${model}:generateContent`,
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("gemini", "validation", {
        message: `Malformed JSON body: ${detail}`,
        bodyCode: 400,
        status: "INVALID_ARGUMENT",
      }).body,
    );
    return;
  }

  // Reject non-object bodies (e.g. `null`) before touching fields —
  // otherwise the converter dereference throws a TypeError that surfaces as
  // a 500 instead of a 400.
  if (!isJsonObject(geminiReq)) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? `/v1beta/models/${model}:generateContent`,
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("gemini", "validation", {
        message: "Request body must be a JSON object",
        bodyCode: 400,
        status: "INVALID_ARGUMENT",
      }).body,
    );
    return;
  }

  // From here on, each journal entry keeps the body as the client sent it (`body` is the request
  // as fixtures match it, which leaves out what a client test must see, such as thought
  // signatures on the function calls it sends back).
  const sentBody = geminiReq;
  journal = journal.withEntryFields({ requestBody: sentBody });

  // Read snake_case request keys as their camelCase names, so validation
  // and conversion see one spelling. The raw body is still what is proxied.
  geminiReq = normalizeGeminiRequest(geminiReq);

  // Reject wrong-typed fields before the converter dereferences them.
  const geminiShapeError = validateGeminiBody(geminiReq);
  if (geminiShapeError) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? `/v1beta/models/${model}:generateContent`,
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("gemini", "validation", {
        message: `Invalid argument: ${geminiShapeError}`,
        bodyCode: 400,
        status: "INVALID_ARGUMENT",
      }).body,
    );
    return;
  }

  // Gemini 3 and later: the first function call of each step in the current turn must come back
  // with its thought signature (see gemini-thought-signatures.ts). In record mode the real API is
  // the judge.
  const signsCalls = checksThoughtSignatures(model);
  if (signsCalls && !defaults.record) {
    const refusal = checkGeminiContents(
      geminiReq.contents,
      fixtureThoughtSignatures(fixtures),
      providerKey === "vertexai" ? "vertex" : "gemini",
    );
    if (refusal) {
      if (resolveRequestDecisions(defaults.strict, req.headers).thinkingRejection) {
        logger.error(`THOUGHT SIGNATURE: ${refusal.message}`);
        journal.add({
          method: req.method ?? "POST",
          path: req.url ?? `/v1beta/models/${model}:generateContent`,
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
          renderError("gemini", "thinking", { message: refusal.message }).body,
        );
        return;
      }
      logger.warn(`THOUGHT SIGNATURE: ${refusal.message} (strict off — replaying anyway)`);
    }
  }
  // The first call of the reply carries a thought signature: the fixture's, or one aimock issues.
  const signCalls = <T>(served: T, response: unknown): T =>
    signsCalls ? stampGeminiParts(served, fixtureFirstCallSignature(response)) : served;

  // Convert to ChatCompletionRequest for fixture matching
  const completionReq = geminiToCompletionRequest(geminiReq, model, streaming);
  completionReq._endpointType = "chat";
  completionReq._context = getContext(req);
  attachSentRequest(completionReq, req, sentBody, raw);

  const testId = getTestId(req);
  const { fixture, skippedBySequenceOrTurn } = matchFixtureDiagnostic(
    fixtures,
    completionReq,
    journal.getFixtureMatchCountsForTest(testId),
    defaults.requestTransform,
    // Record mode proxies on a miss to capture a fresh turn (see record gate
    // below), so keep turnIndex strict to prevent an earlier-turn fixture from
    // shadowing a longer request and skipping the new turn's recording.
    { ...recordMatchOptions(!!defaults.record, defaults.logger), wire: "gemini" },
  );
  const path = req.url ?? `/v1beta/models/${model}:generateContent`;

  if (fixture) {
    logger.debug(`Fixture matched: ${JSON.stringify(fixture.match).slice(0, 120)}`);
  } else {
    logger.debug(`No fixture matched for request`);
  }

  if (fixture) {
    journal.incrementFixtureMatchCount(fixture, fixtures, testId);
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
        path,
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
    const decisions = resolveRequestDecisions(defaults.strict, req.headers);
    if (decisions.fixtureMiss) {
      const strictMessage = strictNoMatchMessage(skippedBySequenceOrTurn);
      logger.error(strictNoMatchLogLine(req.method ?? "POST", path, skippedBySequenceOrTurn));
      journal.add({
        method: req.method ?? "POST",
        path,
        headers: flattenHeaders(req.headers),
        body: completionReq,
        response: {
          status: 503,
          fixture: null,
          ...strictOverrideField(defaults.strict, req.headers),
        },
      });
      writeErrorResponse(
        res,
        503,
        renderError("gemini", "strict-miss", {
          message: strictMessage,
          bodyCode: 503,
          status: "UNAVAILABLE",
        }).body,
      );
      return;
    }

    if (
      upstreamForMiss(req, decisions, defaults.record?.providers?.[providerKey]) &&
      defaults.record
    ) {
      const { outcome, clientHungUp } = await withHangUpDetection(req, res, () =>
        proxyAndRecord(req, res, completionReq, providerKey, path, fixtures, defaults, raw),
      );
      if (outcome === "handled_by_hook") return;
      if (outcome !== "not_configured") {
        journal.add({
          method: req.method ?? "POST",
          path,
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
      path,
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
      renderError("gemini", "fixture-miss", {
        message: "No fixture matched",
        bodyCode: 404,
        status: "NOT_FOUND",
      }).body,
    );
    return;
  }

  const response = await resolveResponse(fixture, completionReq);
  const misbehavior = planMisbehavior({
    wire: "gemini",
    toolCallIdMode: "authored-nonempty",
    fixture,
    response,
    request: completionReq,
    stream: streaming,
    defaults,
    rawHeaders: req.headers,
    url: req.url,
  });
  if (misbehavior.kind === "error") {
    const entry = journal.add({
      method: req.method ?? "POST",
      path,
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: misbehavior.status, fixture, error: misbehavior.message },
    });
    recordMisbehaviorOutcome({ entry, summary: misbehavior.summary, defaults, testId });
    if (misbehavior.summary?.evaluations.length === 0) {
      logger.error(
        `${req.method ?? "POST"} ${redactCredentialQuery(path)}: ${misbehavior.message}`,
      );
    }
    writeErrorResponse(
      res,
      misbehavior.status,
      renderError("gemini", "misbehavior", {
        bodyCode: misbehavior.status,
        message: misbehavior.message,
        status: misbehavior.status === 400 ? "INVALID_ARGUMENT" : "UNIMPLEMENTED",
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
    // while building leaves a 500 entry that keeps the fixture. Record the
    // fault only once the reply is built: a thrown error was not served.
    const entry = journal.add({
      method: req.method ?? "POST",
      path,
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: 200, fixture },
    });
    const strictReasoning = resolveRequestDecisions(
      defaults.strict,
      req.headers,
    ).reasoningSuppression;
    const prepared = prepareGeminiMisbehavior(
      misbehavior,
      completionReq,
      streaming,
      chunkSize,
      logger,
      strictReasoning,
    );
    recordMisbehaviorOutcome({ entry, summary: prepared.summary, defaults, testId });
    if (!streaming) {
      const preparedBody = prepared.chunks[0];
      await deliverJson(
        res,
        entry,
        fixture,
        () => preparedBody,
        jsonOpts(
          misbehaviorPayloadLength(
            misbehavior,
            misbehaviorPayloadReasoning(misbehavior, completionReq.model, strictReasoning),
          ),
          !!misbehavior.duplicateId,
        ),
      );
    } else {
      await deliverStream(res, entry, fixture, GEMINI_SSE, prepared.chunks, streamTiming);
    }
    return;
  }

  // Raw passthrough (#549): the authored chunks or JSON, framed for this wire.
  // Covers the Vertex AI route, which shares this handler.
  if (isRawResponse(response)) {
    await serveRawResponse({
      wire: "gemini",
      stream: streaming,
      req,
      res,
      fixture,
      response,
      body: completionReq,
      journal,
      defaults,
      testId,
      misbehaviorSummary: misbehavior.summary,
      errorWire: "gemini",
    });
    return;
  }

  // Error response
  if (isErrorResponse(response)) {
    const status = response.status ?? 500;
    const errorEntry = journal.add({
      method: req.method ?? "POST",
      path,
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status, fixture },
    });
    recordMisbehaviorOutcome({ entry: errorEntry, summary: misbehavior.summary, defaults, testId });
    writeErrorResponse(
      res,
      status,
      renderError("gemini", "fixture", {
        bodyCode: status,
        message: response.error.message,
        status: response.error.type ?? "ERROR",
      }).body,
      { retryAfter: response.retryAfter },
    );
    return;
  }

  // Audio response
  if (isAudioResponse(response)) {
    const effectiveStrict = resolveRequestDecisions(
      defaults.strict,
      req.headers,
    ).reasoningSuppression;
    const effReasoning = resolveReasoningForModel(
      response.reasoning,
      model,
      effectiveStrict,
      defaults.logger,
    );
    const journalEntry = journal.add({
      method: req.method ?? "POST",
      path,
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
    // A non-array companion `toolCalls` emits no tool parts, as before custom calls existed.
    const audioToolCalls = Array.isArray(response.toolCalls)
      ? requireServedFunctionToolCalls(response, wire)
      : [];
    if (!streaming) {
      await deliverJson(
        res,
        journalEntry,
        fixture,
        () =>
          signCalls(
            buildGeminiAudioResponse(response, audioToolCalls, logger, effReasoning),
            response,
          ),
        jsonOpts(servedPayloadLength(response, effReasoning)),
      );
    } else {
      const chunks = signCalls(
        buildGeminiAudioStreamChunks(response, audioToolCalls, chunkSize, logger, effReasoning),
        response,
      );
      await deliverStream(res, journalEntry, fixture, GEMINI_SSE, chunks, streamTiming);
    }
    return;
  }

  // Content + tool calls response (must be checked before isTextResponse / isToolCallResponse)
  if (isCombinedFixtureResponse(response)) {
    if (response.webSearches?.length) {
      logger.warn("webSearches in fixture response are not supported for Gemini API — ignoring");
    }
    const overrides = extractOverrides(response);
    const effectiveStrict = resolveRequestDecisions(
      defaults.strict,
      req.headers,
    ).reasoningSuppression;
    const effReasoning = resolveReasoningForModel(
      response.reasoning,
      model,
      effectiveStrict,
      defaults.logger,
    );
    const journalEntry = journal.add({
      method: req.method ?? "POST",
      path,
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
    const functionToolCalls = requireEmittedFunctionToolCalls(response, wire);
    if (!streaming) {
      await deliverJson(
        res,
        journalEntry,
        fixture,
        () =>
          signCalls(
            buildGeminiContentWithToolCallsResponse(
              response.content ?? "",
              functionToolCalls,
              logger,
              effReasoning,
              overrides,
              response.blocks,
            ),
            response,
          ),
        jsonOpts(servedPayloadLength(response, effReasoning)),
      );
    } else {
      const chunks = signCalls(
        buildGeminiContentWithToolCallsStreamChunks(
          response.content ?? "",
          functionToolCalls,
          chunkSize,
          logger,
          effReasoning,
          overrides,
          response.blocks,
        ),
        response,
      );
      await deliverStream(res, journalEntry, fixture, GEMINI_SSE, chunks, streamTiming);
    }
    return;
  }

  // Text response
  if (isTextResponse(response)) {
    if (response.webSearches?.length) {
      logger.warn("webSearches in fixture response are not supported for Gemini API — ignoring");
    }
    const overrides = extractOverrides(response);
    const effectiveStrict = resolveRequestDecisions(
      defaults.strict,
      req.headers,
    ).reasoningSuppression;
    const effReasoning = resolveReasoningForModel(
      response.reasoning,
      model,
      effectiveStrict,
      defaults.logger,
    );
    const journalEntry = journal.add({
      method: req.method ?? "POST",
      path,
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
    if (!streaming) {
      await deliverJson(
        res,
        journalEntry,
        fixture,
        () => buildGeminiTextResponse(response.content, effReasoning, overrides),
        jsonOpts(servedPayloadLength(response, effReasoning)),
      );
    } else {
      const chunks = buildGeminiTextStreamChunks(
        response.content,
        chunkSize,
        effReasoning,
        overrides,
      );
      await deliverStream(res, journalEntry, fixture, GEMINI_SSE, chunks, streamTiming);
    }
    return;
  }

  // Tool call response
  if (isToolCallResponse(response)) {
    if (response.webSearches?.length) {
      logger.warn("webSearches in fixture response are not supported for Gemini API — ignoring");
    }
    const overrides = extractOverrides(response);
    const effectiveStrict = resolveRequestDecisions(
      defaults.strict,
      req.headers,
    ).reasoningSuppression;
    const effReasoning = resolveReasoningForModel(
      response.reasoning,
      model,
      effectiveStrict,
      defaults.logger,
    );
    const journalEntry = journal.add({
      method: req.method ?? "POST",
      path,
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
    const functionToolCalls = requireEmittedFunctionToolCalls(response, wire);
    if (!streaming) {
      await deliverJson(
        res,
        journalEntry,
        fixture,
        () =>
          signCalls(
            buildGeminiToolCallResponse(functionToolCalls, logger, effReasoning, overrides),
            response,
          ),
        jsonOpts(servedPayloadLength(response, effReasoning)),
      );
    } else {
      const chunks = signCalls(
        buildGeminiToolCallStreamChunks(
          functionToolCalls,
          chunkSize,
          logger,
          effReasoning,
          overrides,
        ),
        response,
      );
      await deliverStream(res, journalEntry, fixture, GEMINI_SSE, chunks, streamTiming);
    }
    return;
  }

  // Unknown response type
  const unknownEntry = journal.add({
    method: req.method ?? "POST",
    path,
    headers: flattenHeaders(req.headers),
    body: completionReq,
    response: { status: 500, fixture },
  });
  recordMisbehaviorOutcome({ entry: unknownEntry, summary: misbehavior.summary, defaults, testId });
  writeErrorResponse(
    res,
    500,
    renderError("gemini", "unknown-response", {
      message: "Fixture response did not match any known type",
      bodyCode: 500,
      status: "INTERNAL",
    }).body,
  );
}
