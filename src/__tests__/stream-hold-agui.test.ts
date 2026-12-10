import { afterEach, describe, expect, it } from "vitest";
import { AGUIMock } from "../agui-mock.js";
import { buildTextResponse } from "../agui-handler.js";
import type { AGUIEvent, AGUIFixture } from "../agui-types.js";
import { LLMock } from "../llmock.js";
import { startFromConfig, type AimockConfig } from "../config-loader.js";

// AG-UI is excluded from stream hold (spec 3, 4.6). A `hold` key on an
// AG-UI fixture is rejected, never ignored. Any other unknown key keeps
// its existing behaviour: carried and ignored, or dropped, no throw.

const EVENTS: AGUIEvent[] = buildTextResponse("hi there");

function runBody(message: string): string {
  return JSON.stringify({
    threadId: "t",
    runId: "r",
    messages: [{ id: "m1", role: "user", content: message }],
  });
}

async function run(url: string, message: string): Promise<{ status: number; types: string[] }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: runBody(message),
  });
  const body = await res.text();
  const types = body
    .split("\n\n")
    .filter((c) => c.startsWith("data: "))
    .map((c) => (JSON.parse(c.slice(6)) as { type: string }).type);
  return { status: res.status, types };
}

// Builds a fixture with an extra key, the way a JavaScript caller would.
function withKey(key: string, value: unknown): AGUIFixture {
  const fixture: AGUIFixture = { match: { message: "go" }, events: EVENTS, delayMs: 0 };
  return Object.assign(fixture, { [key]: value });
}

function aguiConfig(extra: Record<string, unknown>): AimockConfig {
  return {
    port: 0,
    agui: {
      path: "/agui",
      fixtures: [
        { match: { message: "plain" }, text: "ok", delayMs: 0 },
        Object.assign({ match: { message: "go" }, events: EVENTS, delayMs: 0 }, extra),
      ],
    },
  };
}

let agui: AGUIMock | undefined;
let llm: LLMock | undefined;

afterEach(async () => {
  await agui?.stop().catch(() => undefined);
  await llm?.stop().catch(() => undefined);
  agui = undefined;
  llm = undefined;
});

describe("AG-UI rejects stream hold", () => {
  it("addFixture with hold throws a TypeError", () => {
    const mock = new AGUIMock();
    expect(() => mock.addFixture(withKey("hold", { afterFrames: 1 }))).toThrow(
      new TypeError("hold is not supported on AG-UI fixtures"),
    );
    expect(() => mock.addFixture(withKey("hold", undefined))).toThrow(TypeError);
  });

  it("startFromConfig with agui.fixtures[i].hold throws a TypeError", async () => {
    await expect(startFromConfig(aguiConfig({ hold: { afterFrames: 1 } }))).rejects.toThrow(
      new TypeError("agui.fixtures[1].hold is not supported: AG-UI does not support stream hold"),
    );
  });

  it("addFixture without hold is unchanged and serves the run", async () => {
    agui = new AGUIMock();
    agui.addFixture({ match: { message: "go" }, events: EVENTS, delayMs: 0 });
    const url = await agui.start();
    const { status, types } = await run(url, "go");
    expect(status).toBe(200);
    expect(types).toEqual(EVENTS.map((e) => e.type));
  });

  it("addFixture with another unknown key is carried and ignored, no throw", async () => {
    agui = new AGUIMock();
    expect(() => agui!.addFixture(withKey("holdx", { afterFrames: 1 }))).not.toThrow();
    const url = await agui.start();
    const { status, types } = await run(url, "go");
    expect(status).toBe(200);
    expect(types).toEqual(EVENTS.map((e) => e.type));
  });

  it("config without hold, or with another unknown key, starts and serves", async () => {
    for (const extra of [{}, { holdx: { afterFrames: 1 } }]) {
      const started = await startFromConfig(aguiConfig(extra));
      llm = started.llmock;
      const { status, types } = await run(`${started.url}/agui`, "go");
      expect(status).toBe(200);
      expect(types).toEqual(EVENTS.map((e) => e.type));
      const plain = await run(`${started.url}/agui`, "plain");
      expect(plain.status).toBe(200);
      expect(plain.types).toContain("TEXT_MESSAGE_CONTENT");
      await llm.stop();
      llm = undefined;
    }
  });
});
