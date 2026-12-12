/**
 * A recording replays: the real signatures a provider signed its reasoning with come back on the
 * next request and are honoured, on every wire aimock checks them on (recorded-signatures.ts).
 *
 * Each case is a two-step tool turn on recorded answers. The first answer is a raw fixture as a
 * recording keeps it, carrying a real-looking provider signature (one aimock never issued). The
 * second request sends the turn back with the call's result, signature unchanged, as a client
 * must. It is answered when the recording carries the signature, whether the fixture is loaded or
 * a response factory serves it; and refused with the provider's own error when nothing aimock
 * served or loaded carries it, as the real API refuses a signature it did not issue.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type ServerInstance } from "../server.js";
import type { Fixture, RawResponse } from "../types.js";

let server: ServerInstance | undefined;
afterEach(async () => {
  const running = server;
  server = undefined;
  if (running) await new Promise<void>((done) => running.server.close(() => done()));
});

/** A provider-looking signature: opaque standard base64, which no aimock key signed. */
function realLooking(seed: number): string {
  return Buffer.from(Array.from({ length: 360 }, (_, i) => (i * 31 + seed * 17) % 256)).toString(
    "base64",
  );
}

/** The same signature with one character changed: one nobody issued. */
function tampered(signature: string): string {
  return `${signature.slice(0, 40)}${signature[40] === "A" ? "B" : "A"}${signature.slice(41)}`;
}

interface Wire {
  name: string;
  path: string;
  /** The recorded first answer: a raw fixture carrying `signature`. */
  first(signature: string): RawResponse;
  /** The recorded final answer. */
  last: RawResponse;
  /** The first request. */
  ask: Record<string, unknown>;
  /** The second request: the first answer sent back, with the call's result. */
  answer(first: Record<string, unknown>): Record<string, unknown>;
  /** Where the signature sits in the first answer, to send back a changed one. */
  resign(first: Record<string, unknown>, signature: string): void;
  /** The provider's refusal of a signature it did not issue. */
  refusal: RegExp;
}

const CLAUDE_TURN = (model: string, signature: string) => ({
  id: "msg_rec_1",
  type: "message",
  role: "assistant",
  model,
  content: [
    { type: "thinking", thinking: "I should look the weather up.", signature },
    { type: "tool_use", id: "toolu_rec_1", name: "get_weather", input: { city: "Lima" } },
  ],
  stop_reason: "tool_use",
  stop_sequence: null,
  usage: { input_tokens: 12, output_tokens: 20 },
});

const CLAUDE_DONE = (model: string) => ({
  id: "msg_rec_2",
  type: "message",
  role: "assistant",
  model,
  content: [{ type: "text", text: "It rains in Lima." }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 40, output_tokens: 6 },
});

const CLAUDE_TOOLS = [
  {
    name: "get_weather",
    input_schema: { type: "object", properties: { city: { type: "string" } } },
  },
];

function claudeAnswer(first: Record<string, unknown>, head: Record<string, unknown>) {
  return {
    ...head,
    messages: [
      { role: "user", content: "weather in Lima" },
      { role: "assistant", content: first.content },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_rec_1", content: "Rain, 18C" }],
      },
    ],
  };
}

function claudeResign(first: Record<string, unknown>, signature: string) {
  (first.content as Record<string, unknown>[])[0]!.signature = signature;
}

const ANTHROPIC_MODEL = "claude-sonnet-4-5";
const BEDROCK_MODEL = "anthropic.claude-sonnet-4-5-20250929-v1:0";
const GEMINI_MODEL = "gemini-3-flash";

const anthropicHead = {
  model: ANTHROPIC_MODEL,
  max_tokens: 2048,
  thinking: { type: "enabled", budget_tokens: 1024 },
  tools: CLAUDE_TOOLS,
};

const bedrockHead = {
  anthropic_version: "bedrock-2023-05-31",
  max_tokens: 2048,
  thinking: { type: "enabled", budget_tokens: 1024 },
  tools: CLAUDE_TOOLS,
};

const chatTools = [
  {
    type: "function",
    function: {
      name: "get_weather",
      parameters: { type: "object", properties: { city: { type: "string" } } },
    },
  },
];

const wires: Wire[] = [
  {
    name: "Anthropic Messages: a thinking block's signature",
    path: "/v1/messages",
    first: (signature) => ({
      raw: { wire: "anthropic", json: CLAUDE_TURN(ANTHROPIC_MODEL, signature) },
    }),
    last: { raw: { wire: "anthropic", json: CLAUDE_DONE(ANTHROPIC_MODEL) } },
    ask: { ...anthropicHead, messages: [{ role: "user", content: "weather in Lima" }] },
    answer: (first) => claudeAnswer(first, anthropicHead),
    resign: claudeResign,
    refusal: /Invalid `signature` in `thinking` block/,
  },
  {
    name: "Bedrock InvokeModel: a Claude thinking block's signature",
    path: `/model/${BEDROCK_MODEL}/invoke`,
    first: (signature) => ({
      raw: { wire: "bedrock-invoke", json: CLAUDE_TURN(BEDROCK_MODEL, signature) },
    }),
    last: { raw: { wire: "bedrock-invoke", json: CLAUDE_DONE(BEDROCK_MODEL) } },
    ask: { ...bedrockHead, messages: [{ role: "user", content: "weather in Lima" }] },
    answer: (first) => claudeAnswer(first, bedrockHead),
    resign: claudeResign,
    refusal: /Invalid `signature` in `thinking` block/,
  },
  {
    name: "Gemini generateContent: a function call's thoughtSignature",
    path: `/v1beta/models/${GEMINI_MODEL}:generateContent`,
    first: (signature) => ({
      raw: {
        wire: "gemini",
        json: {
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: { name: "get_weather", args: { city: "Lima" } },
                    thoughtSignature: signature,
                  },
                ],
              },
              finishReason: "STOP",
              index: 0,
            },
          ],
          usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8, totalTokenCount: 20 },
          modelVersion: GEMINI_MODEL,
        },
      },
    }),
    last: {
      raw: {
        wire: "gemini",
        json: {
          candidates: [
            {
              content: { role: "model", parts: [{ text: "It rains in Lima." }] },
              finishReason: "STOP",
              index: 0,
            },
          ],
          usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 6, totalTokenCount: 46 },
          modelVersion: GEMINI_MODEL,
        },
      },
    },
    ask: {
      contents: [{ role: "user", parts: [{ text: "weather in Lima" }] }],
      tools: [
        {
          functionDeclarations: [
            {
              name: "get_weather",
              parameters: { type: "object", properties: { city: { type: "string" } } },
            },
          ],
        },
      ],
    },
    answer: (first) => {
      const candidate = (first.candidates as Record<string, unknown>[])[0]!;
      return {
        contents: [
          { role: "user", parts: [{ text: "weather in Lima" }] },
          candidate.content,
          {
            role: "user",
            parts: [
              { functionResponse: { name: "get_weather", response: { result: "Rain, 18C" } } },
            ],
          },
        ],
      };
    },
    resign: (first, signature) => {
      const candidate = (first.candidates as Record<string, unknown>[])[0]!;
      const parts = (candidate.content as { parts: Record<string, unknown>[] }).parts;
      parts[0]!.thoughtSignature = signature;
    },
    refusal: /Corrupted thought signature/,
  },
  {
    name: "Google's OpenAI-compatible Chat Completions: a tool call's thought_signature",
    path: "/v1/chat/completions",
    first: (signature) => ({
      raw: {
        wire: "openai-chat",
        json: {
          id: "chatcmpl-rec-1",
          object: "chat.completion",
          created: 1765500000,
          model: GEMINI_MODEL,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_rec_1",
                    type: "function",
                    function: { name: "get_weather", arguments: '{"city":"Lima"}' },
                    extra_content: { google: { thought_signature: signature } },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        },
      },
    }),
    last: {
      raw: {
        wire: "openai-chat",
        json: {
          id: "chatcmpl-rec-2",
          object: "chat.completion",
          created: 1765500001,
          model: GEMINI_MODEL,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "It rains in Lima." },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 6, total_tokens: 46 },
        },
      },
    },
    ask: {
      model: GEMINI_MODEL,
      messages: [{ role: "user", content: "weather in Lima" }],
      tools: chatTools,
    },
    answer: (first) => {
      const message = (first.choices as { message: Record<string, unknown> }[])[0]!.message;
      return {
        model: GEMINI_MODEL,
        tools: chatTools,
        messages: [
          { role: "user", content: "weather in Lima" },
          message,
          { role: "tool", tool_call_id: "call_rec_1", content: "Rain, 18C" },
        ],
      };
    },
    resign: (first, signature) => {
      const message = (first.choices as { message: Record<string, unknown> }[])[0]!.message;
      const call = (message.tool_calls as Record<string, unknown>[])[0]!;
      call.extra_content = { google: { thought_signature: signature } };
    },
    refusal: /Corrupted thought signature/,
  },
  {
    name: "OpenAI Responses: a reasoning item's encrypted_content",
    path: "/v1/responses",
    first: (signature) => ({
      raw: {
        wire: "openai-responses",
        json: {
          id: "resp_rec_1",
          object: "response",
          created_at: 1765500000,
          status: "completed",
          model: "gpt-5",
          output: [
            { type: "reasoning", id: "rs_rec_1", summary: [], encrypted_content: signature },
            {
              type: "function_call",
              id: "fc_rec_1",
              call_id: "call_rec_1",
              name: "get_weather",
              arguments: '{"city":"Lima"}',
              status: "completed",
            },
          ],
          usage: { input_tokens: 12, output_tokens: 20, total_tokens: 32 },
        },
      },
    }),
    last: {
      raw: {
        wire: "openai-responses",
        json: {
          id: "resp_rec_2",
          object: "response",
          created_at: 1765500001,
          status: "completed",
          model: "gpt-5",
          output: [
            {
              type: "message",
              id: "msg_rec_2",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "It rains in Lima.", annotations: [] }],
            },
          ],
          usage: { input_tokens: 40, output_tokens: 6, total_tokens: 46 },
        },
      },
    },
    ask: {
      model: "gpt-5",
      store: false,
      include: ["reasoning.encrypted_content"],
      input: [{ role: "user", content: "weather in Lima" }],
      tools: [
        {
          type: "function",
          name: "get_weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      ],
    },
    answer: (first) => ({
      model: "gpt-5",
      store: false,
      include: ["reasoning.encrypted_content"],
      input: [
        { role: "user", content: "weather in Lima" },
        ...(first.output as unknown[]),
        { type: "function_call_output", call_id: "call_rec_1", output: "Rain, 18C" },
      ],
      tools: [
        {
          type: "function",
          name: "get_weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      ],
    }),
    resign: (first, signature) => {
      (first.output as Record<string, unknown>[])[0]!.encrypted_content = signature;
    },
    refusal: /could not be verified/,
  },
];

async function post(
  path: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const res = await fetch(`${server!.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // An error body that is not JSON: `text` carries it.
  }
  return { status: res.status, json, text };
}

/** The recording as fixtures: loaded objects, or response factories serving the same answers. */
function recording(wire: Wire, signature: string, served: "loaded" | "factory"): Fixture[] {
  const first = wire.first(signature);
  return [
    {
      match: { userMessage: "weather in Lima", hasToolResult: false },
      response: served === "loaded" ? first : () => structuredClone(first),
    },
    {
      match: { hasToolResult: true },
      response: served === "loaded" ? wire.last : () => structuredClone(wire.last),
    },
  ];
}

describe.each(wires.map((wire, seed) => [wire.name, wire, seed] as const))(
  "%s",
  (_name, wire, seed) => {
    // A signature of its own for each case: aimock remembers what it served across servers.
    const signature = realLooking(seed * 3 + 1);

    for (const [k, served] of (["loaded", "factory"] as const).entries()) {
      it(`a recorded signature replays (${served} fixture)`, async () => {
        const signature = realLooking(seed * 3 + 2 + k);
        server = await createServer(recording(wire, signature, served), {
          port: 0,
          strict: true,
          logLevel: "silent",
        });
        const first = await post(wire.path, wire.ask);
        expect(first.status, first.text).toBe(200);
        expect(first.text).toContain(signature);
        const second = await post(wire.path, wire.answer(first.json));
        expect(second.status, second.text).toBe(200);
        expect(second.text).toContain("It rains in Lima.");
      });
    }

    it("a signature no recording carries and aimock never issued is refused", async () => {
      server = await createServer(recording(wire, signature, "loaded"), {
        port: 0,
        strict: true,
        logLevel: "silent",
      });
      const first = await post(wire.path, wire.ask);
      expect(first.status, first.text).toBe(200);
      wire.resign(first.json, tampered(signature));
      const second = await post(wire.path, wire.answer(first.json));
      expect(second.status).toBe(400);
      expect(second.text).toMatch(wire.refusal);
    });
  },
);
