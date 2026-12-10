import { afterEach, describe, expect, it } from "vitest";
import { A2AMock } from "../a2a-mock.js";
import { LLMock } from "../llmock.js";
import { startFromConfig, type AimockConfig } from "../config-loader.js";
import type { A2AConversationTurn, A2AStreamEvent } from "../a2a-types.js";
import type { StreamInfo } from "../types.js";
import { openStream, settle, sseData } from "./stream-hold-support.js";

// Stream hold on A2A over real HTTP: a real A2AMock (standalone, or mounted
// on a real LLMock) and a real SSE client that records every byte as it
// arrives. Each case holds a stream, checks what the client has (and has
// not) received, releases it, and compares the bytes with the same reply
// served without a hold.

const EVENTS: A2AStreamEvent[] = [
  { type: "status", state: "TASK_STATE_WORKING" },
  { type: "artifact", name: "draft", parts: [{ text: "First part." }] },
  { type: "artifact", name: "draft", parts: [{ text: " Second." }], append: true },
  { type: "status", state: "TASK_STATE_COMPLETED" },
];

const NO_TERMINAL_EVENTS: A2AStreamEvent[] = [
  { type: "status", state: "TASK_STATE_WORKING" },
  { type: "artifact", parts: [{ text: "Only part." }] },
];

const TURNS: A2AConversationTurn[] = [
  {
    pattern: "talk",
    response: { state: "TASK_STATE_COMPLETED", parts: [{ text: "Done." }] },
  },
];

let a2a: A2AMock | undefined;
let llm: LLMock | undefined;

afterEach(async () => {
  await a2a?.stop().catch(() => {});
  await llm?.stop().catch(() => {});
  a2a = undefined;
  llm = undefined;
});

function rpc(text: string): unknown {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "SendStreamingMessage",
    params: { message: { messageId: "m-1", role: "ROLE_USER", parts: [{ text }] } },
  };
}

/** Ids and timestamps differ per request; everything else must match. */
function normalize(text: string): string {
  return text
    .replace(/"(task|ctx|msg)-[A-Za-z0-9_-]+"/g, '"$1-X"')
    .replace(/"timestamp":"[^"]+"/g, '"timestamp":"T"');
}

async function listStreams(url: string, query = ""): Promise<StreamInfo[]> {
  const res = await fetch(`${url}/__aimock/streams${query}`, {
    signal: AbortSignal.timeout(4000),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { streams: StreamInfo[] };
  return body.streams;
}

async function waitHeld(url: string, query = ""): Promise<StreamInfo> {
  const streams = await listStreams(url, `?state=held&waitMs=3000${query}`);
  expect(streams).toHaveLength(1);
  return streams[0];
}

async function release(url: string, id: string, body: unknown): Promise<number> {
  const res = await fetch(`${url}/__aimock/streams/${id}/release`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  });
  await res.text();
  return res.status;
}

/** Hold after 1 event, step 1 more, then release all; return the held body. */
async function holdStepRelease(
  streamUrl: string,
  controlUrl: string,
): Promise<{ body: string; record: StreamInfo }> {
  const stream = await openStream(streamUrl, "", rpc("go held"));
  const held = await waitHeld(controlUrl);
  expect(held.surface).toBe("a2a");
  expect(held.framesSent).toBe(1);
  expect(held.totalFrames).toBe(EVENTS.length);
  await settle();
  expect(sseData(stream.text())).toHaveLength(1);
  expect(stream.ended()).toBe(false);

  expect(await release(controlUrl, held.id, { frames: 1 })).toBe(200);
  const reheld = await waitHeld(controlUrl);
  expect(reheld.framesSent).toBe(2);
  expect(reheld.holdCount).toBe(2);
  await settle();
  expect(sseData(stream.text())).toHaveLength(2);
  expect(stream.ended()).toBe(false);

  expect(await release(controlUrl, held.id, { all: true })).toBe(200);
  const body = await stream.done;
  expect(stream.ended()).toBe(true);
  const [record] = await listStreams(controlUrl, `?id=${held.id}`);
  return { body, record };
}

describe("A2A stream hold", () => {
  it("standalone: streaming task holds after exactly 1 event and releases", async () => {
    a2a = new A2AMock().registerAgent({ name: "agent" });
    a2a.onStreamingTask("agent", "go held", EVENTS, 0, { hold: { afterFrames: 1 } });
    a2a.onStreamingTask("agent", "go plain", EVENTS, 0);
    const url = await a2a.start();

    const { body, record } = await holdStepRelease(`${url}/`, url);
    expect(record.state).toBe("completed");
    expect(record.framesSent).toBe(EVENTS.length);
    expect(record.journalId).toBeNull(); // standalone: no journal

    const plain = await openStream(`${url}/`, "", rpc("go plain"));
    expect(normalize(body)).toBe(normalize(await plain.done));
    expect(sseData(body)).toHaveLength(EVENTS.length);
  });

  it("mounted on LLMock: held and released through LLMock's /__aimock/streams", async () => {
    const mounted = new A2AMock().registerAgent({ name: "agent" });
    mounted.onStreamingTask("agent", "go held", EVENTS, 0, { hold: { afterFrames: 1 } });
    mounted.onStreamingTask("agent", "go plain", EVENTS, 0);
    llm = new LLMock({ port: 0 });
    llm.mount("/a2a", mounted);
    const url = await llm.start();

    const { body, record } = await holdStepRelease(`${url}/a2a`, url);
    expect(record.state).toBe("completed");
    expect(record.journalId).toMatch(/^req-/);
    expect(mounted.streams()).toHaveLength(1);

    const plain = await openStream(`${url}/a2a`, "", rpc("go plain"));
    expect(normalize(body)).toBe(normalize(await plain.done));
  });

  it("no terminal status: held at the clamp, not ended while held, ends after release", async () => {
    a2a = new A2AMock().registerAgent({ name: "agent" });
    a2a.onStreamingTask("agent", "go held", NO_TERMINAL_EVENTS, 0, {
      hold: { afterFrames: 99 },
    });
    const url = await a2a.start();

    const stream = await openStream(`${url}/`, "", rpc("go held"));
    const held = await waitHeld(url);
    expect(held.framesSent).toBe(NO_TERMINAL_EVENTS.length);
    await settle();
    expect(sseData(stream.text())).toHaveLength(NO_TERMINAL_EVENTS.length);
    expect(stream.ended()).toBe(false);

    expect(await release(url, held.id, { frames: 1 })).toBe(200);
    await stream.done;
    expect(stream.ended()).toBe(true);
    const [record] = await listStreams(url, `?id=${held.id}`);
    expect(record.state).toBe("completed");
    expect(record.holdCount).toBe(1);
  });

  it("conversation stream: held before its one event, released with the same bytes", async () => {
    a2a = new A2AMock().registerAgent({ name: "held" }).registerAgent({ name: "plain" });
    a2a.onConversation("held", [{ ...TURNS[0], pattern: "talk held", hold: { afterFrames: 0 } }]);
    a2a.onConversation("plain", [{ ...TURNS[0], pattern: "talk plain" }]);
    const url = await a2a.start();

    const stream = await openStream(`${url}/`, "", rpc("talk held"));
    const held = await a2a.waitForHeld({ timeoutMs: 3000 });
    expect(held.surface).toBe("a2a");
    expect(held.framesSent).toBe(0);
    await settle();
    expect(stream.text()).toBe("");
    expect(stream.ended()).toBe(false);

    a2a.releaseStream(held.id, { all: true });
    const body = await stream.done;
    expect(stream.ended()).toBe(true);
    expect(a2a.streams({ id: held.id })[0].state).toBe("completed");

    const plain = await openStream(`${url}/`, "", rpc("talk plain"));
    // The history echoes the user's text, which names the agent.
    const echo = (text: string): string => normalize(text).replace(/talk (held|plain)/g, "talk X");
    expect(echo(body)).toBe(echo(await plain.done));
    expect(sseData(body)).toHaveLength(1);
  });

  it("config-mounted: a streamingTasks hold is held and released through LLMock", async () => {
    const config: AimockConfig = {
      port: 0,
      a2a: {
        path: "/a2a",
        agents: [
          {
            name: "agent",
            streamingTasks: [
              { pattern: "go held", events: EVENTS, delayMs: 0, hold: { afterFrames: 1 } },
              { pattern: "go plain", events: EVENTS, delayMs: 0 },
            ],
          },
        ],
      },
    };
    const started = await startFromConfig(config);
    llm = started.llmock;

    const { body, record } = await holdStepRelease(`${started.url}/a2a`, started.url);
    expect(record.state).toBe("completed");
    const plain = await openStream(`${started.url}/a2a`, "", rpc("go plain"));
    expect(normalize(body)).toBe(normalize(await plain.done));
  });

  it("config: hold on messages[] is a TypeError, an invalid hold too", async () => {
    const withHold = (agent: Record<string, unknown>): AimockConfig =>
      ({ port: 0, a2a: { agents: [{ name: "agent", ...agent }] } }) as AimockConfig;
    await expect(
      startFromConfig(withHold({ messages: [{ pattern: "x", hold: { afterFrames: 1 } }] })),
    ).rejects.toThrow(/a2a\.agents\[0\]\.messages\[0\]\.hold is not supported/);
    await expect(
      startFromConfig(withHold({ streamingTasks: [{ pattern: "x", hold: { afterFrames: -1 } }] })),
    ).rejects.toThrow(/a2a\.agents\[0\]\.streamingTasks\[0\]\.hold\.afterFrames/);
  });

  it("SendMessage on a held conversation turn answers JSON-RPC -32000", async () => {
    a2a = new A2AMock().registerAgent({ name: "agent" });
    a2a.onConversation("agent", [{ ...TURNS[0], hold: { afterFrames: 0 } }]);
    const url = await a2a.start();
    const res = await fetch(`${url}/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...(rpc("talk") as object), method: "SendMessage" }),
    });
    const json = (await res.json()) as { error?: { code: number; message: string } };
    expect(json.error).toEqual({
      code: -32000,
      message: "aimock: fixture has hold, but this request is not streamed",
    });
    expect(a2a.streams()).toEqual([]);
  });

  it("a held streaming task reached by SendMessage or a batch answers JSON-RPC -32000", async () => {
    a2a = new A2AMock().registerAgent({ name: "agent" });
    a2a.onStreamingTask("agent", "go held", EVENTS, 0, { hold: { afterFrames: 1 } });
    a2a.onStreamingTask("agent", "go plain", EVENTS, 0);
    const url = await a2a.start();
    const post = async (body: unknown): Promise<unknown> => {
      const res = await fetch(`${url}/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(4000),
      });
      return res.json();
    };
    const holdError = {
      code: -32000,
      message: "aimock: fixture has hold, but this request is not streamed",
    };

    const sent = (await post({ ...(rpc("go held") as object), method: "SendMessage" })) as {
      error?: unknown;
    };
    expect(sent.error).toEqual(holdError);

    const batch = (await post([
      { ...(rpc("go held") as object), id: 1 },
      { ...(rpc("go plain") as object), id: 2 },
    ])) as { id: number; error?: unknown; result?: unknown }[];
    expect(batch.find((r) => r.id === 1)?.error).toEqual(holdError);
    // The unheld message in the same batch is answered as before.
    expect(batch.find((r) => r.id === 2)?.error).toBeUndefined();

    // Without a hold, SendMessage still answers the task.
    const plain = (await post({ ...(rpc("go plain") as object), method: "SendMessage" })) as {
      result?: { task?: unknown };
    };
    expect(plain.result?.task).toBeDefined();
    expect(a2a.streams()).toEqual([]);
  });

  it("mounted: a cut held conversation stream is journaled at the request path", async () => {
    const mounted = new A2AMock().registerAgent({ name: "agent" });
    mounted.onConversation("agent", [
      { ...TURNS[0], pattern: "talk held", hold: { afterFrames: 0, timeoutMs: 50 } },
    ]);
    llm = new LLMock({ port: 0 });
    llm.mount("/a2a", mounted);
    const url = await llm.start();

    const stream = await openStream(`${url}/a2a`, "", rpc("talk held"));
    await stream.done;
    const [record] = await listStreams(url, "?state=interrupted&waitMs=3000");
    expect(record.interruptReason).toBe("hold timeout");
    const res = await fetch(`${url}/__aimock/journal?path=${encodeURIComponent("/a2a")}`);
    const entries = (await res.json()) as {
      id: string;
      path: string;
      response: { interrupted?: boolean };
    }[];
    const entry = entries.find((e) => e.id === record.journalId);
    expect(entry?.path).toBe("/a2a");
    expect(entry?.response.interrupted).toBe(true);
  });

  it("standalone reset() forgets finished records; stop() keeps them, as LLMock does", async () => {
    a2a = new A2AMock().registerAgent({ name: "agent" });
    a2a.onStreamingTask("agent", "go held", EVENTS, 0, { hold: { afterFrames: 1 } });
    const url = await a2a.start();

    const stream = await openStream(`${url}/`, "", rpc("go held"));
    const held = await a2a.waitForHeld({ timeoutMs: 3000 });
    a2a.reset();
    await stream.done;
    await settle();
    expect(a2a.streams()).toEqual([]);
    expect(await listStreams(url)).toEqual([]);
    expect(await release(url, held.id, { all: true })).toBe(404);
    expect(() => a2a!.releaseStream(held.id, { all: true })).toThrow(
      expect.objectContaining({ code: "unknown_stream" }),
    );

    // stop() aborts but keeps the record, as LLMock.stop() does.
    a2a.registerAgent({ name: "agent" });
    a2a.onStreamingTask("agent", "go held", EVENTS, 0, { hold: { afterFrames: 1 } });
    const second = await openStream(`${url}/`, "", rpc("go held"));
    const heldAgain = await a2a.waitForHeld({ timeoutMs: 3000 });
    await a2a.stop();
    await second.done;
    await settle();
    expect(a2a.streams({ id: heldAgain.id })[0]?.state).toBe("interrupted");
  });

  it("mounted reset() does not forget the host's stream records", async () => {
    const mounted = new A2AMock().registerAgent({ name: "agent" });
    mounted.onStreamingTask("agent", "go held", EVENTS, 0, {
      hold: { afterFrames: 1, timeoutMs: 50 },
    });
    llm = new LLMock({ port: 0 });
    llm.mount("/a2a", mounted);
    const url = await llm.start();
    const stream = await openStream(`${url}/a2a`, "", rpc("go held"));
    await stream.done;
    const [record] = await listStreams(url, "?state=interrupted&waitMs=3000");
    mounted.reset();
    expect((await listStreams(url, `?id=${record.id}`))[0]?.state).toBe("interrupted");
  });

  it("a cut held conversation turn is not counted as answered", async () => {
    a2a = new A2AMock().registerAgent({ name: "agent" });
    a2a.onConversation("agent", [
      {
        pattern: "first",
        response: { state: "TASK_STATE_INPUT_REQUIRED", parts: [{ text: "Which one?" }] },
      },
      {
        pattern: "second",
        response: { state: "TASK_STATE_COMPLETED", parts: [{ text: "Done." }] },
        hold: { afterFrames: 0 },
      },
    ]);
    const url = await a2a.start();
    const send = (text: string, messageId: string, taskId?: string): unknown => ({
      jsonrpc: "2.0",
      id: 1,
      method: "SendStreamingMessage",
      params: { message: { messageId, role: "ROLE_USER", parts: [{ text }], taskId } },
    });

    const first = await openStream(`${url}/`, "", send("first", "m-1"));
    const [firstEvent] = sseData(await first.done).map(
      (data) => JSON.parse(data) as { result: { task: { id: string } } },
    );
    const taskId = firstEvent.result.task.id;

    // The client leaves while the second turn is held: it never gets the reply.
    const cut = await openStream(`${url}/`, "", send("second", "m-2", taskId));
    const cutHeld = await a2a.waitForHeld({ timeoutMs: 3000 });
    cut.destroy();
    expect(await cut.done).toBe("");
    await settle();
    expect(a2a.streams({ id: cutHeld.id })[0]?.state).toBe("interrupted");

    // The task is as it was before the cut turn: still waiting for input.
    const got = (await (
      await fetch(`${url}/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "GetTask", params: { id: taskId } }),
      })
    ).json()) as { result: { status: { state: string }; history: unknown[] } };
    expect(got.result.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
    expect(got.result.history).toHaveLength(2);

    // A retry is matched against the same turn, held again, and answered.
    const retry = await openStream(`${url}/`, "", send("second", "m-3", taskId));
    const again = await a2a.waitForHeld({ timeoutMs: 3000 });
    a2a.releaseStream(again.id, { all: true });
    const body = await retry.done;
    const [answer] = sseData(body).map(
      (data) =>
        JSON.parse(data) as { result?: { task: { status: { state: string } } }; error?: unknown },
    );
    expect(body).not.toContain("does not match the next conversation turn");
    expect(answer?.error).toBeUndefined();
    expect(answer?.result?.task.status.state).toBe("TASK_STATE_COMPLETED");
  });

  it("rejects an invalid hold with a TypeError", () => {
    const mock = new A2AMock().registerAgent({ name: "agent" });
    expect(() =>
      mock.onStreamingTask("agent", "x", EVENTS, 0, { hold: { afterFrames: -1 } }),
    ).toThrow(TypeError);
    expect(() =>
      mock.onConversation("agent", [{ ...TURNS[0], hold: { afterFrames: 1.5 } }]),
    ).toThrow(TypeError);
  });
});
