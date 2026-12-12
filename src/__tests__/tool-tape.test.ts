import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LLMock, tapeTool, resetToolTapes, ToolTapeMismatchError } from "../index.js";
import { slugifyTestId } from "../helpers.js";

// A tool tape records what an in-process tool answered (a shell, the file
// system, an SDK call) next to aimock's model fixtures, and replays it in call
// order without running the tool. These tests drive a small agent loop over
// the real HTTP path: the model answers come from aimock (recorded from a
// fake OpenAI upstream, then replayed), the tool answers come from the tape.

function post(
  url: string,
  body: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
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
    req.write(data);
    req.end();
  });
}

interface ChatCompletion {
  choices: {
    message: {
      content: string | null;
      tool_calls?: { id: string; function: { name: string; arguments: string } }[];
    };
  }[];
}

const TEST_ID = "tool tape > records a side-effecting tool";

let mocks: LLMock[] = [];
let tmpDirs: string[] = [];

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function startMock(llm: LLMock): Promise<string> {
  mocks.push(llm);
  return llm.start();
}

afterEach(async () => {
  for (const llm of mocks) await llm.stop().catch(() => undefined);
  mocks = [];
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
  resetToolTapes();
});

/** A stand-in for the real tool in replay: fails the test if it ever runs. */
function neverRuns<I>(): (input: I) => Promise<string> {
  return async (input: I) => {
    throw new Error(`the real tool ran during replay with ${JSON.stringify(input)}`);
  };
}

/** The model side: a provider that asks for `write_note`, then answers once it has the result. */
async function startUpstream(): Promise<string> {
  const upstream = new LLMock({ port: 0, logLevel: "silent" });
  upstream.onToolResult("call_note_1", { content: "Saved your note." });
  upstream.onMessage("save a note", {
    toolCalls: [
      { id: "call_note_1", name: "write_note", arguments: JSON.stringify({ text: "hello tape" }) },
    ],
  });
  return startMock(upstream);
}

/** One agent turn: ask the model, run the tool it asks for, send the result back. */
async function runAgent(
  baseUrl: string,
  writeNote: (args: { text: string }) => Promise<unknown>,
): Promise<{ toolOutput: unknown; final: string | null }> {
  const headers = { "X-Test-Id": TEST_ID };
  const user = { role: "user", content: "save a note" };
  const first = await post(
    `${baseUrl}/v1/chat/completions`,
    { model: "gpt-4o", messages: [user] },
    headers,
  );
  expect(first.status).toBe(200);
  const call = (JSON.parse(first.body) as ChatCompletion).choices[0].message.tool_calls![0];
  const toolOutput = await writeNote(JSON.parse(call.function.arguments) as { text: string });
  const second = await post(
    `${baseUrl}/v1/chat/completions`,
    {
      model: "gpt-4o",
      messages: [
        user,
        { role: "assistant", content: null, tool_calls: [{ ...call, type: "function" }] },
        { role: "tool", tool_call_id: call.id, content: JSON.stringify(toolOutput) },
      ],
    },
    headers,
  );
  expect(second.status).toBe(200);
  return {
    toolOutput,
    final: (JSON.parse(second.body) as ChatCompletion).choices[0].message.content,
  };
}

describe("tool tapes: record and replay an in-process tool beside the model fixtures", () => {
  it("replays the tool's recorded answers without running it, next to replayed model answers", async () => {
    const fixturePath = tmp("aimock-tooltape-fixtures-");
    const sandbox = tmp("aimock-tooltape-sandbox-");
    let realCalls = 0;
    // A real side-effecting tool: writes a file, then reads it back.
    const writeNote = async (args: { text: string }) => {
      realCalls += 1;
      const file = path.join(sandbox, `note-${realCalls}.txt`);
      fs.writeFileSync(file, args.text.toUpperCase());
      return { file: path.basename(file), contents: fs.readFileSync(file, "utf-8") };
    };

    // Record: model answers from the upstream, tool answers from the real tool.
    const upstreamUrl = await startUpstream();
    const recorder = new LLMock({ port: 0, logLevel: "silent" });
    recorder.enableRecording({ providers: { openai: upstreamUrl }, fixturePath });
    const recorderUrl = await startMock(recorder);
    const recorded = await runAgent(
      recorderUrl,
      recorder.tapeTool("write_note", writeNote, { testId: TEST_ID }),
    );
    expect(recorded).toEqual({
      toolOutput: { file: "note-1.txt", contents: "HELLO TAPE" },
      final: "Saved your note.",
    });
    expect(realCalls).toBe(1);

    // The tape sits beside the model fixtures of the same test id.
    const tapeFile = path.join(fixturePath, slugifyTestId(TEST_ID), "tool-tape.json");
    const tape = JSON.parse(fs.readFileSync(tapeFile, "utf-8")) as Record<string, unknown>;
    expect(tape.fixtures).toEqual([]);
    expect(tape.toolTape).toEqual([
      {
        tool: "write_note",
        input: { text: "hello tape" },
        output: { file: "note-1.txt", contents: "HELLO TAPE" },
      },
    ]);

    // Replay: no upstream, and a tool that fails the test if it ever runs.
    for (const llm of mocks) await llm.stop();
    mocks = [];
    const player = new LLMock({ port: 0, logLevel: "silent" });
    player.loadFixtureDir(fixturePath);
    const playerUrl = await startMock(player);
    const replayed = await runAgent(
      playerUrl,
      player.tapeTool(
        "write_note",
        async (): Promise<unknown> => {
          throw new Error("the real tool ran during replay");
        },
        { testId: TEST_ID, fixturePath },
      ),
    );
    expect(replayed).toEqual(recorded);
    expect(realCalls).toBe(1);
    expect(fs.readdirSync(sandbox)).toEqual(["note-1.txt"]);

    // resetMatchCounts (what useAimock runs before each test) rewinds the tape too.
    player.resetMatchCounts(TEST_ID);
    expect(
      await runAgent(
        playerUrl,
        player.tapeTool("write_note", writeNote, { testId: TEST_ID, fixturePath }),
      ),
    ).toEqual(recorded);
    expect(realCalls).toBe(1);
  });

  it("keeps one sequence per run in call-start order, even when calls finish out of order", async () => {
    const fixturePath = tmp("aimock-tooltape-order-");
    const delays: Record<string, number> = { slow: 40, fast: 1 };
    const shell = async (cmd: { command: string }) => {
      await new Promise((r) => setTimeout(r, delays[cmd.command]));
      return `ran ${cmd.command}`;
    };
    const readFile = async (p: string) => `contents of ${p}`;
    const rec = { mode: "record" as const, fixturePath, testId: "order" };
    const recShell = tapeTool("shell", shell, rec);
    const recRead = tapeTool("read_file", readFile, rec);
    const live = await Promise.all([
      recShell({ command: "slow" }),
      recShell({ command: "fast" }),
      recRead("/etc/hosts"),
    ]);

    resetToolTapes();
    const rep = { mode: "replay" as const, fixturePath, testId: "order" };
    const repShell = tapeTool("shell", neverRuns<{ command: string }>(), rep);
    const repRead = tapeTool("read_file", neverRuns<string>(), rep);
    expect(
      await Promise.all([
        repShell({ command: "slow" }),
        repShell({ command: "fast" }),
        repRead("/etc/hosts"),
      ]),
    ).toEqual(live);
  });

  it("fails loudly, naming the recorded and the actual call, when replay diverges", async () => {
    const fixturePath = tmp("aimock-tooltape-mismatch-");
    const rec = { mode: "record" as const, fixturePath, testId: "diverge" };
    const shell = tapeTool("shell", async (cmd: { command: string }) => `ran ${cmd.command}`, rec);
    await shell({ command: "ls -la" });
    const failing = tapeTool(
      "deploy",
      async (input: object): Promise<string> => {
        throw new Error(`permission denied (${JSON.stringify(input)})`);
      },
      rec,
    );
    await expect(failing({})).rejects.toThrow("permission denied");

    let realCalls = 0;
    const real = async (input: unknown): Promise<string> => {
      realCalls += 1;
      return `should not run: ${JSON.stringify(input)}`;
    };
    const rep = { mode: "replay" as const, fixturePath, testId: "diverge" };

    // A different input for the same tool.
    resetToolTapes();
    const changed = tapeTool("shell", real, rep)({ command: "rm -rf /" });
    await expect(changed).rejects.toBeInstanceOf(ToolTapeMismatchError);
    await expect(changed).rejects.toThrow(/ls -la/);
    await expect(changed).rejects.toThrow(/rm -rf \//);
    // The run stays diverged: a later call fails with the same error.
    await expect(tapeTool("deploy", real, rep)({})).rejects.toBeInstanceOf(ToolTapeMismatchError);

    // A different tool at that place in the sequence.
    resetToolTapes();
    const other = tapeTool("read_file", real, rep)({ command: "ls -la" });
    await expect(other).rejects.toBeInstanceOf(ToolTapeMismatchError);
    await expect(other).rejects.toThrow(/shell/);
    await expect(other).rejects.toThrow(/read_file/);

    // The recorded error replays as an error; then the tape runs out.
    resetToolTapes();
    expect(await tapeTool("shell", real, rep)({ command: "ls -la" })).toBe("ran ls -la");
    await expect(tapeTool("deploy", real, rep)({})).rejects.toThrow("permission denied");
    const extra = tapeTool("shell", real, rep)({ command: "whoami" });
    await expect(extra).rejects.toBeInstanceOf(ToolTapeMismatchError);
    await expect(extra).rejects.toThrow(/whoami/);

    // No tape at all.
    const missing = tapeTool("shell", real, { ...rep, testId: "never recorded" })({
      command: "ls",
    });
    await expect(missing).rejects.toBeInstanceOf(ToolTapeMismatchError);
    expect(realCalls).toBe(0);
  });

  it("applies normalize before saving and before comparing", async () => {
    const fixturePath = tmp("aimock-tooltape-normalize-");
    const normalize = (input: { command: string; at: string }) => ({ command: input.command });
    const rec = { mode: "record" as const, fixturePath, testId: "normalize", normalize };
    await tapeTool(
      "shell",
      async (i: { command: string; at: string }) => `ran ${i.command}`,
      rec,
    )({
      command: "date",
      at: "2026-12-11T09:00:00Z",
    });
    const saved = JSON.parse(
      fs.readFileSync(path.join(fixturePath, "normalize", "tool-tape.json"), "utf-8"),
    ) as { toolTape: { input: unknown }[] };
    expect(saved.toolTape[0].input).toEqual({ command: "date" });

    resetToolTapes();
    const rep = { mode: "replay" as const, fixturePath, testId: "normalize", normalize };
    const replayed = await tapeTool(
      "shell",
      neverRuns<{ command: string; at: string }>(),
      rep,
    )({ command: "date", at: "2026-12-12T17:30:00Z" });
    expect(replayed).toBe("ran date");
  });
});
