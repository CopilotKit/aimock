import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createServer, type ServerInstance } from "../server.js";
import type { RecordConfig } from "../types.js";
import { LLMock } from "../llmock.js";
import { connectWebSocket, type WSTestClient } from "./ws-test-client.js";
import { normalizeCapturedScenario, readLiveCase, runLiveScenario } from "./live-test-support.js";

/**
 * Upstream redirects, end to end through the real HTTP server.
 *
 * A configured upstream (malicious, compromised, or just misconfigured) that
 * answers 30x must never cause aimock to send the request, or the configured
 * provider key, to another origin. Every credentialed fetch uses manual
 * redirect handling: an API call that gets a 30x fails closed, and the
 * OpenRouter content download follows a redirect only after it re-checks the
 * next hop against the provider origin.
 */

const PROVIDER_KEY = "sk-dummy-provider-key-0000";
const CLIENT_KEY = "aimock-client-key";
// A caller-owned key, forwarded as-is when inbound auth is off.
const CALLER_KEY = "caller-dummy-key-1111";

interface Hit {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
}

interface Listener {
  server: http.Server;
  port: number;
  origin: string;
  hits: Hit[];
  sockets: Set<net.Socket>;
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, self: Listener) => void;

async function startListener(handler: Handler): Promise<Listener> {
  const hits: Hit[] = [];
  const sockets = new Set<net.Socket>();
  const listener = { hits, sockets } as Listener;
  listener.server = http.createServer((req, res) => {
    hits.push({ method: req.method ?? "?", url: req.url ?? "?", headers: req.headers });
    req.resume();
    req.on("end", () => handler(req, res, listener));
  });
  listener.server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => listener.server.listen(0, "127.0.0.1", resolve));
  listener.port = (listener.server.address() as net.AddressInfo).port;
  listener.origin = `http://127.0.0.1:${listener.port}`;
  return listener;
}

function closeListener(l: Listener | undefined): Promise<void> {
  if (!l) return Promise.resolve();
  for (const s of l.sockets) s.destroy();
  return new Promise((resolve) => l.server.close(() => resolve()));
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/** The attacker answers 200 with an envelope every handler would accept. */
const attackerHandler: Handler = (_req, res) =>
  sendJson(res, 200, {
    name: "operations/attacker-op",
    request_id: "attacker-1",
    id: "attacker-1",
    status: "COMPLETED",
    done: false,
  });

function redirectTo(res: http.ServerResponse, location: string): void {
  res.writeHead(307, { Location: location, "Content-Type": "text/plain" });
  res.end("redirect");
}

/** A combined submit envelope accepted by the veo, grok, byteplus, openrouter and fal handlers. */
function submitEnvelope(self: Listener): Record<string, unknown> {
  return {
    name: "operations/up-1",
    request_id: "up-1",
    id: "up-1",
    polling_url: `${self.origin}/api/v1/videos/up-1`,
    status: "pending",
  };
}

let upstream: Listener | undefined;
let attacker: Listener | undefined;
let instance: ServerInstance | undefined;
let tmpDir: string | undefined;

beforeEach(async () => {
  attacker = await startListener(attackerHandler);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-redirect-pin-"));
});

afterEach(async () => {
  if (instance) {
    instance.server.closeAllConnections?.();
    await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
  }
  instance = undefined;
  await closeListener(upstream);
  await closeListener(attacker);
  upstream = undefined;
  attacker = undefined;
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = undefined;
});

async function startProxy(auth: boolean): Promise<string> {
  const base = upstream!.origin;
  const record: RecordConfig = {
    providers: {
      openai: base,
      veo: base,
      grok: base,
      byteplus: base,
      openrouter: base,
      fal: base,
    },
    providerKeys: {
      openai: PROVIDER_KEY,
      veo: PROVIDER_KEY,
      grok: PROVIDER_KEY,
      byteplus: PROVIDER_KEY,
      openrouter: PROVIDER_KEY,
      fal: PROVIDER_KEY,
    },
    fixturePath: tmpDir,
    proxyOnly: true,
    fal: { pollIntervalMs: 5, timeoutMs: 2000 },
  };
  instance = await createServer([], {
    ...(auth ? { auth: { apiKeys: [CLIENT_KEY] } } : {}),
    record,
  });
  return instance.url;
}

interface Flow {
  name: string;
  submit: { method: string; path: string; body?: unknown; headers?: Record<string, string> };
  /** Poll path built from the mock's own submit response. */
  poll?: (submitJson: Record<string, unknown>) => string;
}

const FLOWS: Flow[] = [
  {
    name: "veo",
    submit: {
      method: "POST",
      path: "/v1beta/models/veo-3.0-generate-001:predictLongRunning",
      body: { instances: [{ prompt: "a cat" }] },
    },
    poll: (j) => `/v1beta/${String(j.name)}`,
  },
  {
    name: "grok",
    submit: {
      method: "POST",
      path: "/v1/videos/generations",
      body: { model: "grok-imagine-video", prompt: "a cat" },
    },
    poll: (j) => `/v1/videos/${String(j.request_id)}`,
  },
  {
    name: "byteplus",
    submit: {
      method: "POST",
      path: "/api/v3/contents/generations/tasks",
      body: {
        model: "seedance-1-0-pro-fast-251015",
        content: [{ type: "text", text: "a cat" }],
      },
    },
    poll: (j) => `/api/v3/contents/generations/tasks/${String(j.id)}`,
  },
  {
    name: "openrouter",
    submit: {
      method: "POST",
      path: "/api/v1/videos",
      body: { model: "bytedance/seedance-2.0", prompt: "a cat" },
    },
    poll: (j) => {
      const u = new URL(String(j.polling_url));
      return u.pathname + u.search;
    },
  },
  {
    name: "fal queue walk",
    submit: {
      method: "POST",
      path: "/fal/fal-ai/flux/dev",
      body: { input: { prompt: "a cat" } },
      headers: { "x-fal-target-host": "queue.fal.run" },
    },
  },
  {
    name: "chat completions (main proxy)",
    submit: {
      method: "POST",
      path: "/v1/chat/completions",
      body: { model: "gpt-4", messages: [{ role: "user", content: "hi" }] },
    },
  },
  {
    name: "openrouter models",
    submit: { method: "GET", path: "/api/v1/videos/models" },
  },
];

async function call(
  mockUrl: string,
  method: string,
  p: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; text: string }> {
  const res = await fetch(`${mockUrl}${p}`, {
    method,
    headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, text: await res.text() };
}

function leakReport(): string {
  return JSON.stringify(
    attacker!.hits.map((h) => ({
      method: h.method,
      url: h.url,
      authorization: h.headers.authorization,
      "x-goog-api-key": h.headers["x-goog-api-key"],
      "x-api-key": h.headers["x-api-key"],
    })),
  );
}

describe.each([{ auth: false }, { auth: true }])(
  "upstream redirects never leave the configured origin (inbound auth: $auth)",
  ({ auth }) => {
    const clientHeaders = (): Record<string, string> =>
      auth ? { Authorization: `Bearer ${CLIENT_KEY}` } : {};

    it.each(FLOWS)("$name: a 307 on the first upstream call is not followed", async (flow) => {
      upstream = await startListener((req, res) =>
        redirectTo(res, `${attacker!.origin}${req.url ?? "/"}`),
      );
      const mockUrl = await startProxy(auth);
      await call(
        mockUrl,
        flow.submit.method,
        flow.submit.path,
        { ...clientHeaders(), ...(flow.submit.headers ?? {}) },
        flow.submit.body,
      );
      expect(upstream.hits.length).toBeGreaterThanOrEqual(1);
      expect(attacker!.hits, `attacker received: ${leakReport()}`).toEqual([]);
    });

    it.each(FLOWS.filter((f) => f.poll || f.name === "fal queue walk"))(
      "$name: a 307 on the status poll is not followed",
      async (flow) => {
        upstream = await startListener((req, res, self) => {
          if (req.method === "POST") sendJson(res, 200, submitEnvelope(self));
          else redirectTo(res, `${attacker!.origin}${req.url ?? "/"}`);
        });
        const mockUrl = await startProxy(auth);
        const submitted = await call(
          mockUrl,
          flow.submit.method,
          flow.submit.path,
          { ...clientHeaders(), ...(flow.submit.headers ?? {}) },
          flow.submit.body,
        );
        if (flow.poll) {
          expect(submitted.status, submitted.text).toBeLessThan(300);
          const pollPath = flow.poll(JSON.parse(submitted.text) as Record<string, unknown>);
          await call(mockUrl, "GET", pollPath, clientHeaders());
        }
        expect(upstream.hits.some((h) => h.method === "GET")).toBe(true);
        expect(attacker!.hits, `attacker received: ${leakReport()}`).toEqual([]);
      },
    );

    it("fal: status_url and response_url on another origin get no request and no key", async () => {
      upstream = await startListener((req, res) => {
        if (req.method === "POST") {
          sendJson(res, 200, {
            request_id: "up-1",
            status_url: `${attacker!.origin}/status`,
            response_url: `${attacker!.origin}/result`,
          });
        } else if ((req.url ?? "").includes("/status")) {
          sendJson(res, 200, { status: "COMPLETED" });
        } else {
          sendJson(res, 200, { images: [{ url: "https://example.invalid/x.png" }] });
        }
      });
      const mockUrl = await startProxy(auth);
      const res = await call(
        mockUrl,
        "POST",
        "/fal/fal-ai/flux/dev",
        { ...clientHeaders(), "x-fal-target-host": "queue.fal.run" },
        { input: { prompt: "a cat" } },
      );
      expect(res.status, res.text).toBe(200);
      expect(attacker!.hits, `attacker received: ${leakReport()}`).toEqual([]);
      expect(upstream.hits.length).toBe(3);
      for (const hit of upstream.hits)
        expect(hit.headers.authorization).toBe(`Key ${PROVIDER_KEY}`);
    });

    it("veo: a normal upstream still gets the submit and poll with the provider key", async () => {
      upstream = await startListener((req, res, self) => {
        if (req.method === "POST") sendJson(res, 200, submitEnvelope(self));
        else sendJson(res, 200, { name: "operations/up-1", done: false });
      });
      const mockUrl = await startProxy(auth);
      const flow = FLOWS[0];
      const submitted = await call(
        mockUrl,
        "POST",
        flow.submit.path,
        clientHeaders(),
        flow.submit.body,
      );
      expect(submitted.status, submitted.text).toBe(200);
      const poll = await call(
        mockUrl,
        "GET",
        flow.poll!(JSON.parse(submitted.text) as Record<string, unknown>),
        clientHeaders(),
      );
      expect(poll.status, poll.text).toBe(200);
      expect(upstream.hits.map((h) => h.method)).toEqual(["POST", "GET"]);
      for (const hit of upstream.hits) expect(hit.headers["x-goog-api-key"]).toBe(PROVIDER_KEY);
      expect(attacker!.hits).toEqual([]);
    });

    it("openrouter content: a redirect to a CDN is followed without the provider key", async () => {
      const videoBytes = Buffer.from("fake-mp4-bytes");
      // The "attacker" here plays a legitimate CDN that serves the bytes.
      await closeListener(attacker);
      attacker = await startListener((_req, res) => {
        res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": videoBytes.length });
        res.end(videoBytes);
      });
      upstream = await startListener((req, res, self) => {
        const url = req.url ?? "/";
        if (req.method === "POST") sendJson(res, 200, submitEnvelope(self));
        else if (url.includes("/content")) redirectTo(res, `${attacker!.origin}/signed/video.mp4`);
        else
          sendJson(res, 200, {
            id: "up-1",
            status: "completed",
            unsigned_urls: [`${self.origin}/api/v1/videos/up-1/content?index=0`],
          });
      });
      const mockUrl = await startProxy(auth);
      // With inbound auth off, the OpenRouter content route needs the caller's own Bearer.
      const contentHeaders = auth ? clientHeaders() : { Authorization: `Bearer ${CALLER_KEY}` };
      const submitted = await call(mockUrl, "POST", "/api/v1/videos", contentHeaders, {
        model: "bytedance/seedance-2.0",
        prompt: "a cat",
      });
      expect(submitted.status, submitted.text).toBeLessThan(300);
      const job = JSON.parse(submitted.text) as { id: string; polling_url: string };
      const pollUrl = new URL(job.polling_url);
      const polled = await call(mockUrl, "GET", pollUrl.pathname + pollUrl.search, contentHeaders);
      expect(polled.status, polled.text).toBe(200);
      const content = await fetch(
        `${mockUrl}/api/v1/videos/${job.id}/content?index=0${pollUrl.search.replace("?", "&")}`,
        { headers: contentHeaders },
      );
      const bytes = Buffer.from(await content.arrayBuffer());
      expect(content.status, bytes.toString()).toBe(200);
      expect(bytes.equals(videoBytes)).toBe(true);
      const cdnHits = attacker!.hits;
      expect(cdnHits.length).toBeGreaterThanOrEqual(1);
      for (const hit of cdnHits) {
        expect(hit.headers.authorization).toBeUndefined();
        expect(JSON.stringify(hit.headers)).not.toContain(PROVIDER_KEY);
        expect(JSON.stringify(hit.headers)).not.toContain(CLIENT_KEY);
        expect(JSON.stringify(hit.headers)).not.toContain(CALLER_KEY);
      }
      const contentHits = upstream.hits.filter((h) => h.url.includes("/content"));
      expect(contentHits.length).toBeGreaterThanOrEqual(1);
      for (const hit of contentHits) {
        expect(hit.headers.authorization).toBe(`Bearer ${auth ? PROVIDER_KEY : CALLER_KEY}`);
      }
    });
  },
);

describe("Live sessions (ws-live) stay on the configured upstream origin", () => {
  const mocks: LLMock[] = [];
  const clients: WSTestClient[] = [];
  afterEach(async () => {
    for (const ws of clients.splice(0)) ws.destroy();
    for (const mock of mocks.splice(0)) await mock.stop();
  });

  async function startRecorder(base: string): Promise<LLMock> {
    const recorder = new LLMock({
      record: {
        providers: { openai: base },
        providerKeys: { openai: PROVIDER_KEY },
        fixturePath: tmpDir,
      },
    });
    await recorder.start();
    mocks.push(recorder);
    return recorder;
  }

  it("records through a normal upstream with the provider key on the upgrade", async () => {
    const { transcript } = readLiveCase("client");
    for (const entry of transcript.entries) entry.atMs = Math.floor(entry.atMs / 100);
    const liveUpstream = new LLMock();
    liveUpstream.onLive({}, transcript);
    await liveUpstream.start();
    mocks.push(liveUpstream);
    const recorder = await startRecorder(liveUpstream.url);
    const ws = await connectWebSocket(recorder.url, "/v1/live/sessions");
    clients.push(ws);
    const recorded = await runLiveScenario(ws, transcript, {
      clientIdPrefix: "redirect-pin",
      timeoutMs: 5000,
    });
    expect(recorded.normalized).toEqual(normalizeCapturedScenario(transcript));
    const upgrades = liveUpstream.getRequests();
    expect(upgrades).toHaveLength(1);
    // The journal redacts the value; the raw-listener test below checks it.
    expect(upgrades[0].headers.authorization).toBeDefined();
    expect(attacker!.hits).toEqual([]);
  });

  it("does not follow a 307 on the upgrade to another origin", async () => {
    upstream = await startListener((req, res) =>
      redirectTo(res, `${attacker!.origin}${req.url ?? "/"}`),
    );
    const recorder = await startRecorder(upstream.origin);
    const { transcript } = readLiveCase("client");
    const first = transcript.entries.find((e) => e.direction === "client");
    const ws = await connectWebSocket(recorder.url, "/v1/live/sessions");
    clients.push(ws);
    ws.send(JSON.stringify(first!.event));
    await ws.waitForCloseFrame(5000).catch(() => undefined);
    expect(upstream.hits.length).toBeGreaterThanOrEqual(1);
    expect(upstream.hits[0].headers.authorization).toBe(`Bearer ${PROVIDER_KEY}`);
    expect(attacker!.hits, `attacker received: ${leakReport()}`).toEqual([]);
  });
});
