/**
 * The `catalog` fixture: one recorded catalog GET (a model listing, a model
 * detail or a key check) and the provider's answer to it.
 *
 * ```json
 * {
 *   "match": {
 *     "endpoint": "catalog",
 *     "catalogRequest": {
 *       "provider": "anthropic",
 *       "method": "GET",
 *       "path": "/v1/models",
 *       "query": "limit=1",
 *       "testId": "models > wrong key"
 *     }
 *   },
 *   "response": { "json": { "type": "error", "error": { "...": "..." } }, "status": 401 }
 * }
 * ```
 *
 * This module holds the request key (how a request becomes a
 * `catalogRequest`), the match rule and the load-time checks. It depends on
 * nothing but types, route constants and the recorded-error hold, so the
 * fixture loader can use it without an import cycle through the recorder.
 */
import type { IncomingHttpHeaders } from "node:http";
import type { CatalogProvider, CatalogRequestMatch, Fixture } from "./types.js";
import {
  GEMINI_MODEL_DETAIL_RE,
  GEMINI_MODELS_PATH,
  MODELS_DETAIL_RE,
  MODELS_PATH,
  OLLAMA_TAGS_PATH,
  OPENROUTER_CREDITS_PATH,
  OPENROUTER_KEY_PATH,
  OPENROUTER_MODELS_PATH,
  OPENROUTER_VIDEO_MODELS_PATH,
} from "./route-registry.js";
import { isAnthropicModelRequest } from "./response/profiles.js";
import { isHeldRecordedError } from "./recorded-errors.js";

export const CATALOG_PROVIDERS: readonly CatalogProvider[] = [
  "openai",
  "anthropic",
  "gemini",
  "openrouter",
  "ollama",
];

/**
 * Query parameters never part of a catalog key: `key` carries Gemini's API
 * key (a credential is never saved), `testId` is aimock's own test scope.
 */
const NON_KEY_QUERY_PARAMS = new Set(["key", "testId"]);

/**
 * The provider whose catalog a GET on `pathname` reads, or undefined when the
 * path is not a catalog GET. `pathname` is the compat-normalized path.
 */
export function catalogProviderFor(
  pathname: string,
  headers: IncomingHttpHeaders,
): CatalogProvider | undefined {
  if (pathname === MODELS_PATH || MODELS_DETAIL_RE.test(pathname)) {
    return isAnthropicModelRequest(headers) ? "anthropic" : "openai";
  }
  if (pathname === GEMINI_MODELS_PATH || GEMINI_MODEL_DETAIL_RE.test(pathname)) return "gemini";
  if (
    pathname === OPENROUTER_MODELS_PATH ||
    pathname === OPENROUTER_KEY_PATH ||
    pathname === OPENROUTER_CREDITS_PATH ||
    pathname === OPENROUTER_VIDEO_MODELS_PATH
  ) {
    return "openrouter";
  }
  if (pathname === OLLAMA_TAGS_PATH) return "ollama";
  return undefined;
}

/**
 * A query string in its compared form: without `key` and `testId`, pairs
 * sorted by name then value (as vcrpy and Polly.JS compare queries), so the
 * order a client happens to send them in does not matter.
 */
export function normalizeCatalogQuery(query: string | URLSearchParams | undefined): string {
  const params = new URLSearchParams(query ?? "");
  const pairs: [string, string][] = [];
  for (const [name, value] of params) {
    if (!NON_KEY_QUERY_PARAMS.has(name)) pairs.push([name, value]);
  }
  pairs.sort(([an, av], [bn, bv]) => (an < bn ? -1 : an > bn ? 1 : av < bv ? -1 : av > bv ? 1 : 0));
  return new URLSearchParams(pairs).toString();
}

/** The `catalogRequest` a request is recorded under and matched by. */
export function catalogRequestKey(opts: {
  provider: CatalogProvider;
  pathname: string;
  searchParams: URLSearchParams;
  testId: string | undefined;
}): CatalogRequestMatch {
  const query = normalizeCatalogQuery(opts.searchParams);
  return {
    provider: opts.provider,
    method: "GET",
    path: opts.pathname,
    ...(query && { query }),
    ...(opts.testId !== undefined && { testId: opts.testId }),
  };
}

function catalogRequestMatches(
  fixture: CatalogRequestMatch,
  request: CatalogRequestMatch,
): boolean {
  return (
    fixture.provider === request.provider &&
    (fixture.method ?? "GET") === "GET" &&
    fixture.path === request.path &&
    normalizeCatalogQuery(fixture.query) === (request.query ?? "") &&
    (fixture.testId === undefined || fixture.testId === request.testId)
  );
}

/**
 * The first `catalog` fixture with a static JSON response that answers
 * `request` (and the request's context, when the fixture names one).
 *
 * Sequencing works as on every other route: an error recorded while
 * recording is on is passed over (a retry reaches the provider), and with
 * `matchCounts` (the test's match counts from the journal) a fixture with a
 * `sequenceIndex` answers only at its turn. So replay serves the recorded
 * errors once each, in order, then the answer recorded after them.
 */
export function findCatalogFixture(
  fixtures: readonly Fixture[],
  request: CatalogRequestMatch,
  context: string | undefined,
  matchCounts?: ReadonlyMap<Fixture, number>,
): Fixture | undefined {
  for (const fixture of fixtures) {
    const { match, response } = fixture;
    if (match.endpoint !== "catalog" || match.catalogRequest === undefined) continue;
    if (isHeldRecordedError(fixture)) continue;
    if (match.context !== undefined && match.context !== context) continue;
    if (!catalogRequestMatches(match.catalogRequest, request)) continue;
    if (typeof response === "function" || !isCatalogJson(response)) continue;
    if (match.sequenceIndex !== undefined && matchCounts !== undefined) {
      if ((matchCounts.get(fixture) ?? 0) !== match.sequenceIndex) continue;
    }
    return fixture;
  }
  return undefined;
}

function isCatalogJson(response: unknown): response is { json: unknown; status?: number } {
  return (
    typeof response === "object" &&
    response !== null &&
    "json" in response &&
    (response as { json: unknown }).json !== undefined
  );
}

function isHttpStatus(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599;
}

/** Load-time problems of a fixture's catalog fields; empty when there are none. */
export function catalogFixtureIssues(fixture: Fixture): string[] {
  const { match, response } = fixture;
  if (match.endpoint !== "catalog") {
    return match.catalogRequest !== undefined
      ? ['match.catalogRequest needs match.endpoint "catalog"']
      : [];
  }
  const issues: string[] = [];
  const request = match.catalogRequest as unknown;
  if (request === null || typeof request !== "object" || Array.isArray(request)) {
    issues.push('match.endpoint "catalog" needs a match.catalogRequest object');
  } else {
    const r = request as Record<string, unknown>;
    if (!CATALOG_PROVIDERS.includes(r.provider as CatalogProvider)) {
      issues.push(
        `match.catalogRequest.provider must be one of ${CATALOG_PROVIDERS.join(", ")}, got ${JSON.stringify(r.provider)}`,
      );
    }
    if (r.method !== undefined && r.method !== "GET") {
      issues.push(`match.catalogRequest.method must be "GET", got ${JSON.stringify(r.method)}`);
    }
    if (typeof r.path !== "string" || !r.path.startsWith("/") || r.path.includes("?")) {
      issues.push(
        `match.catalogRequest.path must be a path starting with "/" and without a query, got ${JSON.stringify(r.path)}`,
      );
    }
    if (r.query !== undefined && typeof r.query !== "string") {
      issues.push(`match.catalogRequest.query must be a string, got ${typeof r.query}`);
    }
    if (r.testId !== undefined && typeof r.testId !== "string") {
      issues.push(`match.catalogRequest.testId must be a string, got ${typeof r.testId}`);
    }
    for (const name of Object.keys(r)) {
      if (!["provider", "method", "path", "query", "testId"].includes(name)) {
        issues.push(`match.catalogRequest.${name} is not a known key`);
      }
    }
  }
  if (typeof response !== "function") {
    if (!isCatalogJson(response)) {
      issues.push('a catalog fixture\'s response must be { "json": ..., "status"?: ... }');
    } else if (response.status !== undefined && !isHttpStatus(response.status)) {
      issues.push(
        `response.status must be an HTTP status (100-599), got ${JSON.stringify(response.status)}`,
      );
    }
  }
  return issues;
}
