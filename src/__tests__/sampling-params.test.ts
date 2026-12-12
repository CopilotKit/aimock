/**
 * `temperature` and `top_p` together, refused as the Anthropic Messages API refuses them from
 * Claude Opus 4.1 on (sampling-params.ts; Anthropic's docs read 2026-12-12).
 */
import { describe, it, expect, afterEach } from "vitest";
import type { Fixture } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";
import { refusesTemperatureWithTopP, TEMPERATURE_WITH_TOP_P_MESSAGE } from "../sampling-params.js";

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
