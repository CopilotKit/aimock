import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";
import { collapseOpenAISSE, collapseStreamingResponse } from "../stream-collapse.js";
import type { AimockPolicy, FixtureFile, FixtureResponse, RecordProviderKey } from "../types.js";

const USER = "Write a long story";
const CLAUDE = "/model/anthropic.claude-sonnet-4-5-v1:0";
const chat = (stream: boolean) => ({
  model: "gpt-4o",
  stream,
  messages: [{ role: "user", content: USER }],
});

interface Wire {
  provider: RecordProviderKey;
  path: string;
  body: Record<string, unknown>;
  /** The provider's word for a reply cut off by its token limit. */
  native: string;
}

const converse = { messages: [{ role: "user", content: [{ text: USER }] }] };
const invoke = {
  anthropic_version: "bedrock-2023-05-31",
  max_tokens: 5,
  messages: chat(false).messages,
};
const gemini = { contents: [{ role: "user", parts: [{ text: USER }] }] };
const wires: Record<string, Wire> = {
  "Chat Completions": {
    provider: "openai",
    path: "/v1/chat/completions",
    body: chat(false),
    native: '"length"',
  },
  "Chat Completions stream": {
    provider: "openai",
    path: "/v1/chat/completions",
    body: chat(true),
    native: '"length"',
  },
  "OpenRouter stream": {
    provider: "openrouter",
    path: "/api/v1/chat/completions",
    body: chat(true),
    native: '"length"',
  },
  Responses: {
    provider: "openai",
    path: "/v1/responses",
    body: { model: "gpt-4o", input: USER },
    native: '"max_output_tokens"',
  },
  "Responses stream": {
    provider: "openai",
    path: "/v1/responses",
    body: { model: "gpt-4o", input: USER, stream: true },
    native: '"max_output_tokens"',
  },
  Anthropic: {
    provider: "anthropic",
    path: "/v1/messages",
    body: { ...chat(false), model: "claude-sonnet-4-5", max_tokens: 5 },
    native: '"max_tokens"',
  },
  "Anthropic stream": {
    provider: "anthropic",
    path: "/v1/messages",
    body: { ...chat(true), model: "claude-sonnet-4-5", max_tokens: 5 },
    native: '"max_tokens"',
  },
  Gemini: {
    provider: "gemini",
    path: "/v1beta/models/gemini-2.5-flash:generateContent",
    body: gemini,
    native: '"MAX_TOKENS"',
  },
  "Gemini stream": {
    provider: "gemini",
    path: "/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    body: gemini,
    native: '"MAX_TOKENS"',
  },
  Cohere: {
    provider: "cohere",
    path: "/v2/chat",
    body: { ...chat(false), model: "command-a-03-2025" },
    native: '"MAX_TOKENS"',
  },
  "Cohere stream": {
    provider: "cohere",
    path: "/v2/chat",
    body: { ...chat(true), model: "command-a-03-2025" },
    native: '"MAX_TOKENS"',
  },
  "Bedrock Converse": {
    provider: "bedrock",
    path: `${CLAUDE}/converse`,
    body: converse,
    native: '"max_tokens"',
  },
  "Bedrock Converse stream": {
    provider: "bedrock",
    path: `${CLAUDE}/converse-stream`,
    body: converse,
    native: '"max_tokens"',
  },
  "Bedrock InvokeModel": {
    provider: "bedrock",
    path: `${CLAUDE}/invoke`,
    body: invoke,
    native: '"max_tokens"',
  },
  "Bedrock InvokeModel stream": {
    provider: "bedrock",
    path: `${CLAUDE}/invoke-with-response-stream`,
    body: invoke,
    native: '"max_tokens"',
  },
};

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function start(options: ConstructorParameters<typeof LLMock>[0]): Promise<LLMock> {
  const mock = new LLMock({ port: 0, policy: { truncatedResponses: "native" }, ...options });
  await mock.start();
  cleanups.push(() => mock.stop());
  return mock;
}

/** The reply's text, with the base64 payloads of InvokeModel stream events decoded. */
async function ask(mock: LLMock, wire: Wire): Promise<string> {
  const res = await fetch(mock.url + wire.path, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify(wire.body),
  });
  expect(res.status).toBe(200);
  const text = Buffer.from(await res.arrayBuffer()).toString("latin1");
  return text.replace(/"bytes":"([^"]+)"/g, (_, b64: string) =>
    Buffer.from(b64, "base64").toString(),
  );
}

/** Serve `response` as the provider, record it, and replay the recording offline. */
async function recordAndReplay(
  wire: Wire,
  response: FixtureResponse,
  policy: AimockPolicy = { recordedFinishReason: "keep" },
) {
  const fixturePath = mkdtempSync(join(tmpdir(), "aimock-finish-reason-"));
  cleanups.push(() => rmSync(fixturePath, { recursive: true, force: true }));

  const upstream = await start({});
  upstream.on({ userMessage: USER }, response);
  const recorder = await start({
    record: { providers: { [wire.provider]: upstream.url }, fixturePath },
    policy: { truncatedResponses: "native", ...policy },
  });
  const live = await ask(recorder, wire);

  const files = readdirSync(fixturePath, { recursive: true, encoding: "utf8" });
  const [file] = files.filter((name) => name.endsWith(".json"));
  const saved = JSON.parse(readFileSync(join(fixturePath, file), "utf8")) as FixtureFile;

  const offline = await start({});
  offline.loadFixtureDir(fixturePath);
  return { live, recorded: saved.fixtures[0].response, replayed: await ask(offline, wire) };
}

describe("recording a reply cut off by its token limit", () => {
  it.each(Object.entries(wires))("%s keeps finishReason and replays it", async (_, wire) => {
    const { live, recorded, replayed } = await recordAndReplay(wire, {
      content: "Once upon a",
      finishReason: "length",
    });

    expect(live).toContain(wire.native);
    expect(recorded).toMatchObject({ content: "Once upon a", finishReason: "length" });
    expect(replayed).toContain(wire.native);
  });

  it.each(["Chat Completions stream", "Anthropic"])("%s keeps it on a tool call", async (name) => {
    const { recorded, replayed } = await recordAndReplay(wires[name], {
      toolCalls: [{ name: "save", arguments: '{"text":"Once"}' }],
      finishReason: "length",
    });

    expect(recorded).toMatchObject({ toolCalls: [{ name: "save" }], finishReason: "length" });
    expect(replayed).toContain(wires[name].native);
  });

  it.each(Object.entries(wires))("%s saves no finish reason by default", async (_, wire) => {
    const { live, recorded, replayed } = await recordAndReplay(
      wire,
      { content: "Once upon a", finishReason: "length" },
      {},
    );

    expect(live).toContain(wire.native);
    expect(recorded).not.toHaveProperty("finishReason");
    expect(replayed).not.toContain(wire.native);
  });

  it("is not in the results of the exported collapse functions", () => {
    const body = 'data: {"choices":[{"delta":{"content":"Once"},"finish_reason":"length"}]}\n\n';
    expect(collapseOpenAISSE(body)).toEqual({ content: "Once" });
    expect(collapseStreamingResponse("text/event-stream", "openai", body)).toEqual({
      content: "Once",
    });
  });

  it.each(Object.entries(wires))("%s adds nothing for a complete reply", async (_, wire) => {
    const { recorded } = await recordAndReplay(wire, { content: "The end." });

    expect(recorded).not.toHaveProperty("finishReason");
  });
});
