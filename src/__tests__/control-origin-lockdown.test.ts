import { describe, it, expect, afterEach, vi } from "vitest";
import * as http from "node:http";
import * as net from "node:net";
import dns from "node:dns";
import type { Fixture } from "../types.js";
import { createServer, type ServerInstance } from "../server.js";
import { redactJournalPath } from "../helpers.js";
import { Logger } from "../logger.js";
import { MCPMock } from "../mcp-mock.js";
import { A2AMock } from "../a2a-mock.js";
import { resolveLocalAccessPolicy } from "../local-access.js";

// The server reads the machine host name through node:os. A real name that
// ends in `.local` or has no dot passes the Host check by itself, so a test
// of the machine-name rule sets a public dotted name here. Every other test
// sees the real name.
const machineHostName = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const hostname = (): string => machineHostName.value ?? actual.hostname();
  return { ...actual, default: { ...actual, hostname }, hostname };
});

// The /__aimock control API (and /v1/_requests) accept only local callers by
// default: loopback Origins, and Host names a DNS-rebinding page cannot use
// (loopback names, IP literals, single-label and internal names, the bind
// host, the machine host name and `allowedHosts`), on every bind address.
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

/** Send a raw GET (any request target and header lines) and return the whole response. */
function rawResponse(port: number, target: string, headerLines: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(`GET ${target} HTTP/1.1\r\n${headerLines}Connection: close\r\n\r\n`);
    });
    let data = "";
    socket.on("data", (c: Buffer) => (data += c.toString()));
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
    socket.setTimeout(3000, () => {
      socket.destroy();
      reject(new Error("no response"));
    });
  });
}

/** The status line of a raw GET (any request target and Host line). */
async function rawStatusLine(port: number, target: string, hostLine: string): Promise<string> {
  return (await rawResponse(port, target, hostLine)).split("\r\n")[0];
}

const EVIL = "https://evil.example";
const chatFixture: Fixture = { match: { userMessage: "hi" }, response: { content: "hello" } };

let instance: ServerInstance | null = null;

afterEach(async () => {
  vi.unstubAllEnvs();
  machineHostName.value = undefined;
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

  it("treats 0.0.0.0 and all of 127.0.0.0/8 as loopback Origins", async () => {
    instance = await createServer([]);
    for (const origin of [
      "http://0.0.0.0:5173",
      "http://127.0.0.2:3000",
      "https://127.255.255.254",
    ]) {
      const res = await request(`${instance.url}/__aimock/journal`, "GET", { Origin: origin });
      expect(res.status).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBe(origin);
    }
    for (const origin of ["http://128.0.0.1", "http://0.0.0.1", "http://127.0.0.1.evil.example"]) {
      const res = await request(`${instance.url}/__aimock/journal`, "GET", { Origin: origin });
      expect(res.status).toBe(403);
    }
  });

  it("accepts the same loopback names as Origin that it accepts as Host", async () => {
    instance = await createServer([]);
    const port = new URL(instance.url).port;
    for (const name of [
      "app.localhost",
      "localhost.",
      "app.localhost.",
      "[::ffff:127.0.0.1]",
      "[::ffff:127.1.2.3]",
    ]) {
      const origin = `http://${name}:3000`;
      const asOrigin = await request(`${instance.url}/__aimock/journal`, "GET", { Origin: origin });
      expect(asOrigin.status, origin).toBe(200);
      expect(asOrigin.headers["access-control-allow-origin"]).toBe(origin);
      const asHost = await request(`${instance.url}/__aimock/journal`, "GET", {
        Host: `${name}:${port}`,
      });
      expect(asHost.status, name).toBe(200);
    }
    for (const origin of [
      "http://localhost.evil.example",
      "http://evil.example.",
      "http://[::ffff:8.8.8.8]",
      "http://[::2]",
    ]) {
      const res = await request(`${instance.url}/__aimock/journal`, "GET", { Origin: origin });
      expect(res.status, origin).toBe(403);
    }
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

  it("leaves provider WebSocket upgrades open to any Origin and Host", async () => {
    instance = await createServer([]);
    const port = Number(new URL(instance.url).port);
    const realtime = "/v1/realtime?model=gpt-4o-realtime";
    const foreignHost = `rebind.attacker.example:${port}`;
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
    const foreignHost = `rebind.attacker.example:${port}`;
    for (const path of ["/__aimock/journal", "/v1/_requests", "/openai/v1/_requests"]) {
      expect(await wsHandshake(port, EVIL, { path })).toMatch(/^HTTP\/1\.1 403/);
      expect(await wsHandshake(port, undefined, { path, host: foreignHost })).toMatch(
        /^HTTP\/1\.1 403/,
      );
    }
  });

  it("sends the control CORS headers, not *, on a control API-key 401", async () => {
    instance = await createServer([], { auth: { apiKeys: ["fake-key"] } });
    const local = await request(`${instance.url}/__aimock/journal`, "GET", {
      Origin: "http://localhost:5173",
    });
    expect(local.status).toBe(401);
    expect(local.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    expect(local.headers["vary"]).toMatch(/Origin/);
    const bare = await request(`${instance.url}/v1/_requests`, "GET");
    expect(bare.status).toBe(401);
    expect(bare.headers["access-control-allow-origin"]).toBeUndefined();
    const provider = await request(`${instance.url}/v1/models`, "GET", { Origin: EVIL });
    expect(provider.status).toBe(401);
    expect(provider.headers["access-control-allow-origin"]).toBe("*");
  });

  it("leaves provider endpoint CORS unchanged", async () => {
    instance = await createServer([]);
    const res = await request(`${instance.url}/v1/models`, "GET", { Origin: EVIL });
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });
});

describe("control API Host check on a wildcard bind (DNS rebinding)", () => {
  const REBIND = "rebind.attacker.example:4010";

  async function wildcard(options: Parameters<typeof createServer>[1] = {}): Promise<number> {
    instance = await createServer([], { host: "0.0.0.0", ...options });
    return (instance.server.address() as net.AddressInfo).port;
  }

  function get(port: number, path: string, host: string): Promise<Reply> {
    return request(`http://127.0.0.1:${port}${path}`, "GET", { Host: host });
  }

  it("rejects a rebinding Host on /__aimock/* and /v1/_requests with no Origin", async () => {
    const port = await wildcard();
    for (const path of ["/__aimock/journal", "/v1/_requests", "/openai/v1/_requests"]) {
      const res = await get(port, path, REBIND);
      expect(res.status, path).toBe(403);
      expect(JSON.parse(res.body).error, path).toMatch(/Host/);
    }
  });

  it("rejects a rebinding Host on a control-path WebSocket upgrade", async () => {
    const port = await wildcard();
    for (const path of ["/__aimock/journal", "/v1/_requests"]) {
      expect(await wsHandshake(port, undefined, { path, host: REBIND })).toMatch(/^HTTP\/1\.1 403/);
    }
  });

  it("rejects public multi-label names, including two-label ones", async () => {
    const port = await wildcard();
    for (const host of ["evil.example", "evil.com:4010", "aimock.default", "x.svc.evil.com"]) {
      expect((await get(port, "/__aimock/journal", host)).status, host).toBe(403);
    }
  });

  it("allows loopback, IP-literal, single-label and internal Host names", async () => {
    const port = await wildcard();
    for (const host of [
      "localhost",
      `localhost:${port}`,
      "app.localhost:4010",
      "127.0.0.1:4010",
      "127.5.6.7",
      "[::1]:4010",
      "10.0.0.5:4010",
      "192.168.1.20",
      "[fd00::1]:4010",
      "aimock:4010",
      "AIMOCK",
      "aimock.",
      "host.docker.internal",
      "host.docker.internal:4010",
      "printer.local",
      "aimock.default.svc",
      "aimock.default.svc.cluster.local",
      "aimock.default.svc.cluster.local.:4010",
    ]) {
      expect((await get(port, "/__aimock/journal", host)).status, host).toBe(200);
    }
  });

  it("allows the machine host name, and no other public name", async () => {
    machineHostName.value = "devbox.corp.example.com";
    const port = await wildcard();
    expect((await get(port, "/__aimock/journal", `devbox.corp.example.com:${port}`)).status).toBe(
      200,
    );
    expect((await get(port, "/__aimock/journal", "other.corp.example.com")).status).toBe(403);
  });

  it("allows names listed in allowedHosts", async () => {
    const port = await wildcard({
      allowedHosts: ["mock.example.com", "Other.Example.ORG.", " padded.example.net "],
    });
    expect((await get(port, "/__aimock/journal", "mock.example.com:4010")).status).toBe(200);
    expect((await get(port, "/__aimock/journal", "other.example.org")).status).toBe(200);
    expect((await get(port, "/__aimock/journal", "padded.example.net")).status).toBe(200);
    expect((await get(port, "/__aimock/journal", "sub.mock.example.com")).status).toBe(403);
    expect((await get(port, "/__aimock/journal", REBIND)).status).toBe(403);
  });

  it("allows names listed in AIMOCK_ALLOWED_HOSTS, combined with allowedHosts", async () => {
    vi.stubEnv("AIMOCK_ALLOWED_HOSTS", " mock.example.com , aimock.default ,");
    const port = await wildcard({ allowedHosts: ["other.example.org"] });
    for (const host of ["mock.example.com", "aimock.default:4010", "other.example.org"]) {
      expect((await get(port, "/__aimock/journal", host)).status, host).toBe(200);
    }
    expect((await get(port, "/__aimock/journal", REBIND)).status).toBe(403);
  });

  it("rejects a non-array allowedHosts option at startup", async () => {
    for (const value of ["mock.example.com", [1], [""], ["a b"], {}]) {
      await expect(
        createServer([], { allowedHosts: value as unknown as string[] }),
        JSON.stringify(value),
      ).rejects.toThrow(TypeError);
    }
  });

  it("rejects a wildcard allowedHosts entry at startup", async () => {
    for (const value of [["*.example.com"], ["mock.example.com", "*"], ["mock.*.example"]]) {
      await expect(
        createServer([], { allowedHosts: value }),
        JSON.stringify(value),
      ).rejects.toThrow(TypeError);
    }
  });

  it("rejects a wildcard AIMOCK_ALLOWED_HOSTS entry at startup", async () => {
    vi.stubEnv("AIMOCK_ALLOWED_HOSTS", "mock.example.com,*.example.com");
    await expect(createServer([])).rejects.toThrow(TypeError);
  });

  // Every bracketed Host passes the Host check, so an HTTP request cannot show
  // whether a bare IPv6 entry was stored. The policy set does: a lost or
  // wrong bracket leaves "[::1]" out, and an unbracketed "::1" fails startup.
  it("stores a bare IPv6 literal in allowedHosts in brackets, as it does for the bind host", async () => {
    vi.stubEnv("AIMOCK_ALLOWED_HOSTS", "fd00::2");
    const policy = resolveLocalAccessPolicy("fd00::3", {
      allowedHosts: ["::1", "FD00::1", "mock.example.com:8080"],
    });
    for (const name of ["[::1]", "[fd00::1]", "[fd00::2]", "[fd00::3]", "mock.example.com"]) {
      expect(policy.allowedHosts.has(name), name).toBe(true);
    }
    expect(policy.allowedHosts.has("::1")).toBe(false);
    const port = await wildcard({ allowedHosts: ["::1", "mock.example.com:8080"] });
    expect((await get(port, "/__aimock/journal", `[::1]:${port}`)).status).toBe(200);
    expect((await get(port, "/__aimock/journal", "mock.example.com")).status).toBe(200);
  });

  it("names a Set in the non-array allowedHosts error", async () => {
    await expect(
      createServer([], { allowedHosts: new Set(["a.example.com"]) as unknown as string[] }),
    ).rejects.toThrow(/got a Set \(\["a\.example\.com"\]\)/);
  });

  it("rejects a sparse allowedHosts array instead of storing undefined", async () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [, "a.example.com"] as unknown as string[];
    await expect(createServer([], { allowedHosts: sparse })).rejects.toThrow(
      /allowedHosts: invalid host name undefined/,
    );
  });

  it("serves a request without a Host header", async () => {
    const port = await wildcard();
    const status = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1", () => {
        socket.write("GET /__aimock/health HTTP/1.0\r\n\r\n");
      });
      let data = "";
      socket.on("data", (c: Buffer) => (data += c.toString()));
      socket.on("end", () => resolve(data.split("\r\n")[0]));
      socket.on("error", reject);
    });
    expect(status).toMatch(/ 200 /);
  });

  it("leaves provider routes and provider WebSockets open to any Host", async () => {
    const port = await wildcard();
    for (const path of ["/v1/models", "/health"]) {
      expect((await get(port, path, REBIND)).status, path).toBe(200);
    }
    const chat = await request(
      `http://127.0.0.1:${port}/v1/chat/completions`,
      "POST",
      { Host: REBIND, "Content-Type": "application/json" },
      JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "hi" }] }),
    );
    expect(chat.status).not.toBe(403);
    expect(
      await wsHandshake(port, undefined, {
        path: "/v1/realtime?model=gpt-4o-realtime",
        host: REBIND,
      }),
    ).toMatch(/^HTTP\/1\.1 101/);
  });

  it("allowCrossOrigin and AIMOCK_ALLOW_CROSS_ORIGIN=1 turn the Host check off", async () => {
    let port = await wildcard({ allowCrossOrigin: true });
    expect((await get(port, "/__aimock/journal", REBIND)).status).toBe(200);
    expect(
      await wsHandshake(port, undefined, { path: "/__aimock/journal", host: REBIND }),
    ).not.toMatch(/^HTTP\/1\.1 403/);
    await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
    vi.stubEnv("AIMOCK_ALLOW_CROSS_ORIGIN", "1");
    port = await wildcard();
    expect((await get(port, "/v1/_requests", REBIND)).status).toBe(200);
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

/** Send a raw request line and return the status code and ACAO header. */
function rawRequest(
  port: number,
  target: string,
  origin?: string,
): Promise<{ status: number; acao: string | undefined }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(
        `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
          (origin !== undefined ? `Origin: ${origin}\r\n` : "") +
          "Connection: close\r\n\r\n",
      );
    });
    let data = "";
    socket.on("data", (c: Buffer) => (data += c.toString()));
    socket.on("end", () => {
      const head = data.split("\r\n\r\n")[0].split("\r\n");
      const acao = head
        .find((l) => /^access-control-allow-origin:/i.test(l))
        ?.replace(/^[^:]+:\s*/, "");
      resolve({ status: Number(head[0].split(" ")[1]), acao });
    });
    socket.on("error", reject);
    socket.setTimeout(3000, () => {
      socket.destroy();
      reject(new Error("raw request timeout"));
    });
  });
}

describe("control CORS on every control-surface error", () => {
  const LOCAL = "http://localhost:5173";

  it("reflects an allowed loopback Origin on a 403 for a foreign Host only", async () => {
    instance = await createServer([]);
    const hostOnly = await request(`${instance.url}/__aimock/journal`, "GET", {
      Origin: LOCAL,
      Host: "evil.example.com",
    });
    expect(hostOnly.status).toBe(403);
    expect(hostOnly.headers["access-control-allow-origin"]).toBe(LOCAL);
    expect(JSON.parse(hostOnly.body).error).toMatch(/Host header/);
    const refused: Record<string, string>[] = [
      { Origin: EVIL },
      { Origin: EVIL, Host: "evil.example.com" },
    ];
    for (const headers of refused) {
      const res = await request(`${instance.url}/__aimock/journal`, "GET", headers);
      expect(res.status).toBe(403);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    }
  });

  it("sends control CORS, not *, on an invalid misbehavior header for /v1/_requests", async () => {
    instance = await createServer([], { enableMisbehavior: true });
    for (const path of ["/v1/_requests", "/openai/v1/_requests"]) {
      const local = await request(`${instance.url}${path}`, "GET", {
        Origin: LOCAL,
        "X-Aimock-Misbehavior": "bogus!!",
      });
      expect(local.status).toBe(400);
      expect(local.headers["access-control-allow-origin"]).toBe(LOCAL);
      const bare = await request(`${instance.url}${path}`, "GET", {
        "X-Aimock-Misbehavior": "bogus!!",
      });
      expect(bare.status).toBe(400);
      expect(bare.headers["access-control-allow-origin"]).toBeUndefined();
    }
    const provider = await request(`${instance.url}/v1/models`, "GET", {
      Origin: EVIL,
      "X-Aimock-Misbehavior": "bogus!!",
    });
    expect(provider.status).toBe(400);
    expect(provider.headers["access-control-allow-origin"]).toBe("*");
  });

  it("sends control CORS, not *, on an invalid request target", async () => {
    instance = await createServer([]);
    const port = Number(new URL(instance.url).port);
    expect(await rawRequest(port, "http://[/__aimock/journal", LOCAL)).toEqual({
      status: 400,
      acao: LOCAL,
    });
    expect(await rawRequest(port, "http://[/__aimock/journal", EVIL)).toEqual({
      status: 400,
      acao: undefined,
    });
  });

  it("sends control CORS, not *, when a control handler throws", async () => {
    instance = await createServer([]);
    vi.spyOn(instance.journal, "getAll").mockImplementation(() => {
      throw new Error("boom");
    });
    const local = await request(`${instance.url}/v1/_requests`, "GET", { Origin: LOCAL });
    expect(local.status).toBe(500);
    expect(local.headers["access-control-allow-origin"]).toBe(LOCAL);
    const bare = await request(`${instance.url}/v1/_requests?limit=5`, "GET");
    expect(bare.status).toBe(500);
    expect(bare.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("keeps * on these errors with allowCrossOrigin: true", async () => {
    instance = await createServer([], { allowCrossOrigin: true, enableMisbehavior: true });
    const port = Number(new URL(instance.url).port);
    expect((await rawRequest(port, "http://[/__aimock/journal", EVIL)).acao).toBe("*");
    const bad = await request(`${instance.url}/v1/_requests`, "GET", {
      Origin: EVIL,
      "X-Aimock-Misbehavior": "bogus!!",
    });
    expect(bad.status).toBe(400);
    expect(bad.headers["access-control-allow-origin"]).toBe("*");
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

  it("rejects a non-boolean allowCrossOrigin instead of treating it as truthy", async () => {
    for (const value of ["false", "0", "no", 1, null]) {
      await expect(
        createServer([], { allowCrossOrigin: value as unknown as boolean }),
      ).rejects.toThrow(/allowCrossOrigin must be true or false/);
    }
  });

  it("AIMOCK_ALLOW_CROSS_ORIGIN=1 restores the permissive behaviour", async () => {
    vi.stubEnv("AIMOCK_ALLOW_CROSS_ORIGIN", "1");
    instance = await createServer([]);
    await expectPermissive(instance);
  });

  it("AIMOCK_ALLOW_CROSS_ORIGIN=true restores the permissive behaviour too", async () => {
    vi.stubEnv("AIMOCK_ALLOW_CROSS_ORIGIN", "true");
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

describe("standalone MCPMock and A2AMock stream controls", () => {
  type Standalone = {
    start(): Promise<string>;
    stop(): Promise<void>;
    holdRegistry(): unknown;
  };
  const mocks: Array<[string, (opts?: Record<string, unknown>) => Standalone]> = [
    ["MCPMock", (opts) => new MCPMock(opts)],
    ["A2AMock", (opts) => new A2AMock(opts)],
  ];
  let mock: Standalone | null = null;

  afterEach(async () => {
    if (mock) await mock.stop();
    mock = null;
  });

  for (const [name, make] of mocks) {
    it(`${name}: refuses a cross-origin simple POST before the handler`, async () => {
      mock = make();
      const url = await mock.start();
      const res = await request(`${url}/__aimock/streams/nope/release`, "POST", {
        Origin: EVIL,
        "Content-Type": "text/plain",
      });
      expect(res.status).toBe(403);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      expect(JSON.parse(res.body).error).toMatch(/cross-origin access to aimock is disabled/);
    });

    it(`${name}: refuses a public Host and serves local callers`, async () => {
      mock = make();
      const url = await mock.start();
      const host = await request(`${url}/__aimock/streams`, "GET", { Host: "evil.example.com" });
      expect(host.status).toBe(403);
      expect(JSON.parse(host.body).error).toMatch(/Host header/);
      const local = await request(`${url}/__aimock/streams`, "GET");
      expect(local.status).toBe(200);
      for (const origin of ["http://localhost:5173", "http://app.localhost:3000"]) {
        const loopback = await request(`${url}/__aimock/streams`, "GET", { Origin: origin });
        expect(loopback.status, origin).toBe(200);
      }
    });

    it(`${name}: lets a loopback page read a refusal for its Host`, async () => {
      mock = make();
      const url = await mock.start();
      const local = "http://localhost:5173";
      const res = await request(`${url}/__aimock/streams`, "GET", {
        Host: "evil.example.com",
        Origin: local,
      });
      expect(res.status).toBe(403);
      expect(res.headers["access-control-allow-origin"]).toBe(local);
      expect(res.headers.vary).toBe("Origin");
      expect(JSON.parse(res.body).error).toMatch(/Host header/);
      const foreign = await request(`${url}/__aimock/streams`, "GET", {
        Host: "evil.example.com",
        Origin: EVIL,
      });
      expect(foreign.status).toBe(403);
      expect(foreign.headers["access-control-allow-origin"]).toBeUndefined();
    });

    it(`${name}: logs each refused control request`, async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        mock = make();
        const url = await mock.start();
        await request(`${url}/__aimock/streams`, "GET", { Host: "evil.example.com" });
        await request(`${url}/__aimock/reset`, "POST", { Origin: EVIL });
        const lines = warn.mock.calls.map((c) => c.join(" "));
        expect(lines).toEqual([
          expect.stringMatching(
            new RegExp(`^${name}: GET /__aimock/streams: Forbidden: Host header`),
          ),
          expect.stringMatching(
            new RegExp(`^${name}: POST /__aimock/reset: Forbidden: cross-origin access`),
          ),
        ]);
        // An allowed control request logs nothing.
        warn.mockClear();
        await request(`${url}/__aimock/streams`, "GET");
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it(`${name}: honours allowCrossOrigin and allowedHosts`, async () => {
      mock = make({ allowCrossOrigin: true });
      let url = await mock.start();
      expect((await request(`${url}/__aimock/streams`, "GET", { Origin: EVIL })).status).toBe(200);
      await mock.stop();
      mock = make({ allowedHosts: ["mock.example.com"] });
      url = await mock.start();
      const res = await request(`${url}/__aimock/streams`, "GET", { Host: "mock.example.com" });
      expect(res.status).toBe(200);
    });

    it(`${name}: honours AIMOCK_ALLOW_CROSS_ORIGIN and AIMOCK_ALLOWED_HOSTS`, async () => {
      vi.stubEnv("AIMOCK_ALLOW_CROSS_ORIGIN", "1");
      mock = make();
      let url = await mock.start();
      expect((await request(`${url}/__aimock/streams`, "GET", { Origin: EVIL })).status).toBe(200);
      await mock.stop();
      vi.stubEnv("AIMOCK_ALLOW_CROSS_ORIGIN", "");
      vi.stubEnv("AIMOCK_ALLOWED_HOSTS", "mock.example.com");
      mock = make();
      url = await mock.start();
      const res = await request(`${url}/__aimock/streams`, "GET", { Host: "mock.example.com" });
      expect(res.status).toBe(200);
    });

    it(`${name}: rejects a non-boolean allowCrossOrigin at start`, async () => {
      for (const value of ["false", "0", "no"]) {
        const bad = make({ allowCrossOrigin: value });
        await expect(bad.start()).rejects.toThrow(/allowCrossOrigin must be true or false/);
      }
    });

    it(`${name}: answers a Host header that will not parse with 403 and stays up`, async () => {
      mock = make();
      const url = await mock.start();
      const port = Number(new URL(url).port);
      for (const host of ["a b", "[", "foo:99999", ""]) {
        expect(await rawStatusLine(port, "/__aimock/streams", `Host: ${host}\r\n`)).toMatch(
          / 403 /,
        );
      }
      expect((await request(`${url}/__aimock/streams`, "GET")).status).toBe(200);
    });

    it(`${name}: answers a request target that will not parse with 400 and stays up`, async () => {
      mock = make();
      const url = await mock.start();
      const port = Number(new URL(url).port);
      for (const target of ["http://[/__aimock/streams", "http://a:99999/"]) {
        expect(await rawStatusLine(port, target, "Host: localhost\r\n")).toMatch(/ 400 /);
      }
      expect((await request(`${url}/__aimock/streams`, "GET")).status).toBe(200);
    });

    it(`${name}: answers an unparseable target with control CORS and JSON`, async () => {
      mock = make();
      const url = await mock.start();
      const port = Number(new URL(url).port);
      const local = "http://localhost:5173";
      const res = await rawResponse(
        port,
        "http://[/__aimock/streams",
        `Host: localhost\r\nOrigin: ${local}\r\n`,
      );
      const [head, body] = res.split("\r\n\r\n");
      expect(head).toMatch(/^HTTP\/1\.1 400 /);
      expect(head).toMatch(/\r\ncontent-type: application\/json\r\n/i);
      expect(head).toMatch(new RegExp(`\r\naccess-control-allow-origin: ${local}\r\n`, "i"));
      expect(body).toContain("Invalid request target");
      const foreign = await rawResponse(
        port,
        "http://[/",
        `Host: localhost\r\nOrigin: ${EVIL}\r\n`,
      );
      expect(foreign).toMatch(/^HTTP\/1\.1 400 /);
      expect(foreign).not.toMatch(/access-control-allow-origin/i);
    });

    it(`${name}: refuses a foreign Host or Origin on every /__aimock path`, async () => {
      mock = make();
      const url = await mock.start();
      const json = { "Content-Type": "application/json" };
      for (const path of ["/__aimock", "/__aimock/reset", "/__aimock/other"]) {
        const host = await request(
          `${url}${path}`,
          "POST",
          { ...json, Host: "evil.example.com" },
          "{}",
        );
        expect(host.status).toBe(403);
        const origin = await request(`${url}${path}`, "POST", { ...json, Origin: EVIL }, "{}");
        expect(origin.status).toBe(403);
      }
    });

    it(`${name}: sends LLMock's control CORS headers and answers a preflight`, async () => {
      mock = make();
      let url = await mock.start();
      const local = "http://localhost:5173";
      const get = await request(`${url}/__aimock/streams`, "GET", { Origin: local });
      expect(get.status).toBe(200);
      expect(get.headers["access-control-allow-origin"]).toBe(local);
      expect(get.headers.vary).toBe("Origin");
      const preflight = await request(`${url}/__aimock/streams/nope/release`, "OPTIONS", {
        Origin: local,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type",
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers["access-control-allow-origin"]).toBe(local);
      expect(preflight.headers["access-control-allow-methods"]).toMatch(/POST/);
      expect(preflight.headers["access-control-allow-headers"]).toBe("*");
      await mock.stop();
      mock = make({ allowCrossOrigin: true });
      url = await mock.start();
      const open = await request(`${url}/__aimock/streams`, "GET", { Origin: EVIL });
      expect(open.headers["access-control-allow-origin"]).toBe("*");
    });

    it(`${name}: a start() rejected for an invalid host name changes no state`, async () => {
      const bad = make({ allowedHosts: ["bad host!"] });
      expect(bad.holdRegistry()).toBeUndefined();
      await expect(bad.start()).rejects.toThrow(/allowedHosts/);
      expect(bad.holdRegistry()).toBeUndefined();
      // As on a mock never started: no server to stop.
      await expect(bad.stop()).rejects.toThrow(/not started/);
    });

    it(`${name}: a start() rejected by a listen error changes no state`, async () => {
      const blocker = net.createServer();
      await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
      const port = (blocker.address() as net.AddressInfo).port;
      try {
        const busy = make({ port });
        await expect(busy.start()).rejects.toMatchObject({ code: "EADDRINUSE" });
        expect(busy.holdRegistry()).toBeUndefined();
        await expect(busy.stop()).rejects.toThrow(/not started/);

        // A run that listened and stopped: its registry stays bound when
        // the next start() fails.
        await new Promise<void>((resolve) => blocker.close(() => resolve()));
        const again = make({ port });
        await again.start();
        await again.stop();
        const previous = again.holdRegistry();
        expect(previous).toBeDefined();
        await new Promise<void>((resolve) => blocker.listen(port, "127.0.0.1", resolve));
        await expect(again.start()).rejects.toMatchObject({ code: "EADDRINUSE" });
        expect(again.holdRegistry()).toBe(previous);
        await expect(again.stop()).rejects.toThrow(/not started/);
      } finally {
        if (blocker.listening) await new Promise<void>((resolve) => blocker.close(() => resolve()));
      }
    });

    it(`${name}: rejects an invalid allowedHosts entry at start`, async () => {
      const bad = make({ allowedHosts: ["*.example.com"] });
      await expect(bad.start()).rejects.toThrow(/allowedHosts/);
    });
  }

  // A plain OPTIONS (no Access-Control-Request-Method) under /__aimock is not
  // a preflight: it goes to the normal handler, as before the lockdown.
  it("MCPMock: record mode forwards a non-preflight OPTIONS upstream", async () => {
    const seen: string[] = [];
    const upstream = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("upstream");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    try {
      const port = (upstream.address() as net.AddressInfo).port;
      const mcp = new MCPMock();
      mcp.enableRecording({ upstream: `http://127.0.0.1:${port}`, proxyOnly: true });
      mock = mcp;
      const url = await mcp.start();
      const local = "http://localhost:5173";
      const variants: Array<Record<string, string>> = [{}, { Origin: local }];
      for (const headers of variants) {
        const res = await request(`${url}/__aimock/custom`, "OPTIONS", headers);
        expect(res.status).toBe(200);
        expect(res.body).toBe("upstream");
      }
      expect(seen).toEqual(["OPTIONS /", "OPTIONS /"]);
      const preflight = await request(`${url}/__aimock/custom`, "OPTIONS", {
        Origin: local,
        "Access-Control-Request-Method": "POST",
      });
      expect(preflight.status).toBe(204);
      expect(seen).toHaveLength(2);
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  // A relayed response keeps the upstream's CORS headers alone, as before
  // the lockdown; the control set is never mixed in.
  it("MCPMock: record mode relays only the upstream's CORS headers", async () => {
    const upstream = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "https://upstream.example",
        });
        res.end('{"jsonrpc":"2.0","id":1,"result":{}}');
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    try {
      const port = (upstream.address() as net.AddressInfo).port;
      const mcp = new MCPMock();
      mcp.enableRecording({ upstream: `http://127.0.0.1:${port}`, proxyOnly: true });
      mock = mcp;
      const url = await mcp.start();
      const local = "http://localhost:5173";
      const res = await request(
        `${url}/__aimock/x`,
        "POST",
        { Origin: local, "Content-Type": "application/json" },
        '{"jsonrpc":"2.0","id":1,"method":"ping"}',
      );
      expect(res.status).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBe("https://upstream.example");
      expect(res.headers["vary"]).toBeUndefined();
      expect(res.headers["access-control-allow-methods"]).toBeUndefined();
      expect(res.headers["access-control-allow-headers"]).toBeUndefined();
      expect(res.headers["access-control-expose-headers"]).toBeUndefined();
      // A stream hold route is still answered locally, with control CORS.
      const control = await request(`${url}/__aimock/streams`, "GET", { Origin: local });
      expect(control.status).toBe(200);
      expect(control.headers["access-control-allow-origin"]).toBe(local);
      expect(control.headers["vary"]).toBe("Origin");
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("A2AMock: a non-preflight OPTIONS reaches the normal handler", async () => {
    const a2a = new A2AMock();
    const seen: string[] = [];
    // Observe the handler; it answers no OPTIONS itself, so answer here.
    vi.spyOn(a2a, "handleRequest").mockImplementation(async (req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.writeHead(299);
      res.end();
      return true;
    });
    mock = a2a;
    const url = await a2a.start();
    const local = "http://localhost:5173";
    expect((await request(`${url}/__aimock/streams`, "OPTIONS")).status).toBe(299);
    const noMethod = await request(`${url}/__aimock/other`, "OPTIONS", { Origin: local });
    expect(noMethod.status).toBe(299);
    expect(seen).toEqual(["OPTIONS /__aimock/streams", "OPTIONS /__aimock/other"]);
    const preflight = await request(`${url}/__aimock/other`, "OPTIONS", {
      Origin: local,
      "Access-Control-Request-Method": "POST",
    });
    expect(preflight.status).toBe(204);
    expect(seen).toHaveLength(2);
  });
});

describe("control API refusal messages", () => {
  type Target = { start(): Promise<string>; stop(): Promise<void> };
  const targets: Array<[string, () => Target]> = [
    [
      "LLMock",
      () => {
        let inst: ServerInstance | null = null;
        return {
          async start() {
            inst = await createServer([]);
            return inst.url;
          },
          async stop() {
            if (inst) await new Promise<void>((resolve) => inst!.server.close(() => resolve()));
          },
        };
      },
    ],
    ["MCPMock", () => new MCPMock()],
    ["A2AMock", () => new A2AMock()],
  ];
  // C0 controls, DEL, C1 controls and the line and paragraph separators.
  // eslint-disable-next-line no-control-regex -- matching control chars is the point
  const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
  let target: Target | null = null;

  afterEach(async () => {
    if (target) await target.stop();
    target = null;
  });

  async function refusal(headers: Record<string, string>): Promise<string> {
    const url = await target!.start();
    const res = await request(`${url}/__aimock/streams`, "GET", headers);
    expect(res.status).toBe(403);
    return (JSON.parse(res.body) as { error: string }).error;
  }

  for (const [name, make] of targets) {
    it(`${name}: names the refused Origin and every way to allow it`, async () => {
      target = make();
      const error = await refusal({ Origin: EVIL });
      expect(error).toContain('Origin "https://evil.example"');
      expect(error).toContain("--allow-cross-origin");
      expect(error).toContain("allowCrossOrigin option");
      expect(error).toContain("AIMOCK_ALLOW_CROSS_ORIGIN=1");
    });

    it(`${name}: names the refused Host and every way to allow it`, async () => {
      target = make();
      const error = await refusal({ Host: "evil.example.com:8080" });
      expect(error).toContain('Host header "evil.example.com:8080"');
      expect(error).toContain("--allowed-hosts");
      expect(error).toContain("allowedHosts option");
      expect(error).toContain("AIMOCK_ALLOWED_HOSTS");
    });

    it(`${name}: cuts a long refused Origin to a bounded length`, async () => {
      target = make();
      const error = await refusal({ Origin: `https://${"a".repeat(5120)}.example` });
      expect(error).toContain(`Origin "https://${"a".repeat(192)}..."`);
      expect(error.length).toBeLessThan(500);
    });

    it(`${name}: strips control characters from a refused Origin or Host`, async () => {
      target = make();
      const origin = await refusal({ Origin: "https://ev\til\x85\x9b[31m.example" });
      expect(origin).not.toMatch(CONTROL);
      expect(origin).toContain('Origin "https://evil[31m.example"');
      // LLMock answers such a Host 400 (invalid request target) before the check.
      if (name === "LLMock") return;
      await target.stop();
      target = make();
      const host = await refusal({ Host: "ev\til\x9b.example.com" });
      expect(host).not.toMatch(CONTROL);
      expect(host).toContain('Host header "evil.example.com"');
    });
  }
});

describe("control-access scope: standalone mock endpoints outside /__aimock", () => {
  // The gate covers only /__aimock paths. MCP and A2A clients in Docker or
  // Kubernetes reach a standalone mock through a public Host name and may be
  // browser pages on another origin, so the normal endpoints must stay open.
  const foreign = { Host: "evil.example.com", Origin: EVIL };
  let mcp: MCPMock | null = null;
  let a2a: A2AMock | null = null;

  afterEach(async () => {
    const started = [mcp, a2a];
    mcp = null;
    a2a = null;
    for (const mock of started) if (mock) await mock.stop();
  });

  it("MCPMock: serves the MCP endpoint to a foreign Host and Origin", async () => {
    const mock = new MCPMock();
    const url = await mock.start();
    mcp = mock;
    const res = await request(
      `${url}/`,
      "POST",
      { ...foreign, "Content-Type": "application/json", Accept: "application/json" },
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    );
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).result.serverInfo).toBeDefined();
  });

  it("A2AMock: serves the agent card to a foreign Host and Origin", async () => {
    const mock = new A2AMock().registerAgent({ name: "scope-agent" });
    const url = await mock.start();
    a2a = mock;
    const res = await request(`${url}/.well-known/agent-card.json`, "GET", foreign);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).name).toBe("scope-agent");
  });
});

describe("control access: bind host, Origin scheme and unparseable targets", () => {
  it("allows the bind host name as Host when it is a public dotted name", async () => {
    // A dotted, public-looking name is allowed only through the bind-host
    // entry. Resolve it to loopback so the server can listen on it.
    const BIND = "aimock.bind.example";
    machineHostName.value = "devbox.corp.example.com";
    const realLookup = dns.lookup;
    const lookup = vi.spyOn(dns, "lookup").mockImplementation(((
      hostname: string,
      options: unknown,
      callback?: unknown,
    ) => {
      const cb = (typeof options === "function" ? options : callback) as (
        err: Error | null,
        address: string | dns.LookupAddress[],
        family?: number,
      ) => void;
      if (hostname !== BIND) {
        return (realLookup as (...args: unknown[]) => void)(hostname, options, callback);
      }
      if (typeof options === "object" && (options as { all?: boolean } | null)?.all === true) {
        cb(null, [{ address: "127.0.0.1", family: 4 }]);
      } else {
        cb(null, "127.0.0.1", 4);
      }
    }) as typeof dns.lookup);
    try {
      instance = await createServer([], { host: BIND });
    } finally {
      lookup.mockRestore();
    }
    const port = (instance.server.address() as net.AddressInfo).port;
    const get = (host: string): Promise<Reply> =>
      request(`http://127.0.0.1:${port}/__aimock/journal`, "GET", { Host: host });
    expect((await get(`${BIND}:${port}`)).status).toBe(200);
    expect((await get("other.bind.example")).status).toBe(403);
  });

  // Loopback Origins are http and https only (README "Local-only control API").
  for (const origin of [
    "ws://localhost:1234",
    "wss://127.0.0.1",
    "chrome-extension://localhost",
    "file://127.0.0.1",
  ]) {
    it(`rejects the non-http(s) loopback-looking Origin ${origin}`, async () => {
      instance = await createServer([]);
      const res = await request(`${instance.url}/__aimock/journal`, "GET", { Origin: origin });
      expect(res.status).toBe(403);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    });
  }

  it("sends control CORS, not *, when the top-level catch gets an unparseable target", async () => {
    // A fault in the 400 path for an unparseable target rejects the request
    // handler, so routeError gets the raw target, which will not parse.
    instance = await createServer([]);
    const port = Number(new URL(instance.url).port);
    const error = vi.spyOn(Logger.prototype, "error").mockImplementationOnce(() => {
      throw new Error("logger fault");
    });
    try {
      expect(await rawRequest(port, "http://[/__aimock/journal", EVIL)).toEqual({
        status: 500,
        acao: undefined,
      });
      expect(error).toHaveBeenCalledTimes(2);
    } finally {
      error.mockRestore();
    }
  });
});
