/**
 * OpenAI Embeddings API support for aimock.
 *
 * Handles POST /v1/embeddings requests. Matches fixtures using the `inputText`
 * field, and falls back to generating a deterministic embedding from the input
 * text hash when no fixture matches.
 */

import type * as http from "node:http";
import { isDeepStrictEqual } from "node:util";
import { setEmbeddingRequest } from "./embedding-request.js";
import { resolvePolicy, resolveRequestDecisions, strictOverrideField } from "./response/policy.js";
import { renderError } from "./response/errors.js";
import { sanitizeUsage } from "./response/usage/fields.js";
import type {
  ChatCompletionRequest,
  EmbeddingResponse,
  Fixture,
  HandlerDefaults,
  RecordProviderKey,
  ResponseOverrides,
} from "./types.js";
import {
  isEmbeddingResponse,
  isErrorResponse,
  serializeErrorResponse,
  generateDeterministicEmbedding,
  encodeFloat32Base64,
  buildEmbeddingResponse,
  flattenHeaders,
  getTestId,
  resolveResponse,
  getContext,
  strictNoMatchMessage,
  strictNoMatchLogLine,
  validateEmbeddingDimensions,
  isJsonObject,
  normalizeEmbeddingInput,
  MAX_EMBEDDING_DIMENSIONS,
} from "./helpers.js";
import { releaseOneShotError } from "./fixture-loader.js";
import { selectFixtureForServing } from "./router.js";
import { writeErrorResponse } from "./sse-writer.js";
import type { Journal } from "./journal.js";
import { applyChaosAsync } from "./chaos.js";
import { proxyAndRecord } from "./recorder.js";

// ─── Embeddings API request types ──────────────────────────────────────────

interface EmbeddingRequest {
  // Validated at runtime — these arrive as arbitrary JSON, so the declared
  // type must not claim a shape the parser cannot guarantee.
  input: unknown;
  model: string;
  encoding_format?: "float" | "base64";
  dimensions?: unknown;
  [key: string]: unknown;
}

/**
 * OpenAI returns each embedding as a base64 string of little-endian Float32
 * values when the request sets `encoding_format: "base64"`, and clients that ask
 * for it decode that string. Any other value (or none) keeps float arrays.
 */
function serializeEmbeddingBody(body: object, encodingFormat: unknown): string {
  if (encodingFormat !== "base64") return JSON.stringify(body);
  const list = body as { data: { embedding: number[] | string }[] };
  return JSON.stringify({
    ...body,
    data: list.data.map((item) => ({
      ...item,
      embedding: encodeFloat32Base64(item.embedding as number[]),
    })),
  });
}

/**
 * The fixture's `embeddingBatch` when it holds one vector per input, each as
 * long as `embedding`, and any `usage` is one the recorder could write. Earlier
 * releases ignored the key, so any other value is ignored, not an error.
 */
function usableEmbeddingBatch(
  response: EmbeddingResponse,
  inputCount: number,
): { embeddings: number[][]; usage?: ResponseOverrides["usage"] } | undefined {
  if (!isJsonObject(response.embeddingBatch)) return undefined;
  const { embeddings, usage } = response.embeddingBatch;
  const isVector = (v: unknown): v is number[] =>
    Array.isArray(v) && v.length === response.embedding.length && v.every(Number.isFinite);
  if (!Array.isArray(embeddings) || embeddings.length !== inputCount) return undefined;
  if (!embeddings.every(isVector)) return undefined;
  const cleanUsage = sanitizeUsage(usage);
  if (usage !== undefined && !isDeepStrictEqual(cleanUsage ?? {}, usage)) return undefined;
  return { embeddings, usage: cleanUsage };
}

// ─── Request handler ───────────────────────────────────────────────────────

export async function handleEmbeddings(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  raw: string,
  fixtures: Fixture[],
  journal: Journal,
  defaults: HandlerDefaults,
  setCorsHeaders: (res: http.ServerResponse) => void,
  providerKey: RecordProviderKey = "openai",
  // Native HTTP dispatch opts in; direct callers and compatible routes retain defaults.
  requireModel = false,
): Promise<void> {
  const { logger } = defaults;
  setCorsHeaders(res);

  let embeddingReq: EmbeddingRequest;
  try {
    embeddingReq = JSON.parse(raw) as EmbeddingRequest;
  } catch (parseErr) {
    const detail = parseErr instanceof Error ? parseErr.message : "unknown";
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/embeddings",
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("openai", "validation", {
        message: `Malformed JSON body: ${detail}`,
        type: "invalid_request_error",
        code: "invalid_json",
      }).body,
    );
    return;
  }

  // Reject bodies that parsed but are not a JSON object (e.g. `null`) before
  // touching fields — otherwise `embeddingReq.input` throws a TypeError that
  // surfaces as a 500 instead of a 400.
  if (!isJsonObject(embeddingReq)) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/embeddings",
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("openai", "validation", {
        message: "Request body must be a JSON object",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // Validate required input parameter
  if (embeddingReq.input === undefined || embeddingReq.input === null) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/embeddings",
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("openai", "validation", {
        message: "Missing required parameter: 'input'",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  if (requireModel && embeddingReq.model === undefined) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/embeddings",
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("openai", "validation", {
        message: "Missing required parameter: 'model'",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // Normalize input to array of strings — reject non-string inputs with 400
  // instead of crashing downstream in createHash().update() (500).
  const inputs = normalizeEmbeddingInput(embeddingReq.input);
  if (inputs === null) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/embeddings",
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("openai", "validation", {
        message:
          "Invalid parameter: 'input' must be a string, an array of strings, or an array of tokens",
        type: "invalid_request_error",
        param: null,
        code: null,
        includeParam: true,
      }).body,
    );
    return;
  }

  // Concatenate all inputs for matching purposes
  const combinedInput = inputs.join(" ");

  // Build a synthetic ChatCompletionRequest for the fixture router.
  // We attach `embeddingInput` so the router's inputText matching can use it.
  const syntheticReq: ChatCompletionRequest = {
    model: embeddingReq.model,
    messages: [],
    embeddingInput: combinedInput,
    _endpointType: "embedding",
    _context: getContext(req),
  };
  setEmbeddingRequest(syntheticReq, {
    operation: "/v1/embeddings",
    input: embeddingReq.input,
    ...(embeddingReq.dimensions !== undefined && { dimensions: embeddingReq.dimensions }),
  });

  const testId = getTestId(req);
  const { fixture, skippedBySequenceOrTurn } = selectFixtureForServing(
    fixtures,
    syntheticReq,
    journal.getFixtureMatchCountsForTest(testId),
    defaults.requestTransform,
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
        path: req.url ?? "/v1/embeddings",
        headers: flattenHeaders(req.headers),
        body: syntheticReq,
      },
      fixture ? "fixture" : "proxy",
      defaults.registry,
      defaults.logger,
    )
  ) {
    releaseOneShotError(fixtures, fixture);
    return;
  }

  if (fixture) {
    const response = await resolveResponse(fixture, syntheticReq);

    // Error response
    if (isErrorResponse(response)) {
      const status = response.status ?? 500;
      journal.add({
        method: req.method ?? "POST",
        path: req.url ?? "/v1/embeddings",
        headers: flattenHeaders(req.headers),
        body: syntheticReq,
        response: { status, fixture },
      });
      writeErrorResponse(res, status, serializeErrorResponse(response), {
        retryAfter: response.retryAfter,
      });
      return;
    }

    // Embedding response — use the fixture's embedding for each input
    if (isEmbeddingResponse(response)) {
      journal.add({
        method: req.method ?? "POST",
        path: req.url ?? "/v1/embeddings",
        headers: flattenHeaders(req.headers),
        body: syntheticReq,
        response: { status: 200, fixture },
      });
      const batch = usableEmbeddingBatch(response, inputs.length);
      const embeddings = batch?.embeddings ?? inputs.map(() => [...response.embedding]);
      const list = buildEmbeddingResponse(embeddings, embeddingReq.model);
      const body = { ...list, usage: { ...list.usage, ...batch?.usage } };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(serializeEmbeddingBody(body, embeddingReq.encoding_format));
      return;
    }

    // Fixture matched but response type is not compatible with embeddings
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/embeddings",
      headers: flattenHeaders(req.headers),
      body: syntheticReq,
      response: { status: 500, fixture },
    });
    writeErrorResponse(
      res,
      500,
      renderError("openai", "unknown-response", {
        message:
          "Fixture response did not match any known embedding type (must have embedding or error)",
        type: "server_error",
      }).body,
    );
    return;
  }

  // No fixture match — check strict mode first, then try proxy
  if (resolveRequestDecisions(defaults.strict, req.headers).fixtureMiss) {
    const strictMessage = strictNoMatchMessage(skippedBySequenceOrTurn);
    logger.error(
      strictNoMatchLogLine(
        req.method ?? "POST",
        req.url ?? "/v1/embeddings",
        skippedBySequenceOrTurn,
      ),
    );
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/embeddings",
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
      renderError("openai", "strict-miss", {
        message: strictMessage,
        type: "invalid_request_error",
        code: "no_fixture_match",
      }).body,
    );
    return;
  }

  if (defaults.record) {
    const outcome = await proxyAndRecord(
      req,
      res,
      syntheticReq,
      providerKey,
      req.url ?? "/v1/embeddings",
      fixtures,
      defaults,
      raw,
      { recordedEmbeddings: resolvePolicy(defaults, req.headers).recordedEmbeddings },
    );
    if (outcome === "handled_by_hook") return;
    if (outcome !== "not_configured") {
      journal.add({
        method: req.method ?? "POST",
        path: req.url ?? "/v1/embeddings",
        headers: flattenHeaders(req.headers),
        body: syntheticReq,
        response: { status: res.statusCode ?? 200, fixture: null, source: "proxy" },
      });
      return;
    }
  }

  // No fixture match — generate deterministic embeddings from input text
  logger.warn(
    `No embedding fixture matched for "${combinedInput.slice(0, 80)}" — returning deterministic fallback`,
  );
  // Validate dimensions here, on the only path that reads it: a bad value
  // either throws RangeError in `new Array()` below or, past the serialization
  // budget MAX_EMBEDDING_DIMENSIONS encodes, kills the process outright. The
  // fixture-replay, chaos, strict and record/proxy branches above never touch
  // it, so they must not be gated.
  const dimensions = validateEmbeddingDimensions(embeddingReq.dimensions);
  if (dimensions === null) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v1/embeddings",
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status: 400, fixture: null },
    });
    writeErrorResponse(
      res,
      400,
      renderError("openai", "validation", {
        message: `Invalid parameter: 'dimensions' must be an integer between 1 and ${MAX_EMBEDDING_DIMENSIONS}`,
        type: "invalid_request_error",
        param: null,
        code: null,
        includeParam: true,
      }).body,
    );
    return;
  }

  const embeddings = inputs.map((input) => generateDeterministicEmbedding(input, dimensions));

  journal.add({
    method: req.method ?? "POST",
    path: req.url ?? "/v1/embeddings",
    headers: flattenHeaders(req.headers),
    body: syntheticReq,
    response: { status: 200, fixture: null },
  });

  const body = buildEmbeddingResponse(embeddings, embeddingReq.model);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(serializeEmbeddingBody(body, embeddingReq.encoding_format));
}
