import { describe, it, expect, afterEach } from "vitest";
import CurrentOpenAI from "openai-current-sdk";
import { LLMock } from "../llmock.js";
import { createServer, type ServerInstance } from "../server.js";
import { responsesToCompletionRequest } from "../responses.js";
import { connectWebSocket } from "./ws-test-client.js";
import type { Fixture } from "../types.js";

let mock: LLMock | null = null;
let instance: ServerInstance | null = null;

afterEach(async () => {
  if (mock) {
    await mock.stop();
    mock = null;
  }
  if (instance) {
    await new Promise<void>((resolve) => {
      instance!.server.close(() => resolve());
    });
    instance = null;
  }
});

describe("responsesToCompletionRequest text.format", () => {
  it("maps text.format json_object to response_format", () => {
    const result = responsesToCompletionRequest({
      model: "gpt-4o",
      input: "hi",
      text: { format: { type: "json_object" } },
    });
    expect(result.response_format).toEqual({ type: "json_object" });
  });

  it("maps text.format json_schema to response_format", () => {
    const format = {
      type: "json_schema",
      name: "weather",
      schema: { type: "object", properties: { city: { type: "string" } } },
      strict: true,
    };
    const result = responsesToCompletionRequest({
      model: "gpt-4o",
      input: "hi",
      text: { format },
    });
    expect(result.response_format).toEqual(format);
  });

  it("maps text.format text alongside verbosity", () => {
    const result = responsesToCompletionRequest({
      model: "gpt-4o",
      input: "hi",
      text: { format: { type: "text" }, verbosity: "medium" },
    });
    expect(result.response_format).toEqual({ type: "text" });
  });

  it("prefers explicit response_format when both are present", () => {
    const result = responsesToCompletionRequest({
      model: "gpt-4o",
      input: "hi",
      response_format: { type: "json_object" },
      text: { format: { type: "text" } },
    });
    expect(result.response_format).toEqual({ type: "json_object" });
  });

  it.each([
    ["absent text", undefined],
    ["verbosity only", { verbosity: "medium" }],
    ["null text", null],
    ["null format", { format: null }],
    ["empty type", { format: { type: "" } }],
    ["non-string type", { format: { type: 123 } }],
  ])("leaves response_format undefined for %s", (_label, text) => {
    const result = responsesToCompletionRequest({
      model: "gpt-4o",
      input: "hi",
      ...(text !== undefined ? { text: text as never } : {}),
    });
    expect(result.response_format).toBeUndefined();
  });
});

describe("POST /v1/responses text.format matching", () => {
  it("matches onJsonOutput and responseFormat fixtures via OpenAI SDK text.format", async () => {
    mock = new LLMock({ strict: true, logLevel: "silent" });
    mock.onJsonOutput("weather", { city: "NYC", temp: 72 });
    mock.on({ userMessage: "weather" }, { content: "plain text" });
    mock.on(
      { userMessage: "extract", responseFormat: "json_schema" },
      { content: '{"name":"Ada"}' },
    );
    await mock.start();

    const client = new CurrentOpenAI({
      apiKey: "test-key",
      baseURL: `${mock.url}/v1`,
    });

    const jsonRes = await client.responses.create({
      model: "gpt-4o",
      input: "weather",
      text: { format: { type: "json_object" } },
    });
    expect(jsonRes.output_text).toBe('{"city":"NYC","temp":72}');

    const textRes = await client.responses.create({
      model: "gpt-4o",
      input: "weather",
      text: { format: { type: "text" } },
    });
    expect(textRes.output_text).toBe("plain text");

    const schemaRes = await client.responses.create({
      model: "gpt-4o",
      input: "extract",
      text: {
        format: {
          type: "json_schema",
          name: "person",
          schema: {
            type: "object",
            properties: { name: { type: "string" } },
            required: ["name"],
            additionalProperties: false,
          },
          strict: true,
        },
      },
    });
    expect(schemaRes.output_text).toBe('{"name":"Ada"}');

    await expect(
      client.responses.create({
        model: "gpt-4o",
        input: "extract",
      }),
    ).rejects.toThrow();
  });

  it("matches responseFormat on streaming responses.create with text.format", async () => {
    mock = new LLMock({ strict: true, logLevel: "silent" });
    mock.onJsonOutput("stream-json", { ok: true });
    await mock.start();

    const client = new CurrentOpenAI({
      apiKey: "test-key",
      baseURL: `${mock.url}/v1`,
    });

    const stream = await client.responses.create({
      model: "gpt-4o",
      input: "stream-json",
      stream: true,
      text: { format: { type: "json_object" } },
    });

    let completedText = "";
    for await (const event of stream) {
      if (event.type === "response.completed") {
        const msg = event.response.output.find((item) => item.type === "message");
        if (msg && msg.type === "message") {
          const part = msg.content.find((c) => c.type === "output_text");
          if (part && part.type === "output_text") completedText = part.text;
        }
      }
    }
    expect(completedText).toBe('{"ok":true}');
  });
});

describe("WebSocket /v1/responses text.format matching", () => {
  it("matches responseFormat fixture when response.create includes text.format", async () => {
    const fixtures: Fixture[] = [
      {
        match: { userMessage: "ws-json", responseFormat: "json_object" },
        response: { content: '{"ws":true}' },
      },
      {
        match: { userMessage: "ws-json" },
        response: { content: "plain ws" },
      },
    ];
    instance = await createServer(fixtures, { strict: true, logLevel: "silent" });
    const ws = await connectWebSocket(instance.url, "/v1/responses");
    try {
      ws.send(
        JSON.stringify({
          type: "response.create",
          model: "gpt-4o",
          input: [{ role: "user", content: "ws-json" }],
          text: { format: { type: "json_object" } },
        }),
      );
      const raw = await ws.waitForMessages(9);
      const events = raw.map(
        (m) =>
          JSON.parse(m) as {
            type: string;
            response?: { output: Array<{ content?: Array<{ text?: string }> }> };
          },
      );
      const completed = events.find((e) => e.type === "response.completed");
      expect(completed?.response?.output[0]?.content?.[0]?.text).toBe('{"ws":true}');
    } finally {
      ws.close();
      await ws.waitForClose();
    }
  });
});
