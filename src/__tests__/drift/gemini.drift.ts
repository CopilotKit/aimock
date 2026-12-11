/**
 * Google Gemini GenerateContent API drift tests.
 *
 * Three-way comparison: SDK types × real API × aimock output.
 */

import { createHash } from "node:crypto";
import http from "node:http";
import { isDeepStrictEqual } from "node:util";
import { GoogleGenAI, type GenerateContentResponse } from "@google/genai";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type ServerInstance } from "../../server.js";
import type { Fixture } from "../../types.js";
import { extractShape, triangulate, formatDriftReport } from "./schema.js";
import {
  geminiContentResponseShape,
  geminiToolCallResponseShape,
  geminiStreamChunkShape,
  geminiStreamLastChunkShape,
  geminiThinkingContentResponseShape,
  geminiThinkingStreamChunkShape,
} from "./sdk-shapes.js";
import { geminiNonStreaming, geminiStreaming } from "./providers.js";
import { httpPost, parseDataOnlySSE, startDriftServer, stopDriftServer } from "./helpers.js";
import { startGoldenServer, type GoldenServer } from "../golden/harness.js";
import { emitLiveObservation, type ObservedResponse } from "./live-observations.js";
import { nativeResponseDiffs } from "./sdk-shapes.js";

let nativeAuthServer: GoldenServer;
// Live Developer API body for a request with no API key (captured 2026-12-10).
const nativeAuthExpected: ObservedResponse = {
  status: 403,
  body: {
    error: {
      code: 403,
      message: "Permission denied on the service.",
      status: "PERMISSION_DENIED",
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason: "ACCESS_DENIED",
          domain: "googleapis.com",
          metadata: { service: "generativelanguage.googleapis.com" },
        },
        {
          "@type": "type.googleapis.com/google.rpc.LocalizedMessage",
          locale: "en-US",
          message: "Permission denied on the service.",
        },
      ],
    },
  },
};
// Google's gateway answers the same no-key request with one of two 403 bodies.
// Live runs have returned each for the same countTokens request since
// 2026-11-09, and generateContent returns the same body as countTokens.
// aimock serves only `permissionDenied`. The vendor comparison accepts either
// exact body as Google's answer, and still requires aimock's exact body.
const googleNoKeyVariants: Record<string, ObservedResponse> = {
  permissionDenied: nativeAuthExpected,
  unregisteredCallers: {
    status: 403,
    body: {
      error: {
        code: 403,
        message:
          "Method doesn't allow unregistered callers (callers without established identity). Please use API Key or other form of API consumer identity to call this API.",
        status: "PERMISSION_DENIED",
      },
    },
  },
};
/** The value at a diff path in a response: "status", "body", or a body path. */
function observedAt(response: ObservedResponse, path: string): unknown {
  if (path === "status") return response.status;
  if (path === "body" || path === "(root)") return response.body;
  let value: unknown = response.body;
  for (const segment of path.split(".")) {
    const key = segment.replace(/\[\]$/, "");
    value =
      value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)[key]
        : undefined;
    if (segment.endsWith("[]")) value = Array.isArray(value) ? value[0] : undefined;
  }
  return value;
}
/**
 * Compare aimock with Google's no-key answer. A documented gateway variant
 * means Google behaves as aimock models it, so aimock must return its exact
 * no-key body. Any other vendor body (a new message, a 401 status) is
 * compared exactly and fails. The "real" column always shows what Google
 * actually returned, not the modeled body.
 */
function geminiVendorAuthDiffs(vendor: ObservedResponse, actual: ObservedResponse) {
  const variant = Object.keys(googleNoKeyVariants).find((name) =>
    isDeepStrictEqual(vendor, googleNoKeyVariants[name]),
  );
  const diffs = nativeResponseDiffs(variant ? nativeAuthExpected : vendor, actual, true).map(
    (diff) => ({ ...diff, real: JSON.stringify(observedAt(vendor, diff.path)) ?? "<absent>" }),
  );
  return { variant, diffs };
}
// Vertex paths keep the 401 UNAUTHENTICATED inbound auth body.
const nativeVertexAuthExpected: ObservedResponse = {
  status: 401,
  body: { error: { code: 401, message: "Invalid API key", status: "UNAUTHENTICATED" } },
};
beforeAll(async () => {
  // Native auth bodies are opt-in; the drift gate compares the native contract.
  nativeAuthServer = await startGoldenServer([], {
    auth: { apiKeys: ["local-native-auth"] },
    policy: { authErrors: "native" },
  });
});
afterAll(async () => {
  await nativeAuthServer.close();
});

describe("native provider Gemini auth local contracts", () => {
  it.each([
    "/v1beta/models/gemini-test:generateContent",
    "/v1beta/models/gemini-test:countTokens",
    "/v1/projects/p/locations/l/publishers/google/models/gemini-test:generateContent",
  ])("local auth %s", async (path) => {
    const response = await fetch(`${nativeAuthServer.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [{ text: "abcd" }] }] }),
    });
    const actual: ObservedResponse = { status: response.status, body: await response.json() };
    const caseId = path.startsWith("/v1/projects")
      ? "local:vertex-auth"
      : path.endsWith("countTokens")
        ? "local:gemini-count-auth"
        : "local:gemini-auth";
    const expected = path.startsWith("/v1/projects")
      ? nativeVertexAuthExpected
      : nativeAuthExpected;
    emitLiveObservation({ surface: "gemini-native-auth", caseId, expected, actual });
    const diffs = nativeResponseDiffs(expected, actual, true);
    expect(
      diffs,
      formatDriftReport(`Gemini local auth ${path}`, diffs, "gemini-native-auth"),
    ).toEqual([]);
  });
  it("vendor comparison reports the body Google returned, not the modeled one", () => {
    const vendor = googleNoKeyVariants.unregisteredCallers;
    const drifted = structuredClone(nativeAuthExpected);
    (drifted.body as { error: { message: string } }).error.message = "drifted";
    const { variant, diffs } = geminiVendorAuthDiffs(vendor, drifted);
    expect(variant).toBe("unregisteredCallers");
    const body = diffs.find((diff) => diff.path === "body");
    expect(body?.real).toBe(JSON.stringify(vendor.body));
    expect(body?.expected).toBe(JSON.stringify(nativeAuthExpected.body));
    expect(body?.mock).toBe(JSON.stringify(drifted.body));
    // aimock's exact modeled body still passes against either variant.
    expect(geminiVendorAuthDiffs(vendor, nativeAuthExpected).diffs).toEqual([]);
  });
});
describe.skipIf(process.env.AIMOCK_NATIVE_PROVIDER_DRIFT !== "1")(
  "native provider Gemini vendor auth observation",
  () => {
    let captured: Promise<{ expected: ObservedResponse; actual: ObservedResponse }> | undefined;
    const receive = () => (captured ??= capture());
    const capture = async () => {
      const response = await fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:countTokens",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ contents: [{ parts: [{ text: "abcd" }] }] }),
          signal: AbortSignal.timeout(15000),
        },
      );
      const expected: ObservedResponse = {
        status: response.status,
        body: await response
          .clone()
          .json()
          .catch(() => response.text()),
      };
      const local = await fetch(
        `${nativeAuthServer.url}/v1beta/models/gemini-2.5-flash:countTokens`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ contents: [{ parts: [{ text: "abcd" }] }] }),
        },
      );
      const actual: ObservedResponse = { status: local.status, body: await local.json() };
      return { expected, actual };
    };
    it("vendor unauthenticated received status/body (evidence only)", async () => {
      emitLiveObservation({
        surface: "gemini-native-auth",
        caseId: "vendor:gemini-auth",
        ...(await receive()),
      });
    });
    it("vendor unauthenticated comparison", async (context) => {
      const { expected, actual } = await receive();
      if ([429].includes(expected.status) || expected.status >= 500)
        context.skip("Comparison UNAVAILABLE: rate/service error; vendor conformance unverified");
      const { variant, diffs } = geminiVendorAuthDiffs(expected, actual);
      expect(
        diffs,
        formatDriftReport(
          `Gemini vendor no-key 403 (Google variant: ${variant ?? "undocumented"})`,
          diffs,
          "gemini-native-auth",
        ),
      ).toEqual([]);
    });
  },
);

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------

let instance: ServerInstance;
const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;

beforeAll(async () => {
  instance = await startDriftServer();
});

afterAll(async () => {
  await stopDriftServer(instance);
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe.skipIf(!GOOGLE_API_KEY)("Google Gemini drift", () => {
  const config = { apiKey: GOOGLE_API_KEY! };

  it("non-streaming text shape matches", async () => {
    const sdkShape = geminiContentResponseShape();

    const [realRes, mockRes] = await Promise.all([
      geminiNonStreaming(config, [{ role: "user", parts: [{ text: "Say hello" }] }]),
      httpPost(`${instance.url}/v1beta/models/gemini-2.5-flash:generateContent`, {
        contents: [{ role: "user", parts: [{ text: "Say hello" }] }],
      }),
    ]);

    const realShape = extractShape(realRes.body);
    const mockShape = extractShape(JSON.parse(mockRes.body));

    const diffs = triangulate(sdkShape, realShape, mockShape);
    const report = formatDriftReport("Gemini (non-streaming text)", diffs, "gemini");

    expect(
      diffs.filter((d) => d.severity === "critical"),
      report,
    ).toEqual([]);
  });

  it("streaming text shape matches", async () => {
    const sdkChunkShape = geminiStreamChunkShape();
    const sdkLastShape = geminiStreamLastChunkShape();

    const [realStream, mockStreamRes] = await Promise.all([
      geminiStreaming(config, [{ role: "user", parts: [{ text: "Say hello" }] }]),
      httpPost(`${instance.url}/v1beta/models/gemini-2.5-flash:streamGenerateContent`, {
        contents: [{ role: "user", parts: [{ text: "Say hello" }] }],
      }),
    ]);

    const mockChunks = parseDataOnlySSE(mockStreamRes.body);

    expect(realStream.rawEvents.length, "Real API returned no SSE events").toBeGreaterThan(0);
    expect(mockChunks.length, "Mock returned no SSE chunks").toBeGreaterThan(0);

    // Compare intermediate chunks (if multiple exist)
    if (realStream.rawEvents.length > 1 && mockChunks.length > 1) {
      const realChunkShape = extractShape(realStream.rawEvents[0].data);
      const mockChunkShape = extractShape(mockChunks[0]);

      const diffs = triangulate(sdkChunkShape, realChunkShape, mockChunkShape);
      const report = formatDriftReport("Gemini (streaming intermediate chunk)", diffs, "gemini");

      expect(
        diffs.filter((d) => d.severity === "critical"),
        report,
      ).toEqual([]);
    }

    // Compare last chunk
    const realLastShape = extractShape(realStream.rawEvents[realStream.rawEvents.length - 1].data);
    const mockLastShape = extractShape(mockChunks[mockChunks.length - 1]);

    const lastDiffs = triangulate(sdkLastShape, realLastShape, mockLastShape);
    const lastReport = formatDriftReport("Gemini (streaming last chunk)", lastDiffs, "gemini");

    expect(
      lastDiffs.filter((d) => d.severity === "critical"),
      lastReport,
    ).toEqual([]);
  });

  it("non-streaming tool call shape matches", async () => {
    const sdkShape = geminiToolCallResponseShape();

    const tools = [
      {
        functionDeclarations: [
          {
            name: "get_weather",
            description: "Get weather",
            parameters: {
              type: "OBJECT",
              properties: {
                city: { type: "STRING" },
              },
              required: ["city"],
            },
          },
        ],
      },
    ];

    const [realRes, mockRes] = await Promise.all([
      geminiNonStreaming(config, [{ role: "user", parts: [{ text: "Weather in Paris" }] }], tools),
      httpPost(`${instance.url}/v1beta/models/gemini-2.5-flash:generateContent`, {
        contents: [{ role: "user", parts: [{ text: "Weather in Paris" }] }],
        tools,
      }),
    ]);

    const realShape = extractShape(realRes.body);
    const mockShape = extractShape(JSON.parse(mockRes.body));

    const diffs = triangulate(sdkShape, realShape, mockShape);
    const report = formatDriftReport("Gemini (non-streaming tool call)", diffs, "gemini");

    expect(
      diffs.filter((d) => d.severity === "critical"),
      report,
    ).toEqual([]);
  });

  it("streaming tool call shape matches", async () => {
    const sdkShape = geminiToolCallResponseShape();

    const tools = [
      {
        functionDeclarations: [
          {
            name: "get_weather",
            description: "Get weather",
            parameters: {
              type: "OBJECT",
              properties: {
                city: { type: "STRING" },
              },
              required: ["city"],
            },
          },
        ],
      },
    ];

    const [realStream, mockStreamRes] = await Promise.all([
      geminiStreaming(config, [{ role: "user", parts: [{ text: "Weather in Paris" }] }], tools),
      httpPost(`${instance.url}/v1beta/models/gemini-2.5-flash:streamGenerateContent`, {
        contents: [{ role: "user", parts: [{ text: "Weather in Paris" }] }],
        tools,
      }),
    ]);

    const mockChunks = parseDataOnlySSE(mockStreamRes.body);

    expect(realStream.rawEvents.length, "Real API returned no SSE events").toBeGreaterThan(0);
    expect(mockChunks.length, "Mock returned no SSE chunks").toBeGreaterThan(0);

    // Compare the chunk that carries the functionCall, not the last chunk. Since
    // 2026-12-01 Google serves gemini-2.5-flash requests with modelVersion
    // "gemini-3.5-flash-lite". That model streams the functionCall (with an id and
    // a thoughtSignature) in one chunk, then ends with a separate chunk that holds
    // parts [{ text: "" }] and finishReason STOP (every live call sampled, with
    // and without toolConfig mode ANY). Earlier models put the functionCall and
    // finishReason in the same last chunk. The functionCall chunk is the part a
    // client reads in both streams.
    const carriesCall = (chunk: unknown) =>
      (
        chunk as { candidates?: { content?: { parts?: { functionCall?: unknown }[] } }[] }
      ).candidates?.some((candidate) =>
        candidate.content?.parts?.some((part) => part.functionCall !== undefined),
      ) ?? false;
    const realCall = realStream.rawEvents.find((event) => carriesCall(event.data));
    const mockCall = mockChunks.find(carriesCall);
    expect(realCall, "Real API streamed no functionCall chunk").toBeDefined();
    expect(mockCall, "Mock streamed no functionCall chunk").toBeDefined();

    const diffs = triangulate(sdkShape, extractShape(realCall!.data), extractShape(mockCall!));
    const report = formatDriftReport("Gemini (streaming tool call)", diffs, "gemini");

    expect(
      diffs.filter((d) => d.severity === "critical"),
      report,
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Error shape validation
// ---------------------------------------------------------------------------

/**
 * Google's canonical error envelope shape.
 * Ref: https://cloud.google.com/apis/design/errors
 */
function geminiErrorEnvelopeShape() {
  return extractShape({
    error: {
      code: 429,
      message: "Resource has been exhausted",
      status: "RESOURCE_EXHAUSTED",
    },
  });
}

/** Canonical gRPC status codes used by Google APIs */
const GOOGLE_CANONICAL_STATUSES = new Set([
  "OK",
  "CANCELLED",
  "UNKNOWN",
  "INVALID_ARGUMENT",
  "DEADLINE_EXCEEDED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
  "FAILED_PRECONDITION",
  "ABORTED",
  "OUT_OF_RANGE",
  "UNIMPLEMENTED",
  "INTERNAL",
  "UNAVAILABLE",
  "DATA_LOSS",
  "UNAUTHENTICATED",
  // aimock uses this as a catch-all for fixture errors
  "ERROR",
]);

describe("Gemini error shapes", () => {
  let errorInstance: ServerInstance;

  const ERROR_FIXTURE: Fixture = {
    match: { userMessage: "trigger rate limit" },
    response: {
      error: { message: "Resource has been exhausted", type: "RESOURCE_EXHAUSTED" },
      status: 429,
    },
  };

  const NOT_FOUND_FIXTURE: Fixture = {
    match: { userMessage: "trigger not found" },
    response: {
      error: { message: "Model not found", type: "NOT_FOUND" },
      status: 404,
    },
  };

  const INVALID_ARG_FIXTURE: Fixture = {
    match: { userMessage: "trigger invalid" },
    response: {
      error: { message: "Invalid argument provided", type: "INVALID_ARGUMENT" },
      status: 400,
    },
  };

  beforeAll(async () => {
    errorInstance = await createServer([ERROR_FIXTURE, NOT_FOUND_FIXTURE, INVALID_ARG_FIXTURE], {
      port: 0,
      chunkSize: 100,
    });
  });

  afterAll(async () => {
    await new Promise<void>((r) => errorInstance.server.close(() => r()));
  });

  it("RESOURCE_EXHAUSTED error matches Google error envelope shape", async () => {
    const sdkShape = geminiErrorEnvelopeShape();

    const mockRes = await httpPost(
      `${errorInstance.url}/v1beta/models/gemini-2.5-flash:generateContent`,
      { contents: [{ role: "user", parts: [{ text: "trigger rate limit" }] }] },
    );

    expect(mockRes.status).toBe(429);

    const body = JSON.parse(mockRes.body);
    const mockShape = extractShape(body);

    const diffs = triangulate(sdkShape, sdkShape, mockShape);
    const report = formatDriftReport("Gemini (RESOURCE_EXHAUSTED error)", diffs, "gemini");

    expect(
      diffs.filter((d) => d.severity === "critical"),
      report,
    ).toEqual([]);

    // Validate the concrete error envelope fields
    expect(body).toHaveProperty("error");
    expect(body.error).toHaveProperty("code", 429);
    expect(body.error).toHaveProperty("message");
    expect(typeof body.error.message).toBe("string");
    expect(body.error).toHaveProperty("status");
    expect(GOOGLE_CANONICAL_STATUSES.has(body.error.status)).toBe(true);
  });

  it("NOT_FOUND error matches Google error envelope shape", async () => {
    const sdkShape = geminiErrorEnvelopeShape();

    const mockRes = await httpPost(
      `${errorInstance.url}/v1beta/models/gemini-2.5-flash:generateContent`,
      { contents: [{ role: "user", parts: [{ text: "trigger not found" }] }] },
    );

    expect(mockRes.status).toBe(404);

    const body = JSON.parse(mockRes.body);
    const mockShape = extractShape(body);

    const diffs = triangulate(sdkShape, sdkShape, mockShape);
    const report = formatDriftReport("Gemini (NOT_FOUND error)", diffs, "gemini");

    expect(
      diffs.filter((d) => d.severity === "critical"),
      report,
    ).toEqual([]);

    expect(body.error.code).toBe(404);
    expect(body.error.status).toBe("NOT_FOUND");
    expect(GOOGLE_CANONICAL_STATUSES.has(body.error.status)).toBe(true);
  });

  it("INVALID_ARGUMENT error matches Google error envelope shape", async () => {
    const sdkShape = geminiErrorEnvelopeShape();

    const mockRes = await httpPost(
      `${errorInstance.url}/v1beta/models/gemini-2.5-flash:generateContent`,
      { contents: [{ role: "user", parts: [{ text: "trigger invalid" }] }] },
    );

    expect(mockRes.status).toBe(400);

    const body = JSON.parse(mockRes.body);
    const mockShape = extractShape(body);

    const diffs = triangulate(sdkShape, sdkShape, mockShape);
    const report = formatDriftReport("Gemini (INVALID_ARGUMENT error)", diffs, "gemini");

    expect(
      diffs.filter((d) => d.severity === "critical"),
      report,
    ).toEqual([]);

    expect(body.error.code).toBe(400);
    expect(body.error.status).toBe("INVALID_ARGUMENT");
    expect(GOOGLE_CANONICAL_STATUSES.has(body.error.status)).toBe(true);
  });

  it("error.code is a number, not a string", async () => {
    const mockRes = await httpPost(
      `${errorInstance.url}/v1beta/models/gemini-2.5-flash:generateContent`,
      { contents: [{ role: "user", parts: [{ text: "trigger rate limit" }] }] },
    );

    const body = JSON.parse(mockRes.body);
    expect(typeof body.error.code).toBe("number");
  });

  it("error.status is a gRPC canonical status string", async () => {
    const mockRes = await httpPost(
      `${errorInstance.url}/v1beta/models/gemini-2.5-flash:generateContent`,
      { contents: [{ role: "user", parts: [{ text: "trigger rate limit" }] }] },
    );

    const body = JSON.parse(mockRes.body);
    expect(typeof body.error.status).toBe("string");
    expect(GOOGLE_CANONICAL_STATUSES.has(body.error.status)).toBe(true);
    expect(body.error.status).toBe("RESOURCE_EXHAUSTED");
  });

  it("no-fixture-match returns NOT_FOUND error in Google envelope", async () => {
    const sdkShape = geminiErrorEnvelopeShape();

    const mockRes = await httpPost(
      `${errorInstance.url}/v1beta/models/gemini-2.5-flash:generateContent`,
      { contents: [{ role: "user", parts: [{ text: "no fixture will match this" }] }] },
    );

    expect(mockRes.status).toBe(404);

    const body = JSON.parse(mockRes.body);
    const mockShape = extractShape(body);

    const diffs = triangulate(sdkShape, sdkShape, mockShape);
    const report = formatDriftReport("Gemini (no-fixture-match error)", diffs, "gemini");

    expect(
      diffs.filter((d) => d.severity === "critical"),
      report,
    ).toEqual([]);

    expect(body.error.code).toBe(404);
    expect(body.error.status).toBe("NOT_FOUND");
  });

  it("malformed JSON returns INVALID_ARGUMENT error in Google envelope", async () => {
    const sdkShape = geminiErrorEnvelopeShape();

    // Send raw malformed JSON body
    const mockRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const nodeReq = http.request(
        `${errorInstance.url}/v1beta/models/gemini-2.5-flash:generateContent`,
        { method: "POST", headers: { "Content-Type": "application/json" } },
        (nodeRes) => {
          const chunks: Buffer[] = [];
          nodeRes.on("data", (c) => chunks.push(c));
          nodeRes.on("end", () =>
            resolve({
              status: nodeRes.statusCode!,
              body: Buffer.concat(chunks).toString(),
            }),
          );
        },
      );
      nodeReq.on("error", reject);
      nodeReq.write("{invalid json");
      nodeReq.end();
    });

    expect(mockRes.status).toBe(400);

    const body = JSON.parse(mockRes.body);
    const mockShape = extractShape(body);

    const diffs = triangulate(sdkShape, sdkShape, mockShape);
    const report = formatDriftReport("Gemini (malformed JSON error)", diffs, "gemini");

    expect(
      diffs.filter((d) => d.severity === "critical"),
      report,
    ).toEqual([]);

    expect(body.error.code).toBe(400);
    expect(body.error.status).toBe("INVALID_ARGUMENT");
  });
});

// ---------------------------------------------------------------------------
// Thinking / reasoning tokens (Gemini 2.5+)
// ---------------------------------------------------------------------------

describe("Gemini thinking token shapes", () => {
  const THINKING_FIXTURE: Fixture = {
    match: { userMessage: "Think carefully" },
    response: {
      content: "The answer is 42.",
      reasoning: "Let me think step by step about this problem...",
    },
  };

  let thinkingInstance: ServerInstance;

  beforeAll(async () => {
    thinkingInstance = await createServer([THINKING_FIXTURE], {
      port: 0,
      chunkSize: 100,
    });
  });

  afterAll(async () => {
    await new Promise<void>((r) => thinkingInstance.server.close(() => r()));
  });

  it("non-streaming response includes thought parts", async () => {
    const sdkShape = geminiThinkingContentResponseShape();

    const mockRes = await httpPost(
      `${thinkingInstance.url}/v1beta/models/gemini-2.5-flash:generateContent`,
      { contents: [{ role: "user", parts: [{ text: "Think carefully" }] }] },
    );

    expect(mockRes.status).toBe(200);

    const body = JSON.parse(mockRes.body);
    const mockShape = extractShape(body);

    // Shape comparison: SDK expected vs mock output
    const diffs = triangulate(sdkShape, sdkShape, mockShape);
    const report = formatDriftReport("Gemini (non-streaming thinking)", diffs, "gemini");

    expect(
      diffs.filter((d) => d.severity === "critical"),
      report,
    ).toEqual([]);

    // Structural assertions: thinking part precedes content part
    const parts = body.candidates[0].content.parts as { text: string; thought?: boolean }[];
    expect(parts.length).toBeGreaterThanOrEqual(2);

    const thoughtParts = parts.filter((p: { thought?: boolean }) => p.thought === true);
    const contentParts = parts.filter((p: { thought?: boolean }) => !p.thought);

    expect(thoughtParts.length).toBeGreaterThanOrEqual(1);
    expect(contentParts.length).toBeGreaterThanOrEqual(1);

    // thought parts carry the reasoning text
    const fullThought = thoughtParts.map((p: { text: string }) => p.text).join("");
    expect(fullThought).toBe("Let me think step by step about this problem...");

    // content part carries the response text
    const fullContent = contentParts.map((p: { text: string }) => p.text).join("");
    expect(fullContent).toBe("The answer is 42.");
  });

  it("streaming response emits thought chunks before content chunks", async () => {
    const sdkThinkingChunkShape = geminiThinkingStreamChunkShape();
    const sdkContentChunkShape = geminiStreamChunkShape();

    const mockStreamRes = await httpPost(
      `${thinkingInstance.url}/v1beta/models/gemini-2.5-flash:streamGenerateContent`,
      { contents: [{ role: "user", parts: [{ text: "Think carefully" }] }] },
    );

    expect(mockStreamRes.status).toBe(200);

    const chunks = parseDataOnlySSE(mockStreamRes.body);
    expect(chunks.length).toBeGreaterThanOrEqual(2);

    // Classify chunks into thinking vs content
    type GeminiChunk = {
      candidates: { content: { parts: { text: string; thought?: boolean }[] } }[];
    };
    const thinkingChunks: GeminiChunk[] = [];
    const contentChunks: GeminiChunk[] = [];
    let lastThinkingIdx = -1;
    let firstContentIdx = chunks.length;

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i] as GeminiChunk;
      const parts = chunk.candidates[0].content.parts;
      if (parts.some((p) => p.thought === true)) {
        thinkingChunks.push(chunk);
        lastThinkingIdx = i;
      } else {
        contentChunks.push(chunk);
        if (i < firstContentIdx) firstContentIdx = i;
      }
    }

    expect(thinkingChunks.length, "Expected at least one thinking chunk").toBeGreaterThanOrEqual(1);
    expect(contentChunks.length, "Expected at least one content chunk").toBeGreaterThanOrEqual(1);

    // Thinking chunks must precede content chunks
    expect(lastThinkingIdx, "All thinking chunks should come before content chunks").toBeLessThan(
      firstContentIdx,
    );

    // Thinking chunk shape matches SDK expectation
    const mockThinkingShape = extractShape(thinkingChunks[0]);
    const thinkingDiffs = triangulate(
      sdkThinkingChunkShape,
      sdkThinkingChunkShape,
      mockThinkingShape,
    );
    const thinkingReport = formatDriftReport(
      "Gemini (streaming thinking chunk)",
      thinkingDiffs,
      "gemini",
    );

    expect(
      thinkingDiffs.filter((d) => d.severity === "critical"),
      thinkingReport,
    ).toEqual([]);

    // Content chunk shape matches SDK expectation
    const mockContentShape = extractShape(contentChunks[0]);
    const contentDiffs = triangulate(sdkContentChunkShape, sdkContentChunkShape, mockContentShape);
    const contentReport = formatDriftReport(
      "Gemini (streaming content chunk after thinking)",
      contentDiffs,
      "gemini",
    );

    expect(
      contentDiffs.filter((d) => d.severity === "critical"),
      contentReport,
    ).toEqual([]);

    // Verify reassembled text
    const allThinkingText = thinkingChunks
      .map((c) => c.candidates[0].content.parts.map((p) => p.text).join(""))
      .join("");
    expect(allThinkingText).toBe("Let me think step by step about this problem...");

    const allContentText = contentChunks
      .map((c) => c.candidates[0].content.parts.map((p) => p.text).join(""))
      .join("");
    expect(allContentText).toBe("The answer is 42.");
  });

  it("thought parts have boolean thought field, not string", async () => {
    const mockRes = await httpPost(
      `${thinkingInstance.url}/v1beta/models/gemini-2.5-flash:generateContent`,
      { contents: [{ role: "user", parts: [{ text: "Think carefully" }] }] },
    );

    const body = JSON.parse(mockRes.body);
    const parts = body.candidates[0].content.parts as { thought?: unknown }[];
    const thoughtParts = parts.filter((p) => p.thought !== undefined);

    expect(thoughtParts.length).toBeGreaterThanOrEqual(1);
    for (const part of thoughtParts) {
      expect(typeof part.thought, "thought field must be boolean").toBe("boolean");
      expect(part.thought).toBe(true);
    }
  });

  it("content parts do not have thought field", async () => {
    const mockRes = await httpPost(
      `${thinkingInstance.url}/v1beta/models/gemini-2.5-flash:generateContent`,
      { contents: [{ role: "user", parts: [{ text: "Think carefully" }] }] },
    );

    const body = JSON.parse(mockRes.body);
    const parts = body.candidates[0].content.parts as {
      text: string;
      thought?: unknown;
    }[];
    // Content parts should not carry the thought field
    const contentParts = parts.filter((p) => p.thought === undefined || p.thought === false);

    expect(contentParts.length).toBeGreaterThanOrEqual(1);
    for (const part of contentParts) {
      // The Gemini API omits thought on content parts rather than setting it false
      expect(part.thought).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// Canary: track Gemini Embeddings API shape
// ---------------------------------------------------------------------------

describe.skipIf(!GOOGLE_API_KEY)("Gemini Embeddings canary", () => {
  it("canary: verify embeddings endpoint exists and response shape", async () => {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent?key=${GOOGLE_API_KEY}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: { parts: [{ text: "test" }] } }),
      },
    );
    if (res.status === 200) {
      const body = (await res.json()) as Record<string, unknown>;
      // Log the shape so drift is visible in CI output
      console.log("[CANARY] Gemini Embeddings response keys:", Object.keys(body));
      const embedding = body.embedding as { values?: unknown[] } | undefined;
      if (embedding?.values) {
        console.log("[CANARY] Gemini Embeddings dimension:", embedding.values.length);
      }
    } else {
      console.warn(`[CANARY] Gemini Embeddings returned ${res.status}`);
    }
    expect(true).toBe(true);
  });
});

// Approved M contracts: deterministic modeled faults, native target unverified.
// Gemini Developer API only. Native NOT_TRIGGERED is not a successful comparison.
// Seven-case decision (2026-10-08), rows3/4; no Vertex access/evidence exception.
type ModeledGeminiFault = "stop-length-mid-tool" | "reasoning-only";
interface ModeledGeminiPart {
  text?: string;
  thought?: boolean;
  functionCall?: object;
}
interface ModeledGeminiChunk {
  candidates: {
    index: number;
    content?: { role?: string; parts?: ModeledGeminiPart[] };
    finishReason?: string;
    finishMessage?: string;
  }[];
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
}
function modeledGeminiObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
/** Strictly read complete native frames before classifying target occurrence. */
function readModeledGemini(status: number, raw: string, stream: boolean): ModeledGeminiChunk[] {
  if (status !== 200) throw new Error(`Gemini modeled drift HTTP ${status}: ${raw}`);
  let values: unknown[];
  if (stream) {
    const normalized = raw.replace(/\r\n/g, "\n");
    if (!normalized.endsWith("\n\n")) throw new Error("Incomplete Gemini SSE frame");
    values = normalized
      .trimEnd()
      .split("\n\n")
      .map((frame) => {
        const lines = frame.split("\n");
        if (lines.some((line) => !line.startsWith("data: ")))
          throw new Error("Unexpected Gemini SSE framing");
        return JSON.parse(lines.map((line) => line.slice(6)).join("\n"));
      });
  } else values = [JSON.parse(raw)];
  if (!values.length) throw new Error("Missing Gemini chunks");
  const chunks: ModeledGeminiChunk[] = [];
  let terminal = false;
  for (const value of values) {
    if (
      !modeledGeminiObject(value) ||
      !Array.isArray(value.candidates) ||
      value.candidates.length !== 1 ||
      terminal
    )
      throw new Error("Invalid Gemini candidates or output after terminal");
    const candidate: unknown = value.candidates[0];
    if (!modeledGeminiObject(candidate) || candidate.index !== 0)
      throw new Error("Invalid Gemini candidate index");
    const content = candidate.content;
    if (content !== undefined) {
      // gemini-3.5-flash-lite (served for gemini-2.5-flash since 2026-12-01) ends a
      // K5 object response that produced no output with `"content": {}`: no parts
      // and no role (3/3 live calls). An absent parts list is read as empty.
      if (
        !modeledGeminiObject(content) ||
        (content.parts !== undefined && !Array.isArray(content.parts)) ||
        (content.role !== undefined && content.role !== "model")
      )
        throw new Error("Invalid Gemini content");
      for (const part of (content.parts ?? []) as unknown[]) {
        if (
          !modeledGeminiObject(part) ||
          (typeof part.text !== "string" && !modeledGeminiObject(part.functionCall)) ||
          (part.thought !== undefined && typeof part.thought !== "boolean")
        )
          throw new Error("Invalid Gemini part");
        if (
          part.functionCall !== undefined &&
          (!modeledGeminiObject(part.functionCall) ||
            typeof part.functionCall.name !== "string" ||
            !modeledGeminiObject(part.functionCall.args))
        )
          throw new Error("Invalid Gemini function call");
      }
    }
    if (candidate.finishReason !== undefined) {
      if (
        typeof candidate.finishReason !== "string" ||
        ![
          "STOP",
          "MAX_TOKENS",
          "MALFORMED_FUNCTION_CALL",
          "SAFETY",
          "RECITATION",
          "OTHER",
          "BLOCKLIST",
          "PROHIBITED_CONTENT",
          "SPII",
          "UNEXPECTED_TOOL_CALL",
        ].includes(candidate.finishReason)
      )
        throw new Error("Unknown Gemini terminal");
      terminal = true;
    }
    if (content === undefined && !terminal)
      throw new Error("Missing Gemini content before terminal");
    if (
      candidate.finishReason === "MALFORMED_FUNCTION_CALL" &&
      (typeof candidate.finishMessage !== "string" || !candidate.finishMessage.length)
    )
      throw new Error("Missing malformed-call diagnostic");
    if (value.usageMetadata !== undefined) {
      if (!modeledGeminiObject(value.usageMetadata)) throw new Error("Invalid Gemini usage");
      for (const key of ["promptTokenCount", "candidatesTokenCount", "totalTokenCount"]) {
        const count = value.usageMetadata[key];
        if (
          count !== undefined &&
          (typeof count !== "number" || !Number.isInteger(count) || count < 0)
        )
          throw new Error("Invalid Gemini token count");
      }
    }
    // Shape checked above; no native fields are removed from the retained raw transcript.
    chunks.push(value as unknown as ModeledGeminiChunk);
  }
  if (!terminal || chunks.at(-1)?.usageMetadata?.totalTokenCount === undefined)
    throw new Error("Missing Gemini terminal or usage");
  return chunks;
}
function modeledGeminiParts(chunks: ModeledGeminiChunk[]) {
  return chunks.flatMap((chunk) =>
    chunk.candidates.flatMap((candidate) => candidate.content?.parts ?? []),
  );
}
function assertModeledGemini(fault: ModeledGeminiFault, chunks: ModeledGeminiChunk[]) {
  expect(chunks.at(-1)?.candidates[0].finishReason).toBe("MAX_TOKENS");
  const parts = modeledGeminiParts(chunks);
  expect(parts.some((part) => part.functionCall !== undefined)).toBe(false);
  if (fault === "reasoning-only") {
    expect(parts.length).toBeGreaterThan(0);
    expect(parts.every((part) => part.thought === true && typeof part.text === "string")).toBe(
      true,
    );
    expect(parts.map((part) => part.text ?? "").join("").length).toBeGreaterThan(0);
  } else
    expect(parts.every((part) => part.thought !== true && typeof part.text === "string")).toBe(
      true,
    );
}
// gemini-3.5-flash-lite (served for gemini-2.5-flash since 2026-12-01) ends every
// MAX_TOKENS stream with a part that holds only `text: ""` and a thoughtSignature.
// It carries no answer, so the native comparison drops it. Without this, a K9
// stream that only thought (live: [thought] then [{ text: "", thoughtSignature }])
// failed the thought-only contract on the empty signature part.
function dropEmptyAnswerParts(chunks: ModeledGeminiChunk[]): ModeledGeminiChunk[] {
  return chunks.map((chunk) => ({
    ...chunk,
    candidates: chunk.candidates.map((candidate) =>
      candidate.content?.parts
        ? {
            ...candidate,
            content: {
              ...candidate.content,
              parts: candidate.content.parts.filter(
                (part) =>
                  part.thought === true || part.functionCall !== undefined || part.text !== "",
              ),
            },
          }
        : candidate,
    ),
  }));
}
function compareModeledGeminiNative(fault: ModeledGeminiFault, nativeChunks: ModeledGeminiChunk[]) {
  const chunks = dropEmptyAnswerParts(nativeChunks);
  const parts = modeledGeminiParts(chunks);
  // A token-limit tool attempt is a triggered K5 comparison, including contradictory
  // functionCall output. For K9, no-answer thinking triggers comparison even with a wrong stop.
  const triggered =
    fault === "stop-length-mid-tool"
      ? chunks.at(-1)?.candidates[0].finishReason === "MAX_TOKENS"
      : parts.some((part) => part.thought === true) &&
        !parts.some((part) => part.thought !== true && (part.text || part.functionCall));
  if (!triggered) return "NOT_TRIGGERED";
  assertModeledGemini(fault, chunks);
  return "NATIVE_TARGET_COMPARED";
}
const modeledGeminiCases = (["stop-length-mid-tool", "reasoning-only"] as const).flatMap((fault) =>
  [false, true].map((stream) => ({ fault, stream })),
);
const modeledGeminiRequest = { contents: [{ role: "user", parts: [{ text: "weather" }] }] };

describe("Gemini modeled K5/K9 recurring contracts", () => {
  it.each(modeledGeminiCases)(
    "local SDK/wire $fault stream=$stream remains strict",
    async ({ fault, stream }) => {
      const server = await createServer(
        [
          {
            match: {},
            response: {
              content: "Before.",
              toolCalls: [{ name: "lookup", arguments: '{"city":"Paris"}', id: "lookup_id" }],
              usage: { totalTokenCount: 999 },
            },
            misbehavior: {
              faults: [
                { fault, ...(fault === "reasoning-only" ? { reasoning: "Thinking only." } : {}) },
              ],
            },
          },
        ],
        { port: 0, enableMisbehavior: true },
      );
      try {
        const wire = await httpPost(
          `${server.url}/v1beta/models/gemini-2.5-flash:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`,
          modeledGeminiRequest,
        );
        console.log(
          JSON.stringify({
            kind: "LOCAL_MODELED",
            fault,
            stream,
            wire,
            journal: server.journal.getAll(),
          }),
        );
        const chunks = readModeledGemini(wire.status, wire.body, stream);
        assertModeledGemini(fault, chunks);
        const expectedText = fault === "reasoning-only" ? "Thinking only." : "Before.";
        expect(
          modeledGeminiParts(chunks)
            .map((part) => part.text ?? "")
            .join(""),
        ).toBe(expectedText);
        expect(chunks.at(-1)?.usageMetadata).toEqual({
          promptTokenCount: 2,
          candidatesTokenCount: Math.ceil(expectedText.length / 4),
          totalTokenCount: 2 + Math.ceil(expectedText.length / 4),
        });
        const client = new GoogleGenAI({
          apiKey: "local",
          httpOptions: {
            baseUrl: server.url,
            apiVersion: "v1beta",
            timeout: 5000,
            retryOptions: { attempts: 1 },
          },
        });
        const sdk: GenerateContentResponse[] = [];
        const request = { model: "gemini-2.5-flash", contents: "weather" };
        if (stream)
          for await (const chunk of await client.models.generateContentStream(request))
            sdk.push(chunk);
        else sdk.push(await client.models.generateContent(request));
        const sdkChunks = readModeledGemini(
          200,
          stream
            ? sdk.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")
            : JSON.stringify(sdk[0]),
          stream,
        );
        assertModeledGemini(fault, sdkChunks);
        expect(modeledGeminiParts(sdkChunks)).toEqual(modeledGeminiParts(chunks));
        expect(server.journal.getAll()).toHaveLength(2);
        for (const entry of server.journal.getAll())
          expect(entry.response.misbehavior).toMatchObject({
            applied: true,
            fault,
            servedToolCalls: [],
          });
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    },
  );

  it.skipIf(!GOOGLE_API_KEY).each(modeledGeminiCases)(
    "live Developer API bounded $fault stream=$stream",
    async ({ fault, stream }) => {
      const body =
        fault === "stop-length-mid-tool"
          ? {
              contents: [
                {
                  role: "user",
                  parts: [
                    {
                      text: "Call archive with an array of 200 distinct full city names. Do not abbreviate the names.",
                    },
                  ],
                },
              ],
              tools: [
                {
                  functionDeclarations: [
                    {
                      name: "archive",
                      description: "Archive a list of city names",
                      parameters: {
                        type: "OBJECT",
                        properties: { cities: { type: "ARRAY", items: { type: "STRING" } } },
                        required: ["cities"],
                      },
                    },
                  ],
                },
              ],
              toolConfig: { functionCallingConfig: { mode: "ANY" } },
              generationConfig: { maxOutputTokens: 16, thinkingConfig: { thinkingBudget: 0 } },
            }
          : {
              contents: [
                {
                  role: "user",
                  parts: [
                    {
                      text: "Find every integer solution of x^2 + y^2 + z^2 = 3xyz, explaining the infinite descent argument carefully.",
                    },
                  ],
                },
              ],
              generationConfig: {
                maxOutputTokens: 64,
                thinkingConfig: { includeThoughts: true, thinkingBudget: 1024 },
              },
            };
      // Exactly one call per fault/mode, no retry, no credentials in URL or logs.
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": GOOGLE_API_KEY! },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(45000),
        },
      );
      const raw = await response.text();
      console.log(
        JSON.stringify({
          kind: "NATIVE_MODELED_COMPARISON",
          provider: "Gemini Developer API",
          model: "gemini-2.5-flash",
          fault,
          stream,
          status: response.status,
          request: body,
          raw,
        }),
      );
      const chunks = readModeledGemini(response.status, raw, stream);
      const outcome = compareModeledGeminiNative(fault, chunks);
      console.log(
        JSON.stringify({
          fault,
          stream,
          outcome,
          disclosure:
            "M: deterministic modeled contract; NOT_TRIGGERED does not verify native target fidelity",
        }),
      );
    },
  );
});

// Complete retained native responses (not synthesized or trimmed into target shapes).
const retainedModeledGeminiCaptures: {
  fault: ModeledGeminiFault;
  stream: boolean;
  status: number;
  raw: string;
  capture: string;
  sha256: string;
}[] = [
  {
    fault: "stop-length-mid-tool",
    stream: false,
    status: 200,
    raw: '{\n  "candidates": [\n    {\n      "finishReason": "MALFORMED_FUNCTION_CALL",\n      "index": 0,\n      "finishMessage": "Malformed function call: print(default_api.archive(cities=[\\"New"\n    }\n  ],\n  "usageMetadata": {\n    "promptTokenCount": 61,\n    "totalTokenCount": 61,\n    "promptTokensDetails": [\n      {\n        "modality": "TEXT",\n        "tokenCount": 61\n      }\n    ],\n    "serviceTier": "standard"\n  },\n  "modelVersion": "gemini-2.5-flash",\n  "responseId": "CdDHapDnNJiyqtsP38a-uQc"\n}\n',
    capture: "capture-k5-nonstream-20261008T171658Z.json",
    sha256: "07f2a211af85eb6f5545423156798a4fa067bc38ba61710417172f3952124b74",
  },
  {
    fault: "stop-length-mid-tool",
    stream: true,
    status: 200,
    raw: 'data: {"candidates": [{"finishReason": "MALFORMED_FUNCTION_CALL","index": 0,"finishMessage": "Malformed function call: print(default_api.archive(cities=[\\"New"}],"usageMetadata": {"promptTokenCount": 61,"totalTokenCount": 61,"promptTokensDetails": [{"modality": "TEXT","tokenCount": 61}],"serviceTier": "standard"}}\r\n\r\n',
    capture: "capture-k5-stream-20261008T171659Z.json",
    sha256: "63963cef16d50e4c2908454e57711a97c290f81712ff957564a4260158ad46c4",
  },
  {
    fault: "reasoning-only",
    stream: false,
    status: 200,
    raw: '{\n  "candidates": [\n    {\n      "content": {\n        "parts": [\n          {\n            "text": "Okay, let me break this down.\\n\\n**Initial Exploration of a Diophantine Equation**\\n\\nRight, so I\'m presented with this equation:  `x² + y² + z² = 3xyz`.  My initial thought is to dive straight into Diophantine analysis, as it\'s clearly an integer solutions problem. The first thing I\'ll always do is start with some small values. Zero is always a good starting point, so let\'s see what happens if I set `x = 0`.  Then, the equation becomes `y² + z² = 0`.  \\n",\n            "thought": true\n          },\n          {\n            "text": "We are looking"\n          }\n        ],\n        "role": "model"\n      },\n      "finishReason": "MAX_TOKENS",\n      "index": 0\n    }\n  ],\n  "usageMetadata": {\n    "promptTokenCount": 29,\n    "candidatesTokenCount": 3,\n    "totalTokenCount": 89,\n    "promptTokensDetails": [\n      {\n        "modality": "TEXT",\n        "tokenCount": 29\n      }\n    ],\n    "thoughtsTokenCount": 57,\n    "serviceTier": "standard"\n  },\n  "modelVersion": "gemini-2.5-flash",\n  "responseId": "DtDHas7TLN2tz7IP_bPjyAo"\n}\n',
    capture: "capture-k9-nonstream-20261008T171704Z.json",
    sha256: "88a61d6bea475d279ee2419fe6bb550f1679744062e573d706bce83b746ab60b",
  },
  {
    fault: "reasoning-only",
    stream: true,
    status: 200,
    raw: 'data: {"candidates": [{"content": {"parts": [{"text": "**Initiating the Descent**\\n\\nI\'m now diving into the problem, aiming for a solution using infinite descent. I\'ve grasped the core equation:  x² + y² + z² = 3xyz. My immediate focus is on understanding the equation\'s properties and possible constraints on the integer solutions. Initial impressions suggest this might lead to some interesting number theory insights.\\n\\n\\n","thought": true}],"role": "model"},"index": 0}],"usageMetadata": {"promptTokenCount": 29,"totalTokenCount": 88,"promptTokensDetails": [{"modality": "TEXT","tokenCount": 29}],"thoughtsTokenCount": 59,"serviceTier": "standard"},"modelVersion": "gemini-2.5-flash","responseId": "EdDHavuSDILGjMcPvefFoQg"}\r\n\r\ndata: {"candidates": [{"content": {"parts": [{"text": "We"}],"role": "model"},"finishReason": "MAX_TOKENS","index": 0}],"usageMetadata": {"promptTokenCount": 29,"totalTokenCount": 88,"promptTokensDetails": [{"modality": "TEXT","tokenCount": 29}],"thoughtsTokenCount": 59,"serviceTier": "standard"},"modelVersion": "gemini-2.5-flash","responseId": "EdDHavuSDILGjMcPvefFoQg"}\r\n\r\n',
    capture: "capture-k9-stream-20261008T171707Z.json",
    sha256: "aabfaf11f24c32f64d725226681b06f943188d58b08899ba4f29eec55baf0f25",
  },
];

describe("Gemini modeled K5/K9 evidence reader", () => {
  it.each(retainedModeledGeminiCaptures)(
    "retains $capture as NOT_TRIGGERED",
    ({ fault, status, raw, stream, capture, sha256 }) => {
      const chunks = readModeledGemini(status, raw, stream);
      expect(compareModeledGeminiNative(fault, chunks)).toBe("NOT_TRIGGERED");
      if (fault === "stop-length-mid-tool")
        expect(chunks.at(-1)?.candidates[0].finishReason).toBe("MALFORMED_FUNCTION_CALL");
      else expect(modeledGeminiParts(chunks).some((part) => part.text && !part.thought)).toBe(true);
      console.log(
        JSON.stringify({
          capture,
          sha256,
          outcome: "NOT_TRIGGERED",
          source: "retained genuine native response, not a new live comparison",
        }),
      );
    },
  );
  it.each([
    { stream: false, malformed: true },
    { stream: true, malformed: true },
    { stream: false, malformed: false },
    { stream: true, malformed: false },
  ])("F1 derived terminal stream=$stream malformed=$malformed", ({ stream, malformed }) => {
    const record = retainedModeledGeminiCaptures.find(
      (item) => item.fault === "reasoning-only" && !item.stream,
    )!;
    const original = readModeledGemini(record.status, record.raw, false)[0];
    const derived = {
      ...original,
      candidates: original.candidates.map((candidate) => ({
        ...candidate,
        finishReason: malformed ? ["STOP"] : "STOP",
      })),
    };
    const body = JSON.stringify(derived);
    const raw = stream ? `data: ${body}\n\n` : body;
    let outcome: string;
    try {
      outcome = compareModeledGeminiNative(
        record.fault,
        readModeledGemini(record.status, raw, stream),
      );
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      outcome = error.message;
    }
    console.log(
      JSON.stringify({
        source: "derived terminal from retained capture; not a native capture or product cell",
        capture: record.capture,
        captureSha256: record.sha256,
        stream,
        malformed,
        raw,
        outcome,
      }),
    );
    expect(outcome).toBe(malformed ? "Unknown Gemini terminal" : "NOT_TRIGGERED");
  });
  it("rejects access, malformed, truncated and post-terminal artifacts before classification", () => {
    const record = retainedModeledGeminiCaptures.find((item) => item.stream)!;
    expect(() => readModeledGemini(403, record.raw, true)).toThrow("HTTP 403");
    expect(() => readModeledGemini(200, '{"candidates":', false)).toThrow();
    expect(() => readModeledGemini(200, record.raw.trimEnd(), true)).toThrow("Incomplete");
    expect(() => readModeledGemini(200, record.raw + record.raw, true)).toThrow("after terminal");
    expect(() =>
      readModeledGemini(
        200,
        JSON.stringify({
          candidates: [{ index: 0, content: { parts: [{ text: 7 }] }, finishReason: "STOP" }],
          usageMetadata: { totalTokenCount: 2 },
        }),
        false,
      ),
    ).toThrow("Invalid Gemini part");
    expect(() =>
      readModeledGemini(
        200,
        JSON.stringify({
          candidates: [{ index: 0, content: { parts: [] } }],
          usageMetadata: { totalTokenCount: 2 },
        }),
        false,
      ),
    ).toThrow("Missing Gemini terminal");
  });
  it("blocks triggered contradictory shape instead of classifying it NOT_TRIGGERED", () => {
    const wrongK5: ModeledGeminiChunk[] = [
      {
        candidates: [
          {
            index: 0,
            finishReason: "MAX_TOKENS",
            content: { parts: [{ functionCall: { name: "lookup", args: {} } }] },
          },
        ],
      },
    ];
    const wrongK9: ModeledGeminiChunk[] = [
      {
        candidates: [
          {
            index: 0,
            finishReason: "STOP",
            content: { parts: [{ text: "Thought.", thought: true }] },
          },
        ],
      },
    ];
    expect(() => compareModeledGeminiNative("stop-length-mid-tool", wrongK5)).toThrow();
    expect(() => compareModeledGeminiNative("reasoning-only", wrongK9)).toThrow();
  });
});

// Live gemini-3.5-flash-lite responses to the exact live K5/K9 requests above, served
// for model gemini-2.5-flash. Captured by drift-live-pr runs 47214714903 (K5, 2:14 PM
// PST) and 47216091504 (K9, 2:22 PM PST) on 2026-12-03. Both are triggered targets
// that must compare, not throw.
const liteK5Object =
  '{\n  "candidates": [\n    {\n      "content": {},\n      "finishReason": "MAX_TOKENS",\n      "index": 0\n    }\n  ],\n  "usageMetadata": {\n    "promptTokenCount": 72,\n    "candidatesTokenCount": 12,\n    "totalTokenCount": 84,\n    "promptTokensDetails": [\n      {\n        "modality": "TEXT",\n        "tokenCount": 72\n      }\n    ],\n    "serviceTier": "standard"\n  },\n  "modelVersion": "gemini-3.5-flash-lite",\n  "responseId": "0ukRa5DnG8uc0_gP3qfN0Qs"\n}\n';
const liteK9Stream =
  'data: {"candidates": [{"content": {"parts": [{"text": "**Exploring Integer Solutions**\\n\\nI\'ve been examining the Diophantine equation $x^2 + y^2 + z^2 = 3xyz$ for integer solutions. I\'ve found the trivial solution (0,0,0) and the less obvious (1,1,1). I\'m now testing for possible further solutions, trying to leverage symmetry and modular arithmetic to streamline the process of finding any others, and to explore if there are any patterns to solutions.\\n\\n\\n","thought": true}],"role": "model"},"index": 0}],"usageMetadata": {"promptTokenCount": 29,"totalTokenCount": 90,"promptTokensDetails": [{"modality": "TEXT","tokenCount": 29}],"thoughtsTokenCount": 61,"serviceTier": "standard"},"modelVersion": "gemini-3.5-flash-lite","responseId": "rusRa4CEJ9-wsOIPu--1yAo"}\r\n\r\ndata: {"candidates": [{"content": {"parts": [{"text": "","thoughtSignature": "EvMCCvACAVjVB3uqiNwfGrM70U6yOu9J5m5YAOPL9d4/cuFxetav/eVQ4yjL1u5qMX0hWI3by27CPEB3Xa6qu3UBKDhXWKhDAWHvtFSdPYohwxbhiyubkwri3fqSx3WbW3r8KxCj3gZbaHm7ytqHbLAYd1wEgqN5iP7KxPVrHyqQfkBwOaSTd/MyDJt0dbIRBGDm3HH5iDA3vW4KBCDmWfQPghPEn/fpXgd5gW7RoRlZ84OSkZiPLW3I0YUrHExF/8vLCdCgfBJm3dwAuZQzRUjJbarj1Ms+OCPI/bwxpeEgNIpObZ4FJYwYF4rQnxe8AlrsMc9DbSCTwP1WknsczaC5Lvfbl01Qkc01Las1zyS6StLNT/N5wWU+OiRls2xpSaBZNcLctEp9fQMoxHL8nkgtzqJpO4u7ktf+CNFLOkjz2zrGbXLjGXFHaVOi+17+hz36fFV256W5qKv5kxPsTYxwb8jRQpYZGNnrasDR1cwLAfe2gKc="}],"role": "model"},"finishReason": "MAX_TOKENS","index": 0}],"usageMetadata": {"promptTokenCount": 29,"totalTokenCount": 90,"promptTokensDetails": [{"modality": "TEXT","tokenCount": 29}],"thoughtsTokenCount": 61,"serviceTier": "standard"},"modelVersion": "gemini-3.5-flash-lite","responseId": "rusRa4CEJ9-wsOIPu--1yAo"}\r\n\r\n';

describe("Gemini modeled K5/K9 gemini-3.5-flash-lite native variants", () => {
  it("K5 object with empty content compares as a triggered target", () => {
    expect(createHash("sha256").update(liteK5Object).digest("hex")).toBe(
      "91d4bd0b4dec55f77b1a3b66d3735e496b6f3b35988ec9be5a866a312294c27e",
    );
    const chunks = readModeledGemini(200, liteK5Object, false);
    expect(modeledGeminiParts(chunks)).toEqual([]);
    expect(compareModeledGeminiNative("stop-length-mid-tool", chunks)).toBe(
      "NATIVE_TARGET_COMPARED",
    );
  });
  it("K9 stream with an empty signature part compares as a triggered target", () => {
    expect(createHash("sha256").update(liteK9Stream).digest("hex")).toBe(
      "b8233c014b4b1e4f560b381cca7151424fb140441bd01465fb3f6a8216fec74f",
    );
    const chunks = readModeledGemini(200, liteK9Stream, true);
    expect(compareModeledGeminiNative("reasoning-only", chunks)).toBe("NATIVE_TARGET_COMPARED");
  });
  it("still rejects a non-array parts list, an answer part and a non-token stop", () => {
    const badParts = liteK5Object.replace('"content": {}', '"content": {"parts": {}}');
    expect(() => readModeledGemini(200, badParts, false)).toThrow("Invalid Gemini content");
    const answered = liteK9Stream.replace(
      '{"text": "","thoughtSignature"',
      '{"text": "x","thoughtSignature"',
    );
    expect(answered).not.toBe(liteK9Stream);
    expect(
      compareModeledGeminiNative("reasoning-only", readModeledGemini(200, answered, true)),
    ).toBe("NOT_TRIGGERED");
    const stopped = liteK9Stream.replace('"finishReason": "MAX_TOKENS"', '"finishReason": "STOP"');
    expect(stopped).not.toBe(liteK9Stream);
    expect(() =>
      compareModeledGeminiNative("reasoning-only", readModeledGemini(200, stopped, true)),
    ).toThrow();
  });
});
