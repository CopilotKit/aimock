import { describe, it, expect, afterEach, vi } from "vitest";
import * as http from "node:http";
import * as net from "node:net";
import type { Fixture } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";
import { redactJournalPath } from "../helpers.js";

// The /__aimock control API (and /v1/_requests) accept only local callers by
// default: loopback Origins and loopback Host names (when bound to loopback).
// The check covers WebSocket upgrades on those paths only; provider WebSocket
// endpoints stay open like provider HTTP routes. `allowCrossOrigin` (or
// AIMOCK_ALLOW_CROSS_ORIGIN=1) restores the permissive `*` behaviour. The
// journal never stores cookie / proxy credentials or credential query values.

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(
  url: string,
  method: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString(),
          }),
        );
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** Send a raw WebSocket handshake and return the status line. */
function wsHandshake(
  port: number,
  origin?: string,
  { path = "/v1/realtime", host = `127.0.0.1:${port}` }: { path?: string; host?: string } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\n` +
          `Host: ${host}\r\n` +
          "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n" +
          (origin !== undefined ? `Origin: ${origin}\r\n` : "") +
          "\r\n",
      );
    });
    let data = "";
    socket.on("data", (c: Buffer) => {
      data += c.toString();
      const eol = data.indexOf("\r\n");
      if (eol !== -1) {
        socket.destroy();
        resolve(data.slice(0, eol));
      }
    });
    socket.on("error", reject);
    socket.setTimeout(3000, () => {
      socket.destroy();
      reject(new Error("handshake timeout"));
    });
  });
}

const EVIL = "https://evil.example";
const chatFixture: Fixture = { match: { userMessage: "hi" }, response: { content: "hello" } };

let instance: ServerInstance | null = null;

afterEach(async () => {
  vi.unstubAllEnvs();
  if (instance) {
    await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
    instance = null;
  }
});

describe("control API origin lockdown (default)", () => {
  it("rejects a cross-origin journal read with 403 and no ACAO", async () => {
    instance = await createServer([]);
    const res = await request(`${instance.url}/__aimock/journal`, "GET", { Origin: EVIL });
    expect(res.status).toBe(403);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(JSON.parse(res.body)).toHaveProperty("error");
  });

  it("rejects a cross-origin preflight", async () => {
    instance = await createServer([]);
    const res = await request(`${instance.url}/__aimock/reset`, "OPTIONS", {
      Origin: EVIL,
      "Access-Control-Request-Method": "POST",
    });
    expect(res.status).toBe(403);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("does not run a cross-origin POST /__aimock/reset", async () => {
    instance = await createServer([chatFixture]);
    const res = await request(`${instance.url}/__aimock/reset`, "POST", { Origin: EVIL });
    expect(res.status).toBe(403);
    const fixtures = await request(`${instance.url}/__aimock/fixtures`, "GET");
    expect(JSON.parse(fixtures.body).count).toBe(1);
  });

  it("reflects a loopback Origin", async () => {
    instance = await createServer([]);
    for (const origin of ["http://localhost:3000", "https://127.0.0.1", "http://[::1]:8080"]) {
      const res = await request(`${instance.url}/__aimock/journal`, "GET", { Origin: origin });
      expect(res.status).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBe(origin);
      expect(res.headers["vary"]).toMatch(/Origin/);
      expect(res.headers["access-control-expose-headers"]).toMatch(/X-Total-Count/);
    }
    const pre = await request(`${instance.url}/__aimock/reset`, "OPTIONS", {
      Origin: "http://localhost:5173",
      "Access-Control-Request-Method": "POST",
    });
    expect(pre.status).toBe(204);
    expect(pre.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
  });

  it("serves a request without an Origin header", async () => {
    instance = await createServer([]);
    const res = await request(`${instance.url}/__aimock/health`, "GET");
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("rejects a non-loopback Host when bound to loopback", async () => {
    instance = await createServer([]);
    const evil = await request(`${instance.url}/__aimock/health`, "GET", {
      Host: "evil.example",
    });
    expect(evil.status).toBe(403);
    for (const host of ["localhost", "127.0.0.1:4010", "[::1]:4010"]) {
      const ok = await request(`${instance.url}/__aimock/health`, "GET", { Host: host });
      expect(ok.status).toBe(200);
    }
  });

  it("does not check Host when bound to 0.0.0.0", async () => {
    instance = await createServer([], { host: "0.0.0.0" });
    const port = (instance.server.address() as net.AddressInfo).port;
    const res = await request(`http://127.0.0.1:${port}/__aimock/health`, "GET", {
      Host: "aimock:4010",
    });
    expect(res.status).toBe(200);
  });

  it("leaves provider WebSocket upgrades open to any Origin and Host", async () => {
    instance = await createServer([]);
    const port = Number(new URL(instance.url).port);
    const realtime = "/v1/realtime?model=gpt-4o-realtime";
    const foreignHost = `aimock.internal:${port}`;
    expect(await wsHandshake(port, EVIL, { path: realtime })).toMatch(/^HTTP\/1\.1 101/);
    expect(await wsHandshake(port, EVIL, { path: "/v1/responses" })).toMatch(/^HTTP\/1\.1 101/);
    expect(await wsHandshake(port, undefined, { path: realtime, host: foreignHost })).toMatch(
      /^HTTP\/1\.1 101/,
    );
    expect(await wsHandshake(port)).toMatch(/^HTTP\/1\.1 101/);
    expect(await wsHandshake(port, "http://localhost:3000")).toMatch(/^HTTP\/1\.1 101/);
  });

  it("rejects a cross-origin or foreign-Host WebSocket upgrade on a control path", async () => {
    instance = await createServer([]);
    const port = Number(new URL(instance.url).port);
    const foreignHost = `aimock.internal:${port}`;
    for (const path of ["/__aimock/journal", "/v1/_requests", "/openai/v1/_requests"]) {
      expect(await wsHandshake(port, EVIL, { path })).toMatch(/^HTTP\/1\.1 403/);
      expect(await wsHandshake(port, undefined, { path, host: foreignHost })).toMatch(
        /^HTTP\/1\.1 403/,
      );
    }
  });

  it("leaves provider endpoint CORS unchanged", async () => {
    instance = await createServer([]);
    const res = await request(`${instance.url}/v1/models`, "GET", { Origin: EVIL });
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });
});

describe("legacy /v1/_requests journal route lockdown (default)", () => {
  async function journalCount(server: ServerInstance): Promise<number> {
    const res = await request(`${server.url}/__aimock/journal`, "GET");
    return JSON.parse(res.body).length;
  }

  async function seedJournal(server: ServerInstance): Promise<void> {
    await request(
      `${server.url}/v1/chat/completions`,
      "POST",
      { "Content-Type": "application/json" },
      JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "hi" }] }),
    );
  }

  it("rejects a cross-origin GET with 403 and no ACAO", async () => {
    instance = await createServer([chatFixture]);
    await seedJournal(instance);
    for (const path of ["/v1/_requests", "/openai/v1/_requests"]) {
      const res = await request(`${instance.url}${path}`, "GET", { Origin: EVIL });
      expect(res.status, path).toBe(403);
      expect(res.headers["access-control-allow-origin"], path).toBeUndefined();
      expect(res.body, path).not.toContain("chat/completions");
    }
  });

  it("does not clear the journal on a cross-origin DELETE", async () => {
    instance = await createServer([chatFixture]);
    await seedJournal(instance);
    const res = await request(`${instance.url}/v1/_requests`, "DELETE", { Origin: EVIL });
    expect(res.status).toBe(403);
    expect(await journalCount(instance)).toBe(1);
  });

  it("rejects a cross-origin preflight", async () => {
    instance = await createServer([]);
    const res = await request(`${instance.url}/v1/_requests`, "OPTIONS", {
      Origin: EVIL,
      "Access-Control-Request-Method": "DELETE",
    });
    expect(res.status).toBe(403);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("rejects a non-loopback Host when bound to loopback", async () => {
    instance = await createServer([]);
    const res = await request(`${instance.url}/v1/_requests`, "GET", { Host: "evil.example" });
    expect(res.status).toBe(403);
  });

  it("serves no-Origin clients and reflects a loopback Origin", async () => {
    instance = await createServer([chatFixture]);
    await seedJournal(instance);
    const plain = await request(`${instance.url}/v1/_requests`, "GET");
    expect(plain.status).toBe(200);
    expect(JSON.parse(plain.body)).toHaveLength(1);
    const local = await request(`${instance.url}/v1/_requests`, "GET", {
      Origin: "http://localhost:3000",
    });
    expect(local.status).toBe(200);
    expect(local.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
    const pre = await request(`${instance.url}/v1/_requests`, "OPTIONS", {
      Origin: "http://localhost:3000",
      "Access-Control-Request-Method": "DELETE",
    });
    expect(pre.status).toBe(204);
    expect(pre.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
    const del = await request(`${instance.url}/v1/_requests`, "DELETE");
    expect(del.status).toBe(204);
    expect(await journalCount(instance)).toBe(0);
  });

  it("allowCrossOrigin: true keeps the permissive behaviour", async () => {
    instance = await createServer([], { allowCrossOrigin: true });
    const res = await request(`${instance.url}/v1/_requests`, "GET", { Origin: EVIL });
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    const host = await request(`${instance.url}/v1/_requests`, "GET", { Host: "evil.example" });
    expect(host.status).toBe(200);
  });
});

describe("control API origin lockdown opt-out", () => {
  async function expectPermissive(server: ServerInstance): Promise<void> {
    const res = await request(`${server.url}/__aimock/journal`, "GET", { Origin: EVIL });
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    const pre = await request(`${server.url}/__aimock/reset`, "OPTIONS", {
      Origin: EVIL,
      "Access-Control-Request-Method": "POST",
    });
    expect(pre.status).toBe(204);
    expect(pre.headers["access-control-allow-origin"]).toBe("*");
    const host = await request(`${server.url}/__aimock/health`, "GET", { Host: "evil.example" });
    expect(host.status).toBe(200);
    const port = Number(new URL(server.url).port);
    expect(await wsHandshake(port, EVIL)).toMatch(/^HTTP\/1\.1 101/);
  }

  it("allowCrossOrigin: true restores the permissive behaviour", async () => {
    instance = await createServer([], { allowCrossOrigin: true });
    await expectPermissive(instance);
  });

  it("AIMOCK_ALLOW_CROSS_ORIGIN=1 restores the permissive behaviour", async () => {
    vi.stubEnv("AIMOCK_ALLOW_CROSS_ORIGIN", "1");
    instance = await createServer([]);
    await expectPermissive(instance);
  });
});

describe("journal redaction", () => {
  it("redacts cookie and proxy credentials and credential query values", async () => {
    instance = await createServer([chatFixture]);
    const res = await request(
      `${instance.url}/v1/chat/completions?key=SECRET1&API_KEY=SECRET2&foo=bar&token=SECRET3`,
      "POST",
      {
        "Content-Type": "application/json",
        Cookie: "session=SECRETCOOKIE",
        "Set-Cookie": "a=SECRETSET",
        "Proxy-Authorization": "Basic SECRETPROXY",
      },
      JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "hi" }] }),
    );
    expect(res.status).toBe(200);
    const journal = await request(`${instance.url}/__aimock/journal`, "GET");
    expect(journal.body).not.toMatch(/SECRET/);
    const entry = JSON.parse(journal.body).find((e: { path: string }) =>
      e.path.startsWith("/v1/chat/completions"),
    );
    expect(entry.path).toBe(
      "/v1/chat/completions?key=[REDACTED]&API_KEY=[REDACTED]&foo=bar&token=[REDACTED]",
    );
    expect(entry.headers.cookie).toBe("[REDACTED]");
    expect(entry.headers["set-cookie"]).toBe("[REDACTED]");
    expect(entry.headers["proxy-authorization"]).toBe("[REDACTED]");
    expect(instance.journal.getLast()?.path).toBe(entry.path);
  });

  it("still matches a Gemini request whose key is in the query string", async () => {
    instance = await createServer([chatFixture]);
    const res = await request(
      `${instance.url}/v1beta/models/gemini-2.0-flash:generateContent?key=SECRETKEY`,
      "POST",
      { "Content-Type": "application/json" },
      JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    );
    expect(res.status).toBe(200);
    expect(res.body).toContain("hello");
    expect(instance.journal.getLast()?.path).toBe(
      "/v1beta/models/gemini-2.0-flash:generateContent?key=[REDACTED]",
    );
  });

  it("redactJournalPath keeps non-credential params and paths without queries", () => {
    expect(redactJournalPath("/v1/x")).toBe("/v1/x");
    expect(redactJournalPath("/v1/x?a=1&b")).toBe("/v1/x?a=1&b");
    expect(redactJournalPath("/v1/x?Access_Token=t&auth=a&signature=s&apikey=k&testId=t1")).toBe(
      "/v1/x?Access_Token=[REDACTED]&auth=[REDACTED]&signature=[REDACTED]&apikey=[REDACTED]&testId=t1",
    );
  });
});
