import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { encodeEventStreamMessage } from "../aws-event-stream.js";
import { createServer, type ServerInstance } from "../server.js";
import { collapseBedrockEventStream } from "../stream-collapse.js";

/**
 * Real Amazon Bedrock ConverseStream answers (fixtures/bedrock-converse-stream-real.json): each frame
 * names its event in the `:event-type` header and carries a bare payload
 * (`{"contentBlockIndex":0,"delta":{"text":"The"},"p":"..."}`), where the SDK's union shape wraps it
 * under the event name. Recording a real stream used to save an empty answer: the collapser read
 * only the wrapped shape. And xAI Grok's reasoning comes back as text deltas, then a
 * `reasoningContent.redactedContent` block, which a replay must hand back.
 */

const real = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures/bedrock-converse-stream-real.json"), "utf8"),
) as { textStream: string; toolUseStream: string; reasoningStream: string };
const bytes = (name: keyof typeof real) => Buffer.from(real[name], "base64");

const NOVA_TEXT =
  "The sky is blue. \n\nThis statement describes a common observation during a clear daytime when the Earth's atmosphere scatters sunlight in all directions. The scattering of light, known as Rayleigh scattering, is";

/** The frames of an AWS event stream: each one's headers (string values) and JSON payload. */
function framesOf(buf: Buffer): { headers: Record<string, string>; payload: unknown }[] {
  const out: { headers: Record<string, string>; payload: unknown }[] = [];
  let at = 0;
  while (at + 12 <= buf.length) {
    const total = buf.readUInt32BE(at);
    const headersLength = buf.readUInt32BE(at + 4);
    const headers: Record<string, string> = {};
    let h = at + 12;
    const end = h + headersLength;
    while (h < end) {
      const nameLength = buf.readUInt8(h);
      const name = buf.subarray(h + 1, h + 1 + nameLength).toString("utf8");
      h += 1 + nameLength;
      const type = buf.readUInt8(h);
      h += 1;
      if (type !== 7) throw new Error(`header ${name} is not a string`);
      const valueLength = buf.readUInt16BE(h);
      headers[name] = buf.subarray(h + 2, h + 2 + valueLength).toString("utf8");
      h += 2 + valueLength;
    }
    const payload = buf.subarray(end, at + total - 4).toString("utf8");
    out.push({ headers, payload: payload ? JSON.parse(payload) : undefined });
    at += total;
  }
  return out;
}

describe("collapseBedrockEventStream on real ConverseStream answers", () => {
  it("reads a real text answer", () => {
    const result = collapseBedrockEventStream(bytes("textStream"));
    expect(result.content).toBe(NOVA_TEXT);
    expect(result.droppedChunks).toBeUndefined();
  });

  it("reads a real tool call", () => {
    const result = collapseBedrockEventStream(bytes("toolUseStream"));
    expect(result.toolCalls).toEqual([
      {
        name: "get_weather",
        arguments: '{"city":"Paris"}',
        id: "tooluse_TzxbToNuEnGFxp83GlxF2n",
      },
    ]);
  });

  it("reads Grok's reasoning, its redacted block and its answer", () => {
    const result = collapseBedrockEventStream(bytes("reasoningStream"));
    expect(result.content).toBe("Yes.");
    expect(result.reasoning).toBe("Checking whether 97 is prime.97 is prime.");
    expect(result.redactedThinking).toHaveLength(1);
    expect(result.redactedThinking?.[0]).toMatch(/^cnNuX2V5/);
  });

  it("reads a signature that closes a reasoning block", () => {
    const signed = Buffer.concat(
      framesFrom([
        ["messageStart", { role: "assistant" }],
        [
          "contentBlockDelta",
          { contentBlockIndex: 0, delta: { reasoningContent: { text: "Thinking." } } },
        ],
        [
          "contentBlockDelta",
          { contentBlockIndex: 0, delta: { reasoningContent: { signature: "sig-1" } } },
        ],
        ["contentBlockStop", { contentBlockIndex: 0 }],
        ["contentBlockDelta", { contentBlockIndex: 1, delta: { text: "Done." } }],
        ["contentBlockStop", { contentBlockIndex: 1 }],
        ["messageStop", { stopReason: "end_turn" }],
      ]),
    );
    const result = collapseBedrockEventStream(signed);
    expect(result).toMatchObject({
      content: "Done.",
      reasoning: "Thinking.",
      reasoningSignature: "sig-1",
    });
  });
});

/** Bare-payload frames, as Bedrock sends them: the event named in `:event-type` alone. */
function framesFrom(events: [string, object][]): Buffer[] {
  return events.map(([type, payload]) => encodeEventStreamMessage(type, payload));
}

describe("recording a real ConverseStream answer, then replaying it", () => {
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

  async function record(stream: Buffer, ask: string) {
    upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/vnd.amazon.eventstream" });
      res.end(stream);
    });
    await new Promise<void>((resolve) => upstream?.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-converse-real-"));
    recorder = await createServer([], {
      port: 0,
      record: { providers: { bedrock: url }, fixturePath: tmpDir },
    });
    const response = await fetch(`${recorder.url}/model/us.xai.grok-4.7/converse-stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: [{ text: ask }] }] }),
    });
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    const files = fs.readdirSync(tmpDir).filter((one) => one.endsWith(".json"));
    expect(files).toHaveLength(1);
    return JSON.parse(fs.readFileSync(path.join(tmpDir, files[0]), "utf8")) as {
      fixtures: { match: Record<string, unknown>; response: Record<string, unknown> }[];
    };
  }

  it("saves the words of a real text answer, not an empty one", async () => {
    const saved = await record(bytes("textStream"), "Say exactly: The sky is blue.");
    expect(saved.fixtures[0].response.content).toBe(NOVA_TEXT);
  });

  it("saves a real tool call", async () => {
    const saved = await record(bytes("toolUseStream"), "What's the weather in Paris?");
    expect(saved.fixtures[0].response.toolCalls).toEqual([
      expect.objectContaining({ name: "get_weather", arguments: '{"city":"Paris"}' }),
    ]);
  });

  it("saves Grok's reasoning and redacted block, and a replay streams them back as Bedrock did", async () => {
    const saved = await record(bytes("reasoningStream"), "Is 97 prime? Answer yes or no.");
    const response = saved.fixtures[0].response;
    expect(response).toMatchObject({
      content: "Yes.",
      reasoning: "Checking whether 97 is prime.97 is prime.",
    });
    expect(response.redactedThinking).toEqual([expect.stringMatching(/^cnNuX2V5/)]);

    replayer = await createServer(saved.fixtures as never, { port: 0 });
    const replay = await fetch(`${replayer.url}/model/us.xai.grok-4.7/converse-stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: [{ text: "Is 97 prime? Answer yes or no." }] }],
      }),
    });
    expect(replay.status).toBe(200);
    const frames = framesOf(Buffer.from(await replay.arrayBuffer()));
    const deltas = frames
      .filter((frame) => frame.headers[":event-type"] === "contentBlockDelta")
      .map(
        (frame) => frame.payload as { contentBlockIndex: number; delta: Record<string, unknown> },
      );
    const redacted = deltas.find(
      (one) =>
        typeof (one.delta.reasoningContent as { redactedContent?: unknown } | undefined)
          ?.redactedContent === "string",
    );
    expect(redacted?.contentBlockIndex).toBe(1);
    const text = deltas
      .filter((one) => typeof one.delta.text === "string")
      .map((one) => one.delta.text)
      .join("");
    expect(text).toBe("Yes.");
    expect(deltas.filter((one) => typeof one.delta.text === "string")[0]?.contentBlockIndex).toBe(
      2,
    );
  });
});
