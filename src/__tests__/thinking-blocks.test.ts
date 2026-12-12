/**
 * A Messages reply with several thinking blocks (interleaved thinking; progress updates under
 * `thinking.display: "updates"`, where a step opens with an empty reasoning block and then a
 * block holding the line it says before its call). `thinkingBlocks` serves them ahead of the
 * reply's own `reasoning` block, in order, each signed: its recorded signature, or one aimock
 * issues, bound to the block before it. Sent back unchanged they are taken; changed, refused as the
 * API refuses them.
 */
import { describe, it, expect, afterEach } from "vitest";
import type { Fixture } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";

const MODEL = "claude-opus-5-5";
const TOOLS = [{ name: "get_weather", input_schema: { type: "object", properties: {} } }];
const LINE = "Checked the forecast list. Looking up Paris next.";

let server: ServerInstance | undefined;
afterEach(async () => {
  const running = server;
  server = undefined;
  if (running) await new Promise<void>((done) => running.server.close(() => done()));
});

type Block = Record<string, unknown>;
type Message = { role: string; content: unknown };

function fixtures(recorded: boolean): Fixture[] {
  return [
    {
      match: { userMessage: "weather in Paris", hasToolResult: false },
      response: {
        thinkingBlocks: [{ thinking: "", ...(recorded ? { signature: "sig-reasoning" } : {}) }],
        reasoning: LINE,
        ...(recorded ? { reasoningSignature: "sig-update" } : {}),
        toolCalls: [{ id: "toolu_1", name: "get_weather", arguments: '{"city":"Paris"}' }],
      },
    },
    { match: { toolCallId: "toolu_1" }, response: { content: "Sunny in Paris." } },
  ];
}

async function send(body: Record<string, unknown>, stream = false) {
  const res = await fetch(`${server!.url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, ...(stream ? { stream: true } : {}) }),
  });
  if (!stream) return { status: res.status, blocks: ((await res.json()).content ?? []) as Block[] };
  const blocks: Block[] = [];
  for (const line of (await res.text()).split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const event = JSON.parse(line.slice(6)) as Record<string, unknown>;
    const index = event.index as number;
    if (event.type === "content_block_start") blocks[index] = { ...(event.content_block as Block) };
    if (event.type === "content_block_delta") {
      const delta = event.delta as Record<string, string>;
      const block = blocks[index]!;
      if (delta.type === "thinking_delta") block.thinking = `${block.thinking}${delta.thinking}`;
      if (delta.type === "signature_delta") block.signature = delta.signature;
      if (delta.type === "input_json_delta") block.input = JSON.parse(delta.partial_json);
    }
  }
  return { status: res.status, blocks };
}

const asked: Message = { role: "user", content: "What is the weather in Paris?" };
const request = (messages: Message[]) => ({
  model: MODEL,
  max_tokens: 1024,
  thinking: { type: "adaptive", display: "updates" },
  tools: TOOLS,
  messages,
});
const thread = (content: Block[]): Message[] => [
  asked,
  { role: "assistant", content },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "sunny" }] },
];

describe("several thinking blocks in one Messages reply", () => {
  for (const stream of [false, true]) {
    for (const recorded of [true, false]) {
      it(`${stream ? "streamed" : "whole"}, ${recorded ? "recorded" : "issued"} signatures: served in order and taken back unchanged`, async () => {
        server = await createServer(fixtures(recorded), { port: 0, strict: true });
        const first = await send(request([asked]), stream);
        expect(first.status).toBe(200);
        expect(first.blocks.map((b) => [b.type, b.thinking])).toEqual([
          ["thinking", ""],
          ["thinking", LINE],
          ["tool_use", undefined],
        ]);
        const [reasoning, update] = first.blocks;
        if (recorded) {
          expect([reasoning!.signature, update!.signature]).toEqual([
            "sig-reasoning",
            "sig-update",
          ]);
        } else {
          expect(reasoning!.signature).toEqual(expect.any(String));
          expect(update!.signature).not.toBe(reasoning!.signature);
        }

        expect((await send(request(thread(first.blocks)))).status).toBe(200);

        // The update's words changed: refused, as the API refuses a modified block.
        const changed = structuredClone(first.blocks);
        changed[1]!.thinking = "Something else.";
        const refused = await fetch(`${server.url}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request(thread(changed))),
        });
        expect(refused.status).toBe(400);
        expect(((await refused.json()) as { error: { message: string } }).error.message).toMatch(
          /^messages\.1\.content\.1: .*cannot be modified/,
        );

        // Sent back in the other order, each block no longer follows the one it followed.
        const swapped = [first.blocks[1]!, first.blocks[0]!, first.blocks[2]!];
        expect((await send(request(thread(swapped)))).status).toBe(400);
      });
    }
  }
});
