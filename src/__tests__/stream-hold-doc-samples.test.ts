import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import OpenAI from "openai";
import ts from "typescript";
import { LLMock } from "../llmock.js";
import type { StreamInfo } from "../types.js";

// The two stream hold worked examples in the docs (spec 4.9 and 4.10).
// Each code block is marked `data-hold-sample="<name>"` on its page. The test
// checks the text verbatim, then proves it against a real LLMock:
// - the vitest sample (4.10) is transpiled and its `it` body runs as written,
//   with the real `openai` SDK;
// - the Playwright sample (4.9) is replayed over HTTP with `fetch`, and the
//   app's Stop click is an `AbortController` abort of its LLM request.
//
// The marker is `data-hold-sample`, not `data-sample`: every `data-sample`
// on a docs page must be a case of mcp-fakes-doc-samples.test.ts.

const DOCS_DIR = resolve(import.meta.dirname, "../../docs");

const SAMPLES = {
  "stream-hold-playwright": "control-api",
  "stream-hold-vitest": "streaming-physics",
} as const;
type SampleName = keyof typeof SAMPLES;

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

/** Strip the highlighting spans and decode the entities of one `<code>` body. */
function codeText(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
      if (name.startsWith("#x") || name.startsWith("#X")) {
        return String.fromCodePoint(parseInt(name.slice(2), 16));
      }
      if (name.startsWith("#")) return String.fromCodePoint(parseInt(name.slice(1), 10));
      const ch = ENTITIES[name];
      if (ch === undefined) throw new Error(`unknown entity ${whole} in a docs sample`);
      return ch;
    });
}

/** The text of the code block marked `data-hold-sample="<name>"` on its docs page. */
function docSample(name: SampleName): string {
  const html = readFileSync(join(DOCS_DIR, SAMPLES[name], "index.html"), "utf8");
  const marker = `data-hold-sample="${name}"`;
  const at = html.indexOf(marker);
  expect(at, `${marker} on docs/${SAMPLES[name]}`).toBeGreaterThan(-1);
  expect(html.indexOf(marker, at + 1), `${marker} appears once`).toBe(-1);
  const m = /<pre><code>([\s\S]*?)<\/code><\/pre>/.exec(html.slice(at));
  if (!m) throw new Error(`no <pre><code> after ${marker}`);
  return codeText(m[1]);
}

// Spec 4.9, verbatim.
const PLAYWRIGHT_SAMPLE = `import { test, expect } from "@playwright/test";
const AIMOCK = process.env.AIMOCK_URL!;

test.afterEach(async ({ request }) => {
  await request.post(\`\${AIMOCK}/__aimock/reset\`);
});

test("Stop after the first token settles as stopped", async ({ page, request }) => {
  const testId = test.info().testId;
  const headers = { "X-Test-Id": testId };
  await request.post(\`\${AIMOCK}/__aimock/fixtures\`, {
    headers,
    data: {
      fixtures: [
        {
          match: { userMessage: "write a haiku" },
          response: { content: "Silent server waits / one frame, then another" },
          chunkSize: 10,
          hold: { afterFrames: 2 }, // OpenAI chat: frame 1 = role chunk, frame 2 = first text
        },
      ],
    },
  });

  await page.goto("/chat");
  await page.getByRole("textbox").fill("write a haiku");
  await page.getByRole("button", { name: "Send" }).click();

  const held = await (
    await request.get(\`\${AIMOCK}/__aimock/streams?state=held&waitMs=10000\`, { headers })
  ).json();
  expect(held.streams).toHaveLength(1);
  const id = held.streams[0].id;

  await expect(page.getByTestId("assistant-message")).toContainText("Silent ser");
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(page.getByTestId("run-status")).toHaveText("stopped");

  const ended = await (
    await request.get(\`\${AIMOCK}/__aimock/streams?id=\${id}&state=interrupted&waitMs=5000\`, { headers })
  ).json();
  expect(ended.streams[0].state).toBe("interrupted");
  expect(ended.streams[0].interruptReason).toBe("client aborted");
  expect(ended.streams[0].framesSent).toBe(2);
});`;

// Spec 4.10, verbatim, plus the vitest import.
const VITEST_SAMPLE = `import { it, expect } from "vitest";
import { LLMock } from "@copilotkit/aimock";
import OpenAI from "openai";

it("pauses after the role chunk and steps one frame at a time", async () => {
  const mock = await LLMock.create();
  mock.on({ userMessage: "hi" }, { content: "Hello world!" }, { chunkSize: 6, hold: { afterFrames: 1 } });
  const client = new OpenAI({ baseURL: mock.url + "/v1", apiKey: "x" });

  const seen: string[] = [];
  const consume = (async () => {
    const stream = await client.chat.completions.create({
      model: "gpt-4o", stream: true, messages: [{ role: "user", content: "hi" }],
    });
    for await (const c of stream) seen.push(c.choices[0]?.delta?.content ?? "");
  })();

  const held = await mock.waitForHeld();
  expect(held.framesSent).toBe(1);
  mock.releaseStream(held.id, { frames: 1 });
  const again = await mock.waitForHeld({ id: held.id });
  expect(again.framesSent).toBe(2);
  mock.releaseStream(held.id, { all: true });
  await consume;
  expect(seen.join("")).toBe("Hello world!");
  await mock.stop();
});`;

type TestBody = () => Promise<void>;
type AsyncFn = (...args: unknown[]) => Promise<void>;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...args: string[]
) => AsyncFn;

/**
 * Run a sample file's single `it` body. Its imports are replaced by the local
 * module and the real SDK; the TypeScript is transpiled, not rewritten.
 */
async function runVitestSample(text: string): Promise<void> {
  const body = text
    .replace('import { it, expect } from "vitest";\n', "")
    .replace('import { LLMock } from "@copilotkit/aimock";\n', "")
    .replace('import OpenAI from "openai";\n', "");
  expect(body, "every import was replaced").not.toMatch(/^import /m);
  const js = ts.transpileModule(body, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const bodies: TestBody[] = [];
  const capture = (_name: string, fn: TestBody): void => {
    bodies.push(fn);
  };
  // The sample's own `LLMock.create()`: record each mock so afterEach stops
  // it even when the sample fails before its `mock.stop()`.
  const sampleLLMock = {
    create: async (...args: Parameters<typeof LLMock.create>): Promise<LLMock> => {
      const created = await LLMock.create(...args);
      sampleMocks.push(created);
      return created;
    },
  };
  await new AsyncFunction("LLMock", "OpenAI", "it", "expect", js)(
    sampleLLMock,
    OpenAI,
    capture,
    expect,
  );
  expect(bodies).toHaveLength(1);
  await bodies[0]();
}

let mock: LLMock | undefined;
const sampleMocks: LLMock[] = [];

afterEach(async () => {
  await mock?.stop();
  mock = undefined;
  // A sample that passed has stopped its mock already: that throws "Server not started".
  for (const m of sampleMocks.splice(0)) {
    await m.stop().catch((err: unknown) => {
      if (!(err instanceof Error && err.message === "Server not started")) throw err;
    });
  }
});

describe("docs sample: stream hold with vitest (docs/streaming-physics#stream-hold)", () => {
  it("is spec example 4.10 verbatim", () => {
    expect(docSample("stream-hold-vitest")).toBe(VITEST_SAMPLE);
  });

  it("runs as written against a real LLMock and the openai SDK", async () => {
    await runVitestSample(docSample("stream-hold-vitest"));
  });
});

describe("docs sample: stream hold with Playwright (docs/control-api#streams)", () => {
  it("is spec example 4.9 verbatim", () => {
    expect(docSample("stream-hold-playwright")).toBe(PLAYWRIGHT_SAMPLE);
  });

  it("its HTTP calls hold, list, and end the stream as the sample expects", async () => {
    // The sample's own fixture, read from the page, so a docs edit is tested.
    const text = docSample("stream-hold-playwright");
    const fixture = {
      match: { userMessage: "write a haiku" },
      response: { content: "Silent server waits / one frame, then another" },
      chunkSize: 10,
      hold: { afterFrames: 2 },
    };
    expect(text).toContain('match: { userMessage: "write a haiku" }');
    expect(text).toContain(
      'response: { content: "Silent server waits / one frame, then another" }',
    );
    expect(text).toContain("chunkSize: 10,");
    expect(text).toContain("hold: { afterFrames: 2 },");

    mock = await LLMock.create({ logLevel: "silent" });
    const AIMOCK = mock.url;
    const testId = "Stop after the first token settles as stopped";
    const headers = { "X-Test-Id": testId };

    const add = await fetch(`${AIMOCK}/__aimock/fixtures`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ fixtures: [fixture] }),
    });
    expect(add.status).toBe(200);
    await add.text();

    // The app: an LLM request that carries X-Test-Id and is cancelled on Stop.
    const app = new AbortController();
    let received = "";
    const llm = await fetch(`${AIMOCK}/v1/chat/completions`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o",
        stream: true,
        messages: [{ role: "user", content: "write a haiku" }],
      }),
      signal: app.signal,
    });
    const reader = llm.body!.getReader();
    const decoder = new TextDecoder();
    const reading = (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          received += decoder.decode(value, { stream: true });
        }
      } catch {
        // The abort below ends the read.
      }
    })();

    const held = (await (
      await fetch(`${AIMOCK}/__aimock/streams?state=held&waitMs=10000`, { headers })
    ).json()) as { streams: StreamInfo[] };
    expect(held.streams).toHaveLength(1);
    const id = held.streams[0].id;

    // The first text chunk ("Silent ser") has reached the app; nothing after it.
    for (let i = 0; i < 50 && !received.includes("Silent ser"); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(received).toContain("Silent ser");
    expect(received).not.toContain("ver waits");

    app.abort(); // Stop
    await reading;

    const ended = (await (
      await fetch(`${AIMOCK}/__aimock/streams?id=${id}&state=interrupted&waitMs=5000`, {
        headers,
      })
    ).json()) as { streams: StreamInfo[] };
    expect(ended.streams[0].state).toBe("interrupted");
    expect(ended.streams[0].interruptReason).toBe("client aborted");
    expect(ended.streams[0].framesSent).toBe(2);

    // test.afterEach
    const reset = await fetch(`${AIMOCK}/__aimock/reset`, { method: "POST" });
    expect(reset.status).toBe(200);
    await reset.text();
  });
});
