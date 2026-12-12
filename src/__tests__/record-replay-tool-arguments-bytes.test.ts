import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { encodeEventStreamMessage } from "../aws-event-stream.js";
import { loadFixturesFromDir } from "../fixture-loader.js";
import { createServer, type ServerInstance } from "../server.js";
import type { RecordProviderKey } from "../types.js";

/**
 * A recorded tool call's `arguments` string replays byte for byte.
 *
 * Providers stream a tool call's arguments as a JSON string with their own spacing
 * (`{"sheet": "CRM", "rows": [1, 2]}`). An app that quotes that string back into the next
 * request (a step log, a summary cut to N characters) sends the provider's bytes; if a
 * replay re-serialises them (`{"sheet":"CRM","rows":[1,2]}`), the next recorded request no
 * longer matches. Like every VCR-style recorder, aimock keeps the body as it came: each
 * wire whose real form is a string serves the recorded string unchanged.
 *
 * Each case: a fake upstream on 127.0.0.1 answers in the provider's real streamed wire with
 * spaced arguments, aimock records, then a fresh aimock replays the saved fixture.
 */

const ARGS = '{"sheet": "CRM", "rows": [1, 2]}';
const CHUNKS = ['{"sheet": ', '"CRM", "rows"', ": [1, 2]}"];
const TOOL = "sheets_read_rows";
const ASK = "Read the CRM rows";

type Json = Record<string, unknown>;

const sse = (events: Json[], named = false): string =>
  events
    .map((e) => `${named ? `event: ${String(e.type)}\n` : ""}data: ${JSON.stringify(e)}\n\n`)
    .join("");

const sseData = (body: string): Json[] =>
  body
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)) as Json);

/** Each AWS event-stream frame's `:event-type` and JSON payload. */
function eventFrames(buf: Buffer): { type: string; payload: Json }[] {
  const out: { type: string; payload: Json }[] = [];
  let at = 0;
  while (at + 12 <= buf.length) {
    const total = buf.readUInt32BE(at);
    const headersEnd = at + 12 + buf.readUInt32BE(at + 4);
    let h = at + 12;
    let type = "";
    while (h < headersEnd) {
      const nameLength = buf.readUInt8(h);
      const name = buf.subarray(h + 1, h + 1 + nameLength).toString("utf8");
      h += 2 + nameLength; // name + value type byte (always 7, a string)
      const valueLength = buf.readUInt16BE(h);
      if (name === ":event-type") type = buf.subarray(h + 2, h + 2 + valueLength).toString("utf8");
      h += 2 + valueLength;
    }
    const payload = buf.subarray(headersEnd, at + total - 4).toString("utf8");
    out.push({ type, payload: payload ? (JSON.parse(payload) as Json) : {} });
    at += total;
  }
  return out;
}

const anthropicEvents: Json[] = [
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-5",
      content: [],
      stop_reason: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  },
  {
    type: "content_block_start",
    index: 0,
    content_block: { type: "tool_use", id: "toolu_1", name: TOOL, input: {} },
  },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "" } },
  ...CHUNKS.map((partial_json) => ({
    type: "content_block_delta",
    index: 0,
    delta: { type: "input_json_delta", partial_json },
  })),
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } },
  { type: "message_stop" },
];

/** Concatenated `input_json_delta` fragments of Anthropic events. */
const anthropicArgs = (events: Json[]): string =>
  events
    .filter((e) => e.type === "content_block_delta")
    .map((e) => (e.delta as Json).partial_json)
    .filter((p): p is string => typeof p === "string")
    .join("");

interface WireCase {
  name: string;
  provider: RecordProviderKey;
  path: string;
  request: (stream: boolean) => Json;
  upstream: { contentType: string; body: string | Buffer };
  streamed: (body: Buffer) => string;
  /** Present only where the real non-streamed wire also carries the arguments as a string. */
  nonStreamed?: (json: Json) => string;
}

const cases: WireCase[] = [
  {
    name: "OpenAI Chat Completions",
    provider: "openai",
    path: "/v1/chat/completions",
    request: (stream) => ({ model: "gpt-4o", messages: [{ role: "user", content: ASK }], stream }),
    upstream: {
      contentType: "text/event-stream",
      body:
        sse([
          {
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created: 1,
            model: "gpt-4o",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      type: "function",
                      function: { name: TOOL, arguments: "" },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          ...CHUNKS.map((args) => ({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created: 1,
            model: "gpt-4o",
            choices: [
              {
                index: 0,
                delta: { tool_calls: [{ index: 0, function: { arguments: args } }] },
                finish_reason: null,
              },
            ],
          })),
          {
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created: 1,
            model: "gpt-4o",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          },
        ]) + "data: [DONE]\n\n",
    },
    streamed: (body) =>
      sseData(body.toString("utf8"))
        .flatMap((e) => (e.choices as Json[]) ?? [])
        .flatMap((c) => ((c.delta as Json).tool_calls as Json[]) ?? [])
        .map((tc) => (tc.function as Json).arguments ?? "")
        .join(""),
    nonStreamed: (json) => {
      const [choice] = json.choices as Json[];
      const [tc] = (choice.message as Json).tool_calls as Json[];
      return (tc.function as Json).arguments as string;
    },
  },
  {
    name: "OpenAI Responses",
    provider: "openai",
    path: "/v1/responses",
    request: (stream) => ({ model: "gpt-4o", input: ASK, stream }),
    upstream: {
      contentType: "text/event-stream",
      body: sse(
        [
          {
            type: "response.output_item.added",
            output_index: 0,
            item: {
              type: "function_call",
              id: "fc_1",
              call_id: "call_1",
              name: TOOL,
              arguments: "",
              status: "in_progress",
            },
          },
          ...CHUNKS.map((delta) => ({
            type: "response.function_call_arguments.delta",
            output_index: 0,
            item_id: "fc_1",
            delta,
          })),
          {
            type: "response.function_call_arguments.done",
            output_index: 0,
            item_id: "fc_1",
            arguments: ARGS,
          },
          {
            type: "response.output_item.done",
            output_index: 0,
            item: {
              type: "function_call",
              id: "fc_1",
              call_id: "call_1",
              name: TOOL,
              arguments: ARGS,
              status: "completed",
            },
          },
          {
            type: "response.completed",
            response: { id: "resp_1", object: "response", status: "completed" },
          },
        ],
        true,
      ),
    },
    streamed: (body) => {
      const events = sseData(body.toString("utf8"));
      const deltas = events
        .filter((e) => e.type === "response.function_call_arguments.delta")
        .map((e) => e.delta)
        .join("");
      const done = events.find((e) => e.type === "response.function_call_arguments.done");
      expect(done?.arguments).toBe(deltas);
      return deltas;
    },
    nonStreamed: (json) =>
      (json.output as Json[]).find((item) => item.type === "function_call")?.arguments as string,
  },
  {
    name: "Anthropic Messages",
    provider: "anthropic",
    path: "/v1/messages",
    request: (stream) => ({
      model: "claude-sonnet-4-5",
      max_tokens: 256,
      messages: [{ role: "user", content: ASK }],
      stream,
    }),
    upstream: { contentType: "text/event-stream", body: sse(anthropicEvents, true) },
    streamed: (body) => anthropicArgs(sseData(body.toString("utf8"))),
  },
  {
    name: "Bedrock InvokeModelWithResponseStream (Claude)",
    provider: "bedrock",
    path: "/model/anthropic.claude-3-5-sonnet-20240620-v1:0/invoke-with-response-stream",
    request: () => ({
      anthropic_version: "bedrock-2023-05-31",
      max_tokens: 256,
      messages: [{ role: "user", content: ASK }],
    }),
    upstream: {
      contentType: "application/vnd.amazon.eventstream",
      body: Buffer.concat(
        anthropicEvents.map((event) =>
          encodeEventStreamMessage("chunk", {
            bytes: Buffer.from(JSON.stringify(event), "utf8").toString("base64"),
          }),
        ),
      ),
    },
    streamed: (body) =>
      anthropicArgs(
        eventFrames(body)
          .filter((f) => f.type === "chunk")
          .map(
            (f) =>
              JSON.parse(Buffer.from(f.payload.bytes as string, "base64").toString("utf8")) as Json,
          ),
      ),
  },
  {
    name: "Bedrock ConverseStream",
    provider: "bedrock",
    path: "/model/anthropic.claude-3-5-sonnet-20240620-v1:0/converse-stream",
    request: () => ({ messages: [{ role: "user", content: [{ text: ASK }] }] }),
    upstream: {
      contentType: "application/vnd.amazon.eventstream",
      body: Buffer.concat([
        encodeEventStreamMessage("messageStart", { role: "assistant" }),
        encodeEventStreamMessage("contentBlockStart", {
          contentBlockIndex: 0,
          start: { toolUse: { toolUseId: "tooluse_1", name: TOOL } },
        }),
        ...CHUNKS.map((input) =>
          encodeEventStreamMessage("contentBlockDelta", {
            contentBlockIndex: 0,
            delta: { toolUse: { input } },
          }),
        ),
        encodeEventStreamMessage("contentBlockStop", { contentBlockIndex: 0 }),
        encodeEventStreamMessage("messageStop", { stopReason: "tool_use" }),
      ]),
    },
    streamed: (body) =>
      eventFrames(body)
        .filter((f) => f.type === "contentBlockDelta")
        .map((f) => {
          const delta = (f.payload.delta ?? (f.payload.contentBlockDelta as Json)?.delta) as Json;
          return ((delta?.toolUse as Json)?.input as string) ?? "";
        })
        .join(""),
  },
  {
    name: "Cohere v2 Chat",
    provider: "cohere",
    path: "/v2/chat",
    request: (stream) => ({
      model: "command-r-plus",
      messages: [{ role: "user", content: ASK }],
      stream,
    }),
    upstream: {
      contentType: "text/event-stream",
      body: sse(
        [
          { type: "message-start", id: "msg_1", delta: { message: { role: "assistant" } } },
          {
            type: "tool-call-start",
            index: 0,
            delta: {
              message: {
                tool_calls: {
                  id: "call_1",
                  type: "function",
                  function: { name: TOOL, arguments: "" },
                },
              },
            },
          },
          ...CHUNKS.map((args) => ({
            type: "tool-call-delta",
            index: 0,
            delta: { message: { tool_calls: { function: { arguments: args } } } },
          })),
          { type: "tool-call-end", index: 0 },
          { type: "message-end", delta: { finish_reason: "TOOL_CALL" } },
        ],
        true,
      ),
    },
    streamed: (body) =>
      sseData(body.toString("utf8"))
        .filter((e) => e.type === "tool-call-start" || e.type === "tool-call-delta")
        .map((e) => {
          const tc = ((e.delta as Json)?.message as Json)?.tool_calls as Json | undefined;
          return ((tc?.function as Json)?.arguments as string) ?? "";
        })
        .join(""),
    nonStreamed: (json) => {
      const [tc] = (json.message as Json).tool_calls as Json[];
      return (tc.function as Json).arguments as string;
    },
  },
  {
    name: "Gemini Interactions",
    // Interactions shares Gemini's base URL; the recorder proxies it through `gemini`.
    provider: "gemini",
    path: "/v1beta/interactions",
    request: (stream) => ({ model: "gemini-2.5-flash", input: ASK, stream }),
    upstream: {
      contentType: "text/event-stream",
      body: sse([
        {
          event_type: "interaction.created",
          interaction: { id: "int_1", status: "in_progress" },
          event_id: "e1",
        },
        {
          event_type: "step.start",
          index: 0,
          step: { type: "function_call", id: "fc_1", name: TOOL, arguments: {} },
          event_id: "e2",
        },
        ...CHUNKS.map((args, i) => ({
          event_type: "step.delta",
          index: 0,
          delta: { type: "arguments_delta", arguments: args },
          event_id: `e${3 + i}`,
        })),
        { event_type: "step.stop", index: 0, event_id: "e6" },
        {
          event_type: "interaction.completed",
          interaction: { id: "int_1", status: "requires_action" },
          event_id: "e7",
        },
      ]),
    },
    streamed: (body) =>
      sseData(body.toString("utf8"))
        .filter((e) => e.event_type === "step.delta")
        .map((e) => ((e.delta as Json).arguments as string) ?? "")
        .join(""),
  },
];

describe("record then replay keeps a tool call's arguments string byte for byte", () => {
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

  const post = (base: string, wire: WireCase, stream: boolean) =>
    fetch(`${base}${wire.path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(wire.request(stream)),
    });

  it.each(cases)("$name", async (wire) => {
    upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": wire.upstream.contentType });
      res.end(wire.upstream.body);
    });
    await new Promise<void>((resolve) => upstream?.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-toolargs-bytes-"));

    recorder = await createServer([], {
      port: 0,
      logLevel: "silent",
      record: { providers: { [wire.provider]: url }, fixturePath: tmpDir },
    });
    const relayed = await post(recorder.url, wire, true);
    const relayedBody = Buffer.from(await relayed.arrayBuffer());
    expect(relayed.status, relayedBody.toString("utf8")).toBe(200);
    // The recording pass hands the client the provider's own bytes.
    expect(wire.streamed(relayedBody)).toBe(ARGS);

    const fixtures = loadFixturesFromDir(tmpDir);
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0].response).toMatchObject({ toolCalls: [{ name: TOOL, arguments: ARGS }] });

    replayer = await createServer(fixtures, { port: 0, logLevel: "silent" });
    const streamed = await post(replayer.url, wire, true);
    expect(streamed.status).toBe(200);
    expect(wire.streamed(Buffer.from(await streamed.arrayBuffer()))).toBe(ARGS);

    if (wire.nonStreamed) {
      const plain = await post(replayer.url, wire, false);
      expect(plain.status).toBe(200);
      expect(wire.nonStreamed((await plain.json()) as Json)).toBe(ARGS);
    }
  });

  it("a hand-written fixture with compact arguments still replays compact", async () => {
    const compact = '{"sheet":"CRM","rows":[1,2]}';
    replayer = await createServer(
      [
        {
          match: { userMessage: ASK },
          response: { toolCalls: [{ name: TOOL, arguments: compact, id: "toolu_1" }] },
        },
      ],
      { port: 0, logLevel: "silent" },
    );
    const anthropic = cases.find((one) => one.provider === "anthropic") as WireCase;
    const res = await post(replayer.url, anthropic, true);
    expect(anthropic.streamed(Buffer.from(await res.arrayBuffer()))).toBe(compact);
  });
});
