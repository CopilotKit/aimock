/**
 * WebSocket handler for OpenAI Responses API.
 *
 * Accepts `{ type: "response.create", model: "...", input: [...] }` messages over
 * WebSocket and sends back the same Responses API SSE events as the HTTP
 * handler, but as individual WebSocket text frames.
 *
 * Continuation, as OpenAI's WebSocket mode does it
 * (https://developers.openai.com/api/docs/guides/websocket-mode): each
 * connection keeps, per lane, its latest completed response in memory. A
 * `response.create` with `previous_response_id` naming one of them continues
 * from it: its `input` holds only the new items, and the fixture is matched
 * against the whole conversation (that response's context and output, then the
 * new items), so a fixture written for the full request replays alike whether
 * the client continued or sent everything. An id the connection doesn't hold
 * (an older response on the lane, another connection's, a restarted server's)
 * is answered with OpenAI's `previous_response_not_found` error (status 400),
 * as `store: false` does on the real API; a failed turn evicts the id it
 * continued from. A request on a named lane (`stream_id`) has every one of its
 * events carry that `stream_id`, as the last key, errors included. Requests on
 * one connection are answered one at a time, so lanes keep their order.
 */

import type { Fixture, HandlerDefaults, JournalEntry, RecordedTimings } from "./types.js";
import { planMisbehavior, recordMisbehaviorOutcome } from "./misbehavior.js";
import { matchFixtureDiagnostic } from "./router.js";
import {
  responsesToCompletionRequest,
  requestIncludesEncryptedReasoning,
  requestWantsEncryptedReasoning,
  buildTextStreamEvents,
  toolCallStreamEvents,
  contentWithToolCallsStreamEvents,
  prepareResponsesMisbehavior,
  buildResponsesMisbehavior,
  nativeTruncatedEvents,
  sequenceNumbers,
  type ResponsesRequest,
  validateResponsesRequestShape,
  type ResponsesSSEEvent,
  type ResponsesInputItem,
  type ResponsesToolDef,
  type ResponsesTextFormat,
  type ResponsesTextConfig,
} from "./responses.js";
import { compactionEvents, isCompactionRequest } from "./response/compaction.js";
import {
  fixtureToolCallErrorCode,
  isFixtureToolCallError,
  journalFixtureToolCallError,
  isTextResponse,
  isToolCallResponse,
  isCombinedFixtureResponse,
  isErrorResponse,
  isRawResponse,
  extractOverrides,
  resolveResponse,
  resolveReasoningForModel,
  flattenHeaders,
  strictNoMatchMessage,
  strictNoMatchLogLine,
  assertCustomToolCalls,
  resolveServedBlockOutcome,
  servedToolCalls,
  withoutLegacyNamespaces,
} from "./helpers.js";
import { DEFAULT_TEST_ID, type Journal } from "./journal.js";
import type { WebSocketConnection } from "./ws-framing.js";
import { resolvePolicy, resolveRequestDecisions, strictOverrideField } from "./response/policy.js";
import { buildOpenAIError } from "./response/errors.js";
import { markWsTurnStopped, watchWsClose, wsLifecycle } from "./response/lifecycle.js";
import { runFrameLoop, wsSink, type FrameCodec } from "./response/frame-loop.js";
import {
  countHoldFrames,
  boundHoldRegistry,
  holdRegistryForWs,
  type HoldRecord,
} from "./response/hold.js";
import { extendRecordedTimings } from "./response/timing.js";
import { RAW_MODE_UNAVAILABLE } from "./response/raw.js";

type ResponsesWebSocketDefaults = Omit<HandlerDefaults, "replaySpeed"> & {
  replaySpeed?: number;
  model: string;
  testId?: string;
  upgradeHeaders?: import("node:http").IncomingHttpHeaders;
  /** @internal Called before each message is processed (the server assigns fixture positions). */
  beforeProcessMessage?: () => void;
  /**
   * False for the ChatGPT plan's Codex backend (`/backend-api/codex/responses`): a connection runs
   * one response at a time on one lane, and a request's `stream_id` is not echoed. Default: true,
   * named lanes as OpenAI's API runs them.
   */
  lanes?: boolean;
};

interface ResponseCreateMessage {
  type: "response.create";
  model?: string;
  input?: unknown[];
  instructions?: string;
  tools?: unknown[];
  tool_choice?: string | object;
  stream?: boolean;
  temperature?: number;
  max_output_tokens?: number;
  response_format?: ResponsesTextFormat;
  text?: ResponsesTextConfig;
  [key: string]: unknown;
}

function isResponseCreateMessage(msg: unknown): msg is ResponseCreateMessage {
  return (
    typeof msg === "object" &&
    msg !== null &&
    (msg as ResponseCreateMessage).type === "response.create"
  );
}

/**
 * An `error` event as OpenAI's Responses WebSocket sends one: every error carries the HTTP status
 * the same request would have been answered with (`"status": 400`, `404`, `429`…), which a client
 * reads to answer as HTTP would; the parameter at fault where there is one. Keys in the order the
 * real API writes them: type, error, status (then stream_id).
 */
function buildErrorEvent(
  message: string,
  type: string | undefined,
  code: string | undefined,
  status: number,
  param?: string,
): ResponsesSSEEvent {
  return {
    type: "error",
    error: buildOpenAIError({
      message,
      type: type ?? "invalid_request_error",
      code,
      ...(param !== undefined ? { param, includeParam: true as const } : {}),
    }),
    status,
  };
}

/** A lane's latest completed response: what `previous_response_id` continues from. */
interface LaneState {
  latest?: { id: string; context: ResponsesInputItem[] };
}

/** One connection's continuation state, by lane (`""` is the default lane). */
interface ConnectionState {
  lanes: Map<string, LaneState>;
}

/** OpenAI's lane name rule: 1 to 256 letters, digits, `_`, `-` or `.`. */
const STREAM_ID_RE = /^[A-Za-z0-9_.-]{1,256}$/;

/** An event as it goes out on a lane: with that lane's `stream_id` as its last key. */
function onLane<T extends object>(event: T, streamId: string | undefined): T {
  if (streamId === undefined) return event;
  const rest = { ...event } as Record<string, unknown>;
  delete rest.stream_id;
  return { ...rest, stream_id: streamId } as T;
}

export function handleWebSocketResponses(
  ws: WebSocketConnection,
  fixtures: Fixture[],
  journal: Journal,
  defaults: ResponsesWebSocketDefaults,
): void {
  const { logger } = defaults;
  const state: ConnectionState = { lanes: new Map() };
  watchWsClose(ws);
  // Serialize message processing to prevent event interleaving
  let pending = Promise.resolve();
  ws.on("message", (raw: string) => {
    pending = pending.then(async () => {
      try {
        defaults.beforeProcessMessage?.();
        await processMessage(raw, ws, fixtures, journal, defaults, state);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "Internal error";
        logger.error(`WebSocket responses error: ${msg}`);
        try {
          const code = isFixtureToolCallError(err) ? fixtureToolCallErrorCode(err) : undefined;
          ws.send(JSON.stringify(buildErrorEvent(msg, "server_error", code, 500)));
        } catch (sendErr) {
          defaults.logger.debug(
            `Failed to send error to client: ${sendErr instanceof Error ? sendErr.message : "unknown"}`,
          );
        }
      }
    });
  });
}

async function processMessage(
  raw: string,
  ws: WebSocketConnection,
  fixtures: Fixture[],
  journal: Journal,
  defaults: ResponsesWebSocketDefaults,
  state: ConnectionState,
): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (parseErr) {
    const detail = parseErr instanceof Error ? parseErr.message : "unknown";
    ws.send(
      JSON.stringify(
        buildErrorEvent(`Malformed JSON: ${detail}`, "invalid_request_error", "invalid_json", 400),
      ),
    );
    return;
  }

  if (!isResponseCreateMessage(parsed)) {
    ws.send(
      JSON.stringify(
        buildErrorEvent(
          'Expected message type "response.create"',
          "invalid_request_error",
          "invalid_message_type",
          400,
        ),
      ),
    );
    return;
  }

  // The lane this request runs on, and every frame it answers with carries. Without lanes (the Codex
  // backend), every request runs on the connection's one lane, whatever it names.
  const rawStreamId = defaults.lanes === false ? undefined : parsed.stream_id;
  if (
    rawStreamId !== undefined &&
    (typeof rawStreamId !== "string" || !STREAM_ID_RE.test(rawStreamId))
  ) {
    ws.send(
      JSON.stringify(
        buildErrorEvent(
          "Invalid stream_id: 1 to 256 letters, digits, '_', '-' or '.'.",
          "invalid_request_error",
          "invalid_stream_id",
          400,
          "stream_id",
        ),
      ),
    );
    return;
  }
  const streamId = rawStreamId;
  const send = (event: object) => ws.send(JSON.stringify(onLane(event, streamId)));
  const laneKey = streamId ?? "";
  const lane = state.lanes.get(laneKey) ?? {};
  state.lanes.set(laneKey, lane);

  // Same shape check as the HTTP handler: a malformed `input` or `tools` is a 400, not a conversion crash.
  const shapeError = validateResponsesRequestShape(parsed as unknown as ResponsesRequest, {
    requireInput: false,
  });
  if (shapeError) {
    journal.add({
      method: "WS",
      path: "/v1/responses",
      headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
      body: parsed,
      response: { status: 400, fixture: null },
    });
    send(buildErrorEvent(shapeError, "invalid_request_error", undefined, 400));
    return;
  }

  // Continuation: the conversation so far is the referenced response's context
  // and output, held by this connection; the request brings only what is new.
  const previousId =
    typeof parsed.previous_response_id === "string" ? parsed.previous_response_id : undefined;
  let continuedFrom: LaneState | undefined;
  if (previousId !== undefined) {
    continuedFrom = [...state.lanes.values()].find((held) => held.latest?.id === previousId);
    if (!continuedFrom) {
      journal.add({
        method: "WS",
        path: "/v1/responses",
        headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
        body: { previous_response_id: previousId, ...(streamId ? { stream_id: streamId } : {}) },
        response: { status: 400, fixture: null },
      });
      send(
        buildErrorEvent(
          `Previous response with id '${previousId}' not found.`,
          "invalid_request_error",
          "previous_response_not_found",
          400,
          "previous_response_id",
        ),
      );
      return;
    }
  }
  // `input` as the request sent it (a string included) where it continues nothing.
  const sent = (parsed.input ?? []) as ResponsesInputItem[];
  const conversation: ResponsesInputItem[] = continuedFrom?.latest
    ? [
        ...continuedFrom.latest.context,
        ...(typeof sent === "string"
          ? [{ role: "user", content: sent } as ResponsesInputItem]
          : Array.isArray(sent)
            ? sent
            : []),
      ]
    : sent;
  // A failed turn evicts the response it continued from, as the real API does.
  const evict = () => {
    if (continuedFrom && previousId !== undefined && continuedFrom.latest?.id === previousId)
      continuedFrom.latest = undefined;
  };
  const nativeTruncation =
    resolvePolicy({ ...defaults, replaySpeed: defaults.replaySpeed ?? 1 }, defaults.upgradeHeaders)
      .truncatedResponses === "native";
  const servedEvents = (events: ResponsesSSEEvent[]) =>
    nativeTruncation ? nativeTruncatedEvents(events) : events;
  // A completed turn is what this lane continues from next. With truncatedResponses
  // "native", so is one that ended on response.incomplete.
  const keep = (events: ResponsesSSEEvent[]) => {
    const terminal = events.find((event) =>
      nativeTruncation ? isTerminalResponseEvent(event) : event.type === "response.completed",
    ) as { response?: { id?: unknown; output?: unknown } } | undefined;
    const id = terminal?.response?.id;
    const output = terminal?.response?.output;
    const asItems: ResponsesInputItem[] =
      typeof conversation === "string"
        ? [{ role: "user", content: conversation } as ResponsesInputItem]
        : Array.isArray(conversation)
          ? conversation
          : [];
    if (typeof id === "string" && Array.isArray(output))
      lane.latest = { id, context: [...asItems, ...(output as ResponsesInputItem[])] };
  };

  const responsesReq = {
    model: parsed.model ?? defaults.model,
    // Same shapes as HTTP: namespace / custom tools, additional_tools items
    // and custom tool call items reach responsesToCompletionRequest unchanged.
    input: conversation,
    instructions: parsed.instructions,
    tools: parsed.tools as ResponsesToolDef[] | undefined,
    tool_choice: parsed.tool_choice,
    stream: parsed.stream,
    temperature: parsed.temperature,
    max_output_tokens: parsed.max_output_tokens,
    response_format: parsed.response_format,
    text: parsed.text,
    include: (parsed as { include?: string[] }).include,
    store: (parsed as { store?: boolean }).store,
  };

  // A compaction request: answered by the API itself with one compaction item,
  // over WebSocket as over HTTP (responses.ts `compactionEvents`).
  if (isCompactionRequest(responsesReq as ResponsesRequest)) {
    journal.add({
      method: "WS",
      path: "/v1/responses",
      headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
      body: responsesReq as ResponsesRequest,
      response: { status: 200, fixture: null },
    });
    for (const event of compactionEvents(responsesReq as ResponsesRequest))
      ws.send(JSON.stringify(event));
    return;
  }

  // Gate encrypted-reasoning emission identically to the HTTP transport so the
  // agent-framework#7233 stateless-replay path works over WebSocket too.
  const emitEncryptedReasoning = requestWantsEncryptedReasoning(responsesReq);
  // Synthesizing a reasoning item the fixture never declared takes the NARROWER
  // explicit-`include` gate, transport-identically to HTTP — a `store: false`
  // request with a summary-less fixture still gets no reasoning item.
  const synthesizeSummarylessReasoning = requestIncludesEncryptedReasoning(responsesReq);

  const extendedTools = defaults.responsesTools === "extended";
  const completionReq = responsesToCompletionRequest(responsesReq, {
    extended: extendedTools,
    logger: defaults.logger,
  });
  completionReq._endpointType = "chat";
  const contextHeader = defaults.upgradeHeaders?.["x-aimock-context"];
  completionReq._context =
    typeof contextHeader === "string"
      ? contextHeader
      : Array.isArray(contextHeader) && contextHeader.length > 0
        ? contextHeader[0]
        : undefined;
  const testId = defaults.testId ?? DEFAULT_TEST_ID;
  const { fixture, skippedBySequenceOrTurn } = matchFixtureDiagnostic(
    fixtures,
    completionReq,
    journal.getFixtureMatchCountsForTest(testId),
    defaults.requestTransform,
    // Wire only: recordMatchOptions here would turn on strict turnIndex and the
    // relaxed-turnIndex warning, which this transport has never had.
    { wire: "openai-responses" },
  );

  if (fixture) {
    journal.incrementFixtureMatchCount(fixture, fixtures, testId);
  }

  if (!fixture) {
    if (resolveRequestDecisions(defaults.strict, defaults.upgradeHeaders).fixtureMiss) {
      const strictMessage = strictNoMatchMessage(skippedBySequenceOrTurn);
      defaults.logger.error(strictNoMatchLogLine("WS", "/v1/responses", skippedBySequenceOrTurn));
      journal.add({
        method: "WS",
        path: "/v1/responses",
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
      path: "/v1/responses",
      headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
      body: completionReq,
      response: {
        status: 404,
        fixture: null,
        ...strictOverrideField(defaults.strict, defaults.upgradeHeaders),
      },
    });
    evict();
    // 404, the status the same request is answered with over HTTP (and journaled with here).
    send(buildErrorEvent("No fixture matched", "invalid_request_error", "no_fixture_match", 404));
    return;
  }

  // Without responsesTools "extended", a namespace on a toolCalls entry or a
  // toolCall block is not emitted, as in earlier releases.
  const resolvedResponse = await resolveResponse(fixture, completionReq);
  const response = extendedTools ? resolvedResponse : withoutLegacyNamespaces(resolvedResponse);
  const misbehaviorDefaults: HandlerDefaults = {
    ...defaults,
    replaySpeed: defaults.replaySpeed ?? 1,
  };
  const misbehavior = planMisbehavior({
    wire: "openai-responses",
    fixture,
    response,
    request: completionReq,
    // Responses WebSocket always emits streaming events, even with stream:false.
    stream: true,
    emitsToolCallIds: true,
    defaults: misbehaviorDefaults,
    // The server has already resolved the upgrade's header/query test ID.
    rawHeaders: { ...defaults.upgradeHeaders, "x-test-id": testId },
    url: "/v1/responses",
  });
  const recordOutcome = (entry: ReturnType<Journal["add"]>) =>
    recordMisbehaviorOutcome({
      entry,
      summary: misbehavior.summary,
      defaults: misbehaviorDefaults,
      testId,
    });
  if (misbehavior.kind === "error") {
    const entry = journal.add({
      method: "WS",
      path: "/v1/responses",
      headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
      body: completionReq,
      response: { status: misbehavior.status, fixture },
    });
    recordOutcome(entry);
    if (!misbehavior.summary?.evaluations.length) {
      defaults.logger.error(
        `[misbehavior] ${misbehavior.code}: ${misbehavior.message} (testId=${testId})`,
      );
    }
    evict();
    send(
      buildErrorEvent(
        misbehavior.message,
        "invalid_request_error",
        misbehavior.code,
        misbehavior.status,
      ),
    );
    return;
  }
  const latency = fixture.latency ?? defaults.latency;
  const chunkSize = Math.max(1, fixture.chunkSize ?? defaults.chunkSize);

  if (misbehavior.kind === "applied") {
    // Journal first, as HTTP /v1/responses does, so a fixture error thrown
    // while building leaves a 500 entry that keeps the fixture. Record the
    // fault only once the reply is built: a thrown error was not served.
    const entry = journal.add({
      method: "WS",
      path: "/v1/responses",
      headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
      body: completionReq,
      response: { status: 200, fixture },
    });
    const prepared = prepareResponsesMisbehavior(misbehavior);
    const output = journalFixtureToolCallError(entry, () =>
      buildResponsesMisbehavior(prepared, completionReq, chunkSize, emitEncryptedReasoning),
    );
    recordMisbehaviorOutcome({
      entry,
      summary: prepared.summary,
      defaults: misbehaviorDefaults,
      testId,
    });
    // K4 can add events; extend only its replay using the last recorded gap.
    const appliedTimings = extendRecordedTimings(
      fixture.recordedTimings,
      output.events.length,
      !!prepared.duplicateId,
    );
    await deliverTurn(
      ws,
      entry,
      fixture,
      servedEvents(output.events),
      {
        latency,
        recordedTimings: appliedTimings,
        replaySpeed: fixture.replaySpeed ?? defaults.replaySpeed,
      },
      testId,
      { streamId, keep },
    );
    return;
  }

  // The WS path has no per-request `req.headers`; strict is resolved from the
  // connection's upgrade headers (see the `!fixture` branch above). Used below
  // to gate the synthesized reasoning channel on the requested model's capability.
  const effectiveStrict = resolveRequestDecisions(
    defaults.strict,
    defaults.upgradeHeaders,
  ).reasoningSuppression;

  // Raw passthrough fixtures are served over HTTP only for now. Fail loudly
  // instead of the generic unknown-type error so the author sees why.
  if (isRawResponse(response)) {
    const message = "raw fixtures are not yet supported on the WebSocket transport";
    const entry = journal.add({
      method: "WS",
      path: "/v1/responses",
      headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
      body: completionReq,
      response: { status: 500, fixture },
    });
    entry.response.error = message;
    recordOutcome(entry);
    defaults.logger.error(`WebSocket responses error: ${RAW_MODE_UNAVAILABLE}: ${message}`);
    evict();
    send(buildErrorEvent(message, "server_error", RAW_MODE_UNAVAILABLE, 500));
    return;
  }

  // Error response
  if (isErrorResponse(response)) {
    const status = response.status ?? 500;
    const entry = journal.add({
      method: "WS",
      path: "/v1/responses",
      headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
      body: completionReq,
      response: { status, fixture },
    });
    recordOutcome(entry);
    evict();
    send(buildErrorEvent(response.error.message, response.error.type, response.error.code, status));
    return;
  }

  // Content + tool calls response (must be checked before isTextResponse / isToolCallResponse)
  if (isCombinedFixtureResponse(response)) {
    const journalEntry = journal.add({
      method: "WS",
      path: "/v1/responses",
      headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
      body: completionReq,
      response: { status: 200, fixture },
    });
    recordOutcome(journalEntry);

    let events: ResponsesSSEEvent[];
    try {
      const ordered = resolveServedBlockOutcome(response)?.ordered;
      if (!ordered) assertCustomToolCalls(response);
      events = contentWithToolCallsStreamEvents(
        response.content ?? "",
        servedToolCalls(response),
        completionReq.model,
        chunkSize,
        resolveReasoningForModel(
          response.reasoning,
          completionReq.model,
          effectiveStrict,
          defaults.logger,
        ),
        response.webSearches,
        extractOverrides(response),
        ordered,
        emitEncryptedReasoning,
        synthesizeSummarylessReasoning,
      );
    } catch (error) {
      journalEntry.response.status = 500;
      if (isFixtureToolCallError(error)) journalEntry.response.error = error.message;
      throw error;
    }

    await deliverTurn(
      ws,
      journalEntry,
      fixture,
      servedEvents(events),
      {
        latency,
        recordedTimings: fixture.recordedTimings,
        replaySpeed: fixture.replaySpeed ?? defaults.replaySpeed,
      },
      testId,
      { streamId, keep },
    );
    return;
  }

  // Text response
  if (isTextResponse(response)) {
    const journalEntry = journal.add({
      method: "WS",
      path: "/v1/responses",
      headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
      body: completionReq,
      response: { status: 200, fixture },
    });
    recordOutcome(journalEntry);

    // A fixture error (malformed citations, a non-image file) marks the entry
    // a 500 carrying the message before the error event goes out.
    const events = journalFixtureToolCallError(journalEntry, () =>
      buildTextStreamEvents(
        response.content,
        completionReq.model,
        chunkSize,
        resolveReasoningForModel(
          response.reasoning,
          completionReq.model,
          effectiveStrict,
          defaults.logger,
        ),
        response.webSearches,
        extractOverrides(response),
        emitEncryptedReasoning,
        synthesizeSummarylessReasoning,
      ),
    );
    await deliverTurn(
      ws,
      journalEntry,
      fixture,
      servedEvents(events),
      {
        latency,
        recordedTimings: fixture.recordedTimings,
        replaySpeed: fixture.replaySpeed ?? defaults.replaySpeed,
      },
      testId,
      { streamId, keep },
    );
    return;
  }

  // Tool call response
  if (isToolCallResponse(response)) {
    const journalEntry = journal.add({
      method: "WS",
      path: "/v1/responses",
      headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
      body: completionReq,
      response: { status: 200, fixture },
    });
    recordOutcome(journalEntry);
    let events: ResponsesSSEEvent[];
    try {
      assertCustomToolCalls(response);
      events = toolCallStreamEvents(
        servedToolCalls(response),
        completionReq.model,
        chunkSize,
        // Gate the synthesized reasoning channel on the requested model's
        // capability, matching the WS text / content+tool branches and the HTTP
        // tool-only path so reasoning emission is transport-independent.
        resolveReasoningForModel(
          response.reasoning,
          completionReq.model,
          effectiveStrict,
          defaults.logger,
        ),
        response.webSearches,
        extractOverrides(response),
        emitEncryptedReasoning,
        synthesizeSummarylessReasoning,
      );
    } catch (error) {
      journalEntry.response.status = 500;
      if (isFixtureToolCallError(error)) journalEntry.response.error = error.message;
      throw error;
    }
    await deliverTurn(
      ws,
      journalEntry,
      fixture,
      servedEvents(events),
      {
        latency,
        recordedTimings: fixture.recordedTimings,
        replaySpeed: fixture.replaySpeed ?? defaults.replaySpeed,
      },
      testId,
      { streamId, keep },
    );
    return;
  }

  // Unknown response type
  const entry = journal.add({
    method: "WS",
    path: "/v1/responses",
    headers: flattenHeaders(defaults.upgradeHeaders ?? {}),
    body: completionReq,
    response: { status: 500, fixture },
  });
  recordOutcome(entry);
  evict();
  send(
    buildErrorEvent(
      "Fixture response did not match any known type",
      "server_error",
      undefined,
      500,
    ),
  );
}

function isTerminalResponseEvent(event: ResponsesSSEEvent): boolean {
  return event.type === "response.completed" || event.type === "response.incomplete";
}

/**
 * WS Responses frames: one JSON text message per event, no head, no trailer;
 * on a named lane, each carries the lane's `stream_id` as its last key.
 */
function wsEventCodec(streamId?: string): FrameCodec<ResponsesSSEEvent> {
  const numbered = sequenceNumbers();
  return {
    headers: {},
    encode: (event) => JSON.stringify(onLane(numbered(event), streamId)),
    checkGoneBeforeDelay: true,
    // Stream hold only: the terminal response event is the completion frame.
    completes: isTerminalResponseEvent,
  };
}

/** The lane a turn answers on, and what to keep of it once it completes. */
interface TurnLane {
  streamId?: string;
  keep: (events: ResponsesSSEEvent[]) => void;
}

/**
 * Send one turn's events under a WS lifecycle. The lifecycle owns the fixture
 * interruption and also stops the turn when the client closes, so a pending
 * delay ends at once. A stopped turn marks the entry by the shared WS rule
 * ({@link markWsTurnStopped}) and destroys the socket.
 * `streamingProfile` is not applied on this transport, as before.
 */
async function deliverTurn(
  ws: WebSocketConnection,
  entry: JournalEntry,
  fixture: Fixture,
  events: ResponsesSSEEvent[],
  timing: { latency: number; recordedTimings?: RecordedTimings; replaySpeed?: number },
  testId: string,
  lane: TurnLane,
): Promise<void> {
  const codec = wsEventCodec(lane.streamId);
  // Stream hold: one record per turn (an invalid programmatic `hold`, or a
  // hold with no registry bound, throws into the connection's error event).
  const holdRegistry = boundHoldRegistry(fixture.hold, holdRegistryForWs(ws));
  const lifecycle = wsLifecycle(ws, fixture);
  let record: HoldRecord | undefined;
  let completed = false;
  try {
    if (holdRegistry !== undefined && fixture.hold !== undefined) {
      record = holdRegistry.register({
        surface: "openai-responses-ws",
        testId,
        method: entry.method,
        path: entry.path,
        hold: fixture.hold,
        ...countHoldFrames(codec, events),
        hasCompletion: true,
        owner: holdRegistry,
        lifecycle,
        journalId: entry.id,
      });
    }
    completed = await runFrameLoop(wsSink(ws), events, codec, timing, {
      lifecycle,
      onChunkSent: lifecycle.tick,
      gate: record?.gate,
    });
    if (completed) lane.keep(events);
    if (!completed) {
      markWsTurnStopped(entry, ws, lifecycle);
      ws.destroy();
    }
  } finally {
    record?.finish(completed ? "completed" : "interrupted", lifecycle.reason());
    lifecycle.dispose();
  }
}
