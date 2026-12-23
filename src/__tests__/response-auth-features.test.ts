import { appendFileSync } from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { ApiError, GoogleGenAI } from "@google/genai";
import OpenAI from "openai";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  captureHttp,
  captureRawHttp,
  expectGolden,
  startGoldenServer,
  type CapturedExchange,
  type GoldenServer,
} from "./golden/harness.js";

const legacyBody =
  '{"error":{"message":"Invalid API key","type":"authentication_error","code":"invalid_api_key"}}';
// Normalized capture: the 24-character request id reads as req_<#0>.
const anthropicBody =
  '{"type":"error","error":{"type":"authentication_error","message":"Invalid API key"},"request_id":"req_<#0>"}';
const anthropicError = { type: "authentication_error", message: "Invalid API key" };
const googleBody = '{"error":{"code":401,"message":"Invalid API key","status":"UNAUTHENTICATED"}}';
const googleDetails = (reason: string, message: string) =>
  `"details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"${reason}","domain":"googleapis.com","metadata":{"service":"generativelanguage.googleapis.com"}},{"@type":"type.googleapis.com/google.rpc.LocalizedMessage","locale":"en-US","message":"${message}"}]`;
// Live Gemini Developer API bodies: no key is 403, a rejected key is 400.
const googleMissingBody = `{"error":{"code":403,"message":"Permission denied on the service.","status":"PERMISSION_DENIED",${googleDetails("ACCESS_DENIED", "Permission denied on the service.")}}}`;
const googleInvalidBody = `{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT",${googleDetails("API_KEY_INVALID", "API key not valid. Please pass a valid API key.")}}}`;

function evidence(cell: string, value: unknown): void {
  if (process.env.F3_EVIDENCE_FILE)
    appendFileSync(process.env.F3_EVIDENCE_FILE, JSON.stringify({ cell, value }) + "\n");
}

function assertRejection(exchange: CapturedExchange, body: string, status = 401): void {
  expect(exchange.status).toBe(status);
  expect(exchange.body).toBe(body);
  // RFC 9110: the challenge header belongs to a 401 only.
  if (status === 401) expect(exchange.headers["www-authenticate"]).toBe('Bearer realm="aimock"');
  else expect(exchange.headers).not.toHaveProperty("www-authenticate");
  // Restore the raw length of a normalized req_<#n> id (req_ + 24 characters).
  const raw = body.replace(/req_<#\d+>/g, `req_${"x".repeat(24)}`);
  expect(exchange.headers["content-length"]).toBe(String(Buffer.byteLength(raw)));
}

describe("native auth bodies (policy authErrors=native) on the source HTTP and installed SDK surfaces", () => {
  let server: GoldenServer;
  beforeAll(async () => {
    server = await startGoldenServer([], {
      auth: { apiKeys: ["accepted"] },
      policy: { authErrors: "native" },
    });
  });
  afterAll(async () => {
    await server.close();
  });

  it.each(["/v1/messages", "/v1/messages/count_tokens"])(
    "Anthropic %s selects by path with missing and wrong keys",
    async (path) => {
      for (const headers of [
        new Headers(),
        new Headers({ "x-api-key": "bad" }),
        new Headers({ Authorization: "Bearer bad", "anthropic-version": "2023-06-01" }),
      ]) {
        const exchange = await captureHttp(server.url + path, {
          method: "POST",
          headers,
          body: "{}",
        });
        evidence("native-auth:" + path, exchange);
        assertRejection(exchange, anthropicBody);
        expect(exchange.headers["request-id"]).toMatch(/^req_<#\d+>$/);
      }
    },
  );

  it.each([
    "/v1beta/models/gemini-test:generateContent",
    "/v1beta/models/gemini-test:streamGenerateContent?alt=sse",
    "/v1beta/models/gemini-test:countTokens",
    "/v1beta/models/gemini-test:batchEmbedContents",
    "/v1beta/models",
    "/v1beta/interactions",
    // The Gemini actions Google also serves under /v1/ (#794).
    "/v1/models/gemini-test:generateContent",
    "/v1/models/gemini-test:streamGenerateContent?alt=sse",
    "/v1/models/gemini-test:countTokens",
    "/v1/models/gemini-test:embedContent",
    "/v1/models/gemini-test:batchEmbedContents",
    "/v1/projects/p/locations/l/publishers/google/models/gemini-test:generateContent",
  ])("Google %s selects by path", async (path) => {
    const vertex = path.startsWith("/v1/projects/");
    for (const [headers, body, status] of [
      [new Headers(), googleMissingBody, 403],
      [new Headers({ "x-goog-api-key": "bad" }), googleInvalidBody, 400],
      // Google does not read x-api-key as a key, so this request has no key.
      [
        new Headers({ "x-api-key": "bad", "anthropic-version": "2023-06-01" }),
        googleMissingBody,
        403,
      ],
    ] as const) {
      const exchange = await captureHttp(server.url + path, {
        method: "POST",
        headers,
        body: "{}",
      });
      evidence("native-auth:" + path, exchange);
      if (vertex) assertRejection(exchange, googleBody);
      else assertRejection(exchange, body, status);
      expect(exchange.headers).not.toHaveProperty("request-id");
    }
  });

  // Google's OpenAI-compatible base URL is served by the OpenAI handlers, so it
  // keeps the 401 it returned before the Developer API 403/400 bodies.
  it.each(["/v1beta/openai/chat/completions", "/v1beta/openai/embeddings"])(
    "OpenAI-compatible %s keeps the 401 UNAUTHENTICATED body",
    async (path) => {
      for (const headers of [new Headers(), new Headers({ Authorization: "Bearer bad" })]) {
        const exchange = await captureHttp(server.url + path, {
          method: "POST",
          headers,
          body: "{}",
        });
        evidence("native-auth:" + path, exchange);
        assertRejection(exchange, googleBody);
      }
    },
  );

  it("installed OpenAI SDK on /v1beta/openai retains its AuthenticationError", async () => {
    const sdk = new OpenAI({
      apiKey: "bad",
      baseURL: server.url + "/v1beta/openai",
      maxRetries: 0,
    });
    let caught: unknown;
    try {
      await sdk.chat.completions.create({
        model: "gemini-test",
        messages: [{ role: "user", content: "hi" }],
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OpenAI.AuthenticationError);
  });

  it("all legacy HTTP families and every WS upgrade stay byte-identical", async () => {
    const captures: CapturedExchange[] = [];
    for (const path of [
      "/v1/chat/completions",
      "/v1/responses",
      "/v1/embeddings",
      "/v1/models",
      "/v1/models/claude-test",
      "/model/claude-test/invoke",
      "/model/claude-test/converse",
      "/v2/chat",
      "/api/chat",
      "/v1/audio/speech",
      "/api/v1/chat/completions",
      "/v1/images/generations",
      "/other/publishers/google/models/test",
    ]) {
      const capture = await captureHttp(server.url + path, {
        method: "POST",
        headers: { "x-api-key": "bad", "anthropic-version": "2023-06-01" },
        body: "{}",
      });
      evidence("legacy-http:" + path, capture);
      assertRejection(capture, legacyBody);
      expect(capture.headers).not.toHaveProperty("request-id");
      captures.push(capture);
    }
    for (const path of [
      "/v1/realtime",
      "/v1/responses",
      "/v1/live/sessions",
      "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
      "/v1beta/models/gemini-test:generateContent",
      "/v1/messages",
      "/v1/messages/count_tokens",
    ]) {
      const raw = [
        `GET ${path} HTTP/1.1`,
        "Host: golden",
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        "Authorization: Bearer bad",
        "",
        "",
      ].join("\r\n");
      const capture = await captureRawHttp(server.url, raw);
      evidence("legacy-ws:" + path, capture);
      assertRejection(capture, legacyBody);
      captures.push(capture);
    }
    expectGolden("response-f3", "controls", captures);
  });

  it.each(["messages", "count"] as const)(
    "installed Anthropic SDK %s surfaces AuthenticationError and requestID",
    async (operation) => {
      const sdk = new Anthropic({ apiKey: "bad", baseURL: server.url, maxRetries: 0 });
      let caught: unknown;
      try {
        const request = {
          model: "claude-test",
          messages: [{ role: "user" as const, content: "hi" }],
        };
        if (operation === "messages") await sdk.messages.create({ ...request, max_tokens: 16 });
        else await sdk.messages.countTokens(request);
      } catch (error) {
        caught = error;
      }
      evidence(
        "sdk-anthropic-auth:" + operation,
        caught instanceof Anthropic.APIError
          ? {
              name: caught.name,
              status: caught.status,
              message: caught.message,
              requestID: caught.requestID,
              error: caught.error,
            }
          : String(caught),
      );
      expect(caught).toBeInstanceOf(Anthropic.AuthenticationError);
      if (!(caught instanceof Anthropic.APIError)) throw new Error("Expected Anthropic APIError");
      expect(caught.status).toBe(401);
      expect(caught.message).toContain("Invalid API key");
      expect(caught.requestID).toMatch(/^req_[A-Za-z0-9]{24}$/);
      expect(caught.error).toEqual({
        type: "error",
        error: anthropicError,
        request_id: caught.requestID,
      });
    },
  );

  it("installed Gemini SDK surfaces the native rejected-key error", async () => {
    const sdk = new GoogleGenAI({
      apiKey: "bad",
      httpOptions: { baseUrl: server.url, apiVersion: "v1beta" },
    });
    let caught: unknown;
    try {
      await sdk.models.generateContent({ model: "gemini-test", contents: "hi" });
    } catch (error) {
      caught = error;
    }
    evidence(
      "sdk-gemini-auth",
      caught instanceof ApiError
        ? { name: caught.name, status: caught.status, message: caught.message }
        : String(caught),
    );
    expect(caught).toBeInstanceOf(ApiError);
    if (!(caught instanceof ApiError)) throw new Error("Expected Gemini ApiError");
    expect(caught.status).toBe(400);
    expect(caught.message).toContain("API key not valid");
    expect(caught.message).toContain("INVALID_ARGUMENT");
  });

  it("installed OpenAI SDK retains its AuthenticationError", async () => {
    const sdk = new OpenAI({ apiKey: "bad", baseURL: server.url + "/v1", maxRetries: 0 });
    let caught: unknown;
    try {
      await sdk.chat.completions.create({
        model: "gpt-test",
        messages: [{ role: "user", content: "hi" }],
      });
    } catch (error) {
      caught = error;
    }
    evidence(
      "sdk-openai-auth",
      caught instanceof OpenAI.APIError
        ? { name: caught.name, status: caught.status, message: caught.message, code: caught.code }
        : String(caught),
    );
    expect(caught).toBeInstanceOf(OpenAI.AuthenticationError);
    if (!(caught instanceof OpenAI.APIError)) throw new Error("Expected OpenAI APIError");
    expect(caught.code).toBe("invalid_api_key");
    expect(caught.message).toContain("Invalid API key");
  });
});

// Two different valid keys are a bad request, not a bad key. No live capture
// exists for this case, so the body is Google's generic INVALID_ARGUMENT shape
// and must not carry the API_KEY_INVALID reason.
describe("native Gemini auth with two different valid keys", () => {
  const googleConflictBody =
    '{"error":{"code":400,"message":"Multiple different API keys were provided. Pass exactly one API key.","status":"INVALID_ARGUMENT"}}';
  let server: GoldenServer;
  beforeAll(async () => {
    server = await startGoldenServer([], {
      auth: { apiKeys: ["key-one", "key-two"] },
      policy: { authErrors: "native" },
    });
  });
  afterAll(async () => {
    await server.close();
  });

  it.each([
    "/v1beta/models/gemini-test:generateContent",
    "/v1beta/models/gemini-test:streamGenerateContent?alt=sse",
    "/v1beta/models/gemini-test:countTokens",
    "/v1beta/models",
  ])("%s returns a generic 400 INVALID_ARGUMENT, not API_KEY_INVALID", async (path) => {
    const exchange = await captureHttp(server.url + path, {
      method: "POST",
      headers: { "x-goog-api-key": "key-one", Authorization: "Bearer key-two" },
      body: "{}",
    });
    assertRejection(exchange, googleConflictBody, 400);
    expect(exchange.body).not.toContain("API_KEY_INVALID");
  });

  it.each<Record<string, string>>([
    { "x-api-key": "key-two" },
    { Authorization: "Key key-two" },
    { "x-api-key": "key-two", Authorization: "Key key-one" },
  ])("a valid x-goog-api-key next to a different valid %o is a conflict", async (other) => {
    const exchange = await captureHttp(server.url + "/v1beta/models/gemini-test:generateContent", {
      method: "POST",
      headers: { "x-goog-api-key": "key-one", ...other },
      body: "{}",
    });
    assertRejection(exchange, googleConflictBody, 400);
  });

  it("Vertex paths keep the 401 UNAUTHENTICATED body", async () => {
    const exchange = await captureHttp(
      server.url +
        "/v1/projects/p/locations/l/publishers/google/models/gemini-test:generateContent",
      {
        method: "POST",
        headers: { "x-goog-api-key": "key-one", Authorization: "Bearer key-two" },
        body: "{}",
      },
    );
    assertRejection(exchange, googleBody);
  });
});

// Live Google reads only x-goog-api-key as an API key and an Authorization
// Bearer token as an OAuth token. A wrong bearer token is 401; other key
// headers and Authorization schemes are ignored (captured 2026-12-10).
const googleUnauthenticatedBody = (method: string) =>
  `{"error":{"code":401,"message":"Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.","status":"UNAUTHENTICATED","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"CREDENTIALS_MISSING","metadata":{"service":"generativelanguage.googleapis.com","method":"google.ai.generativelanguage.v1beta.${method}"}}]}}`;

describe("native Gemini auth reads only the headers Google reads as credentials", () => {
  let server: GoldenServer;
  beforeAll(async () => {
    server = await startGoldenServer([], {
      auth: { apiKeys: ["accepted"] },
      policy: { authErrors: "native" },
    });
  });
  afterAll(async () => {
    await server.close();
  });

  const post = (path: string, headers: Record<string, string>) =>
    captureHttp(server.url + path, { method: "POST", headers, body: "{}" });

  it.each([
    ["/v1beta/models/gemini-test:generateContent", "GenerativeService.GenerateContent"],
    [
      "/v1beta/models/gemini-test:streamGenerateContent?alt=sse",
      "GenerativeService.StreamGenerateContent",
    ],
    ["/v1beta/models/gemini-test:countTokens", "GenerativeService.CountTokens"],
    ["/v1beta/models", "ModelService.ListModels"],
  ])("%s answers a wrong bearer token with the live 401", async (path, method) => {
    for (const headers of [
      { Authorization: "Bearer bogus" },
      { Authorization: "Bearer bogus", "x-goog-api-key": "bogus" },
      { Authorization: "Bearer bogus", "x-goog-api-key": "accepted" },
    ] as Record<string, string>[]) {
      assertRejection(await post(path, headers), googleUnauthenticatedBody(method));
    }
  });

  it("omits the method when the path names none", async () => {
    const exchange = await post("/v1beta/interactions", { Authorization: "Bearer bogus" });
    expect(exchange.status).toBe(401);
    expect(exchange.body).toContain('"metadata":{"service":"generativelanguage.googleapis.com"}}');
  });

  it.each<Record<string, string>>([
    { "x-api-key": "bogus" },
    { "api-key": "bogus" },
    { "xi-api-key": "bogus" },
    { Authorization: "Basic x" },
    { Authorization: "Key bogus" },
  ])("treats %o alone as no key (403)", async (headers) => {
    assertRejection(
      await post("/v1beta/models/gemini-test:generateContent", headers),
      googleMissingBody,
      403,
    );
  });

  it("a wrong x-goog-api-key next to an ignored header is still 400 API_KEY_INVALID", async () => {
    assertRejection(
      await post("/v1beta/models/gemini-test:generateContent", {
        "x-goog-api-key": "bogus",
        Authorization: "Basic x",
      }),
      googleInvalidBody,
      400,
    );
  });

  // The native policy picks the body only. A valid x-goog-api-key next to a bad
  // non-Google header is rejected, as under the legacy policy; aimock picks
  // 400 API_KEY_INVALID for a bad key header and 401 for a bad Authorization.
  it.each<[Record<string, string>, string, number]>([
    [{ "x-api-key": "bogus" }, googleInvalidBody, 400],
    [{ "api-key": "bogus" }, googleInvalidBody, 400],
    [{ "xi-api-key": "bogus" }, googleInvalidBody, 400],
    [
      { Authorization: "Basic x" },
      googleUnauthenticatedBody("GenerativeService.GenerateContent"),
      401,
    ],
    [
      { Authorization: "Key bogus" },
      googleUnauthenticatedBody("GenerativeService.GenerateContent"),
      401,
    ],
    [{ "x-api-key": "bogus", Authorization: "Basic x" }, googleInvalidBody, 400],
    [{ Authorization: "Basic x", "x-api-key": "bogus" }, googleInvalidBody, 400],
  ])("a valid x-goog-api-key next to a bad %o is rejected", async (other, body, status) => {
    const path = "/v1beta/models/gemini-test:generateContent";
    const headers = { "x-goog-api-key": "accepted", ...other };
    assertRejection(await post(path, headers), body, status);
    // A request header that selects native cannot turn a rejection into a pass.
    const legacy = await post(path, { ...headers, "x-aimock-policy": "authErrors=legacy" });
    assertRejection(legacy, legacyBody);
  });

  it("Vertex and /v1beta/openai keep the 401 body and the generic rejection", async () => {
    for (const path of [
      "/v1/projects/p/locations/l/publishers/google/models/gemini-test:generateContent",
      "/v1beta/openai/chat/completions",
    ]) {
      assertRejection(await post(path, { Authorization: "Bearer bogus" }), googleBody);
      assertRejection(
        await post(path, { "x-goog-api-key": "accepted", Authorization: "Basic x" }),
        googleBody,
      );
    }
  });
});

// 1.45 contract: without the native opt-in, every HTTP route keeps the string
// error.code "invalid_api_key", including Anthropic and Gemini/Vertex paths.
describe("default inbound auth keeps the 1.45 legacy body on every HTTP route", () => {
  let server: GoldenServer;
  beforeAll(async () => {
    server = await startGoldenServer([], { auth: { apiKeys: ["accepted"] } });
  });
  afterAll(async () => {
    await server.close();
  });

  it.each([
    "/v1/messages",
    "/v1/messages/count_tokens",
    "/v1beta/models/gemini-test:generateContent",
    "/v1beta/models/gemini-test:streamGenerateContent?alt=sse",
    "/v1beta/models/gemini-test:countTokens",
    "/v1beta/models",
    "/v1beta/interactions",
    "/v1/projects/p/locations/l/publishers/google/models/gemini-test:generateContent",
  ])("%s returns error.code invalid_api_key", async (path) => {
    for (const headers of [
      new Headers(),
      new Headers({ "x-api-key": "bad", "anthropic-version": "2023-06-01" }),
      new Headers({ "x-goog-api-key": "bad" }),
    ]) {
      const exchange = await captureHttp(server.url + path, {
        method: "POST",
        headers,
        body: "{}",
      });
      assertRejection(exchange, legacyBody);
      expect(exchange.headers).not.toHaveProperty("request-id");
    }
  });

  it("a request X-AIMock-Policy header opts one request into the native body", async () => {
    const exchange = await captureHttp(server.url + "/v1beta/models", {
      method: "POST",
      headers: { "x-goog-api-key": "bad", "x-aimock-policy": "authErrors=native" },
      body: "{}",
    });
    assertRejection(exchange, googleInvalidBody, 400);
  });

  it("installed Anthropic SDK still sees error.code invalid_api_key", async () => {
    const sdk = new Anthropic({ apiKey: "bad", baseURL: server.url, maxRetries: 0 });
    let caught: unknown;
    try {
      await sdk.messages.create({
        model: "claude-test",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Anthropic.AuthenticationError);
    if (!(caught instanceof Anthropic.APIError)) throw new Error("Expected Anthropic APIError");
    expect(caught.status).toBe(401);
    expect(caught.error).toEqual(JSON.parse(legacyBody));
  });

  it("installed Gemini SDK still sees error.code invalid_api_key", async () => {
    const sdk = new GoogleGenAI({
      apiKey: "bad",
      httpOptions: { baseUrl: server.url, apiVersion: "v1beta" },
    });
    let caught: unknown;
    try {
      await sdk.models.generateContent({ model: "gemini-test", contents: "hi" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiError);
    if (!(caught instanceof ApiError)) throw new Error("Expected Gemini ApiError");
    expect(caught.status).toBe(401);
    expect(caught.message).toContain("invalid_api_key");
  });
});

// The rejection path resolves the request policy before authentication, so
// caller-controlled X-AIMock-Policy text must not reach the server log.
describe("an unauthenticated request does not write its policy header to the log", () => {
  let server: GoldenServer;
  beforeAll(async () => {
    server = await startGoldenServer([], {
      auth: { apiKeys: ["accepted"] },
      logLevel: "warn",
    });
  });
  afterAll(async () => {
    await server.close();
    vi.restoreAllMocks();
  });

  it("keeps the policy choice and logs no caller text", async () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const exchange = await captureHttp(server.url + "/v1beta/models/gemini-test:generateContent", {
      method: "POST",
      headers: {
        "x-goog-api-key": "bogus",
        "x-aimock-policy": "authErrors=native,CALLER-MARKER,CALLER-KEY=bad",
      },
      body: "{}",
    });
    assertRejection(exchange, googleInvalidBody, 400);
    const logged = warnings.mock.calls.map((args) => args.join(" "));
    expect(logged.filter((line) => line.includes("CALLER-"))).toEqual([]);
  });
});
