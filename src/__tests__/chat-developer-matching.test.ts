import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpenAI from "openai-current-sdk";
import type { ChatCompletionMessageParam } from "openai-current-sdk/resources/chat/completions";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { LLMock } from "../llmock.js";
import type { AimockPolicy, Fixture, FixtureMatch } from "../types.js";

const mock = new LLMock({
  port: 0,
  logLevel: "silent",
  strict: true,
  policy: { developerMessages: "match" },
});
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

describe("policy.developerMessages", () => {
  const user: ChatCompletionMessageParam = { role: "user", content: "hi" };
  const pirate: ChatCompletionMessageParam = { role: "developer", content: "You are a pirate" };
  const tools: ChatCompletionMessageParam = { role: "developer", content: "Use tools" };
  const formal: ChatCompletionMessageParam = { role: "system", content: "Be formal" };
  const fixture = (match: FixtureMatch, content: string): Fixture => ({
    match,
    response: { content },
  });
  const PIRATE = fixture({ systemMessage: "pirate" }, "PIRATE");
  const FORMAL = fixture({ systemMessage: "Be formal" }, "FORMAL");
  const GENERAL = fixture({ userMessage: "hi" }, "GENERAL");

  /** The reply text, or the HTTP status of a request no fixture answered. */
  async function ask(
    options: ConstructorParameters<typeof LLMock>[0],
    fixtures: Fixture[],
    messages: ChatCompletionMessageParam[],
    headers: Record<string, string> = {},
  ): Promise<string | number | null> {
    const server = new LLMock({ port: 0, logLevel: "silent", ...options });
    for (const entry of fixtures) server.addFixture(entry);
    await server.start();
    try {
      const response = await fetch(`${server.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer test", ...headers },
        body: JSON.stringify({ model: "gpt-4o", messages: [...messages, user] }),
      });
      if (!response.ok) return response.status;
      const body: OpenAI.ChatCompletion = await response.json();
      return body.choices[0].message.content;
    } finally {
      await server.stop();
    }
  }

  // `off` is what aimock 1.61.0 answers, so an existing setup keeps its fixture.
  const matching: {
    name: string;
    fixtures: Fixture[];
    messages: ChatCompletionMessageParam[];
    normalize?: boolean;
    off: string | number;
    match: string;
  }[] = [
    {
      name: "developer only, general fallback",
      fixtures: [PIRATE, GENERAL],
      messages: [pirate],
      off: "GENERAL",
      match: "PIRATE",
    },
    {
      name: "system and developer match different fixtures",
      fixtures: [PIRATE, FORMAL, GENERAL],
      messages: [formal, pirate],
      off: "FORMAL",
      match: "PIRATE",
    },
    {
      name: "array matcher split over both roles",
      fixtures: [fixture({ systemMessage: ["formal", "pirate"] }, "BOTH"), GENERAL],
      messages: [formal, pirate],
      off: "GENERAL",
      match: "BOTH",
    },
    {
      name: "exact match under requestTransform",
      fixtures: [FORMAL, GENERAL],
      messages: [formal, tools],
      normalize: true,
      off: "FORMAL",
      match: "GENERAL",
    },
    {
      name: "anchored regex",
      fixtures: [fixture({ systemMessage: /^Be formal$/ }, "REGEX"), GENERAL],
      messages: [formal, tools],
      off: "REGEX",
      match: "GENERAL",
    },
    {
      name: "negative regex",
      fixtures: [fixture({ systemMessage: /^(?!.*pirate)/s }, "REGEX"), GENERAL],
      messages: [formal, pirate],
      off: "REGEX",
      match: "GENERAL",
    },
    {
      name: "developer only, no other fixture",
      fixtures: [PIRATE],
      messages: [pirate],
      off: 404,
      match: "PIRATE",
    },
  ];

  test.each(matching)("$name: default $off, opted in $match", async (entry) => {
    const requestTransform = entry.normalize ? <T>(req: T): T => req : undefined;
    const run = (policy?: AimockPolicy) =>
      ask({ policy, requestTransform }, entry.fixtures, entry.messages);
    expect(await run()).toBe(entry.off);
    expect(await run({ developerMessages: "off" })).toBe(entry.off);
    expect(await run({ developerMessages: "match" })).toBe(entry.match);
  });

  test("strict mode still rejects a developer-only request by default", async () => {
    expect(await ask({ strict: true }, [PIRATE], [pirate])).toBe(503);
  });

  test.each(["proxyOnly", "record"])("%s still reaches the upstream by default", async (mode) => {
    const upstream = new LLMock({ port: 0, logLevel: "silent" });
    upstream.addFixture(fixture({ userMessage: "hi" }, "UPSTREAM"));
    await upstream.start();
    try {
      const record = {
        providers: { openai: upstream.url },
        proxyOnly: mode === "proxyOnly",
        fixturePath: mkdtempSync(join(tmpdir(), "developer-matching-")),
      };
      expect(await ask({ record }, [PIRATE], [pirate])).toBe("UPSTREAM");
      expect(
        await ask({ record, policy: { developerMessages: "match" } }, [PIRATE], [pirate]),
      ).toBe("PIRATE");
      rmSync(record.fixturePath, { recursive: true, force: true });
    } finally {
      await upstream.stop();
    }
  });

  test("the X-AIMock-Policy header overrides the server policy", async () => {
    const fixtures = [PIRATE, GENERAL];
    expect(
      await ask({}, fixtures, [pirate], { "x-aimock-policy": "developerMessages=match" }),
    ).toBe("PIRATE");
    expect(
      await ask({ policy: { developerMessages: "match" } }, fixtures, [pirate], {
        "x-aimock-policy": "developerMessages=off",
      }),
    ).toBe("GENERAL");
  });
});
