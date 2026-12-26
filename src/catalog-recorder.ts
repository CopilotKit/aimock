/**
 * Record and replay for the catalog GETs: model listings, model details and
 * key checks (`GET /v1/models`, `/v1/models/{id}`, `/v1beta/models`,
 * `/v1beta/models/{id}`, OpenRouter `/api/v1/models`, `/api/v1/key`,
 * `/api/v1/credits`, `/api/v1/videos/models`, Ollama `/api/tags`).
 *
 * Order, in every mode:
 *   1. A `catalog` fixture for this request (provider, path, query without
 *      credentials, test id, context) answers with its recorded status and body.
 *   2. In record mode, when an upstream is configured for the provider and the
 *      request is not strict, the GET goes to the provider. The client gets the
 *      provider's own status, body and content type, and the answer is saved as
 *      a `catalog` fixture under the request's test id (never a credential).
 *      An error answer is saved with the next `sequenceIndex` and held while
 *      recording (see recorded-errors.ts), so a retry reaches the provider and
 *      replay answers the error once, then what the provider answered next.
 *   3. Otherwise the caller answers as before (the synthesized catalog).
 *
 * This is what VCR-style recorders do for every request (vcrpy, Ruby VCR,
 * Nock, WireMock, Hoverfly): the method and path are recorded as they are,
 * with the real status and body.
 */
import type * as http from "node:http";
import type { CatalogProvider, CatalogRequestMatch, Fixture, HandlerDefaults } from "./types.js";
import type { Journal } from "./journal.js";
import { catalogProviderFor, catalogRequestKey, findCatalogFixture } from "./catalog-fixture.js";
import { DEFAULT_TEST_ID } from "./constants.js";
import { flattenHeaders, getContext, getTestId } from "./helpers.js";
import {
  clampMaxBufferBytes,
  egressRefusedMessage,
  persistFixture,
  prepareEgressHeaders,
} from "./recorder.js";
import { sequenceRecordedError } from "./recorded-errors.js";
import { resolveUpstreamUrl, UnsafeUpstreamPathError } from "./url.js";
import { isAuthenticatedRequest, isRecognizedApiKeyHeader } from "./api-key-auth.js";
import { getDummyKeyMarker } from "./provider-auth.js";
import { readBodyIdle, upstreamTimeoutSignal } from "./video-proxy-shared.js";
import {
  resolveRequestDecisions,
  strictOverrideField,
  upstreamForMiss,
} from "./response/policy.js";
import { renderError } from "./response/errors.js";
import { writeErrorResponse } from "./sse-writer.js";

/** The request target with the `key` query parameter removed (for the journal and logs). */
function withoutKeyParam(rawUrl: string): string {
  const url = new URL(rawUrl, "http://aimock.local");
  if (!url.searchParams.has("key")) return rawUrl;
  url.searchParams.delete("key");
  return url.pathname + url.search;
}

/**
 * Serve or record a catalog GET. Returns true when this function wrote the
 * response, false when the caller should answer as before.
 *
 * @param pathname the compat-normalized path (selects the route and the key)
 */
export async function handleCatalogRecordReplay(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  fixtures: Fixture[],
  journal: Journal,
  defaults: HandlerDefaults,
  setCorsHeaders: (res: http.ServerResponse) => void,
): Promise<boolean> {
  if (req.method !== "GET") return false;
  const provider = catalogProviderFor(pathname, req.headers);
  if (!provider) return false;

  const rawUrl = req.url ?? pathname;
  const parsed = new URL(rawUrl, "http://aimock.local");
  const testId = getTestId(req);
  const key = catalogRequestKey({
    provider,
    pathname,
    searchParams: parsed.searchParams,
    testId: testId === DEFAULT_TEST_ID ? undefined : testId,
  });
  const context = getContext(req);
  const journalPath = withoutKeyParam(rawUrl);

  const fixture = findCatalogFixture(
    fixtures,
    key,
    context,
    journal.getFixtureMatchCountsForTest(testId),
  );
  if (fixture) {
    journal.incrementFixtureMatchCount(fixture, fixtures, testId);
    const response = fixture.response as { json: unknown; status?: number };
    const status = response.status ?? 200;
    setCorsHeaders(res);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(response.json));
    journal.add({
      method: "GET",
      path: journalPath,
      headers: flattenHeaders(req.headers),
      body: null,
      response: { status, fixture, source: "fixture" },
    });
    return true;
  }

  const record = defaults.record;
  const upstreamBase = record?.providers[provider];
  if (!record || !upstreamBase) return false;
  // Strict refuses to reach a provider; the catalog then answers as before.
  if (!upstreamForMiss(req, resolveRequestDecisions(defaults.strict, req.headers), upstreamBase))
    return false;

  setCorsHeaders(res);
  const status = await forwardAndRecord(req, res, {
    provider,
    key,
    context,
    upstreamBase,
    parsed,
    testId,
    fixtures,
    defaults,
  });
  // A client that left while the provider was answering got nothing, so it
  // gets no journal entry either (as on every other route).
  if (status === undefined) return true;
  journal.add({
    method: "GET",
    path: journalPath,
    headers: flattenHeaders(req.headers),
    body: null,
    response: {
      status,
      fixture: null,
      source: "proxy",
      ...strictOverrideField(defaults.strict, req.headers),
    },
  });
  return true;
}

/** The client closed its connection before any answer was written to it. */
function clientGone(res: http.ServerResponse): boolean {
  return !res.headersSent && (res.destroyed || res.writableEnded);
}

/** Answer with aimock's own 502 (or the given status); undefined when the client is gone. */
function proxyError(res: http.ServerResponse, status: number, message: string): number | undefined {
  if (clientGone(res)) return undefined;
  if (!res.headersSent) {
    writeErrorResponse(
      res,
      status,
      renderError("openai", "transport-failure", { message, type: "proxy_error" }).body,
    );
  } else if (!res.writableEnded) {
    res.destroy();
  }
  return status;
}

/** Credential values on the egress request, so an echo of one is never saved. */
function egressSecrets(headers: Record<string, string>, queryKey: string | null): string[] {
  const secrets = new Set<string>();
  for (const [name, value] of Object.entries(headers)) {
    if (!isRecognizedApiKeyHeader(name)) continue;
    secrets.add(value);
    const token = /^\s*(?:Bearer|Key|Basic)\s+(.+)$/i.exec(value);
    if (token) secrets.add(token[1].trim());
  }
  if (queryKey) secrets.add(queryKey);
  return [...secrets].filter((s) => s.length >= 8);
}

async function forwardAndRecord(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: {
    provider: CatalogProvider;
    key: CatalogRequestMatch;
    context: string | undefined;
    upstreamBase: string;
    parsed: URL;
    testId: string;
    fixtures: Fixture[];
    defaults: HandlerDefaults;
  },
): Promise<number | undefined> {
  const { provider, key, context, upstreamBase, parsed, testId, fixtures, defaults } = opts;
  const record = defaults.record!;
  const logger = defaults.logger;
  const configuredKey = record.providerKeys?.[provider];

  // The forwarded query: everything the client sent except aimock's own
  // `testId`. Gemini's `key` stays when it is the caller's real key, and is
  // dropped when it is a test credential (inbound auth on) or a placeholder
  // that aimock's configured key replaces.
  const forwardQuery = new URLSearchParams(parsed.searchParams);
  forwardQuery.delete("testId");
  const queryKey = forwardQuery.get("key");
  const keepQueryKey =
    queryKey !== null &&
    !isAuthenticatedRequest(req) &&
    !(configuredKey && queryKey.startsWith(getDummyKeyMarker()));
  if (!keepQueryKey) forwardQuery.delete("key");
  const search = forwardQuery.toString();

  let target: URL;
  try {
    // The raw request path, as the recorder forwards POSTs (`req.url`).
    target = resolveUpstreamUrl(upstreamBase, parsed.pathname + (search ? `?${search}` : ""));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof UnsafeUpstreamPathError) {
      logger.warn(`Refusing to proxy ${provider} catalog request: ${msg}`);
      writeErrorResponse(
        res,
        400,
        renderError("openai", "route-failure", {
          message: "Invalid request target",
          type: "invalid_request_error",
        }).body,
      );
      return 400;
    }
    logger.error(`Invalid upstream URL for provider "${provider}": ${upstreamBase} (${msg})`);
    return proxyError(res, 502, `Invalid upstream URL: ${upstreamBase}`);
  }

  const headers = prepareEgressHeaders(req, target, provider, configuredKey, upstreamBase);
  if (!headers) return proxyError(res, 502, egressRefusedMessage(req, provider));
  if (keepQueryKey && req.headers["x-goog-api-key"] === undefined) {
    // The caller's own key travels in the query; never add a second one.
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() === "x-goog-api-key") delete headers[name];
    }
  }

  logger.warn(`CATALOG GET — proxying to ${upstreamBase}${parsed.pathname}`);
  let status: number;
  let contentType: string;
  let body: Buffer;
  try {
    const upstreamRes = await fetch(target, {
      method: "GET",
      headers,
      // A redirect could name another origin; never follow it with credentials.
      redirect: "manual",
      signal: upstreamTimeoutSignal(record),
    });
    const read = await readBodyIdle(
      upstreamRes,
      record,
      clampMaxBufferBytes(record.maxProxyBufferBytes),
    );
    if (read.overCap) {
      return proxyError(res, 502, `Upstream catalog response exceeds the proxy buffer cap`);
    }
    status = upstreamRes.status;
    contentType = upstreamRes.headers.get("content-type") ?? "application/json";
    body = read.buf;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown proxy error";
    logger.error(`Catalog proxy request failed: ${msg}`);
    return proxyError(res, 502, `Proxy to upstream failed: ${msg}`);
  }

  // Save the answer before relaying it, so a failed write can be reported on
  // the relay. The relay itself is the provider's answer, byte for byte.
  const relayHeaders: Record<string, string> = { "Content-Type": contentType };
  if (!record.proxyOnly) {
    let text = body.toString("utf8");
    const warnings: string[] = [];
    for (const secret of egressSecrets(headers, queryKey)) {
      if (text.includes(secret)) {
        text = text.split(secret).join("[REDACTED]");
        warnings.push("A credential echoed in the provider's answer was replaced with [REDACTED]");
      }
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    if (json === undefined) {
      logger.warn(
        `Catalog answer from ${provider} (${status}, ${contentType}) is not JSON — relayed, not recorded`,
      );
      relayHeaders["X-AIMock-Record-Error"] = "catalog answer is not JSON; not recorded";
    } else {
      const fixture: Fixture = {
        match: {
          endpoint: "catalog",
          catalogRequest: key,
          ...(context !== undefined && { context }),
        },
        response: { json, status },
      };
      // A provider error is one answer in a sequence, as on every other
      // route: a retry goes to the provider and is recorded after it, and
      // replay answers the errors once each, then the answer that followed.
      if (status >= 400) sequenceRecordedError(fixture, fixtures);
      const result = persistFixture({
        record,
        providerKey: provider,
        testId,
        fixture,
        fixtures,
        warnings,
        logger,
      });
      if (result.kind === "failed") {
        relayHeaders["X-AIMock-Record-Error"] = result.error.replace(/[^\t\x20-\x7e]/g, "?");
      }
    }
  }

  if (clientGone(res)) return undefined;
  res.writeHead(status, relayHeaders);
  res.end(body);
  return status;
}
