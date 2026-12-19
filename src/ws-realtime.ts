/**
 * WebSocket handler for OpenAI Realtime API.
 *
 * Accepts Realtime API messages (session.update, conversation.item.create,
 * response.create) over WebSocket and sends back Realtime API events as
 * individual WebSocket text frames.
 */

import { randomBytes } from "node:crypto";
import type {
  ChatCompletionRequest,
  ChatMessage,
  Fixture,
  JournalEntry,
  HandlerDefaults,
  ToolDefinition,
} from "./types.js";
import { matchFixtureDiagnostic } from "./router.js";
import {
  fixtureToolCallErrorCode,
  isFixtureToolCallError,
  journalFixtureToolCallError,
  rejectResponsesOnlyToolCalls,
  requireServedFunctionToolCalls,
  type FunctionFixtureBlock,
  generateToolCallId,
  flattenHeaders,
  isTextResponse,
  isToolCallResponse,
  isCombinedFixtureResponse,
  isTranscriptionResponse,
  isErrorResponse,
  resolveFixtureBlocks,
  resolveResponse,
  prepareOpenAIChatMisbehavior,
  resolveOpenAIChatMisbehaviorUsage,
  strictNoMatchMessage,
  strictNoMatchLogLine,
  surrogateSafeChunks,
} from "./helpers.js";
import { planMisbehavior, recordMisbehaviorOutcome, type MisbehaviorPlan } from "./misbehavior.js";
import {
  markInterrupted,
  markWsTurnStopped,
  watchWsClose,
  wsLifecycle,
  type DeliveryLifecycle,
} from "./response/lifecycle.js";
import {
  boundHoldRegistry,
  holdRegistryForWs,
  type HoldRecord,
  type StreamHoldRegistry,
} from "./response/hold.js";
import { delay, calculateDelay, calculateDelayWithJitter } from "./sse-writer.js";
import { DEFAULT_TEST_ID, type Journal } from "./journal.js";
import type { Logger } from "./logger.js";
import { resolveChaosConfig } from "./chaos.js";
import { chaosKeyFor, createJitterSource, normalizeChaosSeed } from "./chaos-random.js";
import type { WebSocketConnection } from "./ws-framing.js";
import { render as renderRealtimeUsage } from "./response/usage/codecs/realtime.js";
import { resolveRequestDecisions, strictOverrideField } from "./response/policy.js";
import { buildOpenAIError } from "./response/errors.js";

/**
 * Wire label for custom-tool-call rejections on this transport, on both the
 * `toolCalls` and the ordered `blocks` path.
 */
const REALTIME_WIRE = "OpenAI Realtime";

/** Generate a Realtime-API-style ID with underscore separator (e.g. event_xxx, item_xxx). */
function realtimeId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("base64url")}`;
}

// ─── Stream hold ────────────────────────────────────────────────────────────

/** Stream hold: the counted delta frames one text or args segment sends. */
function holdFrames(text: string, chunkSize: number): number {
  return surrogateSafeChunks(text, chunkSize).length;
}

/**
 * Stream hold: register one Realtime turn (one record per turn). Returns
 * `undefined` when the fixture has no hold or the socket has no registry.
 * An invalid programmatic `hold` throws into the connection's error event.
 * The completion frame (`response.done`, or the transcription `completed`
 * event) is not counted, so `preCompletionFrames === totalFrames`.
 */
function registerRealtimeHold(
  ws: WebSocketConnection,
  fixture: Fixture,
  lifecycle: DeliveryLifecycle,
  entry: JournalEntry,
  testId: string,
  totalFrames: number,
): HoldRecord | undefined {
  if (fixture.hold === undefined) return undefined;
  let registry: StreamHoldRegistry | undefined;
  try {
    registry = boundHoldRegistry(fixture.hold, holdRegistryForWs(ws));
  } catch (err) {
    lifecycle.dispose();
    throw err;
  }
  if (registry === undefined) return undefined;
  const record = registry.register({
    surface: "openai-realtime",
    testId,
    method: entry.method,
    path: entry.path,
    hold: fixture.hold,
    totalFrames,
    preCompletionFrames: totalFrames,
    hasCompletion: true,
    owner: registry,
    lifecycle,
    journalId: entry.id,
  });
  heldTurns.set(ws, { record, lifecycle });
  return record;
}

/** Stream hold: finish the turn's record, then dispose its lifecycle. */
function endRealtimeTurn(
  lifecycle: DeliveryLifecycle,
  record: HoldRecord | undefined,
  completed: boolean,
): void {
  record?.finish(completed ? "completed" : "interrupted", lifecycle.reason());
  lifecycle.dispose();
}

/**
 * Stream hold: the held turn a connection is running. Messages run one at a
 * time per connection, so there is at most one.
 */
const heldTurns = new WeakMap<
  WebSocketConnection,
  { record: HoldRecord; lifecycle: DeliveryLifecycle }
>();

/**
 * Stream hold: after a message is processed, end a held turn that did not
 * end itself (it threw), so its record is never left `streaming`.
 */
function endUnfinishedRealtimeTurn(ws: WebSocketConnection): void {
  const turn = heldTurns.get(ws);
  if (turn === undefined) return;
  heldTurns.delete(ws);
  endRealtimeTurn(turn.lifecycle, turn.record, false);
}

// ─── Realtime protocol types ────────────────────────────────────────────────

interface RealtimeItem {
  type: "message" | "function_call" | "function_call_output";
  id?: string;
  role?: "user" | "assistant" | "system";
  content?: Array<{ type: string; text?: string; url?: string; transcript?: string | null }>;
  name?: string;
  call_id?: string;
  arguments?: string;
  output?: string;
}

interface SessionConfig {
  model: string;
  modalities: string[];
  instructions: string;
  tools: unknown[];
  voice: string | null;
  input_audio_format: Record<string, unknown> | null;
  output_audio_format: Record<string, unknown> | null;
  input_audio_noise_reduction: { type: string } | null;
  input_audio_transcription: { model: string; language?: string; prompt?: string } | null;
  turn_detection: unknown | null;
  temperature: number;
  type: "conversation" | "realtime" | "transcription" | "translation";
  reasoning: { effort: string } | null;
}

interface RealtimeMessage {
  type: string;
  event_id?: string;
  session?: Partial<SessionConfig>;
  item?: RealtimeItem;
  response?: {
    modalities?: string[];
    instructions?: string;
    [key: string]: unknown;
  };
}

/**
 * Transcription `usage` is MODEL-DEPENDENT on the live API, so the admitted
 * models are split by the usage shape they actually report rather than kept in
 * one flat list. Verified against api.openai.com with a single 5s clip on BOTH
 * the realtime WS (`conversation.item.input_audio_transcription.completed`) and
 * HTTP (`POST /v1/audio/transcriptions`) surfaces:
 *
 *   whisper-1              → {"type":"duration","seconds":5}
 *   gpt-transcribe         → {"type":"duration","seconds":5}
 *   gpt-live-transcribe    → {"type":"duration","seconds":5}  (realtime only)
 *   gpt-4o-transcribe      → {"type":"tokens","total_tokens":66,…}
 *   gpt-4o-mini-transcribe → {"type":"tokens","total_tokens":66,…}
 *
 * Keeping the split here — instead of a second list beside the admission
 * predicate — means a newly admitted model has to declare its family, and the
 * two can never disagree about which models exist.
 */
function isDurationUsageTranscriptionModel(model: string): boolean {
  return (
    model === "whisper-1" ||
    model === "gpt-transcribe" ||
    model === "gpt-live-transcribe" ||
    model.startsWith("gpt-live-transcribe-")
  );
}

function isTokenUsageTranscriptionModel(model: string): boolean {
  return model === "gpt-4o-transcribe" || model.startsWith("gpt-4o-mini-transcribe");
}

function isLiveTranscriptionModel(model: string): boolean {
  return isDurationUsageTranscriptionModel(model) || isTokenUsageTranscriptionModel(model);
}

/**
 * The synthesized `usage` for a transcription with no fixture-supplied one.
 * aimock has no real audio to measure, so the magnitudes are zero — but the
 * DISCRIMINATOR must match the model's live family, otherwise a consumer
 * branching on `usage.type` reads `undefined` counts and fails silently.
 */
function defaultTranscriptionUsage(model: string): Record<string, unknown> {
  if (isTokenUsageTranscriptionModel(model)) {
    return {
      type: "tokens",
      total_tokens: 0,
      input_tokens: 0,
      input_token_details: { text_tokens: 0, audio_tokens: 0 },
      output_tokens: 0,
    };
  }
  return { type: "duration", seconds: 0 };
}

function normalizeAudioFormat(value: unknown): Record<string, unknown> | null {
  if (value === null) return null;
  if (typeof value === "string") return { type: value };
  if (
    value &&
    typeof value === "object" &&
    typeof (value as Record<string, unknown>).type === "string"
  ) {
    return { ...(value as Record<string, unknown>) };
  }
  return null;
}

function transcriptionModel(session: SessionConfig): string {
  return session.input_audio_transcription?.model ?? session.model;
}

/**
 * A live-transcription session is discriminated by the session TYPE, never by
 * the mere presence of `input_audio_transcription`.
 *
 * `input_audio_transcription` is the documented way to configure input
 * transcription on an ordinary realtime CONVERSATION session, so treating it as
 * the discriminator made the canonical realtime setup (`{model:"whisper-1"}`)
 * route `input_audio_buffer.commit` into the transcription path. That silently
 * corrupted the conversation: it appended a phantom `[audio]` turn and consumed
 * a fixture match, so the next `response.create` replayed the FOLLOWING turn's
 * content. The client saw a well-formed — but wrong — response.
 *
 * A transcription session is established explicitly, either by connecting with
 * `?intent=transcription` or via `transcription_session.update` (both set
 * `session.type`), which is what the OpenAI realtime API requires too.
 */
function isLiveTranscriptionSession(session: SessionConfig): boolean {
  return isLiveTranscriptionModel(transcriptionModel(session)) && session.type === "transcription";
}

function serializeSession(session: SessionConfig, sessionId?: string): Record<string, unknown> {
  // A transcription session is a DIFFERENT resource on the wire. Live GA sends:
  //   {"type":"transcription","object":"realtime.transcription_session",
  //    "id":"sess_…","expires_at":…,"audio":{"input":{…}},"include":null}
  // No model (there is no session-level model for a transcription session — the
  // model lives in audio.input.transcription), and none of the conversation-only
  // fields: modalities, instructions, tools, tool_choice, temperature,
  // max_response_output_tokens, reasoning, or audio.output.
  if (session.type === "transcription") {
    return {
      ...(sessionId ? { id: sessionId } : {}),
      object: "realtime.transcription_session",
      type: "transcription",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      audio: {
        input: {
          format: session.input_audio_format,
          noise_reduction: session.input_audio_noise_reduction,
          transcription: session.input_audio_transcription,
          turn_detection: session.turn_detection,
        },
      },
      include: null,
    };
  }
  return {
    ...(sessionId ? { id: sessionId } : {}),
    object: "realtime.session",
    model: session.model,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    modalities: session.modalities,
    instructions: session.instructions,
    tools: session.tools,
    tool_choice: "auto",
    temperature: session.temperature,
    max_response_output_tokens: "inf",
    audio: {
      input: {
        format: session.input_audio_format,
        noise_reduction: session.input_audio_noise_reduction,
        transcription: session.input_audio_transcription,
        turn_detection: session.turn_detection,
      },
      output: {
        format: session.output_audio_format,
        voice: session.voice,
      },
    },
    type:
      session.type === "conversation" || session.type === "realtime" ? "realtime" : session.type,
    reasoning: session.reasoning,
    // GA session fields the live API returns on session.created and
    // session.updated (drift-live-pr run 50535948620; declared by the official
    // SDK's RealtimeSessionCreateRequest). The pre-GA names above
    // (modalities, max_response_output_tokens) stay for existing consumers.
    output_modalities: session.modalities,
    max_output_tokens: "inf",
    tracing: null,
    truncation: "auto",
    prompt: null,
    include: null,
  };
}

// ─── Conversion helpers ─────────────────────────────────────────────────────

/** Realtime declares functions directly, rather than under Chat's `function` key. */
function realtimeToolDefinitions(tools: unknown[]): ToolDefinition[] {
  return tools.flatMap((value): ToolDefinition[] => {
    if (!value || typeof value !== "object") return [];
    const tool = value as Record<string, unknown>;
    if (tool.type !== "function" || typeof tool.name !== "string") return [];
    return [
      {
        type: "function",
        function: {
          name: tool.name,
          ...(typeof tool.description === "string" ? { description: tool.description } : {}),
          ...(tool.parameters &&
          typeof tool.parameters === "object" &&
          !Array.isArray(tool.parameters)
            ? { parameters: tool.parameters }
            : {}),
        },
      },
    ];
  });
}

export function realtimeItemsToMessages(
  items: RealtimeItem[],
  instructions?: string,
  logger?: Logger,
): ChatMessage[] {
  const messages: ChatMessage[] = [];

  if (instructions) {
    messages.push({ role: "system", content: instructions });
  }

  for (const item of items) {
    if (item.type === "message") {
      const role =
        item.role === "assistant" ? "assistant" : item.role === "system" ? "system" : "user";

      // Check if content contains multimodal input types (input_text, input_image, input_audio)
      const hasMultimodal = item.content?.some(
        (p) => p.type === "input_text" || p.type === "input_image" || p.type === "input_audio",
      );

      if (hasMultimodal && item.content) {
        // Map realtime input content types to ChatMessage content parts
        const mappedContent = item.content.map((part) => {
          if (part.type === "input_text") {
            return { type: "text" as const, text: part.text ?? "" };
          }
          if (part.type === "input_image") {
            return {
              type: "image_url" as const,
              image_url: { url: part.url ?? "" },
            };
          }
          if (part.type === "input_audio") {
            return { type: "text" as const, text: "[audio input]" };
          }
          // Pass through unknown content types as-is
          return part;
        });
        messages.push({ role, content: mappedContent });
      } else {
        // Join all text content parts (not just the first)
        const text =
          item.content
            ?.map((c) => c.text)
            .filter(Boolean)
            .join("") ?? "";
        messages.push({ role, content: text });
      }
    } else if (item.type === "function_call") {
      if (!item.name) {
        logger?.warn("Realtime function_call item missing 'name'");
      }
      messages.push({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: item.call_id ?? generateToolCallId(),
            type: "function",
            function: {
              name: item.name ?? "",
              arguments: item.arguments ?? "",
            },
          },
        ],
      });
    } else if (item.type === "function_call_output") {
      if (!item.output) {
        logger?.warn("Realtime function_call_output item missing 'output'");
      }
      messages.push({
        role: "tool",
        content: item.output ?? "",
        tool_call_id: item.call_id,
      });
    }
  }

  return messages;
}

// ─── GA -> Beta translation ─────────────────────────────────────────────────

/** GA -> Beta event name mapping */
const GA_TO_BETA_EVENT: Record<string, string> = {
  "response.output_text.delta": "response.text.delta",
  "response.output_text.done": "response.text.done",
  "response.output_audio.delta": "response.audio.delta",
  "response.output_audio.done": "response.audio.done",
  "response.output_audio_transcript.delta": "response.audio_transcript.delta",
  "response.output_audio_transcript.done": "response.audio_transcript.done",
  "conversation.item.added": "conversation.item.created",
};

/** GA -> Beta content type mapping */
const GA_TO_BETA_CONTENT_TYPE: Record<string, string> = {
  output_text: "text",
  output_audio: "audio",
};

/** Events suppressed in Beta mode (GA-only events) */
const BETA_SUPPRESSED_EVENTS = new Set(["conversation.item.done"]);

function translateGAToBeta(event: Record<string, unknown>): Record<string, unknown> | null {
  const type = event.type as string;
  if (BETA_SUPPRESSED_EVENTS.has(type)) return null;

  const translated = { ...event };
  if (GA_TO_BETA_EVENT[type]) {
    translated.type = GA_TO_BETA_EVENT[type];
  }

  // Translate content types in nested structures
  if (translated.part && typeof translated.part === "object") {
    const part = { ...(translated.part as Record<string, unknown>) };
    if (typeof part.type === "string" && GA_TO_BETA_CONTENT_TYPE[part.type]) {
      part.type = GA_TO_BETA_CONTENT_TYPE[part.type];
    }
    translated.part = part;
  }
  if (translated.content_part && typeof translated.content_part === "object") {
    const cp = { ...(translated.content_part as Record<string, unknown>) };
    if (typeof cp.type === "string" && GA_TO_BETA_CONTENT_TYPE[cp.type]) {
      cp.type = GA_TO_BETA_CONTENT_TYPE[cp.type];
    }
    translated.content_part = cp;
  }
  // Translate content arrays
  if (Array.isArray(translated.content)) {
    translated.content = (translated.content as Record<string, unknown>[]).map((c) => {
      if (typeof c.type === "string" && GA_TO_BETA_CONTENT_TYPE[c.type]) {
        return { ...c, type: GA_TO_BETA_CONTENT_TYPE[c.type] };
      }
      return c;
    });
  }
  // Translate item.content arrays (response.output_item.added/done, conversation.item.added)
  if (translated.item && typeof translated.item === "object") {
    const item = { ...(translated.item as Record<string, unknown>) };
    delete item.phase; // GA-only field
    if (Array.isArray(item.content)) {
      item.content = (item.content as Record<string, unknown>[]).map((c) => {
        if (typeof c.type === "string" && GA_TO_BETA_CONTENT_TYPE[c.type]) {
          return { ...c, type: GA_TO_BETA_CONTENT_TYPE[c.type] };
        }
        return c;
      });
    }
    translated.item = item;
  }
  // Translate response.output[].content arrays (response.done)
  if (translated.response && typeof translated.response === "object") {
    const resp = { ...(translated.response as Record<string, unknown>) };
    if (Array.isArray(resp.output)) {
      resp.output = (resp.output as Record<string, unknown>[]).map((outItem) => {
        const o = { ...(outItem as Record<string, unknown>) };
        if (Array.isArray(o.content)) {
          o.content = (o.content as Record<string, unknown>[]).map((c) =>
            typeof c.type === "string" && GA_TO_BETA_CONTENT_TYPE[c.type]
              ? { ...c, type: GA_TO_BETA_CONTENT_TYPE[c.type] }
              : c,
          );
        }
        return o;
      });
    }
    translated.response = resp;
  }

  // Flatten GA session config for Beta (session.created / session.updated)
  if (type === "session.created" || type === "session.updated") {
    if (translated.session && typeof translated.session === "object") {
      const session = { ...(translated.session as Record<string, unknown>) };
      if (session.audio && typeof session.audio === "object") {
        const audio = session.audio as Record<string, unknown>;
        const input = audio.input as Record<string, unknown> | undefined;
        const output = audio.output as Record<string, unknown> | undefined;
        session.voice = output?.voice;
        session.input_audio_format = (input?.format as Record<string, unknown> | undefined)?.type;
        session.output_audio_format = (output?.format as Record<string, unknown> | undefined)?.type;
        session.input_audio_transcription = input?.transcription;
        session.input_audio_noise_reduction = input?.noise_reduction;
        session.turn_detection = input?.turn_detection ?? null;
        delete session.audio;
      }
      delete session.type;
      delete session.reasoning;
      translated.session = session;
    }
  }

  return translated;
}

// ─── Event sending ──────────────────────────────────────────────────────────

function sendEvent(ws: WebSocketConnection, event: Record<string, unknown>, isBeta: boolean): void {
  const out = { ...event, event_id: event.event_id ?? realtimeId("event") };
  if (isBeta) {
    const translated = translateGAToBeta(out);
    if (translated === null) return; // suppressed in Beta mode
    ws.send(JSON.stringify(translated));
  } else {
    ws.send(JSON.stringify(out));
  }
}

function buildErrorRealtimeEvent(
  ws: WebSocketConnection,
  message: string,
  isBeta: boolean,
  type = "invalid_request_error",
  code?: string,
): void {
  sendEvent(ws, { type: "error", error: buildOpenAIError({ message, type, code }) }, isBeta);
}

// ─── Retired Beta shape ─────────────────────────────────────────────────────

/**
 * OpenAI's Realtime *Beta* shape ("OpenAI-Beta: realtime=v1") no longer serves.
 * Per aimock's deprecation policy (https://aimock.copilotkit.dev/deprecation-policy/)
 * a removed upstream surface is mocked as REMOVED: a client that negotiates it
 * gets the sunset rejection the real API returns, so the removal surfaces in the
 * caller's tests instead of in production.
 *
 * Wire behaviour observed firsthand against wss://api.openai.com/v1/realtime on
 * 2026-09-15 (authenticated, `OpenAI-Beta: realtime=v1`, GA control run in the
 * same session still returned session.created):
 *
 *   HTTP/1.1 101 Switching Protocols          <- the upgrade SUCCEEDS
 *   TEXT  {"type":"error","event_id":"event_…","error":{"type":"invalid_request_error",
 *          "code":"beta_api_shape_disabled","message":"The Realtime Beta API is no
 *          longer supported. Please use /v1/realtime for the GA API.","param":null,
 *          "event_id":null}}
 *   CLOSE code=4000 reason="invalid_request_error.beta_api_shape_disabled"
 *
 * No session.created is sent. Every value below is copied from that capture —
 * none of it is inferred.
 */
const BETA_SUNSET_ERROR_CODE = "beta_api_shape_disabled";
const BETA_SUNSET_MESSAGE =
  "The Realtime Beta API is no longer supported. Please use /v1/realtime for the GA API.";
const BETA_SUNSET_CLOSE_CODE = 4000;
const BETA_SUNSET_CLOSE_REASON = `invalid_request_error.${BETA_SUNSET_ERROR_CODE}`;

function rejectRetiredBetaShape(ws: WebSocketConnection, logger: Logger): void {
  logger.warn(
    `WS /v1/realtime rejected the retired Realtime Beta shape (OpenAI-Beta: realtime=v1) — ${BETA_SUNSET_MESSAGE}`,
  );
  // Sent raw, NOT through sendEvent(): this frame is the real API's own wire
  // shape and must not pass through the GA->Beta translation shim.
  ws.send(
    JSON.stringify({
      type: "error",
      event_id: realtimeId("event"),
      error: {
        type: "invalid_request_error",
        code: BETA_SUNSET_ERROR_CODE,
        message: BETA_SUNSET_MESSAGE,
        param: null,
        event_id: null,
      },
    }),
  );
  ws.close(BETA_SUNSET_CLOSE_CODE, BETA_SUNSET_CLOSE_REASON);
}

// ─── Main handler ───────────────────────────────────────────────────────────

export function handleWebSocketRealtime(
  ws: WebSocketConnection,
  fixtures: Fixture[],
  journal: Journal,
  defaults: {
    latency: number;
    chunkSize: number;
    replaySpeed?: number;
    model: string;
    misbehavior?: HandlerDefaults["misbehavior"];
    misbehaviorCounters?: HandlerDefaults["misbehaviorCounters"];
    registry?: HandlerDefaults["registry"];
    logger: Logger;
    strict?: boolean;
    requestTransform?: (req: ChatCompletionRequest) => ChatCompletionRequest;
    testId?: string;
    upgradeHeaders?: import("node:http").IncomingHttpHeaders;
    /** Server chaos scope; only its seed is read, for live transcription jitter. */
    chaos?: HandlerDefaults["chaos"];
    transcriptionIntent?: boolean;
    /** @internal Called before each message is processed (the server assigns fixture positions). */
    beforeProcessMessage?: () => void;
  },
): void {
  const { logger } = defaults;
  const sessionId = realtimeId("sess");
  watchWsClose(ws);

  const isBeta = defaults.upgradeHeaders?.["openai-beta"]
    ? String(defaults.upgradeHeaders["openai-beta"]).includes("realtime=v1")
    : false;

  // The Realtime Beta shape is RETIRED upstream. aimock mocks the sunset, not a
  // successful handshake — see rejectRetiredBetaShape.
  if (isBeta) {
    rejectRetiredBetaShape(ws, logger);
    return;
  }

  const session: SessionConfig = {
    model: defaults.model,
    modalities: ["text"],
    instructions: "",
    tools: [],
    voice: null,
    input_audio_format: null,
    output_audio_format: null,
    input_audio_noise_reduction: null,
    input_audio_transcription: null,
    turn_detection: null,
    temperature: 0.8,
    type: defaults.transcriptionIntent ? "transcription" : "conversation",
    reasoning: null,
  };

  const conversationItems: RealtimeItem[] = [];

  // Send session.created immediately on connect (GA format — shim flattens for Beta)
  sendEvent(
    ws,
    {
      type: "session.created",
      session: serializeSession(session, sessionId),
    },
    isBeta,
  );

  // Serialize message processing to prevent event interleaving
  let pending = Promise.resolve();
  ws.on("message", (raw: string) => {
    pending = pending.then(async () => {
      try {
        defaults.beforeProcessMessage?.();
        await processMessage(
          raw,
          ws,
          fixtures,
          journal,
          defaults,
          session,
          conversationItems,
          isBeta,
          sessionId,
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "Internal error";
        logger.error(`WebSocket realtime error: ${msg}`);
        try {
          buildErrorRealtimeEvent(ws, msg, isBeta, "server_error");
        } catch (sendErr) {
          defaults.logger.debug(
            `Failed to send error to client: ${sendErr instanceof Error ? sendErr.message : "unknown"}`,
          );
        }
      } finally {
        endUnfinishedRealtimeTurn(ws);
      }
    });
  });
}

async function processMessage(
  raw: string,
  ws: WebSocketConnection,
  fixtures: Fixture[],
  journal: Journal,
  defaults: {
    latency: number;
    chunkSize: number;
    replaySpeed?: number;
    model: string;
    misbehavior?: HandlerDefaults["misbehavior"];
    misbehaviorCounters?: HandlerDefaults["misbehaviorCounters"];
    registry?: HandlerDefaults["registry"];
    logger: Logger;
    strict?: boolean;
    requestTransform?: (req: ChatCompletionRequest) => ChatCompletionRequest;
    testId?: string;
    upgradeHeaders?: import("node:http").IncomingHttpHeaders;
    /** Server chaos scope; only its seed is read, for live transcription jitter. */
    chaos?: HandlerDefaults["chaos"];
    transcriptionIntent?: boolean;
  },
  session: SessionConfig,
  conversationItems: RealtimeItem[],
  isBeta: boolean,
  sessionId?: string,
): Promise<void> {
  let parsed: RealtimeMessage;
  try {
    parsed = JSON.parse(raw) as RealtimeMessage;
  } catch (parseErr) {
    const detail = parseErr instanceof Error ? parseErr.message : "unknown";
    buildErrorRealtimeEvent(
      ws,
      `Malformed JSON: ${detail}`,
      isBeta,
      "invalid_request_error",
      "invalid_json",
    );
    return;
  }

  const msgType = parsed.type;

  // ── session.update / transcription_session.update ─────────────────────
  const isTranscriptionSessionUpdate = msgType === "transcription_session.update";
  if (msgType === "session.update" || isTranscriptionSessionUpdate) {
    if (isTranscriptionSessionUpdate && !defaults.transcriptionIntent) {
      buildErrorRealtimeEvent(
        ws,
        "transcription_session.update requires a realtime connection with intent=transcription",
        isBeta,
        "invalid_request_error",
        "invalid_session_config",
      );
      return;
    }
    if (parsed.session) {
      const s = parsed.session;

      // Validate session.type value before applying any mutations
      const validTypes = new Set(["conversation", "realtime", "transcription", "translation"]);
      if ((s as Record<string, unknown>).type !== undefined) {
        if (!validTypes.has((s as Record<string, unknown>).type as string)) {
          sendEvent(
            ws,
            {
              type: "error",
              error: buildOpenAIError({
                message: `Invalid session type: ${(s as Record<string, unknown>).type}`,
                type: "invalid_request_error",
                code: "invalid_session_config",
              }),
            },
            isBeta,
          );
          return;
        }
      }

      // Capture full pre-mutation snapshot for rollback on validation failure
      const prevSession = { ...session };

      // `model` is deliberately NOT applied and NOT rejected. The session model
      // is fixed when the connection is established, and live GA silently
      // ignores the field: a probe that sent model:"gpt-realtime" on a
      // "gpt-realtime-mini" connection got a normal `session.updated` echoing
      // the ORIGINAL model with the rest of the update applied. Erroring here
      // stranded the very common client that echoes back the session object it
      // received — no `session.updated` ever arrived, so clients awaiting it
      // hung until their own timeout.

      if (isTranscriptionSessionUpdate) session.type = "transcription";

      if (s.instructions !== undefined) session.instructions = s.instructions;
      if (s.tools !== undefined) session.tools = s.tools;
      if (s.modalities !== undefined) session.modalities = s.modalities;
      if (s.temperature !== undefined) session.temperature = s.temperature;
      if ((s as Record<string, unknown>).type !== undefined)
        session.type = (s as Record<string, unknown>).type as SessionConfig["type"];
      // GA nested audio config
      if ((s as Record<string, unknown>).audio) {
        const audio = (s as Record<string, unknown>).audio as Record<string, unknown>;
        if (audio.voice !== undefined) session.voice = audio.voice as string | null;
        if (audio.input_audio_format !== undefined)
          session.input_audio_format = normalizeAudioFormat(audio.input_audio_format);
        if (audio.output_audio_format !== undefined)
          session.output_audio_format = normalizeAudioFormat(audio.output_audio_format);
        if (audio.input_audio_noise_reduction !== undefined)
          session.input_audio_noise_reduction = audio.input_audio_noise_reduction as {
            type: string;
          } | null;
        if (audio.input_audio_transcription !== undefined)
          session.input_audio_transcription = audio.input_audio_transcription as {
            model: string;
            language?: string;
            prompt?: string;
          } | null;
        // Current Realtime session shape nests input transcription under
        // session.audio.input.transcription.
        if (audio.input && typeof audio.input === "object") {
          const input = audio.input as Record<string, unknown>;
          if (input.transcription !== undefined)
            session.input_audio_transcription = input.transcription as {
              model: string;
              language?: string;
              prompt?: string;
            } | null;
          if (input.noise_reduction !== undefined)
            session.input_audio_noise_reduction = input.noise_reduction as { type: string } | null;
          if (input.turn_detection !== undefined) session.turn_detection = input.turn_detection;
          if (input.format !== undefined)
            session.input_audio_format = normalizeAudioFormat(input.format);
        }
        if (audio.output && typeof audio.output === "object") {
          const output = audio.output as Record<string, unknown>;
          if (output.voice !== undefined) session.voice = output.voice as string | null;
          if (output.format !== undefined)
            session.output_audio_format = normalizeAudioFormat(output.format);
        }
      }
      // Beta flat fields (backward compat)
      if (s.voice !== undefined) session.voice = s.voice;
      if (s.input_audio_format !== undefined)
        session.input_audio_format = normalizeAudioFormat(s.input_audio_format);
      if (s.output_audio_format !== undefined)
        session.output_audio_format = normalizeAudioFormat(s.output_audio_format);
      if (s.input_audio_noise_reduction !== undefined)
        session.input_audio_noise_reduction = s.input_audio_noise_reduction;
      if (s.input_audio_transcription !== undefined)
        session.input_audio_transcription = s.input_audio_transcription;
      // turn_detection config
      if (s.turn_detection !== undefined) session.turn_detection = s.turn_detection;
      // reasoning config
      if ((s as Record<string, unknown>).reasoning !== undefined)
        session.reasoning = (s as Record<string, unknown>).reasoning as {
          effort: string;
        } | null;

      // Validate model+type combinations (rollback on failure)
      const transcriptionModels = new Set([
        "gpt-4o-transcribe",
        "gpt-4o-mini-transcribe",
        "gpt-realtime-whisper",
        "whisper-1",
      ]);
      const translationModels = new Set([
        "gpt-4o-transcribe",
        "gpt-4o-mini-transcribe",
        "gpt-realtime-translate",
      ]);

      const candidateTranscriptionModel = transcriptionModel(session);
      if (
        session.type === "transcription" &&
        !transcriptionModels.has(candidateTranscriptionModel) &&
        !isLiveTranscriptionSession(session)
      ) {
        Object.assign(session, prevSession);
        sendEvent(
          ws,
          {
            type: "error",
            error: buildOpenAIError({
              message: `Model ${candidateTranscriptionModel} does not support session type transcription`,
              type: "invalid_request_error",
              code: "invalid_session_config",
            }),
          },
          isBeta,
        );
        return;
      }
      if (session.type === "translation" && !translationModels.has(session.model)) {
        Object.assign(session, prevSession);
        sendEvent(
          ws,
          {
            type: "error",
            error: buildOpenAIError({
              message: `Model ${s.model ?? prevSession.model} does not support session type translation`,
              type: "invalid_request_error",
              code: "invalid_session_config",
            }),
          },
          isBeta,
        );
        return;
      }
    }

    sendEvent(
      ws,
      {
        type: isTranscriptionSessionUpdate ? "transcription_session.updated" : "session.updated",
        // The live GA session.updated carries the session id (drift-live-pr run
        // 50535948620). No capture covers transcription_session.updated, so it
        // keeps its current shape.
        session: serializeSession(session, isTranscriptionSessionUpdate ? undefined : sessionId),
      },
      isBeta,
    );
    return;
  }

  // ── conversation.item.create ──────────────────────────────────────────
  if (msgType === "conversation.item.create") {
    if (!parsed.item) {
      buildErrorRealtimeEvent(
        ws,
        "Missing 'item' in conversation.item.create",
        isBeta,
        "invalid_request_error",
      );
      return;
    }
    const item = parsed.item;
    if (!item.id) {
      item.id = realtimeId("item");
    }
    const previousId =
      conversationItems.length > 0
        ? (conversationItems[conversationItems.length - 1].id ?? null)
        : null;
    conversationItems.push(item);
    sendEvent(ws, { type: "conversation.item.added", previous_item_id: previousId, item }, isBeta);
    return;
  }

  // ── response.create ───────────────────────────────────────────────────
  if (msgType === "response.create") {
    await handleResponseCreate(
      ws,
      fixtures,
      journal,
      defaults,
      session,
      conversationItems,
      isBeta,
      parsed.response,
    );
    return;
  }

  // ── input_audio_buffer.append ────────────────────────────────────────
  if (msgType === "input_audio_buffer.append") {
    // Accept silently — aimock doesn't process actual audio
    return;
  }

  // ── input_audio_buffer.commit ──────────────────────────────────────
  if (msgType === "input_audio_buffer.commit") {
    sendEvent(ws, { type: "input_audio_buffer.committed" }, isBeta);
    // In transcription/translation mode, add a placeholder user item. A plain
    // conversation session gets only the `committed` ack, even when it
    // configures `input_audio_transcription` — see isLiveTranscriptionSession.
    if (session.type === "transcription" || session.type === "translation") {
      const audioItem: RealtimeItem = {
        type: "message",
        id: realtimeId("item"),
        role: "user",
        content: [{ type: "input_audio", transcript: null }],
      };
      conversationItems.push(audioItem);
      sendEvent(
        ws,
        {
          type: "conversation.item.added",
          item: audioItem,
        },
        isBeta,
      );
      if (isLiveTranscriptionSession(session)) {
        await emitLiveTranscriptionEvents(
          ws,
          fixtures,
          journal,
          defaults,
          session,
          audioItem,
          isBeta,
        );
      }
    }
    return;
  }

  // ── input_audio_buffer.clear ───────────────────────────────────────
  if (msgType === "input_audio_buffer.clear") {
    sendEvent(ws, { type: "input_audio_buffer.cleared" }, isBeta);
    return;
  }

  // ── response.cancel ────────────────────────────────────────────────
  if (msgType === "response.cancel") {
    sendEvent(ws, { type: "response.cancelled" }, isBeta);
    return;
  }

  // Unknown message type — ignore silently (matches OpenAI behavior)
}

async function emitLiveTranscriptionEvents(
  ws: WebSocketConnection,
  fixtures: Fixture[],
  journal: Journal,
  defaults: {
    latency: number;
    chunkSize: number;
    replaySpeed?: number;
    model: string;
    logger: Logger;
    strict?: boolean;
    requestTransform?: (req: ChatCompletionRequest) => ChatCompletionRequest;
    testId?: string;
    upgradeHeaders?: import("node:http").IncomingHttpHeaders;
    /** Server chaos scope; only its seed is read, for live transcription jitter. */
    chaos?: HandlerDefaults["chaos"];
  },
  session: SessionConfig,
  audioItem: RealtimeItem,
  isBeta: boolean,
): Promise<void> {
  const realtimeContextHeader = defaults.upgradeHeaders?.["x-aimock-context"];
  const realtimeContext =
    typeof realtimeContextHeader === "string"
      ? realtimeContextHeader
      : Array.isArray(realtimeContextHeader) && realtimeContextHeader.length > 0
        ? realtimeContextHeader[0]
        : undefined;
  const request: ChatCompletionRequest = {
    model: transcriptionModel(session),
    messages: realtimeItemsToMessages([audioItem], undefined, defaults.logger),
    _endpointType: "realtime-transcription",
    _context: realtimeContext,
  };
  const testId = defaults.testId ?? DEFAULT_TEST_ID;
  const { fixture, skippedBySequenceOrTurn } = matchFixtureDiagnostic(
    fixtures,
    request,
    journal.getFixtureMatchCountsForTest(testId),
    defaults.requestTransform,
  );
  const itemId = audioItem.id ?? realtimeId("item");

  if (!fixture) {
    if (resolveRequestDecisions(defaults.strict, defaults.upgradeHeaders).fixtureMiss) {
      const strictMessage = strictNoMatchMessage(skippedBySequenceOrTurn);
      defaults.logger.error(strictNoMatchLogLine("WS", "/v1/realtime", skippedBySequenceOrTurn));
      journal.add({
        method: "WS",
        path: "/v1/realtime",
        headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
        body: request,
        response: {
          status: 503,
          fixture: null,
          ...strictOverrideField(defaults.strict, defaults.upgradeHeaders),
        },
      });
      ws.close(1008, strictMessage);
      return;
    }

    journal.add({
      method: "WS",
      path: "/v1/realtime",
      headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
      body: request,
      response: {
        status: 404,
        fixture: null,
        ...strictOverrideField(defaults.strict, defaults.upgradeHeaders),
      },
    });
    sendLiveTranscriptionFailure(
      ws,
      itemId,
      { message: "No fixture matched", type: "invalid_request_error", code: "no_fixture_match" },
      isBeta,
    );
    return;
  }
  // The match count is burned only once the response is confirmed usable for
  // this endpoint. router.ts exempts `realtime*` requests from the
  // response-shape gate, so a generic chat fixture still matches this lookup;
  // counting it here — before the shape check below — silently advanced a
  // sequenced conversation by one turn. An error fixture IS a deliberate match
  // and still counts, matching the chat path.
  const response = await resolveResponse(fixture, request);
  if (isErrorResponse(response)) {
    journal.incrementFixtureMatchCount(fixture, fixtures, testId);
    journal.add({
      method: "WS",
      path: "/v1/realtime",
      headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
      body: request,
      response: { status: response.status ?? 500, fixture },
    });
    sendLiveTranscriptionFailure(
      ws,
      itemId,
      {
        message: response.error.message,
        type: response.error.type ?? "server_error",
        ...(response.error.code !== undefined && { code: response.error.code }),
      },
      isBeta,
    );
    return;
  }
  if (!isTranscriptionResponse(response)) {
    journal.add({
      method: "WS",
      path: "/v1/realtime",
      headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
      body: request,
      response: { status: 500, fixture },
    });
    sendLiveTranscriptionFailure(
      ws,
      itemId,
      { message: "Fixture response is not a transcription type", type: "server_error" },
      isBeta,
    );
    return;
  }
  journal.incrementFixtureMatchCount(fixture, fixtures, testId);

  const transcript = response.transcription.text;
  // The synthesized usage shape is MODEL-AWARE — duration for whisper-1 /
  // gpt-transcribe / gpt-live-transcribe, a token breakdown for the
  // gpt-4o-transcribe families (see defaultTranscriptionUsage). A
  // fixture-supplied usage always wins.
  const usage = response.transcription.usage ?? defaultTranscriptionUsage(request.model);
  const journalEntry = journal.add({
    method: "WS",
    path: "/v1/realtime",
    headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
    body: request,
    response: { status: 200, fixture },
  });
  const latency = fixture.latency ?? defaults.latency;
  const chunkSize = Math.max(1, fixture.chunkSize ?? defaults.chunkSize);
  const replaySpeed = fixture.replaySpeed ?? defaults.replaySpeed;
  const lifecycle = wsLifecycle(ws, fixture);
  // A WebSocket turn passes no chaos gate, so a seeded jitter source (when a
  // seed applies) is resolved here; unseeded, jitter stays on Math.random().
  // Resolved without a logger: this turn rolls no chaos, so it must not repeat
  // the rate warnings the HTTP gates already report. The URL carries the
  // socket's testId (already resolved from X-Test-Id, else the upgrade URL's
  // ?testId=), so a socket tagged either way gets its test's seed.
  const chaosSeed = normalizeChaosSeed(
    resolveChaosConfig(
      fixture,
      defaults.chaos,
      defaults.upgradeHeaders,
      undefined,
      `/v1/realtime?testId=${encodeURIComponent(testId)}`,
    ).seed,
  );
  const jitter =
    chaosSeed === undefined
      ? undefined
      : createJitterSource(
          chaosSeed,
          chaosKeyFor({ method: "WS", path: "/v1/realtime", body: request }),
        );
  const hold = registerRealtimeHold(
    ws,
    fixture,
    lifecycle,
    journalEntry,
    testId,
    holdFrames(transcript, chunkSize),
  );
  const gate = hold?.gate;
  let chunkIndex = 0;
  for (const slice of surrogateSafeChunks(transcript, chunkSize)) {
    const chunkDelay = calculateDelayWithJitter(
      chunkIndex,
      fixture.streamingProfile,
      latency,
      fixture.recordedTimings,
      replaySpeed,
      jitter,
    );
    if (chunkDelay > 0) await delay(chunkDelay, lifecycle.signal);
    if (
      lifecycle.signal.aborted ||
      ws.isClosed ||
      (gate !== undefined && gate.mustWait() && !(await gate.wait()))
    ) {
      if (lifecycle.signal.aborted) {
        markInterrupted(journalEntry, lifecycle.reason());
        ws.destroy();
      } else {
        markWsTurnStopped(journalEntry, ws, lifecycle);
      }
      endRealtimeTurn(lifecycle, hold, false);
      return;
    }
    sendEvent(
      ws,
      {
        type: "conversation.item.input_audio_transcription.delta",
        item_id: itemId,
        content_index: 0,
        delta: slice,
      },
      isBeta,
    );
    gate?.frameWritten();
    lifecycle.tick();
    chunkIndex++;
  }
  if (
    lifecycle.signal.aborted ||
    ws.isClosed ||
    (gate !== undefined && gate.mustWait() && !(await gate.wait()))
  ) {
    markWsTurnStopped(journalEntry, ws, lifecycle);
    ws.destroy();
    endRealtimeTurn(lifecycle, hold, false);
    return;
  }
  sendEvent(
    ws,
    {
      type: "conversation.item.input_audio_transcription.completed",
      item_id: itemId,
      content_index: 0,
      transcript,
      usage,
      ...(response.transcription.languages !== undefined
        ? { languages: response.transcription.languages }
        : {}),
    },
    isBeta,
  );
  gate?.completionWritten();
  endRealtimeTurn(lifecycle, hold, true);
}

function sendLiveTranscriptionFailure(
  ws: WebSocketConnection,
  itemId: string,
  error: { message: string; type: string; code?: string },
  isBeta: boolean,
): void {
  sendEvent(
    ws,
    {
      type: "conversation.item.input_audio_transcription.failed",
      item_id: itemId,
      content_index: 0,
      error,
    },
    isBeta,
  );
}

/**
 * Run a fixture tool-call `check` before any output item is sent. A rejected
 * fixture (a custom tool call, which Realtime cannot carry, or a malformed
 * `toolCalls` entry or tool-call block) marks the journal entry as a 500 and
 * answers with a failed response — `response.created` then
 * `response.done` with `status: "failed"` and the error, including its aimock
 * `code`, in `status_details` — the same pair the error-fixture branch sends.
 * Returns undefined when the response was rejected.
 */
function checkRealtimeFixtureToolCalls<T>(
  ws: WebSocketConnection,
  journalEntry: JournalEntry,
  responseId: string,
  isBeta: boolean,
  logger: Logger,
  check: () => T,
): T | undefined {
  try {
    return journalFixtureToolCallError(journalEntry, check);
  } catch (err) {
    if (!isFixtureToolCallError(err)) throw err;
    logger.error(`WebSocket realtime error: ${err.message}`);
    sendEvent(
      ws,
      {
        type: "response.created",
        response: {
          id: responseId,
          object: "realtime.response",
          status: "failed",
          status_details: null,
          output: [],
          usage: null,
        },
      },
      isBeta,
    );
    sendEvent(
      ws,
      {
        type: "response.done",
        response: {
          id: responseId,
          object: "realtime.response",
          status: "failed",
          output: [],
          status_details: {
            type: "error",
            error: {
              message: err.message,
              type: "server_error",
              code: fixtureToolCallErrorCode(err),
            },
          },
          usage: renderRealtimeUsage({ kind: "ordinary-zero" }),
        },
      },
      isBeta,
    );
    return undefined;
  }
}

async function handleResponseCreate(
  ws: WebSocketConnection,
  fixtures: Fixture[],
  journal: Journal,
  defaults: {
    latency: number;
    chunkSize: number;
    replaySpeed?: number;
    model: string;
    misbehavior?: HandlerDefaults["misbehavior"];
    misbehaviorCounters?: HandlerDefaults["misbehaviorCounters"];
    registry?: HandlerDefaults["registry"];
    logger: Logger;
    strict?: boolean;
    requestTransform?: (req: ChatCompletionRequest) => ChatCompletionRequest;
    testId?: string;
    upgradeHeaders?: import("node:http").IncomingHttpHeaders;
  },
  session: SessionConfig,
  conversationItems: RealtimeItem[],
  isBeta: boolean,
  responseOverrides?: { instructions?: string; [key: string]: unknown },
): Promise<void> {
  const instructions = (responseOverrides?.instructions ?? session.instructions) || undefined;
  const messages = realtimeItemsToMessages(conversationItems, instructions, defaults.logger);

  const endpointTypeMap: Record<string, string> = {
    conversation: "realtime",
    transcription: "realtime-transcription",
    translation: "realtime-translation",
  };
  const endpointType = endpointTypeMap[session.type] ?? "realtime";

  const realtimeContextHeader = defaults.upgradeHeaders?.["x-aimock-context"];
  const realtimeContext =
    typeof realtimeContextHeader === "string"
      ? realtimeContextHeader
      : Array.isArray(realtimeContextHeader) && realtimeContextHeader.length > 0
        ? realtimeContextHeader[0]
        : undefined;

  const tools = realtimeToolDefinitions(
    Array.isArray(responseOverrides?.tools) ? responseOverrides.tools : session.tools,
  );
  const completionReq: ChatCompletionRequest = {
    model: session.model,
    messages,
    _endpointType: endpointType,
    ...(tools.length > 0 ? { tools } : {}),
    _context: realtimeContext,
  };

  const testId = defaults.testId ?? DEFAULT_TEST_ID;
  const { fixture, skippedBySequenceOrTurn } = matchFixtureDiagnostic(
    fixtures,
    completionReq,
    journal.getFixtureMatchCountsForTest(testId),
    defaults.requestTransform,
  );
  const responseId = realtimeId("resp");

  if (fixture) {
    journal.incrementFixtureMatchCount(fixture, fixtures, testId);
  }

  if (!fixture) {
    if (resolveRequestDecisions(defaults.strict, defaults.upgradeHeaders).fixtureMiss) {
      const strictMessage = strictNoMatchMessage(skippedBySequenceOrTurn);
      defaults.logger.error(strictNoMatchLogLine("WS", "/v1/realtime", skippedBySequenceOrTurn));
      journal.add({
        method: "WS",
        path: "/v1/realtime",
        headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
        body: completionReq,
        response: {
          status: 503,
          fixture: null,
          ...strictOverrideField(defaults.strict, defaults.upgradeHeaders),
        },
      });
      ws.close(1008, strictMessage);
      return;
    }
    journal.add({
      method: "WS",
      path: "/v1/realtime",
      headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
      body: completionReq,
      response: {
        status: 404,
        fixture: null,
        ...strictOverrideField(defaults.strict, defaults.upgradeHeaders),
      },
    });
    // Send response.created with failed status then response.done with error
    sendEvent(
      ws,
      {
        type: "response.created",
        response: {
          id: responseId,
          object: "realtime.response",
          status: "failed",
          status_details: null,
          output: [],
          usage: null,
        },
      },
      isBeta,
    );
    sendEvent(
      ws,
      {
        type: "response.done",
        response: {
          id: responseId,
          object: "realtime.response",
          status: "failed",
          output: [],
          status_details: {
            type: "error",
            error: {
              message: "No fixture matched",
              type: "invalid_request_error",
              code: "no_fixture_match",
            },
          },
          usage: renderRealtimeUsage({ kind: "ordinary-zero" }),
        },
      },
      isBeta,
    );
    return;
  }

  const response = await resolveResponse(fixture, completionReq);
  const plannerDefaults = { ...defaults, replaySpeed: defaults.replaySpeed ?? 1 };
  let misbehavior = planMisbehavior({
    wire: "openai-realtime",
    emitsToolCallIds: true,
    fixture,
    response,
    request: completionReq,
    stream: true,
    defaults: plannerDefaults,
    rawHeaders: defaults.upgradeHeaders ?? {},
    // The server already resolved both header and query-string session scopes.
    url: `/v1/realtime?testId=${encodeURIComponent(testId)}`,
  });
  if (misbehavior.kind === "applied") {
    misbehavior = prepareOpenAIChatMisbehavior(misbehavior);
  }
  const addResponseEntry = (status: number) => {
    const entry = journal.add({
      method: "WS",
      path: "/v1/realtime",
      headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
      body: completionReq,
      response: { status, fixture },
    });
    recordMisbehaviorOutcome({
      entry,
      summary: misbehavior.summary,
      defaults: plannerDefaults,
      testId,
    });
    return entry;
  };
  if (misbehavior.kind === "error") {
    addResponseEntry(misbehavior.status);
    if (!misbehavior.summary?.evaluations.length) {
      defaults.logger.error(`[misbehavior] ${misbehavior.message} (testId=${testId})`);
    }
    buildErrorRealtimeEvent(
      ws,
      misbehavior.message,
      isBeta,
      "invalid_request_error",
      misbehavior.code,
    );
    return;
  }
  const latency = fixture.latency ?? defaults.latency;
  const chunkSize = Math.max(1, fixture.chunkSize ?? defaults.chunkSize);

  if (misbehavior.kind === "applied") {
    const prepared = misbehavior.response;
    const combined = isCombinedFixtureResponse(prepared);
    // Journal first so a fixture tool-call error gets the same coded failed
    // response as the non-misbehavior paths below. (The planner never applies
    // a fault to a custom-call fixture on this wire.)
    const journalEntry = addResponseEntry(200);
    const blocks: FunctionFixtureBlock[] | undefined = checkRealtimeFixtureToolCalls(
      ws,
      journalEntry,
      responseId,
      isBeta,
      defaults.logger,
      () =>
        combined && prepared.blocks?.length
          ? resolveFixtureBlocks(prepared.blocks)
          : [
              ...((isTextResponse(prepared) || combined) && prepared.content
                ? [{ type: "text" as const, text: prepared.content }]
                : []),
              ...(isToolCallResponse(prepared) || combined
                ? (prepared.toolCalls ?? []).map((call) => ({ type: "toolCall" as const, ...call }))
                : []),
            ],
    );
    if (!blocks) return;
    const usage = resolveOpenAIChatMisbehaviorUsage(misbehavior, completionReq, false);
    await streamRealtimeBlocks(
      ws,
      blocks,
      responseId,
      fixture,
      defaults,
      latency,
      chunkSize,
      isBeta,
      conversationItems,
      journalEntry,
      {
        stop: misbehavior.stop,
        usage: renderRealtimeUsage({ kind: "applied-misbehavior", usage }),
      },
    );
    return;
  }

  // ── Error fixture ───────────────────────────────────────────────────
  if (isErrorResponse(response)) {
    const status = response.status ?? 500;
    addResponseEntry(status);
    sendEvent(
      ws,
      {
        type: "response.created",
        response: {
          id: responseId,
          object: "realtime.response",
          status: "failed",
          status_details: null,
          output: [],
          usage: null,
        },
      },
      isBeta,
    );
    sendEvent(
      ws,
      {
        type: "response.done",
        response: {
          id: responseId,
          object: "realtime.response",
          status: "failed",
          output: [],
          status_details: {
            type: "error",
            error: {
              message: response.error.message,
              type: response.error.type,
              code: response.error.code,
            },
          },
          usage: renderRealtimeUsage({ kind: "ordinary-zero" }),
        },
      },
      isBeta,
    );
    return;
  }

  // ── Content + tool calls response ──────────────────────────────────
  if (isCombinedFixtureResponse(response)) {
    const journalEntry = addResponseEntry(200);

    // ── Ordered blocks path (#274) ──────────────────────────────────
    // When the fixture supplies an ordered `blocks` array, stream the items in
    // array order so a blocks-only fixture (no `content`/`toolCalls`) never
    // emits an empty payload, and a combined `{content,toolCalls,blocks}`
    // fixture preserves block ordering vs the HTTP path. Unlike OpenAI
    // chat-completions (separate, non-positional content/tool channels), the
    // Realtime WS protocol sequences output items on the wire with explicit
    // `output_index`, so block order — including tool-before-text — IS
    // observable to a client and is honored here.
    if (response.blocks && response.blocks.length > 0) {
      const blocks = response.blocks;
      const resolvedBlocks = checkRealtimeFixtureToolCalls(
        ws,
        journalEntry,
        responseId,
        isBeta,
        defaults.logger,
        () => {
          rejectResponsesOnlyToolCalls(response, REALTIME_WIRE);
          return resolveFixtureBlocks(blocks);
        },
      );
      if (!resolvedBlocks) return;
      await streamRealtimeBlocks(
        ws,
        resolvedBlocks,
        responseId,
        fixture,
        defaults,
        latency,
        chunkSize,
        isBeta,
        conversationItems,
        journalEntry,
      );
      return;
    }

    const functionToolCalls = checkRealtimeFixtureToolCalls(
      ws,
      journalEntry,
      responseId,
      isBeta,
      defaults.logger,
      () => requireServedFunctionToolCalls(response, REALTIME_WIRE),
    );
    if (!functionToolCalls) return;

    // response.created
    sendEvent(
      ws,
      {
        type: "response.created",
        response: {
          id: responseId,
          object: "realtime.response",
          status: "in_progress",
          status_details: null,
          output: [],
          usage: null,
        },
      },
      isBeta,
    );

    const lifecycle = wsLifecycle(ws, fixture);
    const hold = registerRealtimeHold(
      ws,
      fixture,
      lifecycle,
      journalEntry,
      testId,
      functionToolCalls.reduce(
        (sum, tc) => sum + holdFrames(tc.arguments, chunkSize),
        holdFrames(response.content ?? "", chunkSize),
      ),
    );
    const gate = hold?.gate;
    let interrupted = false;
    const allOutputItems: unknown[] = [];

    // ── Text content part ──────────────────────────────────────────
    const textItemId = realtimeId("item");
    const contentIndex = 0;
    const textOutputIndex = 0;

    const textOutputItem = {
      id: textItemId,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: response.content }],
    };

    // Determine phase: text is "commentary" when tool calls are also present
    const hasToolCalls = response.toolCalls && response.toolCalls.length > 0;
    const textPhase = hasToolCalls ? "commentary" : "final_answer";

    // response.output_item.added (text)
    sendEvent(
      ws,
      {
        type: "response.output_item.added",
        response_id: responseId,
        output_index: textOutputIndex,
        item: {
          id: textItemId,
          type: "message",
          role: "assistant",
          status: "in_progress",
          content: [],
          phase: textPhase,
        },
      },
      isBeta,
    );

    // response.content_part.added
    sendEvent(
      ws,
      {
        type: "response.content_part.added",
        response_id: responseId,
        item_id: textItemId,
        output_index: textOutputIndex,
        content_index: contentIndex,
        part: { type: "output_text", text: "" },
      },
      isBeta,
    );

    // response.output_text.delta (chunked) — GA name
    const content = response.content ?? "";
    const replaySpeed = fixture.replaySpeed ?? defaults.replaySpeed;
    const { recordedTimings } = fixture;
    let eventIndex = 0;
    for (const chunk of surrogateSafeChunks(content, chunkSize)) {
      if (ws.isClosed) break;
      const chunkDelay = calculateDelay(
        eventIndex,
        undefined,
        latency,
        recordedTimings,
        replaySpeed,
      );
      if (chunkDelay > 0) await delay(chunkDelay, lifecycle.signal);
      if (lifecycle.signal.aborted) {
        interrupted = true;
        break;
      }
      if (ws.isClosed) break;
      if (gate !== undefined && gate.mustWait() && !(await gate.wait())) {
        interrupted = true;
        break;
      }
      try {
        sendEvent(
          ws,
          {
            type: "response.output_text.delta",
            response_id: responseId,
            item_id: textItemId,
            output_index: textOutputIndex,
            content_index: contentIndex,
            delta: chunk,
          },
          isBeta,
        );
      } catch (err) {
        defaults.logger.debug("[ws-realtime] send failed during text streaming, closing", err);
        break;
      }
      eventIndex++;
      gate?.frameWritten();
      lifecycle.tick();
      if (lifecycle.signal.aborted) {
        interrupted = true;
        break;
      }
    }

    if (interrupted) {
      ws.destroy();
      markInterrupted(journalEntry, lifecycle.reason());
      endRealtimeTurn(lifecycle, hold, false);
      return;
    }

    if (ws.isClosed) {
      markWsTurnStopped(journalEntry, ws, lifecycle);
      endRealtimeTurn(lifecycle, hold, false);
      return;
    }

    // response.output_text.done
    sendEvent(
      ws,
      {
        type: "response.output_text.done",
        response_id: responseId,
        item_id: textItemId,
        output_index: textOutputIndex,
        content_index: contentIndex,
        text: content,
      },
      isBeta,
    );

    if (ws.isClosed) {
      markWsTurnStopped(journalEntry, ws, lifecycle);
      endRealtimeTurn(lifecycle, hold, false);
      return;
    }

    // response.content_part.done
    sendEvent(
      ws,
      {
        type: "response.content_part.done",
        response_id: responseId,
        item_id: textItemId,
        output_index: textOutputIndex,
        content_index: contentIndex,
        part: { type: "output_text", text: content },
      },
      isBeta,
    );

    if (ws.isClosed) {
      markWsTurnStopped(journalEntry, ws, lifecycle);
      endRealtimeTurn(lifecycle, hold, false);
      return;
    }

    // response.output_item.done (text)
    sendEvent(
      ws,
      {
        type: "response.output_item.done",
        response_id: responseId,
        output_index: textOutputIndex,
        item: { ...textOutputItem, phase: textPhase },
      },
      isBeta,
    );

    // conversation.item.done (text message)
    sendEvent(
      ws,
      {
        type: "conversation.item.done",
        item: {
          id: textItemId,
          object: "realtime.item",
          type: "message",
          role: "assistant",
          status: "completed",
          content: textOutputItem.content,
        },
      },
      isBeta,
    );

    if (ws.isClosed) {
      markWsTurnStopped(journalEntry, ws, lifecycle);
      endRealtimeTurn(lifecycle, hold, false);
      return;
    }

    allOutputItems.push(textOutputItem);

    // ── Tool call parts ────────────────────────────────────────────
    const toolCalls = functionToolCalls;
    for (let tcIdx = 0; tcIdx < toolCalls.length; tcIdx++) {
      const tc = toolCalls[tcIdx];
      const callId = tc.id ?? generateToolCallId();
      const itemId = realtimeId("item");
      const outputIndex = tcIdx + 1; // offset by 1 for the text item

      const toolOutputItem = {
        id: itemId,
        type: "function_call",
        status: "completed",
        call_id: callId,
        name: tc.name,
        arguments: tc.arguments,
      };

      // response.output_item.added
      sendEvent(
        ws,
        {
          type: "response.output_item.added",
          response_id: responseId,
          output_index: outputIndex,
          item: {
            id: itemId,
            type: "function_call",
            status: "in_progress",
            call_id: callId,
            name: tc.name,
            arguments: "",
            phase: "final_answer",
          },
        },
        isBeta,
      );

      // response.function_call_arguments.delta (chunked)
      // Continue eventIndex from content chunks to avoid re-triggering TTFT
      const args = tc.arguments;
      for (const chunk of surrogateSafeChunks(args, chunkSize)) {
        if (ws.isClosed) break;
        const chunkDelay = calculateDelay(
          eventIndex,
          undefined,
          latency,
          recordedTimings,
          replaySpeed,
        );
        if (chunkDelay > 0) await delay(chunkDelay, lifecycle.signal);
        if (lifecycle.signal.aborted) {
          interrupted = true;
          break;
        }
        if (ws.isClosed) break;
        if (gate !== undefined && gate.mustWait() && !(await gate.wait())) {
          interrupted = true;
          break;
        }
        try {
          sendEvent(
            ws,
            {
              type: "response.function_call_arguments.delta",
              response_id: responseId,
              item_id: itemId,
              output_index: outputIndex,
              call_id: callId,
              delta: chunk,
            },
            isBeta,
          );
        } catch (err) {
          defaults.logger.debug(
            "[ws-realtime] send failed during tool call streaming, closing",
            err,
          );
          break;
        }
        eventIndex++;
        gate?.frameWritten();
        lifecycle.tick();
        if (lifecycle.signal.aborted) {
          interrupted = true;
          break;
        }
      }

      if (interrupted) break;

      if (ws.isClosed) break;

      // response.function_call_arguments.done
      sendEvent(
        ws,
        {
          type: "response.function_call_arguments.done",
          response_id: responseId,
          item_id: itemId,
          output_index: outputIndex,
          call_id: callId,
          name: tc.name,
          arguments: args,
        },
        isBeta,
      );

      if (ws.isClosed) break;

      // response.output_item.done
      sendEvent(
        ws,
        {
          type: "response.output_item.done",
          response_id: responseId,
          output_index: outputIndex,
          item: { ...toolOutputItem, phase: "final_answer" },
        },
        isBeta,
      );

      // conversation.item.done (tool call)
      sendEvent(
        ws,
        {
          type: "conversation.item.done",
          item: {
            id: itemId,
            object: "realtime.item",
            type: "function_call",
            status: "completed",
            call_id: callId,
            name: tc.name,
            arguments: args,
          },
        },
        isBeta,
      );

      if (ws.isClosed) break;

      allOutputItems.push(toolOutputItem);
    }

    // Stream hold: the clamp, before response.done.
    if (
      !interrupted &&
      !ws.isClosed &&
      gate !== undefined &&
      gate.mustWait() &&
      !(await gate.wait())
    ) {
      interrupted = true;
    }

    if (interrupted) {
      ws.destroy();
      markInterrupted(journalEntry, lifecycle.reason());
      endRealtimeTurn(lifecycle, hold, false);
      return;
    }

    if (ws.isClosed) {
      markWsTurnStopped(journalEntry, ws, lifecycle);
      endRealtimeTurn(lifecycle, hold, false);
      return;
    }

    // response.done
    sendEvent(
      ws,
      {
        type: "response.done",
        response: {
          id: responseId,
          object: "realtime.response",
          status: "completed",
          output: allOutputItems,
          usage: renderRealtimeUsage({ kind: "ordinary-zero" }),
        },
      },
      isBeta,
    );
    gate?.completionWritten();
    endRealtimeTurn(lifecycle, hold, true);

    // Accumulate into conversation for multi-turn
    conversationItems.push({
      type: "message",
      id: textItemId,
      role: "assistant",
      content: [{ type: "text", text: content }],
    });
    for (const item of allOutputItems.slice(1)) {
      conversationItems.push(item as RealtimeItem);
    }
    return;
  }

  // ── Text response ───────────────────────────────────────────────────
  if (isTextResponse(response)) {
    const journalEntry = addResponseEntry(200);

    const itemId = realtimeId("item");
    const contentIndex = 0;
    const outputIndex = 0;

    const outputItem = {
      id: itemId,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: response.content }],
    };

    // response.created
    sendEvent(
      ws,
      {
        type: "response.created",
        response: {
          id: responseId,
          object: "realtime.response",
          status: "in_progress",
          status_details: null,
          output: [],
          usage: null,
        },
      },
      isBeta,
    );

    // response.output_item.added
    sendEvent(
      ws,
      {
        type: "response.output_item.added",
        response_id: responseId,
        output_index: outputIndex,
        item: {
          id: itemId,
          type: "message",
          role: "assistant",
          status: "in_progress",
          content: [],
          phase: "final_answer",
        },
      },
      isBeta,
    );

    // response.content_part.added
    sendEvent(
      ws,
      {
        type: "response.content_part.added",
        response_id: responseId,
        item_id: itemId,
        output_index: outputIndex,
        content_index: contentIndex,
        part: { type: "output_text", text: "" },
      },
      isBeta,
    );

    // response.output_text.delta (chunked) — GA name
    const content = response.content ?? "";
    const replaySpeed = fixture.replaySpeed ?? defaults.replaySpeed;
    const { recordedTimings } = fixture;
    const lifecycle = wsLifecycle(ws, fixture);
    const hold = registerRealtimeHold(
      ws,
      fixture,
      lifecycle,
      journalEntry,
      testId,
      holdFrames(content, chunkSize),
    );
    const gate = hold?.gate;
    let interrupted = false;
    let eventIndex = 0;

    for (const chunk of surrogateSafeChunks(content, chunkSize)) {
      if (ws.isClosed) break;
      const chunkDelay = calculateDelay(
        eventIndex,
        undefined,
        latency,
        recordedTimings,
        replaySpeed,
      );
      if (chunkDelay > 0) await delay(chunkDelay, lifecycle.signal);
      if (lifecycle.signal.aborted) {
        interrupted = true;
        break;
      }
      if (ws.isClosed) break;
      if (gate !== undefined && gate.mustWait() && !(await gate.wait())) {
        interrupted = true;
        break;
      }
      try {
        sendEvent(
          ws,
          {
            type: "response.output_text.delta",
            response_id: responseId,
            item_id: itemId,
            output_index: outputIndex,
            content_index: contentIndex,
            delta: chunk,
          },
          isBeta,
        );
      } catch (err) {
        defaults.logger.debug("[ws-realtime] send failed during text streaming, closing", err);
        break;
      }
      eventIndex++;
      gate?.frameWritten();
      lifecycle.tick();
      if (lifecycle.signal.aborted) {
        interrupted = true;
        break;
      }
    }

    if (interrupted) {
      ws.destroy();
      markInterrupted(journalEntry, lifecycle.reason());
      endRealtimeTurn(lifecycle, hold, false);
      return;
    }

    if (ws.isClosed) {
      markWsTurnStopped(journalEntry, ws, lifecycle);
      endRealtimeTurn(lifecycle, hold, false);
      return;
    }

    // response.output_text.done
    sendEvent(
      ws,
      {
        type: "response.output_text.done",
        response_id: responseId,
        item_id: itemId,
        output_index: outputIndex,
        content_index: contentIndex,
        text: content,
      },
      isBeta,
    );

    // response.content_part.done
    sendEvent(
      ws,
      {
        type: "response.content_part.done",
        response_id: responseId,
        item_id: itemId,
        output_index: outputIndex,
        content_index: contentIndex,
        part: { type: "output_text", text: content },
      },
      isBeta,
    );

    // response.output_item.done
    sendEvent(
      ws,
      {
        type: "response.output_item.done",
        response_id: responseId,
        output_index: outputIndex,
        item: { ...outputItem, phase: "final_answer" },
      },
      isBeta,
    );

    // conversation.item.done (text message)
    sendEvent(
      ws,
      {
        type: "conversation.item.done",
        item: {
          id: itemId,
          object: "realtime.item",
          type: "message",
          role: "assistant",
          status: "completed",
          content: outputItem.content,
        },
      },
      isBeta,
    );

    // Stream hold: the clamp, before response.done.
    if (gate !== undefined && gate.mustWait() && !(await gate.wait())) {
      ws.destroy();
      markInterrupted(journalEntry, lifecycle.reason());
      endRealtimeTurn(lifecycle, hold, false);
      return;
    }

    // response.done
    sendEvent(
      ws,
      {
        type: "response.done",
        response: {
          id: responseId,
          object: "realtime.response",
          status: "completed",
          output: [outputItem],
          usage: renderRealtimeUsage({ kind: "ordinary-zero" }),
        },
      },
      isBeta,
    );
    gate?.completionWritten();
    endRealtimeTurn(lifecycle, hold, true);

    // Accumulate assistant response into conversation for multi-turn
    conversationItems.push({
      type: "message",
      id: itemId,
      role: "assistant",
      content: [{ type: "text", text: content }],
    });
    return;
  }

  // ── Tool call response ──────────────────────────────────────────────
  if (isToolCallResponse(response)) {
    const journalEntry = addResponseEntry(200);
    const toolCalls = checkRealtimeFixtureToolCalls(
      ws,
      journalEntry,
      responseId,
      isBeta,
      defaults.logger,
      () => requireServedFunctionToolCalls(response, REALTIME_WIRE),
    );
    if (!toolCalls) return;

    // response.created
    sendEvent(
      ws,
      {
        type: "response.created",
        response: {
          id: responseId,
          object: "realtime.response",
          status: "in_progress",
          status_details: null,
          output: [],
          usage: null,
        },
      },
      isBeta,
    );

    const outputItems: unknown[] = [];
    const lifecycle = wsLifecycle(ws, fixture);
    const hold = registerRealtimeHold(
      ws,
      fixture,
      lifecycle,
      journalEntry,
      testId,
      toolCalls.reduce((sum, tc) => sum + holdFrames(tc.arguments, chunkSize), 0),
    );
    const gate = hold?.gate;
    const replaySpeed = fixture.replaySpeed ?? defaults.replaySpeed;
    const { recordedTimings } = fixture;
    let interrupted = false;
    let eventIndex = 0;

    for (let tcIdx = 0; tcIdx < toolCalls.length; tcIdx++) {
      const tc = toolCalls[tcIdx];
      const callId = tc.id ?? generateToolCallId();
      const itemId = realtimeId("item");

      const outputItem = {
        id: itemId,
        type: "function_call",
        status: "completed",
        call_id: callId,
        name: tc.name,
        arguments: tc.arguments,
      };

      // response.output_item.added
      sendEvent(
        ws,
        {
          type: "response.output_item.added",
          response_id: responseId,
          output_index: tcIdx,
          item: {
            id: itemId,
            type: "function_call",
            status: "in_progress",
            call_id: callId,
            name: tc.name,
            arguments: "",
            phase: "final_answer",
          },
        },
        isBeta,
      );

      // response.function_call_arguments.delta (chunked)
      // eventIndex is continuous across all tool calls to avoid re-triggering TTFT
      const args = tc.arguments;
      for (const chunk of surrogateSafeChunks(args, chunkSize)) {
        if (ws.isClosed) break;
        const chunkDelay = calculateDelay(
          eventIndex,
          undefined,
          latency,
          recordedTimings,
          replaySpeed,
        );
        if (chunkDelay > 0) await delay(chunkDelay, lifecycle.signal);
        if (lifecycle.signal.aborted) {
          interrupted = true;
          break;
        }
        if (ws.isClosed) break;
        if (gate !== undefined && gate.mustWait() && !(await gate.wait())) {
          interrupted = true;
          break;
        }
        try {
          sendEvent(
            ws,
            {
              type: "response.function_call_arguments.delta",
              response_id: responseId,
              item_id: itemId,
              output_index: tcIdx,
              call_id: callId,
              delta: chunk,
            },
            isBeta,
          );
        } catch (err) {
          defaults.logger.debug(
            "[ws-realtime] send failed during tool call streaming, closing",
            err,
          );
          break;
        }
        eventIndex++;
        gate?.frameWritten();
        lifecycle.tick();
        if (lifecycle.signal.aborted) {
          interrupted = true;
          break;
        }
      }

      if (interrupted) break;

      if (ws.isClosed) break;

      // response.function_call_arguments.done
      sendEvent(
        ws,
        {
          type: "response.function_call_arguments.done",
          response_id: responseId,
          item_id: itemId,
          output_index: tcIdx,
          call_id: callId,
          name: tc.name,
          arguments: args,
        },
        isBeta,
      );

      // response.output_item.done
      sendEvent(
        ws,
        {
          type: "response.output_item.done",
          response_id: responseId,
          output_index: tcIdx,
          item: { ...outputItem, phase: "final_answer" },
        },
        isBeta,
      );

      // conversation.item.done (tool call)
      sendEvent(
        ws,
        {
          type: "conversation.item.done",
          item: {
            id: itemId,
            object: "realtime.item",
            type: "function_call",
            status: "completed",
            call_id: callId,
            name: tc.name,
            arguments: args,
          },
        },
        isBeta,
      );

      outputItems.push(outputItem);
    }

    // Stream hold: the clamp, before response.done.
    if (
      !interrupted &&
      !ws.isClosed &&
      gate !== undefined &&
      gate.mustWait() &&
      !(await gate.wait())
    ) {
      interrupted = true;
    }

    if (interrupted) {
      ws.destroy();
      markInterrupted(journalEntry, lifecycle.reason());
      endRealtimeTurn(lifecycle, hold, false);
      return;
    }

    if (ws.isClosed) {
      markWsTurnStopped(journalEntry, ws, lifecycle);
      endRealtimeTurn(lifecycle, hold, false);
      return;
    }

    // response.done
    sendEvent(
      ws,
      {
        type: "response.done",
        response: {
          id: responseId,
          object: "realtime.response",
          status: "completed",
          output: outputItems,
          usage: renderRealtimeUsage({ kind: "ordinary-zero" }),
        },
      },
      isBeta,
    );
    gate?.completionWritten();
    endRealtimeTurn(lifecycle, hold, true);

    // Accumulate assistant tool calls into conversation for multi-turn
    // Reuse outputItems (which already have the correct call_id) to avoid generating divergent IDs
    for (const item of outputItems) {
      conversationItems.push(item as RealtimeItem);
    }
    return;
  }

  // Unknown response type
  addResponseEntry(500);
  buildErrorRealtimeEvent(
    ws,
    "Fixture response did not match any known type",
    isBeta,
    "server_error",
  );
}

/**
 * Stream a content+toolCalls fixture's ordered `blocks` over the Realtime WS
 * surface (#274). Each block becomes its own output item, sequenced on the wire
 * with an incrementing `output_index` so a client observes the blocks in array
 * order (text and tool-call items can interleave in any order, unlike the
 * separate channels of chat-completions). Emits the same per-item event shapes
 * as the legacy text/tool branches; a blocks-only fixture therefore never
 * produces an empty payload.
 */
async function streamRealtimeBlocks(
  ws: WebSocketConnection,
  blocks: FunctionFixtureBlock[],
  responseId: string,
  fixture: Fixture,
  defaults: {
    latency: number;
    chunkSize: number;
    replaySpeed?: number;
    logger: Logger;
    testId?: string;
  },
  latency: number,
  chunkSize: number,
  isBeta: boolean,
  conversationItems: RealtimeItem[],
  journalEntry: JournalEntry,
  fault?: {
    stop: MisbehaviorPlan["stop"];
    usage: { input_tokens: number; output_tokens: number; total_tokens: number };
  },
): Promise<void> {
  // response.created
  sendEvent(
    ws,
    {
      type: "response.created",
      response: {
        id: responseId,
        object: "realtime.response",
        status: "in_progress",
        status_details: null,
        output: [],
        usage: null,
      },
    },
    isBeta,
  );

  const lifecycle = wsLifecycle(ws, fixture);
  const hold = registerRealtimeHold(
    ws,
    fixture,
    lifecycle,
    journalEntry,
    defaults.testId ?? DEFAULT_TEST_ID,
    blocks.reduce(
      (sum, b) => sum + holdFrames(b.type === "text" ? b.text : b.arguments, chunkSize),
      0,
    ),
  );
  const gate = hold?.gate;
  let interrupted = false;
  const allOutputItems: unknown[] = [];
  const replaySpeed = fixture.replaySpeed ?? defaults.replaySpeed;
  const { recordedTimings } = fixture;
  let eventIndex = 0;

  // A text block following a tool-call block (or any tool present in the array)
  // is "commentary"; a lone text block is the "final_answer".
  const hasToolCalls = blocks.some((b) => b.type === "toolCall");

  for (let outputIndex = 0; outputIndex < blocks.length; outputIndex++) {
    if (ws.isClosed || interrupted) break;
    const block = blocks[outputIndex];

    if (block.type === "text") {
      const textItemId = realtimeId("item");
      const contentIndex = 0;
      const textPhase = hasToolCalls ? "commentary" : "final_answer";
      const text = block.text;

      const textOutputItem = {
        id: textItemId,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text }],
      };

      sendEvent(
        ws,
        {
          type: "response.output_item.added",
          response_id: responseId,
          output_index: outputIndex,
          item: {
            id: textItemId,
            type: "message",
            role: "assistant",
            status: "in_progress",
            content: [],
            phase: textPhase,
          },
        },
        isBeta,
      );

      sendEvent(
        ws,
        {
          type: "response.content_part.added",
          response_id: responseId,
          item_id: textItemId,
          output_index: outputIndex,
          content_index: contentIndex,
          part: { type: "output_text", text: "" },
        },
        isBeta,
      );

      for (const chunk of surrogateSafeChunks(text, chunkSize)) {
        if (ws.isClosed) break;
        const chunkDelay = calculateDelay(
          eventIndex,
          undefined,
          latency,
          recordedTimings,
          replaySpeed,
        );
        if (chunkDelay > 0) await delay(chunkDelay, lifecycle.signal);
        if (lifecycle.signal.aborted) {
          interrupted = true;
          break;
        }
        if (ws.isClosed) break;
        if (gate !== undefined && gate.mustWait() && !(await gate.wait())) {
          interrupted = true;
          break;
        }
        try {
          sendEvent(
            ws,
            {
              type: "response.output_text.delta",
              response_id: responseId,
              item_id: textItemId,
              output_index: outputIndex,
              content_index: contentIndex,
              delta: chunk,
            },
            isBeta,
          );
        } catch (err) {
          defaults.logger.debug(
            "[ws-realtime] send failed during block text streaming, closing",
            err,
          );
          break;
        }
        eventIndex++;
        gate?.frameWritten();
        lifecycle.tick();
        if (lifecycle.signal.aborted) {
          interrupted = true;
          break;
        }
      }

      if (interrupted || ws.isClosed) break;

      sendEvent(
        ws,
        {
          type: "response.output_text.done",
          response_id: responseId,
          item_id: textItemId,
          output_index: outputIndex,
          content_index: contentIndex,
          text,
        },
        isBeta,
      );

      if (ws.isClosed) break;

      sendEvent(
        ws,
        {
          type: "response.content_part.done",
          response_id: responseId,
          item_id: textItemId,
          output_index: outputIndex,
          content_index: contentIndex,
          part: { type: "output_text", text },
        },
        isBeta,
      );

      if (ws.isClosed) break;

      sendEvent(
        ws,
        {
          type: "response.output_item.done",
          response_id: responseId,
          output_index: outputIndex,
          item: { ...textOutputItem, phase: textPhase },
        },
        isBeta,
      );

      sendEvent(
        ws,
        {
          type: "conversation.item.done",
          item: {
            id: textItemId,
            object: "realtime.item",
            type: "message",
            role: "assistant",
            status: "completed",
            content: textOutputItem.content,
          },
        },
        isBeta,
      );

      if (ws.isClosed) break;
      allOutputItems.push(textOutputItem);
    } else {
      const callId = block.id ?? generateToolCallId();
      const itemId = realtimeId("item");
      const args = block.arguments;
      const itemStatus =
        fault?.stop === "length" && outputIndex === blocks.length - 1 ? "incomplete" : "completed";

      const toolOutputItem = {
        id: itemId,
        type: "function_call",
        status: itemStatus,
        call_id: callId,
        name: block.name,
        arguments: args,
      };

      sendEvent(
        ws,
        {
          type: "response.output_item.added",
          response_id: responseId,
          output_index: outputIndex,
          item: {
            id: itemId,
            type: "function_call",
            status: "in_progress",
            call_id: callId,
            name: block.name,
            arguments: "",
            phase: "final_answer",
          },
        },
        isBeta,
      );

      for (const chunk of surrogateSafeChunks(args, chunkSize)) {
        if (ws.isClosed) break;
        const chunkDelay = calculateDelay(
          eventIndex,
          undefined,
          latency,
          recordedTimings,
          replaySpeed,
        );
        if (chunkDelay > 0) await delay(chunkDelay, lifecycle.signal);
        if (lifecycle.signal.aborted) {
          interrupted = true;
          break;
        }
        if (ws.isClosed) break;
        if (gate !== undefined && gate.mustWait() && !(await gate.wait())) {
          interrupted = true;
          break;
        }
        try {
          sendEvent(
            ws,
            {
              type: "response.function_call_arguments.delta",
              response_id: responseId,
              item_id: itemId,
              output_index: outputIndex,
              call_id: callId,
              delta: chunk,
            },
            isBeta,
          );
        } catch (err) {
          defaults.logger.debug(
            "[ws-realtime] send failed during block tool call streaming, closing",
            err,
          );
          break;
        }
        eventIndex++;
        gate?.frameWritten();
        lifecycle.tick();
        if (lifecycle.signal.aborted) {
          interrupted = true;
          break;
        }
      }

      if (interrupted || ws.isClosed) break;

      sendEvent(
        ws,
        {
          type: "response.function_call_arguments.done",
          response_id: responseId,
          item_id: itemId,
          output_index: outputIndex,
          call_id: callId,
          name: block.name,
          arguments: args,
        },
        isBeta,
      );

      if (ws.isClosed) break;

      sendEvent(
        ws,
        {
          type: "response.output_item.done",
          response_id: responseId,
          output_index: outputIndex,
          item: { ...toolOutputItem, phase: "final_answer" },
        },
        isBeta,
      );

      sendEvent(
        ws,
        {
          type: "conversation.item.done",
          item: {
            id: itemId,
            object: "realtime.item",
            type: "function_call",
            status: itemStatus,
            call_id: callId,
            name: block.name,
            arguments: args,
          },
        },
        isBeta,
      );

      if (ws.isClosed) break;
      allOutputItems.push(toolOutputItem);
    }
  }

  // Stream hold: the clamp, before response.done.
  if (
    !interrupted &&
    !ws.isClosed &&
    gate !== undefined &&
    gate.mustWait() &&
    !(await gate.wait())
  ) {
    interrupted = true;
  }

  if (interrupted) {
    ws.destroy();
    markInterrupted(journalEntry, lifecycle.reason());
    endRealtimeTurn(lifecycle, hold, false);
    return;
  }

  if (ws.isClosed) {
    markWsTurnStopped(journalEntry, ws, lifecycle);
    endRealtimeTurn(lifecycle, hold, false);
    return;
  }

  // response.done
  sendEvent(
    ws,
    {
      type: "response.done",
      response: {
        id: responseId,
        object: "realtime.response",
        status:
          fault?.stop === "length" || fault?.stop === "content_filter" ? "incomplete" : "completed",
        ...(fault?.stop === "length" || fault?.stop === "content_filter"
          ? {
              status_details: {
                type: "incomplete",
                reason: fault.stop === "length" ? "max_output_tokens" : "content_filter",
              },
            }
          : {}),
        output: allOutputItems,
        usage: fault?.usage ?? renderRealtimeUsage({ kind: "ordinary-zero" }),
      },
    },
    isBeta,
  );
  gate?.completionWritten();
  endRealtimeTurn(lifecycle, hold, true);

  // Accumulate into conversation for multi-turn (each output item, in order).
  for (const item of allOutputItems) {
    const it = item as { type: string; id: string; content?: unknown };
    if (it.type === "message") {
      conversationItems.push({
        type: "message",
        id: it.id,
        role: "assistant",
        content: [
          {
            type: "text",
            text: ((it.content as Array<{ text?: string }>)?.[0]?.text ?? "") as string,
          },
        ],
      });
    } else {
      conversationItems.push(item as RealtimeItem);
    }
  }
}
