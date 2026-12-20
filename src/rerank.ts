/**
 * Reranking API support for LLMock.
 *
 * Handles POST /v2/rerank requests (Cohere rerank-compatible). Matches
 * fixtures by comparing the request `query` field against registered
 * patterns. First match wins; no match returns empty results.
 */

import type * as http from "node:http";
import { resolveRequestDecisions, strictOverrideField } from "./response/policy.js";
import { renderError } from "./response/errors.js";
import {
  flattenHeaders,
  generateId,
  isJsonObject,
  matchesPattern,
  normalizeTextInput,
  strictNoMatchLogLine,
  strictNoMatchMessage,
} from "./helpers.js";
import type { Journal } from "./journal.js";
import type { Logger } from "./logger.js";

// ─── Rerank types ─────────────────────────────────────────────────────────

export interface RerankResult {
  index: number;
  relevance_score: number;
}

export interface RerankFixture {
  match: string | RegExp;
  results: RerankResult[];
}

// ─── Request handler ──────────────────────────────────────────────────────

export async function handleRerank(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  raw: string,
  fixtures: RerankFixture[],
  journal: Journal,
  defaults: { logger: Logger; strict?: boolean },
  setCorsHeaders: (res: http.ServerResponse) => void,
): Promise<void> {
  const { logger } = defaults;
  setCorsHeaders(res);

  let body: { query?: unknown; model?: string; top_n?: unknown };
  try {
    body = JSON.parse(raw) as { query?: unknown; model?: string; top_n?: unknown };
  } catch (parseErr) {
    const detail = parseErr instanceof Error ? parseErr.message : "unknown";
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/rerank",
      headers: flattenHeaders(req.headers),
      body: null,
      service: "rerank",
      response: { status: 400, fixture: null },
    });
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(
      renderError("openai", "validation", {
        message: `Malformed JSON: ${detail}`,
        type: "invalid_request_error",
        code: "invalid_json",
      }).body,
    );
    return;
  }

  // Reject bodies that parsed but are not a JSON object (e.g. `null`) before
  // touching fields — otherwise `body.query` throws a TypeError that surfaces
  // as a 500 instead of a 400.
  if (!isJsonObject(body)) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/rerank",
      headers: flattenHeaders(req.headers),
      body: null,
      service: "rerank",
      response: { status: 400, fixture: null },
    });
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(
      renderError("openai", "validation", {
        message: "Request body must be a JSON object",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  const rawQuery: unknown = body.query ?? "";
  const normalizedQuery = normalizeTextInput(rawQuery);
  if (normalizedQuery === null) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/rerank",
      headers: flattenHeaders(req.headers),
      body: null,
      service: "rerank",
      response: { status: 400, fixture: null },
    });
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(
      renderError("openai", "validation", {
        message: "Invalid parameter: 'query' must be a string or an array of strings",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }
  const query = normalizedQuery;
  const topN = body.top_n;
  if (topN !== undefined && (typeof topN !== "number" || !Number.isInteger(topN) || topN < 1)) {
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/rerank",
      headers: flattenHeaders(req.headers),
      body: null,
      service: "rerank",
      response: { status: 400, fixture: null },
    });
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(
      renderError("openai", "validation", {
        message: "Invalid parameter: 'top_n' must be a positive integer",
        type: "invalid_request_error",
      }).body,
    );
    return;
  }

  // Find first matching fixture
  let matchedResults: RerankResult[] = [];
  let matchedFixture: RerankFixture | null = null;

  for (const fixture of fixtures) {
    if (matchesPattern(query, fixture.match)) {
      matchedFixture = fixture;
      matchedResults = fixture.results;
      break;
    }
  }

  if (matchedFixture) {
    logger.debug(`Rerank fixture matched for query "${query.slice(0, 80)}"`);
  } else {
    logger.debug(`No rerank fixture matched for query "${query.slice(0, 80)}" — returning empty`);
  }

  // Strict mode turns the lenient default (empty results) into a no-match
  // error, like every other fixture-matching handler. These fixtures carry no
  // sequence/turn state, so the skipped count is always 0.
  if (!matchedFixture && resolveRequestDecisions(defaults.strict, req.headers).fixtureMiss) {
    const strictMessage = strictNoMatchMessage(0);
    logger.error(strictNoMatchLogLine(req.method ?? "POST", req.url ?? "/v2/rerank", 0));
    journal.add({
      method: req.method ?? "POST",
      path: req.url ?? "/v2/rerank",
      headers: flattenHeaders(req.headers),
      body: null,
      service: "rerank",
      response: {
        status: 503,
        fixture: null,
        ...strictOverrideField(defaults.strict, req.headers),
      },
    });
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(
      renderError("openai", "strict-miss", {
        message: strictMessage,
        type: "invalid_request_error",
        code: "no_fixture_match",
      }).body,
    );
    return;
  }

  // Build response (Cohere rerank v2 format: index + relevance_score only)
  const results = matchedResults.slice(0, topN).map((r) => ({
    index: r.index,
    relevance_score: r.relevance_score,
  }));

  journal.add({
    method: req.method ?? "POST",
    path: req.url ?? "/v2/rerank",
    headers: flattenHeaders(req.headers),
    body: null,
    service: "rerank",
    response: {
      status: 200,
      fixture: null,
      ...strictOverrideField(defaults.strict, req.headers),
    },
  });

  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      id: generateId("rerank"),
      results,
      meta: {
        billed_units: { search_units: 0 },
      },
    }),
  );
}
