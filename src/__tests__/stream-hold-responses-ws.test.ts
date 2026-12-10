import { afterEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";
import type { FixtureResponse } from "../types.js";
import { connectWebSocket, type WSTestClient } from "./ws-test-client.js";
import { settle } from "./stream-hold-support.js";

// Stream hold on the OpenAI Responses WebSocket: a real LLMock server and the
// repo's raw RFC 6455 test client.

let mock: LLMock | undefined;
const clients: WSTestClient[] = [];

afterEach(async () => {
  for (const ws of clients.splice(0)) ws.destroy();
  await mock?.stop();
  mock = undefined;
});

const REPLY: FixtureResponse = { content: "Hello world!", id: "resp_fixed", model: "gpt-4" };

const create = (text: string) =>
  JSON.stringify({
    type: "response.create",
    model: "gpt-4",
    input: [{ role: "user", content: text }],
  });

/** Item ids and timestamps are minted per turn; everything else must match. */
const normalize = (messages: string[]): string[] =>
  messages.map((m) =>
    m
      .replace(/"(msg|item|rs|fc)[-_][A-Za-z0-9_-]{8,}"/g, '"$1-X"')
      .replace(/"created_at":\d+/g, '"created_at":0'),
  );

/** Open a client that afterEach destroys, even when an assertion fails. */
async function connect(m: LLMock, path: string): Promise<WSTestClient> {
  const ws = await connectWebSocket(m.url, path);
  clients.push(ws);
  return ws;
}

describe("stream hold: OpenAI Responses WS", () => {
  it("exactly 1 counted frame received, nothing more until release", async () => {
    mock = new LLMock({ port: 0 });
    mock.on({ userMessage: "held" }, REPLY, { chunkSize: 4, hold: { afterFrames: 1 } });
    await mock.start();
    const ws = await connect(mock, "/v1/responses?testId=ws-t");
    ws.send(create("held"));
    const held = await mock.waitForHeld({ timeoutMs: 2000 });
    await ws.waitForMessages(1);
    await settle();
    expect(ws.getMessages()).toHaveLength(1);
    expect(held).toMatchObject({ surface: "openai-responses-ws", testId: "ws-t", framesSent: 1 });
    mock.releaseStream(held.id, { all: true });
    ws.close();
  });

  it("holds a turn, releases it, and sends the same events as an unheld turn", async () => {
    mock = new LLMock({ port: 0 });
    mock.on({ userMessage: "held" }, REPLY, { chunkSize: 4, hold: { afterFrames: 2 } });
    mock.on({ userMessage: "plain" }, REPLY, { chunkSize: 4 });
    await mock.start();

    const plainWs = await connect(mock, "/v1/responses");
    plainWs.send(create("plain"));
    const plainEvents: string[] = [];
    // Collect until response.completed.
    for (let n = 1; ; n++) {
      const msgs = await plainWs.waitForMessages(n);
      if (JSON.parse(msgs[n - 1]).type === "response.completed") {
        plainEvents.push(...msgs);
        break;
      }
    }
    plainWs.close();

    const ws = await connect(mock, "/v1/responses");
    ws.send(create("held"));
    const held = await mock.waitForHeld({ timeoutMs: 2000 });
    expect(held.totalFrames).toBe(plainEvents.length);
    await ws.waitForMessages(2);
    await settle();
    expect(ws.getMessages()).toHaveLength(2);

    // Queueing (5.5): a second turn on the same connection waits behind the held one.
    ws.send(create("plain"));
    await settle();
    expect(ws.getMessages()).toHaveLength(2);

    mock.releaseStream(held.id, { frames: 1 });
    const again = await mock.waitForHeld({ id: held.id, timeoutMs: 2000 });
    expect(again.framesSent).toBe(3);
    await ws.waitForMessages(3);
    await settle();
    expect(ws.getMessages()).toHaveLength(3);

    mock.releaseStream(held.id, { all: true });
    const all = await ws.waitForMessages(plainEvents.length * 2);
    expect(normalize(all.slice(0, plainEvents.length))).toEqual(normalize(plainEvents));
    expect(normalize(all.slice(plainEvents.length))).toEqual(normalize(plainEvents));

    const [done] = mock.streams({ id: held.id });
    expect(done.state).toBe("completed");
    expect(done.framesSent).toBe(done.totalFrames);
    ws.close();
  });

  it("holds before response.completed at the clamp", async () => {
    mock = new LLMock({ port: 0 });
    mock.on({ userMessage: "held" }, REPLY, { chunkSize: 4, hold: { afterFrames: 999 } });
    await mock.start();
    const ws = await connect(mock, "/v1/responses");
    ws.send(create("held"));
    const held = await mock.waitForHeld({ timeoutMs: 2000 });
    expect(held.framesSent).toBe(held.totalFrames - 1);
    await ws.waitForMessages(held.framesSent);
    await settle();
    const types = ws.getMessages().map((m) => JSON.parse(m).type);
    expect(types).not.toContain("response.completed");
    mock.releaseStream(held.id, { all: true });
    const all = await ws.waitForMessages(held.totalFrames);
    expect(JSON.parse(all.at(-1) ?? "{}").type).toBe("response.completed");
    ws.close();
  });
});
