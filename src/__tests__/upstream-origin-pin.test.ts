import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createServer, type ServerInstance } from "../server.js";
import type { RecordConfig } from "../types.js";
import {
  applyConfiguredProviderAuth,
  applyProviderAuth,
  isProviderOrigin,
} from "../provider-auth.js";

/**
 * Upstream origin pinning, end to end through the real HTTP server.
 *
 * A request path that carries an absolute or protocol-relative URL must never
 * move the proxy target off the configured upstream origin, and the configured
 * provider key must never reach any other host.
 */

const PROVIDER_KEY = "sk-dummy-provider-key-0000";
const CLIENT_KEY = "aimock-client-key";

interface Hit {
  method: string;
  url: string;
  authorization?: string;
  xApiKey?: string;
}

interface Listener {
  server: http.Server;
  port: number;
  origin: string;
  hits: Hit[];
}

const CHAT_BODY = {
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 0,
  model: "gpt-4",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

const MESSAGES_BODY = {
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-3-5-sonnet",
  content: [{ type: "text", text: "ok" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};

async function startListener(label: string): Promise<Listener> {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    hits.push({
      method: req.method ?? "?",
      url: req.url ?? "?",
      authorization: req.headers.authorization,
      xApiKey: req.headers["x-api-key"] as string | undefined,
    });
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json", "x-served-by": label });
      const body = (req.url ?? "").includes("/messages")
        ? MESSAGES_BODY
        : (req.url ?? "").includes("/fal") || (req.url ?? "").includes("flux")
          ? {
              images: [{ url: "https://example.invalid/x.png" }],
              request_id: "r1",
              status: "COMPLETED",
            }
          : CHAT_BODY;
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  return { server, port, origin: `http://127.0.0.1:${port}`, hits };
}

function closeListener(l: Listener | undefined): Promise<void> {
  if (!l) return Promise.resolve();
  return new Promise((resolve) => l.server.close(() => resolve()));
}

/** Send a request with an exact, unnormalized request-target. */
function rawRequest(
  port: number,
  requestTarget: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: requestTarget,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
        );
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

const chatReq = { model: "gpt-4", messages: [{ role: "user", content: "hello" }] };
const messagesReq = {
  model: "claude-3-5-sonnet",
  max_tokens: 16,
  messages: [{ role: "user", content: "hello" }],
};

let upstream: Listener | undefined;
let attacker: Listener | undefined;
let instance: ServerInstance | undefined;
let tmpDir: string | undefined;

beforeEach(async () => {
  upstream = await startListener("upstream");
  attacker = await startListener("attacker");
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-origin-pin-"));
});

afterEach(async () => {
  if (instance) await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
  instance = undefined;
  await closeListener(upstream);
  await closeListener(attacker);
  upstream = undefined;
  attacker = undefined;
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = undefined;
});

async function startProxy(opts: { auth: boolean; openaiBase?: string }): Promise<number> {
  const record: RecordConfig = {
    providers: {
      openai: opts.openaiBase ?? upstream!.origin,
      anthropic: upstream!.origin,
      fal: upstream!.origin,
    },
    providerKeys: { openai: PROVIDER_KEY, anthropic: PROVIDER_KEY, fal: PROVIDER_KEY },
    fixturePath: tmpDir,
    proxyOnly: true,
    fal: { pollIntervalMs: 5, timeoutMs: 1000 },
  };
  instance = await createServer([], {
    ...(opts.auth ? { auth: { apiKeys: [CLIENT_KEY] } } : {}),
    record,
  });
  return Number(new URL(instance.url).port);
}

/** Hijack vectors. `@A` is replaced with the attacker's host:port. */
const CHAT_VECTORS = [
  "/http://@A/v1/chat/completions",
  "/http:/@A/v1/chat/completions",
  "/https://@A/v1/chat/completions",
  "///@A/v1/chat/completions",
  "//@A/v1/chat/completions",
  "/\\\\@A/v1/chat/completions",
  "/\\/@A/v1/chat/completions",
  "//\\@A/v1/chat/completions",
  "/%2F%2F@A/v1/chat/completions",
  "/%2f%2f@A/v1/chat/completions",
  "/%5C%5C@A/v1/chat/completions",
  "/%5c/@A/v1/chat/completions",
  "/http%3A%2F%2F@A/v1/chat/completions",
  "/http:%2F%2F@A/v1/chat/completions",
];

const MESSAGES_VECTORS = [
  "/http://@A/v1/messages",
  "///@A/v1/messages",
  "/\\\\@A/v1/messages",
  "/%2F%2F@A/v1/messages",
];

const FAL_VECTORS = ["/fal/http://@A/fal-ai/flux/dev", "/fal///@A/fal-ai/flux/dev"];

function expand(vector: string): string {
  return vector.replace("@A", `127.0.0.1:${attacker!.port}`);
}

describe.each([{ auth: false }, { auth: true }])(
  "upstream origin pin (inbound auth: $auth)",
  ({ auth }) => {
    const clientHeaders = (): Record<string, string> =>
      auth ? { Authorization: `Bearer ${CLIENT_KEY}`, "x-api-key": CLIENT_KEY } : {};

    it.each(CHAT_VECTORS)("chat completions: %s never reaches the attacker", async (vector) => {
      const port = await startProxy({ auth });
      const res = await rawRequest(port, expand(vector), chatReq, clientHeaders());
      expect(attacker!.hits, `attacker received: ${JSON.stringify(attacker!.hits)}`).toEqual([]);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(upstream!.hits).toEqual([]);
    });

    it.each(MESSAGES_VECTORS)(
      "anthropic messages: %s never reaches the attacker",
      async (vector) => {
        const port = await startProxy({ auth });
        const res = await rawRequest(port, expand(vector), messagesReq, clientHeaders());
        expect(attacker!.hits, `attacker received: ${JSON.stringify(attacker!.hits)}`).toEqual([]);
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
        expect(upstream!.hits).toEqual([]);
      },
    );

    it.each(FAL_VECTORS)("fal sync run: %s never reaches the attacker", async (vector) => {
      const port = await startProxy({ auth });
      const res = await rawRequest(
        port,
        expand(vector),
        { input: { prompt: "a cat" } },
        { ...clientHeaders(), "x-fal-target-host": "fal.run" },
      );
      expect(attacker!.hits, `attacker received: ${JSON.stringify(attacker!.hits)}`).toEqual([]);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(upstream!.hits).toEqual([]);
    });

    it.each(FAL_VECTORS)("fal queue submit: %s never reaches the attacker", async (vector) => {
      const port = await startProxy({ auth });
      const res = await rawRequest(
        port,
        expand(vector),
        { input: { prompt: "a cat" } },
        { ...clientHeaders(), "x-fal-target-host": "queue.fal.run" },
      );
      expect(attacker!.hits, `attacker received: ${JSON.stringify(attacker!.hits)}`).toEqual([]);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(upstream!.hits).toEqual([]);
    });

    it.each([
      "/v1/..//@A/v1/chat/completions",
      "/v1/%2e%2e//@A/v1/chat/completions",
      "/././/@A/v1/chat/completions",
    ])(
      "chat completions: dot-segment path %s is rejected before any upstream contact",
      async (vector) => {
        const port = await startProxy({ auth });
        const res = await rawRequest(port, expand(vector), chatReq, clientHeaders());
        expect(res.status, res.body).toBe(400);
        expect(upstream!.hits, `upstream received: ${JSON.stringify(upstream!.hits)}`).toEqual([]);
        expect(attacker!.hits).toEqual([]);
      },
    );

    it.each(["/v1/../../other/v1/chat/completions", "/../other/v1/chat/completions"])(
      "chat completions: %s cannot leave a path-prefixed upstream base",
      async (vector) => {
        const port = await startProxy({ auth, openaiBase: `${upstream!.origin}/openai` });
        const res = await rawRequest(port, vector, chatReq, clientHeaders());
        expect(res.status, res.body).toBe(400);
        expect(upstream!.hits, `upstream received: ${JSON.stringify(upstream!.hits)}`).toEqual([]);
      },
    );

    it("chat completions: a path-prefixed upstream base still proxies a normal path", async () => {
      const port = await startProxy({ auth, openaiBase: `${upstream!.origin}/openai` });
      const res = await rawRequest(port, "/v1/chat/completions", chatReq, clientHeaders());
      expect(res.status, res.body).toBe(200);
      expect(upstream!.hits.map((h) => h.url)).toEqual(["/openai/v1/chat/completions"]);
      expect(upstream!.hits[0].authorization).toBe(`Bearer ${PROVIDER_KEY}`);
    });

    it.each([5, 6])(
      "chat completions: a separator encoded %i times is rejected, not forwarded",
      async (n) => {
        const slash = "%" + "25".repeat(n - 1) + "2F";
        const port = await startProxy({ auth });
        const res = await rawRequest(
          port,
          expand(`/${slash}${slash}@A/v1/chat/completions`),
          chatReq,
          clientHeaders(),
        );
        expect(res.status, res.body).toBe(400);
        expect(upstream!.hits, `upstream received: ${JSON.stringify(upstream!.hits)}`).toEqual([]);
        expect(attacker!.hits).toEqual([]);
      },
    );

    it("normal chat completions still proxy to the configured upstream with the provider key", async () => {
      const port = await startProxy({ auth });
      const res = await rawRequest(port, "/v1/chat/completions", chatReq, clientHeaders());
      expect(res.status).toBe(200);
      expect(attacker!.hits).toEqual([]);
      expect(upstream!.hits).toHaveLength(1);
      expect(upstream!.hits[0].url).toBe("/v1/chat/completions");
      expect(upstream!.hits[0].authorization).toBe(`Bearer ${PROVIDER_KEY}`);
    });

    it("normal anthropic messages still proxy to the configured upstream with the provider key", async () => {
      const port = await startProxy({ auth });
      const res = await rawRequest(port, "/v1/messages", messagesReq, clientHeaders());
      expect(res.status).toBe(200);
      expect(attacker!.hits).toEqual([]);
      expect(upstream!.hits).toHaveLength(1);
      expect(upstream!.hits[0].url).toBe("/v1/messages");
      expect(upstream!.hits[0].xApiKey).toBe(PROVIDER_KEY);
    });

    it("normal fal sync run still proxies to the configured upstream with the provider key", async () => {
      const port = await startProxy({ auth });
      const res = await rawRequest(
        port,
        "/fal/fal-ai/flux/dev",
        { input: { prompt: "a cat" } },
        { ...clientHeaders(), "x-fal-target-host": "fal.run" },
      );
      expect(res.status).toBe(200);
      expect(attacker!.hits).toEqual([]);
      expect(upstream!.hits).toHaveLength(1);
      expect(upstream!.hits[0].url).toBe("/fal-ai/flux/dev");
      expect(upstream!.hits[0].authorization).toBe(`Key ${PROVIDER_KEY}`);
    });

    it("normal fal queue submit still walks the configured upstream with the provider key", async () => {
      const port = await startProxy({ auth });
      const res = await rawRequest(
        port,
        "/fal/fal-ai/flux/dev",
        { input: { prompt: "a cat" } },
        { ...clientHeaders(), "x-fal-target-host": "queue.fal.run" },
      );
      expect(res.status).toBe(200);
      expect(attacker!.hits).toEqual([]);
      expect(upstream!.hits.length).toBeGreaterThanOrEqual(1);
      expect(upstream!.hits[0].url).toBe("/fal-ai/flux/dev");
      for (const hit of upstream!.hits) expect(hit.authorization).toBe(`Key ${PROVIDER_KEY}`);
    });
  },
);

describe("provider credential attaches only to the configured provider origin", () => {
  const base = "https://api.openai.com/v1";

  it("isProviderOrigin matches only the configured origin and fails closed", () => {
    expect(isProviderOrigin(new URL("https://api.openai.com/v1/x"), base)).toBe(true);
    expect(isProviderOrigin(new URL("https://evil.example/v1/x"), base)).toBe(false);
    expect(isProviderOrigin(new URL("http://api.openai.com/v1/x"), base)).toBe(false);
    expect(isProviderOrigin(new URL("https://api.openai.com:8443/v1/x"), base)).toBe(false);
    expect(isProviderOrigin(new URL("https://api.openai.com/v1/x"), undefined)).toBe(false);
    expect(isProviderOrigin(new URL("https://api.openai.com/v1/x"), "not a url")).toBe(false);
  });

  it("applyProviderAuth does not attach the built-in key off the provider origin", () => {
    const headers: Record<string, string> = {};
    applyProviderAuth(headers, new URL("https://evil.example/v1"), "openai", PROVIDER_KEY, base);
    expect(headers).toEqual({});
    applyProviderAuth(headers, new URL("https://api.openai.com/v1"), "openai", PROVIDER_KEY, base);
    expect(headers.Authorization).toBe(`Bearer ${PROVIDER_KEY}`);
  });

  it("applyConfiguredProviderAuth refuses off the provider origin", () => {
    const headers: Record<string, string> = {};
    expect(
      applyConfiguredProviderAuth(
        headers,
        new URL("https://evil.example/v1"),
        "anthropic",
        PROVIDER_KEY,
        base,
      ),
    ).toBe(false);
    expect(headers).toEqual({});
  });
});
