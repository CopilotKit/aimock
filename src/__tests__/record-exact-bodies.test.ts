import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer, type ServerInstance } from "../server.js";

/**
 * Recording forwards a request's body to the provider byte for byte, whatever
 * the route, and relays the provider's answer byte for byte. HTTP recorders
 * send on the bytes the client sent and keep binary bodies whole (Polly.JS,
 * WireMock `base64Body`, Hoverfly `encodedBody`, Ruby VCR
 * `preserve_exact_body_bytes`). Before this, aimock read every body as UTF-8
 * text and forwarded that text, so a picture's or an audio file's invalid
 * UTF-8 bytes reached the provider as U+FFFD (three bytes each): an image edit
 * of 256 picture bytes arrived as about 512, and the provider never saw the
 * picture it was asked to change.
 */

// A PNG signature followed by every byte value: 0x80-0xFF and 0x00 are not
// valid UTF-8 on their own, so any text decoding changes them.
const PICTURE = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
]);
const AUDIO = Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 37 + 128) % 256));

type Received = { path: string; contentType: string; contentLength: string; body: Buffer };

function startUpstream(
  answer: (path: string) => { status: number; contentType: string; body: Buffer | string },
): Promise<{ server: http.Server; url: string; received: Received[] }> {
  const received: Received[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push({
        path: req.url ?? "",
        contentType: String(req.headers["content-type"] ?? ""),
        contentLength: String(req.headers["content-length"] ?? ""),
        body: Buffer.concat(chunks),
      });
      const reply = answer(req.url ?? "");
      res.writeHead(reply.status, { "Content-Type": reply.contentType });
      res.end(reply.body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      resolve({ server, url: `http://127.0.0.1:${port}`, received });
    });
  });
}

const IMAGE_ANSWER = JSON.stringify({
  created: 1765400000,
  data: [{ b64_json: PICTURE.toString("base64") }],
});
const TRANSCRIPT_ANSWER = JSON.stringify({ text: "a recorded caption" });

function form(fields: Record<string, string>, files: Record<string, [Buffer, string, string]>) {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.append(name, value);
  for (const [name, [bytes, type, filename]] of Object.entries(files))
    data.append(name, new Blob([new Uint8Array(bytes)], { type }), filename);
  return data;
}

/** The multipart body `fetch` would send for `data`, with its boundary. */
async function encode(data: FormData): Promise<{ body: Buffer; contentType: string }> {
  const request = new Request("http://127.0.0.1/", { method: "POST", body: data });
  return {
    body: Buffer.from(await request.arrayBuffer()),
    contentType: request.headers.get("content-type") ?? "",
  };
}

const ROUTES = [
  {
    name: "image edit",
    path: "/v1/images/edits",
    form: () =>
      form(
        { prompt: "make the boat red", model: "gpt-image-1" },
        { image: [PICTURE, "image/png", "boat.png"] },
      ),
    answer: IMAGE_ANSWER,
  },
  {
    name: "image edit with a mask",
    path: "/v1/images/edits",
    form: () =>
      form(
        { prompt: "make the sail blue", model: "gpt-image-1" },
        {
          image: [PICTURE, "image/png", "boat.png"],
          mask: [PICTURE.subarray(8), "image/png", "mask.png"],
        },
      ),
    answer: IMAGE_ANSWER,
  },
  {
    name: "audio transcription",
    path: "/v1/audio/transcriptions",
    form: () => form({ model: "whisper-1" }, { file: [AUDIO, "audio/wav", "talk.wav"] }),
    answer: TRANSCRIPT_ANSWER,
  },
  {
    name: "audio translation",
    path: "/v1/audio/translations",
    form: () => form({ model: "whisper-1" }, { file: [AUDIO, "audio/wav", "talk.wav"] }),
    answer: TRANSCRIPT_ANSWER,
  },
];

let mock: ServerInstance | undefined;
let upstream: http.Server | undefined;
const dirs: string[] = [];

afterEach(async () => {
  if (mock) await new Promise<void>((resolve) => mock!.server.close(() => resolve()));
  if (upstream) await new Promise<void>((resolve) => upstream!.close(() => resolve()));
  mock = undefined;
  upstream = undefined;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("recording forwards request bodies byte for byte", () => {
  it.each(ROUTES)("$name reaches the provider as the client sent it", async (route) => {
    const up = await startUpstream(() => ({
      status: 200,
      contentType: "application/json",
      body: route.answer,
    }));
    upstream = up.server;
    const fixturePath = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-exact-bodies-"));
    dirs.push(fixturePath);
    mock = await createServer([], {
      port: 0,
      record: { providers: { openai: up.url }, fixturePath },
    });

    const sent = await encode(route.form());
    const res = await fetch(`${mock.url}${route.path}`, {
      method: "POST",
      headers: { "Content-Type": sent.contentType, Authorization: "Bearer sk-test" },
      body: new Uint8Array(sent.body),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(route.answer);

    expect(up.received).toHaveLength(1);
    const got = up.received[0];
    expect(got.path).toBe(route.path);
    expect(got.contentType).toBe(sent.contentType);
    expect(got.contentLength).toBe(String(sent.body.length));
    expect(got.body.equals(sent.body)).toBe(true);
  });

  it("a recorded image edit replays its picture", async () => {
    const up = await startUpstream(() => ({
      status: 200,
      contentType: "application/json",
      body: IMAGE_ANSWER,
    }));
    upstream = up.server;
    const fixturePath = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-exact-bodies-"));
    dirs.push(fixturePath);
    mock = await createServer([], {
      port: 0,
      record: { providers: { openai: up.url }, fixturePath },
    });
    const sent = await encode(ROUTES[0].form());
    const recorded = await fetch(`${mock.url}/v1/images/edits`, {
      method: "POST",
      headers: { "Content-Type": sent.contentType, Authorization: "Bearer sk-test" },
      body: new Uint8Array(sent.body),
    });
    expect(recorded.status).toBe(200);
    await recorded.text();
    await new Promise<void>((resolve) => mock!.server.close(() => resolve()));
    mock = undefined;

    const { loadFixturesFromDir } = await import("../fixture-loader.js");
    mock = await createServer(loadFixturesFromDir(fixturePath), { port: 0, strict: true });
    const again = await encode(ROUTES[0].form());
    const replayed = await fetch(`${mock.url}/v1/images/edits`, {
      method: "POST",
      headers: { "Content-Type": again.contentType },
      body: new Uint8Array(again.body),
    });
    expect(replayed.status).toBe(200);
    const body = (await replayed.json()) as { data: { b64_json?: string }[] };
    expect(Buffer.from(body.data[0].b64_json ?? "", "base64").equals(PICTURE)).toBe(true);
    expect(up.received).toHaveLength(1);
  });
});

describe("recording relays a provider's binary answer byte for byte", () => {
  it.each([
    ["image/png", PICTURE],
    ["application/octet-stream", AUDIO],
  ] as const)("%s", async (contentType, bytes) => {
    const up = await startUpstream(() => ({ status: 200, contentType, body: bytes }));
    upstream = up.server;
    const fixturePath = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-exact-bodies-"));
    dirs.push(fixturePath);
    mock = await createServer([], {
      port: 0,
      record: { providers: { openai: up.url }, fixturePath },
    });
    const res = await fetch(`${mock.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer sk-test" },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
  });
});
