import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACCESS_LOG_PREFIX, FIXTURE_LOG_PREFIX } from "../access-log.js";
import { LLMock } from "../llmock.js";
import { Journal } from "../journal.js";
import { ConcurrencyLimiter } from "../limiter.js";
import { CLIENT_ABORTED } from "../response/lifecycle.js";
import type { MockServerOptions } from "../types.js";
import { connectWebSocket, type WSTestClient } from "./ws-test-client.js";
import { readLiveCase } from "./live-test-support.js";

// The upstream gate on the Live WebSocket route (ws-live.ts startRecording):
// real aimock servers, a real upstream peer, the real wire.

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

const UPSTREAM_CANARY = "sk-canary-UPSTREAM-provider";
const NAMED_CANARY = "sk-canary-INBOUND-NAMED";

/** A provider stand-in that records each upgrade and refuses it with 401. */
async function refusingPeer(): Promise<{
  url: string;
  seen: IncomingHttpHeaders[];
  targets: string[];
}> {
  const seen: IncomingHttpHeaders[] = [];
  const targets: string[] = [];
  const peer = createServer();
  peer.on("upgrade", (req, socket) => {
    seen.push(req.headers);
    targets.push(req.url ?? "");
    socket.end("HTTP/1.1 401 Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  });
  peer.listen(0, "127.0.0.1");
  await once(peer, "listening");
  cleanup.push(
    () =>
      new Promise<void>((resolve, reject) => peer.close((err) => (err ? reject(err) : resolve()))),
  );
  const address = peer.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  return { url: `http://127.0.0.1:${address.port}`, seen, targets };
}

/** A real aimock that answers Live sessions: an admitted session stays open. */
async function liveUpstream(): Promise<string> {
  const upstream = new LLMock();
  upstream.onLive({}, readLiveCase("client").transcript);
  await upstream.start();
  cleanup.push(() => upstream.stop());
  return upstream.url;
}

async function startMock(upstreamUrl: string, auth: MockServerOptions["auth"]): Promise<LLMock> {
  const mock = new LLMock({
    auth,
    logLevel: "warn",
    record: {
      providers: { openai: upstreamUrl },
      providerKeys: { openai: UPSTREAM_CANARY },
      proxyOnly: true,
    },
  });
  await mock.start();
  cleanup.push(() => mock.stop());
  return mock;
}

async function openSession(
  mock: LLMock,
  secret: string,
  headers: Record<string, string> = {},
): Promise<WSTestClient> {
  const ws = await connectWebSocket(mock.url, "/v1/live/sessions", {
    Authorization: `Bearer ${secret}`,
    ...headers,
  });
  cleanup.push(async () => ws.destroy());
  ws.send(JSON.stringify(readLiveCase("client").transcript.entries[0].event));
  return ws;
}

/** One session whose first frame is a refusal: the frame, the close code, the journal. */
async function refusedSession(mock: LLMock, secret: string, headers: Record<string, string> = {}) {
  const ws = await openSession(mock, secret, headers);
  const [frame] = await ws.waitForMessages(1, 2000);
  const close = await ws.waitForCloseFrame(2000);
  return { frame: JSON.parse(frame) as unknown, close };
}

function errorLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((call) => call.map(String).join(" "));
}

describe("Live upstream gate", () => {
  it("an upstream:false key's miss gets the no-upstream answer, never a strict one", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { url, seen } = await refusingPeer();
    const mock = await startMock(url, {
      apiKeys: [],
      keys: [{ id: "partner", secret: "partner-secret", upstream: false }],
    });
    const { frame, close } = await refusedSession(mock, "partner-secret");
    // The same session on a server with no upstream at all.
    const reference = new LLMock({
      auth: { apiKeys: [], keys: [{ id: "plain", secret: "plain-secret" }] },
      logLevel: "warn",
    });
    await reference.start();
    cleanup.push(() => reference.stop());
    const expected = await refusedSession(reference, "plain-secret");
    expect(frame).toEqual(expected.frame);
    expect(frame).toEqual({
      type: "aimock.error",
      error: { category: "fixture-mismatch", message: "No matching Live fixture" },
    });
    expect([close.code, expected.close.code]).toEqual([1008, 1008]);
    expect(seen).toHaveLength(0);
    expect(mock.getRequests()).toEqual(reference.getRequests());
    const lines = errorLines(errors).filter((line) => line.includes("/v1/live/sessions"));
    expect(lines.filter((line) => line.includes("STRICT"))).toEqual([]);
  });

  it("strict mode keeps its own STRICT log line", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { url } = await refusingPeer();
    const mock = new LLMock({
      strict: true,
      logLevel: "warn",
      record: { providers: { openai: url } },
    });
    await mock.start();
    cleanup.push(() => mock.stop());
    const ws = await connectWebSocket(mock.url, "/v1/live/sessions");
    cleanup.push(async () => ws.destroy());
    ws.send(JSON.stringify(readLiveCase("client").transcript.entries[0].event));
    await ws.waitForCloseFrame(2000);
    const lines = errorLines(errors).filter((line) => line.includes("/v1/live/sessions"));
    expect(lines).toEqual(["[aimock] STRICT: No fixture matched for WS /v1/live/sessions"]);
  });

  it("rpm: the second miss gets aimock.error upstream-access + 1008, journaled 429 rpm_limit", async () => {
    // The frozen Date keeps both sessions in one rate window (timers stay real).
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:30.000Z"));
    const { url, seen } = await refusingPeer();
    const mock = await startMock(url, {
      apiKeys: [],
      keys: [{ id: "burst", secret: "burst-secret", rpm: 1 }],
    });
    await refusedSession(mock, "burst-secret");
    const { frame, close } = await refusedSession(mock, "burst-secret");
    expect(frame).toEqual({
      type: "aimock.error",
      error: { category: "upstream-access", message: "Live upstream rate limit exceeded" },
    });
    expect(close.code).toBe(1008);
    expect(seen).toHaveLength(1);
    // The admitted session's refused recording, then the denial.
    const entries = mock.getRequests();
    expect(entries.map((entry) => entry.response.status)).toEqual([502, 429]);
    expect(entries[1].response).toMatchObject({ status: 429, fixture: null, error: "rpm_limit" });
  });

  it("concurrency: a second open session is refused as concurrency, journaled 429 concurrency_limit", async () => {
    const mock = await startMock(await liveUpstream(), {
      apiKeys: [],
      keys: [{ id: "solo", secret: "solo-secret", concurrency: 1 }],
    });
    const first = await openSession(mock, "solo-secret");
    const [started] = await first.waitForMessages(1, 5000);
    expect(JSON.parse(started)).toMatchObject({ type: "session.started" });
    const { frame, close } = await refusedSession(mock, "solo-secret");
    expect(frame).toEqual({
      type: "aimock.error",
      error: { category: "upstream-access", message: "Live upstream concurrency limit exceeded" },
    });
    expect(close.code).toBe(1008);
    const denied = mock.getRequests().find((entry) => entry.response.status !== 200);
    expect(denied?.response).toMatchObject({
      status: 429,
      fixture: null,
      error: "concurrency_limit",
    });
  });

  it.each([
    {
      name: "provider not allowed",
      key: { providers: ["anthropic"] as const },
      status: 403,
      error: "provider_not_allowed",
    },
    {
      name: "model not allowed",
      key: { models: ["gpt-4*"] },
      status: 404,
      error: "model_not_allowed",
    },
  ])("$name: refused with 1008, journaled $status $error", async ({ key, status, error }) => {
    const { url, seen } = await refusingPeer();
    const mock = await startMock(url, {
      apiKeys: [],
      keys: [{ id: "k", secret: "k-secret", ...key }],
    });
    const { frame, close } = await refusedSession(mock, "k-secret");
    expect(frame).toMatchObject({ type: "aimock.error", error: { category: "upstream-access" } });
    expect(close.code).toBe(1008);
    expect(seen).toHaveLength(0);
    const entries = mock.getRequests();
    expect(entries).toHaveLength(1);
    expect(entries[0].response).toMatchObject({ status, fixture: null, error });
  });

  it("journals a denial with the fields of an HTTP gate denial, whatever the strict override", async () => {
    const { url, seen } = await refusingPeer();
    // A strict server: only `X-AIMock-Strict: false` lets the session reach the gate.
    const mock = new LLMock({
      strict: true,
      auth: { apiKeys: [], keys: [{ id: "k", secret: "k-secret", providers: ["anthropic"] }] },
      logLevel: "warn",
      record: { providers: { openai: url }, providerKeys: { openai: UPSTREAM_CANARY } },
    });
    await mock.start();
    cleanup.push(() => mock.stop());
    const { frame } = await refusedSession(mock, "k-secret", { "x-aimock-strict": "false" });
    expect(frame).toMatchObject({ type: "aimock.error", error: { category: "upstream-access" } });
    expect(seen).toHaveLength(0);
    expect(mock.getRequests().map((entry) => entry.response)).toEqual([
      { status: 403, fixture: null, source: "internal", error: "provider_not_allowed" },
    ]);
  });

  it("managed mode: a delegation model outside the allowlist is refused before any upstream connection", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const { url, seen } = await refusingPeer();
    const mock = await startMock(url, {
      apiKeys: [],
      keys: [{ id: "k", secret: "k-secret", models: ["gpt-live-*"] }],
    });
    const ws = await connectWebSocket(mock.url, "/v1/live/sessions", {
      Authorization: "Bearer k-secret",
    });
    cleanup.push(async () => ws.destroy());
    const start = readLiveCase("managed").transcript.entries[0].event;
    // The first event carries two billed models: the Live model and the backend's.
    expect(start).toMatchObject({
      session: { model: "gpt-live-1", delegation: { responses: { model: "gpt-5.6-luna" } } },
    });
    ws.send(JSON.stringify(start));
    const [frame] = await ws.waitForMessages(1, 2000);
    const close = await ws.waitForCloseFrame(2000);
    expect(JSON.parse(frame)).toEqual({
      type: "aimock.error",
      error: { category: "upstream-access", message: "Live upstream not allowed for this key" },
    });
    expect(close.code).toBe(1008);
    expect(seen).toHaveLength(0);
    const entries = mock.getRequests();
    expect(entries).toHaveLength(1);
    expect(entries[0].response).toMatchObject({
      status: 404,
      fixture: null,
      error: "model_not_allowed",
    });
    const access = logs.mock.calls
      .map((call) => call.map(String))
      .filter((args) => args[0] === ACCESS_LOG_PREFIX)
      .map((args) => JSON.parse(args.slice(1).join(" ")) as Record<string, unknown>);
    expect(access).toEqual([
      expect.objectContaining({
        keyId: "k",
        status: 404,
        upstream: false,
        reason: "model_not_allowed",
        model: "gpt-5.6-luna",
      }),
    ]);
  });

  it.each([
    { name: "a number", model: 42 },
    { name: "an object", model: { id: "gpt-live-1" } },
    { name: "null", model: null },
    { name: "an empty string", model: "" },
  ])(
    "managed mode: a delegation model that is $name is refused under a model allowlist (H2)",
    async ({ model }) => {
      const logs = vi.spyOn(console, "log").mockImplementation(() => {});
      const { url, seen } = await refusingPeer();
      const mock = await startMock(url, {
        apiKeys: [],
        keys: [{ id: "k", secret: "k-secret", models: ["gpt-live-*"] }],
      });
      const ws = await connectWebSocket(mock.url, "/v1/live/sessions", {
        Authorization: "Bearer k-secret",
      });
      cleanup.push(async () => ws.destroy());
      const start = structuredClone(readLiveCase("managed").transcript.entries[0].event) as {
        session: { delegation: unknown };
      };
      // The client validator keeps a `responses` delegation's backend model a
      // string, but a `client` delegation's other fields are open: its
      // `responses.model` can be anything.
      start.session.delegation = { type: "client", responses: { model } };
      ws.send(JSON.stringify(start));
      const [frame] = await ws.waitForMessages(1, 2000);
      await ws.waitForCloseFrame(2000);
      expect(JSON.parse(frame)).toEqual({
        type: "aimock.error",
        error: { category: "upstream-access", message: "Live upstream not allowed for this key" },
      });
      // No upstream connection was made.
      expect(seen).toHaveLength(0);
      expect(mock.getRequests().map((entry) => entry.response)).toEqual([
        expect.objectContaining({ status: 404, fixture: null, error: "model_not_allowed" }),
      ]);
      const access = logs.mock.calls
        .map((call) => call.map(String))
        .filter((args) => args[0] === ACCESS_LOG_PREFIX)
        .map((args) => JSON.parse(args.slice(1).join(" ")) as Record<string, unknown>);
      expect(access).toEqual([
        expect.objectContaining({ keyId: "k", status: 404, reason: "model_not_allowed" }),
      ]);
    },
  );

  it("managed mode: a key that allows both models is admitted", async () => {
    const { url, seen } = await refusingPeer();
    const mock = await startMock(url, {
      apiKeys: [],
      keys: [{ id: "k", secret: "k-secret", models: ["gpt-live-*", "gpt-5.6-*"] }],
    });
    const ws = await connectWebSocket(mock.url, "/v1/live/sessions", {
      Authorization: "Bearer k-secret",
    });
    cleanup.push(async () => ws.destroy());
    ws.send(JSON.stringify(readLiveCase("managed").transcript.entries[0].event));
    const [frame] = await ws.waitForMessages(1, 2000);
    expect(JSON.parse(frame)).toMatchObject({ error: { category: "upstream-auth" } });
    expect(seen).toHaveLength(1);
  });

  it("a named key's secret is never forwarded upstream; the provider key is", async () => {
    const { url, seen } = await refusingPeer();
    const mock = await startMock(url, {
      apiKeys: [],
      keys: [{ id: "named", secret: NAMED_CANARY }],
    });
    const { frame } = await refusedSession(mock, NAMED_CANARY);
    expect(frame).toMatchObject({ error: { category: "upstream-auth" } });
    expect(seen).toHaveLength(1);
    expect(seen[0].authorization).toBe(`Bearer ${UPSTREAM_CANARY}`);
    expect(JSON.stringify(seen)).not.toContain(NAMED_CANARY);
    const journal = JSON.stringify(mock.getRequests());
    expect(journal).not.toContain(NAMED_CANARY);
    expect(journal).not.toContain(UPSTREAM_CANARY);
  });

  it("a named secret that ends in Unicode whitespace is never forwarded upstream", async () => {
    // The test client writes headers as UTF-8 and Node reads them as latin1:
    // the server sees each byte of the UTF-8 NBSP (C2 A0) as one character, so
    // the configured secret is that latin1 spelling. It ends in U+00A0, which
    // auth keeps (it trims only SP and HTAB) and String#trim removes.
    const sent = `${NAMED_CANARY}\u00A0`;
    const configured = Buffer.from(sent, "utf8").toString("latin1");
    const { url, seen } = await refusingPeer();
    const mock = await startMock(url, { apiKeys: [], keys: [{ id: "named", secret: configured }] });
    const { frame } = await refusedSession(mock, sent);
    expect(frame).toMatchObject({ error: { category: "upstream-auth" } });
    expect(seen).toHaveLength(1);
    expect(seen[0].authorization).toBe(`Bearer ${UPSTREAM_CANARY}`);
    expect(JSON.stringify(seen)).not.toContain(NAMED_CANARY);
  });

  it("with no provider key configured, no aimock secret reaches the Live upstream in any header or the query", async () => {
    // Passthrough mode: aimock attaches no provider key of its own. The caller
    // offers the named secret everywhere aimock reads a credential.
    const { url, seen, targets } = await refusingPeer();
    const mock = new LLMock({
      auth: { apiKeys: [], keys: [{ id: "named", secret: NAMED_CANARY }] },
      logLevel: "warn",
      record: { providers: { openai: url }, proxyOnly: true },
    });
    await mock.start();
    cleanup.push(() => mock.stop());
    const ws = await connectWebSocket(
      mock.url,
      `/v1/live/sessions?key=${NAMED_CANARY}&api_key=${NAMED_CANARY}`,
      {
        Authorization: `Bearer ${NAMED_CANARY}`,
        "x-api-key": NAMED_CANARY,
        "x-goog-api-key": NAMED_CANARY,
        "api-key": NAMED_CANARY,
      },
    );
    cleanup.push(async () => ws.destroy());
    ws.send(JSON.stringify(readLiveCase("client").transcript.entries[0].event));
    const [frame] = await ws.waitForMessages(1, 2000);
    expect(JSON.parse(frame)).toMatchObject({ error: { category: "upstream-auth" } });
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen)).not.toContain(NAMED_CANARY);
    expect(targets.join(" ")).not.toContain(NAMED_CANARY);
    // A second credential next to the aimock secret is refused at the upgrade,
    // so no caller-chosen Authorization can ride along to the provider.
    await expect(
      connectWebSocket(mock.url, "/v1/live/sessions", {
        "x-api-key": NAMED_CANARY,
        Authorization: "Bearer sk-caller-own-provider-key",
      }),
    ).rejects.toThrow(/401/);
    expect(seen).toHaveLength(1);
  });

  it("with no provider key configured, an aimock secret sent as `Authorization: Key` is never forwarded", async () => {
    // Auth accepts the `Key` scheme (fal's), so the Live route must recognize
    // it as the local secret too, not pass the header through to the provider.
    const { url, seen } = await refusingPeer();
    const mock = new LLMock({
      auth: { apiKeys: [], keys: [{ id: "named", secret: NAMED_CANARY }] },
      logLevel: "warn",
      record: { providers: { openai: url }, proxyOnly: true },
    });
    await mock.start();
    cleanup.push(() => mock.stop());
    const ws = await connectWebSocket(mock.url, "/v1/live/sessions", {
      Authorization: `Key ${NAMED_CANARY}`,
    });
    cleanup.push(async () => ws.destroy());
    ws.send(JSON.stringify(readLiveCase("client").transcript.entries[0].event));
    const [frame] = await ws.waitForMessages(1, 2000);
    expect(JSON.parse(frame)).toMatchObject({ error: { category: "upstream-auth" } });
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen)).not.toContain(NAMED_CANARY);
  });

  it("a closed session releases its concurrency slot for the next one", async () => {
    const { url, seen } = await refusingPeer();
    const mock = await startMock(url, {
      apiKeys: [],
      keys: [{ id: "solo", secret: "solo-secret", concurrency: 1 }],
    });
    for (let i = 0; i < 3; i += 1) {
      const { frame } = await refusedSession(mock, "solo-secret");
      expect(frame).toMatchObject({ error: { category: "upstream-auth" } });
    }
    expect(seen).toHaveLength(3);
  });
});

describe("Live upstream gate: access log", () => {
  function accessLines(spy: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
    return spy.mock.calls
      .map((call) => call.map(String))
      .filter((args) => args[0] === ACCESS_LOG_PREFIX)
      .map((args) => JSON.parse(args.slice(1).join(" ")) as Record<string, unknown>);
  }
  function fixtureLines(spy: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
    return spy.mock.calls
      .map((call) => call.map(String))
      .filter((args) => args[0] === FIXTURE_LOG_PREFIX)
      .map((args) => JSON.parse(args.slice(1).join(" ")) as Record<string, unknown>);
  }

  // A failed session's line is written inside the server's synchronous
  // fail-then-cleanup step, before the close frame reaches the client. So once
  // `refusedSession` has the close frame, the session is closed and its lines
  // are final: `vi.waitFor` finds the expected line, and the exact `toEqual`
  // then proves no extra line was written.

  it("an upstream:false miss writes one denial line with the session's failure status (503)", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const { url, seen } = await refusingPeer();
    const mock = await startMock(url, {
      apiKeys: [],
      keys: [{ id: "partner", secret: "partner-secret", upstream: false }],
    });
    await refusedSession(mock, "partner-secret");
    await vi.waitFor(() => expect(accessLines(logs).length).toBeGreaterThan(0));
    expect(seen).toHaveLength(0);
    // As with no upstream configured, a refused startup writes no journal entry.
    expect(mock.getRequests()).toEqual([]);
    expect(accessLines(logs)).toEqual([
      expect.objectContaining({
        event: "request",
        keyId: "partner",
        route: "/v1/live/sessions",
        status: 503,
        upstream: false,
        reason: "upstream_disabled",
      }),
    ]);
  });

  it("a rejected upgrade's auth_failure line carries the client's IP, as on HTTP", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const { url } = await refusingPeer();
    const mock = await startMock(url, { apiKeys: [], keys: [{ id: "ci", secret: "ci-secret" }] });
    await expect(
      connectWebSocket(mock.url, "/v1/live/sessions", { Authorization: "Bearer wrong-secret" }),
    ).rejects.toThrow(/401/);
    await vi.waitFor(() => expect(accessLines(logs)).toHaveLength(1));
    // An empty IP would put every rejected WebSocket client in one
    // suppression bucket, so one client's failures would hide another's.
    expect(accessLines(logs)).toEqual([
      expect.objectContaining({
        event: "auth_failure",
        ip: "127.0.0.1",
        route: "/v1/live/sessions",
        status: 401,
        reason: "invalid",
      }),
    ]);
  });

  it("a failed upstream connect is logged with its failure status, not 101", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const { url } = await refusingPeer();
    const mock = await startMock(url, {
      apiKeys: [],
      keys: [{ id: "named", secret: "named-secret" }],
    });
    const { frame } = await refusedSession(mock, "named-secret");
    expect(frame).toMatchObject({ error: { category: "upstream-auth" } });
    await vi.waitFor(() => expect(accessLines(logs).length).toBeGreaterThan(0));
    expect(accessLines(logs)).toEqual([
      expect.objectContaining({
        event: "request",
        keyId: "named",
        status: 502,
        upstream: true,
      }),
    ]);
  });

  it("an admitted session that fails before connecting upstream is logged upstream:false", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const { url, seen } = await refusingPeer();
    // A configured base with a query is refused before any connection opens.
    const mock = await startMock(`${url}/?unused=1`, {
      apiKeys: [],
      keys: [{ id: "named", secret: "named-secret" }],
    });
    const { frame, close } = await refusedSession(mock, "named-secret");
    expect(frame).toMatchObject({ error: { category: "upstream-connect" } });
    expect(close.code).toBe(1008);
    expect(seen).toHaveLength(0);
    await vi.waitFor(() => expect(accessLines(logs).length).toBeGreaterThan(0));
    expect(accessLines(logs)).toEqual([
      expect.objectContaining({ event: "request", keyId: "named", status: 502, upstream: false }),
    ]);
  });

  it("a client-caused failure is logged with its own status, the one the journal records", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const mock = await startMock(await liveUpstream(), {
      apiKeys: [],
      keys: [{ id: "named", secret: "named-secret" }],
    });
    const ws = await openSession(mock, "named-secret");
    const [started] = await ws.waitForMessages(1, 5000);
    expect(JSON.parse(started)).toMatchObject({ type: "session.started" });
    ws.send("not json");
    const close = await ws.waitForCloseFrame(2000);
    expect(close.code).toBe(1008);
    const error = ws.getMessages().map((raw) => JSON.parse(raw) as { type?: string });
    expect(error.at(-1)).toMatchObject({
      type: "aimock.error",
      error: { category: "invalid-client" },
    });
    await vi.waitFor(() => expect(accessLines(logs).length).toBeGreaterThan(0));
    expect(mock.getRequests().map((entry) => entry.response)).toEqual([
      expect.objectContaining({ status: 400, error: "invalid-client" }),
    ]);
    expect(accessLines(logs)).toEqual([
      expect.objectContaining({ event: "request", keyId: "named", status: 400, upstream: true }),
    ]);
  });

  it("a session the client ends is cut short, not an upstream failure, in the journal and the access line", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const mock = await startMock(await liveUpstream(), {
      apiKeys: [],
      keys: [{ id: "named", secret: "named-secret" }],
    });
    const ws = await openSession(mock, "named-secret");
    const [started] = await ws.waitForMessages(1, 5000);
    expect(JSON.parse(started)).toMatchObject({ type: "session.started" });
    ws.close();
    await ws.waitForClose();
    // The session-close signal: the server's cleanup journals the unfinished
    // capture, then writes the access line in the same synchronous step.
    // Cleanup runs once, so after it no further line can come.
    await vi.waitFor(() => expect(mock.getRequests()).toHaveLength(1));
    // As an HTTP stream the client hangs up on: the session's own status,
    // marked interrupted by the client. No gateway failure (502) is recorded.
    const [entry] = mock.getRequests();
    expect(entry.response).toMatchObject({
      status: 200,
      fixture: null,
      source: "proxy",
      interrupted: true,
      interruptReason: CLIENT_ABORTED,
    });
    expect(entry.response.error).toBeUndefined();
    expect(accessLines(logs)).toEqual([
      expect.objectContaining({
        event: "request",
        keyId: "named",
        status: 101,
        upstream: true,
        aborted: true,
      }),
    ]);
    // A proxied session is upstream traffic: no fixture line.
    expect(fixtureLines(logs)).toEqual([]);
  });

  it("a session answered from fixtures writes one [aimock] fixture line and no access line", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const { url, seen } = await refusingPeer();
    const mock = await startMock(url, {
      apiKeys: [],
      keys: [{ id: "replay", secret: "replay-canary-31d0", rpm: 1, concurrency: 1 }],
    });
    mock.onLive({}, readLiveCase("client").transcript);
    // Two sessions on a key with rpm 1 and concurrency 1: replays never touch the budgets.
    for (let session = 0; session < 2; session += 1) {
      const ws = await openSession(mock, "replay-canary-31d0");
      const [started] = await ws.waitForMessages(1, 5000);
      expect(JSON.parse(started)).toMatchObject({ type: "session.started" });
      ws.close();
      await ws.waitForClose();
    }
    await vi.waitFor(() => expect(fixtureLines(logs)).toHaveLength(2));
    expect(seen).toHaveLength(0);
    expect(accessLines(logs)).toEqual([]);
    const [line] = fixtureLines(logs);
    expect(Object.keys(line).sort()).toEqual(
      [
        "ts",
        "kind",
        "ip",
        "keyId",
        "keyFingerprint",
        "method",
        "route",
        "provider",
        "model",
        "status",
        "latencyMs",
      ].sort(),
    );
    // The session's status as its handler reports it: a replay the client
    // closes is not a failure, so 101 (its journal entry is not interrupted).
    expect(line).toMatchObject({
      kind: "fixture",
      ip: "127.0.0.1",
      keyId: "replay",
      keyFingerprint: expect.stringMatching(/^[0-9a-f]{12}$/),
      method: "GET",
      route: "/v1/live/sessions",
      provider: "openai",
      status: 101,
      latencyMs: expect.any(Number),
    });
    expect(
      logs.mock.calls
        .flat()
        .map(String)
        .some((text) => text.includes("replay-canary-31d0")),
    ).toBe(false);
  });

  it("a session a server shutdown ends is logged aborted, and its concurrency slot is released", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const acquire = vi.spyOn(ConcurrencyLimiter.prototype, "acquire");
    const mock = new LLMock({
      auth: { apiKeys: [], keys: [{ id: "solo", secret: "solo-secret", concurrency: 1 }] },
      logLevel: "warn",
      record: {
        providers: { openai: await liveUpstream() },
        providerKeys: { openai: UPSTREAM_CANARY },
        proxyOnly: true,
      },
    });
    await mock.start();
    let stopped = false;
    cleanup.push(async () => {
      if (!stopped) await mock.stop();
    });
    const ws = await openSession(mock, "solo-secret");
    const [started] = await ws.waitForMessages(1, 5000);
    expect(JSON.parse(started)).toMatchObject({ type: "session.started" });
    // The admitted session holds the key's one slot.
    expect(acquire.mock.contexts).toHaveLength(1);
    const limiter = acquire.mock.contexts[0] as ConcurrencyLimiter;
    expect(limiter.size()).toBe(1);
    expect(accessLines(logs)).toEqual([]);
    // The server shuts down with the session still open.
    await mock.stop();
    stopped = true;
    await vi.waitFor(() => expect(accessLines(logs)).toHaveLength(1));
    expect(accessLines(logs)).toEqual([
      expect.objectContaining({
        event: "request",
        keyId: "solo",
        route: "/v1/live/sessions",
        status: 101,
        upstream: true,
        aborted: true,
      }),
    ]);
    expect(accessLines(logs)[0].reason).toBeUndefined();
    expect(limiter.size()).toBe(0);
  });

  it("a client that closes while the upstream connect is pending: slot released, one line, late socket closed (H5)", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    // A provider that takes the upgrade and never answers it.
    const sockets: import("node:stream").Duplex[] = [];
    const peer = createServer();
    peer.on("upgrade", (_req, socket) => sockets.push(socket));
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          for (const socket of sockets) socket.destroy();
          peer.close(() => resolve());
        }),
    );
    const address = peer.address();
    if (!address || typeof address === "string") throw new Error("Missing port");
    const mock = await startMock(`http://127.0.0.1:${address.port}`, {
      apiKeys: [],
      keys: [{ id: "solo", secret: "solo-secret", concurrency: 1 }],
    });
    const ws = await openSession(mock, "solo-secret");
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    // The peer's server socket is half-open: aimock's side ending it is the signal.
    const peerEnded = once(sockets[0], "end");
    ws.close();
    await ws.waitForClose();
    // The pending upstream connect is abandoned: aimock closes its socket.
    await peerEnded;
    await vi.waitFor(() => expect(accessLines(logs)).toHaveLength(1));
    expect(accessLines(logs)).toEqual([
      expect.objectContaining({
        event: "request",
        keyId: "solo",
        status: 101,
        upstream: true,
        aborted: true,
      }),
    ]);
    // The key's one slot is free: the next session is admitted and connects.
    await openSession(mock, "solo-secret");
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    expect(accessLines(logs)).toHaveLength(1);
  });

  it("a throw during session cleanup still closes the upstream, releases the slot once and writes the line (H7)", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const acquire = vi.spyOn(ConcurrencyLimiter.prototype, "acquire");
    // A provider that completes the WebSocket upgrade and acknowledges the
    // session, then stays open: only aimock closing it ends its socket.
    const startedEvent = readLiveCase("client").transcript.entries.find(
      (entry) => entry.direction === "server",
    )?.event;
    if (!startedEvent) throw new Error("Missing server event");
    const payload = Buffer.from(JSON.stringify(startedEvent));
    const header =
      payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
    const sockets: import("node:stream").Duplex[] = [];
    const ended: boolean[] = [];
    const peer = createServer();
    peer.on("upgrade", (req, socket) => {
      const index = sockets.push(socket) - 1;
      ended[index] = false;
      // The peer's server socket is half-open: aimock's side ending it is the signal.
      socket.once("end", () => (ended[index] = true));
      const accept = createHash("sha1")
        .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      // Acknowledge the session once aimock forwards its start.
      socket.once("data", () => socket.write(Buffer.concat([header, payload])));
    });
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          for (const socket of sockets) socket.destroy();
          peer.close(() => resolve());
        }),
    );
    const address = peer.address();
    if (!address || typeof address === "string") throw new Error("Missing port");
    const mock = await startMock(`http://127.0.0.1:${address.port}`, {
      apiKeys: [],
      keys: [{ id: "solo", secret: "solo-secret", concurrency: 1 }],
    });
    const ws = await openSession(mock, "solo-secret");
    const [started] = await ws.waitForMessages(1, 5000);
    expect(JSON.parse(started)).toMatchObject({ type: "session.started" });
    expect(sockets).toHaveLength(1);
    // The admitted session holds the key's one slot.
    expect(acquire.mock.contexts).toHaveLength(1);
    const limiter = acquire.mock.contexts[0] as ConcurrencyLimiter;
    expect(limiter.size()).toBe(1);
    // The session's cleanup step that journals the capture throws once.
    const add = vi.spyOn(Journal.prototype, "add").mockImplementationOnce(() => {
      throw new Error("journal write failed");
    });
    const thrown: unknown[] = [];
    const onUncaught = (error: unknown) => thrown.push(error);
    process.prependListener("uncaughtException", onUncaught);
    cleanup.push(async () => {
      process.removeListener("uncaughtException", onUncaught);
    });
    ws.close();
    await ws.waitForClose();
    await vi.waitFor(() => expect(add).toHaveBeenCalled());
    await vi.waitFor(() => expect(accessLines(logs)).toHaveLength(1));
    expect(accessLines(logs)).toEqual([
      expect.objectContaining({ event: "request", keyId: "solo", status: 101, aborted: true }),
    ]);
    // The teardown error is not swallowed: it reaches the process once.
    await vi.waitFor(() => expect(thrown).toHaveLength(1));
    expect(thrown[0]).toBeInstanceOf(Error);
    expect((thrown[0] as Error).message).toBe("journal write failed");
    // The slot was released, and the upstream it counted is closed too: a
    // released slot with a live upstream undercounts the key's sessions.
    expect(limiter.size()).toBe(0);
    await vi.waitFor(() => expect(ended[0]).toBe(true), { timeout: 2000 });
    // The key's one slot was released: the next session is admitted.
    const next = await openSession(mock, "solo-secret");
    const [again] = await next.waitForMessages(1, 5000);
    expect(JSON.parse(again)).toMatchObject({ type: "session.started" });
    // Released once: the next session's slot is counted, not cancelled out.
    expect(acquire.mock.contexts).toHaveLength(2);
    expect(limiter.size()).toBe(1);
    expect(sockets).toHaveLength(2);
    expect(ended[1]).toBe(false);
    expect(accessLines(logs)).toHaveLength(1);
  });

  it("a session that times out is logged with the timeout's status, 504 (M20)", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    // A provider that completes the WebSocket upgrade, then never answers.
    const sockets: import("node:stream").Duplex[] = [];
    const peer = createServer();
    peer.on("upgrade", (req, socket) => {
      sockets.push(socket);
      const accept = createHash("sha1")
        .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    });
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          for (const socket of sockets) socket.destroy();
          peer.close(() => resolve());
        }),
    );
    const address = peer.address();
    if (!address || typeof address === "string") throw new Error("Missing port");
    const mock = new LLMock({
      auth: { apiKeys: [], keys: [{ id: "named", secret: "named-secret" }] },
      logLevel: "warn",
      record: {
        providers: { openai: `http://127.0.0.1:${address.port}` },
        providerKeys: { openai: UPSTREAM_CANARY },
        proxyOnly: true,
        upstreamTimeoutMs: 300,
      },
    });
    await mock.start();
    cleanup.push(() => mock.stop());
    const { frame } = await refusedSession(mock, "named-secret");
    expect(frame).toMatchObject({ error: { category: "timeout" } });
    await vi.waitFor(() => expect(accessLines(logs).length).toBeGreaterThan(0));
    expect(accessLines(logs)).toEqual([
      expect.objectContaining({ event: "request", keyId: "named", status: 504, upstream: true }),
    ]);
  });

  it("a session that fails is not marked aborted on its access line", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const { url } = await refusingPeer();
    const mock = await startMock(url, {
      apiKeys: [],
      keys: [{ id: "named", secret: "named-secret" }],
    });
    await refusedSession(mock, "named-secret");
    await vi.waitFor(() => expect(accessLines(logs).length).toBeGreaterThan(0));
    expect(accessLines(logs)[0].aborted).toBeUndefined();
  });
});
