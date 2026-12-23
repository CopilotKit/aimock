import { describe, it, expect, afterEach } from "vitest";
import { createServer, type ServerInstance } from "../server.js";
import type { Fixture } from "../types.js";
import { connectWebSocket } from "./ws-test-client.js";

const fixtures: Fixture[] = [{ match: { userMessage: "hello" }, response: { content: "Hi!" } }];

let instance: ServerInstance | null = null;

afterEach(async () => {
  if (instance) {
    await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
    instance = null;
  }
});

async function sendCreate(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  instance = await createServer(fixtures);
  const ws = await connectWebSocket(instance.url, "/v1/responses");
  try {
    ws.send(JSON.stringify({ type: "response.create", model: "gpt-4", ...body }));
    const [raw] = await ws.waitForMessages(1);
    return JSON.parse(raw) as Record<string, unknown>;
  } finally {
    ws.close();
    await ws.waitForClose();
  }
}

// The HTTP /v1/responses handler answers these with 400 invalid_request_error; the
// WebSocket handler used to throw inside conversion and send 500 server_error.
describe("WebSocket /v1/responses request validation", () => {
  it.each([
    ["input is a number", { input: 5 }, "input must be a string or an array"],
    ["input is an object", { input: { role: "user" } }, "input must be a string or an array"],
    ["input has a null item", { input: [null] }, "input[0] must not be null"],
    [
      "message content is a number",
      { input: [{ role: "user", content: 5 }] },
      "input[0].content must be a string or an array",
    ],
    [
      "message content holds only a null part",
      { input: [{ role: "user", content: [null] }] },
      "input[0].content[0] must not be null",
    ],
    [
      "message content has a null part after a text part",
      {
        input: [
          { role: "user", content: "hello" },
          { role: "assistant", content: [{ type: "output_text", text: "Hi!" }, null] },
        ],
      },
      "input[1].content[1] must not be null",
    ],
    [
      "tools is not an array",
      { input: [{ role: "user", content: "hello" }], tools: "nope" },
      "tools must be an array",
    ],
    [
      "tools has a null entry",
      { input: [{ role: "user", content: "hello" }], tools: [null] },
      "tools entries must not be null",
    ],
  ])("answers 400 invalid_request_error when %s", async (_name, body, message) => {
    const frame = await sendCreate(body);
    expect(frame).toMatchObject({
      type: "error",
      status: 400,
      error: { type: "invalid_request_error", message },
    });
  });

  // A compaction request is answered without converting its input.
  it.each(["system", "developer", "user", "assistant"])(
    "still compacts a history whose %s message has a null part, over HTTP and WebSocket",
    async (role) => {
      const input = [{ role, content: [null] }, { type: "compaction_trigger" }];
      expect(await sendCreate({ input })).toMatchObject({ type: "response.created" });
      const res = await fetch(instance!.url + "/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4", input }),
      });
      expect(res.status).toBe(200);
      expect((await res.json()).output).toMatchObject([{ type: "compaction" }]);
    },
  );

  it("journals the rejected request with status 400", async () => {
    await sendCreate({ input: 5 });
    const last = instance!.journal.getAll().at(-1);
    expect(last?.response.status).toBe(400);
  });

  it("still continues a response when input is null, as before", async () => {
    instance = await createServer(fixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");
    try {
      ws.send(
        JSON.stringify({
          type: "response.create",
          model: "gpt-4",
          input: [{ role: "user", content: "hello" }],
        }),
      );
      const first = await ws.waitForMessages(9);
      const completed = JSON.parse(first[first.length - 1]) as {
        type: string;
        response: { id: string };
      };
      expect(completed.type).toBe("response.completed");
      ws.send(
        JSON.stringify({
          type: "response.create",
          model: "gpt-4",
          previous_response_id: completed.response.id,
          input: null,
        }),
      );
      const second = await ws.waitForMessages(18);
      expect(JSON.parse(second[second.length - 1])).toMatchObject({ type: "response.completed" });
    } finally {
      ws.close();
      await ws.waitForClose();
    }
  });

  it("still serves a valid request", async () => {
    instance = await createServer(fixtures);
    const ws = await connectWebSocket(instance.url, "/v1/responses");
    try {
      ws.send(
        JSON.stringify({
          type: "response.create",
          model: "gpt-4",
          input: [{ role: "user", content: "hello" }],
          tools: [],
        }),
      );
      const raw = await ws.waitForMessages(9);
      expect(JSON.parse(raw[raw.length - 1])).toMatchObject({ type: "response.completed" });
    } finally {
      ws.close();
      await ws.waitForClose();
    }
  });
});
