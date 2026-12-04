import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import type { Fixture } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";

// Real Gemini ends a function-call turn with finishReason "STOP". There is no
// "FUNCTION_CALL" value in Gemini's FinishReason enum, so the mock must not
// invent one. An explicit fixture `finishReason` still wins.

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

interface Candidate {
  finishReason?: string;
  content?: { parts?: { functionCall?: unknown }[] };
}

function sseChunks(body: string): { candidates: Candidate[] }[] {
  return body
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)));
}

const call = { name: "get_weather", arguments: '{"city":"SF"}' };

const fixtures: Fixture[] = [
  { match: { userMessage: "tool-only" }, response: { toolCalls: [call] } },
  {
    match: { userMessage: "content-and-tool" },
    response: { content: "Checking.", toolCalls: [call] },
  },
  {
    match: { userMessage: "blocks-tool-last" },
    response: {
      content: "Checking.",
      toolCalls: [call],
      blocks: [
        { type: "text", text: "Checking." },
        { type: "toolCall", ...call },
      ],
    },
  },
  {
    match: { userMessage: "override-native" },
    response: { toolCalls: [call], finishReason: "FUNCTION_CALL" },
  },
  {
    match: { userMessage: "override-generic" },
    response: { toolCalls: [call], finishReason: "tool_calls" },
  },
  {
    match: { userMessage: "override-other" },
    response: { content: "Checking.", toolCalls: [call], finishReason: "SAFETY" },
  },
];

const routes = {
  gemini: (model: string, stream: boolean) =>
    `/v1beta/models/${model}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`,
  vertex: (model: string, stream: boolean) =>
    `/v1/projects/p/locations/us-central1/publishers/google/models/${model}:${
      stream ? "streamGenerateContent?alt=sse" : "generateContent"
    }`,
};

let instance: ServerInstance | null = null;

afterEach(async () => {
  if (instance) {
    await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
    instance = null;
  }
});

async function finishReasonFor(
  route: keyof typeof routes,
  stream: boolean,
  userText: string,
): Promise<{ finishReason: string | undefined; hasFunctionCall: boolean }> {
  instance = await createServer(fixtures);
  const res = await post(`${instance.url}${routes[route]("gemini-2.5-flash", stream)}`, {
    contents: [{ role: "user", parts: [{ text: userText }] }],
  });
  expect(res.status).toBe(200);
  const candidates = stream
    ? sseChunks(res.body).map((c) => c.candidates[0])
    : [JSON.parse(res.body).candidates[0] as Candidate];
  return {
    finishReason: candidates[candidates.length - 1].finishReason,
    hasFunctionCall: candidates.some((c) =>
      (c.content?.parts ?? []).some((p) => p.functionCall !== undefined),
    ),
  };
}

describe("Gemini tool-call turns end with finishReason STOP", () => {
  for (const route of ["gemini", "vertex"] as const) {
    for (const stream of [false, true]) {
      const label = `${route} ${stream ? "streamGenerateContent (last chunk)" : "generateContent"}`;

      for (const userText of ["tool-only", "content-and-tool", "blocks-tool-last"]) {
        it(`${label}: ${userText} fixture defaults to STOP`, async () => {
          const got = await finishReasonFor(route, stream, userText);
          expect(got.hasFunctionCall).toBe(true);
          expect(got.finishReason).toBe("STOP");
        });
      }

      // Controls: an explicit fixture finishReason still wins, unchanged.
      it(`${label}: explicit finishReason "FUNCTION_CALL" is kept`, async () => {
        const got = await finishReasonFor(route, stream, "override-native");
        expect(got.finishReason).toBe("FUNCTION_CALL");
      });

      it(`${label}: explicit finishReason "tool_calls" keeps its existing mapping`, async () => {
        const got = await finishReasonFor(route, stream, "override-generic");
        expect(got.finishReason).toBe("FUNCTION_CALL");
      });

      it(`${label}: explicit finishReason "SAFETY" is kept`, async () => {
        const got = await finishReasonFor(route, stream, "override-other");
        expect(got.finishReason).toBe("SAFETY");
      });
    }
  }
});
