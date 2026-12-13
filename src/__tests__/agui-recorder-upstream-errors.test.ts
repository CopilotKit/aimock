import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AGUIMock } from "../agui-mock.js";
import type { AGUIFixture } from "../agui-types.js";

// ---------------------------------------------------------------------------
// An AG-UI agent's HTTP error, recorded and replayed as the agent sent it.
//
// While recording, the client gets the agent's real status, body and content
// type (a 429 stays 429), as every VCR-style recorder relays them. The error
// is recorded, replays the same, and a retry of the same run goes to the agent
// again; replay plays the answers back in recorded order.
// ---------------------------------------------------------------------------

interface Answer {
  status: number;
  contentType: string;
  body: string;
}

const servers: http.Server[] = [];
const mocks: AGUIMock[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const mock of mocks.splice(0)) await mock.stop();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A fake agent that answers each run with the next queued answer (the last repeats). */
async function fakeAgent(answers: Answer[]): Promise<{ url: string; hits: () => number }> {
  let hits = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const answer = answers[Math.min(hits, answers.length - 1)];
      hits++;
      res.writeHead(answer.status, { "Content-Type": answer.contentType });
      res.end(answer.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, hits: () => hits };
}

function run(
  url: string,
  text: string,
): Promise<{ status: number; contentType: string; body: string }> {
  const payload = JSON.stringify({
    threadId: "t1",
    runId: "r1",
    messages: [{ id: "u1", role: "user", content: text }],
  });
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            contentType: String(res.headers["content-type"] ?? ""),
            body: Buffer.concat(chunks).toString(),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

async function recorderFor(upstream: string) {
  const fixturePath = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-agui-errors-"));
  dirs.push(fixturePath);
  const mock = new AGUIMock({ port: 0, logLevel: "silent" });
  mock.enableRecording({ upstream, fixturePath });
  await mock.start();
  mocks.push(mock);
  return { mock, fixturePath };
}

/** Load every recorded file, in file-name (recording) order, into a fresh mock. */
async function replayFrom(fixturePath: string) {
  const mock = new AGUIMock({ port: 0, logLevel: "silent" });
  for (const file of fs.readdirSync(fixturePath).sort()) {
    const content = JSON.parse(fs.readFileSync(path.join(fixturePath, file), "utf-8")) as {
      fixtures: AGUIFixture[];
    };
    for (const fixture of content.fixtures) mock.addFixture(fixture);
  }
  await mock.start();
  mocks.push(mock);
  return mock;
}

const agentError = (status: number): string =>
  JSON.stringify(
    {
      400: { detail: [{ loc: ["body", "messages"], msg: "field required", type: "missing" }] },
      401: { detail: "Not authenticated" },
      429: { error: { message: "Rate limit exceeded", type: "rate_limit_error" } },
      500: { detail: "Internal Server Error" },
    }[status],
  );

const SSE_SUCCESS = [
  { type: "RUN_STARTED", threadId: "t1", runId: "r1" },
  { type: "TEXT_MESSAGE_START", messageId: "m1", role: "assistant" },
  { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "Hello after the retry" },
  { type: "TEXT_MESSAGE_END", messageId: "m1" },
  { type: "RUN_FINISHED", threadId: "t1", runId: "r1" },
]
  .map((event) => `data: ${JSON.stringify(event)}\n\n`)
  .join("");

describe("AG-UI recorder: an agent's error reaches the client as the agent sent it", () => {
  for (const status of [400, 401, 429, 500]) {
    it(`${status} is relayed while recording and replayed the same`, async () => {
      const agent = await fakeAgent([
        { status, contentType: "application/json", body: agentError(status) },
      ]);
      const { mock, fixturePath } = await recorderFor(agent.url);

      const recorded = await run(mock.url, `refuse me ${status}`);
      expect(recorded.status).toBe(status);
      expect(recorded.contentType).toContain("application/json");
      expect(recorded.body).toBe(agentError(status));

      const replay = await replayFrom(fixturePath);
      const replayed = await run(replay.url, `refuse me ${status}`);
      expect(replayed.status).toBe(status);
      expect(replayed.contentType).toContain("application/json");
      expect(replayed.body).toBe(agentError(status));
    });
  }

  it("a run repeated after errors goes to the agent again; replay keeps the order", async () => {
    const agent = await fakeAgent([
      { status: 429, contentType: "application/json", body: agentError(429) },
      { status: 500, contentType: "application/json", body: agentError(500) },
      { status: 200, contentType: "text/event-stream", body: SSE_SUCCESS },
    ]);
    const { mock, fixturePath } = await recorderFor(agent.url);

    const recorded = [];
    for (let i = 0; i < 3; i++) recorded.push(await run(mock.url, "retry until it works"));
    expect(recorded.map((r) => r.status)).toEqual([429, 500, 200]);
    expect(agent.hits()).toBe(3);

    // A repeated success is still answered from the recording.
    const fourth = await run(mock.url, "retry until it works");
    expect(fourth.status).toBe(200);
    expect(fourth.body).toContain("Hello after the retry");
    expect(agent.hits()).toBe(3);

    const replay = await replayFrom(fixturePath);
    const replayed = [];
    for (let i = 0; i < 4; i++) replayed.push(await run(replay.url, "retry until it works"));
    expect(replayed.map((r) => r.status)).toEqual([429, 500, 200, 200]);
    expect(replayed[0].body).toBe(agentError(429));
    expect(replayed[1].body).toBe(agentError(500));
    expect(replayed[2].body).toContain("Hello after the retry");
    expect(replayed[3].body).toContain("Hello after the retry");
  });
});
