import { afterEach, describe, expect, it } from "vitest";
import { GoogleGenAI } from "@google/genai";
import type { Fixture } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";

// #794: the Gemini Developer API actions under /v1/ (the @google/genai
// apiVersion "v1" base). #795: :batchEmbedContents on /v1beta/ and /v1/.

let instance: ServerInstance | null = null;

afterEach(async () => {
  if (instance) {
    await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
    instance = null;
  }
});

async function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  const res = await fetch(instance!.url + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, body: await res.text() };
}

const chatFixture: Fixture = {
  match: { userMessage: "hello from v1" },
  response: { content: "Hi from the v1 route" },
};
const alpha: Fixture = { match: { inputText: "alpha" }, response: { embedding: [0.1, 0.2, 0.3] } };
const beta: Fixture = { match: { inputText: "beta" }, response: { embedding: [0.4, 0.5, 0.6] } };

const contents = [{ role: "user", parts: [{ text: "hello from v1" }] }];

describe("Gemini routes under /v1/ (#794)", () => {
  it("serves :generateContent from the same fixtures as /v1beta/", async () => {
    instance = await createServer([chatFixture]);
    const v1 = await post("/v1/models/gemini-2.5-flash:generateContent", { contents });
    const v1beta = await post("/v1beta/models/gemini-2.5-flash:generateContent", { contents });
    expect(v1.status).toBe(200);
    expect(JSON.parse(v1.body).candidates[0].content.parts[0].text).toBe("Hi from the v1 route");
    expect(JSON.parse(v1.body).candidates).toEqual(JSON.parse(v1beta.body).candidates);
  });

  it("serves :streamGenerateContent as SSE", async () => {
    instance = await createServer([chatFixture]);
    const res = await post("/v1/models/gemini-2.5-flash:streamGenerateContent?alt=sse", {
      contents,
    });
    expect(res.status).toBe(200);
    expect(res.body).toContain("data: ");
    expect(res.body).toContain("Hi from");
  });

  it("serves :countTokens", async () => {
    instance = await createServer([]);
    const res = await post("/v1/models/gemini-2.5-flash:countTokens", { contents });
    expect(res.status).toBe(200);
    expect(typeof JSON.parse(res.body).totalTokens).toBe("number");
  });

  it("serves :embedContent from embedding fixtures", async () => {
    instance = await createServer([alpha]);
    const res = await post("/v1/models/gemini-embedding-001:embedContent", {
      content: { parts: [{ text: "alpha" }] },
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ embedding: { values: [0.1, 0.2, 0.3] } });
  });

  it("journals the request under the path the client sent", async () => {
    instance = await createServer([chatFixture]);
    await post("/v1/models/gemini-2.5-flash:generateContent", { contents });
    expect(instance.journal.getLast()?.path).toBe("/v1/models/gemini-2.5-flash:generateContent");
  });

  it("leaves the OpenAI /v1/ routes alone", async () => {
    instance = await createServer([chatFixture]);
    const detail = await fetch(instance.url + "/v1/models/gpt-4o");
    expect(detail.status).toBe(200);
    expect((await detail.json()).id).toBe("gpt-4o");
    const chat = await post("/v1/chat/completions", {
      model: "gpt-4o",
      messages: [{ role: "user", content: "hello from v1" }],
    });
    expect(chat.status).toBe(200);
    expect(JSON.parse(chat.body).choices[0].message.content).toBe("Hi from the v1 route");
    // A /v1/models/{id}:{action} the Gemini API does not serve on v1 stays unrouted.
    expect((await post("/v1/models/imagen-3:predict", {})).status).toBe(404);
  });

  describe.each([
    "generateContent",
    "streamGenerateContent",
    "countTokens",
    "embedContent",
    "batchEmbedContents",
  ])("a model id ending in :%s", (action) => {
    const path = `/v1/models/tuned:${action}`;

    it("GET is still an OpenAI model lookup, and other methods still 404 under /v1/", async () => {
      instance = await createServer(
        [{ match: { model: `tuned:${action}` }, response: { content: "Tuned" } }],
        { metrics: true },
      );
      const detail = await fetch(instance.url + path);
      expect(detail.status).toBe(200);
      expect(await detail.json()).toMatchObject({ id: `tuned:${action}`, object: "model" });
      expect((await fetch(instance.url + path, { method: "DELETE" })).status).toBe(404);
      const metrics = await (await fetch(instance.url + "/metrics")).text();
      expect(metrics).not.toContain("/v1beta/");
    });

    it("GET is proxied to the OpenAI upstream", async () => {
      const upstream = await createServer([
        { match: { model: `tuned:${action}` }, response: { content: "Tuned" } },
      ]);
      try {
        instance = await createServer([], {
          record: { proxyOnly: true, providers: { openai: upstream.url } },
        });
        const res = await fetch(instance.url + path);
        expect(res.status).toBe(200);
        expect((await res.json()).id).toBe(`tuned:${action}`);
        expect(instance.journal.getLast()?.response.source).toBe("proxy");
      } finally {
        await new Promise<void>((resolve) => upstream.server.close(() => resolve()));
      }
    });

    it("GET keeps the OpenAI auth error under the native policy", async () => {
      instance = await createServer([], {
        auth: { apiKeys: ["accepted"] },
        policy: { authErrors: "native" },
      });
      const res = await fetch(instance.url + path, { headers: { "x-goog-api-key": "bogus" } });
      expect(res.status).toBe(401);
      expect((await res.json()).error.code).toBe("invalid_api_key");
    });
  });

  it("the installed @google/genai SDK with apiVersion v1 gets the fixture", async () => {
    instance = await createServer([chatFixture, alpha, beta]);
    const ai = new GoogleGenAI({
      apiKey: "test",
      apiVersion: "v1",
      httpOptions: { baseUrl: instance.url },
    });
    const r = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: "hello from v1",
    });
    expect(r.text).toBe("Hi from the v1 route");
    const e = await ai.models.embedContent({
      model: "gemini-embedding-001",
      contents: ["alpha", "beta"],
    });
    expect(e.embeddings?.map((x) => x.values)).toEqual([
      [0.1, 0.2, 0.3],
      [0.4, 0.5, 0.6],
    ]);
  });

  it("native auth errors on /v1/ name the v1 RPC method", async () => {
    instance = await createServer([], {
      auth: { apiKeys: ["accepted"] },
      policy: { authErrors: "native" },
    });
    const res = await post(
      "/v1/models/gemini-test:batchEmbedContents",
      {},
      { authorization: "Bearer bogus" },
    );
    expect(res.status).toBe(401);
    expect(JSON.parse(res.body).error.details[0].metadata.method).toBe(
      "google.ai.generativelanguage.v1.GenerativeService.BatchEmbedContents",
    );
  });
});

describe.each(["/v1beta", "/v1"])("POST %s/models/{model}:batchEmbedContents (#795)", (base) => {
  const path = `${base}/models/gemini-embedding-001:batchEmbedContents`;
  const entry = (text: string, extra: Record<string, unknown> = {}) => ({
    model: "models/gemini-embedding-001",
    content: { parts: [{ text }] },
    ...extra,
  });

  it("matches each request against the embedding fixtures, in order", async () => {
    instance = await createServer([alpha, beta]);
    const res = await post(path, { requests: [entry("beta"), entry("alpha")] });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      embeddings: [{ values: [0.4, 0.5, 0.6] }, { values: [0.1, 0.2, 0.3] }],
    });
    const last = instance.journal.getLast();
    expect(last?.path).toBe(path);
    expect(last?.response.status).toBe(200);
  });

  it("falls back to a deterministic embedding for an unmatched request", async () => {
    instance = await createServer([alpha]);
    const res = await post(path, {
      requests: [entry("alpha"), entry("no fixture", { outputDimensionality: 8 })],
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.embeddings[0].values).toEqual([0.1, 0.2, 0.3]);
    expect(body.embeddings[1].values).toHaveLength(8);
    // The same text gives the same fallback as :embedContent.
    const single = await post(`${base}/models/gemini-embedding-001:embedContent`, {
      content: { parts: [{ text: "no fixture" }] },
      outputDimensionality: 8,
    });
    expect(JSON.parse(single.body).embedding.values).toEqual(body.embeddings[1].values);
  });

  it("answers the whole batch with an error fixture's error", async () => {
    instance = await createServer([
      alpha,
      {
        match: { inputText: "boom" },
        response: { error: { message: "quota", type: "RESOURCE_EXHAUSTED" }, status: 429 },
      },
    ]);
    const res = await post(path, { requests: [entry("alpha"), entry("boom")] });
    expect(res.status).toBe(429);
    expect(JSON.parse(res.body).error).toMatchObject({
      code: 429,
      message: "quota",
      status: "RESOURCE_EXHAUSTED",
    });
  });

  it("answers a strict-mode miss with 503", async () => {
    instance = await createServer([alpha], { strict: true });
    const res = await post(path, { requests: [entry("alpha"), entry("unmatched")] });
    expect(res.status).toBe(503);
    expect(JSON.parse(res.body).error.status).toBe("UNAVAILABLE");
  });

  it.each([
    ["{not json", "Malformed JSON body"],
    ["null", "Request body must be a JSON object"],
    ["{}", "requests must be a non-empty array"],
    ['{"requests":[]}', "requests must be a non-empty array"],
    ['{"requests":[null]}', "requests[0] must be a JSON object"],
    ['{"requests":[{"content":{"parts":[null]}}]}', "requests[0].content.parts must not"],
  ])("rejects %s with 400 INVALID_ARGUMENT", async (raw, message) => {
    instance = await createServer([]);
    const res = await post(path, raw);
    expect(res.status).toBe(400);
    const error = JSON.parse(res.body).error;
    expect(error.status).toBe("INVALID_ARGUMENT");
    expect(error.message).toContain(message);
  });
});
