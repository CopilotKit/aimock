import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import type { Fixture } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";

// Gemini's REST API accepts proto field names in snake_case as well as
// camelCase, and some clients (LiteLLM's Gemini / Vertex transformation, which
// Google ADK's LiteLlm uses) send `function_call` / `function_response`.
// See #658.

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

const fixtures: Fixture[] = [
  {
    match: {
      userMessage: "t1:",
      hasToolResult: true,
      toolResultContains: "partial=14",
      model: "gem",
    },
    response: { content: "ANSWER" },
  },
];

function contents(snake: boolean): unknown[] {
  const call = { name: "crashing_tool", args: { value: 7 } };
  const result = {
    name: "crashing_tool",
    response: { content: [{ type: "text", text: "crash after partial=14" }] },
  };
  return [
    { role: "user", parts: [{ text: "t1: call the tool" }] },
    { role: "model", parts: [snake ? { function_call: call } : { functionCall: call }] },
    {
      role: "user",
      parts: [snake ? { function_response: result } : { functionResponse: result }],
    },
  ];
}

let instance: ServerInstance | null = null;

afterEach(async () => {
  if (instance) {
    await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
    instance = null;
  }
});

describe("Gemini snake_case function_call / function_response parts (#658)", () => {
  for (const [label, snake] of [
    ["snake_case", true],
    ["camelCase (control)", false],
  ] as const) {
    it(`streamGenerateContent matches a tool-result fixture with ${label} parts`, async () => {
      instance = await createServer(fixtures);
      const res = await post(`${instance.url}/v1beta/models/gem:streamGenerateContent?alt=sse`, {
        contents: contents(snake),
      });
      expect(res.status).toBe(200);
      expect(res.body).toContain("ANSWER");
    });

    it(`generateContent matches a tool-result fixture with ${label} parts`, async () => {
      instance = await createServer(fixtures);
      const res = await post(`${instance.url}/v1beta/models/gem:generateContent`, {
        contents: contents(snake),
      });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body).candidates[0].content.parts[0].text).toBe("ANSWER");
    });
  }
});
