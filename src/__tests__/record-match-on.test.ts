/**
 * Whole-request matching for recorded fixtures (`record.matchOn: "request"`).
 *
 * By default a recorded fixture matches on the LAST user message (plus model,
 * turnIndex, hasToolResult and context). Two jobs that end on the same words
 * but differ earlier in the conversation, or only in the system prompt,
 * collide: one replays the other's answer. With `matchOn: "request"` the
 * recorder also saves `match.requestHash`, a hash of the whole request after
 * `requestTransform`, and the router requires it, so each job replays its own
 * answer without a context label.
 *
 * Every case records through the real recorder against a local upstream that
 * answers in the provider's real wire shape (OpenAI Chat Completions, Anthropic
 * Messages, Gemini generateContent, OpenAI Responses), then replays the saved
 * fixture files on a fresh strict server over real HTTP.
 */
import { describe, it, expect, afterEach, vi, type MockInstance } from "vitest";
import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Fixture, RecordConfig } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";
import { loadFixtureFile } from "../fixture-loader.js";

const servers: ServerInstance[] = [];
const upstreams: http.Server[] = [];
const tmpDirs: string[] = [];
let warnSpy: MockInstance | undefined;

afterEach(async () => {
  warnSpy?.mockRestore();
  warnSpy = undefined;
  for (const s of servers.splice(0)) {
    await new Promise<void>((resolve) => s.server.close(() => resolve()));
  }
  for (const u of upstreams.splice(0)) {
    await new Promise<void>((resolve) => u.close(() => resolve()));
  }
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function post(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  const raw = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(raw),
          Authorization: "Bearer test",
          "x-api-key": "test",
          "x-goog-api-key": "test",
          "anthropic-version": "2023-06-01",
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
        );
      },
    );
    req.on("error", reject);
    req.write(raw);
    req.end();
  });
}

// ─── The jobs ───────────────────────────────────────────────────────────────
//
// Each job carries a tag (JOB-A, JOB-B, ...) in an EARLIER turn or in the
// system prompt, never in the last user message, which is the same for all.
// The upstream answers "answer for JOB-x" from the tag it finds in the body,
// so a replayed answer shows which job it was recorded for.

const LAST = "Summarise it in one line.";

interface Job {
  tag: string;
  system: string;
  opener: string;
}

/** Same system prompt, different earlier turn. */
const JOB_A: Job = { tag: "JOB-A", system: "You are a helpdesk assistant.", opener: "Open JOB-A" };
const JOB_B: Job = { tag: "JOB-B", system: "You are a helpdesk assistant.", opener: "Open JOB-B" };
/** Same turns, different system prompt only. */
const JOB_C: Job = { tag: "JOB-C", system: "You work on JOB-C.", opener: "Open the ticket" };
const JOB_D: Job = { tag: "JOB-D", system: "You work on JOB-D.", opener: "Open the ticket" };
/** Never recorded: replaying it must miss. */
const JOB_E: Job = { tag: "JOB-E", system: "You are a helpdesk assistant.", opener: "Open JOB-E" };

interface Wire {
  name: string;
  path: (model: string) => string;
  model: string;
  body: (job: Job) => unknown;
  answer: (text: string, model: string) => unknown;
  read: (json: unknown) => string | undefined;
}

const WIRES: Wire[] = [
  {
    name: "OpenAI Chat Completions",
    path: () => "/v1/chat/completions",
    model: "gpt-4o",
    body: (job) => ({
      model: "gpt-4o",
      messages: [
        { role: "system", content: job.system },
        { role: "user", content: job.opener },
        { role: "assistant", content: "Opened." },
        { role: "user", content: LAST },
      ],
    }),
    answer: (text, model) => ({
      id: "chatcmpl-rec1",
      object: "chat.completion",
      created: 1765400000,
      model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: text, refusal: null },
          logprobs: null,
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
    }),
    read: (json) =>
      (json as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content,
  },
  {
    name: "Anthropic Messages",
    path: () => "/v1/messages",
    model: "claude-sonnet-4-5",
    body: (job) => ({
      model: "claude-sonnet-4-5",
      max_tokens: 256,
      system: job.system,
      messages: [
        { role: "user", content: job.opener },
        { role: "assistant", content: "Opened." },
        { role: "user", content: LAST },
      ],
    }),
    answer: (text, model) => ({
      id: "msg_rec1",
      type: "message",
      role: "assistant",
      model,
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 20, output_tokens: 5 },
    }),
    read: (json) => (json as { content?: { text?: string }[] }).content?.[0]?.text,
  },
  {
    name: "Gemini generateContent",
    path: (model) => `/v1beta/models/${model}:generateContent`,
    model: "gemini-2.5-flash",
    body: (job) => ({
      systemInstruction: { parts: [{ text: job.system }] },
      contents: [
        { role: "user", parts: [{ text: job.opener }] },
        { role: "model", parts: [{ text: "Opened." }] },
        { role: "user", parts: [{ text: LAST }] },
      ],
    }),
    answer: (text, model) => ({
      candidates: [
        { content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 },
      ],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 },
      modelVersion: model,
      responseId: "rec1",
    }),
    read: (json) =>
      (json as { candidates?: { content?: { parts?: { text?: string }[] } }[] }).candidates?.[0]
        ?.content?.parts?.[0]?.text,
  },
  {
    name: "OpenAI Responses",
    path: () => "/v1/responses",
    model: "gpt-4o",
    body: (job) => ({
      model: "gpt-4o",
      instructions: job.system,
      input: [
        { type: "message", role: "user", content: job.opener },
        { type: "message", role: "assistant", content: "Opened." },
        { type: "message", role: "user", content: LAST },
      ],
    }),
    answer: (text, model) => ({
      id: "resp_rec1",
      object: "response",
      created_at: 1765400000,
      status: "completed",
      model,
      output: [
        {
          type: "message",
          id: "msg_rec1",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text, annotations: [] }],
        },
      ],
      usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 },
    }),
    read: (json) => {
      const output = (json as { output?: { content?: { type?: string; text?: string }[] }[] })
        .output;
      return output
        ?.flatMap((item) => item.content ?? [])
        .find((part) => part.type === "output_text")?.text;
    },
  },
];

/**
 * A provider stand-in on 127.0.0.1: answers every POST in `wire`'s real shape,
 * with "answer for JOB-x" for the job tag it finds anywhere in the request.
 */
async function startUpstream(wire: Wire): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString();
      const tag = /JOB-[A-Z]/.exec(raw)?.[0] ?? "none";
      const json = JSON.stringify(wire.answer(`answer for ${tag}`, wire.model));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(json);
    });
  });
  upstreams.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as { port: number };
  return `http://127.0.0.1:${port}`;
}

/** Record every job through a real recording server; return the saved fixtures. */
async function recordJobs(wire: Wire, jobs: Job[], matchOn?: "request"): Promise<Fixture[]> {
  const upstream = await startUpstream(wire);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-match-on-"));
  tmpDirs.push(dir);
  const record: RecordConfig = {
    providers: { openai: upstream, anthropic: upstream, gemini: upstream },
    fixturePath: dir,
    ...(matchOn && { matchOn }),
  };
  const recorder = await createServer([], { port: 0, logLevel: "silent", record });
  servers.push(recorder);
  for (const job of jobs) {
    const res = await post(`${recorder.url}${wire.path(wire.model)}`, wire.body(job));
    expect(res.status).toBe(200);
  }
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .flatMap((f) => loadFixtureFile(path.join(dir, f)));
}

/** Replay on a fresh strict server; no context label is sent. */
async function startReplay(fixtures: Fixture[]): Promise<ServerInstance> {
  const server = await createServer(fixtures, { port: 0, logLevel: "warn", strict: true });
  servers.push(server);
  return server;
}

async function ask(
  server: ServerInstance,
  wire: Wire,
  job: Job,
): Promise<{ status: number; text?: string }> {
  const res = await post(`${server.url}${wire.path(wire.model)}`, wire.body(job));
  if (res.status !== 200) return { status: res.status };
  return { status: res.status, text: wire.read(JSON.parse(res.body)) };
}

describe.each(WIRES)("record matchOn over $name", (wire) => {
  it('matchOn "request": jobs with the same last message each replay their own answer', async () => {
    const fixtures = await recordJobs(wire, [JOB_A, JOB_B, JOB_C, JOB_D], "request");
    // Each job reached the upstream and was saved on its own.
    expect(fixtures).toHaveLength(4);
    for (const f of fixtures) expect(f.match.requestHash).toMatch(/^[0-9a-f]{16}$/);

    const server = await startReplay(fixtures);
    for (const job of [JOB_B, JOB_A, JOB_D, JOB_C]) {
      expect(await ask(server, wire, job)).toEqual({
        status: 200,
        text: `answer for ${job.tag}`,
      });
    }
  });

  it('matchOn "request": a conversation never recorded misses in strict mode and the log names requestHash', async () => {
    const fixtures = await recordJobs(wire, [JOB_A], "request");
    const server = await startReplay(fixtures);
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await ask(server, wire, JOB_E);
    const warnings = warnSpy.mock.calls.map((c) => c.map(String).join(" "));
    expect(res.status).toBe(503);
    expect(warnings.some((w) => w.includes("requestHash"))).toBe(true);
  });

  it("default (last message): the jobs collide, as before", async () => {
    // Documents the unchanged default: matching on the last user message, the
    // second job of each pair is served the first job's answer while
    // recording, so it is never saved, and replays the first job's answer.
    const fixtures = await recordJobs(wire, [JOB_A, JOB_B, JOB_C, JOB_D]);
    for (const f of fixtures) expect(f.match.requestHash).toBeUndefined();

    const server = await startReplay(fixtures);
    expect((await ask(server, wire, JOB_A)).text).toBe("answer for JOB-A");
    expect((await ask(server, wire, JOB_B)).text).toBe("answer for JOB-A");
  });
});
