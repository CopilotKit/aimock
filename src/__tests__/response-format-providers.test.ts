import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { LLMock } from "../llmock.js";

// #706: a `responseFormat` fixture (and `onJsonOutput`) matches a JSON-mode
// request in each provider's native shape, not only OpenAI's `response_format`.

let mock: LLMock;

beforeAll(async () => {
  mock = new LLMock({ port: 0 });
  mock.onJsonOutput("obj", { kind: "object" });
  mock.on({ userMessage: "sch", responseFormat: "json_schema" }, { content: '{"kind":"schema"}' });
  await mock.start();
});

afterAll(async () => {
  await mock.stop();
});

const schema = { type: "object", properties: { city: { type: "string" } } };
const msgs = (text: string) => [{ role: "user", content: text }];
const gemini = (text: string) => [{ role: "user", parts: [{ text }] }];
const geminiPath = "/v1beta/models/gemini-2.5-flash:generateContent";
const claude = (text: string, extra: object) => ({
  model: "claude-sonnet-4-5",
  max_tokens: 64,
  messages: msgs(text),
  ...extra,
});
const bedrock = (text: string, extra: object) => ({
  anthropic_version: "bedrock-2023-05-31",
  max_tokens: 64,
  messages: msgs(text),
  ...extra,
});
const converse = (text: string, extra: object) => ({
  messages: [{ role: "user", content: [{ text }] }],
  ...extra,
});

async function post(path: string, body: object): Promise<{ status: number; text: string }> {
  const res = await fetch(mock.url + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

describe("responseFormat matches each provider's JSON mode", () => {
  it.each<[string, string, object, string]>([
    [
      "Gemini responseMimeType",
      geminiPath,
      { contents: gemini("obj"), generationConfig: { responseMimeType: "application/json" } },
      "object",
    ],
    [
      "Gemini response_mime_type (snake_case)",
      geminiPath,
      { contents: gemini("obj"), generation_config: { response_mime_type: "application/json" } },
      "object",
    ],
    [
      "Gemini streamGenerateContent responseMimeType",
      "/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
      { contents: gemini("obj"), generationConfig: { responseMimeType: "application/json" } },
      "object",
    ],
    [
      "Gemini responseSchema",
      geminiPath,
      {
        contents: gemini("sch"),
        generationConfig: { responseMimeType: "application/json", responseSchema: schema },
      },
      "schema",
    ],
    [
      "Gemini responseJsonSchema",
      geminiPath,
      {
        contents: gemini("sch"),
        generationConfig: { responseMimeType: "application/json", responseJsonSchema: schema },
      },
      "schema",
    ],
    [
      "Gemini response_json_schema (snake_case)",
      geminiPath,
      {
        contents: gemini("sch"),
        generation_config: { response_mime_type: "application/json", response_json_schema: schema },
      },
      "schema",
    ],
    [
      "Gemini Interactions response_format with schema",
      "/v1beta/interactions",
      {
        model: "gemini-2.5-flash",
        input: "sch",
        stream: false,
        response_format: { type: "text", mime_type: "application/json", schema },
      },
      "schema",
    ],
    [
      "Gemini Interactions response_format array, no schema",
      "/v1beta/interactions",
      {
        model: "gemini-2.5-flash",
        input: "obj",
        stream: false,
        response_format: [{ type: "text", mime_type: "application/json" }],
      },
      "object",
    ],
    [
      "Gemini Interactions response_mime_type with bare schema",
      "/v1beta/interactions",
      {
        model: "gemini-2.5-flash",
        input: "sch",
        stream: false,
        response_mime_type: "application/json",
        response_format: schema,
      },
      "schema",
    ],
    [
      "Ollama /api/chat format json",
      "/api/chat",
      { model: "llama3", messages: msgs("obj"), stream: false, format: "json" },
      "object",
    ],
    [
      "Ollama /api/chat format schema",
      "/api/chat",
      { model: "llama3", messages: msgs("sch"), stream: false, format: schema },
      "schema",
    ],
    [
      "Ollama /api/generate format json",
      "/api/generate",
      { model: "llama3", prompt: "obj", stream: false, format: "json" },
      "object",
    ],
    [
      "Ollama /api/generate format schema",
      "/api/generate",
      { model: "llama3", prompt: "sch", stream: false, format: schema },
      "schema",
    ],
    [
      "Anthropic output_config.format",
      "/v1/messages",
      claude("sch", { output_config: { format: { type: "json_schema", schema } } }),
      "schema",
    ],
    [
      "Anthropic output_format (beta)",
      "/v1/messages",
      claude("sch", { output_format: { type: "json_schema", schema } }),
      "schema",
    ],
    [
      "Bedrock InvokeModel output_config.format",
      "/model/anthropic.claude-sonnet-4-5/invoke",
      bedrock("sch", { output_config: { format: { type: "json_schema", schema } } }),
      "schema",
    ],
    [
      "Bedrock Converse outputConfig.textFormat",
      "/model/anthropic.claude-sonnet-4-5/converse",
      converse("sch", {
        outputConfig: {
          textFormat: {
            type: "json_schema",
            structure: { jsonSchema: { schema: JSON.stringify(schema), name: "city" } },
          },
        },
      }),
      "schema",
    ],
  ])("%s", async (_label, path, body, kind) => {
    const { status, text } = await post(path, body);
    expect(status).toBe(200);
    expect(text).toContain(kind);
  });
});

describe("responseFormat does not match a request without JSON mode", () => {
  it.each<[string, string, object]>([
    ["Gemini, no generationConfig", geminiPath, { contents: gemini("obj") }],
    [
      "Gemini text/x.enum with a schema",
      geminiPath,
      {
        contents: gemini("sch"),
        generationConfig: {
          responseMimeType: "text/x.enum",
          responseSchema: { type: "string", enum: ["a"] },
        },
      },
    ],
    [
      "Gemini Interactions text/plain",
      "/v1beta/interactions",
      {
        model: "gemini-2.5-flash",
        input: "obj",
        stream: false,
        response_format: { type: "text", mime_type: "text/plain" },
      },
    ],
    ["Ollama, no format", "/api/chat", { model: "llama3", messages: msgs("obj"), stream: false }],
    ["Anthropic, no output_config", "/v1/messages", claude("sch", {})],
    [
      "Bedrock Converse, no outputConfig",
      "/model/anthropic.claude-sonnet-4-5/converse",
      converse("sch", {}),
    ],
  ])("%s", async (_label, path, body) => {
    const { status } = await post(path, body);
    expect(status).toBe(404);
  });
});
