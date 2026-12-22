import OpenAI from "openai-current-sdk";
import type { ChatCompletionMessageParam } from "openai-current-sdk/resources/chat/completions";
import { afterAll, beforeAll, expect, test } from "vitest";
import { LLMock } from "../llmock.js";

const mock = new LLMock({ port: 0, logLevel: "silent", strict: true });
let client: OpenAI;

beforeAll(async () => {
  mock.on({ systemMessage: /^Answer in JSON\.\nUse ISO dates\.$/ }, { content: "Matched" });
  await mock.start();
  client = new OpenAI({ apiKey: "test", baseURL: `${mock.url}/v1`, maxRetries: 0 });
});

afterAll(async () => {
  await mock.stop();
});

const cases: {
  role: "developer" | "system";
  model: string;
  messages: ChatCompletionMessageParam[];
}[] = [
  {
    role: "developer",
    model: "o3-mini",
    messages: [
      { role: "developer", content: "Answer in JSON." },
      {
        role: "developer",
        content: [
          { type: "text", text: "Use ISO " },
          { type: "text", text: "dates." },
        ],
      },
    ],
  },
  {
    role: "system",
    model: "gpt-4o",
    messages: [
      { role: "system", content: "Answer in JSON." },
      { role: "system", content: "Use ISO dates." },
    ],
  },
];

test.each(cases)(
  "systemMessage matches $role instructions sent by the OpenAI SDK",
  async (entry) => {
    const response = await client.chat.completions.create({
      model: entry.model,
      messages: [...entry.messages, { role: "user", content: "When does spring start?" }],
    });
    expect(response.choices[0].message.content).toBe("Matched");
  },
);

test("systemMessage ignores user text when developer instructions are empty or absent", async () => {
  const user: ChatCompletionMessageParam = {
    role: "user",
    content: "Answer in JSON.\nUse ISO dates.",
  };
  for (const messages of [[user], [{ role: "developer" as const, content: "" }, user]]) {
    await expect(
      client.chat.completions.create({ model: "o3-mini", messages }),
    ).rejects.toMatchObject({ status: 503 });
  }
});
