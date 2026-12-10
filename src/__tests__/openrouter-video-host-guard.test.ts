import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createServer, type ServerInstance } from "../server.js";
import type { RecordConfig } from "../types.js";

/**
 * OpenRouter video record mode, end to end through real HTTP servers.
 *
 * The content download fetches an upstream-supplied URL (`unsigned_urls`)
 * and follows its redirects. When that URL, or any redirect hop, names a host
 * other than the configured provider host, it must not resolve to a private,
 * loopback or link-local address. A hop on the provider host itself is always
 * allowed, so a loopback stub provider keeps working.
 */

// DNS stub for the rebinding tests: a host name registered here answers the
// pre-flight check (`dns/promises.lookup`, used by assertAllowedHost) with a
// public address. The connect-time lookup is not stubbed, so the socket gets
// the real (loopback) address. Every other host name passes through.
const dnsStub = vi.hoisted(() => ({ preflight: new Map<string, string>() }));

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  const lookup = ((hostname: string, options?: unknown) => {
    const address = dnsStub.preflight.get(hostname);
    if (address) return Promise.resolve([{ address, family: 4 }]);
    return (actual.lookup as (h: string, o?: unknown) => Promise<unknown>)(hostname, options);
  }) as typeof actual.lookup;
  return { ...actual, lookup, default: { ...actual, lookup } };
});

const CALLER_KEY = "sk-or-dummy-caller-0000";
const VIDEO = Buffer.from("same-host-video-bytes");
const INTERNAL_BODY = "internal-only-body-42";

interface Listener {
  server: http.Server;
  port: number;
  origin: string;
  hits: string[];
  sockets: Set<net.Socket>;
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, self: Listener) => void;

async function startListener(handler: Handler): Promise<Listener> {
  const listener = { hits: [], sockets: new Set<net.Socket>() } as unknown as Listener;
  listener.server = http.createServer((req, res) => {
    listener.hits.push(`${req.method ?? "?"} ${req.url ?? "?"}`);
    req.resume();
    req.on("end", () => handler(req, res, listener));
  });
  listener.server.on("connection", (s) => {
    listener.sockets.add(s);
    s.on("close", () => listener.sockets.delete(s));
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

/**
 * A fake OpenRouter upstream. `contentUrl` is what the completed poll reports
 * in `unsigned_urls[0]`; `redirect` is where `/content` on the upstream
 * itself redirects to.
 */
function fakeUpstream(opts: {
  contentUrl: (self: Listener) => string;
  redirect?: (self: Listener) => string;
}): Handler {
  return (req, res, self) => {
    const url = req.url ?? "/";
    if (req.method === "POST") {
      sendJson(res, 200, {
        id: "up-1",
        polling_url: `${self.origin}/api/v1/videos/up-1`,
        status: "pending",
      });
    } else if (url.includes("/content") && opts.redirect) {
      res.writeHead(302, { Location: opts.redirect(self) });
      res.end();
    } else if (url.startsWith("/cdn/")) {
      res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": VIDEO.length });
      res.end(VIDEO);
    } else {
      sendJson(res, 200, {
        id: "up-1",
        status: "completed",
        unsigned_urls: [opts.contentUrl(self)],
      });
    }
  };
}

let upstream: Listener | undefined;
let internal: Listener | undefined;
let instance: ServerInstance | undefined;
let tmpDir: string | undefined;
let savedAllow: string | undefined;

beforeEach(async () => {
  savedAllow = process.env.AIMOCK_ALLOW_PRIVATE_URLS;
  delete process.env.AIMOCK_ALLOW_PRIVATE_URLS;
  internal = await startListener((_req, res) => {
    res.writeHead(200, { "Content-Type": "video/mp4" });
    res.end(INTERNAL_BODY);
  });
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-or-host-guard-"));
});

afterEach(async () => {
  if (instance) {
    instance.server.closeAllConnections?.();
    await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
  }
  instance = undefined;
  await closeListener(upstream);
  await closeListener(internal);
  upstream = undefined;
  internal = undefined;
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = undefined;
  if (savedAllow === undefined) delete process.env.AIMOCK_ALLOW_PRIVATE_URLS;
  else process.env.AIMOCK_ALLOW_PRIVATE_URLS = savedAllow;
  dnsStub.preflight.clear();
});

async function startMock(providerOrigin?: string): Promise<string> {
  const record: RecordConfig = {
    providers: { openrouter: providerOrigin ?? upstream!.origin },
    fixturePath: tmpDir,
  };
  instance = await createServer([], { record });
  return instance.url;
}

/** Submit, poll once (this runs the eager capture), then fetch the content. */
async function runFlow(mockUrl: string): Promise<{ status: number; body: string }> {
  const headers = { Authorization: `Bearer ${CALLER_KEY}`, "Content-Type": "application/json" };
  const submitted = await fetch(`${mockUrl}/api/v1/videos`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: "bytedance/seedance-2.0", prompt: "a host guard cat" }),
  });
  const submitText = await submitted.text();
  expect(submitted.status, submitText).toBeLessThan(300);
  const job = JSON.parse(submitText) as { id: string; polling_url: string };
  const pollUrl = new URL(job.polling_url);
  const polled = await fetch(`${mockUrl}${pollUrl.pathname}${pollUrl.search}`, { headers });
  expect(polled.status, await polled.text()).toBe(200);
  const content = await fetch(
    `${mockUrl}/api/v1/videos/${job.id}/content?index=0${pollUrl.search.replace("?", "&")}`,
    { headers },
  );
  return { status: content.status, body: await content.text() };
}

function fixturesHold(text: string): boolean {
  const encoded = Buffer.from(text).toString("base64");
  const files = fs.readdirSync(tmpDir!, { recursive: true }) as string[];
  return files
    .filter((f) => f.endsWith(".json"))
    .some((f) => fs.readFileSync(path.join(tmpDir!, f), "utf8").includes(encoded));
}

describe("OpenRouter video content downloads off the provider host", () => {
  it("refuses an unsigned_urls entry on another host that resolves to loopback", async () => {
    upstream = await startListener(
      fakeUpstream({ contentUrl: () => `http://localhost:${internal!.port}/secret` }),
    );
    const result = await runFlow(await startMock());
    expect(result.status, result.body).toBe(502);
    expect(result.body).toContain("private address");
    expect(result.body).not.toContain(INTERNAL_BODY);
    expect(internal!.hits).toEqual([]);
    expect(fixturesHold(INTERNAL_BODY)).toBe(false);
  });

  it("refuses a redirect from the provider host to another host that resolves to loopback", async () => {
    upstream = await startListener(
      fakeUpstream({
        contentUrl: (self) => `${self.origin}/api/v1/videos/up-1/content?index=0`,
        redirect: () => `http://localhost:${internal!.port}/secret`,
      }),
    );
    const result = await runFlow(await startMock());
    expect(result.status, result.body).toBe(502);
    expect(result.body).toContain("private address");
    expect(result.body).not.toContain(INTERNAL_BODY);
    expect(internal!.hits).toEqual([]);
    expect(fixturesHold(INTERNAL_BODY)).toBe(false);
  });

  it("refuses a link-local metadata address before any request", async () => {
    upstream = await startListener(
      fakeUpstream({ contentUrl: () => "http://169.254.169.254/latest/meta-data/" }),
    );
    const result = await runFlow(await startMock());
    expect(result.status, result.body).toBe(502);
    expect(result.body).toContain("private address");
    expect(result.body).not.toContain("169.254");
  });

  it("refuses an IPv6 loopback literal on another host", async () => {
    upstream = await startListener(fakeUpstream({ contentUrl: () => "http://[::1]:9/secret" }));
    const result = await runFlow(await startMock());
    expect(result.status, result.body).toBe(502);
    expect(result.body).toContain("private address");
    expect(result.body).not.toContain("::1");
  });

  it("still records and serves content from the provider host, including a same-host redirect", async () => {
    upstream = await startListener(
      fakeUpstream({
        contentUrl: (self) => `${self.origin}/api/v1/videos/up-1/content?index=0`,
        redirect: (self) => `${self.origin}/cdn/video.mp4`,
      }),
    );
    const result = await runFlow(await startMock());
    expect(result.status, result.body).toBe(200);
    expect(result.body).toBe(VIDEO.toString());
    expect(fixturesHold(VIDEO.toString())).toBe(true);
    expect(internal!.hits).toEqual([]);
  });

  it("allows another host on loopback when AIMOCK_ALLOW_PRIVATE_URLS=1", async () => {
    process.env.AIMOCK_ALLOW_PRIVATE_URLS = "1";
    upstream = await startListener(
      fakeUpstream({ contentUrl: () => `http://localhost:${internal!.port}/secret` }),
    );
    const result = await runFlow(await startMock());
    expect(result.status, result.body).toBe(200);
    expect(internal!.hits.length).toBeGreaterThanOrEqual(1);
  });

  it("refuses a host that passes the pre-flight check but connects to loopback (DNS rebinding)", async () => {
    // The pre-flight lookup answers with a public address; the socket's own
    // lookup returns loopback. Only a connect-time check stops this.
    dnsStub.preflight.set("localhost", "93.184.216.34");
    upstream = await startListener(
      fakeUpstream({ contentUrl: () => `http://localhost:${internal!.port}/secret` }),
    );
    const result = await runFlow(await startMock());
    expect(result.status, result.body).toBe(502);
    expect(result.body).not.toContain(INTERNAL_BODY);
    expect(internal!.hits).toEqual([]);
    expect(fixturesHold(INTERNAL_BODY)).toBe(false);
  });

  it("refuses a rebinding host reached by a redirect from the provider host", async () => {
    dnsStub.preflight.set("localhost", "93.184.216.34");
    upstream = await startListener(
      fakeUpstream({
        contentUrl: (self) => `${self.origin}/api/v1/videos/up-1/content?index=0`,
        redirect: () => `http://localhost:${internal!.port}/secret`,
      }),
    );
    const result = await runFlow(await startMock());
    expect(result.status, result.body).toBe(502);
    expect(internal!.hits).toEqual([]);
    expect(fixturesHold(INTERNAL_BODY)).toBe(false);
  });

  it("keeps the 502 body generic: no private address, host or port", async () => {
    upstream = await startListener(
      fakeUpstream({ contentUrl: () => `http://localhost:${internal!.port}/secret` }),
    );
    const result = await runFlow(await startMock());
    expect(result.status, result.body).toBe(502);
    expect(result.body).toContain("private address");
    expect(result.body).not.toContain("127.0.0.1");
    expect(result.body).not.toContain("localhost");
    expect(result.body).not.toContain(String(internal!.port));
  });

  it("treats a different-case spelling of the provider host as the provider host", async () => {
    upstream = await startListener(
      fakeUpstream({ contentUrl: (self) => `http://LocalHost:${self.port}/cdn/video.mp4` }),
    );
    const result = await runFlow(await startMock(`http://localhost:${upstream.port}`));
    expect(result.status, result.body).toBe(200);
    expect(result.body).toBe(VIDEO.toString());
  });

  it("checks a trailing-dot spelling of the provider host as another host", async () => {
    upstream = await startListener(
      fakeUpstream({ contentUrl: (self) => `http://localhost.:${self.port}/cdn/video.mp4` }),
    );
    const result = await runFlow(await startMock(`http://localhost:${upstream.port}`));
    expect(result.status, result.body).toBe(502);
    expect(upstream.hits.some((h) => h.includes("/cdn/"))).toBe(false);
  });

  it("checks a relative redirect against the host it was served from, at connect time", async () => {
    // The first off-host hop is allowed (AIMOCK_ALLOW_PRIVATE_URLS=1 stands in
    // for a public CDN). That hop then lifts the override and answers with a
    // relative redirect, while its name still looks public to the pre-flight
    // check. The relative hop resolves against the CDN host, not the provider,
    // and is refused when its socket would connect to loopback.
    process.env.AIMOCK_ALLOW_PRIVATE_URLS = "1";
    dnsStub.preflight.set("localhost", "93.184.216.34");
    await closeListener(internal);
    internal = await startListener((req, res) => {
      if (req.url === "/start") {
        delete process.env.AIMOCK_ALLOW_PRIVATE_URLS;
        res.writeHead(302, { Location: "/secret", Connection: "close" });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "video/mp4", Connection: "close" });
      res.end(INTERNAL_BODY);
    });
    upstream = await startListener(
      fakeUpstream({
        contentUrl: (self) => `${self.origin}/api/v1/videos/up-1/content?index=0`,
        redirect: () => `http://localhost:${internal!.port}/start`,
      }),
    );
    const result = await runFlow(await startMock());
    expect(result.status, result.body).toBe(502);
    expect(result.body).not.toContain(INTERNAL_BODY);
    // Two callers fetch the content URL: the detached eager capture and the
    // live content proxy. When both reach /start before its handler lifts
    // the override, both are allowed, so /start may be hit once or twice.
    // No other internal path, and never /secret, may be hit.
    expect(internal!.hits.length).toBeGreaterThanOrEqual(1);
    expect(internal!.hits.filter((h) => h !== "GET /start")).toEqual([]);
    expect(internal!.hits.filter((h) => h.includes("/secret"))).toEqual([]);
    expect(upstream.hits.some((h) => h.includes("/secret"))).toBe(false);
    expect(fixturesHold(INTERNAL_BODY)).toBe(false);
  });
});
