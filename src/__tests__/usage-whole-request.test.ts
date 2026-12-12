/**
 * The default usage (no fixture usage) counts the whole request a provider
 * bills as input: the system prompt or instructions, every message including
 * tool calls and tool results, and the tool definitions. OpenAI: "Tool
 * definitions (function schemas, MCP servers, etc.) add tokens to the
 * context"; Anthropic bills the `tools` parameter and `tool_use` /
 * `tool_result` blocks as input tokens; Gemini counts system instructions as
 * input. Each wire is driven through the real server, and each step that adds
 * a billed part must raise the reported prompt tokens by about its size.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LLMock } from "./helpers/misbehavior-enabled.js";

const SYSTEM = "You are a careful assistant who answers in full sentences. ".repeat(30);
const TOOL_DESCRIPTION = "Look up the current weather for a city and return a report. ".repeat(20);
const TOOL_ARGS = JSON.stringify({ city: "Paris", detail: "hourly ".repeat(40) });
const TOOL_RESULT = "Sunny, 21 degrees, light wind from the west. ".repeat(60);
const USER = "What is the weather in Paris?";

const SCHEMA = {
  type: "object",
  properties: { city: { type: "string" }, detail: { type: "string" } },
  required: ["city"],
};

interface Parts {
  system: boolean;
  tools: boolean;
  toolTurn: boolean;
}

interface Wire {
  name: string;
  path: string;
  body: (parts: Parts) => Record<string, unknown>;
  promptTokens: (json: Record<string, unknown>) => unknown;
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const chatMessages = ({ system, toolTurn }: Parts) => [
  ...(system ? [{ role: "system", content: SYSTEM }] : []),
  { role: "user", content: USER },
  ...(toolTurn
    ? [
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "get_weather", arguments: TOOL_ARGS },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: TOOL_RESULT },
      ]
    : []),
];

const openAITools = (parts: Parts) =>
  parts.tools
    ? {
        tools: [
          {
            type: "function",
            function: { name: "get_weather", description: TOOL_DESCRIPTION, parameters: SCHEMA },
          },
        ],
      }
    : {};

const anthropicBody = ({ system, tools, toolTurn }: Parts) => ({
  max_tokens: 64,
  ...(system ? { system: [{ type: "text", text: SYSTEM }] } : {}),
  ...(tools
    ? { tools: [{ name: "get_weather", description: TOOL_DESCRIPTION, input_schema: SCHEMA }] }
    : {}),
  messages: [
    { role: "user", content: USER },
    ...(toolTurn
      ? [
          {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "toolu_1",
                name: "get_weather",
                input: JSON.parse(TOOL_ARGS),
              },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_1",
                content: [{ type: "text", text: TOOL_RESULT }],
              },
            ],
          },
        ]
      : []),
  ],
});

const geminiBody = ({ system, tools, toolTurn }: Parts) => ({
  ...(system ? { systemInstruction: { parts: [{ text: SYSTEM }] } } : {}),
  ...(tools
    ? {
        tools: [
          {
            functionDeclarations: [
              { name: "get_weather", description: TOOL_DESCRIPTION, parameters: SCHEMA },
            ],
          },
        ],
      }
    : {}),
  contents: [
    { role: "user", parts: [{ text: USER }] },
    ...(toolTurn
      ? [
          {
            role: "model",
            parts: [{ functionCall: { name: "get_weather", args: JSON.parse(TOOL_ARGS) } }],
          },
          {
            role: "user",
            parts: [
              { functionResponse: { name: "get_weather", response: { report: TOOL_RESULT } } },
            ],
          },
        ]
      : []),
  ],
});

const BEDROCK_MODEL = encodeURIComponent("anthropic.claude-3-5-sonnet-20240620-v1:0");

/** Wires whose default usage is an estimate on every answer. */
const ordinaryWires: Wire[] = [
  {
    name: "Chat Completions",
    path: "/v1/chat/completions",
    body: (parts) => ({ model: "gpt-4o", messages: chatMessages(parts), ...openAITools(parts) }),
    promptTokens: (json: Json) => json.usage?.prompt_tokens,
  },
  {
    name: "OpenRouter chat",
    path: "/api/v1/chat/completions",
    body: (parts) => ({
      model: "openai/gpt-4o",
      messages: chatMessages(parts),
      ...openAITools(parts),
    }),
    promptTokens: (json: Json) => json.usage?.prompt_tokens,
  },
  {
    name: "Messages count_tokens",
    path: "/v1/messages/count_tokens",
    body: (parts) => ({ model: "claude-sonnet-4-5", ...anthropicBody(parts) }),
    promptTokens: (json: Json) => json.input_tokens,
  },
  {
    name: "Gemini countTokens",
    path: "/v1beta/models/gemini-2.5-flash:countTokens",
    body: geminiBody,
    promptTokens: (json: Json) => json.totalTokens,
  },
];

/** Wires that estimate usage when a fault rewrites the answer. */
const faultWires: Wire[] = [
  ordinaryWires[0],
  {
    name: "Responses",
    path: "/v1/responses",
    body: ({ system, tools, toolTurn }) => ({
      model: "gpt-4o",
      ...(system ? { instructions: SYSTEM } : {}),
      ...(tools
        ? {
            tools: [
              {
                type: "function",
                name: "get_weather",
                description: TOOL_DESCRIPTION,
                parameters: SCHEMA,
              },
            ],
          }
        : {}),
      input: [
        { role: "user", content: USER },
        ...(toolTurn
          ? [
              {
                type: "function_call",
                call_id: "call_1",
                name: "get_weather",
                arguments: TOOL_ARGS,
              },
              { type: "function_call_output", call_id: "call_1", output: TOOL_RESULT },
            ]
          : []),
      ],
    }),
    promptTokens: (json: Json) => json.usage?.input_tokens,
  },
  {
    name: "Anthropic Messages",
    path: "/v1/messages",
    body: (parts) => ({ model: "claude-sonnet-4-5", ...anthropicBody(parts) }),
    promptTokens: (json: Json) => json.usage?.input_tokens,
  },
  {
    name: "Bedrock InvokeModel",
    path: `/model/${BEDROCK_MODEL}/invoke`,
    body: (parts) => ({ anthropic_version: "bedrock-2023-05-31", ...anthropicBody(parts) }),
    promptTokens: (json: Json) => json.usage?.input_tokens,
  },
  {
    name: "Bedrock Converse",
    path: `/model/${BEDROCK_MODEL}/converse`,
    body: ({ system, tools, toolTurn }) => ({
      ...(system ? { system: [{ text: SYSTEM }] } : {}),
      ...(tools
        ? {
            toolConfig: {
              tools: [
                {
                  toolSpec: {
                    name: "get_weather",
                    description: TOOL_DESCRIPTION,
                    inputSchema: { json: SCHEMA },
                  },
                },
              ],
            },
          }
        : {}),
      messages: [
        { role: "user", content: [{ text: USER }] },
        ...(toolTurn
          ? [
              {
                role: "assistant",
                content: [
                  {
                    toolUse: {
                      toolUseId: "tooluse_1",
                      name: "get_weather",
                      input: JSON.parse(TOOL_ARGS),
                    },
                  },
                ],
              },
              {
                role: "user",
                content: [
                  { toolResult: { toolUseId: "tooluse_1", content: [{ text: TOOL_RESULT }] } },
                ],
              },
            ]
          : []),
      ],
    }),
    promptTokens: (json: Json) => json.usage?.inputTokens,
  },
  {
    name: "Gemini generateContent",
    path: "/v1beta/models/gemini-2.5-flash:generateContent",
    body: geminiBody,
    promptTokens: (json: Json) => json.usageMetadata?.promptTokenCount,
  },
  {
    name: "Ollama chat",
    path: "/api/chat",
    body: (parts) => ({
      model: "llama3.1",
      stream: false,
      messages: chatMessages(parts).map((message) =>
        message.role === "assistant"
          ? {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  function: { name: "get_weather", arguments: JSON.parse(TOOL_ARGS) },
                },
              ],
            }
          : message,
      ),
      ...openAITools(parts),
    }),
    promptTokens: (json: Json) => json.prompt_eval_count,
  },
  {
    name: "Cohere v2 chat",
    path: "/v2/chat",
    body: (parts) => ({
      model: "command-r-plus",
      messages: chatMessages(parts).map((message) =>
        message.role === "assistant"
          ? {
              role: "assistant",
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "get_weather", arguments: TOOL_ARGS },
                },
              ],
            }
          : message,
      ),
      ...openAITools(parts),
    }),
    promptTokens: (json: Json) => json.usage?.tokens?.input_tokens,
  },
];

const STEPS: { parts: Parts; added: number }[] = [
  { parts: { system: false, tools: false, toolTurn: false }, added: 0 },
  { parts: { system: true, tools: false, toolTurn: false }, added: SYSTEM.length },
  { parts: { system: true, tools: true, toolTurn: false }, added: TOOL_DESCRIPTION.length },
  {
    parts: { system: true, tools: true, toolTurn: true },
    // The call (its arguments) and its result are both billed input.
    added: TOOL_ARGS.length + TOOL_RESULT.length,
  },
];

async function promptTokensPerStep(url: string, wire: Wire): Promise<number[]> {
  const counts: number[] = [];
  for (const { parts } of STEPS) {
    const response = await fetch(`${url}${wire.path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(wire.body(parts)),
    });
    const text = await response.text();
    expect(response.status, `${wire.name}: ${text.slice(0, 300)}`).toBe(200);
    const count = wire.promptTokens(JSON.parse(text) as Record<string, unknown>);
    expect(typeof count, `${wire.name} usage in ${text.slice(0, 300)}`).toBe("number");
    counts.push(count as number);
  }
  return counts;
}

function expectGrowsWithEachPart(counts: number[]): void {
  expect(counts[0]).toBeGreaterThan(0);
  for (let i = 1; i < STEPS.length; i++) {
    // Each billed part adds at least its own length at ~4 characters a token.
    expect(counts[i] - counts[i - 1]).toBeGreaterThanOrEqual(Math.floor(STEPS[i].added / 4) - 1);
  }
}

describe("default usage counts the whole request", () => {
  const ordinary = new LLMock({ port: 0 });
  const faulted = new LLMock({ port: 0 });
  let ordinaryUrl = "";
  let faultedUrl = "";

  beforeAll(async () => {
    ordinary.addFixture({ match: {}, response: { content: "It is sunny." } });
    faulted.addFixture({
      match: {},
      response: { content: "It is sunny." },
      misbehavior: "empty-response",
    });
    ordinaryUrl = await ordinary.start();
    faultedUrl = await faulted.start();
  });

  afterAll(async () => {
    await ordinary.stop();
    await faulted.stop();
  });

  it.each(ordinaryWires.map((wire) => [wire.name, wire] as const))(
    "%s: system prompt, tool definitions and a tool turn each raise prompt tokens",
    async (_name, wire) => {
      expectGrowsWithEachPart(await promptTokensPerStep(ordinaryUrl, wire));
    },
  );

  it.each(faultWires.map((wire) => [wire.name, wire] as const))(
    "%s with a fault applied: system prompt, tool definitions and a tool turn each raise prompt tokens",
    async (_name, wire) => {
      expectGrowsWithEachPart(await promptTokensPerStep(faultedUrl, wire));
    },
  );

  it("Chat Completions streaming usage chunk counts the same whole request", async () => {
    const parts: Parts = { system: true, tools: true, toolTurn: true };
    const body = { model: "gpt-4o", messages: chatMessages(parts), ...openAITools(parts) };
    const plain = (await (
      await fetch(`${ordinaryUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    ).json()) as Json;
    const streamed = await (
      await fetch(`${ordinaryUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true } }),
      })
    ).text();
    const usageChunk = streamed
      .split("\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)) as Json)
      .find((chunk) => chunk.usage);
    expect(usageChunk?.usage.prompt_tokens).toBe(plain.usage.prompt_tokens);
    expect(plain.usage.prompt_tokens).toBeGreaterThan(
      (SYSTEM.length + TOOL_DESCRIPTION.length + TOOL_RESULT.length) / 4,
    );
  });

  it("a fixture's own usage is served as given", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: {},
      response: { content: "ok", usage: { prompt_tokens: 7, completion_tokens: 3 } },
    });
    const url = await mock.start();
    try {
      const parts: Parts = { system: true, tools: true, toolTurn: true };
      const json = (await (
        await fetch(`${url}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "gpt-4o",
            messages: chatMessages(parts),
            ...openAITools(parts),
          }),
        })
      ).json()) as Json;
      expect(json.usage).toMatchObject({ prompt_tokens: 7, completion_tokens: 3 });
    } finally {
      await mock.stop();
    }
  });
});
