import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer, type ServerInstance } from "../server.js";
import { loadFixturesFromDir } from "../fixture-loader.js";

/**
 * Gemini's OpenAI-compatible endpoint (base URL
 * https://generativelanguage.googleapis.com/v1beta/openai/, `Authorization:
 * Bearer`, https://aistudio.google.com/docs/openai) records against the
 * configured Gemini upstream, so one aimock records an app that talks to
 * OpenAI and to Gemini through the same OpenAI client. Before this every
 * `/v1beta/openai/...` request was sent to the OpenAI upstream.
 */

type Seen = { path: string; authorization?: string; googKey?: string };

function fakeUpstream(answer: (path: string) => object) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push({
        path: req.url ?? "",
        authorization: req.headers.authorization,
        googKey: req.headers["x-goog-api-key"] as string | undefined,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(answer(req.url ?? "")));
    });
  });
  return { server, seen };
}

const chat = (text: string, model: string) => ({
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1765400000,
  model,
  choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
});
const embedding = {
  object: "list",
  data: [{ object: "embedding", index: 0, embedding: [0.25, -0.5, 0.75] }],
  model: "gemini-embedding-001",
};

const servers: http.Server[] = [];
let mock: ServerInstance | undefined;
const dirs: string[] = [];

async function listen(server: http.Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function closeMock(): Promise<void> {
  if (mock) await new Promise<void>((resolve) => mock!.server.close(() => resolve()));
  mock = undefined;
}

afterEach(async () => {
  await closeMock();
  for (const server of servers.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function post(url: string, body: object, key: string) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
}

describe("Gemini's OpenAI-compatible endpoint records against Gemini", () => {
  it("records OpenAI and Gemini side by side, and replays both", async () => {
    const openai = fakeUpstream(() => chat("From OpenAI.", "gpt-5"));
    const google = fakeUpstream((p) =>
      p.endsWith("/embeddings") ? embedding : chat("From Gemini.", "gemini-2.5-flash"),
    );
    const openaiUrl = await listen(openai.server);
    const googleUrl = await listen(google.server);
    const fixturePath = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-gemini-compat-"));
    dirs.push(fixturePath);

    mock = await createServer([], {
      port: 0,
      record: {
        providers: { openai: openaiUrl, gemini: googleUrl },
        // aimock's own Gemini key, put on requests that carry a placeholder.
        providerKeys: { gemini: "gemini-real-key" },
        fixturePath,
      },
    });
    const ask = (model: string) => ({ model, messages: [{ role: "user", content: "Hello" }] });

    const a = await post(`${mock.url}/v1/chat/completions`, ask("gpt-5"), "sk-openai-real");
    expect(a.status).toBe(200);
    const g = await post(
      `${mock.url}/v1beta/openai/chat/completions`,
      ask("gemini-2.5-flash"),
      "sk-aimock-placeholder",
    );
    expect(g.status).toBe(200);
    const e = await post(
      `${mock.url}/v1beta/openai/embeddings`,
      { model: "gemini-embedding-001", input: "Hello" },
      "sk-aimock-placeholder",
    );
    expect(e.status).toBe(200);
    await Promise.all([a.text(), g.text(), e.text()]);

    expect(openai.seen.map((s) => s.path)).toEqual(["/v1/chat/completions"]);
    expect(google.seen.map((s) => s.path)).toEqual([
      "/v1beta/openai/chat/completions",
      "/v1beta/openai/embeddings",
    ]);
    // The compatible endpoint takes the key as a Bearer token.
    for (const s of google.seen) {
      expect(s.authorization).toBe("Bearer gemini-real-key");
      expect(s.googKey).toBeUndefined();
    }
    await closeMock();

    mock = await createServer(loadFixturesFromDir(fixturePath), { port: 0, strict: true });
    const ra = await post(`${mock.url}/v1/chat/completions`, ask("gpt-5"), "x");
    expect(((await ra.json()) as ReturnType<typeof chat>).choices[0].message.content).toBe(
      "From OpenAI.",
    );
    const rg = await post(
      `${mock.url}/v1beta/openai/chat/completions`,
      ask("gemini-2.5-flash"),
      "x",
    );
    expect(((await rg.json()) as ReturnType<typeof chat>).choices[0].message.content).toBe(
      "From Gemini.",
    );
    const re = await post(
      `${mock.url}/v1beta/openai/embeddings`,
      { model: "gemini-embedding-001", input: "Hello" },
      "x",
    );
    expect(((await re.json()) as typeof embedding).data[0].embedding).toEqual([0.25, -0.5, 0.75]);
    expect(openai.seen).toHaveLength(1);
    expect(google.seen).toHaveLength(2);
  });

  it("without a Gemini upstream, /v1beta/openai/ still records against OpenAI", async () => {
    const openai = fakeUpstream(() => chat("From OpenAI.", "gpt-5"));
    const openaiUrl = await listen(openai.server);
    const fixturePath = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-gemini-compat-"));
    dirs.push(fixturePath);
    mock = await createServer([], {
      port: 0,
      record: { providers: { openai: openaiUrl }, fixturePath },
    });
    const res = await post(
      `${mock.url}/v1beta/openai/chat/completions`,
      { model: "gemini-2.5-flash", messages: [{ role: "user", content: "Hello" }] },
      "sk-real",
    );
    expect(res.status).toBe(200);
    await res.text();
    expect(openai.seen.map((s) => s.path)).toEqual(["/v1beta/openai/chat/completions"]);
  });
});
