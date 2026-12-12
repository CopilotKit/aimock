/**
 * A long session must not hold every request it answered.
 *
 * Each request of an agent's tool loop carries the whole conversation so far,
 * so what a session sends grows with the square of its length. The journal
 * keeps an entry per request (bounded by `maxEntries`, unbounded by default,
 * as WireMock's request journal is), and every copy of the request body an
 * entry keeps is capped at 64 KB. 1.52.0 added `requestBody` (the request as
 * the client sent it) on the Messages and Responses endpoints without that
 * cap, so a 40-step loop of 50,000-character tool results held about 50 MB
 * more than before.
 */
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";

const STEPS = 40;
const FROM_STEP = 10;
const PART_CHARS = 50_000;
const PART = (step: number) =>
  `Part ${step}. `.padEnd(PART_CHARS, "Speaker A: we went through pricing and the rollout plan. ");

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

function held(): number {
  gc();
  gc();
  const memory = process.memoryUsage();
  return memory.heapUsed + memory.external + memory.arrayBuffers;
}

interface Wire {
  name: string;
  path: string;
  /** The request a client sends at `step`: the conversation so far, a tool result per step. */
  body: (step: number) => Record<string, unknown>;
}

const wires: Wire[] = [
  {
    name: "Responses",
    path: "/v1/responses",
    body: (step) => ({
      model: "gpt-5.5",
      tools: [{ type: "function", name: "read_part", parameters: { type: "object" } }],
      input: [
        { role: "user", content: "Read the whole transcript." },
        ...Array.from({ length: step }, (_, i) => [
          {
            type: "function_call",
            call_id: `call_${i + 1}`,
            name: "read_part",
            arguments: JSON.stringify({ part: i + 1 }),
          },
          { type: "function_call_output", call_id: `call_${i + 1}`, output: PART(i + 1) },
        ]).flat(),
      ],
    }),
  },
  {
    name: "Messages",
    path: "/v1/messages",
    body: (step) => ({
      model: "claude-sonnet-4-5",
      max_tokens: 1024,
      tools: [{ name: "read_part", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: "Read the whole transcript." },
        ...Array.from({ length: step }, (_, i) => [
          {
            role: "assistant",
            content: [
              { type: "tool_use", id: `toolu_${i + 1}`, name: "read_part", input: { part: i + 1 } },
            ],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: `toolu_${i + 1}`, content: PART(i + 1) }],
          },
        ]).flat(),
      ],
    }),
  },
];

describe("a long session keeps no more than the journal's capped copies", () => {
  let mock: LLMock | undefined;
  afterEach(async () => {
    await mock?.stop();
    mock = undefined;
  });

  it.each(wires.map((wire) => [wire.name, wire] as const))(
    "%s: 40 growing requests hold less than they sent",
    async (_name, wire) => {
      mock = new LLMock({ port: 0, logLevel: "silent" });
      mock.on({ predicate: () => true }, async () => ({
        toolCalls: [{ name: "read_part", arguments: '{"part":1}' }],
      }));
      const url = await mock.start();
      let before = 0;
      let sent = 0;
      for (let step = 1; step <= STEPS; step++) {
        const body = JSON.stringify(wire.body(step));
        if (step > FROM_STEP) sent += body.length;
        const response = await fetch(`${url}${wire.path}`, {
          method: "POST",
          headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
          body,
        });
        expect(response.status).toBe(200);
        await response.text();
        if (step === FROM_STEP) before = held();
      }
      const grew = held() - before;

      // What the journal keeps of each request is capped: every entry serializes small.
      const entries = mock.getRequests();
      expect(entries).toHaveLength(STEPS);
      const journalBytes = entries.reduce((sum, entry) => sum + JSON.stringify(entry).length, 0);
      console.log(
        JSON.stringify({
          wire: wire.name,
          grewMB: +(grew / 2 ** 20).toFixed(1),
          sentMB: +(sent / 2 ** 20).toFixed(1),
          journalMB: +(journalBytes / 2 ** 20).toFixed(2),
        }),
      );
      expect(journalBytes).toBeLessThan(STEPS * 2 * 64 * 1024);
      const last = entries.at(-1);
      expect(last?.requestBody).toMatchObject({ __aimock_truncated: true });
      // And the process holds less than the session sent, as it did before 1.52.0.
      expect(grew).toBeLessThan(sent);
    },
    60_000,
  );

  it("a request under the cap keeps its requestBody as sent", async () => {
    mock = new LLMock({ port: 0, logLevel: "silent" });
    mock.on({ predicate: () => true }, async () => ({ content: "ok" }));
    const url = await mock.start();
    const body = wires[0].body(1);
    (body.input as unknown[]).splice(1);
    const response = await fetch(`${url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(mock.getLastRequest()?.requestBody).toEqual(body);
  });
});
