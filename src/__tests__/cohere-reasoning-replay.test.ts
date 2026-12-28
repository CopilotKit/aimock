import { CohereClientV2 } from "cohere-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type ServerInstance } from "../server.js";
import type { AimockPolicy, Fixture, MockServerOptions } from "../types.js";

const MODEL = "command-a-reasoning-08-2025";
const THINKING = "Add two and two.";
const ANSWER = "2 + 2 = 4";
const toolCall = { name: "lookup", arguments: '{"q":"sum"}' };

const servers: ServerInstance[] = [];
async function serve(fixtures: Fixture[], options: MockServerOptions): Promise<ServerInstance> {
  const server = await createServer(fixtures, { port: 0, logLevel: "silent", ...options });
  servers.push(server);
  return server;
}
afterEach(async () => {
  for (const { server } of servers.splice(0)) await new Promise((r) => server.close(r));
});

async function chat(url: string, stream: boolean): Promise<string> {
  const res = await fetch(`${url}/v2/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: MODEL, stream, messages: [{ role: "user", content: "sum" }] }),
  });
  expect(res.status).toBe(200);
  return res.text();
}

const part = (type: string, index: number, content: object) => ({
  type,
  index,
  delta: { message: { content } },
});
const end = (index: number) => ({ type: "content-end", index });
const contentEvents = (body: string) =>
  body
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)) as { type: string })
    .filter((event) => event.type.startsWith("content-"));

describe("cohereReasoning replay", () => {
  const shapes: { name: string; response: Fixture["response"]; text: boolean }[] = [
    { name: "text", response: { content: ANSWER, reasoning: THINKING }, text: true },
    { name: "tool calls", response: { toolCalls: [toolCall], reasoning: THINKING }, text: false },
    {
      name: "text and tool calls",
      response: { content: ANSWER, toolCalls: [toolCall], reasoning: THINKING },
      text: true,
    },
    {
      name: "ordered blocks",
      response: {
        blocks: [
          { type: "toolCall", ...toolCall },
          { type: "text", text: ANSWER },
        ],
        reasoning: THINKING,
      },
      text: true,
    },
  ];
  const policies: (AimockPolicy | undefined)[] = [
    undefined,
    { cohereReasoning: "text" },
    { cohereContentStart: "native" },
    { cohereReasoning: "thinking" },
    { cohereReasoning: "thinking", cohereContentStart: "native" },
  ];
  const cases = shapes.flatMap((shape) => policies.map((policy) => ({ ...shape, policy })));

  it.each(cases)("$name with $policy", async ({ response, text, policy }) => {
    const { url } = await serve([{ match: { userMessage: "sum" }, response }], { policy });
    const thinking = policy?.cohereReasoning === "thinking";
    const textStart =
      policy?.cohereContentStart === "native" ? { type: "text", text: "" } : { type: "text" };

    expect(JSON.parse(await chat(url, false)).message.content).toEqual([
      thinking ? { type: "thinking", thinking: THINKING } : { type: "text", text: THINKING },
      ...(text ? [{ type: "text", text: ANSWER }] : []),
    ]);

    expect(contentEvents(await chat(url, true))).toEqual([
      part("content-start", 0, thinking ? { type: "thinking", thinking: "" } : textStart),
      part(
        "content-delta",
        0,
        thinking ? { thinking: THINKING } : { type: "text", text: THINKING },
      ),
      end(0),
      ...(text
        ? [
            part("content-start", 1, textStart),
            part("content-delta", 1, { type: "text", text: ANSWER }),
            end(1),
          ]
        : []),
    ]);
  });

  it("keeps thinking apart from the answer in the Cohere SDK", async () => {
    const response = { content: ANSWER, reasoning: THINKING };
    const { url } = await serve([{ match: { userMessage: "sum" }, response }], {
      policy: { cohereReasoning: "thinking" },
      chunkSize: 4,
    });
    const client = new CohereClientV2({ token: "test", environment: url });
    const read = { thinking: "", text: "" };
    const messages = [{ role: "user" as const, content: "sum" }];
    for await (const event of await client.chatStream({ model: MODEL, messages })) {
      if (event.type !== "content-delta") continue;
      read.thinking += event.delta?.message?.content?.thinking ?? "";
      read.text += event.delta?.message?.content?.text ?? "";
    }
    expect(read).toEqual({ thinking: THINKING, text: ANSWER });
  });
});
