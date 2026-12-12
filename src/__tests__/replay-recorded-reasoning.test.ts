/**
 * A recorded tool loop replays as it ran: every reasoning value the recording carries is served
 * byte for byte, and when the client sends it back on the next turn, aimock accepts it as the
 * provider did, strict mode included.
 *
 * Providers sign or encrypt reasoning so a client can hand it back: OpenAI Responses
 * `encrypted_content`, Anthropic `thinking` signatures and `redacted_thinking` data (Messages and
 * Bedrock InvokeModel), Bedrock Converse `reasoningContent` signatures and `redactedContent`, and
 * Gemini `thoughtSignature`. aimock cannot verify a real one, so a value a loaded recording carries
 * (or one aimock served) is authentic. 1.52.0 checked these values but knew only the ones it
 * issued and a structured fixture's `reasoningSignature`, so a recorded (raw) loop was refused on
 * its second step.
 */
import { afterEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";
import type { Fixture } from "../types.js";

// Opaque values as the providers send them: base64 aimock did not issue.
const SIGNATURE = Buffer.from("anthropic-recorded-signature:7d3c1a").toString("base64");
const REDACTED = Buffer.from("anthropic-recorded-redacted-thinking:91f0").toString("base64");
const ENCRYPTED = Buffer.from("openai-recorded-encrypted-content:44aa").toString("base64");
const CONVERSE_SIGNATURE = Buffer.from("bedrock-recorded-signature:0b2e").toString("base64");
const CONVERSE_REDACTED = Buffer.from("bedrock-recorded-redacted:5c19").toString("base64");
const THOUGHT_SIGNATURE = Buffer.from("gemini-recorded-thought-signature:e7").toString("base64");
const CHAT_THOUGHT_SIGNATURE = Buffer.from("gemini-recorded-chat-signature:a4").toString("base64");

const USER = "Look up order 48213.";
const RESULT = '{"order":"48213","status":"delivered"}';
const BEDROCK_MODEL = encodeURIComponent("anthropic.claude-sonnet-4-5-20250929-v1:0");

/** The recorded answer to step 1 (a tool call with reasoning) and step 2 (the final answer). */
interface Loop {
  name: string;
  path: string;
  wire:
    | "openai-responses"
    | "anthropic"
    | "bedrock-invoke"
    | "bedrock-converse"
    | "gemini"
    | "openai-chat";
  step1: Record<string, unknown>;
  step2: Record<string, unknown>;
  /** Step 1's request, and step 2's: the conversation with step 1's answer handed back. */
  request: (answer?: Record<string, unknown>) => Record<string, unknown>;
}

const anthropicStep1 = {
  id: "msg_recorded_1",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-4-5-20250929",
  content: [
    { type: "thinking", thinking: "I should look the order up.", signature: SIGNATURE },
    { type: "redacted_thinking", data: REDACTED },
    { type: "tool_use", id: "toolu_recorded_1", name: "get_order", input: { order: "48213" } },
  ],
  stop_reason: "tool_use",
  stop_sequence: null,
  usage: { input_tokens: 412, output_tokens: 96 },
};
const anthropicStep2 = {
  id: "msg_recorded_2",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-4-5-20250929",
  content: [{ type: "text", text: "Order 48213 was delivered." }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 530, output_tokens: 12 },
};
const anthropicRequest = (answer?: Record<string, unknown>) => ({
  max_tokens: 2048,
  thinking: { type: "enabled", budget_tokens: 1024 },
  tools: [{ name: "get_order", input_schema: { type: "object" } }],
  messages: [
    { role: "user", content: USER },
    ...(answer
      ? [
          { role: "assistant", content: answer.content },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_recorded_1", content: RESULT }],
          },
        ]
      : []),
  ],
});

const loops: Loop[] = [
  {
    name: "OpenAI Responses: encrypted_content",
    path: "/v1/responses",
    wire: "openai-responses",
    step1: {
      id: "resp_recorded_1",
      object: "response",
      status: "completed",
      model: "gpt-5.5",
      output: [
        { type: "reasoning", id: "rs_recorded_1", summary: [], encrypted_content: ENCRYPTED },
        {
          type: "function_call",
          id: "fc_recorded_1",
          call_id: "call_recorded_1",
          name: "get_order",
          arguments: '{"order":"48213"}',
          status: "completed",
        },
      ],
      usage: { input_tokens: 380, output_tokens: 90, total_tokens: 470 },
    },
    step2: {
      id: "resp_recorded_2",
      object: "response",
      status: "completed",
      model: "gpt-5.5",
      output: [
        {
          type: "message",
          id: "msg_recorded_2",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "Order 48213 was delivered.", annotations: [] }],
        },
      ],
      usage: { input_tokens: 480, output_tokens: 10, total_tokens: 490 },
    },
    request: (answer) => ({
      model: "gpt-5.5",
      store: false,
      include: ["reasoning.encrypted_content"],
      tools: [{ type: "function", name: "get_order", parameters: { type: "object" } }],
      input: [
        { role: "user", content: USER },
        ...(answer
          ? [
              ...(answer.output as unknown[]),
              { type: "function_call_output", call_id: "call_recorded_1", output: RESULT },
            ]
          : []),
      ],
    }),
  },
  {
    name: "Anthropic Messages: thinking signature and redacted thinking",
    path: "/v1/messages",
    wire: "anthropic",
    step1: anthropicStep1,
    step2: anthropicStep2,
    request: (answer) => ({ model: "claude-sonnet-4-5-20250929", ...anthropicRequest(answer) }),
  },
  {
    name: "Bedrock InvokeModel: thinking signature and redacted thinking",
    path: `/model/${BEDROCK_MODEL}/invoke`,
    wire: "bedrock-invoke",
    step1: anthropicStep1,
    step2: anthropicStep2,
    request: (answer) => ({ anthropic_version: "bedrock-2023-05-31", ...anthropicRequest(answer) }),
  },
  {
    name: "Bedrock Converse: reasoningContent signature and redactedContent",
    path: `/model/${BEDROCK_MODEL}/converse`,
    wire: "bedrock-converse",
    step1: {
      output: {
        message: {
          role: "assistant",
          content: [
            {
              reasoningContent: {
                reasoningText: {
                  text: "I should look the order up.",
                  signature: CONVERSE_SIGNATURE,
                },
              },
            },
            { reasoningContent: { redactedContent: CONVERSE_REDACTED } },
            {
              toolUse: {
                toolUseId: "tooluse_recorded_1",
                name: "get_order",
                input: { order: "48213" },
              },
            },
          ],
        },
      },
      stopReason: "tool_use",
      usage: { inputTokens: 400, outputTokens: 95, totalTokens: 495 },
      metrics: { latencyMs: 900 },
    },
    step2: {
      output: {
        message: { role: "assistant", content: [{ text: "Order 48213 was delivered." }] },
      },
      stopReason: "end_turn",
      usage: { inputTokens: 520, outputTokens: 12, totalTokens: 532 },
      metrics: { latencyMs: 400 },
    },
    request: (answer) => ({
      additionalModelRequestFields: { thinking: { type: "enabled", budget_tokens: 1024 } },
      toolConfig: {
        tools: [{ toolSpec: { name: "get_order", inputSchema: { json: { type: "object" } } } }],
      },
      messages: [
        { role: "user", content: [{ text: USER }] },
        ...(answer
          ? [
              (answer.output as { message: unknown }).message,
              {
                role: "user",
                content: [
                  {
                    toolResult: { toolUseId: "tooluse_recorded_1", content: [{ text: RESULT }] },
                  },
                ],
              },
            ]
          : []),
      ],
    }),
  },
  {
    name: "Gemini 3 generateContent: thoughtSignature",
    path: "/v1beta/models/gemini-3-flash:generateContent",
    wire: "gemini",
    step1: {
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              {
                functionCall: { name: "get_order", args: { order: "48213" } },
                thoughtSignature: THOUGHT_SIGNATURE,
              },
            ],
          },
          finishReason: "STOP",
          index: 0,
        },
      ],
      usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 40, totalTokenCount: 340 },
      modelVersion: "gemini-3-flash",
    },
    step2: {
      candidates: [
        {
          content: { role: "model", parts: [{ text: "Order 48213 was delivered." }] },
          finishReason: "STOP",
          index: 0,
        },
      ],
      usageMetadata: { promptTokenCount: 360, candidatesTokenCount: 8, totalTokenCount: 368 },
      modelVersion: "gemini-3-flash",
    },
    request: (answer) => ({
      tools: [{ functionDeclarations: [{ name: "get_order", parameters: { type: "object" } }] }],
      contents: [
        { role: "user", parts: [{ text: USER }] },
        ...(answer
          ? [
              (answer.candidates as { content: unknown }[])[0].content,
              {
                role: "user",
                parts: [{ functionResponse: { name: "get_order", response: JSON.parse(RESULT) } }],
              },
            ]
          : []),
      ],
    }),
  },
  {
    name: "Gemini 3 on Google's Chat Completions: extra_content thought_signature",
    path: "/v1/chat/completions",
    wire: "openai-chat",
    step1: {
      id: "chatcmpl-recorded-1",
      object: "chat.completion",
      created: 1797040471,
      model: "gemini-3-flash",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "function-call-recorded-1",
                type: "function",
                function: { name: "get_order", arguments: '{"order":"48213"}' },
                extra_content: { google: { thought_signature: CHAT_THOUGHT_SIGNATURE } },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 300, completion_tokens: 40, total_tokens: 340 },
    },
    step2: {
      id: "chatcmpl-recorded-2",
      object: "chat.completion",
      created: 1797040473,
      model: "gemini-3-flash",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Order 48213 was delivered." },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 360, completion_tokens: 8, total_tokens: 368 },
    },
    request: (answer) => ({
      model: "gemini-3-flash",
      tools: [
        { type: "function", function: { name: "get_order", parameters: { type: "object" } } },
      ],
      messages: [
        { role: "user", content: USER },
        ...(answer
          ? [
              (answer.choices as { message: unknown }[])[0].message,
              { role: "tool", tool_call_id: "function-call-recorded-1", content: RESULT },
            ]
          : []),
      ],
    }),
  },
];

/** The two recorded answers as the recorder writes them: raw bodies, matched by the turn. */
function recording(loop: Loop): Fixture[] {
  return [
    {
      match: { hasToolResult: false },
      response: { raw: { wire: loop.wire, json: loop.step1 } },
    } as Fixture,
    {
      match: { hasToolResult: true },
      response: { raw: { wire: loop.wire, json: loop.step2 } },
    } as Fixture,
  ];
}

async function post(url: string, body: Record<string, unknown>) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}

describe("a recorded tool loop with reasoning replays strictly, as recorded", () => {
  let mock: LLMock | undefined;
  afterEach(async () => {
    await mock?.stop();
    mock = undefined;
  });

  it.each(loops.map((loop) => [loop.name, loop] as const))("%s", async (_name, loop) => {
    mock = new LLMock({ port: 0, strict: true, logLevel: "silent" });
    mock.addFixtures(recording(loop));
    const url = await mock.start();

    // Step 1: the recorded answer, its reasoning value included, byte for byte.
    const first = await post(`${url}${loop.path}`, loop.request());
    expect(first.status, first.text).toBe(200);
    expect(first.text).toBe(JSON.stringify(loop.step1));

    // Step 2: the client hands the reasoning back; the provider accepted it, so aimock does too.
    const second = await post(
      `${url}${loop.path}`,
      loop.request(JSON.parse(first.text) as Record<string, unknown>),
    );
    expect(second.status, second.text).toBe(200);
    expect(second.text).toBe(JSON.stringify(loop.step2));
  });

  it("Anthropic Messages streamed: the recorded signature_delta and redacted block", async () => {
    const streamSignature = Buffer.from("anthropic-recorded-stream-signature:3a").toString(
      "base64",
    );
    const streamRedacted = Buffer.from("anthropic-recorded-stream-redacted:6d").toString("base64");
    const events = [
      { type: "message_start", message: { ...anthropicStep1, content: [], stop_reason: null } },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "", signature: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "I should look the order up." },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: streamSignature },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "content_block_start",
        index: 1,
        content_block: { type: "redacted_thinking", data: streamRedacted },
      },
      { type: "content_block_stop", index: 1 },
      {
        type: "content_block_start",
        index: 2,
        content_block: { type: "tool_use", id: "toolu_recorded_1", name: "get_order", input: {} },
      },
      {
        type: "content_block_delta",
        index: 2,
        delta: { type: "input_json_delta", partial_json: '{"order":"48213"}' },
      },
      { type: "content_block_stop", index: 2 },
      {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 96 },
      },
      { type: "message_stop" },
    ];
    mock = new LLMock({ port: 0, strict: true, logLevel: "silent" });
    mock.addFixtures([
      {
        match: { hasToolResult: false },
        response: { raw: { wire: "anthropic", events } },
      } as Fixture,
      recording(loops[1])[1],
    ]);
    const url = await mock.start();
    const first = await post(`${url}/v1/messages`, {
      model: "claude-sonnet-4-5-20250929",
      stream: true,
      ...anthropicRequest(),
    });
    expect(first.status, first.text).toBe(200);
    for (const event of events) expect(first.text).toContain(JSON.stringify(event));
    const second = await post(`${url}/v1/messages`, {
      model: "claude-sonnet-4-5-20250929",
      ...anthropicRequest({
        content: [
          { type: "thinking", thinking: "I should look the order up.", signature: streamSignature },
          { type: "redacted_thinking", data: streamRedacted },
          {
            type: "tool_use",
            id: "toolu_recorded_1",
            name: "get_order",
            input: { order: "48213" },
          },
        ],
      }),
    });
    expect(second.status, second.text).toBe(200);
  });

  it("a recorded answer a factory serves is accepted when handed back", async () => {
    const loop = loops[0];
    mock = new LLMock({ port: 0, strict: true, logLevel: "silent" });
    // The value is in no loaded fixture, and no earlier test served it: the factory makes the
    // reply at request time.
    const made = structuredClone(loop.step1) as { output: Record<string, unknown>[] };
    made.output[0].encrypted_content = Buffer.from("openai-factory-made-content:2f").toString(
      "base64",
    );
    mock.on({ hasToolResult: false }, () => ({ raw: { wire: loop.wire, json: made } }));
    mock.addFixtures([recording(loop)[1]]);
    const url = await mock.start();
    const first = await post(`${url}${loop.path}`, loop.request());
    expect(first.status, first.text).toBe(200);
    const second = await post(
      `${url}${loop.path}`,
      loop.request(JSON.parse(first.text) as Record<string, unknown>),
    );
    expect(second.status, second.text).toBe(200);
  });

  it("a reasoning value no recording carries is still refused", async () => {
    const loop = loops[0];
    mock = new LLMock({ port: 0, strict: true, logLevel: "silent" });
    mock.addFixtures(recording(loop));
    const url = await mock.start();
    const forged = structuredClone(loop.step1) as { output: Record<string, unknown>[] };
    forged.output[0].encrypted_content = Buffer.from("forged").toString("base64");
    const refused = await post(`${url}${loop.path}`, loop.request(forged));
    expect(refused.status).toBe(400);
    expect(JSON.parse(refused.text)).toMatchObject({
      error: { code: "invalid_encrypted_content" },
    });
  });
});
