import { afterEach, expect, test } from "vitest";
import { LLMock } from "../llmock.js";
import type { Fixture, FixtureResponse } from "../types.js";

// addFixture() takes a Fixture as written. A JavaScript caller (or a cast) can
// still pass tool-call arguments as an object, as fixture files, on() and
// factories allow. Every wire must then serve the arguments as a JSON string.

let mock: LLMock | undefined;

afterEach(async () => {
  await mock?.stop();
  mock = undefined;
});

const args = { city: "Paris" };
const argsJson = JSON.stringify(args);

function fixture(): Fixture {
  return {
    match: {},
    response: {
      toolCalls: [{ id: "call_obj", name: "lookup", arguments: args }],
    } as unknown as FixtureResponse,
  };
}

async function start(f: Fixture): Promise<string> {
  mock = new LLMock({ port: 0, logLevel: "silent" });
  mock.addFixture(f);
  await mock.start();
  return mock.url;
}

async function post(url: string, path: string, body: object): Promise<string> {
  const res = await fetch(`${url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer test" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  console.log(JSON.stringify({ path, status: res.status, body: text.slice(0, 600) }));
  expect(res.status).toBe(200);
  return text;
}

function sseData(text: string): Record<string, unknown>[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

const chatRequest = {
  model: "gpt-4o",
  messages: [{ role: "user", content: "lookup" }],
};

test("OpenAI chat serves object addFixture arguments as a JSON string", async () => {
  const url = await start(fixture());
  const body = JSON.parse(await post(url, "/v1/chat/completions", chatRequest));
  const served = body.choices[0].message.tool_calls[0].function.arguments;
  expect(typeof served).toBe("string");
  expect(served).toBe(argsJson);
});

test("OpenAI chat stream serves object addFixture arguments as a JSON string", async () => {
  const url = await start(fixture());
  const events = sseData(await post(url, "/v1/chat/completions", { ...chatRequest, stream: true }));
  const parts = events.flatMap((event) => {
    const choices = event.choices as { delta?: { tool_calls?: { function?: unknown }[] } }[];
    return (choices[0]?.delta?.tool_calls ?? []).map(
      (tc) => (tc.function as { arguments?: unknown } | undefined)?.arguments,
    );
  });
  expect(parts.every((part) => part === undefined || typeof part === "string")).toBe(true);
  expect(parts.filter((part) => part !== undefined).join("")).toBe(argsJson);
});

test("OpenAI Responses serves object addFixture arguments as a JSON string", async () => {
  const url = await start(fixture());
  const body = JSON.parse(await post(url, "/v1/responses", { model: "gpt-4o", input: "lookup" }));
  const call = (body.output as { type: string; arguments?: unknown }[]).find(
    (item) => item.type === "function_call",
  );
  expect(typeof call?.arguments).toBe("string");
  expect(call?.arguments).toBe(argsJson);
});

test("addFixture leaves the caller's fixture object unchanged", async () => {
  const f = fixture();
  await start(f);
  const response = f.response as unknown as { toolCalls: { arguments: unknown }[] };
  expect(response.toolCalls[0].arguments).toEqual(args);
  expect(mock?.getFixtures()).toHaveLength(1);
});
