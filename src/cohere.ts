/**
 * Cohere v2 Chat API endpoint support.
 *
 * Translates incoming /v2/chat requests into the ChatCompletionRequest
 * format used by the fixture router, and converts fixture responses back into
 * Cohere's typed SSE streaming (or non-streaming) format.
 *
 * Cohere uses typed SSE events (event: + data: lines), similar to the
 * Claude Messages handler in messages.ts.
 */

import type * as http from "node:http";
import type {
  AimockPolicy,
  ChatCompletionRequest,
  ChatMessage,
  EmbeddingResponse,
  Fixture,
  FixtureBlock,
  HandlerDefaults,
  ResponseOverrides,
  ToolCall,
  ToolDefinition,
} from "./types.js";
import {
  prepareOpenAIChatMisbehavior,
  resolveOpenAIChatMisbehaviorUsage,
  generateMessageId,
  generateToolCallId,
  generateDeterministicEmbedding,
  encodeFloat32Base64,
  COHERE_INTEGER_EMBEDDING_TYPES,
  extractOverrides,
  requireEmittedFunctionToolCalls,
  isTextResponse,
  isToolCallResponse,
  isCombinedFixtureResponse,
  isEmbeddingResponse,
  isErrorResponse,
  isRawResponse,
  validateChatMessages,
  validateToolsField,
  flattenHeaders,
  isJsonObject,
  getTestId,
  resolveFixtureBlockOutcome,
  resolveResponse,
  resolveReasoningForModel,
  getContext,
  strictNoMatchMessage,
  strictNoMatchLogLine,
  servedToolArgs,
  surrogateSafeChunks,
} from "./helpers.js";
import { matchFixtureDiagnostic, recordMatchOptions } from "./router.js";
import { writeErrorResponse, typedSseCodec } from "./sse-writer.js";
import { deliverJson, deliverStream } from "./response/deliver.js";
import { proxyInterruption, withHangUpDetection } from "./response/proxy.js";
import { servedPayloadLength } from "./response/timing.js";
import type { Journal } from "./journal.js";
import type { Logger } from "./logger.js";
import { applyChaosAsync } from "./chaos.js";
import {
  normalizeDirectToolSchema,
  planMisbehavior,
  recordMisbehaviorOutcome,
} from "./misbehavior.js";
import { proxyAndRecord } from "./recorder.js";
import { mapCohereFinish } from "./response/finish.js";
import { render as renderCohereUsage } from "./response/usage/codecs/cohere.js";
import { resolvePolicy, resolveRequestDecisions, strictOverrideField } from "./response/policy.js";
import { renderError } from "./response/errors.js";
import { serveRawResponse } from "./response/raw.js";

// ─── Cohere v2 Chat request types ───────────────────────────────────────────

interface CohereToolCallDef {
  id?: string;
  type: string;
  function: {
    name: string;
    arguments: string;
  };
}

interface CohereContentPart {
  type: string;
  text?: string;
}

interface CohereMessage {
  role: "user" | "assistant" | "system" | "tool";
  content: string | CohereContentPart[];
  tool_call_id?: string;
  tool_calls?: CohereToolCallDef[];
}

// OpenAI-style tool definition (wrapped in { type: "function", function: { ... } })
interface CohereToolDefOpenAI {
  type: string;
  function: {
    name: string;
    description?: string;
    parameters?: object;
  };
}

// Cohere v2 native tool definition (flat: { name, description, parameter_definitions })
interface CohereToolDefNative {
  name: string;
  description?: string;
  parameter_definitions?: object;
}

type CohereToolDef = CohereToolDefOpenAI | CohereToolDefNative;

interface CohereRequest {
  model: string;
  messages: CohereMessage[];
  stream?: boolean;
  tools?: CohereToolDef[];
  response_format?: { type: string; json_schema?: object };
  temperature?: number;
  max_tokens?: number;
}

// ─── Cohere SSE event types ─────────────────────────────────────────────────

interface CohereSSEEvent {
  type: string;
  [key: string]: unknown;
}

// ─── Cohere finish reason / usage mapping ──────────────────────────────────

function cohereFinishReason(
  overrideFinishReason: string | undefined,
  defaultReason: string,
): string {
  if (!overrideFinishReason) return defaultReason;
  return mapCohereFinish(overrideFinishReason);
}

function cohereUsage(overrides?: ResponseOverrides): ReturnType<typeof renderCohereUsage> {
  return renderCohereUsage(overrides);
}

// ─── Input conversion: Cohere → ChatCompletionRequest ───────────────────────

/** Extract text, including document data when reading tool results. */
function extractTextContent(
  content: string | CohereContentPart[] | null | undefined,
  includeDocuments = false,
): string {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  return content
    .map((part) => {
      if (part?.type === "text") return part.text ?? "";
      if (includeDocuments && part?.type === "document" && "document" in part) {
        const data = isJsonObject(part.document) ? part.document.data : undefined;
        return typeof data === "string" ? data : data === undefined ? "" : JSON.stringify(data);
      }
      return "";
    })
    .join("");
}

function extractUserContent(
  content: string | CohereContentPart[] | null | undefined,
): string | null {
  const hasText =
    !Array.isArray(content) ||
    content.length === 0 ||
    content.some((part) => part !== null && part !== undefined && part.type === "text");
  return hasText ? extractTextContent(content) : null;
}

/** Type guard: is this an OpenAI-style tool definition (has `function` key)? */
function isOpenAIToolDef(t: CohereToolDef): t is CohereToolDefOpenAI {
  return "function" in t && typeof (t as CohereToolDefOpenAI).function === "object";
}

export function cohereToCompletionRequest(req: CohereRequest): ChatCompletionRequest {
  const messages: ChatMessage[] = [];

  for (const msg of req.messages) {
    const textContent = extractTextContent(msg.content, msg.role === "tool");
    if (msg.role === "system") {
      messages.push({ role: "system", content: textContent });
    } else if (msg.role === "user") {
      messages.push({ role: "user", content: extractUserContent(msg.content) });
    } else if (msg.role === "assistant") {
      if (msg.tool_calls && msg.tool_calls.length > 0) {
        messages.push({
          role: "assistant",
          content: textContent || null,
          tool_calls: msg.tool_calls.map((tc) => ({
            id: tc.id ?? generateToolCallId(),
            type: "function" as const,
            function: {
              name: tc.function.name,
              arguments: tc.function.arguments,
            },
          })),
        });
      } else {
        messages.push({ role: "assistant", content: textContent });
      }
    } else if (msg.role === "tool") {
      messages.push({
        role: "tool",
        content: textContent,
        tool_call_id: msg.tool_call_id,
      });
    }
  }

  // Convert tools — accept both OpenAI format and Cohere v2 native format
  let tools: ToolDefinition[] | undefined;
  if (req.tools && req.tools.length > 0) {
    tools = req.tools.map((t) => {
      if (isOpenAIToolDef(t)) {
        return {
          type: "function" as const,
          function: {
            name: t.function.name,
            description: t.function.description,
            parameters: t.function.parameters,
          },
        };
      }
      // Preserve the native map identity before adapting to canonical JSON Schema.
      const schema = normalizeDirectToolSchema({ tools: [t] }, t.name);
      // Cohere v2 native format: { name, description, parameter_definitions }
      return {
        type: "function" as const,
        function: {
          name: t.name,
          description: t.description,
          parameters: schema
            ? { type: "object", properties: schema.properties, required: [...schema.required] }
            : undefined,
        },
      };
    });
  }

  return {
    model: req.model,
    messages,
    stream: req.stream,
    tools,
    ...(req.response_format && { response_format: req.response_format }),
    ...(req.temperature !== undefined && { temperature: req.temperature }),
    ...(req.max_tokens !== undefined && { max_tokens: req.max_tokens }),
  };
}

// ─── Response building: fixture → Cohere v2 Chat format ─────────────────────

type CohereReasoning = NonNullable<AimockPolicy["cohereReasoning"]>;

type CohereContentBlock = { type: "text"; text: string } | { type: "thinking"; thinking: string };

function cohereReasoningBlock(
  reasoning: string,
  cohereReasoning: CohereReasoning,
): CohereContentBlock {
  return cohereReasoning === "thinking"
    ? { type: "thinking", thinking: reasoning }
    : { type: "text", text: reasoning };
}

// Non-streaming text response
function buildCohereTextResponse(
  content: string,
  cohereReasoning: CohereReasoning,
  reasoning?: string,
  overrides?: ResponseOverrides,
): object {
  const contentBlocks: CohereContentBlock[] = [];
  if (reasoning) {
    contentBlocks.push(cohereReasoningBlock(reasoning, cohereReasoning));
  }
  contentBlocks.push({ type: "text", text: content });

  return {
    id: overrides?.id ?? generateMessageId(),
    finish_reason: cohereFinishReason(overrides?.finishReason, "COMPLETE"),
    message: {
      role: "assistant",
      content: contentBlocks,
      tool_calls: [],
      tool_plan: "",
      citations: [],
    },
    usage: cohereUsage(overrides),
  };
}

// Non-streaming tool call response
function buildCohereToolCallResponse(
  toolCalls: ToolCall[],
  logger: Logger,
  cohereReasoning: CohereReasoning,
  reasoning?: string,
  overrides?: ResponseOverrides,
): object {
  const cohereCalls = toolCalls.map((tc) => {
    // Validate arguments JSON
    const args = servedToolArgs(tc, "string", logger);
    const argsJson = args.raw;
    return {
      id: tc.id || generateToolCallId(),
      type: "function",
      function: {
        name: tc.name,
        arguments: argsJson,
      },
    };
  });

  const contentBlocks: CohereContentBlock[] = [];
  if (reasoning) {
    contentBlocks.push(cohereReasoningBlock(reasoning, cohereReasoning));
  }

  return {
    id: overrides?.id ?? generateMessageId(),
    finish_reason: cohereFinishReason(overrides?.finishReason, "TOOL_CALL"),
    message: {
      role: "assistant",
      content: contentBlocks,
      tool_calls: cohereCalls,
      tool_plan: "",
      citations: [],
    },
    usage: cohereUsage(overrides),
  };
}

// Non-streaming content + tool calls response
function buildCohereContentWithToolCallsResponse(
  content: string,
  toolCalls: ToolCall[],
  logger: Logger,
  cohereReasoning: CohereReasoning,
  reasoning?: string,
  overrides?: ResponseOverrides,
  blocks?: FixtureBlock[],
): object {
  // Cohere's non-streaming response keeps text in `message.content[]` and tool
  // calls in the SEPARATE `message.tool_calls[]` field, so the relative ORDER
  // of a text vs. toolCall block is NOT observable on the wire (unlike the
  // ordered streaming events, or Anthropic/Gemini's single ordered array).
  // When `blocks` is present we therefore derive both fields FROM the blocks
  // (so a blocks-only fixture still produces correct output) but make no
  // ordering guarantee between the two fields. Legacy fixtures use the
  // `content` + `toolCalls` inputs unchanged.
  // Resolve the blocks exactly once (pure: validate + copy, no id-gen) and
  // reuse the single result for BOTH the tool-call and text derivation below.
  const outcome = blocks && blocks.length > 0 ? resolveFixtureBlockOutcome(blocks) : undefined;
  const resolvedBlocks = outcome?.ordered;

  const effectiveToolCalls: ToolCall[] = resolvedBlocks
    ? resolvedBlocks
        .filter((b): b is Extract<FixtureBlock, { type: "toolCall" }> => b.type === "toolCall")
        .map((b) => ({ name: b.name, arguments: b.arguments, id: b.id }))
    : toolCalls;

  const cohereCalls = effectiveToolCalls.map((tc) => {
    const args = servedToolArgs(tc, "string", logger);
    const argsJson = args.raw;
    return {
      id: tc.id || generateToolCallId(),
      type: "function",
      function: {
        name: tc.name,
        arguments: argsJson,
      },
    };
  });

  // For the blocks path, derive text only from actual text blocks. A tool-only
  // blocks fixture has no text block, so it must NOT emit a spurious empty
  // `{ type: "text", text: "" }` entry (real Cohere wouldn't). The legacy
  // (no-blocks) path is unchanged: it always emits the `content` text entry.
  const textBlocks = resolvedBlocks?.filter(
    (b): b is Extract<FixtureBlock, { type: "text" }> => b.type === "text",
  );
  const hasTextEntry = resolvedBlocks ? (textBlocks?.length ?? 0) > 0 : true;
  const effectiveContent: string = resolvedBlocks
    ? (textBlocks ?? []).map((b) => b.text).join("")
    : content;

  const contentBlocks: CohereContentBlock[] = [];
  if (reasoning) {
    contentBlocks.push(cohereReasoningBlock(reasoning, cohereReasoning));
  }
  if (hasTextEntry) {
    contentBlocks.push({ type: "text", text: effectiveContent });
  }

  return {
    id: overrides?.id ?? generateMessageId(),
    finish_reason: cohereFinishReason(
      overrides?.finishReason,
      outcome && !outcome.hasToolCalls ? "COMPLETE" : "TOOL_CALL",
    ),
    message: {
      role: "assistant",
      content: contentBlocks,
      tool_calls: cohereCalls,
      tool_plan: "",
      citations: [],
    },
    usage: cohereUsage(overrides),
  };
}

// ─── Streaming event builders ───────────────────────────────────────────────

/** The `content` of a content-start event; see `AimockPolicy.cohereContentStart`. */
type CohereStartContent = { type: "text"; text?: "" };

function pushCohereReasoningEvents(
  events: CohereSSEEvent[],
  reasoning: string,
  chunkSize: number,
  startContent: CohereStartContent,
  cohereReasoning: CohereReasoning,
): void {
  const native = cohereReasoning === "thinking";
  events.push({
    type: "content-start",
    index: 0,
    delta: { message: { content: native ? { type: "thinking", thinking: "" } : startContent } },
  });
  for (const slice of surrogateSafeChunks(reasoning, chunkSize)) {
    events.push({
      type: "content-delta",
      index: 0,
      delta: { message: { content: native ? { thinking: slice } : { type: "text", text: slice } } },
    });
  }
  events.push({ type: "content-end", index: 0 });
}

function buildCohereTextStreamEvents(
  content: string,
  chunkSize: number,
  startContent: CohereStartContent,
  cohereReasoning: CohereReasoning,
  reasoning?: string,
  overrides?: ResponseOverrides,
): CohereSSEEvent[] {
  const msgId = overrides?.id ?? generateMessageId();
  const events: CohereSSEEvent[] = [];

  // message-start
  events.push({
    id: msgId,
    type: "message-start",
    delta: {
      message: {
        role: "assistant",
        content: [],
        tool_plan: "",
        tool_calls: [],
        citations: [],
      },
    },
  });

  let contentIndex = 0;

  if (reasoning) {
    pushCohereReasoningEvents(events, reasoning, chunkSize, startContent, cohereReasoning);
    contentIndex++;
  }

  // content-start (no text field unless policy.cohereContentStart is "native")
  events.push({
    type: "content-start",
    index: contentIndex,
    delta: {
      message: {
        content: startContent,
      },
    },
  });

  // content-delta — text chunks
  for (const slice of surrogateSafeChunks(content, chunkSize)) {
    events.push({
      type: "content-delta",
      index: contentIndex,
      delta: {
        message: {
          content: { type: "text", text: slice },
        },
      },
    });
  }

  // content-end
  events.push({
    type: "content-end",
    index: contentIndex,
  });

  // message-end
  events.push({
    type: "message-end",
    delta: {
      finish_reason: cohereFinishReason(overrides?.finishReason, "COMPLETE"),
      usage: cohereUsage(overrides),
    },
  });

  return events;
}

function buildCohereToolCallStreamEvents(
  toolCalls: ToolCall[],
  chunkSize: number,
  startContent: CohereStartContent,
  logger: Logger,
  cohereReasoning: CohereReasoning,
  reasoning?: string,
  overrides?: ResponseOverrides,
): CohereSSEEvent[] {
  const msgId = overrides?.id ?? generateMessageId();
  const events: CohereSSEEvent[] = [];

  // message-start
  events.push({
    id: msgId,
    type: "message-start",
    delta: {
      message: {
        role: "assistant",
        content: [],
        tool_plan: "",
        tool_calls: [],
        citations: [],
      },
    },
  });

  if (reasoning) {
    pushCohereReasoningEvents(events, reasoning, chunkSize, startContent, cohereReasoning);
  }

  // tool-plan-delta
  events.push({
    type: "tool-plan-delta",
    delta: {
      message: {
        tool_plan: "I will use the requested tool.",
      },
    },
  });

  for (let idx = 0; idx < toolCalls.length; idx++) {
    const tc = toolCalls[idx];
    const callId = tc.id || generateToolCallId();

    // Validate arguments JSON
    const args = servedToolArgs(tc, "string", logger);
    const argsJson = args.raw;

    // tool-call-start
    events.push({
      type: "tool-call-start",
      index: idx,
      delta: {
        message: {
          tool_calls: {
            id: callId,
            type: "function",
            function: {
              name: tc.name,
              arguments: "",
            },
          },
        },
      },
    });

    // tool-call-delta — chunked arguments
    for (const slice of surrogateSafeChunks(argsJson, chunkSize)) {
      events.push({
        type: "tool-call-delta",
        index: idx,
        delta: {
          message: {
            tool_calls: {
              function: {
                arguments: slice,
              },
            },
          },
        },
      });
    }

    // tool-call-end
    events.push({
      type: "tool-call-end",
      index: idx,
    });
  }

  // message-end
  events.push({
    type: "message-end",
    delta: {
      finish_reason: cohereFinishReason(overrides?.finishReason, "TOOL_CALL"),
      usage: cohereUsage(overrides),
    },
  });

  return events;
}

function buildCohereContentWithToolCallsStreamEvents(
  content: string,
  toolCalls: ToolCall[],
  chunkSize: number,
  startContent: CohereStartContent,
  logger: Logger,
  cohereReasoning: CohereReasoning,
  reasoning?: string,
  overrides?: ResponseOverrides,
  blocks?: FixtureBlock[],
): CohereSSEEvent[] {
  const msgId = overrides?.id ?? generateMessageId();
  const events: CohereSSEEvent[] = [];

  // message-start
  events.push({
    id: msgId,
    type: "message-start",
    delta: {
      message: {
        role: "assistant",
        content: [],
        tool_plan: "",
        tool_calls: [],
        citations: [],
      },
    },
  });

  let contentIndex = 0;

  if (reasoning) {
    pushCohereReasoningEvents(events, reasoning, chunkSize, startContent, cohereReasoning);
    contentIndex++;
  }

  if (blocks && blocks.length > 0) {
    // NEW path (#274): emit Cohere SSE events in the blocks' ARRAY ORDER so a
    // tool-first / interleaved fixture streams its tool call before its text.
    // Cohere v2 events are ordered, so tool-first is wire-expressible. The
    // tool-plan-delta is emitted once before the first toolCall block (Cohere
    // requires it preceding tool calls). Legacy fixtures (no blocks) skip this.
    const outcome = resolveFixtureBlockOutcome(blocks);
    const resolved = outcome.ordered;
    let toolPlanEmitted = false;
    let toolIdx = 0;
    resolved.forEach((block) => {
      if (block.type === "toolCall") {
        if (!toolPlanEmitted) {
          events.push({
            type: "tool-plan-delta",
            delta: { message: { tool_plan: "I will use the requested tool." } },
          });
          toolPlanEmitted = true;
        }
        const callId = block.id || generateToolCallId();
        const args = servedToolArgs(block, "string", logger);
        const argsJson = args.raw;
        events.push({
          type: "tool-call-start",
          index: toolIdx,
          delta: {
            message: {
              tool_calls: {
                id: callId,
                type: "function",
                function: { name: block.name, arguments: "" },
              },
            },
          },
        });
        for (const slice of surrogateSafeChunks(argsJson, chunkSize)) {
          events.push({
            type: "tool-call-delta",
            index: toolIdx,
            delta: {
              message: {
                tool_calls: { function: { arguments: slice } },
              },
            },
          });
        }
        events.push({ type: "tool-call-end", index: toolIdx });
        toolIdx++;
      } else {
        events.push({
          type: "content-start",
          index: contentIndex,
          delta: { message: { content: startContent } },
        });
        for (const slice of surrogateSafeChunks(block.text, chunkSize)) {
          events.push({
            type: "content-delta",
            index: contentIndex,
            delta: {
              message: { content: { type: "text", text: slice } },
            },
          });
        }
        events.push({ type: "content-end", index: contentIndex });
        contentIndex++;
      }
    });
    events.push({
      type: "message-end",
      delta: {
        finish_reason: cohereFinishReason(
          overrides?.finishReason,
          outcome.hasToolCalls ? "TOOL_CALL" : "COMPLETE",
        ),
        usage: cohereUsage(overrides),
      },
    });
    return events;
  }

  // content-start (no text field unless policy.cohereContentStart is "native")
  events.push({
    type: "content-start",
    index: contentIndex,
    delta: {
      message: {
        content: startContent,
      },
    },
  });

  // content-delta — text chunks
  for (const slice of surrogateSafeChunks(content, chunkSize)) {
    events.push({
      type: "content-delta",
      index: contentIndex,
      delta: {
        message: {
          content: { type: "text", text: slice },
        },
      },
    });
  }

  // content-end
  events.push({
    type: "content-end",
    index: contentIndex,
  });

  // tool-plan-delta
  events.push({
    type: "tool-plan-delta",
    delta: {
      message: {
        tool_plan: "I will use the requested tool.",
      },
    },
  });

  // Tool call events
  for (let idx = 0; idx < toolCalls.length; idx++) {
    const tc = toolCalls[idx];
    const callId = tc.id || generateToolCallId();

    const args = servedToolArgs(tc, "string", logger);
    const argsJson = args.raw;

    // tool-call-start
    events.push({
      type: "tool-call-start",
      index: idx,
      delta: {
        message: {
          tool_calls: {
            id: callId,
            type: "function",
            function: {
              name: tc.name,
              arguments: "",
            },
          },
        },
      },
    });

    // tool-call-delta — chunked arguments
    for (const slice of surrogateSafeChunks(argsJson, chunkSize)) {
      events.push({
        type: "tool-call-delta",
        index: idx,
        delta: {
          message: {
            tool_calls: {
              function: {
                arguments: slice,
              },
            },
          },
        },
      });
    }

    // tool-call-end
    events.push({
      type: "tool-call-end",
      index: idx,
    });
  }

  // message-end
  events.push({
    type: "message-end",
    delta: {
      finish_reason: cohereFinishReason(overrides?.finishReason, "TOOL_CALL"),
      usage: cohereUsage(overrides),
    },
  });

  return events;
}

// ─── Request handler ────────────────────────────────────────────────────────

export async function handleCohere(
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

  let cohereReq: CohereRequest;
  try {
    cohereReq = JSON.parse(raw) as CohereRequest;
  } catch (parseErr) {
    const detail = parseErr instanceof Error ? parseErr.message : "unknown";
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/chat",
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("cohere", "validation", {
        message: `Malformed JSON body: ${detail}`,
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // Reject non-object bodies (e.g. `null`) before touching fields —
  // otherwise `cohereReq.model` throws a TypeError that surfaces as a 500
  // instead of a 400.
  if (!isJsonObject(cohereReq)) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/chat",
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("cohere", "validation", {
        message: "Request body must be a JSON object",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // Validate required model field
  if (!cohereReq.model) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/chat",
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("cohere", "validation", {
        message: "model is required",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // Reject wrong-typed message/tool fields before the converter dereferences
  // them — otherwise the TypeError surfaces as a 500 instead of a 400.
  let shapeError = validateChatMessages(cohereReq.messages) ?? validateToolsField(cohereReq.tools);
  if (!shapeError && Array.isArray(cohereReq.tools)) {
    const nullFunctionIndex = cohereReq.tools.findIndex(
      (tool) => "function" in tool && tool.function === null,
    );
    if (nullFunctionIndex !== -1) {
      shapeError = `tools[${nullFunctionIndex}].function must be an object`;
    }
  }
  if (shapeError) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/chat",
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("cohere", "validation", {
        message: `Invalid request: ${shapeError}`,
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // Convert to ChatCompletionRequest for fixture matching
  const completionReq = cohereToCompletionRequest(cohereReq);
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
    { ...recordMatchOptions(!!defaults.record, defaults.logger), wire: "cohere" },
  );

  if (fixture) {
    journal.incrementFixtureMatchCount(fixture, fixtures, testId);
    logger.debug(`Fixture matched: ${JSON.stringify(fixture.match).slice(0, 120)}`);
  } else {
    logger.debug(`No fixture matched for request`);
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
        path: req.url ?? "/v2/chat",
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
        strictNoMatchLogLine(req.method ?? "POST", req.url ?? "/v2/chat", skippedBySequenceOrTurn),
      );
      journal.add({
        method: req.method ?? "POST",
        path: req.url ?? "/v2/chat",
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
        renderError("cohere", "strict-miss", {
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
          "cohere",
          req.url ?? "/v2/chat",
          fixtures,
          defaults,
          raw,
          { cohereReasoning: resolvePolicy(defaults, req.headers).cohereReasoning },
        ),
      );
      if (outcome === "handled_by_hook") return;
      if (outcome !== "not_configured") {
        journal.add({
          method: req.method ?? "POST",
          path: req.url ?? "/v2/chat",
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
      path: req.url ?? "/v2/chat",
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
      renderError("cohere", "fixture-miss", {
        message: "No fixture matched",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  const resolvedResponse = await resolveResponse(fixture, completionReq);
  const misbehavior = planMisbehavior({
    wire: "cohere",
    fixture,
    response: resolvedResponse,
    request: completionReq,
    stream: cohereReq.stream === true,
    emitsToolCallIds: true,
    defaults,
    rawHeaders: req.headers,
    url: req.url,
  });
  if (misbehavior.kind === "error") {
    const entry = journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/chat",
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: misbehavior.status, fixture },
    });
    recordMisbehaviorOutcome({ entry, summary: misbehavior.summary, defaults, testId });
    if (!misbehavior.summary?.evaluations.length) logger.error(misbehavior.message);
    writeErrorResponse(
      res,
      misbehavior.status,
      renderError("cohere", "misbehavior", {
        message: misbehavior.message,
        code: misbehavior.code,
      }).body,
    );
    return;
  }

  // Raw passthrough (#549): the authored events or JSON, framed for this wire.
  if (isRawResponse(resolvedResponse)) {
    await serveRawResponse({
      wire: "cohere",
      stream: cohereReq.stream === true,
      req,
      res,
      fixture,
      response: resolvedResponse,
      body: completionReq,
      journal,
      defaults,
      testId,
      misbehaviorSummary: misbehavior.summary,
      errorWire: "cohere",
    });
    return;
  }

  // Cohere carries the same raw argument strings and call identities as Chat.
  // Reuse the accepted preparation so generated/duplicate IDs match metadata.
  const prepared =
    misbehavior.kind === "applied" ? prepareOpenAIChatMisbehavior(misbehavior) : undefined;
  const observedK5Stream =
    cohereReq.stream === true && prepared?.summary.fault === "stop-length-mid-tool";
  const appliedReasoning =
    prepared && "reasoning" in prepared.response
      ? resolveReasoningForModel(
          prepared.response.reasoning,
          cohereReq.model,
          resolveRequestDecisions(defaults.strict, req.headers).reasoningSuppression,
          logger,
        )
      : undefined;
  const usage = prepared
    ? resolveOpenAIChatMisbehaviorUsage(prepared, completionReq, appliedReasoning !== undefined)
    : undefined;
  const response =
    prepared && usage
      ? {
          ...prepared.response,
          usage,
          ...(prepared.stop
            ? { finishReason: observedK5Stream ? "tool_calls" : prepared.stop }
            : {}),
        }
      : resolvedResponse;
  const summary = prepared?.summary ?? misbehavior.summary;
  const empty = prepared?.summary.fault === "empty-response";
  const latency = fixture.latency ?? defaults.latency;
  const chunkSize = Math.max(1, fixture.chunkSize ?? defaults.chunkSize);
  const replaySpeed = fixture.replaySpeed ?? defaults.replaySpeed;
  const streamTiming = {
    latency,
    streamingProfile: fixture.streamingProfile,
    recordedTimings: fixture.recordedTimings,
    replaySpeed,
  };
  const { cohereContentStart, cohereReasoning } = resolvePolicy(defaults, req.headers);
  const startContent: CohereStartContent =
    cohereContentStart === "native" ? { type: "text", text: "" } : { type: "text" };
  const codec = typedSseCodec<CohereSSEEvent>({ terminalSentinel: observedK5Stream });
  // Cohere has no separate misbehavior reply: an applied plan is merged into
  // `response` above and served by the branches below, so every non-streaming
  // site sizes its wait from the served payload and carries the K4 flag.
  const jsonOpts = (payloadLength: number) => ({
    surface: "other" as const,
    payloadLength,
    chunkSize,
    recordedTimings: fixture.recordedTimings,
    duplicateId: !!prepared?.duplicateId,
    replaySpeed,
  });

  // Error response
  if (isErrorResponse(response)) {
    const status = response.status ?? 500;
    const journalEntry = journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/chat",
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status, fixture },
    });
    recordMisbehaviorOutcome({
      entry: journalEntry,
      summary,
      defaults,
      testId,
    });
    writeErrorResponse(res, status, renderError("openai", "fixture", response.error).body, {
      retryAfter: response.retryAfter,
    });
    return;
  }

  // Content + tool calls response (must be checked before text/tool-only branches)
  if (isCombinedFixtureResponse(response)) {
    if (response.webSearches?.length) {
      logger.warn(
        "webSearches in fixture response are not supported for Cohere v2 Chat API — ignoring",
      );
    }
    const overrides = extractOverrides(response);
    const effectiveStrict = resolveRequestDecisions(
      defaults.strict,
      req.headers,
    ).reasoningSuppression;
    const effReasoning = prepared
      ? appliedReasoning
      : resolveReasoningForModel(response.reasoning, cohereReq.model, effectiveStrict, logger);
    const journalEntry = journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/chat",
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: 200, fixture },
    });
    recordMisbehaviorOutcome({
      entry: journalEntry,
      summary,
      defaults,
      testId,
    });
    const functionToolCalls = requireEmittedFunctionToolCalls(response, "Cohere");
    if (cohereReq.stream !== true) {
      await deliverJson(
        res,
        journalEntry,
        fixture,
        () =>
          buildCohereContentWithToolCallsResponse(
            response.content ?? "",
            functionToolCalls,
            logger,
            cohereReasoning,
            effReasoning,
            overrides,
            response.blocks,
          ),
        jsonOpts(servedPayloadLength(response, effReasoning)),
      );
    } else {
      const events = buildCohereContentWithToolCallsStreamEvents(
        response.content ?? "",
        functionToolCalls,
        chunkSize,
        startContent,
        logger,
        cohereReasoning,
        effReasoning,
        overrides,
        response.blocks,
      );
      await deliverStream(res, journalEntry, fixture, codec, events, streamTiming);
    }
    return;
  }

  // Text response
  if (isTextResponse(response)) {
    if (response.webSearches?.length) {
      logger.warn(
        "webSearches in fixture response are not supported for Cohere v2 Chat API — ignoring",
      );
    }
    const overrides = extractOverrides(response);
    const effectiveStrict = resolveRequestDecisions(
      defaults.strict,
      req.headers,
    ).reasoningSuppression;
    const effReasoning = prepared
      ? appliedReasoning
      : resolveReasoningForModel(response.reasoning, cohereReq.model, effectiveStrict, logger);
    const journalEntry = journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/chat",
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: 200, fixture },
    });
    recordMisbehaviorOutcome({
      entry: journalEntry,
      summary,
      defaults,
      testId,
    });
    if (cohereReq.stream !== true) {
      await deliverJson(
        res,
        journalEntry,
        fixture,
        () =>
          empty
            ? {
                ...buildCohereTextResponse("", cohereReasoning, undefined, overrides),
                message: {
                  role: "assistant",
                  content: [],
                  tool_calls: [],
                  tool_plan: "",
                  citations: [],
                },
              }
            : buildCohereTextResponse(response.content, cohereReasoning, effReasoning, overrides),
        jsonOpts(servedPayloadLength(response, effReasoning)),
      );
    } else {
      const events = buildCohereTextStreamEvents(
        response.content,
        chunkSize,
        startContent,
        cohereReasoning,
        effReasoning,
        overrides,
      ).filter((event) => !empty || event.type === "message-start" || event.type === "message-end");
      await deliverStream(res, journalEntry, fixture, codec, events, streamTiming);
    }
    return;
  }

  // Tool call response
  if (isToolCallResponse(response)) {
    if (response.webSearches?.length) {
      logger.warn(
        "webSearches in fixture response are not supported for Cohere v2 Chat API — ignoring",
      );
    }
    const overrides = extractOverrides(response);
    const effectiveStrict = resolveRequestDecisions(
      defaults.strict,
      req.headers,
    ).reasoningSuppression;
    const effReasoning = prepared
      ? appliedReasoning
      : resolveReasoningForModel(response.reasoning, cohereReq.model, effectiveStrict, logger);
    const journalEntry = journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/chat",
      headers: flattenHeaders(req.headers),
      body: completionReq,
      response: { status: 200, fixture },
    });
    recordMisbehaviorOutcome({
      entry: journalEntry,
      summary,
      defaults,
      testId,
    });
    const functionToolCalls = requireEmittedFunctionToolCalls(response, "Cohere");
    if (cohereReq.stream !== true) {
      await deliverJson(
        res,
        journalEntry,
        fixture,
        () =>
          buildCohereToolCallResponse(
            functionToolCalls,
            logger,
            cohereReasoning,
            effReasoning,
            overrides,
          ),
        jsonOpts(servedPayloadLength(response, effReasoning)),
      );
    } else {
      const events = buildCohereToolCallStreamEvents(
        functionToolCalls,
        chunkSize,
        startContent,
        logger,
        cohereReasoning,
        effReasoning,
        overrides,
      );
      await deliverStream(res, journalEntry, fixture, codec, events, streamTiming);
    }
    return;
  }

  // Unknown response type
  const journalEntry = journal.add({
    method: req.method ?? "POST",
    path: req.url ?? "/v2/chat",
    headers: flattenHeaders(req.headers),
    body: completionReq,
    response: { status: 500, fixture },
  });
  recordMisbehaviorOutcome({ entry: journalEntry, summary, defaults, testId });
  writeErrorResponse(
    res,
    500,
    renderError("cohere", "unknown-response", {
      message: "Fixture response did not match any known type",
      type: "server_error",
    }).body,
  );
}

// ─── Cohere v2 Embed API types ────────────────────────────────────────────

interface CohereEmbedRequest {
  texts: string[];
  model: string;
  input_type?: string;
  output_dimension?: number;
  embedding_types?: string[];
  truncate?: string;
}

interface CohereEmbedResponse {
  id: string;
  texts: string[];
  embeddings: Record<string, number[][] | string[]>;
  meta: { api_version: { version: string } };
}

/**
 * Pack sign bits (1 when x > 0) MSB-first, 8 per byte, as unsigned bytes.
 * The length is ceil(n / 8); the last byte is zero-padded.
 */
function packSignBits(vector: number[]): number[] {
  const bytes = new Array<number>(Math.ceil(vector.length / 8)).fill(0);
  vector.forEach((x, i) => {
    if (x > 0) bytes[i >> 3] |= 0x80 >> (i & 7);
  });
  return bytes;
}

/**
 * Scale a vector by its largest absolute value into -127..127:
 * round(x / maxAbs * 127). A zero vector gives zeros.
 */
function quantizeInt8(vector: number[]): number[] {
  const maxAbs = vector.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
  if (maxAbs === 0) return vector.map(() => 0);
  return vector.map((x) => Math.round((x / maxAbs) * 127));
}

const INTEGER_EMBEDDING_TYPES = new Set<string>(COHERE_INTEGER_EMBEDDING_TYPES);

/**
 * Build `embeddings` with each requested key in the shape Cohere returns
 * (https://docs.cohere.com/reference/embed, `EmbedByTypeResponseEmbeddings`
 * in cohere-typescript):
 * - float: float arrays
 * - base64: one string per text, the little-endian float32 bytes base64 encoded
 * - int8: -128..127; uint8: 0..255 (int8 + 128)
 * - ubinary: packed sign bits, 0..255, length ceil(n / 8)
 * - binary: the same packed bytes as signed values, -128..127: ubinary - 128,
 *   which is each byte XOR 0x80, the offset sentence-transformers uses in
 *   quantize_embeddings (sentence_transformers/util/quantization.py)
 * The integer forms are derived from the floats, so they do not reproduce a
 * real model's calibrated quantization. Unknown extension names keep floats.
 *
 * With `passIntegers`, the integer types (int8, uint8, binary, ubinary) serve
 * the vectors unchanged. The fixture path sets it when every value is an
 * integer, so integer-only recordings (src/recorder.ts saves the first
 * array-valued type when there is no float) replay as recorded.
 *
 * `exact` (a fixture's `embeddingsByType`) wins for its integer keys: each
 * text gets that recorded vector, and the other keys follow the rules above.
 */
function encodeCohereEmbeddings(
  vectors: number[][],
  embeddingTypes: string[],
  passIntegers = false,
  exact: EmbeddingResponse["embeddingsByType"] = {},
): Record<string, number[][] | string[]> {
  const embeddings: Record<string, number[][] | string[]> = {};
  for (const t of embeddingTypes) {
    const recorded = INTEGER_EMBEDDING_TYPES.has(t) ? exact?.[t as keyof typeof exact] : undefined;
    if (Array.isArray(recorded)) {
      embeddings[t] = vectors.map(() => [...recorded]);
      continue;
    }
    if (passIntegers && INTEGER_EMBEDDING_TYPES.has(t)) {
      embeddings[t] = vectors;
      continue;
    }
    switch (t) {
      case "base64":
        embeddings[t] = vectors.map(encodeFloat32Base64);
        break;
      case "int8":
        embeddings[t] = vectors.map(quantizeInt8);
        break;
      case "uint8":
        embeddings[t] = vectors.map((v) => quantizeInt8(v).map((x) => x + 128));
        break;
      case "ubinary":
        embeddings[t] = vectors.map(packSignBits);
        break;
      case "binary":
        embeddings[t] = vectors.map((v) => packSignBits(v).map((x) => x - 128));
        break;
      default:
        embeddings[t] = vectors;
    }
  }
  return embeddings;
}

// ─── Cohere Embed handler ─────────────────────────────────────────────────

export async function handleCohereEmbed(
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

  let embedReq: CohereEmbedRequest;
  try {
    embedReq = JSON.parse(raw) as CohereEmbedRequest;
  } catch (parseErr) {
    const detail = parseErr instanceof Error ? parseErr.message : "unknown";
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/embed",
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("cohere", "validation", {
        message: `Malformed JSON body: ${detail}`,
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // Reject non-object bodies (e.g. `null`) before touching fields —
  // otherwise `embedReq.model` throws a TypeError that surfaces as a 500
  // instead of a 400.
  if (!isJsonObject(embedReq)) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/embed",
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("cohere", "validation", {
        message: "Request body must be a JSON object",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // Validate required fields
  if (!embedReq.model) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/embed",
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("cohere", "validation", {
        message: "model is required",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  if (!embedReq.texts || !Array.isArray(embedReq.texts)) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/embed",
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("cohere", "validation", {
        message: "Invalid request: texts array is required",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // Every text must be a string — a number reaches createHash().update() in
  // the no-fixture fallback and throws a TypeError (500) instead of a 400.
  if (!embedReq.texts.every((text) => typeof text === "string")) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/embed",
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("cohere", "validation", {
        message: "Invalid request: texts must be an array of strings",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // Concatenate all texts for fixture matching
  const combinedInput = embedReq.texts.join(" ");

  // Build a synthetic ChatCompletionRequest for the fixture router
  const syntheticReq: ChatCompletionRequest = {
    model: embedReq.model,
    messages: [],
    embeddingInput: combinedInput,
    _endpointType: "embedding",
    _context: getContext(req),
  };

  const testId = getTestId(req);
  const { fixture, skippedBySequenceOrTurn } = matchFixtureDiagnostic(
    fixtures,
    syntheticReq,
    journal.getFixtureMatchCountsForTest(testId),
    defaults.requestTransform,
    // Record mode proxies on a miss to capture a fresh turn (see record gate
    // below), so keep turnIndex strict to prevent an earlier-turn fixture from
    // shadowing a longer request and skipping the new turn's recording.
    recordMatchOptions(!!defaults.record, defaults.logger),
  );

  if (fixture) {
    journal.incrementFixtureMatchCount(fixture, fixtures, testId);
    logger.debug(`Fixture matched: ${JSON.stringify(fixture.match).slice(0, 120)}`);
  } else {
    logger.debug(`No fixture matched for request`);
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
        path: req.url ?? "/v2/embed",
        headers: flattenHeaders(req.headers),
        body: syntheticReq,
      },
      fixture ? "fixture" : "proxy",
      defaults.registry,
      defaults.logger,
    )
  )
    return;

  // Determine requested embedding types (default to float)
  const embeddingTypes =
    embedReq.embedding_types && embedReq.embedding_types.length > 0
      ? embedReq.embedding_types
      : ["float"];

  function rejectInvalidEmbeddingTypes(): boolean {
    if (embedReq.embedding_types == null) return false;
    const isArray = Array.isArray(embedReq.embedding_types);
    if (isArray && embedReq.embedding_types.every((type) => typeof type === "string")) return false;
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/embed",
      headers: flattenHeaders(req.headers),
      body: syntheticReq,
      response: { status: 400, fixture: fixture ?? null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("cohere", "validation", {
        message: isArray
          ? "Invalid request: embedding_types must be an array of strings"
          : "Invalid request: embedding_types must be an array",
        type: "invalid_request_error",
      }).body,
    );
    return true;
  }

  if (fixture) {
    const response = await resolveResponse(fixture, syntheticReq);

    // Error response
    if (isErrorResponse(response)) {
      const status = response.status ?? 500;
      journal.add({
        method: req.method ?? "POST",
        path: req.url ?? "/v2/embed",
        headers: flattenHeaders(req.headers),
        body: syntheticReq,
        response: { status, fixture },
      });
      writeErrorResponse(res, status, renderError("openai", "fixture", response.error).body, {
        retryAfter: response.retryAfter,
      });
      return;
    }

    // Embedding response — use the fixture's embedding for each input text
    if (isEmbeddingResponse(response)) {
      if (rejectInvalidEmbeddingTypes()) return;
      journal.add({
        method: req.method ?? "POST",
        path: req.url ?? "/v2/embed",
        headers: flattenHeaders(req.headers),
        body: syntheticReq,
        response: { status: 200, fixture },
      });
      const vectors = embedReq.texts.map(() => [...response.embedding]);
      const embeddings = encodeCohereEmbeddings(
        vectors,
        embeddingTypes,
        response.embedding.every(Number.isInteger),
        response.embeddingsByType,
      );
      const body: CohereEmbedResponse = {
        id: generateMessageId(),
        texts: embedReq.texts,
        embeddings,
        meta: { api_version: { version: "2" } },
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
      return;
    }

    // Fixture matched but response type is not compatible with embeddings
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/embed",
      headers: flattenHeaders(req.headers),
      body: syntheticReq,
      response: { status: 500, fixture },
    });
    writeErrorResponse(
      res,
      500,
      renderError("cohere", "unknown-response", {
        message:
          "Fixture response did not match any known embedding type (must have embedding or error)",
        type: "server_error",
      }).body,
    );
    return;
  }

  // No fixture match — check strict mode
  if (resolveRequestDecisions(defaults.strict, req.headers).fixtureMiss) {
    const strictMessage = strictNoMatchMessage(skippedBySequenceOrTurn);
    logger.error(
      strictNoMatchLogLine(req.method ?? "POST", req.url ?? "/v2/embed", skippedBySequenceOrTurn),
    );
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/embed",
      headers: flattenHeaders(req.headers),
      body: syntheticReq,
      response: {
        status: 503,
        fixture: null,
        ...strictOverrideField(defaults.strict, req.headers),
      },
    });
    writeErrorResponse(
      res,
      503,
      renderError("cohere", "strict-miss", {
        message: strictMessage,
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // Try record-and-replay proxy
  if (defaults.record) {
    const outcome = await proxyAndRecord(
      req,
      res,
      syntheticReq,
      "cohere",
      req.url ?? "/v2/embed",
      fixtures,
      defaults,
      raw,
    );
    if (outcome === "handled_by_hook") return;
    if (outcome !== "not_configured") {
      journal.add({
        method: req.method ?? "POST",
        path: req.url ?? "/v2/embed",
        headers: flattenHeaders(req.headers),
        body: syntheticReq,
        response: { status: res.statusCode ?? 200, fixture: null, source: "proxy" },
      });
      return;
    }
  }

  if (rejectInvalidEmbeddingTypes()) return;

  // No fixture match — generate deterministic embeddings from input texts
  logger.warn(
    `No embedding fixture matched for "${combinedInput.slice(0, 80)}" — returning deterministic fallback`,
  );
  // With policy.cohereOutputDimension "honor", only allocate documented Embed v4/v5
  // widths. Keep aimock's existing fallback by default and for omitted or unrecognized
  // values (https://docs.cohere.com/docs/cohere-embed).
  const requested = embedReq.output_dimension;
  const dimensions =
    requested !== undefined &&
    [256, 512, 768, 1024, 1536, 2048].includes(requested) &&
    resolvePolicy(defaults, req.headers).cohereOutputDimension === "honor"
      ? requested
      : 1024;
  const vectors = embedReq.texts.map((text) => generateDeterministicEmbedding(text, dimensions));
  const embeddings = encodeCohereEmbeddings(vectors, embeddingTypes);

  journal.add({
    method: req.method ?? "POST",
    path: req.url ?? "/v2/embed",
    headers: flattenHeaders(req.headers),
    body: syntheticReq,
    response: { status: 200, fixture: null },
  });

  const body: CohereEmbedResponse = {
    id: generateMessageId(),
    texts: embedReq.texts,
    embeddings,
    meta: { api_version: { version: "2" } },
  };
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}
