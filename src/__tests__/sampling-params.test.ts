/**
 * Sampling parameters refused as Claude refuses them (sampling-params.ts; Anthropic's docs read
 * 2026-12-12, Bedrock's answers captured by hand the same day): `temperature` with `top_p` from
 * Claude Opus 4.1 on, and any but a default `temperature` from Claude 4.7 on, on the Messages API,
 * Bedrock InvokeModel and Converse.
 */
import { describe, it, expect, afterEach } from "vitest";
import type { Fixture } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";
import {
  deprecatedSamplingMessage,
  dropsSamplingParams,
  refusesTemperatureWithTopP,
  TEMPERATURE_WITH_TOP_P_MESSAGE,
} from "../sampling-params.js";

const fixtures: Fixture[] = [{ match: {}, response: { content: "hello" } }];

let server: ServerInstance | undefined;
afterEach(async () => {
  const running = server;
  server = undefined;
  if (running) await new Promise<void>((done) => running.server.close(() => done()));
});

async function send(
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${server!.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

function request(model: string, sampling: Record<string, unknown>) {
  return {
    model,
    max_tokens: 64,
    messages: [{ role: "user", content: "Say hello" }],
    ...sampling,
  };
}

describe("temperature and top_p together", () => {
  it("is refused on a model that takes only one, with the API's own error, on every route", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    for (const path of ["/v1/messages", "/api/model-provider/anthropic/v1/messages"]) {
      for (const model of [
        "claude-sonnet-4-5",
        "claude-haiku-4-5-20251001",
        "claude-opus-4-1-20250805",
      ]) {
        const res = await send(path, request(model, { temperature: 0.7, top_p: 1 }));
        expect(res.status, `${path} ${model}`).toBe(400);
        expect(res.json).toEqual({
          type: "error",
          error: { type: "invalid_request_error", message: TEMPERATURE_WITH_TOP_P_MESSAGE },
        });
      }
    }
    const journal = server.journal.getAll();
    expect(journal.map((entry) => entry.response.status)).toEqual([400, 400, 400, 400, 400, 400]);
    // What was refused stays readable as it was sent.
    expect(journal[0].requestBody).toMatchObject({ temperature: 0.7, top_p: 1 });
  });

  it("is answered with one of the two, and on models that take both", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    for (const [model, sampling] of [
      ["claude-sonnet-4-5", { temperature: 0.7 }],
      ["claude-sonnet-4-5", { top_p: 0.9 }],
      ["claude-sonnet-4-5", { temperature: 0.7, top_p: null }],
      ["claude-sonnet-4-20250514", { temperature: 0.7, top_p: 1 }],
      ["claude-3-5-sonnet-latest", { temperature: 0.7, top_p: 1 }],
    ] as const) {
      const res = await send("/v1/messages", request(model, sampling));
      expect(res.status, `${model} ${JSON.stringify(sampling)}`).toBe(200);
    }
  });

  it("is only warned about when strict is off", async () => {
    server = await createServer(fixtures, { port: 0 });
    const res = await send(
      "/v1/messages",
      request("claude-sonnet-4-5", { temperature: 0.7, top_p: 1 }),
    );
    expect(res.status).toBe(200);
    // A request can still ask for strict on its own.
    const strict = await send(
      "/v1/messages",
      request("claude-sonnet-4-5", { temperature: 0.7, top_p: 1 }),
      { "x-aimock-strict": "true" },
    );
    expect(strict.status).toBe(400);
  });

  it("reads Claude model ids, snapshot dates and later families", () => {
    const refuses = [
      "claude-opus-4-1",
      "claude-opus-4-1-20250805",
      "claude-sonnet-4-5",
      "claude-sonnet-4-5-20250929",
      "claude-haiku-4-5",
      "claude-opus-4-6",
      "claude-sonnet-4-6",
      "claude-opus-5-5",
      "claude-sonnet-5",
      "claude-fable-5-2",
      "anthropic.claude-sonnet-4-5-20250929-v1:0",
    ];
    const takesBoth = [
      "claude-sonnet-4-20250514",
      "claude-opus-4-20250514",
      "claude-sonnet-4-0",
      "claude-3-5-sonnet-latest",
      "claude-3-7-sonnet-20250219",
      "gpt-5.5",
      undefined,
    ];
    expect(refuses.filter((model) => !refusesTemperatureWithTopP(model))).toEqual([]);
    expect(takesBoth.filter((model) => refusesTemperatureWithTopP(model))).toEqual([]);
  });
});

describe("sampling parameters on Claude 4.7 and later", () => {
  it("are refused one by one on the Messages API, temperature only away from its default", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    for (const model of [
      "claude-opus-4-7",
      "claude-opus-5-5",
      "claude-haiku-5-5",
      "claude-mythos-preview",
    ]) {
      for (const [sampling, param] of [
        [{ temperature: 0.5, top_p: 0.9 }, "temperature"],
        [{ temperature: 0.5 }, "temperature"],
        [{ top_p: 1 }, "top_p"],
        [{ top_k: 5 }, "top_k"],
      ] as const) {
        const res = await send("/v1/messages", request(model, sampling));
        expect(res.status, `${model} ${JSON.stringify(sampling)}`).toBe(400);
        expect(res.json).toEqual({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: deprecatedSamplingMessage(param),
          },
        });
      }
      for (const sampling of [{}, { temperature: 1 }]) {
        const res = await send("/v1/messages", request(model, sampling));
        expect(res.status, `${model} ${JSON.stringify(sampling)}`).toBe(200);
      }
    }
  });

  it("reads which models take no sampling parameters", () => {
    expect(
      [
        "claude-opus-4-7",
        "claude-opus-4-8",
        "claude-sonnet-5",
        "claude-fable-5-2",
        "claude-mythos-preview",
        "global.anthropic.claude-haiku-5-5",
      ].filter((model) => !dropsSamplingParams(model)),
    ).toEqual([]);
    expect(
      [
        "claude-opus-4-6",
        "claude-sonnet-4-6",
        "claude-haiku-4-5-20251001",
        "anthropic.claude-sonnet-4-5-20250929-v1:0",
        "claude-3-7-sonnet-20250219",
        "gpt-5.5",
      ].filter((model) => dropsSamplingParams(model)),
    ).toEqual([]);
  });
});

/**
 * Amazon Bedrock, InvokeModel and Converse. Each expectation is the exact status and body Bedrock
 * answered by hand on 2026-12-12 (us-east-1), from Claude Haiku 5.5 and Sonnet 4.6.
 */
describe("sampling parameters on Amazon Bedrock", () => {
  async function bedrock(
    model: string,
    route: "invoke" | "invoke-with-response-stream" | "converse" | "converse-stream",
    sampling: { temperature?: number; top_p?: number; top_k?: number },
    headers: Record<string, string> = {},
  ): Promise<{ status: number; errorType: string | null; body: string }> {
    const converse = route.startsWith("converse");
    const body = converse
      ? {
          messages: [{ role: "user", content: [{ text: "Say OK." }] }],
          inferenceConfig: {
            maxTokens: 16,
            temperature: sampling.temperature,
            topP: sampling.top_p,
          },
          ...(sampling.top_k === undefined
            ? {}
            : { additionalModelRequestFields: { top_k: sampling.top_k } }),
        }
      : {
          anthropic_version: "bedrock-2023-05-31",
          max_tokens: 16,
          messages: [{ role: "user", content: "Say OK." }],
          ...sampling,
        };
    const res = await fetch(`${server!.url}/model/${encodeURIComponent(model)}/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return {
      status: res.status,
      errorType: res.headers.get("x-amzn-errortype"),
      body: await res.text(),
    };
  }

  it("refuses as InvokeModel and Converse do, streaming or not", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    const cases = [
      // Haiku 5.5 takes no sampling parameter; with both set, Bedrock names `temperature`.
      [
        "global.anthropic.claude-haiku-5-5",
        { temperature: 0.5, top_p: 0.9 },
        "`temperature` is deprecated for this model.",
      ],
      ["global.anthropic.claude-haiku-5-5", { top_p: 1 }, "`top_p` is deprecated for this model."],
      ["global.anthropic.claude-haiku-5-5", { top_k: 5 }, "`top_k` is deprecated for this model."],
      // Sonnet 4.6 takes one of the two, not both.
      [
        "global.anthropic.claude-sonnet-4-6",
        { temperature: 0.5, top_p: 0.9 },
        "`temperature` and `top_p` cannot both be specified for this model. Please use only one.",
      ],
    ] as const;
    for (const [model, sampling, message] of cases) {
      for (const route of ["invoke", "invoke-with-response-stream"] as const) {
        const res = await bedrock(model, route, sampling);
        expect(res.status, `${route} ${model} ${JSON.stringify(sampling)}`).toBe(400);
        expect(res.errorType).toMatch(/^ValidationException/);
        expect(JSON.parse(res.body)).toEqual({ message });
      }
      for (const route of ["converse", "converse-stream"] as const) {
        const res = await bedrock(model, route, sampling);
        expect(res.status, `${route} ${model} ${JSON.stringify(sampling)}`).toBe(400);
        expect(res.errorType).toMatch(/^ValidationException/);
        expect(JSON.parse(res.body)).toEqual({
          message: `The model returned the following errors: ${message}`,
        });
      }
    }
  });

  it("answers what Bedrock answers, and only warns when strict is off", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    for (const [model, sampling] of [
      ["global.anthropic.claude-haiku-5-5", { temperature: 1 }],
      ["global.anthropic.claude-haiku-5-5", {}],
      ["global.anthropic.claude-sonnet-4-6", { temperature: 0.5 }],
      ["global.anthropic.claude-sonnet-4-6", { top_p: 0.9 }],
    ] as const) {
      for (const route of ["invoke", "converse"] as const) {
        const res = await bedrock(model, route, sampling);
        expect(res.status, `${route} ${model} ${JSON.stringify(sampling)}`).toBe(200);
      }
    }
    await new Promise<void>((done) => server!.server.close(() => done()));
    server = await createServer(fixtures, { port: 0 });
    for (const route of ["invoke", "converse"] as const) {
      const lax = await bedrock("global.anthropic.claude-haiku-5-5", route, { temperature: 0.5 });
      expect(lax.status, route).toBe(200);
      const strict = await bedrock(
        "global.anthropic.claude-haiku-5-5",
        route,
        { temperature: 0.5 },
        { "x-aimock-strict": "true" },
      );
      expect(strict.status, route).toBe(400);
    }
  });
});
