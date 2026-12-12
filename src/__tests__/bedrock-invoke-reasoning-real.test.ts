import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { createServer, type ServerInstance } from "../server.js";
import { collapseBedrockEventStream } from "../stream-collapse.js";

/**
 * Real Amazon Bedrock InvokeModelWithResponseStream answers from Claude Sonnet 5.5
 * (fixtures/bedrock-invoke-stream-real.json). Claude's newer models default to
 * `thinking.display: "omitted"`: a thinking block arrives with empty `thinking` and the whole
 * thinking encrypted in its `signature`, which the client must hand back unchanged
 * (platform.claude.com/docs/en/build-with-claude/thinking). Recording used to drop that signature
 * (no plaintext to attach it to) and a replay sent no thinking block, or one with an empty
 * signature on InvokeModel even when the recording held the real one.
 */

const real = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures/bedrock-invoke-stream-real.json"), "utf8"),
) as { toolStream: string; omittedThinkingStream: string };
const bytes = (name: "toolStream" | "omittedThinkingStream") => Buffer.from(real[name], "base64");

type ClaudeEvent = {
  type: string;
  index?: number;
  content_block?: Record<string, unknown>;
  delta?: Record<string, unknown>;
};

/** The Claude events inside an InvokeModel event stream (each `chunk` frame's base64 `bytes`). */
function claudeEventsOf(buf: Buffer): ClaudeEvent[] {
  const out: ClaudeEvent[] = [];
  let at = 0;
  while (at + 12 <= buf.length) {
    const total = buf.readUInt32BE(at);
    const headersLength = buf.readUInt32BE(at + 4);
    const payload = buf.subarray(at + 12 + headersLength, at + total - 4).toString("utf8");
    if (payload) {
      const frame = JSON.parse(payload) as { bytes?: string };
      if (frame.bytes) out.push(JSON.parse(Buffer.from(frame.bytes, "base64").toString("utf8")));
    }
    at += total;
  }
  return out;
}

/** Each content block of a streamed answer, in index order: its type, text, and signature. */
function blocksOf(events: ClaudeEvent[]) {
  const blocks: { type: string; text: string; signature?: string; data?: unknown }[] = [];
  for (const event of events) {
    if (event.type === "content_block_start" && typeof event.index === "number")
      blocks[event.index] = {
        type: String(event.content_block?.type),
        text: "",
        ...(event.content_block?.type === "redacted_thinking"
          ? { data: event.content_block.data }
          : {}),
      };
    if (event.type === "content_block_delta" && typeof event.index === "number") {
      const block = blocks[event.index];
      const delta = event.delta ?? {};
      if (!block) throw new Error(`delta for unopened block ${event.index}`);
      if (typeof delta.thinking === "string") block.text += delta.thinking;
      if (typeof delta.text === "string") block.text += delta.text;
      if (delta.type === "signature_delta") block.signature = String(delta.signature);
    }
  }
  return blocks;
}

describe("Claude's omitted thinking on InvokeModel: recorded, then replayed as Bedrock sent it", () => {
  let upstream: http.Server | undefined;
  let recorder: ServerInstance | undefined;
  let replayer: ServerInstance | undefined;
  let tmpDir: string | undefined;

  afterEach(async () => {
    if (upstream) await new Promise<void>((resolve) => upstream?.close(() => resolve()));
    if (recorder) await new Promise<void>((resolve) => recorder?.server.close(() => resolve()));
    if (replayer) await new Promise<void>((resolve) => replayer?.server.close(() => resolve()));
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    upstream = recorder = replayer = tmpDir = undefined;
  });

  const MODEL = "global.anthropic.claude-sonnet-5-5";
  const ASK = "Is 2^61-1 prime?";
  /** The same request for both InvokeModel routes: the route alone says streamed or not. */
  const REQUEST = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      anthropic_version: "bedrock-2023-05-31",
      max_tokens: 2048,
      messages: [{ role: "user", content: ASK }],
    }),
  };

  async function record(stream: Buffer) {
    upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/vnd.amazon.eventstream" });
      res.end(stream);
    });
    await new Promise<void>((resolve) => upstream?.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-invoke-real-"));
    recorder = await createServer([], {
      port: 0,
      record: { providers: { bedrock: url }, fixturePath: tmpDir },
    });
    const response = await fetch(
      `${recorder.url}/model/${MODEL}/invoke-with-response-stream`,
      REQUEST,
    );
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    const files = fs.readdirSync(tmpDir).filter((one) => one.endsWith(".json"));
    expect(files).toHaveLength(1);
    return JSON.parse(fs.readFileSync(path.join(tmpDir, files[0]), "utf8")) as {
      fixtures: { match: Record<string, unknown>; response: Record<string, unknown> }[];
    };
  }

  it("reads the real stream: a thinking block with no text and a signature, then the answer", () => {
    const blocks = blocksOf(claudeEventsOf(bytes("omittedThinkingStream")));
    expect(blocks[0]).toMatchObject({ type: "thinking", text: "" });
    expect(blocks[0]?.signature?.length).toBeGreaterThan(100);
    expect(blocks[1]?.type).toBe("text");
    const collapsed = collapseBedrockEventStream(bytes("omittedThinkingStream"));
    expect(collapsed.reasoningSignature).toBe(blocks[0]?.signature);
  });

  it("keeps the signature when recording, and replays the block with it, streamed and not", async () => {
    const real = blocksOf(claudeEventsOf(bytes("omittedThinkingStream")));
    const saved = await record(bytes("omittedThinkingStream"));
    expect(saved.fixtures[0].response.reasoningSignature).toBe(real[0]?.signature);

    replayer = await createServer(saved.fixtures as never, { port: 0 });
    const streamed = await fetch(
      `${replayer.url}/model/${MODEL}/invoke-with-response-stream`,
      REQUEST,
    );
    expect(streamed.status).toBe(200);
    const replayed = blocksOf(claudeEventsOf(Buffer.from(await streamed.arrayBuffer())));
    expect(replayed.map((one) => one.type)).toEqual(real.map((one) => one.type));
    expect(replayed[0]).toMatchObject({
      type: "thinking",
      text: "",
      signature: real[0]?.signature,
    });
    expect(replayed[1]?.text).toBe(real[1]?.text);

    const whole = await fetch(`${replayer.url}/model/${MODEL}/invoke`, REQUEST);
    expect(whole.status).toBe(200);
    const body = (await whole.json()) as { content: Record<string, unknown>[] };
    expect(body.content[0]).toEqual({
      type: "thinking",
      thinking: "",
      signature: real[0]?.signature,
    });
    expect(body.content[1]).toMatchObject({ type: "text", text: real[1]?.text });
  });

  it("replays a real tool call with no thinking block where Claude chose not to think", async () => {
    const real = blocksOf(claudeEventsOf(bytes("toolStream")));
    expect(real.map((one) => one.type)).toEqual(["tool_use"]);
    const saved = await record(bytes("toolStream"));
    replayer = await createServer(saved.fixtures as never, { port: 0 });
    const streamed = await fetch(
      `${replayer.url}/model/${MODEL}/invoke-with-response-stream`,
      REQUEST,
    );
    const replayed = blocksOf(claudeEventsOf(Buffer.from(await streamed.arrayBuffer())));
    expect(replayed.map((one) => one.type)).toEqual(["tool_use"]);
  });
});

describe("recorded reasoning artifacts on InvokeModel replay", () => {
  let replayer: ServerInstance | undefined;
  afterEach(async () => {
    if (replayer) await new Promise<void>((resolve) => replayer?.server.close(() => resolve()));
    replayer = undefined;
  });

  const fixture = {
    match: { userMessage: "weather" },
    response: {
      reasoning: "Paris first.",
      reasoningSignature: "sig-real",
      redactedThinking: ["opaque-1"],
      toolCalls: [{ name: "get_weather", arguments: '{"city":"Paris"}', id: "toolu_1" }],
    },
  };
  const body = JSON.stringify({
    anthropic_version: "bedrock-2023-05-31",
    max_tokens: 1024,
    messages: [{ role: "user", content: "weather" }],
  });

  it("streams the redacted block first, then the thinking with its real signature, then the call", async () => {
    replayer = await createServer([fixture] as never, { port: 0 });
    const response = await fetch(
      `${replayer.url}/model/global.anthropic.claude-sonnet-5-5/invoke-with-response-stream`,
      { method: "POST", headers: { "content-type": "application/json" }, body },
    );
    const blocks = blocksOf(claudeEventsOf(Buffer.from(await response.arrayBuffer())));
    expect(blocks).toEqual([
      { type: "redacted_thinking", text: "", data: "opaque-1" },
      { type: "thinking", text: "Paris first.", signature: "sig-real" },
      { type: "tool_use", text: "" },
    ]);
  });

  it("answers the same blocks in order when not streamed", async () => {
    replayer = await createServer([fixture] as never, { port: 0 });
    const response = await fetch(
      `${replayer.url}/model/global.anthropic.claude-sonnet-5-5/invoke`,
      { method: "POST", headers: { "content-type": "application/json" }, body },
    );
    const said = (await response.json()) as { content: Record<string, unknown>[] };
    expect(said.content.map((one) => one.type)).toEqual([
      "redacted_thinking",
      "thinking",
      "tool_use",
    ]);
    expect(said.content[0]).toEqual({ type: "redacted_thinking", data: "opaque-1" });
    expect(said.content[1]).toMatchObject({ thinking: "Paris first.", signature: "sig-real" });
  });
});

describe("a signature with no plaintext on the Anthropic Messages API", () => {
  let replayer: ServerInstance | undefined;
  afterEach(async () => {
    if (replayer) await new Promise<void>((resolve) => replayer?.server.close(() => resolve()));
    replayer = undefined;
  });

  it("replays an omitted thinking block with its signature", async () => {
    replayer = await createServer(
      [
        {
          match: { userMessage: "hi" },
          response: { content: "Hello.", reasoningSignature: "sig-omitted" },
        },
      ] as never,
      { port: 0 },
    );
    const response = await fetch(`${replayer.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-sonnet-5-5",
        max_tokens: 1024,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    const said = (await response.json()) as { content: Record<string, unknown>[] };
    expect(said.content).toEqual([
      { type: "thinking", thinking: "", signature: "sig-omitted" },
      expect.objectContaining({ type: "text", text: "Hello." }),
    ]);
  });
});
