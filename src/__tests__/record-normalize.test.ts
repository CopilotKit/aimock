import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer, type ServerInstance } from "../server.js";
import { loadFixturesFromDir } from "../fixture-loader.js";

/**
 * A value that changes between a recording and its replay (an app's date and
 * time note in the person's message) must not make the replay miss. VCR-style
 * recorders normalise such fields with one rule applied both when saving and
 * when matching (vcrpy `before_record_request`, Nock `filteringRequestBody`,
 * Polly `matchRequestsBy.body`, WireMock and Hoverfly regex matchers). aimock's
 * `normalize` rules do that declaratively, on every wire, while the provider
 * still receives the request as sent.
 */

const NOTE = (hour: number) =>
  `<date_and_time>Thursday, 11 December 2026, ${hour}:00</date_and_time>`;
const RULE = { pattern: "\\s*<date_and_time>[\\s\\S]*?</date_and_time>" };
const ASK = "Put my dentist appointment on my calendar.";

type Case = {
  name: string;
  provider: "openai" | "anthropic" | "gemini";
  path: string;
  /** A request whose person's message carries `note`. */
  body: (note: string) => object;
  answer: object;
  /** The answer's text, from a replayed body. */
  text: (body: Record<string, unknown>) => string;
};

const CASES: Case[] = [
  {
    name: "OpenAI chat, the note after the words",
    provider: "openai",
    path: "/v1/chat/completions",
    body: (note) => ({
      model: "gpt-5",
      messages: [{ role: "user", content: `${ASK}\n\n${note}` }],
    }),
    answer: {
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 1765400000,
      model: "gpt-5",
      choices: [
        { index: 0, message: { role: "assistant", content: "Booked." }, finish_reason: "stop" },
      ],
    },
    text: (b) => (b.choices as { message: { content: string } }[])[0].message.content,
  },
  {
    name: "Anthropic, the note a part of its own",
    provider: "anthropic",
    path: "/v1/messages",
    body: (note) => ({
      model: "claude-opus-5-5",
      max_tokens: 100,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: ASK },
            { type: "text", text: note },
          ],
        },
      ],
    }),
    answer: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [{ type: "text", text: "Booked." }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 2 },
    },
    text: (b) => (b.content as { text: string }[])[0].text,
  },
  {
    name: "Gemini",
    provider: "gemini",
    path: "/v1beta/models/gemini-2.5-flash:generateContent",
    body: (note) => ({ contents: [{ role: "user", parts: [{ text: `${ASK}\n${note}` }] }] }),
    answer: {
      candidates: [
        { content: { role: "model", parts: [{ text: "Booked." }] }, finishReason: "STOP" },
      ],
    },
    text: (b) =>
      (b.candidates as { content: { parts: { text: string }[] } }[])[0].content.parts[0].text,
  },
  {
    name: "OpenAI Responses",
    provider: "openai",
    path: "/v1/responses",
    body: (note) => ({ model: "gpt-5", input: `${ASK}\n\n${note}` }),
    answer: {
      id: "resp_1",
      object: "response",
      status: "completed",
      model: "gpt-5",
      output: [
        {
          type: "message",
          id: "msg_1",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "Booked.", annotations: [] }],
        },
      ],
    },
    text: (b) => (b.output as { content: { text: string }[] }[])[0].content[0].text,
  },
];

let mock: ServerInstance | undefined;
let upstream: http.Server | undefined;
const dirs: string[] = [];

async function closeMock(): Promise<void> {
  if (mock) await new Promise<void>((resolve) => mock!.server.close(() => resolve()));
  mock = undefined;
}

afterEach(async () => {
  await closeMock();
  if (upstream) await new Promise<void>((resolve) => upstream!.close(() => resolve()));
  upstream = undefined;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("normalize rules keep a volatile value out of record and replay", () => {
  it.each(CASES)("$name", async (c) => {
    const received: string[] = [];
    upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push(Buffer.concat(chunks).toString());
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(c.answer));
      });
    });
    await new Promise<void>((resolve) => upstream!.listen(0, "127.0.0.1", () => resolve()));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const fixturePath = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-normalize-"));
    dirs.push(fixturePath);

    const send = (note: string) =>
      fetch(`${mock!.url}${c.path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer sk-test" },
        body: JSON.stringify(c.body(note)),
      });

    // Recorded at 2 o'clock.
    mock = await createServer([], {
      port: 0,
      normalize: [RULE],
      record: { providers: { [c.provider]: upstreamUrl }, fixturePath },
    });
    const recorded = await send(NOTE(2));
    expect(recorded.status).toBe(200);
    await recorded.text();
    await closeMock();
    // The provider was sent the note: normalising is for matching only.
    expect(received).toHaveLength(1);
    expect(received[0]).toContain(NOTE(2));

    // Replayed at 15 o'clock, strict: the recorded answer, no provider call.
    mock = await createServer(loadFixturesFromDir(fixturePath), {
      port: 0,
      strict: true,
      normalize: [RULE],
    });
    const replayed = await send(NOTE(15));
    expect(replayed.status).toBe(200);
    expect(c.text((await replayed.json()) as Record<string, unknown>)).toBe("Booked.");
    expect(received).toHaveLength(1);
  });

  it("an invalid rule fails at start", async () => {
    await expect(
      createServer([], { port: 0, normalize: [{ pattern: "(unclosed" }] }),
    ).rejects.toThrow(/invalid normalize rule/);
  });
});
