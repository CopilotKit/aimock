/**
 * Signed thinking sent back, checked as the Anthropic API checks it (thinking-binding.ts).
 *
 * Each case runs a real tool turn through the server: the first request gets a thinking block and
 * a call, the second sends that turn back with the call's result. What the second request sends
 * back decides whether it is answered or refused, with the error the real API gives
 * (https://platform.claude.com/docs/en/build-with-claude/thinking-troubleshooting, read 2026-12-11).
 */
import { describe, it, expect, afterEach } from "vitest";
import type { Fixture } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";
import { THINKING_BINDING_BETA } from "../thinking-binding.js";

const PRESERVED = "claude-opus-5-5";
const OLDER = "claude-opus-4-8";
const TOOLS = [{ name: "get_weather", input_schema: { type: "object", properties: {} } }];

const fixtures: Fixture[] = [
  {
    match: { userMessage: "weather in Lima", hasToolResult: false },
    response: {
      reasoning: "I should look the weather up.",
      toolCalls: [{ id: "toolu_1", name: "get_weather", arguments: '{"city":"Lima"}' }],
    },
  },
  {
    match: { toolCallId: "toolu_1" },
    response: {
      reasoning: "It rains, so say so.",
      toolCalls: [{ id: "toolu_2", name: "get_weather", arguments: '{"city":"Cusco"}' }],
    },
  },
  {
    match: { toolCallId: "toolu_2" },
    response: { reasoning: "Both answered.", content: "Rain in Lima, sun in Cusco." },
  },
];

let server: ServerInstance | undefined;
afterEach(async () => {
  const running = server;
  server = undefined;
  if (running) await new Promise<void>((done) => running.server.close(() => done()));
});

type Block = Record<string, unknown>;
type Message = { role: string; content: unknown };

async function send(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${server!.url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

/** Streamed: the thinking block as a client assembles it from the events. */
async function sendStreamed(body: Record<string, unknown>): Promise<Block[]> {
  const res = await fetch(`${server!.url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, stream: true }),
  });
  expect(res.status).toBe(200);
  const blocks: Block[] = [];
  for (const line of (await res.text()).split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const event = JSON.parse(line.slice(6)) as Record<string, unknown>;
    const index = event.index as number;
    if (event.type === "content_block_start") blocks[index] = { ...(event.content_block as Block) };
    if (event.type === "content_block_delta") {
      const delta = event.delta as Record<string, string>;
      const block = blocks[index];
      if (delta.type === "thinking_delta") block.thinking = `${block.thinking}${delta.thinking}`;
      if (delta.type === "signature_delta") block.signature = delta.signature;
      if (delta.type === "input_json_delta") block.input = JSON.parse(delta.partial_json);
    }
  }
  return blocks;
}

function request(model: string, messages: Message[], extra: Record<string, unknown> = {}) {
  return {
    model,
    max_tokens: 1024,
    system: "You answer about the weather.",
    tools: TOOLS,
    messages,
    ...extra,
  };
}

const asked: Message = { role: "user", content: "What is the weather in Lima?" };

function answered(id: string): Message {
  return { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "rain" }] };
}

/** The first step: its reply, and the thread to send back. */
async function firstStep(model: string): Promise<Message[]> {
  const first = await send(request(model, [asked]));
  expect(first.status).toBe(200);
  const content = first.json.content as Block[];
  expect(content.map((b) => b.type)).toEqual(["thinking", "tool_use"]);
  return [asked, { role: "assistant", content }, answered("toolu_1")];
}

function namedTool(name: string): Block {
  return { name, input_schema: { type: "object", properties: {} } };
}

function refusal(json: Record<string, unknown>): { type: string; message: string } {
  expect(json.type).toBe("error");
  return json.error as { type: string; message: string };
}

describe("signed thinking sent back (strict)", () => {
  it("answers a turn sent back as served, streamed or not, and refuses one aimock never signed", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    const thread = await firstStep(PRESERVED);
    expect((await send(request(PRESERVED, thread))).status).toBe(200);

    const streamed = await sendStreamed(request(PRESERVED, [asked]));
    expect(streamed.map((b) => b.type)).toEqual(["thinking", "tool_use"]);
    const again = [asked, { role: "assistant", content: streamed }, answered("toolu_1")];
    expect((await send(request(PRESERVED, again))).status).toBe(200);

    const forged = structuredClone(thread);
    ((forged[1].content as Block[])[0] as Block).signature = "c2lnLTE=";
    const refused = await send(request(PRESERVED, forged));
    expect(refused.status).toBe(400);
    const error = refusal(refused.json);
    expect(error.type).toBe("invalid_request_error");
    expect(error.message).toBe("messages.1.content.0: Invalid `signature` in `thinking` block");
  });

  it("refuses a thinking block whose text changed", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    const thread = await firstStep(OLDER);
    ((thread[1].content as Block[])[0] as Block).thinking = "Something else.";
    const refused = await send(request(OLDER, thread));
    expect(refused.status).toBe(400);
    expect(refusal(refused.json).message).toMatch(/^messages\.1\.content\.0: .*cannot be modified/);
  });

  it("on a model with preserved thinking, refuses a block whose prefix changed unless the request drops it", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    const thread = await firstStep(PRESERVED);
    const changed = request(PRESERVED, thread, { system: "Today is Friday." });

    const refused = await send(changed);
    expect(refused.status).toBe(400);
    const message = refusal(refused.json).message;
    expect(message).toContain("messages.1.content.0: Invalid `signature` in `thinking` block.");
    expect(message).toContain("bound to a different conversation");
    expect(message).toContain(THINKING_BINDING_BETA);

    const dropped = await send(
      {
        ...changed,
        thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
      },
      { "anthropic-beta": THINKING_BINDING_BETA },
    );
    expect(dropped.status).toBe(200);
    const dropEntry = {
      type: "thinking_dropped",
      path: "messages.1.content.0",
      reason: "prefix_binding_mismatch",
    };
    expect(dropped.json.input_transformations).toEqual([dropEntry]);
    const journal = (await (await fetch(`${server!.url}/__aimock/journal`)).json()) as {
      inputTransformations?: unknown[];
    }[];
    expect(journal.at(-1)?.inputTransformations).toEqual([dropEntry]);

    // cache_control markers and key order are not content.
    const marked = structuredClone(thread);
    (marked[0] as Message).content = [
      { type: "text", text: asked.content, cache_control: { type: "ephemeral" } },
    ];
    expect((await send(request(PRESERVED, marked))).status).toBe(200);
  });

  it("refuses a run of thinking with a block left out between others", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    const thread = await firstStep(PRESERVED);
    const second = await send(request(PRESERVED, thread));
    expect(second.status).toBe(200);
    const third = [
      ...thread,
      { role: "assistant", content: second.json.content },
      answered("toolu_2"),
    ];
    expect((await send(request(PRESERVED, third))).status).toBe(200);

    // Leaving out the oldest is fine; leaving out one between others is not.
    const oldestOut = structuredClone(third);
    (oldestOut[1] as Message).content = (oldestOut[1].content as Block[]).filter(
      (b) => b.type !== "thinking",
    );
    expect((await send(request(PRESERVED, oldestOut))).status).toBe(200);

    const fourth = await send(request(PRESERVED, third));
    const withThird = [...third, { role: "assistant", content: fourth.json.content }];
    const middleOut = structuredClone(withThird);
    (middleOut[3] as Message).content = (middleOut[3].content as Block[]).filter(
      (b) => b.type !== "thinking",
    );
    const refused = await send(
      request(PRESERVED, [...middleOut, { role: "user", content: "And tomorrow?" }]),
    );
    expect(refused.status).toBe(400);
    expect(refusal(refused.json).message).toContain("messages.5.content.0:");
  });

  it("runs no prefix check on a model without preserved thinking", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    const thread = await firstStep(OLDER);
    expect((await send(request(OLDER, thread, { system: "Today is Friday." }))).status).toBe(200);
  });

  it("leaves deferred tools out of the prefix, and still binds every other tool (#769)", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    const placeholder = { ...namedTool("placeholder"), defer_loading: true };
    const searched = { ...namedTool("lookup_city"), defer_loading: true };
    const first = await send(request(PRESERVED, [asked], { tools: [...TOOLS, placeholder] }));
    expect(first.status).toBe(200);
    const thread = [
      asked,
      { role: "assistant", content: first.json.content },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: [{ type: "tool_reference", tool_name: "lookup_city" }],
          },
        ],
      },
    ];
    const withTools = (tools: unknown[]) => request(PRESERVED, thread, { tools });

    expect((await send(withTools([...TOOLS, placeholder, searched]))).status).toBe(200);
    expect((await send(withTools([searched, ...TOOLS]))).status).toBe(200);

    for (const bound of [namedTool("lookup_city"), { ...searched, defer_loading: false }]) {
      const refused = await send(withTools([...TOOLS, placeholder, bound]));
      expect(refused.status).toBe(400);
      expect(refusal(refused.json).message).toContain("bound to a different conversation");
    }
  });

  it("leaves deferred tools out of the prefix on Bedrock InvokeModel too", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    const invoke = async (messages: Message[], tools: unknown[]) => {
      const res = await fetch(`${server!.url}/model/anthropic.${PRESERVED}-v1:0/invoke`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          anthropic_version: "bedrock-2023-05-31",
          max_tokens: 1024,
          tools,
          messages,
        }),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const first = await invoke([asked], TOOLS);
    expect(first.status).toBe(200);
    const thread = [asked, { role: "assistant", content: first.json.content }, answered("toolu_1")];

    const added = { ...namedTool("lookup_city"), defer_loading: true };
    expect((await invoke(thread, [...TOOLS, added])).status).toBe(200);
    expect((await invoke(thread, [...TOOLS, namedTool("lookup_city")])).status).toBe(400);
  });

  it("honours a recorded real signature, served or carried by a fixture", async () => {
    const recorded = "RXFvY2VkLXJlYWwtc2lnbmF0dXJl";
    const withRecording: Fixture[] = [
      { ...fixtures[0], response: { ...fixtures[0].response, reasoningSignature: recorded } },
      ...fixtures.slice(1),
    ];
    server = await createServer(withRecording, { port: 0, strict: true });
    const thread = await firstStep(PRESERVED);
    expect(((thread[1].content as Block[])[0] as Block).signature).toBe(recorded);
    expect((await send(request(PRESERVED, thread))).status).toBe(200);
    const changed = await send(request(PRESERVED, thread, { system: "Today is Friday." }));
    expect(changed.status).toBe(400);
  });

  it("keeps each request as the client sent it in the journal", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    const thread = await firstStep(PRESERVED);
    await send(request(PRESERVED, thread));
    const journal = (await (await fetch(`${server.url}/__aimock/journal`)).json()) as {
      requestBody?: { messages: Message[] };
    }[];
    const sent = journal[1].requestBody?.messages[1].content as Block[];
    expect(sent[0]).toEqual((thread[1].content as Block[])[0]);
  });

  it("serves the Messages API behind a gateway's path prefix", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    const res = await fetch(`${server.url}/api/model-provider/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request(PRESERVED, [asked])),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { content: Block[] };
    expect(body.content.map((b) => b.type)).toEqual(["thinking", "tool_use"]);
  });

  it("only warns when strict is off", async () => {
    server = await createServer(fixtures, { port: 0 });
    const thread = await firstStep(PRESERVED);
    ((thread[1].content as Block[])[0] as Block).signature = "c2lnLTE=";
    expect((await send(request(PRESERVED, thread))).status).toBe(200);
  });
});

describe("reasoning items sent back on the Responses API (strict)", () => {
  const responsesFixtures: Fixture[] = [
    {
      match: { userMessage: "weather in Lima", hasToolResult: false },
      response: {
        reasoning: "Look it up.",
        toolCalls: [{ id: "call_1", name: "get_weather", arguments: '{"city":"Lima"}' }],
      },
    },
    { match: { toolCallId: "call_1" }, response: { reasoning: "Done.", content: "Rain." } },
  ];

  async function respond(body: Record<string, unknown>) {
    const res = await fetch(`${server!.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5",
        store: false,
        include: ["reasoning.encrypted_content"],
        ...body,
      }),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  it("answers a stateless turn that sends its reasoning back whole, and refuses one that does not", async () => {
    server = await createServer(responsesFixtures, { port: 0, strict: true });
    const first = await respond({ input: "What is the weather in Lima?" });
    expect(first.status).toBe(200);
    const output = first.json.output as Block[];
    const reasoning = output.find((item) => item.type === "reasoning")!;
    expect(typeof reasoning.encrypted_content).toBe("string");
    const result = { type: "function_call_output", call_id: "call_1", output: "rain" };
    const input = (items: Block[]) => [
      { role: "user", content: "What is the weather in Lima?" },
      ...items,
      result,
    ];
    const call = output.find((item) => item.type === "function_call")!;

    expect((await respond({ input: input([reasoning, call]) })).status).toBe(200);

    const bare = await respond({
      input: input([{ ...reasoning, encrypted_content: undefined }, call]),
    });
    expect(bare.status).toBe(404);
    expect((bare.json.error as Block).param).toBe("input");

    const forged = await respond({
      input: input([{ ...reasoning, encrypted_content: "ZW5jLTE=" }, call]),
    });
    expect(forged.status).toBe(400);
    expect((forged.json.error as Block).code).toBe("invalid_encrypted_content");
  });
});
