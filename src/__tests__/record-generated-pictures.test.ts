import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer, type ServerInstance } from "../server.js";
import { loadFixturesFromDir } from "../fixture-loader.js";

/**
 * A picture the model generates survives record and replay on every wire that
 * carries one: Gemini `inlineData` image parts (JSON and SSE) and OpenAI
 * Responses `image_generation_call` items (JSON and SSE). Recorders keep the
 * whole answer, binary included (Polly.JS, WireMock `base64Body`, Hoverfly
 * `encodedBody`); before this aimock kept only the text, so a recorded picture
 * replayed as an empty answer.
 */

// A real 1x1 PNG.
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const geminiJson = {
  candidates: [
    {
      content: {
        role: "model",
        parts: [
          { text: "Here is the boat." },
          { inlineData: { mimeType: "image/png", data: PNG_B64 } },
        ],
      },
      finishReason: "STOP",
    },
  ],
  usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1290, totalTokenCount: 1295 },
};

const geminiSse = [
  { candidates: [{ content: { role: "model", parts: [{ text: "Here is the boat." }] } }] },
  {
    candidates: [
      {
        content: {
          role: "model",
          parts: [{ inlineData: { mimeType: "image/png", data: PNG_B64 } }],
        },
        finishReason: "STOP",
      },
    ],
    usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1290, totalTokenCount: 1295 },
  },
]
  .map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`)
  .join("");

const imageItem = {
  type: "image_generation_call",
  id: "ig_1",
  status: "completed",
  output_format: "png",
  result: PNG_B64,
};
const messageItem = {
  type: "message",
  id: "msg_1",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: "Here is the boat.", annotations: [] }],
};
const responsesJson = {
  id: "resp_1",
  object: "response",
  status: "completed",
  model: "gpt-5",
  output: [imageItem, messageItem],
  usage: { input_tokens: 5, output_tokens: 20, total_tokens: 25 },
};
const responsesSse = [
  { type: "response.created", response: { ...responsesJson, status: "in_progress", output: [] } },
  {
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "image_generation_call", id: "ig_1", status: "in_progress" },
  },
  { type: "response.image_generation_call.completed", output_index: 0, item_id: "ig_1" },
  { type: "response.output_item.done", output_index: 0, item: imageItem },
  {
    type: "response.output_item.added",
    output_index: 1,
    item: { ...messageItem, status: "in_progress", content: [] },
  },
  {
    type: "response.output_text.delta",
    output_index: 1,
    content_index: 0,
    item_id: "msg_1",
    delta: "Here is the boat.",
  },
  { type: "response.output_item.done", output_index: 1, item: messageItem },
  { type: "response.completed", response: responsesJson },
]
  .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  .join("");

type Case = {
  name: string;
  provider: "gemini" | "openai";
  path: string;
  body: object;
  answer: { contentType: string; body: string };
  /** Every picture in a replayed answer, as base64. */
  pictures: (text: string) => string[];
};

function sseData(text: string): Record<string, unknown>[] {
  return text
    .split(/\r?\n\r?\n/)
    .flatMap((block) => block.split(/\r?\n/).filter((line) => line.startsWith("data:")))
    .map((line) => line.slice(5).trim())
    .filter((data) => data && data !== "[DONE]")
    .map((data) => JSON.parse(data) as Record<string, unknown>);
}

function geminiPictures(chunks: Record<string, unknown>[]): string[] {
  return chunks.flatMap((chunk) =>
    ((chunk.candidates as { content?: { parts?: Record<string, unknown>[] } }[]) ?? []).flatMap(
      (candidate) =>
        (candidate.content?.parts ?? []).flatMap((part) => {
          const inline = part.inlineData as { mimeType?: string; data?: string } | undefined;
          return inline?.mimeType === "image/png" && inline.data ? [inline.data] : [];
        }),
    ),
  );
}

function responsesPictures(items: Record<string, unknown>[]): string[] {
  return items.flatMap((item) =>
    item.type === "image_generation_call" && typeof item.result === "string" ? [item.result] : [],
  );
}

const geminiBody = { contents: [{ role: "user", parts: [{ text: "draw a boat" }] }] };
const responsesBody = {
  model: "gpt-5",
  input: "draw a boat",
  tools: [{ type: "image_generation" }],
};

const CASES: Case[] = [
  {
    name: "Gemini JSON",
    provider: "gemini",
    path: "/v1beta/models/gemini-2.5-flash-image:generateContent",
    body: geminiBody,
    answer: { contentType: "application/json", body: JSON.stringify(geminiJson) },
    pictures: (text) => geminiPictures([JSON.parse(text) as Record<string, unknown>]),
  },
  {
    name: "Gemini SSE",
    provider: "gemini",
    path: "/v1beta/models/gemini-2.5-flash-image:streamGenerateContent?alt=sse",
    body: geminiBody,
    answer: { contentType: "text/event-stream", body: geminiSse },
    pictures: (text) => geminiPictures(sseData(text)),
  },
  {
    name: "Responses JSON",
    provider: "openai",
    path: "/v1/responses",
    body: responsesBody,
    answer: { contentType: "application/json", body: JSON.stringify(responsesJson) },
    pictures: (text) =>
      responsesPictures((JSON.parse(text) as { output: Record<string, unknown>[] }).output),
  },
  {
    name: "Responses SSE",
    provider: "openai",
    path: "/v1/responses",
    body: { ...responsesBody, stream: true },
    answer: { contentType: "text/event-stream", body: responsesSse },
    pictures: (text) =>
      responsesPictures(
        sseData(text)
          .filter((event) => event.type === "response.output_item.done")
          .map((event) => event.item as Record<string, unknown>),
      ),
  },
];

let mock: ServerInstance | undefined;
let upstream: http.Server | undefined;
const dirs: string[] = [];

async function closeMock(): Promise<void> {
  if (mock) await new Promise<void>((resolve) => mock!.server.close(() => resolve()));
  mock = undefined;
}

afterEach(async () => {
  await closeMock();
  if (upstream) await new Promise<void>((resolve) => upstream!.close(() => resolve()));
  upstream = undefined;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("a generated picture survives record and replay", () => {
  it.each(CASES)("$name", async (c) => {
    upstream = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": c.answer.contentType });
        res.end(c.answer.body);
      });
    });
    await new Promise<void>((resolve) => upstream!.listen(0, "127.0.0.1", () => resolve()));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const fixturePath = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-pictures-"));
    dirs.push(fixturePath);

    mock = await createServer([], {
      port: 0,
      record: { providers: { [c.provider]: upstreamUrl }, fixturePath },
    });
    const send = () =>
      fetch(`${mock!.url}${c.path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer sk-test" },
        body: JSON.stringify(c.body),
      });
    const recorded = await send();
    expect(recorded.status).toBe(200);
    expect(c.pictures(await recorded.text())).toEqual([PNG_B64]);
    await closeMock();

    mock = await createServer(loadFixturesFromDir(fixturePath), { port: 0, strict: true });
    const replayed = await send();
    expect(replayed.status).toBe(200);
    expect(c.pictures(await replayed.text())).toEqual([PNG_B64]);
  });
});
