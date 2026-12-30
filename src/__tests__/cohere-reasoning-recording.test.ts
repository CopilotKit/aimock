import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadFixturesFromDir } from "../fixture-loader.js";
import { createServer } from "../server.js";
import { collapseCohereSSE, collapseCohereSSEWithFinishReason } from "../stream-collapse.js";
import type { AimockPolicy } from "../types.js";

const MODEL = "command-a-reasoning-08-2025";
const THINKING = "Add two and two.";
const ANSWER = "2 + 2 = 4";
const toolCall = { name: "lookup", arguments: '{"q":"sum"}' };
const call = { id: "call_1", type: "function", function: toolCall };
const toolEvents = [
  {
    type: "tool-call-start",
    index: 0,
    delta: { message: { tool_calls: { ...call, function: { name: "lookup", arguments: "" } } } },
  },
  {
    type: "tool-call-delta",
    index: 0,
    delta: { message: { tool_calls: { function: { arguments: toolCall.arguments } } } },
  },
];

const sse = (events: object[]) =>
  events
    .map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`)
    .join("");
const part = (type: string, index: number, content: object) => ({
  type,
  index,
  delta: { message: { content } },
});
const end = (index: number) => ({ type: "content-end", index });

describe("cohereReasoning recording", () => {
  let upstream: http.Server;
  let cohere: string;
  const answers: Record<string, { typed: boolean; tool: boolean; text: boolean }> = {
    untyped: { typed: false, tool: false, text: true },
    typed: { typed: true, tool: false, text: true },
    tool: { typed: false, tool: true, text: false },
    "text and tool": { typed: false, tool: true, text: true },
    "thinking only": { typed: false, tool: false, text: false },
  };

  beforeAll(async () => {
    upstream = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const { stream, messages } = JSON.parse(Buffer.concat(chunks).toString());
      const { typed, tool, text } = answers[messages[0].content];
      const finish_reason = tool ? "TOOL_CALL" : "COMPLETE";
      res.setHeader("Content-Type", stream ? "text/event-stream" : "application/json");
      if (!stream) {
        const content = [
          { type: "thinking", thinking: THINKING },
          ...(text ? [{ type: "text", text: ANSWER }] : []),
        ];
        const message = { role: "assistant", content, ...(tool && { tool_calls: [call] }) };
        return res.end(JSON.stringify({ id: "m1", finish_reason, message }));
      }
      const type = typed ? { type: "thinking" } : {};
      res.end(
        sse([
          part("content-start", 0, { type: "thinking", thinking: "" }),
          part("content-delta", 0, { ...type, thinking: "Add two " }),
          part("content-delta", 0, { ...type, thinking: "and two." }),
          end(0),
          ...(text ? [part("content-delta", 1, { text: ANSWER })] : []),
          ...(tool ? toolEvents : []),
          { type: "message-end", delta: { finish_reason } },
        ]),
      );
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    cohere = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  });
  afterAll(() => new Promise((r) => upstream.close(r)));

  const cases = Object.keys(answers).flatMap((name) =>
    [true, false].map((stream) => ({ name, stream, ...answers[name] })),
  );

  async function record(content: string, stream: boolean, policy?: AimockPolicy, header?: string) {
    const fixturePath = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-cohere-reasoning-"));
    const { url, server } = await createServer([], {
      port: 0,
      logLevel: "silent",
      record: { providers: { cohere }, fixturePath },
      policy,
    });
    try {
      const res = await fetch(`${url}/v2/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(header && { "X-AIMock-Policy": header }),
        },
        body: JSON.stringify({ model: MODEL, stream, messages: [{ role: "user", content }] }),
      });
      expect(res.status).toBe(200);
      await res.text();
      const [fixture] = loadFixturesFromDir(fixturePath);
      return fixture.response as { content?: string; reasoning?: string; toolCalls?: unknown[] };
    } finally {
      await new Promise((r) => server.close(r));
      fs.rmSync(fixturePath, { recursive: true, force: true });
    }
  }

  it.each(cases)("$name, stream $stream", async ({ name, stream, typed, tool, text }) => {
    const before = await record(name, stream);
    expect(before.reasoning).toBe(typed && stream ? THINKING : undefined);

    const after = await record(name, stream, { cohereReasoning: "thinking" });
    expect(after).toEqual({ ...before, reasoning: THINKING });
    expect(after.content || undefined).toBe(text ? ANSWER : undefined);
    expect(after.toolCalls?.length ?? 0).toBe(tool ? 1 : 0);
  });

  it("follows the X-AIMock-Policy header", async () => {
    const saved = await record("untyped", true, undefined, "cohereReasoning=thinking");
    expect(saved).toMatchObject({ content: ANSWER, reasoning: THINKING });
  });

  it("keeps the text of a delta that carries both fields", () => {
    const body = sse([part("content-delta", 0, { thinking: THINKING, text: ANSWER })]);
    expect(collapseCohereSSE(body)).toEqual({ content: ANSWER });
    expect([body].map(collapseCohereSSE)).toEqual([{ content: ANSWER }]);
    expect(collapseCohereSSEWithFinishReason(body, "thinking")).toEqual({
      content: ANSWER,
      reasoning: THINKING,
    });
  });

  it("keeps both the thinking and the finish reason of a cut-off reply for the recorder", () => {
    const body = sse([
      part("content-delta", 0, { thinking: THINKING }),
      part("content-delta", 1, { text: ANSWER }),
      { type: "message-end", delta: { finish_reason: "MAX_TOKENS" } },
    ]);
    expect(collapseCohereSSE(body)).toEqual({ content: ANSWER });
    expect(collapseCohereSSEWithFinishReason(body, "thinking")).toEqual({
      content: ANSWER,
      reasoning: THINKING,
      finishReason: "length",
    });
  });
});
