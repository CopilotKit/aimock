/**
 * Anthropic Messages and Bedrock InvokeModel replies always report what the request cost, as the
 * real API does, even when the fixture scripts no usage
 * (https://platform.claude.com/docs/en/build-with-claude/streaming, read 2026-12-12):
 *
 *  - a reply's `usage` carries `input_tokens`, `output_tokens`, `cache_creation_input_tokens` and
 *    `cache_read_input_tokens`;
 *  - streamed, `message_start`'s message carries them, and `message_delta` repeats them with the
 *    cumulative `output_tokens`.
 *
 * aimock estimates the counts (4 characters a token) from the whole request (system, messages, tool
 * calls and results, tool definitions) and the served output. It models no prompt cache, so both
 * cache counts are 0: it never reports a hit it did not have. A fixture's own usage wins.
 */
import {
  BedrockRuntimeClient,
  InvokeModelWithResponseStreamCommand,
} from "@aws-sdk/client-bedrock-runtime";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { afterEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";

const SYSTEM = "You are a careful assistant who answers in full sentences. ".repeat(30);
const TOOL_DESCRIPTION = "Look up one order: items, address, customer and status. ".repeat(20);
const TOOL_RESULT = "Delivered on Tuesday, signed for at the front desk. ".repeat(60);
const ANSWER = "Order 48213 was delivered on Tuesday.";
const BEDROCK_MODEL = encodeURIComponent("anthropic.claude-sonnet-4-5-20250929-v1:0");

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

interface Parts {
  system: boolean;
  tools: boolean;
  toolTurn: boolean;
}

function body(parts: Parts): Json {
  return {
    max_tokens: 1024,
    ...(parts.system ? { system: SYSTEM } : {}),
    ...(parts.tools
      ? {
          tools: [
            {
              name: "get_order",
              description: TOOL_DESCRIPTION,
              input_schema: { type: "object", properties: { order: { type: "string" } } },
            },
          ],
        }
      : {}),
    messages: [
      { role: "user", content: "Where is order 48213?" },
      ...(parts.toolTurn
        ? [
            {
              role: "assistant",
              content: [
                { type: "tool_use", id: "toolu_1", name: "get_order", input: { order: "48213" } },
              ],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "toolu_1", content: TOOL_RESULT }],
            },
          ]
        : []),
    ],
  };
}

const wires = [
  {
    name: "Messages",
    path: "/v1/messages",
    request: (parts: Parts, stream: boolean) => ({
      model: "claude-sonnet-4-5-20250929",
      ...body(parts),
      ...(stream ? { stream: true } : {}),
    }),
    streamPath: "/v1/messages",
  },
  {
    name: "Bedrock InvokeModel",
    path: `/model/${BEDROCK_MODEL}/invoke`,
    request: (parts: Parts) => ({ anthropic_version: "bedrock-2023-05-31", ...body(parts) }),
    streamPath: undefined,
  },
] as const;

async function post(url: string, payload: Json) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify(payload),
  });
  return { status: response.status, text: await response.text() };
}

/** The usage objects of a Messages SSE stream, by event type. */
function streamUsage(text: string): { start?: Json; delta?: Json } {
  const events = text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as Json);
  return {
    start: events.find((event) => event.type === "message_start")?.message?.usage,
    delta: events.find((event) => event.type === "message_delta")?.usage,
  };
}

describe("Anthropic replies report what the request cost when the fixture scripts no usage", () => {
  let mock: LLMock | undefined;
  afterEach(async () => {
    await mock?.stop();
    mock = undefined;
  });

  async function start(response: Json = { content: ANSWER }) {
    mock = new LLMock({ port: 0, logLevel: "silent" });
    mock.addFixture({ match: {}, response } as never);
    return mock.start();
  }

  it.each(wires.map((wire) => [wire.name, wire] as const))(
    "%s: the documented usage fields, cache counts 0, and input that grows with the request",
    async (_name, wire) => {
      const url = await start();
      const counts: number[] = [];
      for (const parts of [
        { system: false, tools: false, toolTurn: false },
        { system: true, tools: false, toolTurn: false },
        { system: true, tools: true, toolTurn: false },
        { system: true, tools: true, toolTurn: true },
      ]) {
        const reply = await post(`${url}${wire.path}`, wire.request(parts, false));
        expect(reply.status, reply.text).toBe(200);
        const usage = (JSON.parse(reply.text) as Json).usage as Json;
        expect(usage).toMatchObject({
          input_tokens: expect.any(Number),
          output_tokens: Math.ceil(ANSWER.length / 4),
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        });
        counts.push(usage.input_tokens as number);
      }
      expect(counts[0]).toBeGreaterThan(0);
      // Each billed part adds at least its own length at ~4 characters a token.
      expect(counts[1] - counts[0]).toBeGreaterThanOrEqual(Math.floor(SYSTEM.length / 4) - 1);
      expect(counts[2] - counts[1]).toBeGreaterThanOrEqual(
        Math.floor(TOOL_DESCRIPTION.length / 4) - 1,
      );
      expect(counts[3] - counts[2]).toBeGreaterThanOrEqual(Math.floor(TOOL_RESULT.length / 4) - 1);
    },
  );

  it("Messages streamed: message_start and message_delta carry the counts", async () => {
    const url = await start();
    const parts = { system: true, tools: true, toolTurn: true };
    const plain = (
      JSON.parse((await post(`${url}/v1/messages`, wires[0].request(parts, false))).text) as Json
    ).usage as Json;
    const streamed = await post(`${url}/v1/messages`, wires[0].request(parts, true));
    expect(streamed.status, streamed.text).toBe(200);
    const { start: startUsage, delta } = streamUsage(streamed.text);
    expect(startUsage).toMatchObject({
      input_tokens: plain.input_tokens,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: expect.any(Number),
    });
    expect(delta).toMatchObject({
      input_tokens: plain.input_tokens,
      output_tokens: plain.output_tokens,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    });
  });

  it("Bedrock InvokeModel streamed, through the AWS SDK: message_start and invocation metrics carry the counts", async () => {
    const url = await start();
    const client = new BedrockRuntimeClient({
      endpoint: url,
      region: "us-east-1",
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
      maxAttempts: 1,
      // aimock serves HTTP/1.1, as the other Bedrock SDK tests set up.
      requestHandler: new NodeHttpHandler(),
    });
    const parts = { system: true, tools: true, toolTurn: true };
    const plain = (
      JSON.parse((await post(`${url}${wires[1].path}`, wires[1].request(parts))).text) as Json
    ).usage as Json;
    const result = await client.send(
      new InvokeModelWithResponseStreamCommand({
        modelId: decodeURIComponent(BEDROCK_MODEL),
        contentType: "application/json",
        body: JSON.stringify(wires[1].request(parts)),
      }),
    );
    const events: Json[] = [];
    for await (const item of result.body ?? []) {
      if (item.chunk?.bytes) events.push(JSON.parse(Buffer.from(item.chunk.bytes).toString()));
    }
    client.destroy();
    expect(events.find((event) => event.type === "message_start")?.message?.usage).toMatchObject({
      input_tokens: plain.input_tokens,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    });
    expect(
      events.find((event) => event.type === "message_stop")?.["amazon-bedrock-invocationMetrics"],
    ).toMatchObject({
      inputTokenCount: plain.input_tokens,
      outputTokenCount: plain.output_tokens,
    });
  });

  it("a tool-call reply counts its call as output", async () => {
    const url = await start({
      toolCalls: [{ name: "get_order", arguments: JSON.stringify({ order: "48213" }) }],
    });
    const reply = await post(
      `${url}/v1/messages`,
      wires[0].request({ system: false, tools: true, toolTurn: false }, false),
    );
    const usage = (JSON.parse(reply.text) as Json).usage as Json;
    expect(usage.output_tokens).toBe(Math.ceil('get_order{"order":"48213"}'.length / 4));
    expect(usage.input_tokens).toBeGreaterThan(Math.floor(TOOL_DESCRIPTION.length / 4));
  });

  it("a fixture's own usage wins, cache counts included", async () => {
    const url = await start({
      content: ANSWER,
      usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 5 },
    });
    for (const wire of wires) {
      const reply = await post(
        `${url}${wire.path}`,
        wire.request({ system: true, tools: true, toolTurn: true }, false),
      );
      expect((JSON.parse(reply.text) as Json).usage).toMatchObject({
        input_tokens: 7,
        output_tokens: 3,
        cache_read_input_tokens: 5,
        cache_creation_input_tokens: 0,
      });
    }
  });
});
