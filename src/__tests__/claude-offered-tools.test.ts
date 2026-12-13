import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import type { Fixture } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";

// A `toolName` fixture answers only a request whose model could call that tool, as the real
// Messages API offers tools: a deferred tool waits for a tool search to surface it, and a
// mid-conversation system message adds or withdraws tools from that point on.
// https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool
// https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages

function post(url: string, body: unknown): Promise<{ status: number; body: string }> {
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
          "anthropic-version": "2023-06-01",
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

const fixtures: Fixture[] = [
  {
    match: { toolName: "get_weather" },
    response: { toolCalls: [{ id: "toolu_weather", name: "get_weather", arguments: "{}" }] },
  },
  { match: {}, response: { content: "No weather tool." } },
];

const WEATHER = {
  name: "get_weather",
  description: "Get the weather for a city.",
  input_schema: { type: "object", properties: { city: { type: "string" } } },
};
const SEARCH = {
  name: "find_tools",
  description: "Find tools.",
  input_schema: { type: "object", properties: { query: { type: "string" } } },
};
const ASKED = { role: "user", content: "What is the weather in Lima?" };
const SEARCHED = {
  role: "assistant",
  content: [{ type: "tool_use", id: "toolu_find", name: "find_tools", input: {} }],
};

let instance: ServerInstance | null = null;

afterEach(async () => {
  if (instance) {
    await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
    instance = null;
  }
});

/** The name of the tool the model called, or null when it answered in words. */
async function called(
  tools: unknown[],
  messages: unknown[],
  path = "/v1/messages",
): Promise<string | null> {
  instance ??= await createServer(fixtures);
  const res = await post(`${instance.url}${path}`, {
    model: "claude-opus-5-5",
    max_tokens: 256,
    tools,
    messages,
  });
  expect(res.status).toBe(200);
  const body = JSON.parse(res.body) as { content: { type: string; name?: string }[] };
  return body.content.find((block) => block.type === "tool_use")?.name ?? null;
}

describe("toolName on the Messages API sees the tools the model is offered", () => {
  it("matches a tool declared up front", async () => {
    expect(await called([SEARCH, WEATHER], [ASKED])).toBe("get_weather");
  });

  it("does not match a deferred tool no search has surfaced", async () => {
    expect(await called([SEARCH, { ...WEATHER, defer_loading: true }], [ASKED])).toBeNull();
  });

  it("matches a deferred tool a client-side search returned as a tool_reference", async () => {
    const found = {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_find",
          content: [{ type: "tool_reference", tool_name: "get_weather" }],
        },
      ],
    };
    expect(
      await called([SEARCH, { ...WEATHER, defer_loading: true }], [ASKED, SEARCHED, found]),
    ).toBe("get_weather");
  });

  it("matches a deferred tool the API's own search surfaced", async () => {
    const searched = {
      role: "assistant",
      content: [
        {
          type: "server_tool_use",
          id: "srvtoolu_1",
          name: "tool_search_tool_regex",
          input: { pattern: "weather" },
        },
        {
          type: "tool_search_tool_result",
          tool_use_id: "srvtoolu_1",
          content: {
            type: "tool_search_tool_search_result",
            tool_references: [{ type: "tool_reference", tool_name: "get_weather" }],
          },
        },
        { type: "text", text: "Found it." },
      ],
    };
    const tools = [
      { type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" },
      { ...WEATHER, defer_loading: true },
    ];
    expect(await called(tools, [ASKED, searched, { role: "user", content: "Go on." }])).toBe(
      "get_weather",
    );
  });

  it("matches a tool a mid-conversation system message adds, by reference or by value", async () => {
    const byReference = {
      role: "system",
      content: [{ type: "tool_addition", tool: { type: "tool_reference", name: "get_weather" } }],
    };
    expect(await called([SEARCH, { ...WEATHER, defer_loading: true }], [ASKED, byReference])).toBe(
      "get_weather",
    );
    const byValue = {
      role: "system",
      content: [
        { type: "text", text: "The following tools just became available." },
        { type: "tool_addition", tool: { type: "tool_definition", definition: WEATHER } },
      ],
    };
    expect(await called([SEARCH], [ASKED, byValue])).toBe("get_weather");
  });

  it("does not match a tool a mid-conversation system message withdrew", async () => {
    const removed = {
      role: "system",
      content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "get_weather" } }],
    };
    expect(await called([SEARCH, WEATHER], [ASKED, removed])).toBeNull();
  });

  it("works it out the same way on Bedrock InvokeModel, which takes the Messages body", async () => {
    const path = "/model/anthropic.claude-opus-5-5/invoke";
    const deferred = [SEARCH, { ...WEATHER, defer_loading: true }];
    expect(await called(deferred, [ASKED], path)).toBeNull();
    const found = {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_find",
          content: [{ type: "tool_reference", tool_name: "get_weather" }],
        },
      ],
    };
    expect(await called(deferred, [ASKED, SEARCHED, found], path)).toBe("get_weather");
  });
});
