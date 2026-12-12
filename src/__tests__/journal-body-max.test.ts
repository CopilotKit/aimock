import { describe, it, expect, afterEach } from "vitest";
import { LLMock } from "../llmock.js";

/**
 * An agent's request (a long system prompt, many tools, a long conversation)
 * often passes 64 KB. A test that reads the request back from the journal to
 * check what the agent sent needs it whole, so the cap is an option.
 */

let mock: LLMock | undefined;
afterEach(async () => {
  await mock?.stop();
  mock = undefined;
});

const bigRequest = {
  model: "gpt-5",
  messages: [
    { role: "system", content: "Rules. ".repeat(30_000) },
    { role: "user", content: "Hello" },
  ],
};

async function send(options: ConstructorParameters<typeof LLMock>[0]) {
  mock = new LLMock({ port: 0, ...options });
  mock.onMessage("Hello", { content: "Hi." });
  await mock.start();
  const res = await fetch(`${mock.url}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(bigRequest),
  });
  expect(res.status).toBe(200);
  await res.text();
  return mock.getRequests()[0].body as unknown as Record<string, unknown>;
}

describe("journalBodyMaxBytes", () => {
  it("keeps a request over 64 KB whole when raised", async () => {
    const body = await send({ journalBodyMaxBytes: 1024 * 1024 });
    expect(body).toMatchObject(bigRequest);
  });

  it("keeps every body whole at 0", async () => {
    const body = await send({ journalBodyMaxBytes: 0 });
    expect(body).toMatchObject(bigRequest);
  });

  it("still truncates at 64 KB by default", async () => {
    const body = await send({});
    expect(body.__aimock_truncated).toBe(true);
  });
});
