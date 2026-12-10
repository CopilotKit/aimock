/**
 * Golden corpus: A2A streaming and conversation bytes.
 *
 * Pins the normalized status, headers and full SSE / JSON body that a real
 * `A2AMock` writes for `SendStreamingMessage` and `SendMessage` over real
 * HTTP, standalone and mounted on `LLMock`. Captured from aimock v1.49.4
 * (f993ea18), before stream hold, so a no-hold run must stay byte-identical.
 *
 * Cases:
 * - `streaming-task`: several events and a terminal status, `delayMs: 0`.
 * - `streaming-task-no-terminal`: the stream ends without a terminal status.
 * - `streaming-task-after-terminal`: events keep coming after a terminal status.
 * - `conversation-stream`: a conversation turn over `SendStreamingMessage`.
 * - `conversation-send`: a conversation turn over `SendMessage` (JSON).
 * - `mounted-streaming-task`: the streaming task, mounted on `LLMock`.
 */
import { afterAll, beforeAll, describe, it } from "vitest";
import { A2AMock } from "../../a2a-mock.js";
import { LLMock } from "../../llmock.js";
import type { A2AStreamEvent } from "../../a2a-types.js";
import { captureHttp, expectGolden } from "./harness.js";

const SUITE = "a2a";

const TERMINAL_EVENTS: A2AStreamEvent[] = [
  { type: "status", state: "TASK_STATE_WORKING" },
  { type: "artifact", name: "draft", parts: [{ text: "First part." }] },
  {
    type: "artifact",
    name: "draft",
    parts: [{ text: " Second part." }],
    append: true,
    lastChunk: true,
  },
  { type: "artifact", parts: [{ data: { score: 0.5, tags: ["a", "b"] } }] },
  { type: "status", state: "TASK_STATE_COMPLETED" },
];

const NO_TERMINAL_EVENTS: A2AStreamEvent[] = [
  { type: "status", state: "TASK_STATE_WORKING" },
  { type: "artifact", parts: [{ text: "Only part." }] },
];

const AFTER_TERMINAL_EVENTS: A2AStreamEvent[] = [
  { type: "status", state: "TASK_STATE_FAILED" },
  { type: "artifact", parts: [{ text: "Late part." }] },
  { type: "status", state: "TASK_STATE_WORKING" },
];

/** One mock with every pattern the cases use. */
function buildMock(): A2AMock {
  const mock = new A2AMock()
    .registerAgent({ name: "streamer", capabilities: { streaming: true } })
    .registerAgent({ name: "talker" })
    .registerAgent({ name: "chatter" });
  mock.onStreamingTask("streamer", "stream terminal", TERMINAL_EVENTS, 0);
  mock.onStreamingTask("streamer", "stream open", NO_TERMINAL_EVENTS, 0);
  mock.onStreamingTask("streamer", "stream after", AFTER_TERMINAL_EVENTS, 0);
  mock.onConversation("talker", [
    {
      pattern: "talk stream",
      response: {
        state: "TASK_STATE_INPUT_REQUIRED",
        parts: [{ text: "Which city?" }],
        artifacts: [{ name: "question", parts: [{ data: { field: "city" } }] }],
      },
    },
    // A conversation must end in a terminal state; this turn is never sent.
    { pattern: "talk stream end", response: { state: "TASK_STATE_COMPLETED" } },
  ]);
  mock.onConversation("chatter", [
    {
      pattern: "talk send",
      response: {
        state: "TASK_STATE_COMPLETED",
        parts: [{ text: "Done." }],
        artifacts: [{ name: "answer", parts: [{ text: "42" }] }],
      },
    },
  ]);
  return mock;
}

function rpc(method: string, text: string, messageId: string): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "golden",
      method,
      params: { message: { role: "ROLE_USER", messageId, parts: [{ text }] } },
    }),
  };
}

let standalone: A2AMock;
let standaloneUrl: string;
let llm: LLMock;
let mountedUrl: string;

beforeAll(async () => {
  standalone = buildMock();
  standaloneUrl = await standalone.start();
  llm = new LLMock({ port: 0, logLevel: "silent" });
  llm.mount("/a2a", buildMock());
  await llm.start();
  mountedUrl = `${llm.url}/a2a`;
});

afterAll(async () => {
  await standalone.stop();
  await llm.stop();
});

describe("A2A goldens", () => {
  const streamCases: Array<[string, string]> = [
    ["streaming-task", "stream terminal"],
    ["streaming-task-no-terminal", "stream open"],
    ["streaming-task-after-terminal", "stream after"],
    ["conversation-stream", "talk stream"],
  ];
  for (const [name, text] of streamCases) {
    it(name, async () => {
      const got = await captureHttp(standaloneUrl, {
        ...rpc("SendStreamingMessage", text, `user-${name}`),
        frames: "sse",
      });
      expectGolden(SUITE, name, got);
    });
  }

  it("conversation-send", async () => {
    const got = await captureHttp(standaloneUrl, rpc("SendMessage", "talk send", "user-send"));
    expectGolden(SUITE, "conversation-send", got);
  });

  it("mounted-streaming-task", async () => {
    const got = await captureHttp(mountedUrl, {
      ...rpc("SendStreamingMessage", "stream terminal", "user-mounted"),
      frames: "sse",
    });
    expectGolden(SUITE, "mounted-streaming-task", got);
  });
});
