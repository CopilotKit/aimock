/**
 * Gemini thought signatures, served and checked as Google serves and checks them
 * (gemini-thought-signatures.ts; https://ai.google.dev/gemini-api/docs/thought-signatures and
 * https://docs.cloud.google.com/vertex-ai/generative-ai/docs/thought-signatures, read 2026-12-12).
 *
 * Each case runs a real tool turn through the server, on every Gemini wire aimock serves: Google's
 * OpenAI-compatible Chat Completions (directly and behind a gateway prefix), the native
 * generateContent API and Vertex AI, streamed and not. The first request gets a call; the second
 * sends it back with its result. What the call carries decides whether it is answered or refused.
 */
import { describe, it, expect, afterEach } from "vitest";
import type { Fixture } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";

const GEMINI_3 = "gemini-3.8-flash";
const GEMINI_2 = "gemini-2.5-flash";
const QUESTION = "What is the status of order 42?";
const PLACEHOLDERS = ["skip_thought_signature_validator", "context_engineering_is_the_way_to_go"];

const fixtures: Fixture[] = [
  {
    match: { userMessage: "order 42", hasToolResult: false },
    response: {
      toolCalls: [
        { id: "call_1", name: "look_up_order", arguments: '{"order":"42"}' },
        { id: "call_2", name: "look_up_order", arguments: '{"order":"43"}' },
      ],
    },
  },
  {
    match: { userMessage: "order 42", hasToolResult: true },
    response: { content: "Order 42 has shipped." },
  },
  {
    match: { userMessage: "earlier question" },
    response: { content: "Earlier answer." },
  },
];

let server: ServerInstance | undefined;
afterEach(async () => {
  const running = server;
  server = undefined;
  if (running) await new Promise<void>((done) => running.server.close(() => done()));
});

type Json = Record<string, unknown>;

async function post(path: string, body: unknown): Promise<{ status: number; text: string }> {
  const res = await fetch(`${server!.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

function events(text: string): Json[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)) as Json);
}

// ─── Google's OpenAI-compatible Chat Completions ────────────────────────────

interface ChatCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
  extra_content?: { google: { thought_signature: string } };
}

const CHAT_PATHS = ["/v1beta/openai/chat/completions", "/api/model-provider/v1/chat/completions"];

/** The assistant step a client keeps from a reply: whole, or assembled from Google's stream. */
async function chatStep(path: string, model: string, stream: boolean): Promise<Json> {
  const res = await post(path, {
    model,
    stream,
    messages: [{ role: "user", content: QUESTION }],
  });
  expect(res.status).toBe(200);
  if (!stream) {
    const json = JSON.parse(res.text) as { choices: { message: Json }[] };
    return json.choices[0].message;
  }
  const calls: ChatCall[] = [];
  for (const chunk of events(res.text)) {
    const delta = (chunk.choices as { delta: { tool_calls?: ChatCall[] } }[])[0].delta;
    calls.push(...(delta.tool_calls ?? []));
  }
  return { role: "assistant", content: null, tool_calls: calls };
}

function chatThread(step: Json): Json[] {
  const calls = step.tool_calls as ChatCall[];
  return [
    { role: "system", content: "You look orders up." },
    { role: "user", content: QUESTION },
    step,
    ...calls.map((call) => ({
      role: "tool",
      tool_call_id: call.id,
      content: '{"status":"shipped"}',
    })),
  ];
}

function firstChatCall(thread: Json[]): ChatCall {
  return (thread[2].tool_calls as ChatCall[])[0];
}

function expectGoogleChatRefusal(res: { status: number; text: string }): void {
  expect(res.status).toBe(400);
  const body = JSON.parse(res.text) as { error: Json }[];
  expect(Array.isArray(body)).toBe(true);
  expect(body[0].error).toMatchObject({ code: 400, status: "INVALID_ARGUMENT" });
  expect(typeof body[0].error.message).toBe("string");
}

describe.each(CHAT_PATHS)("Gemini 3 on OpenAI-compatible Chat Completions (%s)", (path) => {
  for (const stream of [false, true]) {
    const mode = stream ? "streamed" : "not streamed";

    it(`signs the first call of the step and accepts it back (${mode})`, async () => {
      server = await createServer(fixtures, { port: 0, strict: true });
      const step = await chatStep(path, GEMINI_3, stream);
      const calls = step.tool_calls as ChatCall[];
      expect(calls).toHaveLength(2);
      expect(calls[0].extra_content?.google.thought_signature).toEqual(expect.any(String));
      expect(calls[1].extra_content).toBeUndefined();
      const answer = await post(path, { model: GEMINI_3, stream, messages: chatThread(step) });
      expect(answer.status).toBe(200);
    });

    it(`refuses the step's first call sent back unsigned (${mode})`, async () => {
      server = await createServer(fixtures, { port: 0, strict: true });
      const thread = chatThread(await chatStep(path, GEMINI_3, stream));
      delete firstChatCall(thread).extra_content;
      expectGoogleChatRefusal(await post(path, { model: GEMINI_3, stream, messages: thread }));
    });

    it(`accepts Google's placeholders in place of the signature (${mode})`, async () => {
      server = await createServer(fixtures, { port: 0, strict: true });
      for (const placeholder of PLACEHOLDERS) {
        const thread = chatThread(await chatStep(path, GEMINI_3, stream));
        firstChatCall(thread).extra_content = { google: { thought_signature: placeholder } };
        const res = await post(path, { model: GEMINI_3, stream, messages: thread });
        expect(res.status).toBe(200);
      }
    });

    it(`refuses a signature aimock never issued (${mode})`, async () => {
      server = await createServer(fixtures, { port: 0, strict: true });
      const thread = chatThread(await chatStep(path, GEMINI_3, stream));
      firstChatCall(thread).extra_content = { google: { thought_signature: "Zm9yZ2VkLXNpZw==" } };
      expectGoogleChatRefusal(await post(path, { model: GEMINI_3, stream, messages: thread }));
    });

    it(`does not check an unsigned call in an earlier turn (${mode})`, async () => {
      server = await createServer(fixtures, { port: 0, strict: true });
      const earlier = chatThread(await chatStep(path, GEMINI_3, stream)).slice(1);
      delete (earlier[1].tool_calls as ChatCall[])[0].extra_content;
      const res = await post(path, {
        model: GEMINI_3,
        stream,
        messages: [
          ...earlier,
          { role: "assistant", content: "Shipped." },
          { role: "user", content: "earlier question" },
        ],
      });
      expect(res.status).toBe(200);
    });

    it(`neither issues nor checks a signature for Gemini 2 (${mode})`, async () => {
      server = await createServer(fixtures, { port: 0, strict: true });
      const step = await chatStep(path, GEMINI_2, stream);
      expect((step.tool_calls as ChatCall[])[0].extra_content).toBeUndefined();
      const res = await post(path, { model: GEMINI_2, stream, messages: chatThread(step) });
      expect(res.status).toBe(200);
    });
  }
});

describe("Gemini 3 on OpenAI-compatible Chat Completions: shape and journal", () => {
  it("streams in Google's own shape: whole call, no index, usage on every chunk, stop", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    const res = await post(CHAT_PATHS[0], {
      model: GEMINI_3,
      stream: true,
      messages: [{ role: "user", content: QUESTION }],
    });
    const chunks = events(res.text);
    expect(chunks).toHaveLength(2);
    for (const chunk of chunks) expect(chunk.usage).toBeDefined();
    const first = (chunks[0].choices as { delta: { tool_calls: Json[] } }[])[0].delta;
    expect(first.tool_calls).toHaveLength(2);
    expect(first.tool_calls[0]).not.toHaveProperty("index");
    expect(first.tool_calls[0]).toMatchObject({ function: { arguments: '{"order":"42"}' } });
    const last = (chunks[1].choices as Json[])[0];
    expect(last.finish_reason).toBe("stop");
  });

  it("puts the answer's own signature on the last chunk of a streamed answer in words", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    const res = await post(CHAT_PATHS[0], {
      model: GEMINI_3,
      stream: true,
      messages: [{ role: "user", content: "earlier question" }],
    });
    const chunks = events(res.text);
    expect((chunks[0].choices as { delta: Json }[])[0].delta.content).toBe("Earlier answer.");
    const last = (chunks[1].choices as { delta: Json; finish_reason: string }[])[0];
    expect(last.finish_reason).toBe("stop");
    expect(last.delta.extra_content).toEqual({
      google: { thought_signature: expect.any(String) },
    });
  });

  it("serves and accepts a signature the fixture sets", async () => {
    const recorded = "Q3ZjUUFkSHRpbS9wS3YvYw==";
    const withRecorded: Fixture[] = [
      {
        match: { userMessage: "order 42", hasToolResult: false },
        response: {
          toolCalls: [
            {
              id: "call_1",
              name: "look_up_order",
              arguments: '{"order":"42"}',
              thoughtSignature: recorded,
            },
          ],
        },
      },
      ...fixtures.slice(1),
    ];
    server = await createServer(withRecorded, { port: 0, strict: true });
    const step = await chatStep(CHAT_PATHS[0], GEMINI_3, false);
    expect((step.tool_calls as ChatCall[])[0].extra_content?.google.thought_signature).toBe(
      recorded,
    );
    const res = await post(CHAT_PATHS[0], { model: GEMINI_3, messages: chatThread(step) });
    expect(res.status).toBe(200);
  });

  it("refuses a signature moved onto another function's call", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    const thread = chatThread(await chatStep(CHAT_PATHS[0], GEMINI_3, false));
    firstChatCall(thread).function.name = "cancel_order";
    expectGoogleChatRefusal(await post(CHAT_PATHS[0], { model: GEMINI_3, messages: thread }));
  });

  it("warns and answers an unsigned call when strict is off", async () => {
    server = await createServer(fixtures, { port: 0 });
    const thread = chatThread(await chatStep(CHAT_PATHS[0], GEMINI_3, false));
    delete firstChatCall(thread).extra_content;
    expect((await post(CHAT_PATHS[0], { model: GEMINI_3, messages: thread })).status).toBe(200);
  });

  it("journals the refusal with its status and the call as sent", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    const thread = chatThread(await chatStep(CHAT_PATHS[0], GEMINI_3, false));
    delete firstChatCall(thread).extra_content;
    await post(CHAT_PATHS[0], { model: GEMINI_3, messages: thread });
    const journal = (await (await fetch(`${server.url}/__aimock/journal`)).json()) as {
      response: { status: number };
      requestBody: { messages: Json[] };
    }[];
    const last = journal[journal.length - 1];
    expect(last.response.status).toBe(400);
    expect(last.requestBody.messages[2].tool_calls).toEqual(thread[2].tool_calls);
  });
});

describe("journal requestBody on every chat-style wire, under the journal body cap", () => {
  // `requestBody` is the request as the client sent it, capped like `body` (64 KB by default;
  // `journalBodyCapBytes` raises it, 0 keeps every body whole).
  const big = "x".repeat(70 * 1024);
  const chat = { model: GEMINI_3, messages: [{ role: "user", content: `${QUESTION} ${big}` }] };
  const native = { contents: [{ role: "user", parts: [{ text: `${QUESTION} ${big}` }] }] };
  const routes: [string, string, unknown][] = [
    ["Chat Completions", "/v1/chat/completions", chat],
    ["Google's OpenAI-compatible endpoint", "/v1beta/openai/chat/completions", chat],
    ["OpenRouter", "/api/v1/chat/completions", { ...chat, model: "google/gemini-3.8-flash" }],
    [
      "Azure OpenAI",
      "/openai/deployments/my-deployment/chat/completions?api-version=2024-10-21",
      { messages: chat.messages },
    ],
    ["Gemini API", `/v1beta/models/${GEMINI_3}:generateContent`, native],
    [
      "Vertex AI",
      `/v1/projects/p/locations/us-central1/publishers/google/models/${GEMINI_3}:generateContent`,
      native,
    ],
  ];

  async function journaled(): Promise<{ body: unknown; requestBody: unknown }> {
    const journal = (await (await fetch(`${server!.url}/__aimock/journal`)).json()) as {
      body: unknown;
      requestBody: unknown;
    }[];
    return journal[journal.length - 1];
  }

  it.each(routes)("%s: a request under the cap reads as sent", async (_wire, path, body) => {
    server = await createServer(fixtures, { port: 0, strict: true });
    const small = JSON.parse(JSON.stringify(body).replace(big, "small")) as unknown;
    expect((await post(path, small)).status).toBe(200);
    expect((await journaled()).requestBody).toEqual(small);
  });

  it.each(routes)("%s: a request over 64 KB is the marker by default", async (_w, path, body) => {
    server = await createServer(fixtures, { port: 0, strict: true });
    expect((await post(path, body)).status).toBe(200);
    expect((await journaled()).requestBody).toMatchObject({ __aimock_truncated: true });
  });

  for (const cap of [1024 * 1024, 0]) {
    it.each(routes)(`%s: journalBodyCapBytes ${cap} keeps it whole`, async (_w, path, body) => {
      server = await createServer(fixtures, { port: 0, strict: true, journalBodyCapBytes: cap });
      expect((await post(path, body)).status).toBe(200);
      const entry = await journaled();
      expect(entry.requestBody).toEqual(body);
      expect(entry.body).not.toMatchObject({ __aimock_truncated: true });
    });
  }

  it("a raised cap still truncates a body over it", async () => {
    server = await createServer(fixtures, { port: 0, strict: true, journalBodyCapBytes: 1024 });
    const [, path, body] = routes[0];
    const small = JSON.parse(JSON.stringify(body).replace(big, "y".repeat(2048))) as unknown;
    expect((await post(path, small)).status).toBe(200);
    expect((await journaled()).requestBody).toMatchObject({
      __aimock_truncated: true,
      note: expect.stringContaining("1 KB"),
    });
  });
});

// ─── Native Gemini (generateContent) and Vertex AI ──────────────────────────

interface Part {
  text?: string;
  functionCall?: { name: string; args: Json; id?: string };
  functionResponse?: Json;
  thoughtSignature?: string;
}

const NATIVE = [
  {
    wire: "Gemini API",
    url: (model: string, method: string) =>
      `/v1beta/models/${model}:${method}${method === "streamGenerateContent" ? "?alt=sse" : ""}`,
  },
  {
    wire: "Vertex AI",
    url: (model: string, method: string) =>
      `/v1/projects/p/locations/us-central1/publishers/google/models/${model}:${method}${
        method === "streamGenerateContent" ? "?alt=sse" : ""
      }`,
  },
];

describe.each(NATIVE)("Gemini 3 on the native API ($wire)", ({ url }) => {
  const method = (stream: boolean) => (stream ? "streamGenerateContent" : "generateContent");

  /** The model content a client keeps from a reply: whole, or assembled from the stream. */
  async function nativeStep(model: string, stream: boolean): Promise<Json> {
    const res = await post(url(model, method(stream)), {
      contents: [{ role: "user", parts: [{ text: QUESTION }] }],
    });
    expect(res.status).toBe(200);
    const chunks = stream ? events(res.text) : [JSON.parse(res.text) as Json];
    const parts = chunks.flatMap(
      (chunk) => (chunk.candidates as { content: { parts: Part[] } }[])[0].content.parts as Part[],
    );
    return { role: "model", parts };
  }

  function nativeThread(step: Json): Json[] {
    const calls = (step.parts as Part[]).filter((part) => part.functionCall);
    return [
      { role: "user", parts: [{ text: QUESTION }] },
      step,
      {
        role: "user",
        parts: calls.map((part) => ({
          functionResponse: { name: part.functionCall!.name, response: { status: "shipped" } },
        })),
      },
    ];
  }

  function firstNativeCall(thread: Json[]): Part {
    return (thread[1].parts as Part[]).find((part) => part.functionCall)!;
  }

  function expectGoogleRefusal(res: { status: number; text: string }): void {
    expect(res.status).toBe(400);
    const body = JSON.parse(res.text) as { error: Json };
    expect(body.error).toMatchObject({ code: 400, status: "INVALID_ARGUMENT" });
    expect(typeof body.error.message).toBe("string");
  }

  for (const stream of [false, true]) {
    const mode = stream ? "streamed" : "not streamed";

    it(`signs the first call of the step and accepts it back (${mode})`, async () => {
      server = await createServer(fixtures, { port: 0, strict: true });
      const step = await nativeStep(GEMINI_3, stream);
      const calls = (step.parts as Part[]).filter((part) => part.functionCall);
      expect(calls).toHaveLength(2);
      expect(calls[0].thoughtSignature).toEqual(expect.any(String));
      expect(calls[1].thoughtSignature).toBeUndefined();
      const res = await post(url(GEMINI_3, method(stream)), { contents: nativeThread(step) });
      expect(res.status).toBe(200);
    });

    it(`refuses the step's first call sent back unsigned (${mode})`, async () => {
      server = await createServer(fixtures, { port: 0, strict: true });
      const thread = nativeThread(await nativeStep(GEMINI_3, stream));
      delete firstNativeCall(thread).thoughtSignature;
      expectGoogleRefusal(await post(url(GEMINI_3, method(stream)), { contents: thread }));
    });

    it(`accepts Google's placeholders in place of the signature (${mode})`, async () => {
      server = await createServer(fixtures, { port: 0, strict: true });
      for (const placeholder of PLACEHOLDERS) {
        const thread = nativeThread(await nativeStep(GEMINI_3, stream));
        firstNativeCall(thread).thoughtSignature = placeholder;
        const res = await post(url(GEMINI_3, method(stream)), { contents: thread });
        expect(res.status).toBe(200);
      }
    });

    it(`refuses a signature aimock never issued (${mode})`, async () => {
      server = await createServer(fixtures, { port: 0, strict: true });
      const thread = nativeThread(await nativeStep(GEMINI_3, stream));
      firstNativeCall(thread).thoughtSignature = "Zm9yZ2VkLXNpZw==";
      expectGoogleRefusal(await post(url(GEMINI_3, method(stream)), { contents: thread }));
    });

    it(`does not check an unsigned call in an earlier turn (${mode})`, async () => {
      server = await createServer(fixtures, { port: 0, strict: true });
      const earlier = nativeThread(await nativeStep(GEMINI_3, stream));
      delete firstNativeCall(earlier).thoughtSignature;
      const res = await post(url(GEMINI_3, method(stream)), {
        contents: [
          ...earlier,
          { role: "model", parts: [{ text: "Shipped." }] },
          { role: "user", parts: [{ text: "earlier question" }] },
        ],
      });
      expect(res.status).toBe(200);
    });

    it(`neither issues nor checks a signature for Gemini 2 (${mode})`, async () => {
      server = await createServer(fixtures, { port: 0, strict: true });
      const step = await nativeStep(GEMINI_2, stream);
      expect(firstNativeCall([{}, step]).thoughtSignature).toBeUndefined();
      const res = await post(url(GEMINI_2, method(stream)), { contents: nativeThread(step) });
      expect(res.status).toBe(200);
    });
  }

  it("journals the body as sent, signatures included, and a refusal with its status", async () => {
    server = await createServer(fixtures, { port: 0, strict: true });
    const thread = nativeThread(await nativeStep(GEMINI_3, false));
    const signature = firstNativeCall(thread).thoughtSignature;
    await post(url(GEMINI_3, "generateContent"), { contents: thread });
    delete firstNativeCall(thread).thoughtSignature;
    await post(url(GEMINI_3, "generateContent"), { contents: thread });
    const journal = (await (await fetch(`${server.url}/__aimock/journal`)).json()) as {
      response: { status: number };
      requestBody: { contents: { parts: Part[] }[] };
    }[];
    const [answered, refused] = journal.slice(-2);
    expect(answered.response.status).toBe(200);
    expect(answered.requestBody.contents[1].parts[0].thoughtSignature).toBe(signature);
    expect(refused.response.status).toBe(400);
    expect(refused.requestBody.contents[1].parts[0].thoughtSignature).toBeUndefined();
  });
});
