import { afterEach, describe, expect, it, vi } from "vitest";
import * as http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { APIError, AzureOpenAI, toFile } from "openai";
import {
  BedrockRuntimeClient,
  ConverseCommand,
  InvokeModelCommand,
} from "@aws-sdk/client-bedrock-runtime";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { createServer, type ServerInstance } from "../server.js";
import { ACCESS_LOG_PREFIX, FIXTURE_LOG_PREFIX } from "../access-log.js";
import type { Fixture, MockServerOptions } from "../types.js";

interface StubHit {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface StubOptions {
  /** Each answer waits for this promise: the test decides when the provider replies. */
  hold?: Promise<void>;
  /** Never answer (an upstream that hangs). */
  hang?: boolean;
}

interface Stub {
  url: string;
  hits: StubHit[];
  /** Resolves once the stub has received `n` requests. */
  received(n: number): Promise<void>;
}

let aimock: ServerInstance | undefined;
let stub: http.Server | undefined;

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (aimock) await new Promise<void>((resolve) => aimock!.server.close(() => resolve()));
  if (stub) {
    stub.closeAllConnections();
    await new Promise<void>((resolve) => stub!.close(() => resolve()));
  }
  aimock = undefined;
  stub = undefined;
});

/** A provider stand-in that records every request. */
async function startStub(options: StubOptions = {}): Promise<Stub> {
  const hits: StubHit[] = [];
  const waiters: { n: number; resolve: () => void }[] = [];
  stub = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      hits.push({
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      });
      for (const w of waiters.filter((x) => hits.length >= x.n)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve();
      }
      if (options.hang) return;
      void (options.hold ?? Promise.resolve()).then(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          req.method === "GET"
            ? JSON.stringify({ object: "list", data: [{ id: "gpt-4", object: "model" }] })
            : JSON.stringify({
                id: "chatcmpl-stub",
                object: "chat.completion",
                model: "gpt-4",
                choices: [
                  {
                    index: 0,
                    message: { role: "assistant", content: "upstream" },
                    finish_reason: "stop",
                  },
                ],
              }),
        );
      });
    });
  });
  await new Promise<void>((resolve) => stub!.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`,
    hits,
    received: (n) =>
      hits.length >= n ? Promise.resolve() : new Promise((resolve) => waiters.push({ n, resolve })),
  };
}

/** Freeze the clock the limiter reads (Date only; timers stay real). */
function freezeClock(iso: string): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
}

/** Capture `[aimock] access` and `[aimock] fixture` lines (and everything else printed). */
function captureConsole(): {
  all: string[];
  access: () => Record<string, unknown>[];
  fixture: () => Record<string, unknown>[];
} {
  const all: string[] = [];
  for (const method of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      all.push(args.map(String).join(" "));
    });
  }
  const lines = (prefix: string) =>
    all
      .filter((l) => l.startsWith(`${prefix} `))
      .map((l) => JSON.parse(l.slice(prefix.length + 1)) as Record<string, unknown>);
  return {
    all,
    access: () => lines(ACCESS_LOG_PREFIX),
    fixture: () => lines(FIXTURE_LOG_PREFIX),
  };
}

const FIXTURES: Fixture[] = [
  { match: { userMessage: "fixture-hit" }, response: { content: "from fixture" } },
];

async function start(upstreamUrl: string, extra: MockServerOptions): Promise<string> {
  aimock = await createServer(structuredClone(FIXTURES), {
    record: {
      providers: { openai: upstreamUrl, anthropic: upstreamUrl },
      proxyOnly: true,
      providerKeys: { openai: "sk-real-provider-key", anthropic: "sk-ant-real-provider-key" },
    },
    ...extra,
  });
  return aimock.url;
}

function send(
  url: string,
  method: "GET" | "POST",
  path: string,
  key: string | undefined,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        // Raw: the request line carries exactly what a caller sent.
        path,
        method,
        headers: {
          "Content-Type": "application/json",
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
          ...extraHeaders,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString(),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

function post(
  url: string,
  path: string,
  key: string | undefined,
  body: unknown,
  extraHeaders: Record<string, string> = {},
) {
  return send(url, "POST", path, key, body, extraHeaders);
}

function get(url: string, path: string, key: string | undefined) {
  return send(url, "GET", path, key, undefined);
}

function chat(model: string, text: string) {
  return { model, messages: [{ role: "user", content: text }] };
}

describe("proxy hardening: named keys at the upstream gate", () => {
  it("rpm: only `rpm` requests reach the provider; the rest get a native 429", async () => {
    // The frozen Date keeps every request in one rate window (time does not
    // move); 10 ms before the boundary keeps retry-after small.
    freezeClock("2026-01-01T00:00:59.990Z");
    const { url, hits } = await startStub();
    const base = await start(url, {
      auth: { apiKeys: [], keys: [{ id: "burst", secret: "burst-secret", rpm: 3 }] },
    });
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        post(base, "/v1/chat/completions", "burst-secret", chat("gpt-4", `miss ${i}`)),
      ),
    );
    expect(hits).toHaveLength(3);
    const limited = results.filter((r) => r.status === 429);
    expect(limited).toHaveLength(5);
    expect(Number(limited[0].headers["retry-after"])).toBeGreaterThan(0);
    expect(JSON.parse(limited[0].body)).toEqual({
      error: {
        message: expect.stringContaining("3 requests per minute"),
        type: "requests",
        param: null,
        code: "rate_limit_exceeded",
      },
    });
  });

  it("rpm on Anthropic routes uses the Anthropic error shape", async () => {
    // The frozen Date keeps both requests in one rate window.
    freezeClock("2026-01-01T00:00:59.990Z");
    const { url } = await startStub();
    const base = await start(url, {
      auth: { apiKeys: [], keys: [{ id: "k", secret: "anthropic-secret", rpm: 1 }] },
    });
    const body = {
      model: "claude-sonnet-4",
      max_tokens: 10,
      messages: [{ role: "user", content: "x" }],
    };
    const headers = { "anthropic-version": "2023-06-01" };
    expect((await post(base, "/v1/messages", "anthropic-secret", body, headers)).status).toBe(200);
    const second = await post(
      base,
      "/v1/messages",
      "anthropic-secret",
      { ...body, messages: [{ role: "user", content: "y" }] },
      headers,
    );
    expect(second.status).toBe(429);
    expect(JSON.parse(second.body)).toEqual({
      type: "error",
      error: { type: "rate_limit_error", message: expect.any(String) },
      request_id: second.headers["request-id"],
    });
  });

  it("upstream:false never reaches the provider, with no strict header; fixtures still answer", async () => {
    const { url, hits } = await startStub();
    const base = await start(url, {
      auth: { apiKeys: [], keys: [{ id: "partner", secret: "partner-secret", upstream: false }] },
    });
    const miss = await post(base, "/v1/chat/completions", "partner-secret", chat("gpt-4", "miss"));
    expect(miss.status).toBe(404);
    expect(JSON.parse(miss.body)).toMatchObject({ error: { code: "no_fixture_match" } });
    const hit = await post(
      base,
      "/v1/chat/completions",
      "partner-secret",
      chat("gpt-4", "fixture-hit"),
    );
    expect(hit.status).toBe(200);
    expect(hit.body).toContain("from fixture");
    // X-AIMock-Strict: false from the caller cannot reopen upstream.
    const override = await post(
      base,
      "/v1/chat/completions",
      "partner-secret",
      chat("gpt-4", "miss 2"),
      {
        "X-AIMock-Strict": "false",
      },
    );
    expect(override.status).toBe(404);
    expect(hits).toHaveLength(0);
  });

  it("an upstream:false miss gets the answer a server with no upstream gives, never a strict one (G7)", async () => {
    const output = captureConsole();
    const { url, hits } = await startStub();
    const fixturesOnly: MockServerOptions = {
      logLevel: "warn",
      auth: { apiKeys: [], keys: [{ id: "fx", secret: "fx-secret", upstream: false }] },
    };
    const base = await start(url, fixturesOnly);
    const reference = await createServer(structuredClone(FIXTURES), fixturesOnly);
    try {
      for (const [path, body, headers] of [
        ["/v1/chat/completions", chat("gpt-4", "miss"), {}],
        ["/v1/embeddings", { model: "text-embedding-3-small", input: "miss" }, {}],
        [
          "/v1/messages",
          { model: "claude-x", max_tokens: 5, messages: [{ role: "user", content: "miss" }] },
          { "anthropic-version": "2023-06-01" },
        ],
      ] as const) {
        const got = await post(base, path, "fx-secret", body, headers);
        const expected = await post(reference.url, path, "fx-secret", body, headers);
        expect(got.status, path).toBe(expected.status);
        expect(got.status, path).not.toBe(503);
        expect(got.body, path).toBe(expected.body);
        expect(got.body, path).not.toMatch(/strict/i);
      }
    } finally {
      await new Promise<void>((resolve) => reference.server.close(() => resolve()));
    }
    // A caller that asks for strict mode still gets the strict answer.
    const strict = await post(base, "/v1/chat/completions", "fx-secret", chat("gpt-4", "s"), {
      "X-AIMock-Strict": "true",
    });
    expect(strict.status).toBe(503);
    expect(hits).toHaveLength(0);
    // Only the strict request is logged as a strict miss.
    expect(output.all.filter((line) => line.includes("STRICT:"))).toHaveLength(1);
  });

  it("Azure: a deployment outside the model allowlist never reaches the provider, on every deployment route (G1)", async () => {
    const { url, hits } = await startStub();
    aimock = await createServer(structuredClone(FIXTURES), {
      record: {
        providers: { openai: url, azure: url },
        proxyOnly: true,
        providerKeys: { openai: "sk-real-provider-key", azure: "real-azure-key" },
      },
      auth: {
        apiKeys: [],
        keys: [
          {
            id: "az",
            secret: "az-secret",
            models: ["gpt-4o", "text-embedding-3-small", "dall-e-3", "tts-1", "whisper-1"],
          },
        ],
      },
    });
    const azure = (deployment: string) =>
      new AzureOpenAI({
        apiKey: "az-secret",
        endpoint: aimock!.url,
        apiVersion: "2024-10-21",
        deployment,
        maxRetries: 0,
      });
    const status = (p: Promise<unknown>) =>
      p.then(
        () => 200,
        (err: unknown) => (err instanceof APIError ? (err.status ?? 0) : -1),
      );
    const audio = await toFile(Buffer.from("RIFF0000WAVE"), "a.wav", { type: "audio/wav" });
    // The body names an allowed model; the deployment, which Azure runs, is not allowed.
    const denied = {
      chat: await status(
        azure("gpt-5-pro").chat.completions.create({
          model: "gpt-4o",
          messages: [{ role: "user", content: "miss" }],
        }),
      ),
      embeddings: await status(
        azure("embedding-large").embeddings.create({
          model: "text-embedding-3-small",
          input: "miss",
        }),
      ),
      images: await status(
        azure("dall-e-3-hd").images.generate({ model: "dall-e-3", prompt: "miss" }),
      ),
      speech: await status(
        azure("tts-hd").audio.speech.create({ model: "tts-1", voice: "alloy", input: "miss" }),
      ),
      transcriptions: await status(
        azure("whisper-large").audio.transcriptions.create({ model: "whisper-1", file: audio }),
      ),
    };
    expect(denied).toEqual({
      chat: 404,
      embeddings: 404,
      images: 404,
      speech: 404,
      transcriptions: 404,
    });
    expect(hits).toHaveLength(0);
    // An allowed deployment goes through on the same routes.
    expect(
      await status(azure("dall-e-3").images.generate({ model: "dall-e-3", prompt: "ok" })),
    ).toBe(200);
    const audio2 = await toFile(Buffer.from("RIFF0000WAVE"), "b.wav", { type: "audio/wav" });
    expect(
      await status(
        azure("whisper-1").audio.transcriptions.create({ model: "whisper-1", file: audio2 }),
      ),
    ).toBe(200);
    expect(hits.map((h) => h.path.split("?")[0])).toEqual([
      "/openai/deployments/dall-e-3/images/generations",
      "/openai/deployments/whisper-1/audio/transcriptions",
    ]);
  });

  it("Bedrock: the model allowlist checks the modelId in the path (F2)", async () => {
    const output = captureConsole();
    const { url, hits } = await startStub();
    aimock = await createServer(structuredClone(FIXTURES), {
      record: {
        providers: { bedrock: url },
        proxyOnly: true,
        providerKeys: { bedrock: "bedrock-real-provider-key" },
      },
      auth: {
        apiKeys: [],
        keys: [
          {
            id: "bed",
            secret: "bed-secret",
            models: ["anthropic.claude-3-haiku-20240307-v1:0", "amazon.titan-*"],
          },
        ],
      },
    });
    const client = new BedrockRuntimeClient({
      region: "us-east-1",
      endpoint: aimock.url,
      maxAttempts: 1,
      token: { token: "bed-secret" },
      authSchemePreference: ["httpBearerAuth"],
      requestHandler: new NodeHttpHandler(),
    });
    try {
      const invoke = (modelId: string) =>
        client.send(
          new InvokeModelCommand({
            modelId,
            contentType: "application/json",
            body: JSON.stringify({
              anthropic_version: "bedrock-2023-05-31",
              max_tokens: 5,
              messages: [{ role: "user", content: "upstream please" }],
            }),
          }),
        );
      const converse = (modelId: string) =>
        client.send(
          new ConverseCommand({
            modelId,
            messages: [{ role: "user", content: [{ text: "upstream please" }] }],
          }),
        );

      // Listed modelIds (the SDK encodes ":" as %3A in the path) pass the
      // model allowlist. With inbound auth on, Bedrock egress still needs a
      // static provider credential scheme, which Bedrock (SigV4) does not
      // have, so the admitted request is answered 502 "No configured provider
      // credential" without reaching the provider. That is not a denial.
      for (const [send, modelId] of [
        [invoke, "anthropic.claude-3-haiku-20240307-v1:0"],
        [converse, "anthropic.claude-3-haiku-20240307-v1:0"],
        [invoke, "amazon.titan-text-express-v1"],
      ] as const) {
        const admitted = await send(modelId).catch((err: unknown) => err);
        expect(admitted).toMatchObject({ $metadata: { httpStatusCode: 502 } });
      }

      // An unlisted modelId is a native ResourceNotFoundException naming it,
      // on Invoke and on Converse.
      for (const send of [invoke, converse]) {
        const denied = await send("anthropic.claude-3-opus-20240229-v1:0").catch(
          (err: unknown) => err,
        );
        expect(denied).toMatchObject({
          name: "ResourceNotFoundException",
          $metadata: { httpStatusCode: 404 },
        });
        expect((denied as Error).message).toContain("anthropic.claude-3-opus-20240229-v1:0");
      }
      expect(hits).toHaveLength(0);
      await vi.waitFor(() => expect(output.access()).toHaveLength(5));
      expect(output.access().map((a) => [a.status, a.model, a.reason])).toEqual([
        [502, "anthropic.claude-3-haiku-20240307-v1:0", undefined],
        [502, "anthropic.claude-3-haiku-20240307-v1:0", undefined],
        [502, "amazon.titan-text-express-v1", undefined],
        [404, "anthropic.claude-3-opus-20240229-v1:0", "model_not_allowed"],
        [404, "anthropic.claude-3-opus-20240229-v1:0", "model_not_allowed"],
      ]);
    } finally {
      client.destroy();
    }
  });

  it("model allowlist: a disallowed model is a native 404 and never reaches the provider", async () => {
    const { url, hits } = await startStub();
    const base = await start(url, {
      auth: {
        apiKeys: [],
        keys: [{ id: "ci", secret: "ci-secret", models: ["gpt-5.4-mini", "claude-*"] }],
      },
    });
    const denied = await post(base, "/v1/chat/completions", "ci-secret", chat("gpt-4", "miss"));
    expect(denied.status).toBe(404);
    expect(JSON.parse(denied.body)).toEqual({
      error: {
        message: "The model `gpt-4` does not exist or you do not have access to it.",
        type: "invalid_request_error",
        param: null,
        code: "model_not_found",
      },
    });
    expect(hits).toHaveLength(0);
    const allowed = await post(
      base,
      "/v1/chat/completions",
      "ci-secret",
      chat("gpt-5.4-mini", "miss"),
    );
    expect(allowed.status).toBe(200);
    expect(hits).toHaveLength(1);
    // The provider key is injected, never the inbound secret.
    expect(hits[0].headers.authorization).toBe("Bearer sk-real-provider-key");
  });

  it("model allowlist: a query string cannot supply the model", async () => {
    const { url, hits } = await startStub();
    const base = await start(url, {
      auth: { apiKeys: [], keys: [{ id: "ci", secret: "ci-secret", models: ["allowed-model"] }] },
    });
    const openai = await post(
      base,
      "/v1/chat/completions?x=models/allowed-model:generateContent",
      "ci-secret",
      chat("gpt-4o", "miss"),
    );
    expect(openai.status).toBe(404);
    const anthropic = await post(
      base,
      "/v1/messages?x=/models/allowed-model:go",
      "ci-secret",
      { model: "claude-opus", max_tokens: 5, messages: [{ role: "user", content: "x" }] },
      { "anthropic-version": "2023-06-01" },
    );
    expect(anthropic.status).toBe(404);
    expect(JSON.parse(anthropic.body)).toEqual({
      type: "error",
      error: { type: "not_found_error", message: "model: claude-opus" },
      request_id: anthropic.headers["request-id"],
    });
    expect(hits).toHaveLength(0);
  });

  it("model allowlist: Gemini path spoofs (backslash, fragment) get the native 404", async () => {
    const { url, hits } = await startStub();
    aimock = await createServer(structuredClone(FIXTURES), {
      record: {
        providers: { gemini: url },
        proxyOnly: true,
        providerKeys: { gemini: "real-gemini-key" },
      },
      auth: { apiKeys: [], keys: [{ id: "g", secret: "g-secret", models: ["gpt-4o-mini*"] }] },
    });
    const body = { contents: [{ role: "user", parts: [{ text: "spoof" }] }] };
    for (const [path, model] of [
      ["/v1beta/models/gpt-4o-mini\\..\\gemini-2.5-pro:generateContent", "gemini-2.5-pro"],
      [
        "/v1beta/models/gemini-2.5-pro:generateContent#/models/gpt-4o-mini:generate",
        "gemini-2.5-pro",
      ],
    ]) {
      const res = await post(aimock.url, path, undefined, body, { "x-goog-api-key": "g-secret" });
      expect(res.status, path).toBe(404);
      expect(JSON.parse(res.body), path).toEqual({
        error: {
          code: 404,
          message: `models/${model} is not found for API version v1beta, or is not supported for this API key.`,
          status: "NOT_FOUND",
        },
      });
    }
    expect(hits).toHaveLength(0);
  });

  it("model allowlist: dot segments and encoded separators cannot change the Gemini model the gate checks (B1)", async () => {
    const { url, hits } = await startStub();
    aimock = await createServer(structuredClone(FIXTURES), {
      record: {
        providers: { gemini: url },
        proxyOnly: true,
        providerKeys: { gemini: "real-gemini-key" },
      },
      auth: { apiKeys: [], keys: [{ id: "g", secret: "g-secret", models: ["gemini-2.5-flash"] }] },
    });
    // The body names the allowed model; the path, once its dot segments are
    // resolved, names a denied one.
    const body = {
      model: "gemini-2.5-flash",
      contents: [{ role: "user", parts: [{ text: "spoof" }] }],
    };
    const spoofs = [
      "/v1beta/models/gemini-2.5-flash/../gemini-2.5-pro:generateContent",
      "/v1beta/models/gemini-2.5-flash/./../gemini-2.5-pro:generateContent",
      "/v1beta/models/gemini-2.5-flash/%2e%2e/gemini-2.5-pro:generateContent",
      "/v1beta/models/gemini-2.5-flash/%2E%2E/gemini-2.5-pro:streamGenerateContent?alt=sse",
      "/v1beta/x/../models/gemini-2.5-pro:generateContent",
      "/v1beta/models/gemini-2.5-flash%2F..%2Fgemini-2.5-pro:generateContent",
      // `\` reads as `/` in the URL parse: a backslash dot segment (H6).
      "/v1beta/models/gemini-2.5-flash\\..\\gemini-2.5-pro:generateContent",
      "/v1beta/x\\..\\models/gemini-2.5-pro:generateContent",
      "/v1beta/models/gemini-2.5-flash/..\\gemini-2.5-pro:generateContent",
    ];
    const statuses: Record<string, number> = {};
    for (const path of spoofs) {
      const res = await post(aimock.url, path, undefined, body, { "x-goog-api-key": "g-secret" });
      statuses[path] = res.status;
      if (res.status === 404) {
        expect(JSON.parse(res.body), path).toMatchObject({ error: { status: "NOT_FOUND" } });
      }
    }
    expect(hits.map((h) => h.path)).toEqual([]);
    expect(statuses).toEqual(Object.fromEntries(spoofs.map((p) => [p, 404])));
    // The allowed model on a clean path still goes through.
    const allowed = await post(
      aimock.url,
      "/v1beta/models/gemini-2.5-flash:generateContent",
      undefined,
      body,
      { "x-goog-api-key": "g-secret" },
    );
    expect(allowed.status).toBe(200);
    expect(hits.map((h) => h.path.split("?")[0])).toEqual([
      "/v1beta/models/gemini-2.5-flash:generateContent",
    ]);
  });

  it("model allowlist: dot segments cannot change the Azure deployment the gate checks (B1)", async () => {
    const { url, hits } = await startStub();
    aimock = await createServer(structuredClone(FIXTURES), {
      record: {
        providers: { openai: url, azure: url },
        proxyOnly: true,
        providerKeys: { openai: "sk-real-provider-key", azure: "real-azure-key" },
      },
      auth: { apiKeys: [], keys: [{ id: "az", secret: "az-secret", models: ["gpt-4o"] }] },
    });
    const headers = { "api-key": "az-secret" };
    // The body names the allowed model; the deployment Azure runs is denied.
    const spoofs = [
      "/v1/../openai/deployments/gpt-5-pro/chat/completions?api-version=2024-10-21",
      "/x/%2e%2e/openai/deployments/gpt-5-pro/chat/completions?api-version=2024-10-21",
      "/openai/deployments/gpt-4o/../gpt-5-pro/chat/completions?api-version=2024-10-21",
      "/openai/deployments/gpt-4o%2F..%2Fgpt-5-pro/chat/completions?api-version=2024-10-21",
      // `\` reads as `/` in the URL parse: a backslash dot segment (H6).
      "/openai/deployments/gpt-4o\\..\\gpt-5-pro/chat/completions?api-version=2024-10-21",
      "/v1\\..\\openai/deployments/gpt-5-pro/chat/completions?api-version=2024-10-21",
    ];
    const statuses: Record<string, number> = {};
    for (const path of spoofs) {
      const res = await post(aimock!.url, path, undefined, chat("gpt-4o", "miss"), headers);
      statuses[path] = res.status;
    }
    expect(hits.map((h) => h.path)).toEqual([]);
    expect(statuses).toEqual(Object.fromEntries(spoofs.map((p) => [p, 404])));
    // The allowed deployment on a clean path still goes through.
    const allowed = await post(
      aimock!.url,
      "/openai/deployments/gpt-4o/chat/completions?api-version=2024-10-21",
      undefined,
      chat("gpt-4o", "miss"),
      headers,
    );
    expect(allowed.status).toBe(200);
    expect(hits.map((h) => h.path.split("?")[0])).toEqual([
      "/openai/deployments/gpt-4o/chat/completions",
    ]);
  });

  it("model allowlist: Gemini /v1beta/openai/ behind an upstream base with a path prefix (A3)", async () => {
    const { url, hits } = await startStub();
    aimock = await createServer(structuredClone(FIXTURES), {
      record: {
        providers: { gemini: `${url}/prefix/v1beta` },
        proxyOnly: true,
        providerKeys: { gemini: "real-gemini-key" },
      },
      auth: { apiKeys: [], keys: [{ id: "g", secret: "g-secret", models: ["gemini-2.5-flash"] }] },
    });
    const allowed = await post(
      aimock.url,
      "/v1beta/openai/chat/completions",
      "g-secret",
      chat("gemini-2.5-flash", "miss"),
    );
    expect(allowed.status).toBe(200);
    expect(hits).toHaveLength(1);
    expect(hits[0].path).toMatch(/^\/prefix\/v1beta\/.*openai\/chat\/completions$/);
    const denied = await post(
      aimock.url,
      "/v1beta/openai/chat/completions",
      "g-secret",
      chat("gemini-2.5-pro", "miss"),
    );
    expect(denied.status).toBe(404);
    expect(hits).toHaveLength(1);
  });

  it("provider allowlist: an unlisted provider is a native 403", async () => {
    const { url, hits } = await startStub();
    const base = await start(url, {
      auth: { apiKeys: [], keys: [{ id: "ci", secret: "ci-secret", providers: ["anthropic"] }] },
    });
    const denied = await post(base, "/v1/chat/completions", "ci-secret", chat("gpt-4", "miss"));
    expect(denied.status).toBe(403);
    expect(JSON.parse(denied.body)).toEqual({
      error: {
        message: "This API key may not use the openai provider.",
        type: "invalid_request_error",
        param: null,
        code: "provider_not_allowed",
      },
    });
    expect(hits).toHaveLength(0);
  });

  it("journals a denial once, as an internal answer with the specific reason", async () => {
    const { url } = await startStub();
    const base = await start(url, {
      auth: { apiKeys: [], keys: [{ id: "ci", secret: "ci-secret", models: ["gpt-5.4-mini"] }] },
    });
    const denied = await post(base, "/v1/chat/completions", "ci-secret", chat("gpt-4", "miss"));
    expect(denied.status).toBe(404);
    expect(aimock!.journal.getAll()).toMatchObject([
      {
        method: "POST",
        path: "/v1/chat/completions",
        response: { status: 404, fixture: null, source: "internal", error: "model_not_allowed" },
      },
    ]);
  });

  it("a denial's journal entry, read over the control API, never carries the caller's secret (R3)", async () => {
    freezeClock("2026-01-01T00:00:30.000Z");
    const { url } = await startStub();
    const base = await start(url, {
      auth: { apiKeys: [], keys: [{ id: "ci", secret: "canary-r3-7c41", rpm: 1 }] },
    });
    const first = await post(base, "/v1/chat/completions", "canary-r3-7c41", chat("gpt-4", "one"));
    const denied = await post(
      base,
      "/v1/chat/completions",
      "canary-r3-7c41",
      chat("gpt-4", "two"),
      {
        "x-api-key": "canary-r3-7c41",
      },
    );
    expect([first.status, denied.status]).toEqual([200, 429]);
    const journal = await get(base, "/__aimock/journal", "canary-r3-7c41");
    expect(journal.status).toBe(200);
    expect(journal.body).toContain("rpm_limit");
    expect(journal.body).not.toContain("canary-r3-7c41");
  });

  it("concurrency: a client that disconnects early does not free its slot before upstream settles", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    const { url, hits, received } = await startStub({ hold });
    const output = captureConsole();
    const base = await start(url, {
      auth: { apiKeys: [], keys: [{ id: "c", secret: "c-secret", concurrency: 1 }] },
    });
    // Each socket's server-side close: by then the response's 'close' has fired.
    const socketClosed: Promise<void>[] = [];
    aimock!.server.on("connection", (socket: Socket) => {
      socketClosed.push(new Promise((resolve) => socket.once("close", () => resolve())));
    });
    // First request: the provider holds its answer; the client aborts once it arrived.
    const target = new URL("/v1/chat/completions", base);
    const first = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname,
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer c-secret" },
    });
    first.on("error", () => undefined);
    first.end(JSON.stringify(chat("gpt-4", "slow")));
    await received(1);
    first.destroy();
    await socketClosed[0];
    await new Promise((r) => setImmediate(r));
    // Client gone, provider still answering: the slot is still held.
    const during = await post(base, "/v1/chat/completions", "c-secret", chat("gpt-4", "second"));
    expect(during.status).toBe(429);
    // The provider answers: the slot is released with the first request's access line.
    release();
    await vi.waitFor(() => {
      expect(output.access().filter((a) => a.event === "request" && a.upstream)).toHaveLength(1);
    });
    const after = await post(base, "/v1/chat/completions", "c-secret", chat("gpt-4", "third"));
    expect(after.status).toBe(200);
    expect(hits.map((h) => JSON.parse(h.body).messages[0].content)).toEqual(["slow", "third"]);
  });
});

describe("proxy hardening: a programmatic trustProxy is checked at startup", () => {
  // Values a JavaScript caller can pass despite the type: parsed from JSON.
  it.each(["null", '"2"', "1.5", "-1", "true", "1e21", "9007199254740992"])(
    "trustProxy: %s fails startup with a TypeError",
    async (value) => {
      const options = JSON.parse(`{"trustProxy":${value}}`) as MockServerOptions;
      await expect(createServer([], options)).rejects.toThrow(
        new TypeError("trustProxy must be a non-negative integer"),
      );
    },
  );

  it("an omitted trustProxy defaults to 0; 0 and 2 start", async () => {
    for (const options of [{}, { trustProxy: 0 }, { trustProxy: 2 }]) {
      const server = await createServer([], options);
      await new Promise<void>((resolve) => server.server.close(() => resolve()));
    }
  });
});

describe("proxy hardening: the egress backstop (catalog GETs)", () => {
  it("is a permission check only: a denied key gets 502 and no egress; limits do not apply (A6)", async () => {
    // The frozen Date keeps both catalog GETs in one rate window, so `rpm: 1`
    // would refuse the second one if the backstop counted it.
    freezeClock("2026-01-01T00:00:30.000Z");
    const output = captureConsole();
    const { url, hits } = await startStub();
    const base = await start(url, {
      auth: {
        apiKeys: [],
        keys: [
          { id: "fixtures", secret: "fixtures-secret", upstream: false },
          { id: "anthropic-only", secret: "anthropic-secret", providers: ["anthropic"] },
          { id: "lister", secret: "lister-secret", rpm: 1, concurrency: 1, models: ["x"] },
        ],
      },
    });
    // A fixtures-only key never reaches the catalog egress: it is answered locally.
    const local = await get(base, "/v1/models", "fixtures-secret");
    expect(local.status).toBe(200);
    expect(hits).toHaveLength(0);
    // A key without the provider reaches the backstop: no credential, 502,
    // and the message names the key-policy refusal (K7).
    const blocked = await get(base, "/v1/models", "anthropic-secret");
    expect(blocked.status).toBe(502);
    expect(JSON.parse(blocked.body)).toMatchObject({
      error: { message: "Upstream not permitted for this API key (provider_not_allowed)" },
    });
    expect(hits).toHaveLength(0);
    // Its access line carries the 502 the client got, not the denial's own 403.
    expect(output.access().filter((a) => a.keyId === "anthropic-only")).toMatchObject([
      { event: "request", status: 502, reason: "provider_not_allowed", upstream: false },
    ]);
    // rpm 1 and a model allowlist do not apply to the catalog.
    const one = await get(base, "/v1/models", "lister-secret");
    const two = await get(base, "/v1/models", "lister-secret");
    expect([one.status, two.status]).toEqual([200, 200]);
    expect(hits.map((h) => [h.method, h.headers.authorization])).toEqual([
      ["GET", "Bearer sk-real-provider-key"],
      ["GET", "Bearer sk-real-provider-key"],
    ]);
  });
});

describe("proxy hardening: config values on real requests", () => {
  it("trustProxy: 1 logs the X-Forwarded-For client, 0 logs the socket peer", async () => {
    const output = captureConsole();
    const { url } = await startStub();
    const keys = { apiKeys: [], keys: [{ id: "ci", secret: "ci-secret" }] };
    let base = await start(url, { auth: keys, trustProxy: 1 });
    const forwarded = { "X-Forwarded-For": "203.0.113.9" };
    await post(base, "/v1/chat/completions", "ci-secret", chat("gpt-4", "a"), forwarded);
    await new Promise<void>((resolve) => aimock!.server.close(() => resolve()));
    base = await start(url, { auth: keys });
    await post(base, "/v1/chat/completions", "ci-secret", chat("gpt-4", "b"), forwarded);
    await vi.waitFor(() => expect(output.access()).toHaveLength(2));
    expect(output.access().map((a) => a.ip)).toEqual(["203.0.113.9", "127.0.0.1"]);
  });

  it("allowlist entries are trimmed: ' openai ' and ' gpt-4 ' admit gpt-4 on openai", async () => {
    const { url, hits } = await startStub();
    // Padded provider names are not of the provider type: a config file or a
    // JavaScript caller can still send them, so they come in through JSON.
    const auth = JSON.parse(
      '{"apiKeys":[],"keys":[{"id":"padded","secret":"padded-secret","providers":[" openai "],"models":[" gpt-4 "]}]}',
    ) as MockServerOptions["auth"];
    const base = await start(url, { auth });
    const res = await post(base, "/v1/chat/completions", "padded-secret", chat("gpt-4", "miss"));
    expect(res.status).toBe(200);
    expect(hits).toHaveLength(1);
  });
});

describe("proxy hardening: access log", () => {
  it("logs one line per upstream or denied request with ip, key id and fingerprint, never the secret", async () => {
    freezeClock("2026-01-01T00:00:30.000Z");
    const output = captureConsole();
    const { url } = await startStub();
    const base = await start(url, {
      auth: { apiKeys: [], keys: [{ id: "ci", secret: "canary-secret-7f3a", rpm: 1 }] },
    });
    await post(base, "/v1/chat/completions", "canary-secret-7f3a", chat("gpt-4", "one"));
    await post(base, "/v1/chat/completions", "canary-secret-7f3a", chat("gpt-4", "two"));
    await post(base, "/v1/chat/completions", "wrong-secret", chat("gpt-4", "three"));
    await post(base, "/v1/chat/completions", "canary-secret-7f3a", chat("gpt-4", "fixture-hit"));
    await vi.waitFor(() => expect(output.access()).toHaveLength(3));
    const access = output.access();
    expect(access.map((a) => [a.event, a.status, a.reason])).toEqual([
      ["request", 200, undefined],
      ["limited", 429, "rpm_limit"],
      ["auth_failure", 401, "invalid"],
    ]);
    expect(access[0]).toMatchObject({
      ip: "127.0.0.1",
      keyId: "ci",
      keyFingerprint: expect.stringMatching(/^[0-9a-f]{12}$/),
      upstream: true,
      provider: "openai",
      model: "gpt-4",
    });
    // A response that finished is not marked aborted.
    expect(access.map((a) => a.aborted)).toEqual([undefined, undefined, undefined]);
    // The fixture hit, after the key's rpm ran out, is answered and gets its
    // own fixture line: a fixture answer is never limited.
    await vi.waitFor(() => expect(output.fixture()).toHaveLength(1));
    expect(output.fixture()[0]).toMatchObject({ kind: "fixture", keyId: "ci", status: 200 });
    expect(output.all.join("\n")).not.toContain("canary-secret-7f3a");
  });

  it("says upstream: false when no upstream request was made (A11)", async () => {
    const output = captureConsole();
    const { url, hits } = await startStub();
    aimock = await createServer(structuredClone(FIXTURES), {
      // No configured openai key: with inbound auth on, nothing can be sent.
      record: { providers: { openai: url }, proxyOnly: true },
      auth: { apiKeys: [], keys: [{ id: "ci", secret: "ci-secret" }] },
    });
    const res = await post(aimock.url, "/v1/chat/completions", "ci-secret", chat("gpt-4", "miss"));
    expect(res.status).toBe(502);
    expect(hits).toHaveLength(0);
    await vi.waitFor(() => expect(output.access()).toHaveLength(1));
    expect(output.access()[0]).toMatchObject({ event: "request", status: 502, upstream: false });
  });

  it("an explicit accessLog: false wins over named keys (R8)", async () => {
    // The frozen Date keeps both requests in one rate window.
    freezeClock("2026-01-01T00:00:30.000Z");
    const output = captureConsole();
    const { url, hits } = await startStub();
    const base = await start(url, {
      auth: { apiKeys: [], keys: [{ id: "ci", secret: "ci-secret", rpm: 1 }] },
      accessLog: false,
    });
    expect((await post(base, "/v1/chat/completions", "ci-secret", chat("gpt-4", "a"))).status).toBe(
      200,
    );
    // The gate still enforces the key's limit with the log off.
    expect((await post(base, "/v1/chat/completions", "ci-secret", chat("gpt-4", "b"))).status).toBe(
      429,
    );
    expect((await post(base, "/v1/chat/completions", "bad", chat("gpt-4", "c"))).status).toBe(401);
    expect(hits).toHaveLength(1);
    expect(output.access()).toHaveLength(0);
  });

  it("named keys turn the access log on when accessLog is unset (R8)", async () => {
    const output = captureConsole();
    const { url } = await startStub();
    const base = await start(url, {
      auth: { apiKeys: [], keys: [{ id: "ci", secret: "ci-secret" }] },
    });
    await post(base, "/v1/chat/completions", "ci-secret", chat("gpt-4", "a"));
    await vi.waitFor(() => expect(output.access()).toHaveLength(1));
  });

  it("writes pending suppressed auth-failure counts when the server closes (R9)", async () => {
    const output = captureConsole();
    const { url } = await startStub();
    const base = await start(url, {
      auth: { apiKeys: [], keys: [{ id: "ci", secret: "ci-secret" }] },
    });
    for (let i = 0; i < 3; i += 1) {
      expect((await post(base, "/v1/chat/completions", "bad", chat("gpt-4", "x"))).status).toBe(
        401,
      );
    }
    expect(output.access()).toHaveLength(1);
    await new Promise<void>((resolve) => aimock!.server.close(() => resolve()));
    aimock = undefined;
    expect(output.access()).toMatchObject([
      { event: "auth_failure", status: 401 },
      { event: "auth_failure", status: 401, reason: "invalid", suppressed: 2 },
    ]);
  });
});

describe("proxy hardening: fixture lines", () => {
  /** The answer without the fields that differ on every response. */
  function stable(body: string): unknown {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    delete parsed.id;
    delete parsed.created;
    return parsed;
  }

  it("a fixture answer writes one [aimock] fixture line and no access line; the client response is unchanged", async () => {
    const output = captureConsole();
    const { url, hits } = await startStub();
    const keys = [{ id: "ci", secret: "fixture-canary-5b1e", rpm: 1, concurrency: 1 }];
    const path = "/v1/chat/completions?api_key=query-canary-77c4&testId=t1";
    const headers = { "X-Forwarded-For": "203.0.113.9" };

    // The access log off: the same answer, and no line at all.
    const off = await createServer(structuredClone(FIXTURES), {
      auth: { apiKeys: [], keys },
      accessLog: false,
      trustProxy: 1,
    });
    const quiet = await post(
      off.url,
      path,
      "fixture-canary-5b1e",
      chat("gpt-4", "fixture-hit"),
      headers,
    );
    await new Promise<void>((resolve) => off.server.close(() => resolve()));
    expect(output.access()).toEqual([]);
    expect(output.fixture()).toEqual([]);

    const base = await start(url, { auth: { apiKeys: [], keys }, trustProxy: 1 });
    // Three fixture answers on a key with rpm 1 and concurrency 1: a fixture
    // answer never touches the key's budgets.
    const answers = await Promise.all(
      [0, 1, 2].map(() =>
        post(base, path, "fixture-canary-5b1e", chat("gpt-4", "fixture-hit"), headers),
      ),
    );
    for (const answer of answers) {
      expect(answer.status).toBe(quiet.status);
      expect(answer.headers["content-type"]).toBe(quiet.headers["content-type"]);
      expect(stable(answer.body)).toEqual(stable(quiet.body));
    }
    await vi.waitFor(() => expect(output.fixture()).toHaveLength(3));
    expect(output.access()).toEqual([]);
    expect(hits).toHaveLength(0);
    const line = output.fixture()[0];
    expect(Object.keys(line).sort()).toEqual(
      [
        "ts",
        "kind",
        "ip",
        "keyId",
        "keyFingerprint",
        "method",
        "route",
        "provider",
        "model",
        "status",
        "latencyMs",
      ].sort(),
    );
    expect(line).toMatchObject({
      ts: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      kind: "fixture",
      ip: "203.0.113.9",
      keyId: "ci",
      keyFingerprint: expect.stringMatching(/^[0-9a-f]{12}$/),
      method: "POST",
      route: expect.stringContaining("/v1/chat/completions?"),
      provider: "openai",
      model: "gpt-4",
      status: 200,
      latencyMs: expect.any(Number),
    });
    const printed = output.all.join("\n");
    expect(printed).not.toContain("fixture-canary-5b1e");
    expect(printed).not.toContain("query-canary-77c4");
    // Then the budgets still hold for upstream traffic: one miss reaches the
    // provider, and it is an access line, not a fixture line.
    expect(
      (await post(base, "/v1/chat/completions", "fixture-canary-5b1e", chat("gpt-4", "miss")))
        .status,
    ).toBe(200);
    await vi.waitFor(() => expect(output.access()).toHaveLength(1));
    expect(output.access()[0]).toMatchObject({ event: "request", upstream: true, status: 200 });
    expect(output.fixture()).toHaveLength(3);
  });

  it("fixture and access lines name the same provider for the same route (Vertex, Anthropic, OpenAI, Interactions, Azure, OpenRouter)", async () => {
    const output = captureConsole();
    const { url } = await startStub();
    aimock = await createServer(structuredClone(FIXTURES), {
      record: {
        providers: {
          openai: url,
          anthropic: url,
          vertexai: url,
          gemini: url,
          "gemini-interactions": url,
          azure: url,
          openrouter: url,
        },
        proxyOnly: true,
        providerKeys: {
          openai: "sk-p",
          anthropic: "sk-ant-p",
          vertexai: "sk-v",
          gemini: "sk-g",
          "gemini-interactions": "sk-g",
          azure: "sk-az",
          openrouter: "sk-or",
        },
      },
      auth: { apiKeys: [], keys: [{ id: "join", secret: "join-secret" }] },
    });
    const vertex =
      "/v1/projects/p/locations/us-central1/publishers/google/models/gemini-2.0-flash:generateContent";
    const routes: {
      path: string;
      body: (text: string) => unknown;
      headers?: Record<string, string>;
    }[] = [
      {
        path: vertex,
        body: (text) => ({ contents: [{ role: "user", parts: [{ text }] }] }),
      },
      {
        path: "/v1/messages",
        body: (text) => ({
          model: "claude-sonnet-4",
          max_tokens: 10,
          messages: [{ role: "user", content: text }],
        }),
        headers: { "anthropic-version": "2023-06-01" },
      },
      { path: "/v1/chat/completions", body: (text) => chat("gpt-4", text) },
      { path: "/v1beta/interactions", body: (text) => ({ model: "gemini-x", input: text }) },
      {
        path: "/openai/deployments/dep-1/chat/completions?api-version=2024-10-21",
        body: (text) => chat("gpt-4", text),
      },
      { path: "/api/v1/chat/completions", body: (text) => chat("openai/gpt-4", text) },
    ];
    for (const route of routes) {
      const hit = await post(
        aimock.url,
        route.path,
        "join-secret",
        route.body("fixture-hit"),
        route.headers,
      );
      expect(hit.status).toBe(200);
      await post(aimock.url, route.path, "join-secret", route.body("miss"), route.headers);
    }
    await vi.waitFor(() => expect(output.fixture()).toHaveLength(routes.length));
    await vi.waitFor(() => expect(output.access()).toHaveLength(routes.length));
    const fixtureProviders = output.fixture().map((line) => line.provider);
    const accessProviders = output.access().map((line) => line.provider);
    expect(accessProviders).toEqual([
      "vertexai",
      "anthropic",
      "openai",
      "gemini-interactions",
      "azure",
      "openrouter",
    ]);
    expect(fixtureProviders).toEqual(accessProviders);
  });

  it("an upstream request and a denied request each write one access line and no fixture line", async () => {
    const output = captureConsole();
    const { url, hits } = await startStub();
    const base = await start(url, {
      auth: { apiKeys: [], keys: [{ id: "m", secret: "m-secret", models: ["gpt-4"] }] },
    });
    const upstream = await post(base, "/v1/chat/completions", "m-secret", chat("gpt-4", "miss"));
    const denied = await post(base, "/v1/chat/completions", "m-secret", chat("gpt-9", "miss"));
    expect([upstream.status, denied.status]).toEqual([200, 404]);
    expect(hits).toHaveLength(1);
    await vi.waitFor(() => expect(output.access()).toHaveLength(2));
    expect(output.access()).toMatchObject([
      { event: "request", status: 200, upstream: true },
      { event: "request", status: 404, upstream: false, reason: "model_not_allowed" },
    ]);
    expect(output.fixture()).toEqual([]);
  });
});

describe("proxy hardening: denials on real requests", () => {
  it("logs an upstream:false miss with reason upstream_disabled; a fixture hit is a fixture line, not a denial (B1)", async () => {
    const output = captureConsole();
    const { url, hits } = await startStub();
    const base = await start(url, {
      auth: { apiKeys: [], keys: [{ id: "partner", secret: "partner-secret", upstream: false }] },
    });
    const miss = await post(base, "/v1/chat/completions", "partner-secret", chat("gpt-4", "miss"));
    expect(miss.status).toBe(404);
    const hit = await post(
      base,
      "/v1/chat/completions",
      "partner-secret",
      chat("gpt-4", "fixture-hit"),
    );
    expect(hit.status).toBe(200);
    await vi.waitFor(() => expect(output.access()).toHaveLength(1));
    await vi.waitFor(() => expect(output.fixture()).toHaveLength(1));
    // The miss is the one access line; the fixture hit is a fixture line only.
    expect(output.access()).toMatchObject([
      {
        event: "request",
        keyId: "partner",
        route: "/v1/chat/completions",
        status: 404,
        reason: "upstream_disabled",
        upstream: false,
      },
    ]);
    expect(output.fixture()).toMatchObject([
      { kind: "fixture", keyId: "partner", route: "/v1/chat/completions", status: 200 },
    ]);
    expect(hits).toHaveLength(0);
  });

  it("logs upstream_disabled only for a miss the key kept from going upstream (R7)", async () => {
    const output = captureConsole();
    const { url, hits } = await startStub();
    const fixturesOnly = {
      auth: { apiKeys: [], keys: [{ id: "fx", secret: "fx-secret", upstream: false }] },
    };
    // No record config: the miss would not have gone upstream for any key.
    aimock = await createServer(structuredClone(FIXTURES), fixturesOnly);
    const noRecord = await post(aimock.url, "/v1/chat/completions", "fx-secret", chat("m", "miss"));
    await new Promise<void>((resolve) => aimock!.server.close(() => resolve()));
    // Strict mode refuses the miss on its own.
    const strictBase = await start(url, { ...fixturesOnly, strict: true });
    const strict = await post(strictBase, "/v1/chat/completions", "fx-secret", chat("m", "miss"));
    // A malformed body never gets as far as a fixture lookup.
    const bad = await send(strictBase, "POST", "/v1/chat/completions", "fx-secret", undefined, {
      "X-AIMock-Strict": "false",
    });
    expect([noRecord.status, strict.status]).toEqual([404, 503]);
    expect(bad.status).toBe(400);
    expect(hits).toHaveLength(0);
    expect(output.access().filter((a) => a.reason === "upstream_disabled")).toEqual([]);
  });

  it("logs upstream_disabled only on a route whose own provider has an upstream (G6)", async () => {
    const output = captureConsole();
    const { url, hits } = await startStub();
    // Record mode has an openai upstream only.
    aimock = await createServer(structuredClone(FIXTURES), {
      record: { providers: { openai: url }, proxyOnly: true },
      auth: { apiKeys: [], keys: [{ id: "fx", secret: "fx-secret", upstream: false }] },
    });
    // Routes that never proxy, and an Anthropic route with no upstream of its own.
    await post(aimock.url, "/v1/moderations", "fx-secret", { input: "miss" });
    await post(aimock.url, "/v2/rerank", "fx-secret", {
      model: "rerank-v3.5",
      query: "miss",
      documents: ["a"],
    });
    await post(aimock.url, "/search", "fx-secret", { query: "miss" });
    await post(
      aimock.url,
      "/v1/messages",
      "fx-secret",
      { model: "claude-x", max_tokens: 5, messages: [{ role: "user", content: "miss" }] },
      { "anthropic-version": "2023-06-01" },
    );
    // A chat miss would have gone to the openai upstream: that one is a denial.
    const chatMiss = await post(aimock.url, "/v1/chat/completions", "fx-secret", chat("m", "x"));
    await vi.waitFor(() =>
      expect(output.access().filter((a) => a.reason === "upstream_disabled")).toHaveLength(1),
    );
    // Every response has closed once the server has: no further line can come.
    await new Promise<void>((resolve) => aimock!.server.close(() => resolve()));
    aimock = undefined;
    expect(output.access().filter((a) => a.reason === "upstream_disabled")).toMatchObject([
      {
        event: "request",
        keyId: "fx",
        route: "/v1/chat/completions",
        status: chatMiss.status,
        upstream: false,
      },
    ]);
    expect(hits).toHaveLength(0);
  });

  it("logs a fixtures-only miss as upstream_disabled on Gemini and Interactions, as on chat (H1)", async () => {
    const output = captureConsole();
    const { url, hits } = await startStub();
    aimock = await createServer(structuredClone(FIXTURES), {
      record: { providers: { openai: url, gemini: url }, proxyOnly: true },
      auth: { apiKeys: [], keys: [{ id: "fx", secret: "fx-secret", upstream: false }] },
    });
    const chatMiss = await post(aimock.url, "/v1/chat/completions", "fx-secret", chat("m", "x"));
    const geminiMiss = await post(
      aimock.url,
      "/v1beta/models/gemini-x:generateContent",
      "fx-secret",
      { contents: [{ role: "user", parts: [{ text: "miss" }] }] },
    );
    const interactionsMiss = await post(aimock.url, "/v1beta/interactions", "fx-secret", {
      model: "gemini-x",
      input: "miss",
    });
    expect([chatMiss.status, geminiMiss.status, interactionsMiss.status]).toEqual([404, 404, 404]);
    // Every response has closed once the server has: no further line can come.
    await new Promise<void>((resolve) => aimock!.server.close(() => resolve()));
    aimock = undefined;
    const lines = output.access();
    expect(lines.map((a) => [a.route, a.status, a.reason, a.upstream])).toEqual([
      ["/v1/chat/completions", 404, "upstream_disabled", false],
      ["/v1beta/models/gemini-x:generateContent", 404, "upstream_disabled", false],
      ["/v1beta/interactions", 404, "upstream_disabled", false],
    ]);
    expect(hits).toHaveLength(0);
  });

  it("a provider denial on Gemini Interactions names the public provider, gemini (F9)", async () => {
    const { url, hits } = await startStub();
    aimock = await createServer(structuredClone(FIXTURES), {
      record: { providers: { gemini: url }, proxyOnly: true, providerKeys: { gemini: "g-key" } },
      auth: { apiKeys: [], keys: [{ id: "oa", secret: "oa-secret", providers: ["openai"] }] },
    });
    const denied = await post(aimock.url, "/v1beta/interactions", "oa-secret", {
      model: "gemini-x",
      input: "miss",
    });
    expect(denied.status).toBe(403);
    expect(denied.body).toContain("may not use the gemini provider");
    expect(denied.body).not.toContain("gemini-interactions");
    expect(hits).toHaveLength(0);
  });

  it("logs a fixtures-only catalog or video-catalog GET as upstream_disabled when it would proxy (H8)", async () => {
    const output = captureConsole();
    const { url, hits } = await startStub();
    aimock = await createServer(structuredClone(FIXTURES), {
      record: { providers: { openai: url, openrouter: url }, proxyOnly: true },
      auth: { apiKeys: [], keys: [{ id: "fx", secret: "fx-secret", upstream: false }] },
    });
    const catalog = await get(aimock.url, "/v1/models", "fx-secret");
    const videoModels = await get(aimock.url, "/api/v1/videos/models", "fx-secret");
    await new Promise<void>((resolve) => aimock!.server.close(() => resolve()));
    aimock = undefined;
    expect(output.access().map((a) => [a.route, a.status, a.reason, a.upstream])).toEqual([
      ["/v1/models", catalog.status, "upstream_disabled", false],
      ["/api/v1/videos/models", videoModels.status, "upstream_disabled", false],
    ]);
    expect(hits).toHaveLength(0);
  });

  it("logs provider and model denials of real requests with their specific reason", async () => {
    const output = captureConsole();
    const { url } = await startStub();
    const base = await start(url, {
      auth: {
        apiKeys: [],
        keys: [
          { id: "p", secret: "p-secret", providers: ["anthropic"] },
          { id: "m", secret: "m-secret", models: ["gpt-5.4-mini"] },
        ],
      },
    });
    expect((await post(base, "/v1/chat/completions", "p-secret", chat("gpt-4", "x"))).status).toBe(
      403,
    );
    expect((await post(base, "/v1/chat/completions", "m-secret", chat("gpt-4", "x"))).status).toBe(
      404,
    );
    await vi.waitFor(() => expect(output.access()).toHaveLength(2));
    expect(output.access()).toMatchObject([
      { keyId: "p", status: 403, reason: "provider_not_allowed", provider: "openai" },
      { keyId: "m", status: 404, reason: "model_not_allowed", model: "gpt-4" },
    ]);
  });

  it("Anthropic-wire denials carry a request-id header matching the body's request_id (B2)", async () => {
    freezeClock("2026-01-01T00:00:30.000Z");
    const { url } = await startStub();
    const base = await start(url, {
      auth: {
        apiKeys: [],
        keys: [
          { id: "m", secret: "m-secret", models: ["claude-haiku-*"] },
          { id: "r", secret: "r-secret", rpm: 1 },
        ],
      },
    });
    const headers = { "anthropic-version": "2023-06-01" };
    const body = (model: string, text: string) => ({
      model,
      max_tokens: 5,
      messages: [{ role: "user", content: text }],
    });
    const model = await post(base, "/v1/messages", "m-secret", body("claude-opus", "a"), headers);
    await post(base, "/v1/messages", "r-secret", body("claude-opus", "b"), headers);
    const rate = await post(base, "/v1/messages", "r-secret", body("claude-opus", "c"), headers);
    for (const res of [model, rate]) {
      expect(res.headers["request-id"]).toMatch(/^req_[0-9A-Za-z]{24}$/);
      expect(JSON.parse(res.body).request_id).toBe(res.headers["request-id"]);
    }
    expect([model.status, rate.status]).toEqual([404, 429]);
    // Other wires get no request-id.
    const openai = await post(base, "/v1/chat/completions", "m-secret", chat("gpt-4", "d"));
    expect(openai.status).toBe(404);
    expect(openai.headers["request-id"]).toBeUndefined();
  });

  it("a fal queue walk for a key without fal permission throws before any fetch (B4)", async () => {
    const output = captureConsole();
    const { url, hits } = await startStub();
    aimock = await createServer(structuredClone(FIXTURES), {
      record: {
        providers: { fal: url },
        proxyOnly: true,
        providerKeys: { fal: "real-fal-key" },
        fal: { pollIntervalMs: 5, timeoutMs: 2000 },
      },
      auth: {
        apiKeys: [],
        keys: [
          { id: "openai-only", secret: "oa-secret", providers: ["openai"] },
          { id: "fixtures", secret: "fx-secret", upstream: false },
        ],
      },
    });
    const falHeaders = { "x-fal-target-host": "queue.fal.run" };
    const image = await post(
      aimock.url,
      "/fal/fal-ai/flux/dev",
      "oa-secret",
      { input: { prompt: "a cat" } },
      falHeaders,
    );
    const audio = await post(aimock.url, "/fal/queue/submit/fal-ai/stable-audio", "oa-secret", {
      prompt: "a loop",
    });
    const fixturesOnly = await post(
      aimock.url,
      "/fal/fal-ai/flux/dev",
      "fx-secret",
      { input: { prompt: "a dog" } },
      falHeaders,
    );
    expect(hits).toHaveLength(0);
    expect([image.status, audio.status]).toEqual([502, 502]);
    expect(image.body).toContain("Upstream not permitted for this API key (provider_not_allowed)");
    expect(audio.body).toContain("Upstream not permitted for this API key (provider_not_allowed)");
    // The fixtures-only key's miss gets the answer of a server with no fal upstream.
    expect(fixturesOnly.status).not.toBe(503);
    expect(fixturesOnly.body).not.toMatch(/strict/i);
    await vi.waitFor(() =>
      expect(output.access().filter((a) => a.reason === "provider_not_allowed")).toHaveLength(2),
    );
    await vi.waitFor(() =>
      expect(output.access().filter((a) => a.reason === "upstream_disabled")).toHaveLength(1),
    );
    expect(output.access().filter((a) => a.reason === "upstream_disabled")).toMatchObject([
      { event: "request", keyId: "fixtures", status: fixturesOnly.status, upstream: false },
    ]);
  });

  it("a fal queue walk that fails before its submit is logged upstream: false (R10)", async () => {
    const output = captureConsole();
    aimock = await createServer(structuredClone(FIXTURES), {
      record: {
        // Not a URL: the walk throws while resolving its submit URL, before any fetch.
        providers: { fal: "not a url" },
        proxyOnly: true,
        providerKeys: { fal: "real-fal-key" },
        fal: { pollIntervalMs: 5, timeoutMs: 2000 },
      },
      auth: { apiKeys: [], keys: [{ id: "fal", secret: "fal-secret" }] },
    });
    const image = await post(
      aimock.url,
      "/fal/fal-ai/flux/dev",
      "fal-secret",
      { input: { prompt: "a cat" } },
      { "x-fal-target-host": "queue.fal.run" },
    );
    const audio = await post(aimock.url, "/fal/queue/submit/fal-ai/stable-audio", "fal-secret", {
      prompt: "a loop",
    });
    expect([image.status, audio.status]).toEqual([502, 502]);
    // Every response has closed once the server has.
    await new Promise<void>((resolve) => aimock!.server.close(() => resolve()));
    aimock = undefined;
    for (const res of [image, audio]) expect(res.body).toContain("Invalid URL");
    // Nothing went upstream, so no line says it did.
    expect(output.access().filter((a) => a.upstream === true)).toEqual([]);
  });

  it("a fal queue walk whose submit reached the provider is logged upstream: true", async () => {
    const output = captureConsole();
    const { url, hits } = await startStub();
    aimock = await createServer(structuredClone(FIXTURES), {
      record: {
        providers: { fal: url },
        proxyOnly: true,
        providerKeys: { fal: "real-fal-key" },
        fal: { pollIntervalMs: 5, timeoutMs: 2000 },
      },
      auth: { apiKeys: [], keys: [{ id: "fal", secret: "fal-secret" }] },
    });
    await post(
      aimock.url,
      "/fal/fal-ai/flux/dev",
      "fal-secret",
      { input: { prompt: "a cat" } },
      { "x-fal-target-host": "queue.fal.run" },
    );
    // The submit reached the provider (whatever the walk made of its answer).
    expect(hits.length).toBeGreaterThan(0);
    await new Promise<void>((resolve) => aimock!.server.close(() => resolve()));
    aimock = undefined;
    expect(output.access()).toMatchObject([{ keyId: "fal", upstream: true }]);
  });
});

describe("proxy hardening: credential query redaction", () => {
  it("an upstream timeout never prints the upstream URL's ?key= (A7, inbound auth off)", async () => {
    const output = captureConsole();
    const { url, received } = await startStub({ hang: true });
    aimock = await createServer(structuredClone(FIXTURES), {
      record: { providers: { gemini: url }, proxyOnly: true, upstreamTimeoutMs: 200 },
      logLevel: "debug",
    });
    const res = await post(
      aimock.url,
      "/v1beta/models/gemini-2.5-flash:generateContent?key=CANARY-A7-9d2f",
      undefined,
      { contents: [{ role: "user", parts: [{ text: "hang" }] }] },
    );
    await received(1);
    expect(res.status).toBe(502);
    expect(res.body).toContain("timed out");
    expect(res.body).not.toContain("CANARY-A7-9d2f");
    expect(output.all.some((l) => l.includes("timed out"))).toBe(true);
    expect(output.all.join("\n")).not.toContain("CANARY-A7-9d2f");
  });
});

describe("proxy hardening: back-compat", () => {
  it("with no named keys or limits, nothing new is logged or sent", async () => {
    const output = captureConsole();
    const { url, hits } = await startStub();
    const base = await start(url, { auth: { apiKeys: ["legacy-key"] } });
    const res = await post(base, "/v1/chat/completions", "legacy-key", chat("gpt-4", "miss"));
    expect(res.status).toBe(200);
    expect(res.headers["retry-after"]).toBeUndefined();
    expect(hits).toHaveLength(1);
    expect(output.access()).toHaveLength(0);
  });
});

describe("proxy hardening: upstream credentials in logs and 502 bodies (round 5)", () => {
  const USERINFO_TOKEN = "userinfo-canary-r5-91b3";

  /** `http://user:<token>@127.0.0.1:<port>` for a stub URL. */
  function withUserinfo(url: string): string {
    return url.replace("http://", `http://proxyuser:${USERINFO_TOKEN}@`);
  }

  it("K2: an upstream URL's userinfo never reaches the log or the 502 body (timeout)", async () => {
    const output = captureConsole();
    const { url, received } = await startStub({ hang: true });
    aimock = await createServer(structuredClone(FIXTURES), {
      record: {
        providers: { openai: withUserinfo(url) },
        proxyOnly: true,
        upstreamTimeoutMs: 200,
      },
      logLevel: "debug",
    });
    const res = await post(aimock.url, "/v1/chat/completions", undefined, chat("gpt-4", "hang"));
    await received(1);
    expect(res.status).toBe(502);
    expect(res.body).toContain("timed out");
    expect(res.body).toContain("[REDACTED]@");
    expect(res.body).not.toContain(USERINFO_TOKEN);
    expect(output.all.some((l) => l.includes("NO FIXTURE MATCH"))).toBe(true);
    expect(output.all.join("\n")).not.toContain(USERINFO_TOKEN);
  });

  it("K2/K3: a fal walk's error and its log lines never print the upstream URL's userinfo", async () => {
    const output = captureConsole();
    const { url, hits } = await startStub();
    aimock = await createServer(structuredClone(FIXTURES), {
      record: {
        providers: { fal: withUserinfo(url) },
        proxyOnly: true,
        fal: { pollIntervalMs: 5, timeoutMs: 2000 },
      },
      logLevel: "debug",
    });
    const image = await post(
      aimock.url,
      "/fal/fal-ai/flux/dev",
      undefined,
      { input: { prompt: "a cat" } },
      { "x-fal-target-host": "queue.fal.run" },
    );
    const audio = await post(aimock.url, "/fal/queue/submit/fal-ai/stable-audio", undefined, {
      prompt: "a loop",
    });
    // fetch refuses a URL with credentials: the walk fails before any request.
    expect(hits).toHaveLength(0);
    expect([image.status, audio.status]).toEqual([502, 502]);
    for (const res of [image, audio]) {
      expect(res.body).toContain("[REDACTED]@");
      expect(res.body).not.toContain(USERINFO_TOKEN);
    }
    expect(output.all.some((l) => l.includes("fal queue-walk proxy failed"))).toBe(true);
    expect(output.all.some((l) => l.includes("fal-audio queue-walk proxy failed"))).toBe(true);
    expect(output.all.join("\n")).not.toContain(USERINFO_TOKEN);
  });

  it("K7: a key-policy refusal at the fal backstop says so, not 'No configured provider credential'", async () => {
    const output = captureConsole();
    const { url, hits } = await startStub();
    aimock = await createServer(structuredClone(FIXTURES), {
      record: {
        providers: { fal: url },
        proxyOnly: true,
        providerKeys: { fal: "real-fal-key" },
        fal: { pollIntervalMs: 5, timeoutMs: 2000 },
      },
      auth: {
        apiKeys: [],
        keys: [{ id: "openai-only", secret: "k7-canary-secret", providers: ["openai"] }],
      },
      logLevel: "debug",
    });
    const image = await post(
      aimock.url,
      "/fal/fal-ai/flux/dev",
      "k7-canary-secret",
      { input: { prompt: "a cat" } },
      { "x-fal-target-host": "queue.fal.run" },
    );
    const audio = await post(
      aimock.url,
      "/fal/queue/submit/fal-ai/stable-audio",
      "k7-canary-secret",
      {
        prompt: "a loop",
      },
    );
    expect(hits).toHaveLength(0);
    // The status is unchanged; only the message names the real cause.
    expect([image.status, audio.status]).toEqual([502, 502]);
    const message = "Upstream not permitted for this API key (provider_not_allowed)";
    for (const res of [image, audio]) {
      expect(res.body).toContain(message);
      expect(res.body).not.toContain("No configured provider credential");
    }
    const errors = output.all.filter((l) => l.includes("queue-walk proxy failed"));
    expect(errors).toHaveLength(2);
    for (const line of errors) expect(line).toContain(message);
    expect(output.all.join("\n")).not.toContain("k7-canary-secret");
  });

  it("K7: a key-policy refusal on a video route says so; a missing credential still says that", async () => {
    const output = captureConsole();
    const { url, hits } = await startStub();
    aimock = await createServer(structuredClone(FIXTURES), {
      record: { providers: { veo: url }, proxyOnly: true },
      auth: {
        apiKeys: [],
        keys: [
          { id: "openai-only", secret: "k7-video-secret", providers: ["openai"] },
          { id: "open", secret: "k7-open-secret" },
        ],
      },
    });
    const submit = "/v1beta/models/veo-3.0-generate-001:predictLongRunning";
    const body = { instances: [{ prompt: "a cat" }] };
    const refused = await post(aimock.url, submit, "k7-video-secret", body);
    // No veo provider key is configured: the genuine missing-credential case.
    const missing = await post(aimock.url, submit, "k7-open-secret", body);
    expect(hits).toHaveLength(0);
    // The status is unchanged; only the refusal's message names the real cause.
    expect([refused.status, missing.status]).toEqual([502, 502]);
    const message = "Upstream not permitted for this API key (provider_not_allowed)";
    expect(refused.body).toContain(message);
    expect(refused.body).not.toContain("No configured provider credential");
    expect(missing.body).toContain("No configured provider credential");
    expect(missing.body).not.toContain(message);
    expect(output.all.join("\n")).not.toContain("k7-video-secret");
  });
});
