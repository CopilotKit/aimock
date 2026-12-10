import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
});

async function startMock(): Promise<string> {
  const record: RecordConfig = {
    providers: { openrouter: upstream!.origin },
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
    expect(result.body).toContain("private address 169.254.169.254");
  });

  it("refuses an IPv6 loopback literal on another host", async () => {
    upstream = await startListener(fakeUpstream({ contentUrl: () => "http://[::1]:9/secret" }));
    const result = await runFlow(await startMock());
    expect(result.status, result.body).toBe(502);
    expect(result.body).toContain("private address ::1");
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
});
