import { describe, it, expect, afterEach, vi } from "vitest";
import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Fixture } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";
import { validateFixtures } from "../fixture-loader.js";

// Anthropic's server-side tool search on the Messages wire, as the API serves it:
// https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool
// The answer holds a `server_tool_use` block calling the request's search tool, the
// `tool_search_tool_result` naming the tools it found, then the calls to those tools. The client
// sends both blocks back unchanged and never answers the `srvtoolu_...` id.

/** The doc's "Response format" example content, verbatim. */
const DOC_CONTENT = [
  {
    type: "text",
    text: "I'll search for tools to help with the weather information.",
  },
  {
    type: "server_tool_use",
    id: "srvtoolu_01ABC123",
    name: "tool_search_tool_regex",
    input: {
      pattern: "weather",
      limit: 10,
    },
  },
  {
    type: "tool_search_tool_result",
    tool_use_id: "srvtoolu_01ABC123",
    content: {
      type: "tool_search_tool_search_result",
      tool_references: [{ type: "tool_reference", tool_name: "get_weather" }],
    },
  },
  {
    type: "text",
    text: "I found a weather tool. Let me get the weather for San Francisco.",
  },
  {
    type: "tool_use",
    id: "toolu_01XYZ789",
    name: "get_weather",
    input: { location: "San Francisco", unit: "fahrenheit" },
  },
];

/** The doc's quick-start tools: the regex search tool and two deferred tools. */
const REGEX_TOOLS = [
  { type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" },
  {
    name: "get_weather",
    description: "Get the weather at a specific location",
    input_schema: {
      type: "object",
      properties: {
        location: { type: "string" },
        unit: { type: "string", enum: ["celsius", "fahrenheit"] },
      },
      required: ["location"],
    },
    defer_loading: true,
  },
  {
    name: "search_files",
    description: "Search through files in the workspace",
    input_schema: {
      type: "object",
      properties: { query: { type: "string" }, file_types: { type: "array" } },
      required: ["query"],
    },
    defer_loading: true,
  },
];
const BM25_TOOLS = [
  { type: "tool_search_tool_bm25_20251119", name: "tool_search_tool_bm25" },
  ...REGEX_TOOLS.slice(1),
];
const ASKED = { role: "user", content: "What is the weather in San Francisco?" };

/** The doc's example as a fixture: two text blocks around the search, then the call. */
const docFixture: Fixture = {
  match: { userMessage: "weather in San Francisco" },
  response: {
    blocks: [
      { type: "text", text: "I'll search for tools to help with the weather information." },
      {
        type: "text",
        text: "I found a weather tool. Let me get the weather for San Francisco.",
      },
      {
        type: "toolCall",
        id: "toolu_01XYZ789",
        name: "get_weather",
        arguments: '{"location":"San Francisco","unit":"fahrenheit"}',
      },
    ],
    toolSearches: [
      { query: "weather", found: ["get_weather"], id: "srvtoolu_01ABC123", limit: 10 },
    ],
  },
};

/** A tool-only turn: the search, then the call to what it found. */
const toolOnlyFixture: Fixture = {
  match: { userMessage: "weather in San Francisco" },
  response: {
    toolCalls: [{ id: "toolu_01XYZ789", name: "get_weather", arguments: '{"location":"SF"}' }],
    toolSearches: [{ query: "weather", found: ["get_weather"], id: "srvtoolu_01ABC123" }],
  },
};

function post(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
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
          "anthropic-version": "2023-06-01",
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

/** The `data:` payloads of an SSE body, in order. */
function sseEvents(body: string): Record<string, unknown>[] {
  return body
    .split("\n\n")
    .map((frame) => frame.split("\n").find((line) => line.startsWith("data:")))
    .filter((line): line is string => line !== undefined)
    .map((line) => JSON.parse(line.slice(5).trim()) as Record<string, unknown>);
}

const servers: ServerInstance[] = [];
const rawServers: http.Server[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.server.close(() => r()));
  for (const s of rawServers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function serve(fixtures: Fixture[], options: Record<string, unknown> = {}) {
  const instance = await createServer(fixtures, { port: 0, ...options });
  servers.push(instance);
  return instance;
}

/** Captures aimock's warnings (its logger writes them to console.warn at logLevel "warn"). */
function captureWarnings(): () => string[] {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  return () => warn.mock.calls.map((args) => args.map(String).join(" "));
}

describe("toolSearches on the Messages API", () => {
  it("serves the doc's response format byte for byte", async () => {
    const instance = await serve([docFixture]);
    const res = await post(`${instance.url}/v1/messages`, {
      model: "claude-opus-5-5",
      max_tokens: 2048,
      messages: [ASKED],
      tools: REGEX_TOOLS,
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { content: unknown[]; stop_reason: string };
    expect(JSON.stringify(body.content)).toBe(JSON.stringify(DOC_CONTENT));
    expect(body.stop_reason).toBe("tool_use");
  });

  it("streams the doc's events: server_tool_use with its input as deltas, the result whole", async () => {
    const instance = await serve([docFixture]);
    const res = await post(`${instance.url}/v1/messages`, {
      model: "claude-opus-5-5",
      max_tokens: 2048,
      stream: true,
      messages: [ASKED],
      tools: REGEX_TOOLS,
    });
    expect(res.status).toBe(200);
    const events = sseEvents(res.body);
    const starts = events.filter((e) => e.type === "content_block_start");
    expect(starts.map((e) => (e.content_block as { type: string }).type)).toEqual([
      "text",
      "server_tool_use",
      "tool_search_tool_result",
      "text",
      "tool_use",
    ]);
    // The doc's streaming example, with the start's empty `input` that every streamed
    // tool-use-shaped block opens with (the doc's own example abbreviates it away).
    expect(JSON.stringify(starts[1])).toBe(
      JSON.stringify({
        type: "content_block_start",
        index: 1,
        content_block: {
          type: "server_tool_use",
          id: "srvtoolu_01ABC123",
          name: "tool_search_tool_regex",
          input: {},
        },
      }),
    );
    const searchInput = events
      .filter((e) => e.type === "content_block_delta" && e.index === 1)
      .map((e) => (e.delta as { type: string; partial_json: string }).partial_json)
      .join("");
    expect(searchInput).toBe('{"pattern":"weather","limit":10}');
    expect(JSON.stringify(starts[2])).toBe(
      JSON.stringify({
        type: "content_block_start",
        index: 2,
        content_block: DOC_CONTENT[2],
      }),
    );
    // The result arrives whole: no delta, straight to its stop.
    const afterResult = events[events.indexOf(starts[2]) + 1];
    expect(afterResult).toEqual({ type: "content_block_stop", index: 2 });
    const stop = events.find((e) => e.type === "message_delta") as {
      delta: { stop_reason: string };
    };
    expect(stop.delta.stop_reason).toBe("tool_use");
  });

  it("searches with BM25's `query` when the request declares the BM25 tool", async () => {
    const instance = await serve([toolOnlyFixture]);
    const res = await post(`${instance.url}/v1/messages`, {
      model: "claude-opus-5-5",
      max_tokens: 2048,
      messages: [ASKED],
      tools: BM25_TOOLS,
    });
    const body = JSON.parse(res.body) as { content: Record<string, unknown>[] };
    expect(body.content.map((b) => b.type)).toEqual([
      "server_tool_use",
      "tool_search_tool_result",
      "tool_use",
    ]);
    expect(body.content[0]).toEqual({
      type: "server_tool_use",
      id: "srvtoolu_01ABC123",
      name: "tool_search_tool_bm25",
      input: { query: "weather" },
    });
  });

  it("generates a srvtoolu_ id that the result answers when the fixture gives none", async () => {
    const instance = await serve([
      {
        match: { userMessage: "weather in San Francisco" },
        response: {
          toolCalls: [{ name: "get_weather", arguments: "{}" }],
          toolSearches: [{ query: "weather", found: ["get_weather"] }],
        },
      },
    ]);
    const res = await post(`${instance.url}/v1/messages`, {
      model: "claude-opus-5-5",
      max_tokens: 2048,
      messages: [ASKED],
      tools: REGEX_TOOLS,
    });
    const body = JSON.parse(res.body) as {
      content: { type: string; id?: string; tool_use_id?: string }[];
    };
    expect(body.content[0].id).toMatch(/^srvtoolu_/);
    expect(body.content[1].tool_use_id).toBe(body.content[0].id);
  });

  it("sends no search blocks, and warns, when the request declares no tool search tool", async () => {
    const warnings = captureWarnings();
    const instance = await serve([toolOnlyFixture], { logLevel: "warn" });
    const res = await post(`${instance.url}/v1/messages`, {
      model: "claude-opus-5-5",
      max_tokens: 2048,
      messages: [ASKED],
      tools: [{ ...REGEX_TOOLS[1], defer_loading: undefined }],
    });
    const body = JSON.parse(res.body) as { content: { type: string }[] };
    expect(body.content.map((b) => b.type)).toEqual(["tool_use"]);
    expect(warnings().some((line) => line.includes("toolSearches"))).toBe(true);
  });

  it("matches the next turn with the search blocks passed back, and offers the found tool", async () => {
    const instance = await serve([
      // Only a request whose model can call get_weather (surfaced by the search) and that
      // carries its result matches this.
      {
        match: { toolName: "get_weather", toolCallId: "toolu_01XYZ789" },
        response: { content: "It is 68°F in San Francisco." },
      },
    ]);
    for (const strict of ["true", "false"]) {
      const res = await post(
        `${instance.url}/v1/messages`,
        {
          model: "claude-opus-5-5",
          max_tokens: 2048,
          messages: [
            ASKED,
            { role: "assistant", content: DOC_CONTENT },
            {
              role: "user",
              content: [
                { type: "tool_result", tool_use_id: "toolu_01XYZ789", content: "68°F, sunny" },
              ],
            },
          ],
          tools: REGEX_TOOLS,
        },
        { "x-aimock-strict": strict },
      );
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as { content: { type: string; text: string }[] };
      expect(body.content).toEqual([{ type: "text", text: "It is 68°F in San Francisco." }]);
    }
  });

  it("refuses a tool_result for the srvtoolu_ id under strict mode, as the API does", async () => {
    const instance = await serve([{ match: {}, response: { content: "ok" } }]);
    const messages = [
      ASKED,
      { role: "assistant", content: DOC_CONTENT },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_01XYZ789", content: "68°F" },
          { type: "tool_result", tool_use_id: "srvtoolu_01ABC123", content: "found it" },
        ],
      },
    ];
    const body = { model: "claude-opus-5-5", max_tokens: 2048, messages, tools: REGEX_TOOLS };

    const strict = await post(`${instance.url}/v1/messages`, body, { "x-aimock-strict": "true" });
    expect(strict.status).toBe(400);
    const error = JSON.parse(strict.body) as {
      type: string;
      error: { type: string; message: string };
    };
    expect(error.type).toBe("error");
    expect(error.error.type).toBe("invalid_request_error");
    expect(error.error.message).toContain("messages.2.content.1");
    expect(error.error.message).toContain("srvtoolu_01ABC123");

    // Strict off: warned, then replayed.
    const lenient = await post(`${instance.url}/v1/messages`, body, { "x-aimock-strict": "false" });
    expect(lenient.status).toBe(200);
  });

  it("serves the search blocks when a misbehavior fault reshapes the answer", async () => {
    const instance = await serve([toolOnlyFixture], { enableMisbehavior: true });
    const res = await post(
      `${instance.url}/v1/messages`,
      { model: "claude-opus-5-5", max_tokens: 2048, messages: [ASKED], tools: REGEX_TOOLS },
      { "x-aimock-misbehavior": "stop-length-mid-tool" },
    );
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { content: { type: string }[] };
    expect(body.content.slice(0, 2).map((b) => b.type)).toEqual([
      "server_tool_use",
      "tool_search_tool_result",
    ]);
  });
});

describe("toolSearches on other wires", () => {
  it("OpenAI Chat Completions ignores them with a warning and serves the tool call", async () => {
    const warnings = captureWarnings();
    const instance = await serve([toolOnlyFixture], { logLevel: "warn" });
    const res = await post(`${instance.url}/v1/chat/completions`, {
      model: "gpt-5",
      messages: [{ role: "user", content: "What is the weather in San Francisco?" }],
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as {
      choices: { message: { tool_calls: { function: { name: string } }[] } }[];
    };
    expect(body.choices[0].message.tool_calls.map((c) => c.function.name)).toEqual(["get_weather"]);
    expect(
      warnings().some((line) => line.includes("toolSearches") && line.includes("openai-chat")),
    ).toBe(true);
  });
});

describe("toolSearches fixture validation", () => {
  it("accepts a well-formed search and rejects malformed ones", () => {
    const ok = validateFixtures([toolOnlyFixture]).filter((r) => r.severity === "error");
    expect(ok).toEqual([]);
    const bad = validateFixtures([
      {
        match: {},
        response: {
          toolCalls: [{ name: "get_weather", arguments: "{}" }],
          toolSearches: [
            { query: "", found: ["get_weather"] },
            { query: "weather", found: "get_weather" },
            { query: "weather", found: [], id: "toolu_1" },
            { query: "weather", found: [], limit: 0 },
          ],
        },
      } as unknown as Fixture,
    ]).filter((r) => r.severity === "error");
    expect(bad.map((r) => r.message)).toEqual([
      "toolSearches[0].query must be a non-empty string",
      "toolSearches[1].found must be an array of tool names",
      'toolSearches[2].id must be a "srvtoolu_..." string',
      "toolSearches[3].limit must be an integer from 1 to 10000",
    ]);
  });
});

describe("recording a tool search from the API", () => {
  /** An upstream answering every request with the doc's blocks (one text block before the search). */
  async function docUpstream(): Promise<string> {
    const content = [DOC_CONTENT[0], DOC_CONTENT[1], DOC_CONTENT[2], DOC_CONTENT[4]];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const request = JSON.parse(Buffer.concat(chunks).toString()) as { stream?: boolean };
        if (!request.stream) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "msg_1",
              type: "message",
              role: "assistant",
              model: "claude-opus-5-5",
              content,
              stop_reason: "tool_use",
              stop_sequence: null,
              usage: { input_tokens: 10, output_tokens: 20 },
            }),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const send = (event: Record<string, unknown>): void => {
          res.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
        };
        send({
          type: "message_start",
          message: { id: "msg_1", type: "message", role: "assistant", content: [] },
        });
        send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        send({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: String(DOC_CONTENT[0].text) },
        });
        send({ type: "content_block_stop", index: 0 });
        send({
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "server_tool_use",
            id: "srvtoolu_01ABC123",
            name: "tool_search_tool_regex",
            input: {},
          },
        });
        for (const part of ['{"pattern":', '"weather","limit":10}']) {
          send({
            type: "content_block_delta",
            index: 1,
            delta: { type: "input_json_delta", partial_json: part },
          });
        }
        send({ type: "content_block_stop", index: 1 });
        send({ type: "content_block_start", index: 2, content_block: DOC_CONTENT[2] });
        send({ type: "content_block_stop", index: 2 });
        send({
          type: "content_block_start",
          index: 3,
          content_block: { type: "tool_use", id: "toolu_01XYZ789", name: "get_weather", input: {} },
        });
        send({
          type: "content_block_delta",
          index: 3,
          delta: {
            type: "input_json_delta",
            partial_json: '{"location":"San Francisco","unit":"fahrenheit"}',
          },
        });
        send({ type: "content_block_stop", index: 3 });
        send({
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
          usage: { output_tokens: 20 },
        });
        send({ type: "message_stop" });
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    rawServers.push(server);
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }

  for (const stream of [false, true]) {
    it(`keeps the search as toolSearches and replays it (${stream ? "streamed" : "JSON"})`, async () => {
      const upstream = await docUpstream();
      const fixturePath = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-tool-search-"));
      tmpDirs.push(fixturePath);
      const recorder = await serve([], {
        record: { providers: { anthropic: upstream }, fixturePath },
      });
      const request = {
        model: "claude-opus-5-5",
        max_tokens: 2048,
        messages: [ASKED],
        tools: REGEX_TOOLS,
        ...(stream ? { stream: true } : {}),
      };
      const recorded = await post(`${recorder.url}/v1/messages`, request);
      expect(recorded.status).toBe(200);

      const files = fs.readdirSync(fixturePath).filter((f) => f.endsWith(".json"));
      expect(files).toHaveLength(1);
      const saved = JSON.parse(fs.readFileSync(path.join(fixturePath, files[0]), "utf-8")) as {
        fixtures: Fixture[];
      };
      expect((saved.fixtures[0].response as { toolSearches?: unknown }).toolSearches).toEqual([
        { query: "weather", found: ["get_weather"], id: "srvtoolu_01ABC123", limit: 10 },
      ]);

      const replay = await serve(saved.fixtures);
      const replayed = await post(`${replay.url}/v1/messages`, { ...request, stream: false });
      const body = JSON.parse(replayed.body) as { content: unknown[] };
      expect(JSON.stringify(body.content)).toBe(
        JSON.stringify([DOC_CONTENT[0], DOC_CONTENT[1], DOC_CONTENT[2], DOC_CONTENT[4]]),
      );
    });
  }
});
