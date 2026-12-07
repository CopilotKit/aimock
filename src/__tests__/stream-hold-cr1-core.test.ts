import * as http from "node:http";
import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { A2AMock } from "../a2a-mock.js";
import { LLMock } from "../llmock.js";
import { MCPMock } from "../mcp-mock.js";
import { createServer } from "../server.js";
import { sseCodec } from "../sse-writer.js";
import { deliverStream } from "../response/deliver.js";
import { HoldError, StreamHoldRegistry, type HoldRecord } from "../response/hold.js";
import type { DeliveryLifecycle, InterruptCause } from "../response/lifecycle.js";
import type { Fixture, FixtureResponse, JournalEntry } from "../types.js";
import { openStream, settle } from "./stream-hold-support.js";

// CR round 1 (core): the gate's state machine on abort, finish and re-entry,
// the head flush of a held stream with a status, a hold with no registry,
// the control routes' test id rules, waitForHeld after stop, and add-time
// validation of the hold value.

let mock: LLMock | undefined;

afterEach(async () => {
  await mock?.stop().catch(() => {});
  mock = undefined;
});

async function start(): Promise<LLMock> {
  mock = new LLMock({ port: 0 });
  await mock.start();
  return mock;
}

const REPLY: FixtureResponse = { content: "Hello world!", id: "chatcmpl-fixed", created: 1 };
const chatBody = (text: string) => ({
  model: "gpt-4o",
  stream: true,
  messages: [{ role: "user", content: text }],
});

/** A lifecycle the test aborts by hand, the way `createLifecycle` aborts. */
function manualLifecycle(): DeliveryLifecycle & {
  abort(cause: InterruptCause): void;
  abortHold(reason: string): void;
} {
  const controller = new AbortController();
  let cause: InterruptCause | undefined;
  let holdReason: string | undefined;
  const abort = (c: InterruptCause): void => {
    if (controller.signal.aborted) return;
    cause = c;
    controller.abort();
  };
  return {
    signal: controller.signal,
    cause: () => cause,
    reason: () =>
      cause === "hold" ? holdReason : cause === "client" ? "client aborted" : undefined,
    tick: () => {},
    dispose: () => {},
    abortHold: (reason: string) => {
      if (controller.signal.aborted) return;
      holdReason = reason;
      abort("hold");
    },
    abort,
  };
}

function registerHeld(
  registry: StreamHoldRegistry,
  lifecycle: DeliveryLifecycle,
  timeoutMs = 60_000,
): HoldRecord {
  return registry.register({
    surface: "openai-chat",
    testId: "__default__",
    method: "POST",
    path: "/v1/chat/completions",
    hold: { afterFrames: 0, timeoutMs },
    totalFrames: 3,
    preCompletionFrames: 3,
    hasCompletion: true,
    owner: registry,
    lifecycle,
  });
}

/** `promise`'s value, or `"pending"` when it has not settled within `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | "pending"> {
  return Promise.race([promise, settle(ms).then(() => "pending" as const)]);
}

describe("gate: finish() while wait() is pending (finding 1)", () => {
  it("settles the wait with false, removes its abort listener and reports the end of the hold", async () => {
    const registry = new StreamHoldRegistry();
    const lifecycle = manualLifecycle();
    const record = registerHeld(registry, lifecycle);
    const changes: boolean[] = [];
    record.gate.onHeldChange((held) => changes.push(held));

    const wait = record.gate.wait();
    expect(getEventListeners(lifecycle.signal, "abort")).toHaveLength(1);
    record.finish("interrupted", "client aborted");

    expect(await within(wait, 200)).toBe(false);
    expect(getEventListeners(lifecycle.signal, "abort")).toHaveLength(0);
    expect(changes).toEqual([true, false]);
    expect(registry.list()[0]).toMatchObject({ state: "interrupted", heldSince: null });
  });
});

describe("gate: an aborted hold is no longer held (finding 2)", () => {
  for (const [label, abort] of [
    ["hold timeout", (l: ReturnType<typeof manualLifecycle>) => l.abortHold("hold timeout")],
    ["client close", (l: ReturnType<typeof manualLifecycle>) => l.abort("client")],
  ] as const) {
    it(`${label}: release refuses it, it is not listed as held, and listeners see the end`, async () => {
      const registry = new StreamHoldRegistry();
      const lifecycle = manualLifecycle();
      const record = registerHeld(registry, lifecycle);
      const changes: boolean[] = [];
      record.gate.onHeldChange((held) => changes.push(held));
      const wait = record.gate.wait();

      abort(lifecycle);

      // Before the surface tears down (its finish() runs later).
      expect(registry.list({ state: "held" })).toEqual([]);
      expect(changes).toEqual([true, false]);
      let error: unknown;
      try {
        registry.release(record.id, undefined, { all: true });
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(HoldError);
      expect((error as HoldError).code).toBe("finished");
      expect(registry.list()[0]).toMatchObject({
        state: "interrupted",
        heldSince: null,
        interruptReason: lifecycle.reason(),
      });
      expect(await wait).toBe(false);
    });
  }

  it("abortAll followed by a synchronous release refuses the release", async () => {
    const registry = new StreamHoldRegistry();
    const lifecycle = manualLifecycle();
    const record = registerHeld(registry, lifecycle);
    const wait = record.gate.wait();
    registry.abortAll();
    expect(() => registry.release(record.id, undefined, { frames: 1 })).toThrow(HoldError);
    expect(await wait).toBe(false);
  });
});

describe("gate: a second wait() while one is pending (finding 3)", () => {
  it("joins the pending hold: one hold, and both settle on release", async () => {
    const registry = new StreamHoldRegistry();
    const record = registerHeld(registry, manualLifecycle());
    const first = record.gate.wait();
    const second = record.gate.wait();
    expect(registry.list()[0].holdCount).toBe(1);

    registry.release(record.id, undefined, { all: true });
    expect(await within(first, 200)).toBe(true);
    expect(await within(second, 200)).toBe(true);
  });
});

describe("hold timeout and abort go through the required abortHold (finding 4)", () => {
  it("a lifecycle must provide abortHold", () => {
    const controller = new AbortController();
    // @ts-expect-error abortHold is required: without it a hold never times out.
    const lifecycle: DeliveryLifecycle = {
      signal: controller.signal,
      cause: () => undefined,
      reason: () => undefined,
      tick: () => {},
      dispose: () => {},
    };
    expect(lifecycle.signal.aborted).toBe(false);
  });

  it("the hold timeout aborts through abortHold", async () => {
    const registry = new StreamHoldRegistry();
    const lifecycle = manualLifecycle();
    const record = registerHeld(registry, lifecycle, 50);
    expect(await within(record.gate.wait(), 1000)).toBe(false);
    expect(lifecycle.reason()).toBe("hold timeout");
  });
});

describe("a stream held before its first frame sends its head (finding 5)", () => {
  const RAW_EVENTS = ["a", "b"].map((content) => ({
    id: "chatcmpl_raw",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  }));

  it("raw reply with a status: the client gets the status while held, and a timeout journals it", async () => {
    const m = await start();
    m.on(
      { userMessage: "held" },
      { raw: { wire: "openai-chat", status: 201, events: RAW_EVENTS } },
      { hold: { afterFrames: 0, timeoutMs: 400 } },
    );
    const opened = openStream(m.url, "/v1/chat/completions", chatBody("held"));
    const stream = await within(opened, 300);
    expect(stream).not.toBe("pending");
    if (stream === "pending") return;
    expect(stream.status).toBe(201);
    expect(m.streams()[0]).toMatchObject({ state: "held", framesSent: 0 });

    await stream.done;
    await expect.poll(() => m.streams()[0]?.state).toBe("interrupted");
    const entry = m.getRequests().find((e) => e.path === "/v1/chat/completions");
    expect(entry?.response).toMatchObject({
      status: 201,
      interrupted: true,
      interruptReason: "hold timeout",
    });
  });
});

describe("a hold with no stream hold registry bound fails loudly (finding 6)", () => {
  async function serveUnbound(
    hold: unknown,
  ): Promise<{ error: string | undefined; body: string; status: number }> {
    let error: string | undefined;
    const server = http.createServer((_req, res) => {
      const entry: JournalEntry = {
        id: "j1",
        timestamp: 0,
        method: "POST",
        path: "/v1/chat/completions",
        headers: {},
        body: null,
        response: { status: 200, fixture: null },
      };
      // A caller-built fixture: `hold` comes from JavaScript, unchecked.
      const fixture = { match: {}, response: REPLY, hold } as Fixture;
      deliverStream(
        res,
        entry,
        fixture,
        sseCodec<{ a: number }>({ done: true }),
        [{ a: 1 }, { a: 2 }],
        {},
      ).then(
        () => undefined,
        (err: unknown) => {
          error = err instanceof Error ? err.message : String(err);
          if (!res.headersSent) res.writeHead(500);
          res.end();
        },
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`, { method: "POST" });
      return { error, body: await res.text(), status: res.status };
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  }

  it("a valid hold is not streamed unheld", async () => {
    const result = await serveUnbound({ afterFrames: 1 });
    expect(result.status).toBe(500);
    expect(result.body).toBe("");
    expect(result.error).toBe("aimock: fixture has hold, but no stream hold registry is bound");
  });

  it("an invalid hold is still reported as invalid", async () => {
    const result = await serveUnbound({ afterFrames: -1 });
    expect(result.status).toBe(500);
    expect(result.error).toBe("invalid fixture hold: hold.afterFrames must be an integer >= 0");
  });
});

describe("control routes: test id rules (finding 7)", () => {
  it("a blank ?testId= is a 400 on the list and the release routes, like a blank header", async () => {
    const m = await start();
    for (const query of ["?testId=", "?testId=%20"]) {
      const list = await fetch(`${m.url}/__aimock/streams${query}`);
      expect(list.status, query).toBe(400);
      expect(((await list.json()) as { error: string }).error).toBe(
        "Invalid 'testId': the query parameter is present but empty",
      );
      const release = await fetch(`${m.url}/__aimock/streams/stream-x/release${query}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ all: true }),
      });
      expect(release.status, query).toBe(400);
    }
  });

  it("the release route documents its testId query parameter", async () => {
    const m = await start();
    const doc = (await (await fetch(`${m.url}/__aimock/openapi.json`)).json()) as {
      paths: Record<string, Record<string, { parameters?: Array<{ name: string; in: string }> }>>;
    };
    const release = doc.paths["/__aimock/streams/{id}/release"].post;
    expect(release.parameters?.filter((p) => p.in === "query").map((p) => p.name)).toEqual([
      "testId",
    ]);
  });
});

describe("waitForHeld after stop() rejects at once (finding 8)", () => {
  it("LLMock", async () => {
    const m = new LLMock({ port: 0 });
    await m.start();
    await m.stop();
    const started = Date.now();
    await expect(m.waitForHeld({ timeoutMs: 3000 })).rejects.toThrow(
      "waitForHeld: aborted by a reset or shutdown",
    );
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("standalone A2AMock", async () => {
    const a2a = new A2AMock().registerAgent({ name: "agent" });
    await a2a.start();
    await a2a.stop();
    const started = Date.now();
    await expect(a2a.waitForHeld({ timeoutMs: 3000 })).rejects.toThrow(
      "waitForHeld: aborted by a reset or shutdown",
    );
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("standalone MCPMock", async () => {
    const mcp = new MCPMock();
    await mcp.start();
    await mcp.stop();
    const started = Date.now();
    await expect(mcp.waitForHeld({ timeoutMs: 3000 })).rejects.toThrow(
      "waitForHeld: aborted by a reset or shutdown",
    );
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("A2AMock mounted on a stopped LLMock", async () => {
    const m = new LLMock({ port: 0 });
    const a2a = new A2AMock().registerAgent({ name: "agent" });
    m.mount("/a2a", a2a);
    await m.start();
    await m.stop();
    const started = Date.now();
    await expect(a2a.waitForHeld({ timeoutMs: 3000 })).rejects.toThrow(
      "waitForHeld: aborted by a reset or shutdown",
    );
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("a reset does not close the registry: waitForHeld still parks", async () => {
    const m = await start();
    await fetch(`${m.url}/__aimock/reset`, { method: "POST" });
    m.on({ userMessage: "held" }, REPLY, { chunkSize: 4, hold: { afterFrames: 1 } });
    const wait = m.waitForHeld({ timeoutMs: 3000 });
    const stream = await openStream(m.url, "/v1/chat/completions", chatBody("held"));
    const record = await wait;
    m.releaseStream(record.id, { all: true });
    await stream.done;
  });
});

describe("programmatic adds validate the hold value (finding 9)", () => {
  const bad: Array<[string, unknown, string]> = [
    ["afterFrames -1", { afterFrames: -1 }, "hold.afterFrames must be an integer >= 0"],
    ["missing afterFrames", {}, "hold.afterFrames must be an integer >= 0"],
    [
      "timeoutMs 0",
      { afterFrames: 1, timeoutMs: 0 },
      "hold.timeoutMs must be an integer between 1 and 600000",
    ],
  ];
  for (const [label, hold, message] of bad) {
    it(`LLMock.on rejects ${label} at add time`, () => {
      const m = new LLMock();
      expect(() =>
        m.on({ userMessage: "x" }, REPLY, { hold: hold as { afterFrames: number } }),
      ).toThrow(new TypeError(message));
      expect(() =>
        m.addFixture({ match: { userMessage: "x" }, response: REPLY, hold } as Fixture),
      ).toThrow(new TypeError(message));
    });

    it(`createServer rejects ${label} before it starts`, async () => {
      await expect(
        createServer([{ match: { userMessage: "x" }, response: REPLY, hold } as Fixture], {
          port: 0,
        }),
      ).rejects.toThrow(new TypeError(message));
    });
  }

  it("a valid hold is still accepted", () => {
    const m = new LLMock();
    expect(() => m.on({ userMessage: "x" }, REPLY, { hold: { afterFrames: 0 } })).not.toThrow();
  });
});
