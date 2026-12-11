import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import type { ChatCompletionRequest, Fixture } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";

// Gemini's REST API accepts proto field names in snake_case as well as
// camelCase. Snake_case clients (LiteLLM-style, Python REST) send
// `system_instruction`, `tools[].function_declarations` and
// `generation_config`. #662 handled `function_call` / `function_response`
// parts; these are the matching top-level keys. See #658.

function post(url: string, body: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() });
        });
      },
    );
    req.on("error", reject);
    req.write(data);
    req.end();
  });
}

const MODEL = "gemini-2.5-flash";

const routes: Record<string, string> = {
  generateContent: `/v1beta/models/${MODEL}:generateContent`,
  streamGenerateContent: `/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`,
  "Vertex generateContent": `/v1/projects/p/locations/us-central1/publishers/google/models/${MODEL}:generateContent`,
  "Vertex streamGenerateContent": `/v1/projects/p/locations/us-central1/publishers/google/models/${MODEL}:streamGenerateContent?alt=sse`,
};

const weatherParams = {
  type: "object",
  properties: { city: { type: "string" } },
  required: ["city"],
};

const fixtures: Fixture[] = [
  {
    match: { userMessage: "sys-probe", systemMessage: "You are terse" },
    response: { content: "SYSTEM-MATCHED" },
  },
  {
    match: { userMessage: "tool-probe", toolName: "get_weather" },
    response: { content: "TOOL-MATCHED" },
  },
  {
    match: {
      userMessage: "budget-probe",
      predicate: (req: ChatCompletionRequest) => req.max_tokens === 77,
    },
    response: { content: "BUDGET-MATCHED" },
  },
];

let instance: ServerInstance | null = null;

afterEach(async () => {
  if (instance) {
    await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
    instance = null;
  }
});

function user(text: string): unknown[] {
  return [{ role: "user", parts: [{ text }] }];
}

async function send(route: string, body: unknown): Promise<{ status: number; body: string }> {
  instance = await createServer(fixtures);
  return post(`${instance.url}${routes[route]}`, body);
}

function lastBody(): ChatCompletionRequest {
  return instance!.journal.getLast()!.body as ChatCompletionRequest;
}

describe("Gemini snake_case request fields", () => {
  for (const route of Object.keys(routes)) {
    for (const [label, snake] of [
      ["snake_case", true],
      ["camelCase (control)", false],
    ] as const) {
      it(`${route}: ${label} system instruction matches a systemMessage fixture`, async () => {
        const instruction = { parts: [{ text: "You are terse." }] };
        const res = await send(route, {
          contents: user("sys-probe"),
          ...(snake ? { system_instruction: instruction } : { systemInstruction: instruction }),
        });
        expect(res.status).toBe(200);
        expect(res.body).toContain("SYSTEM-MATCHED");
        expect(lastBody().messages[0]).toEqual({ role: "system", content: "You are terse." });
      });

      it(`${route}: ${label} function declarations convert to tools`, async () => {
        const decls = [
          { name: "get_weather", description: "Look up weather", parameters: weatherParams },
          snake
            ? { name: "get_time", parameters_json_schema: weatherParams }
            : { name: "get_time", parametersJsonSchema: weatherParams },
        ];
        const res = await send(route, {
          contents: user("tool-probe"),
          tools: [snake ? { function_declarations: decls } : { functionDeclarations: decls }],
        });
        expect(res.status).toBe(200);
        expect(res.body).toContain("TOOL-MATCHED");
        expect(lastBody().tools).toEqual([
          {
            type: "function",
            function: {
              name: "get_weather",
              description: "Look up weather",
              parameters: weatherParams,
            },
          },
          {
            type: "function",
            function: { name: "get_time", description: undefined, parameters: weatherParams },
          },
        ]);
      });

      it(`${route}: ${label} generation config sets max_tokens and sampling`, async () => {
        const res = await send(route, {
          contents: user("budget-probe"),
          ...(snake
            ? {
                generation_config: {
                  max_output_tokens: 77,
                  temperature: 0.3,
                  top_p: 0.9,
                  top_k: 40,
                },
              }
            : {
                generationConfig: { maxOutputTokens: 77, temperature: 0.3, topP: 0.9, topK: 40 },
              }),
        });
        expect(res.status).toBe(200);
        expect(res.body).toContain("BUDGET-MATCHED");
        expect(lastBody()).toMatchObject({
          max_tokens: 77,
          temperature: 0.3,
          top_p: 0.9,
          top_k: 40,
        });
      });
    }

    it(`${route}: camelCase wins when both spellings are present`, async () => {
      const res = await send(route, {
        contents: user("budget-probe"),
        systemInstruction: { parts: [{ text: "camel system" }] },
        system_instruction: { parts: [{ text: "snake system" }] },
        tools: [
          {
            functionDeclarations: [{ name: "camel_tool" }],
            function_declarations: [{ name: "snake_tool" }],
          },
        ],
        generationConfig: { maxOutputTokens: 77, max_output_tokens: 5 },
        generation_config: { maxOutputTokens: 6 },
      });
      expect(res.status).toBe(200);
      expect(res.body).toContain("BUDGET-MATCHED");
      const body = lastBody();
      expect(body.messages[0]).toEqual({ role: "system", content: "camel system" });
      expect(body.tools?.map((t) => t.function.name)).toEqual(["camel_tool"]);
      expect(body.max_tokens).toBe(77);
    });

    it(`${route}: snake_case keys inside camelCase generationConfig are read`, async () => {
      const res = await send(route, {
        contents: user("budget-probe"),
        generationConfig: { max_output_tokens: 77 },
      });
      expect(res.status).toBe(200);
      expect(res.body).toContain("BUDGET-MATCHED");
    });

    it(`${route}: a wrong-typed system_instruction is rejected with 400, not 500`, async () => {
      const res = await send(route, {
        contents: user("sys-probe"),
        system_instruction: { parts: "not-an-array" },
      });
      expect(res.status).toBe(400);
    });
  }
});

describe("Gemini countTokens snake_case request fields", () => {
  const countPath = `/v1beta/models/${MODEL}:countTokens`;
  const instruction = { parts: [{ text: "You are a very terse weather assistant." }] };
  const decls = [
    { name: "get_weather", description: "Look up weather", parameters: weatherParams },
  ];

  async function count(body: unknown): Promise<number> {
    instance = await createServer([]);
    const res = await post(`${instance.url}${countPath}`, body);
    expect(res.status).toBe(200);
    const total = JSON.parse(res.body).totalTokens as number;
    await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
    instance = null;
    return total;
  }

  it("counts system_instruction and function_declarations like their camelCase forms", async () => {
    const bare = await count({ contents: user("hello") });
    const camel = await count({
      contents: user("hello"),
      systemInstruction: instruction,
      tools: [{ functionDeclarations: decls }],
    });
    const snake = await count({
      contents: user("hello"),
      system_instruction: instruction,
      tools: [{ function_declarations: decls }],
    });
    expect(camel).toBeGreaterThan(bare);
    expect(snake).toBe(camel);
  });

  it("counts a snake_case generate_content_request like generateContentRequest", async () => {
    const inner = {
      contents: user("hello"),
      system_instruction: instruction,
      tools: [{ function_declarations: decls }],
    };
    const camel = await count({ generateContentRequest: inner });
    const snake = await count({ generate_content_request: inner });
    expect(camel).toBeGreaterThan(await count({ contents: user("hello") }));
    expect(snake).toBe(camel);
  });

  it("rejects a wrong-typed system_instruction with 400", async () => {
    instance = await createServer([]);
    const res = await post(`${instance.url}${countPath}`, {
      contents: user("hello"),
      system_instruction: { parts: "not-an-array" },
    });
    expect(res.status).toBe(400);
  });
});
