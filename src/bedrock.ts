/**
 * AWS Bedrock Claude endpoint support — invoke and invoke-with-response-stream.
 *
 * Handles four Bedrock endpoint families (split across two modules):
 *
 *   This file (bedrock.ts):
 *     - POST /model/{modelId}/invoke                  — non-streaming invoke
 *     - POST /model/{modelId}/invoke-with-response-stream — binary EventStream streaming
 *
 *   bedrock-converse.ts:
 *     - POST /model/{modelId}/converse                — Converse API (non-streaming)
 *     - POST /model/{modelId}/converse-stream         — Converse API (EventStream streaming)
 *
 * Translates incoming Bedrock Claude format into the ChatCompletionRequest
 * format used by the fixture router, and converts fixture responses back into
 * the appropriate Bedrock response format (JSON for invoke, AWS Event Stream
 * binary encoding for streaming).
 */

import type * as http from "node:http";
import { renderError } from "./response/errors.js";
import { serveRawResponse } from "./response/raw.js";
import { resolvePolicy, resolveRequestDecisions, strictOverrideField } from "./response/policy.js";
import type {
  ChatCompletionRequest,
  ChatMessage,
  Fixture,
  FixtureBlock,
  HandlerDefaults,
  ResponseOverrides,
  ToolCall,
} from "./types.js";
import { offeredClaudeTools } from "./claude-offered-tools.js";
import {
  requireEmittedFunctionToolCalls,
  generateMessageId,
  generateToolUseId,
  extractOverrides,
  isTextResponse,
  isToolCallResponse,
  isCombinedFixtureResponse,
  isErrorResponse,
  isRawResponse,
  flattenHeaders,
  isJsonObject,
  getContext,
  getTestId,
  resolveResponse,
  resolveFixtureBlockOutcome,
  resolveReasoningForModel,
  strictNoMatchMessage,
  strictNoMatchLogLine,
  validateChatMessages,
  validateToolsField,
  servedToolArgs,
  surrogateSafeChunks,
} from "./helpers.js";
import { claudeResponseFormat, responseFormatField } from "./response-format.js";
import { matchFixtureDiagnostic, recordMatchOptions } from "./router.js";
import { writeErrorResponse } from "./sse-writer.js";
import { encodeEventStreamMessage, eventStreamCodec } from "./aws-event-stream.js";
import type { FrameCodec } from "./response/frame-loop.js";
import { deliverJson, deliverStream } from "./response/deliver.js";
import { proxyInterruption, withHangUpDetection } from "./response/proxy.js";
import { misbehaviorPayloadLength, servedPayloadLength } from "./response/timing.js";
import { withEstimatedUsage } from "./response/usage/default-usage.js";
import type { Journal } from "./journal.js";
import type { Logger } from "./logger.js";
import { applyChaosAsync } from "./chaos.js";
import { planMisbehavior, recordMisbehaviorOutcome } from "./misbehavior.js";
import { prepareClaudeMisbehavior } from "./messages.js";
import { proxyAndRecord } from "./recorder.js";
import {
  withInvokeReasoningArtifacts,
  withInvokeReasoningArtifactsBody,
} from "./bedrock-reasoning.js";
import {
  checkThinkingBlocks,
  fixtureThinkingSignatures,
  hasThinkingBindingBeta,
  signThinking,
} from "./thinking-binding.js";
import { mapAnthropicFinish } from "./response/finish.js";
import { samplingParamsViolation } from "./sampling-params.js";
import {
  converseToolResultPairingViolation,
  toolResultPairingViolation,
} from "./tool-result-pairing.js";
import {
  resolve as resolveAnthropicUsage,
  render as renderAnthropicUsage,
} from "./response/usage/codecs/anthropic.js";

// ─── Bedrock Claude request types ────────────────────────────────────────────

interface BedrockContentBlock {
  type: "text" | "tool_use" | "tool_result" | "image" | "document";
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: string | BedrockContentBlock[];
  is_error?: boolean;
}

interface BedrockMessage {
  role: "user" | "assistant";
  content: string | BedrockContentBlock[];
}

interface BedrockToolDef {
  name: string;
  description?: string;
  input_schema?: object;
}

interface BedrockRequest {
  anthropic_version?: string;
  messages: BedrockMessage[];
  system?: string | BedrockContentBlock[];
  tools?: BedrockToolDef[];
  tool_choice?: unknown;
  max_tokens: number;
  temperature?: number;
  [key: string]: unknown;
}

// ─── Bedrock stop_reason mapping ───────────────────────────────────────────

function bedrockStopReason(
  overrideFinishReason: string | undefined,
  defaultReason: string,
): string {
  if (!overrideFinishReason) return defaultReason;
  return mapAnthropicFinish(overrideFinishReason);
}

// ─── Input conversion: Bedrock → ChatCompletionRequest ──────────────────────

function extractTextContent(content: string | BedrockContentBlock[] | null | undefined): string {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  return content
    .filter((b) => b !== null && b !== undefined && b.type === "text")
    .map((b) => b.text ?? "")
    .join("");
}

function extractUserContent(
  content: string | BedrockContentBlock[] | null | undefined,
): string | null {
  const hasText =
    !Array.isArray(content) ||
    content.length === 0 ||
    content.some((b) => b !== null && b !== undefined && b.type === "text");
  return hasText ? extractTextContent(content) : null;
}

export function bedrockToCompletionRequest(
  req: BedrockRequest,
  modelId: string,
  logger?: Logger,
): ChatCompletionRequest {
  const messages: ChatMessage[] = [];

  // system field → system message
  if (req.system) {
    const systemText =
      typeof req.system === "string"
        ? req.system
        : Array.isArray(req.system)
          ? req.system
              .filter((b) => b !== null && b !== undefined && b.type === "text")
              .map((b) => b.text ?? "")
              .join("")
          : "";
    if (systemText) {
      messages.push({ role: "system", content: systemText });
    }
  }

  for (const msg of req.messages) {
    if (msg.role === "user") {
      // Check for tool_result blocks
      if (typeof msg.content !== "string" && Array.isArray(msg.content)) {
        // Warn about non-text content blocks that will be dropped (image, document, etc.)
        const unsupportedBlocks = msg.content.filter(
          (b) => b === null || b === undefined || (b.type !== "text" && b.type !== "tool_result"),
        );
        if (unsupportedBlocks.length > 0 && logger) {
          const types = [...new Set(unsupportedBlocks.map((b) => b.type))].join(", ");
          logger.warn(
            `Bedrock user message contains unsupported content block types [${types}] — these will be dropped during conversion`,
          );
        }

        const toolResults = msg.content.filter(
          (b) => b !== null && b !== undefined && b.type === "tool_result",
        );
        const textBlocks = msg.content.filter(
          (b) => b !== null && b !== undefined && b.type === "text",
        );

        if (toolResults.length > 0) {
          // Same order as the Anthropic converter (claudeToCompletionRequest):
          // accompanying text FIRST, then the tool message(s). The tool message
          // then trails the last user message, so currentTurnHasToolResult
          // classifies this bundled leg-2 turn `true`, as /v1/messages does.
          // Tool-first would look like a fresh turn-N question (`false`).
          if (textBlocks.length > 0) {
            messages.push({
              role: "user",
              content: textBlocks.map((b) => b.text ?? "").join(""),
            });
          }
          for (const tr of toolResults) {
            const resultContent =
              typeof tr.content === "string"
                ? tr.content
                : Array.isArray(tr.content)
                  ? tr.content
                      .filter((b) => b !== null && b !== undefined && b.type === "text")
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
      messages.push({
        role: "user",
        content: extractUserContent(msg.content),
      });
    } else if (msg.role === "assistant") {
      if (typeof msg.content === "string") {
        messages.push({ role: "assistant", content: msg.content });
      } else if (Array.isArray(msg.content)) {
        const toolUseBlocks = msg.content.filter(
          (b) => b !== null && b !== undefined && b.type === "tool_use",
        );
        const textContent = extractTextContent(msg.content);

        if (toolUseBlocks.length > 0) {
          messages.push({
            role: "assistant",
            content: textContent || null,
            tool_calls: toolUseBlocks.map((b, index) => {
              if (!b.id && logger) {
                logger.warn(
                  `Bedrock assistant tool_use block at index ${index} is missing an id — using deterministic fallback "tool_use_${index}"`,
                );
              }
              return {
                id: b.id ?? `tool_use_${index}`,
                type: "function" as const,
                function: {
                  name: b.name ?? "",
                  arguments: typeof b.input === "string" ? b.input : JSON.stringify(b.input ?? {}),
                },
              };
            }),
          });
        } else {
          messages.push({ role: "assistant", content: textContent || null });
        }
      } else {
        messages.push({ role: "assistant", content: null });
      }
    } else {
      if (logger) {
        logger.warn(
          `Bedrock message has unexpected role "${(msg as { role: string }).role}" — skipping`,
        );
      }
    }
  }

  // As on /v1/messages, whose body InvokeModel takes: the tools offered where the conversation ends.
  const tools = offeredClaudeTools(req.tools, req.messages);

  return {
    model: modelId,
    messages,
    stream: false,
    temperature: req.temperature,
    max_tokens: req.max_tokens,
    tools,
    ...responseFormatField(claudeResponseFormat(req)),
  };
}

// ─── Response builders ──────────────────────────────────────────────────────

function buildBedrockTextResponse(
  content: string,
  model: string,
  reasoning?: string,
  overrides?: ResponseOverrides,
): object {
  const contentBlocks: object[] = [];
  if (reasoning !== undefined) {
    contentBlocks.push({ type: "thinking", thinking: reasoning, signature: "" });
  }
  contentBlocks.push({ type: "text", text: content });

  return {
    id: overrides?.id ?? generateMessageId(),
    type: "message",
    role: "assistant",
    content: contentBlocks,
    model: overrides?.model ?? model,
    stop_reason: bedrockStopReason(overrides?.finishReason, "end_turn"),
    stop_sequence: null,
    usage: renderAnthropicUsage(resolveAnthropicUsage(overrides), "bedrock-final"),
  };
}

function buildBedrockToolCallResponse(
  toolCalls: ToolCall[],
  model: string,
  logger: Logger,
  reasoning?: string,
  overrides?: ResponseOverrides,
): object {
  const contentBlocks: object[] = [];
  // Thinking block (emitted before tool_use blocks when reasoning is present)
  if (reasoning !== undefined) {
    contentBlocks.push({ type: "thinking", thinking: reasoning, signature: "" });
  }
  for (const tc of toolCalls) {
    const args = servedToolArgs(tc, "object", logger);
    contentBlocks.push({
      type: "tool_use",
      id: tc.id || generateToolUseId(),
      name: tc.name,
      input: args.value,
    });
  }
  return {
    id: overrides?.id ?? generateMessageId(),
    type: "message",
    role: "assistant",
    content: contentBlocks,
    model: overrides?.model ?? model,
    stop_reason: bedrockStopReason(overrides?.finishReason, "tool_use"),
    stop_sequence: null,
    usage: renderAnthropicUsage(resolveAnthropicUsage(overrides), "bedrock-final"),
  };
}

/**
 * Build a Bedrock-invoke (Anthropic-style) non-streaming response whose
 * `content[]` array honors the fixture's ordered `blocks`. Bedrock-invoke
 * mirrors the Anthropic Messages content array, which is positionally
 * observable, so a `toolCall` block ahead of a `text` block yields a `tool_use`
 * content entry ahead of the `text` entry (tool-first is wire-expressible).
 *
 * Any leading thinking block (when reasoning is present) precedes the ordered
 * blocks, matching the legacy builders. Reached only when `blocks` is non-empty;
 * the legacy `{content, toolCalls}` text-first path is untouched.
 */
function buildBedrockBlocksResponse(
  blocks: FixtureBlock[],
  model: string,
  logger: Logger,
  reasoning?: string,
  overrides?: ResponseOverrides,
): object {
  const contentBlocks: object[] = [];
  if (reasoning !== undefined) {
    contentBlocks.push({ type: "thinking", thinking: reasoning, signature: "" });
  }

  const outcome = resolveFixtureBlockOutcome(blocks);
  const ordered = outcome.ordered;
  for (const block of ordered) {
    if (block.type === "text") {
      contentBlocks.push({ type: "text", text: block.text });
    } else {
      const args = servedToolArgs(block, "object", logger);
      contentBlocks.push({
        type: "tool_use",
        id: block.id || generateToolUseId(),
        name: block.name,
        input: args.value,
      });
    }
  }

  return {
    id: overrides?.id ?? generateMessageId(),
    type: "message",
    role: "assistant",
    content: contentBlocks,
    model: overrides?.model ?? model,
    stop_reason: bedrockStopReason(
      overrides?.finishReason,
      outcome.hasToolCalls ? "tool_use" : "end_turn",
    ),
    stop_sequence: null,
    usage: renderAnthropicUsage(resolveAnthropicUsage(overrides), "bedrock-final"),
  };
}

// ─── Request handler ────────────────────────────────────────────────────────

/**
 * Signed thinking sent back on InvokeModel, checked as on the Messages API (thinking-binding.ts):
 * strict refuses it as Bedrock does, a ValidationException carrying the model's message; strict
 * off warns. On InvokeModel the beta goes in the body's `anthropic_beta`. Answers whether it
 * refused.
 */
function refuseUnboundThinking(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  claudeReq: BedrockRequest & { model: string },
  fixtures: Fixture[],
  journal: Journal,
  defaults: HandlerDefaults,
): boolean {
  if (defaults.record) return false;
  const betas = (claudeReq as { anthropic_beta?: unknown }).anthropic_beta;
  const check = checkThinkingBlocks(
    claudeReq,
    fixtureThinkingSignatures(fixtures),
    hasThinkingBindingBeta(Array.isArray(betas) ? betas.map(String) : undefined),
  );
  if (check.ok) return false;
  if (!resolveRequestDecisions(defaults.strict, req.headers).thinkingRejection) {
    defaults.logger.warn(`THINKING: ${check.message} (strict off — replaying anyway)`);
    return false;
  }
  defaults.logger.error(`THINKING: ${check.message}`);
  journal.add({
    method: req.method ?? "POST",
    path: req.url ?? `/model/${claudeReq.model}/invoke`,
    headers: flattenHeaders(req.headers),
    body: null,
    response: { status: 400, fixture: null, ...strictOverrideField(defaults.strict, req.headers) },
  });
  const refusal = renderError("bedrock", "thinking", { message: check.message });
  for (const [name, value] of Object.entries(refusal.headers ?? {})) res.setHeader(name, value);
  writeErrorResponse(res, 400, refusal.body);
  return true;
}

/**
 * Sampling parameters the model refuses (sampling-params.ts), on InvokeModel and Converse: strict
 * refuses them as Bedrock does, a 400 ValidationException carrying the model's message; strict off
 * warns and replays. Record mode leaves the judgement to Bedrock. Answers whether it refused.
 */
export function refuseBedrockSampling(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  request: { model: string; temperature?: unknown; top_p?: unknown; top_k?: unknown },
  wire: "bedrock" | "bedrock-converse",
  path: string,
  journal: Journal,
  defaults: HandlerDefaults,
): boolean {
  if (defaults.record) return false;
  const message = samplingParamsViolation(request, wire);
  if (message === null) return false;
  if (!resolveRequestDecisions(defaults.strict, req.headers).samplingRejection) {
    defaults.logger.warn(`SAMPLING: ${message} (strict off — replaying anyway)`);
    return false;
  }
  defaults.logger.error(`SAMPLING: ${message}`);
  journal.add({
    method: req.method ?? "POST",
    path: req.url ?? path,
    headers: flattenHeaders(req.headers),
    body: null,
    response: { status: 400, fixture: null, ...strictOverrideField(defaults.strict, req.headers) },
  });
  const refusal = renderError(wire, "thinking", { message });
  for (const [name, value] of Object.entries(refusal.headers ?? {})) res.setHeader(name, value);
  writeErrorResponse(res, 400, refusal.body);
  return true;
}

/**
 * `policy.toolResultPairing` (tool-result-pairing.ts) on InvokeModel and Converse, streaming or not:
 * unpaired tool results get Bedrock's 400 ValidationException. Not when a fixture miss would be
 * proxied to Bedrock: there Bedrock is the judge. Answers whether it refused.
 */
export function refuseUnpairedToolResults(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  request: { messages: readonly unknown[] },
  modelId: string,
  wire: "bedrock" | "bedrock-converse",
  path: string,
  journal: Journal,
  defaults: HandlerDefaults,
): boolean {
  if (resolvePolicy(defaults, req.headers).toolResultPairing !== "enforce") return false;
  if (
    defaults.record?.providers.bedrock &&
    resolveRequestDecisions(defaults.strict, req.headers).upstream
  ) {
    return false;
  }
  const message =
    wire === "bedrock"
      ? toolResultPairingViolation(request)
      : converseToolResultPairingViolation(request.messages, modelId);
  if (message === undefined) return false;
  defaults.logger.error(`TOOL RESULTS: ${message}`);
  journal.add({
    method: req.method ?? "POST",
    path,
    headers: flattenHeaders(req.headers),
    body: null,
    requestBody: request,
    response: {
      status: 400,
      fixture: null,
      source: "internal",
      ...strictOverrideField(defaults.strict, req.headers),
    },
  });
  const refusal = renderError(wire, "thinking", { message });
  for (const [name, value] of Object.entries(refusal.headers ?? {})) res.setHeader(name, value);
  writeErrorResponse(res, 400, refusal.body);
  return true;
}

export async function handleBedrock(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  raw: string,
  modelId: string,
  fixtures: Fixture[],
  journal: Journal,
  defaults: HandlerDefaults,
  setCorsHeaders: (res: http.ServerResponse) => void,
): Promise<void> {
  const { logger } = defaults;
  setCorsHeaders(res);

  const urlPath = req.url ?? `/model/${modelId}/invoke`;

  let bedrockReq: BedrockRequest;
  try {
    bedrockReq = JSON.parse(raw) as BedrockRequest;
  } catch (parseErr) {
    const detail = parseErr instanceof Error ? parseErr.message : "unknown";
    journal.add({
      method: req.method ?? "POST",
      path: urlPath,
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("bedrock", "validation", {
        message: `Malformed JSON: ${detail}`,
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // Reject non-object bodies (e.g. `null`) before touching fields —
  // otherwise `bedrockReq.messages` throws a TypeError that surfaces as a 500
  // instead of a 400.
  if (!isJsonObject(bedrockReq)) {
    journal.add({
      method: req.method ?? "POST",
      path: urlPath,
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("bedrock", "validation", {
        message: "Request body must be a JSON object",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // Reject wrong-typed fields before the converter dereferences them. A
  // missing/non-array `messages` keeps the historic message below.
  const bedrockShapeError =
    validateChatMessages(bedrockReq.messages, { checkToolCalls: false }) ??
    validateToolsField(bedrockReq.tools) ??
    (bedrockReq.system !== undefined &&
    bedrockReq.system !== null &&
    typeof bedrockReq.system !== "string" &&
    !Array.isArray(bedrockReq.system)
      ? "system must be a string or an array"
      : null);
  if (bedrockShapeError) {
    journal.add({
      method: req.method ?? "POST",
      path: urlPath,
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("bedrock", "validation", {
        message: `Invalid request: ${bedrockShapeError}`,
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  if (
    refuseUnpairedToolResults(
      req,
      res,
      bedrockReq,
      modelId,
      "bedrock",
      urlPath,
      journal,
      defaults,
    ) ||
    refuseBedrockSampling(
      req,
      res,
      { ...bedrockReq, model: modelId },
      "bedrock",
      urlPath,
      journal,
      defaults,
    ) ||
    refuseUnboundThinking(req, res, { ...bedrockReq, model: modelId }, fixtures, journal, defaults)
  ) {
    return;
  }

  // Convert to ChatCompletionRequest for fixture matching
  const completionReq = bedrockToCompletionRequest(bedrockReq, modelId, logger);
  completionReq._endpointType = "chat";
  completionReq._context = getContext(req);

  const testId = getTestId(req);
  const { fixture, skippedBySequenceOrTurn } = matchFixtureDiagnostic(
    fixtures,
    completionReq,
    journal.getFixtureMatchCountsForTest(testId),
    defaults.requestTransform,
    // Record mode proxies on a miss to capture a fresh turn (see record gate
    // below), so keep turnIndex strict to prevent an earlier-turn fixture from
    // shadowing a longer request and skipping the new turn's recording.
    { ...recordMatchOptions(!!defaults.record, defaults.logger), wire: "bedrock-invoke" },
  );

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
        path: urlPath,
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
      logger.error(strictNoMatchLogLine(req.method ?? "POST", urlPath, skippedBySequenceOrTurn));
      journal.add({
        method: req.method ?? "POST",
        path: urlPath,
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
        renderError("bedrock", "strict-miss", {
          message: strictMessage,
          type: "invalid_request_error",
        }).body,
      );
      return;
    }
    if (defaults.record) {
      const { outcome, clientHungUp } = await withHangUpDetection(req, res, () =>
        proxyAndRecord(req, res, completionReq, "bedrock", urlPath, fixtures, defaults, raw),
      );
      if (outcome === "handled_by_hook") return;
      if (outcome !== "not_configured") {
        journal.add({
          method: req.method ?? "POST",
          path: urlPath,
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
      path: urlPath,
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
      renderError("bedrock", "fixture-miss", {
        message: "No fixture matched",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  const response = await resolveResponse(fixture, completionReq);
  const misbehavior = planMisbehavior({
    wire: "bedrock-invoke",
    emitsToolCallIds: true,
    fixture,
    response,
    request: completionReq,
    stream: completionReq.stream === true,
    defaults,
    rawHeaders: req.headers,
    url: req.url,
  });
  const addResponseEntry = (input: Parameters<Journal["add"]>[0]) => {
    const entry = journal.add(input);
    recordMisbehaviorOutcome({ entry, summary: misbehavior.summary, defaults, testId });
    return entry;
  };
  if (misbehavior.kind === "error") {
    if (!misbehavior.summary?.evaluations.length) {
      logger.error(`[misbehavior] ${misbehavior.message}`);
    }
    addResponseEntry({
      method: req.method ?? "POST",
      path: urlPath,
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: misbehavior.status, fixture },
    });
    const type = misbehavior.status === 400 ? "ValidationException" : "NotImplementedException";
    const renderedError = renderError("bedrock", "misbehavior", {
      type,
      code: misbehavior.code,
      message: misbehavior.message,
    });
    for (const [name, value] of Object.entries(renderedError.headers ?? {}))
      res.setHeader(name, value);
    writeErrorResponse(res, misbehavior.status, renderedError.body);
    return;
  }
  const chunkSize = Math.max(1, fixture.chunkSize ?? defaults.chunkSize);
  const jsonOpts = (payloadLength: number, duplicateId = false) => ({
    surface: "other" as const,
    payloadLength,
    chunkSize,
    recordedTimings: fixture.recordedTimings,
    duplicateId,
    replaySpeed: fixture.replaySpeed ?? defaults.replaySpeed,
  });

  if (misbehavior.kind === "applied") {
    const prepared = prepareClaudeMisbehavior(misbehavior, {
      request: completionReq,
      stream: false,
      chunkSize,
      logger,
      strict: resolveRequestDecisions(defaults.strict, req.headers).reasoningSuppression,
      citations: false,
    });
    if (prepared.stream) throw new TypeError("InvokeModel requires non-stream Claude output");
    const entry = journal.add({
      method: req.method ?? "POST",
      path: urlPath,
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: 200, fixture },
    });
    recordMisbehaviorOutcome({ entry, summary: prepared.plan.summary, defaults, testId });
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
    return;
  }

  // Raw passthrough (#549): the authored events or JSON, framed for this wire.
  if (isRawResponse(response)) {
    await serveRawResponse({
      wire: "bedrock-invoke",
      stream: false,
      req,
      res,
      fixture,
      response,
      body: completionReq,
      journal,
      defaults,
      testId,
      misbehaviorSummary: misbehavior.summary,
      errorWire: "bedrock",
    });
    return;
  }

  // Error response
  if (isErrorResponse(response)) {
    const status = response.status ?? 500;
    addResponseEntry({
      method: req.method ?? "POST",
      path: urlPath,
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status, fixture },
    });
    // Bedrock Claude error format: { type: "error", error: { type, message } }
    // Uses ?? (nullish coalescing) intentionally — preserves explicit empty-string types from fixtures.
    writeErrorResponse(res, status, renderError("bedrock", "fixture", response.error).body, {
      retryAfter: response.retryAfter,
    });
    return;
  }

  // Content + tool calls response
  if (isCombinedFixtureResponse(response)) {
    if (response.webSearches?.length) {
      logger.warn("webSearches in fixture response are not supported for Bedrock API — ignoring");
    }
    const effReasoning = resolveReasoningForModel(
      response.reasoning,
      completionReq.model,
      resolveRequestDecisions(defaults.strict, req.headers).reasoningSuppression,
      logger,
      response.reasoningSignature,
    );
    // The real API always reports what the request cost: estimate it when the fixture scripts none.
    const overrides = withEstimatedUsage(
      extractOverrides(response),
      completionReq,
      servedPayloadLength(response, effReasoning),
    );
    // The served thinking block's signature: the recorded one or one aimock issues, bound to this
    // request (thinking-binding.ts). The builders write an empty one.
    const servedSignature =
      effReasoning !== undefined
        ? signThinking({ ...bedrockReq, model: modelId }, effReasoning, response.reasoningSignature)
        : undefined;
    const signedResponse =
      servedSignature !== undefined
        ? { ...response, reasoningSignature: servedSignature }
        : response;
    const journalEntry = addResponseEntry({
      method: req.method ?? "POST",
      path: urlPath,
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: 200, fixture },
    });
    const functionToolCalls = requireEmittedFunctionToolCalls(response, "Bedrock InvokeModel");
    const blocks = response.blocks;
    if (blocks && blocks.length > 0) {
      // NEW PATH: honor the fixture's ordered `blocks` in the positionally
      // observable Anthropic-style content array (tool-first expressible).
      await deliverJson(
        res,
        journalEntry,
        fixture,
        () =>
          withInvokeReasoningArtifactsBody(
            buildBedrockBlocksResponse(
              blocks,
              completionReq.model,
              logger,
              effReasoning,
              overrides,
            ),
            effReasoning,
            signedResponse,
          ),
        jsonOpts(servedPayloadLength(response, effReasoning)),
      );
      return;
    }
    await deliverJson(
      res,
      journalEntry,
      fixture,
      () => {
        const textBody = buildBedrockTextResponse(
          response.content ?? "",
          completionReq.model,
          effReasoning,
          overrides,
        );
        const toolBody = buildBedrockToolCallResponse(
          functionToolCalls,
          completionReq.model,
          logger,
          // Reasoning is rendered by the text response in this merged path; pass
          // undefined here to avoid emitting a duplicate thinking block.
          undefined,
          overrides,
        );
        // Merge: take the text response as base, append tool_use blocks, set stop_reason to tool_use
        return withInvokeReasoningArtifactsBody(
          {
            ...(textBody as Record<string, unknown>),
            content: [
              ...((textBody as Record<string, unknown>).content as object[]),
              ...((toolBody as Record<string, unknown>).content as object[]),
            ],
            stop_reason: bedrockStopReason(overrides?.finishReason, "tool_use"),
          },
          effReasoning,
          signedResponse,
        );
      },
      jsonOpts(servedPayloadLength(response, effReasoning)),
    );
    return;
  }

  // Text response
  if (isTextResponse(response)) {
    if (response.webSearches?.length) {
      logger.warn("webSearches in fixture response are not supported for Bedrock API — ignoring");
    }
    const effReasoning = resolveReasoningForModel(
      response.reasoning,
      completionReq.model,
      resolveRequestDecisions(defaults.strict, req.headers).reasoningSuppression,
      logger,
      response.reasoningSignature,
    );
    // The real API always reports what the request cost: estimate it when the fixture scripts none.
    const overrides = withEstimatedUsage(
      extractOverrides(response),
      completionReq,
      servedPayloadLength(response, effReasoning),
    );
    // The served thinking block's signature: the recorded one or one aimock issues, bound to this
    // request (thinking-binding.ts). The builders write an empty one.
    const servedSignature =
      effReasoning !== undefined
        ? signThinking({ ...bedrockReq, model: modelId }, effReasoning, response.reasoningSignature)
        : undefined;
    const signedResponse =
      servedSignature !== undefined
        ? { ...response, reasoningSignature: servedSignature }
        : response;
    const journalEntry = addResponseEntry({
      method: req.method ?? "POST",
      path: urlPath,
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: 200, fixture },
    });
    await deliverJson(
      res,
      journalEntry,
      fixture,
      () =>
        withInvokeReasoningArtifactsBody(
          buildBedrockTextResponse(response.content, completionReq.model, effReasoning, overrides),
          effReasoning,
          signedResponse,
        ),
      jsonOpts(servedPayloadLength(response, effReasoning)),
    );
    return;
  }

  // Tool call response
  if (isToolCallResponse(response)) {
    if (response.webSearches?.length) {
      logger.warn("webSearches in fixture response are not supported for Bedrock API — ignoring");
    }
    const effReasoning = resolveReasoningForModel(
      response.reasoning,
      completionReq.model,
      resolveRequestDecisions(defaults.strict, req.headers).reasoningSuppression,
      logger,
      response.reasoningSignature,
    );
    // The real API always reports what the request cost: estimate it when the fixture scripts none.
    const overrides = withEstimatedUsage(
      extractOverrides(response),
      completionReq,
      servedPayloadLength(response, effReasoning),
    );
    // The served thinking block's signature: the recorded one or one aimock issues, bound to this
    // request (thinking-binding.ts). The builders write an empty one.
    const servedSignature =
      effReasoning !== undefined
        ? signThinking({ ...bedrockReq, model: modelId }, effReasoning, response.reasoningSignature)
        : undefined;
    const signedResponse =
      servedSignature !== undefined
        ? { ...response, reasoningSignature: servedSignature }
        : response;
    const journalEntry = addResponseEntry({
      method: req.method ?? "POST",
      path: urlPath,
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: 200, fixture },
    });
    const functionToolCalls = requireEmittedFunctionToolCalls(response, "Bedrock InvokeModel");
    await deliverJson(
      res,
      journalEntry,
      fixture,
      () =>
        withInvokeReasoningArtifactsBody(
          buildBedrockToolCallResponse(
            functionToolCalls,
            completionReq.model,
            logger,
            effReasoning,
            overrides,
          ),
          effReasoning,
          signedResponse,
        ),
      jsonOpts(servedPayloadLength(response, effReasoning)),
    );
    return;
  }

  // Unknown response type
  addResponseEntry({
    method: req.method ?? "POST",
    path: urlPath,
    headers: flattenHeaders(req.headers),
    body: completionReq,
    response: { status: 500, fixture },
  });
  writeErrorResponse(
    res,
    500,
    renderError("bedrock", "unknown-response", {
      message: "Fixture response did not match any known type",
      type: "server_error",
    }).body,
  );
}

// ─── Streaming event builders ───────────────────────────────────────────────

const BEDROCK_INVOKE_STREAM_EVENT_TYPE = "chunk";
/** Serialize Claude events as InvokeModel PayloadPart, leaving generic AWS framing unchanged. */
const bedrockInvokeCodec: FrameCodec<{ eventType: string; payload: object }> = {
  ...eventStreamCodec<{ eventType: string; payload: object }>((event) =>
    encodeEventStreamMessage(event.eventType, {
      bytes: Buffer.from(JSON.stringify(event.payload), "utf8").toString("base64"),
    }),
  ),
  // Stream hold only: the chunk wrapping `message_stop` is the completion frame.
  completes: (event) => "type" in event.payload && event.payload.type === "message_stop",
};

function buildBedrockInvokeMessageStart(
  model: string,
  overrides?: ResponseOverrides,
): { eventType: string; payload: object } {
  return {
    eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
    payload: {
      type: "message_start",
      message: {
        id: overrides?.id ?? generateMessageId(),
        type: "message",
        role: "assistant",
        content: [],
        model: overrides?.model ?? model,
        stop_reason: null,
        stop_sequence: null,
        usage: renderAnthropicUsage(resolveAnthropicUsage(overrides), "bedrock-start"),
      },
    },
  };
}

function buildBedrockInvokeMessageDelta(
  stopReason: string,
  overrides?: ResponseOverrides,
): {
  eventType: string;
  payload: object;
} {
  return {
    eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
    payload: {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: renderAnthropicUsage(resolveAnthropicUsage(overrides), "bedrock-delta"),
    },
  };
}

/**
 * Real Bedrock appends `amazon-bedrock-invocationMetrics` to the final
 * `message_stop` chunk (key order from the live K5 capture in
 * drift/bedrock-misbehavior-live.drift.ts). Latencies are 0 so output stays
 * deterministic. Only sent when the fixture or a fault set usage; a fixture
 * with no usage keeps its exact bytes.
 */
function bedrockInvocationMetrics(inputTokens: number, outputTokens: number) {
  return {
    inputTokenCount: inputTokens,
    outputTokenCount: outputTokens,
    invocationLatency: 0,
    firstByteLatency: 0,
  };
}

function buildBedrockInvokeMessageStop(overrides?: ResponseOverrides): {
  eventType: string;
  payload: object;
} {
  const usage = resolveAnthropicUsage(overrides);
  return {
    eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
    payload: {
      type: "message_stop",
      ...(usage.native != null
        ? {
            "amazon-bedrock-invocationMetrics": bedrockInvocationMetrics(
              usage.inputTokens,
              usage.outputTokens,
            ),
          }
        : {}),
    },
  };
}

function parseToolArgumentsForStream(toolCall: ToolCall, logger: Logger): string {
  return servedToolArgs(toolCall, "string", logger).text;
}

export function buildBedrockStreamTextEvents(
  content: string,
  model: string,
  chunkSize: number,
  reasoning?: string,
  overrides?: ResponseOverrides,
): Array<{ eventType: string; payload: object }> {
  const events: Array<{ eventType: string; payload: object }> = [];

  events.push(buildBedrockInvokeMessageStart(model, overrides));

  // Thinking block (emitted before text when reasoning is present)
  if (reasoning !== undefined) {
    const blockIndex = 0;
    events.push({
      eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
      payload: {
        type: "content_block_start",
        index: blockIndex,
        content_block: { type: "thinking", thinking: "", signature: "" },
      },
    });

    for (const slice of surrogateSafeChunks(reasoning, chunkSize)) {
      events.push({
        eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
        payload: {
          type: "content_block_delta",
          index: blockIndex,
          delta: { type: "thinking_delta", thinking: slice },
        },
      });
    }

    events.push({
      eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
      payload: {
        type: "content_block_delta",
        index: blockIndex,
        delta: { type: "signature_delta", signature: "" },
      },
    });

    events.push({
      eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
      payload: { type: "content_block_stop", index: blockIndex },
    });
  }

  // Text block
  const textBlockIndex = reasoning !== undefined ? 1 : 0;

  events.push({
    eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
    payload: {
      type: "content_block_start",
      index: textBlockIndex,
      content_block: { type: "text", text: "" },
    },
  });

  for (const slice of surrogateSafeChunks(content, chunkSize)) {
    events.push({
      eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
      payload: {
        type: "content_block_delta",
        index: textBlockIndex,
        delta: { type: "text_delta", text: slice },
      },
    });
  }

  events.push({
    eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
    payload: { type: "content_block_stop", index: textBlockIndex },
  });

  events.push(
    buildBedrockInvokeMessageDelta(
      bedrockStopReason(overrides?.finishReason, "end_turn"),
      overrides,
    ),
  );
  events.push(buildBedrockInvokeMessageStop(overrides));

  return events;
}

export function buildBedrockStreamContentWithToolCallsEvents(
  content: string,
  toolCalls: ToolCall[],
  model: string,
  chunkSize: number,
  logger: Logger,
  reasoning?: string,
  overrides?: ResponseOverrides,
  blocks?: FixtureBlock[],
): Array<{ eventType: string; payload: object }> {
  const events: Array<{ eventType: string; payload: object }> = [];

  events.push(buildBedrockInvokeMessageStart(model, overrides));

  let blockIndex = 0;

  // Thinking block (emitted before text/tool_use when reasoning is present);
  // shared by both the legacy and the ordered-`blocks` paths.
  if (reasoning !== undefined) {
    events.push({
      eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
      payload: {
        type: "content_block_start",
        index: blockIndex,
        content_block: { type: "thinking", thinking: "", signature: "" },
      },
    });
    for (const slice of surrogateSafeChunks(reasoning, chunkSize)) {
      events.push({
        eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
        payload: {
          type: "content_block_delta",
          index: blockIndex,
          delta: { type: "thinking_delta", thinking: slice },
        },
      });
    }
    events.push({
      eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
      payload: {
        type: "content_block_delta",
        index: blockIndex,
        delta: { type: "signature_delta", signature: "" },
      },
    });
    events.push({
      eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
      payload: { type: "content_block_stop", index: blockIndex },
    });
    blockIndex++;
  }

  if (blocks && blocks.length > 0) {
    // NEW PATH: emit `text`/`tool_use` content_block events in the fixture's
    // array order. Bedrock-invoke binary `content_block_*` events are
    // positional, so a `toolCall` block can take a lower `index` than a `text`
    // block (tool-first is wire-expressible). Indices continue from any leading
    // thinking block above.
    const outcome = resolveFixtureBlockOutcome(blocks);
    const ordered = outcome.ordered;
    for (const block of ordered) {
      if (block.type === "text") {
        events.push({
          eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
          payload: {
            type: "content_block_start",
            index: blockIndex,
            content_block: { type: "text", text: "" },
          },
        });
        for (const slice of surrogateSafeChunks(block.text, chunkSize)) {
          events.push({
            eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
            payload: {
              type: "content_block_delta",
              index: blockIndex,
              delta: { type: "text_delta", text: slice },
            },
          });
        }
        events.push({
          eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
          payload: { type: "content_block_stop", index: blockIndex },
        });
        blockIndex++;
      } else {
        const toolUseId = block.id || generateToolUseId();
        events.push({
          eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
          payload: {
            type: "content_block_start",
            index: blockIndex,
            content_block: {
              type: "tool_use",
              id: toolUseId,
              name: block.name,
              input: {},
            },
          },
        });
        const argsStr = parseToolArgumentsForStream(
          { name: block.name, arguments: block.arguments } as ToolCall,
          logger,
        );
        for (const slice of surrogateSafeChunks(argsStr, chunkSize)) {
          events.push({
            eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
            payload: {
              type: "content_block_delta",
              index: blockIndex,
              delta: { type: "input_json_delta", partial_json: slice },
            },
          });
        }
        events.push({
          eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
          payload: { type: "content_block_stop", index: blockIndex },
        });
        blockIndex++;
      }
    }

    events.push(
      buildBedrockInvokeMessageDelta(
        bedrockStopReason(overrides?.finishReason, outcome.hasToolCalls ? "tool_use" : "end_turn"),
        overrides,
      ),
    );
    events.push(buildBedrockInvokeMessageStop(overrides));
    return events;
  }

  // LEGACY PATH (unchanged): text block, then tool_use blocks in toolCalls order.
  // Text block
  events.push({
    eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
    payload: {
      type: "content_block_start",
      index: blockIndex,
      content_block: { type: "text", text: "" },
    },
  });
  for (const slice of surrogateSafeChunks(content, chunkSize)) {
    events.push({
      eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
      payload: {
        type: "content_block_delta",
        index: blockIndex,
        delta: { type: "text_delta", text: slice },
      },
    });
  }
  events.push({
    eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
    payload: { type: "content_block_stop", index: blockIndex },
  });
  blockIndex++;

  // Tool call blocks
  for (let tcIdx = 0; tcIdx < toolCalls.length; tcIdx++) {
    const tc = toolCalls[tcIdx];
    const toolUseId = tc.id || generateToolUseId();
    const currentBlock = blockIndex + tcIdx;

    events.push({
      eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
      payload: {
        type: "content_block_start",
        index: currentBlock,
        content_block: {
          type: "tool_use",
          id: toolUseId,
          name: tc.name,
          input: {},
        },
      },
    });

    const argsStr = parseToolArgumentsForStream(tc, logger);

    for (const slice of surrogateSafeChunks(argsStr, chunkSize)) {
      events.push({
        eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
        payload: {
          type: "content_block_delta",
          index: currentBlock,
          delta: { type: "input_json_delta", partial_json: slice },
        },
      });
    }

    events.push({
      eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
      payload: { type: "content_block_stop", index: currentBlock },
    });
  }

  events.push(
    buildBedrockInvokeMessageDelta(
      bedrockStopReason(overrides?.finishReason, "tool_use"),
      overrides,
    ),
  );
  events.push(buildBedrockInvokeMessageStop(overrides));

  return events;
}

export function buildBedrockStreamToolCallEvents(
  toolCalls: ToolCall[],
  model: string,
  chunkSize: number,
  logger: Logger,
  reasoning?: string,
  overrides?: ResponseOverrides,
): Array<{ eventType: string; payload: object }> {
  const events: Array<{ eventType: string; payload: object }> = [];

  events.push(buildBedrockInvokeMessageStart(model, overrides));

  // Leading reasoning block shifts every subsequent tool_use block index by 1.
  let blockIndex = 0;

  // Thinking block (emitted before tool_use blocks when reasoning is present)
  if (reasoning !== undefined) {
    events.push({
      eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
      payload: {
        type: "content_block_start",
        index: blockIndex,
        content_block: { type: "thinking", thinking: "", signature: "" },
      },
    });
    for (const slice of surrogateSafeChunks(reasoning, chunkSize)) {
      events.push({
        eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
        payload: {
          type: "content_block_delta",
          index: blockIndex,
          delta: { type: "thinking_delta", thinking: slice },
        },
      });
    }
    events.push({
      eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
      payload: {
        type: "content_block_delta",
        index: blockIndex,
        delta: { type: "signature_delta", signature: "" },
      },
    });
    events.push({
      eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
      payload: { type: "content_block_stop", index: blockIndex },
    });
    blockIndex++;
  }

  for (let tcIdx = 0; tcIdx < toolCalls.length; tcIdx++) {
    const tc = toolCalls[tcIdx];
    const toolUseId = tc.id || generateToolUseId();
    const currentBlock = blockIndex + tcIdx;

    events.push({
      eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
      payload: {
        type: "content_block_start",
        index: currentBlock,
        content_block: {
          type: "tool_use",
          id: toolUseId,
          name: tc.name,
          input: {},
        },
      },
    });

    const argsStr = parseToolArgumentsForStream(tc, logger);

    for (const slice of surrogateSafeChunks(argsStr, chunkSize)) {
      events.push({
        eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
        payload: {
          type: "content_block_delta",
          index: currentBlock,
          delta: { type: "input_json_delta", partial_json: slice },
        },
      });
    }

    events.push({
      eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
      payload: { type: "content_block_stop", index: currentBlock },
    });
  }

  events.push(
    buildBedrockInvokeMessageDelta(
      bedrockStopReason(overrides?.finishReason, "tool_use"),
      overrides,
    ),
  );
  events.push(buildBedrockInvokeMessageStop(overrides));

  return events;
}

// ─── Streaming request handler ──────────────────────────────────────────────

export async function handleBedrockStream(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  raw: string,
  modelId: string,
  fixtures: Fixture[],
  journal: Journal,
  defaults: HandlerDefaults,
  setCorsHeaders: (res: http.ServerResponse) => void,
): Promise<void> {
  const { logger } = defaults;
  setCorsHeaders(res);

  const urlPath = req.url ?? `/model/${modelId}/invoke-with-response-stream`;

  let bedrockReq: BedrockRequest;
  try {
    bedrockReq = JSON.parse(raw) as BedrockRequest;
  } catch (parseErr) {
    const detail = parseErr instanceof Error ? parseErr.message : "unknown";
    journal.add({
      method: req.method ?? "POST",
      path: urlPath,
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("bedrock", "validation", {
        message: `Malformed JSON: ${detail}`,
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // Reject non-object bodies (e.g. `null`) before touching fields —
  // otherwise `bedrockReq.messages` throws a TypeError that surfaces as a 500
  // instead of a 400.
  if (!isJsonObject(bedrockReq)) {
    journal.add({
      method: req.method ?? "POST",
      path: urlPath,
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("bedrock", "validation", {
        message: "Request body must be a JSON object",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // Reject wrong-typed fields before the converter dereferences them. A
  // missing/non-array `messages` keeps the historic message below.
  const bedrockShapeError =
    validateChatMessages(bedrockReq.messages, { checkToolCalls: false }) ??
    validateToolsField(bedrockReq.tools) ??
    (bedrockReq.system !== undefined &&
    bedrockReq.system !== null &&
    typeof bedrockReq.system !== "string" &&
    !Array.isArray(bedrockReq.system)
      ? "system must be a string or an array"
      : null);
  if (bedrockShapeError) {
    journal.add({
      method: req.method ?? "POST",
      path: urlPath,
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("bedrock", "validation", {
        message: `Invalid request: ${bedrockShapeError}`,
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  if (
    refuseUnpairedToolResults(
      req,
      res,
      bedrockReq,
      modelId,
      "bedrock",
      urlPath,
      journal,
      defaults,
    ) ||
    refuseBedrockSampling(
      req,
      res,
      { ...bedrockReq, model: modelId },
      "bedrock",
      urlPath,
      journal,
      defaults,
    ) ||
    refuseUnboundThinking(req, res, { ...bedrockReq, model: modelId }, fixtures, journal, defaults)
  ) {
    return;
  }

  const completionReq = bedrockToCompletionRequest(bedrockReq, modelId, logger);
  completionReq.stream = true;
  completionReq._endpointType = "chat";
  completionReq._context = getContext(req);

  const testId = getTestId(req);
  const { fixture, skippedBySequenceOrTurn } = matchFixtureDiagnostic(
    fixtures,
    completionReq,
    journal.getFixtureMatchCountsForTest(testId),
    defaults.requestTransform,
    // Record mode proxies on a miss to capture a fresh turn (see record gate
    // below), so keep turnIndex strict to prevent an earlier-turn fixture from
    // shadowing a longer request and skipping the new turn's recording.
    { ...recordMatchOptions(!!defaults.record, defaults.logger), wire: "bedrock-invoke" },
  );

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
        path: urlPath,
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
      logger.error(strictNoMatchLogLine(req.method ?? "POST", urlPath, skippedBySequenceOrTurn));
      journal.add({
        method: req.method ?? "POST",
        path: urlPath,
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
        renderError("bedrock", "strict-miss", {
          message: strictMessage,
          type: "invalid_request_error",
        }).body,
      );
      return;
    }
    if (defaults.record) {
      const { outcome, clientHungUp } = await withHangUpDetection(req, res, () =>
        proxyAndRecord(req, res, completionReq, "bedrock", urlPath, fixtures, defaults, raw),
      );
      if (outcome === "handled_by_hook") return;
      if (outcome !== "not_configured") {
        journal.add({
          method: req.method ?? "POST",
          path: urlPath,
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
      path: urlPath,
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
      renderError("bedrock", "fixture-miss", {
        message: "No fixture matched",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  const response = await resolveResponse(fixture, completionReq);
  const misbehavior = planMisbehavior({
    wire: "bedrock-invoke",
    emitsToolCallIds: true,
    fixture,
    response,
    request: completionReq,
    stream: completionReq.stream === true,
    defaults,
    rawHeaders: req.headers,
    url: req.url,
  });
  const addResponseEntry = (input: Parameters<Journal["add"]>[0]) => {
    const entry = journal.add(input);
    recordMisbehaviorOutcome({ entry, summary: misbehavior.summary, defaults, testId });
    return entry;
  };
  if (misbehavior.kind === "error") {
    if (!misbehavior.summary?.evaluations.length) {
      logger.error(`[misbehavior] ${misbehavior.message}`);
    }
    addResponseEntry({
      method: req.method ?? "POST",
      path: urlPath,
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: misbehavior.status, fixture },
    });
    const type = misbehavior.status === 400 ? "ValidationException" : "NotImplementedException";
    const renderedError = renderError("bedrock", "misbehavior", {
      type,
      code: misbehavior.code,
      message: misbehavior.message,
    });
    for (const [name, value] of Object.entries(renderedError.headers ?? {}))
      res.setHeader(name, value);
    writeErrorResponse(res, misbehavior.status, renderedError.body);
    return;
  }
  const chunkSize = Math.max(1, fixture.chunkSize ?? defaults.chunkSize);
  const streamTiming = {
    latency: fixture.latency ?? defaults.latency,
    streamingProfile: fixture.streamingProfile,
    recordedTimings: fixture.recordedTimings,
    replaySpeed: fixture.replaySpeed ?? defaults.replaySpeed,
  };

  if (misbehavior.kind === "applied") {
    const prepared = prepareClaudeMisbehavior(misbehavior, {
      request: completionReq,
      stream: true,
      chunkSize,
      logger,
      strict: resolveRequestDecisions(defaults.strict, req.headers).reasoningSuppression,
      citations: false,
    });
    if (!prepared.stream) throw new TypeError("InvokeModel stream requires Claude events");
    const entry = journal.add({
      method: req.method ?? "POST",
      path: urlPath,
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: 200, fixture },
    });
    recordMisbehaviorOutcome({ entry, summary: prepared.plan.summary, defaults, testId });
    const deltaUsage = renderAnthropicUsage(
      resolveAnthropicUsage(undefined, {
        inputTokens: prepared.usage.input_tokens,
        outputTokens: prepared.usage.output_tokens,
      }),
      "bedrock-delta",
      "applied-misbehavior",
    );
    const metrics = bedrockInvocationMetrics(
      prepared.usage.input_tokens,
      prepared.usage.output_tokens,
    );
    const events = prepared.events.map((event) => ({
      eventType: BEDROCK_INVOKE_STREAM_EVENT_TYPE,
      payload:
        event.type === "message_delta"
          ? { ...event, usage: deltaUsage }
          : event.type === "message_stop"
            ? { ...event, "amazon-bedrock-invocationMetrics": metrics }
            : event,
    }));
    await deliverStream(res, entry, fixture, bedrockInvokeCodec, events, streamTiming);
    return;
  }

  // Raw passthrough (#549): the authored events or JSON, framed for this wire.
  if (isRawResponse(response)) {
    await serveRawResponse({
      wire: "bedrock-invoke",
      stream: true,
      req,
      res,
      fixture,
      response,
      body: completionReq,
      journal,
      defaults,
      testId,
      misbehaviorSummary: misbehavior.summary,
      errorWire: "bedrock",
    });
    return;
  }

  // Error response
  if (isErrorResponse(response)) {
    const status = response.status ?? 500;
    addResponseEntry({
      method: req.method ?? "POST",
      path: urlPath,
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status, fixture },
    });
    // Bedrock Claude error format: { type: "error", error: { type, message } }
    // Uses ?? (nullish coalescing) intentionally — preserves explicit empty-string types from fixtures.
    writeErrorResponse(res, status, renderError("bedrock", "fixture", response.error).body, {
      retryAfter: response.retryAfter,
    });
    return;
  }

  // Content + tool calls response — stream as Event Stream
  if (isCombinedFixtureResponse(response)) {
    if (response.webSearches?.length) {
      logger.warn("webSearches in fixture response are not supported for Bedrock API — ignoring");
    }
    const effReasoning = resolveReasoningForModel(
      response.reasoning,
      completionReq.model,
      resolveRequestDecisions(defaults.strict, req.headers).reasoningSuppression,
      logger,
      response.reasoningSignature,
    );
    // The real API always reports what the request cost: estimate it when the fixture scripts none.
    const overrides = withEstimatedUsage(
      extractOverrides(response),
      completionReq,
      servedPayloadLength(response, effReasoning),
    );
    // The served thinking block's signature: the recorded one or one aimock issues, bound to this
    // request (thinking-binding.ts). The builders write an empty one.
    const servedSignature =
      effReasoning !== undefined
        ? signThinking({ ...bedrockReq, model: modelId }, effReasoning, response.reasoningSignature)
        : undefined;
    const signedResponse =
      servedSignature !== undefined
        ? { ...response, reasoningSignature: servedSignature }
        : response;
    const journalEntry = addResponseEntry({
      method: req.method ?? "POST",
      path: urlPath,
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: 200, fixture },
    });
    const functionToolCalls = requireEmittedFunctionToolCalls(response, "Bedrock InvokeModel");
    const events = withInvokeReasoningArtifacts(
      buildBedrockStreamContentWithToolCallsEvents(
        response.content ?? "",
        functionToolCalls,
        completionReq.model,
        chunkSize,
        logger,
        effReasoning,
        overrides,
        response.blocks,
      ),
      effReasoning,
      signedResponse,
    );
    await deliverStream(res, journalEntry, fixture, bedrockInvokeCodec, events, streamTiming);
    return;
  }

  // Text response — stream as Event Stream
  if (isTextResponse(response)) {
    if (response.webSearches?.length) {
      logger.warn("webSearches in fixture response are not supported for Bedrock API — ignoring");
    }
    const effReasoning = resolveReasoningForModel(
      response.reasoning,
      completionReq.model,
      resolveRequestDecisions(defaults.strict, req.headers).reasoningSuppression,
      logger,
      response.reasoningSignature,
    );
    // The real API always reports what the request cost: estimate it when the fixture scripts none.
    const overrides = withEstimatedUsage(
      extractOverrides(response),
      completionReq,
      servedPayloadLength(response, effReasoning),
    );
    // The served thinking block's signature: the recorded one or one aimock issues, bound to this
    // request (thinking-binding.ts). The builders write an empty one.
    const servedSignature =
      effReasoning !== undefined
        ? signThinking({ ...bedrockReq, model: modelId }, effReasoning, response.reasoningSignature)
        : undefined;
    const signedResponse =
      servedSignature !== undefined
        ? { ...response, reasoningSignature: servedSignature }
        : response;
    const journalEntry = addResponseEntry({
      method: req.method ?? "POST",
      path: urlPath,
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: 200, fixture },
    });
    const events = withInvokeReasoningArtifacts(
      buildBedrockStreamTextEvents(
        response.content,
        completionReq.model,
        chunkSize,
        effReasoning,
        overrides,
      ),
      effReasoning,
      signedResponse,
    );
    await deliverStream(res, journalEntry, fixture, bedrockInvokeCodec, events, streamTiming);
    return;
  }

  // Tool call response — stream as Event Stream
  if (isToolCallResponse(response)) {
    if (response.webSearches?.length) {
      logger.warn("webSearches in fixture response are not supported for Bedrock API — ignoring");
    }
    const effReasoning = resolveReasoningForModel(
      response.reasoning,
      completionReq.model,
      resolveRequestDecisions(defaults.strict, req.headers).reasoningSuppression,
      logger,
      response.reasoningSignature,
    );
    // The real API always reports what the request cost: estimate it when the fixture scripts none.
    const overrides = withEstimatedUsage(
      extractOverrides(response),
      completionReq,
      servedPayloadLength(response, effReasoning),
    );
    // The served thinking block's signature: the recorded one or one aimock issues, bound to this
    // request (thinking-binding.ts). The builders write an empty one.
    const servedSignature =
      effReasoning !== undefined
        ? signThinking({ ...bedrockReq, model: modelId }, effReasoning, response.reasoningSignature)
        : undefined;
    const signedResponse =
      servedSignature !== undefined
        ? { ...response, reasoningSignature: servedSignature }
        : response;
    const journalEntry = addResponseEntry({
      method: req.method ?? "POST",
      path: urlPath,
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: 200, fixture },
    });
    const functionToolCalls = requireEmittedFunctionToolCalls(response, "Bedrock InvokeModel");
    const events = withInvokeReasoningArtifacts(
      buildBedrockStreamToolCallEvents(
        functionToolCalls,
        completionReq.model,
        chunkSize,
        logger,
        effReasoning,
        overrides,
      ),
      effReasoning,
      signedResponse,
    );
    await deliverStream(res, journalEntry, fixture, bedrockInvokeCodec, events, streamTiming);
    return;
  }

  // Unknown response type
  addResponseEntry({
    method: req.method ?? "POST",
    path: urlPath,
    headers: flattenHeaders(req.headers),
    body: completionReq,
    response: { status: 500, fixture },
  });
  writeErrorResponse(
    res,
    500,
    renderError("bedrock", "unknown-response", {
      message: "Fixture response did not match any known type",
      type: "server_error",
    }).body,
  );
}
