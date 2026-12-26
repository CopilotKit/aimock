import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createServer, type ServerInstance } from "../server.js";
import type { RecordConfig } from "../types.js";
import { strictNoMatchLogLine } from "../helpers.js";
import { Journal } from "../journal.js";
import { noteMatchedInboundSecret, redactMatchedSecrets } from "../matched-secret-redaction.js";
import {
  redactCredentialQuery,
  redactUrlCredentials,
  redactUrlUserinfo,
} from "../credential-query.js";

/**
 * Credential query parameters (`?key=` and friends) on proxy routes: never in
 * a log line. `key` is not forwarded upstream when inbound auth is on (it is
 * an aimock test credential). With auth off forwarding is unchanged. Every
 * other parameter is forwarded unchanged.
 */

const CANARY = "CANARY123";
const CLIENT_KEY = "aimock-client-key";
const PROVIDER_KEY = "configured-provider-key";

interface Hit {
  url: string;
  googKey?: string;
  xApiKey?: string;
}

const GEMINI_BODY = {
  candidates: [
    { content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP", index: 0 },
  ],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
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

let upstream: http.Server | undefined;
let upstreamOrigin = "";
let hits: Hit[] = [];
let instance: ServerInstance | undefined;
let tmpDir: string | undefined;
let logged: string[] = [];

beforeEach(async () => {
  hits = [];
  logged = [];
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  }
  upstream = http.createServer((req, res) => {
    hits.push({
      url: req.url ?? "",
      googKey: req.headers["x-goog-api-key"] as string | undefined,
      xApiKey: req.headers["x-api-key"] as string | undefined,
    });
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify((req.url ?? "").includes("/messages") ? MESSAGES_BODY : GEMINI_BODY));
    });
  });
  await new Promise<void>((resolve) => upstream!.listen(0, "127.0.0.1", resolve));
  upstreamOrigin = `http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}`;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-cred-query-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (instance) await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
  instance = undefined;
  if (upstream) await new Promise<void>((resolve) => upstream!.close(() => resolve()));
  upstream = undefined;
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = undefined;
});

async function startProxy(auth: boolean, accessLog?: boolean): Promise<number> {
  const record: RecordConfig = {
    providers: { gemini: upstreamOrigin, anthropic: upstreamOrigin },
    providerKeys: { gemini: PROVIDER_KEY, anthropic: PROVIDER_KEY },
    fixturePath: tmpDir,
    proxyOnly: true,
  };
  instance = await createServer([], {
    ...(auth ? { auth: { apiKeys: [CLIENT_KEY] } } : {}),
    ...(accessLog === undefined ? {} : { accessLog }),
    record,
    logLevel: "debug",
  });
  return Number(new URL(instance.url).port);
}

function post(
  port: number,
  target: string,
  body: unknown,
  headers: Record<string, string>,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: target,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
          ...headers,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

const GEMINI_TARGET = `/v1beta/models/gemini-2.5-flash:generateContent?key=${CANARY}&testId=keep-me&alt=json`;
const GEMINI_BODY_REQ = { contents: [{ role: "user", parts: [{ text: "hello" }] }] };

describe("credential query params on proxy routes", () => {
  it("Gemini, inbound auth on: ?key= is neither logged nor forwarded; testId is kept", async () => {
    const port = await startProxy(true);
    const status = await post(port, GEMINI_TARGET, GEMINI_BODY_REQ, {
      "x-goog-api-key": CLIENT_KEY,
    });
    expect(status).toBe(200);
    expect(hits).toHaveLength(1);
    expect(hits[0].url).not.toContain(CANARY);
    expect(hits[0].url).not.toMatch(/[?&]key=/);
    expect(hits[0].url).toContain("testId=keep-me");
    expect(hits[0].url).toContain("alt=json");
    // The configured provider key still authenticates upstream, in the header.
    expect(hits[0].googKey).toBe(PROVIDER_KEY);
    expect(logged.some((line) => line.includes("NO FIXTURE MATCH"))).toBe(true);
    expect(logged.join("\n")).not.toContain(CANARY);
  });

  it("Gemini, inbound auth off: a real caller ?key= is forwarded but never logged", async () => {
    const port = await startProxy(false);
    const status = await post(port, GEMINI_TARGET, GEMINI_BODY_REQ, {});
    expect(status).toBe(200);
    expect(hits).toHaveLength(1);
    expect(hits[0].url).toContain(`key=${CANARY}`);
    expect(hits[0].url).toContain("testId=keep-me");
    expect(logged.some((line) => line.includes("NO FIXTURE MATCH"))).toBe(true);
    expect(logged.join("\n")).not.toContain(CANARY);
  });

  it("Gemini, inbound auth off: forwarding is unchanged (a dummy ?key= is forwarded as before)", async () => {
    const port = await startProxy(false);
    const target = "/v1beta/models/gemini-2.5-flash:generateContent?key=sk-aimock-dummy&alt=json";
    const status = await post(port, target, GEMINI_BODY_REQ, {});
    expect(status).toBe(200);
    expect(hits).toHaveLength(1);
    expect(hits[0].url).toBe(target);
    expect(hits[0].googKey).toBe(PROVIDER_KEY);
  });

  it("Anthropic, inbound auth on: only `key` is dropped; credential-looking params are forwarded, never logged (P2)", async () => {
    const port = await startProxy(true, true);
    const target = `/v1/messages?key=${CANARY}&api_key=${CANARY}&token=${CANARY}&beta=true`;
    const status = await post(
      port,
      target,
      { model: "claude-3-5-sonnet", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
      { "x-api-key": CLIENT_KEY },
    );
    expect(status).toBe(200);
    expect(hits).toHaveLength(1);
    // The spec drops `key` only: other names are ordinary parameters of some APIs.
    expect(hits[0].url).toBe(`/v1/messages?api_key=${CANARY}&token=${CANARY}&beta=true`);
    expect(hits[0].xApiKey).toBe(PROVIDER_KEY);
    expect(logged.some((line) => line.includes("[aimock] access"))).toBe(true);
    expect(logged.join("\n")).not.toContain(CANARY);
  });

  it("inbound auth on: ordinary `token` and `signature` params reach the upstream (P2)", async () => {
    const port = await startProxy(true);
    const target =
      "/v1beta/models/gemini-2.5-flash:generateContent?token=page-2&signature=public-hash&alt=json";
    const status = await post(port, target, GEMINI_BODY_REQ, { "x-goog-api-key": CLIENT_KEY });
    expect(status).toBe(200);
    expect(hits).toHaveLength(1);
    expect(hits[0].url).toBe(target);
  });

  it("inbound auth on: `KEY`, `k%65y` and a control-suffixed `key%00` are dropped and never logged (P3, P6)", async () => {
    const port = await startProxy(true, true);
    const target = `/v1beta/models/gemini-2.5-flash:generateContent?KEY=${CANARY}1&k%65y=${CANARY}2&key%00=${CANARY}3&key%1F=${CANARY}4&alt=json`;
    const status = await post(port, target, GEMINI_BODY_REQ, { "x-goog-api-key": CLIENT_KEY });
    expect(status).toBe(200);
    expect(hits).toHaveLength(1);
    expect(hits[0].url).toBe("/v1beta/models/gemini-2.5-flash:generateContent?alt=json");
    const access = logged.filter((line) => line.includes("[aimock] access"));
    expect(access).toHaveLength(1);
    expect(access[0]).toContain("key%00=[REDACTED]");
    expect(logged.join("\n")).not.toContain(CANARY);
  });

  it("the forwarding rule is unchanged by the log-redaction name variants, on real requests", async () => {
    const base = "/v1beta/models/gemini-2.5-flash:generateContent";
    const query = "?$key=a&key[]=b;key=c&key=d&password=e&client_secret=f&api-key=g&alt=json";
    // Inbound auth off: everything is forwarded byte for byte.
    let port = await startProxy(false);
    expect(await post(port, `${base}${query}`, GEMINI_BODY_REQ, {})).toBe(200);
    await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
    instance = undefined;
    // Inbound auth on, through the server's real auth check: only the part
    // named `key` is dropped. The variants that log redaction masks ($key,
    // key[], a `;key` inside a part) and the other credential names are still
    // forwarded, because none of their values is the matched secret.
    port = await startProxy(true);
    expect(
      await post(port, `${base}${query}`, GEMINI_BODY_REQ, { "x-goog-api-key": CLIENT_KEY }),
    ).toBe(200);
    expect(hits.map((hit) => hit.url)).toEqual([
      `${base}${query}`,
      `${base}?$key=a&key[]=b;key=c&password=e&client_secret=f&api-key=g&alt=json`,
    ]);
  });
});

describe("the matched inbound secret is never forwarded upstream (X1)", () => {
  // A named key whose secret is a canary: the request authenticates with it,
  // then repeats it in the query under names other than `key`.
  const NAMED_SECRET = "named-canary-secret-7f3a";

  async function startNamedProxy(): Promise<number> {
    const record: RecordConfig = {
      providers: { gemini: upstreamOrigin },
      providerKeys: { gemini: PROVIDER_KEY },
      fixturePath: tmpDir,
      proxyOnly: true,
    };
    instance = await createServer([], {
      auth: { apiKeys: [CLIENT_KEY], keys: [{ id: "canary", secret: NAMED_SECRET }] },
      record,
    });
    return Number(new URL(instance.url).port);
  }

  const BASE = "/v1beta/models/gemini-2.5-flash:generateContent";

  it("drops every parameter whose value is the matched secret, in any spelling of its name", async () => {
    const port = await startNamedProxy();
    const variants = [
      `?api_key=${NAMED_SECRET}&alt=json`,
      `?key[]=${NAMED_SECRET}&alt=json`,
      `?key%5B%5D=${NAMED_SECRET}&alt=json`,
      `?$key=${NAMED_SECRET}&alt=json`,
      `?alt=json;key=${NAMED_SECRET}`,
      `??key=${NAMED_SECRET}&alt=json`,
      `?alt=json&?key=${NAMED_SECRET}`,
      `?x=${encodeURIComponent(NAMED_SECRET)}&alt=json`,
    ];
    for (const query of variants) {
      const status = await post(port, `${BASE}${query}`, GEMINI_BODY_REQ, {
        "x-goog-api-key": NAMED_SECRET,
      });
      expect(status, query).toBe(200);
    }
    expect(hits).toHaveLength(variants.length);
    // Which variants reached the upstream with the secret, by their query
    // shape (the secret itself is masked in the failure message).
    const leaked = variants
      .filter((_, i) => hits[i].url.includes(NAMED_SECRET))
      .map((query) => query.replaceAll(NAMED_SECRET, "<secret>"));
    expect(leaked).toEqual([]);
    // Ordinary parameters still reach the upstream. The `;` form loses its
    // whole part, because the secret sits inside that part's value.
    expect(hits.map((hit) => hit.url)).toEqual([
      `${BASE}?alt=json`,
      `${BASE}?alt=json`,
      `${BASE}?alt=json`,
      `${BASE}?alt=json`,
      BASE,
      `${BASE}?alt=json`,
      `${BASE}?alt=json`,
      `${BASE}?alt=json`,
    ]);
  });

  it("a fragment after the secret does not hide it: the query ends at '#'", async () => {
    // The upstream URL drops the fragment, so `x=<secret>#frag` would reach
    // the upstream as `x=<secret>` if the value ran on to the end of the path.
    const port = await startNamedProxy();
    const status = await post(port, `${BASE}?alt=json&x=${NAMED_SECRET}#frag`, GEMINI_BODY_REQ, {
      "x-goog-api-key": NAMED_SECRET,
    });
    expect(status).toBe(200);
    expect(hits.map((hit) => hit.url)).toEqual([`${BASE}?alt=json`]);
  });

  it("a secret with malformed percent-encoding is matched on its raw text", async () => {
    // `%zz` cannot be decoded: the value is compared as sent.
    const secret = "pct%zz-canary-secret";
    const record: RecordConfig = {
      providers: { gemini: upstreamOrigin },
      providerKeys: { gemini: PROVIDER_KEY },
      fixturePath: tmpDir,
      proxyOnly: true,
    };
    instance = await createServer([], { auth: { apiKeys: [secret] }, record });
    const port = Number(new URL(instance.url).port);
    const status = await post(port, `${BASE}?x=${secret}&alt=json`, GEMINI_BODY_REQ, {
      "x-goog-api-key": secret,
    });
    expect(status).toBe(200);
    expect(hits.map((hit) => hit.url)).toEqual([`${BASE}?alt=json`]);
  });

  it("keeps parameters that do not contain the matched secret, including another key's secret", async () => {
    const port = await startNamedProxy();
    // Authenticated with the named key: CLIENT_KEY is a valid aimock key too,
    // but it is not the secret this request matched, so it is forwarded. A
    // value that only contains the matched secret is dropped (containment).
    const query = `?api_key=${CLIENT_KEY}&token=${NAMED_SECRET}x&note=key%3D${NAMED_SECRET}x&alt=json`;
    const status = await post(port, `${BASE}${query}`, GEMINI_BODY_REQ, {
      "x-goog-api-key": NAMED_SECRET,
    });
    expect(status).toBe(200);
    expect(hits).toHaveLength(1);
    expect(hits[0].url).toBe(`${BASE}?api_key=${CLIENT_KEY}&alt=json`);
  });
});

describe("credential query redaction helpers", () => {
  it("strictNoMatchLogLine redacts credential query values", () => {
    const line = strictNoMatchLogLine("POST", `/v1beta/models/x:generateContent?key=${CANARY}`, 0);
    expect(line).not.toContain(CANARY);
    expect(line).toContain("key=[REDACTED]");
    const skipped = strictNoMatchLogLine("POST", `/v1/x?Access_Token=${CANARY}&testId=t`, 2);
    expect(skipped).not.toContain(CANARY);
    expect(skipped).toContain("testId=t");
  });

  it("redactCredentialQuery masks every credential name, keeps the rest byte for byte", () => {
    expect(redactCredentialQuery("/v1/x")).toBe("/v1/x");
    expect(redactCredentialQuery("/v1/x?a=1%20b&b")).toBe("/v1/x?a=1%20b&b");
    expect(
      redactCredentialQuery(
        `http://h/p?key=${CANARY}&API_KEY=a&apikey=b&token=c&access_token=d&auth=e&signature=f&k%65y=g&alt=sse`,
      ),
    ).toBe(
      "http://h/p?key=[REDACTED]&API_KEY=[REDACTED]&apikey=[REDACTED]&token=[REDACTED]&access_token=[REDACTED]&auth=[REDACTED]&signature=[REDACTED]&k%65y=[REDACTED]&alt=sse",
    );
  });

  it("redactCredentialQuery masks name variants a parser may still read as a credential", () => {
    const masked = redactCredentialQuery(
      `/p?$key=${CANARY}1&key+=${CANARY}2&%20key=${CANARY}3&key[]=${CANARY}4&alt=json;key=${CANARY}5&Token%5B%5D=${CANARY}6&keys=keep`,
    );
    expect(masked).not.toContain(CANARY);
    expect(masked).toBe(
      "/p?$key=[REDACTED]&key+=[REDACTED]&%20key=[REDACTED]&key[]=[REDACTED]&alt=json;key=[REDACTED]&Token%5B%5D=[REDACTED]&keys=keep",
    );
    // A name with a control character before or after it reads as the name (P3).
    expect(redactCredentialQuery(`/p?key%00=${CANARY}&%7Ftoken%09=${CANARY}&keys%00=k`)).toBe(
      "/p?key%00=[REDACTED]&%7Ftoken%09=[REDACTED]&keys%00=k",
    );
    // Non-credential names are untouched, including their separators.
    expect(redactCredentialQuery("/p?a=1;b=2&monkey=3&$alt=4")).toBe("/p?a=1;b=2&monkey=3&$alt=4");
  });

  it("a credential after '#' is masked in the journal's stored path and by redactCredentialQuery (R6)", () => {
    // The real journal: Journal.add stores the path through its redactor.
    const journal = new Journal();
    const cases: [string, string][] = [
      [`/v1/x?a=1#&key=${CANARY}`, "/v1/x?a=1#&key=[REDACTED]"],
      [`/v1/x?#&key=${CANARY}`, "/v1/x?#&key=[REDACTED]"],
      [`/v1/x?a=1#frag&token=${CANARY}&b=2`, "/v1/x?a=1#frag&token=[REDACTED]&b=2"],
      [`/v1/x?key=${CANARY}#&api_key=${CANARY}`, "/v1/x?key=[REDACTED]#&api_key=[REDACTED]"],
    ];
    for (const [path, expected] of cases) {
      const entry = journal.add({
        method: "POST",
        path,
        headers: {},
        body: null,
        response: { status: 200, fixture: null },
      });
      expect(entry.path, path).toBe(expected);
      expect(redactCredentialQuery(path), path).toBe(expected);
    }
    // A credential named right after '#' is masked too.
    expect(redactCredentialQuery(`/v1/x?a=1#key=${CANARY}`)).toBe("/v1/x?a=1#key=[REDACTED]");
    expect(redactCredentialQuery(`/v1/x#key=${CANARY}`)).toBe("/v1/x#key=[REDACTED]");
    // A fragment with no credential is kept byte for byte.
    expect(redactCredentialQuery("/v1/x?a=1#frag&b=2")).toBe("/v1/x?a=1#frag&b=2");
  });

  it("redactCredentialQuery masks a credential value through ';' up to the next '&' or '#'", () => {
    expect(redactCredentialQuery("/p?key=abc;def")).toBe("/p?key=[REDACTED]");
    expect(redactCredentialQuery("/p?key=abc;def&alt=json")).toBe("/p?key=[REDACTED]&alt=json");
    expect(redactCredentialQuery("/p?token=abc;def#frag")).toBe("/p?token=[REDACTED]#frag");
    expect(redactCredentialQuery(`/p?key=${CANARY};tail`)).not.toContain("tail");
    // A ';' still starts a parameter after a non-credential value.
    expect(redactCredentialQuery(`/p?alt=json;key=${CANARY}`)).toBe("/p?alt=json;key=[REDACTED]");
  });

  it("redactCredentialQuery masks api-key, subscription-key, x-goog-api-key, client_secret and password", () => {
    expect(
      redactCredentialQuery(
        `/p?api-key=${CANARY}1&Subscription-Key=${CANARY}2&X-GOOG-API-KEY=${CANARY}3&client_secret=${CANARY}4&PassWord=${CANARY}5&$password=${CANARY}6&alt=sse`,
      ),
    ).toBe(
      "/p?api-key=[REDACTED]&Subscription-Key=[REDACTED]&X-GOOG-API-KEY=[REDACTED]&client_secret=[REDACTED]&PassWord=[REDACTED]&$password=[REDACTED]&alt=sse",
    );
  });
});

describe("URL userinfo redaction (K2)", () => {
  it("masks user and password in every URL of a text, up to the last '@' of the authority", () => {
    expect(redactUrlUserinfo("https://user:tok@host.example/v1?a=1")).toBe(
      "https://[REDACTED]@host.example/v1?a=1",
    );
    expect(redactUrlUserinfo("timed out: http://tok@h:1/p and HTTPS://u:p@x@y/z")).toBe(
      "timed out: http://[REDACTED]@h:1/p and HTTPS://[REDACTED]@y/z",
    );
    // No userinfo, an '@' after the path, and a mail address are unchanged.
    for (const text of ["https://host/v1", "https://host/a@b", "user@example.com"]) {
      expect(redactUrlUserinfo(text)).toBe(text);
    }
  });

  it("redactUrlCredentials masks userinfo and credential query values", () => {
    expect(redactUrlCredentials(`https://u:${CANARY}@h/p?key=${CANARY}&alt=json`)).toBe(
      "https://[REDACTED]@h/p?key=[REDACTED]&alt=json",
    );
  });
});

describe("the matched inbound secret is never forwarded upstream, in any query form (K1)", () => {
  // Three canaries, one per hard shape: a base64-style secret (raw `+`, `/`,
  // `=`), a secret with a literal `%41`, and a secret that contains `;`.
  const PLUS = "k1+canary/7c41==";
  const PCT = "k1pct%41canary-58e2";
  const SEMI = "k1semi;canary-0d9b";
  const SECRETS = [PLUS, PCT, SEMI];
  const BASE = "/v1beta/models/gemini-2.5-flash:generateContent";
  // Ordinary parameters, with a raw `+` and an escape, kept byte for byte.
  const TAIL = "alt=json&n=a%2Bb+c";

  /** Test oracle: `text` shows `secret` raw, percent-decoded or form-decoded. */
  function exposes(text: string, secret: string): boolean {
    const decode = (t: string): string =>
      t.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
        try {
          return decodeURIComponent(run);
        } catch {
          return run;
        }
      });
    return [text, decode(text), decode(text.replace(/\+/g, " "))].some((r) => r.includes(secret));
  }

  /** `text` with each canary (raw or encoded) replaced by a label, for failure messages. */
  function shape(text: string): string {
    let out = text;
    SECRETS.forEach((secret, i) => {
      out = out.replaceAll(secret, `<s${i}>`).replaceAll(encodeURIComponent(secret), `<e${i}>`);
    });
    return out;
  }

  async function startCanaryProxy(): Promise<number> {
    const record: RecordConfig = {
      providers: { gemini: upstreamOrigin },
      providerKeys: { gemini: PROVIDER_KEY },
      fixturePath: tmpDir,
      proxyOnly: true,
    };
    instance = await createServer([], {
      auth: {
        apiKeys: [],
        keys: SECRETS.map((secret, i) => ({ id: `canary${i}`, secret })),
      },
      record,
    });
    return Number(new URL(instance.url).port);
  }

  it("every query form of the matched secret is dropped upstream and masked in the access log and the journal (K1, K8)", async () => {
    const port = await startCanaryProxy();
    const enc = encodeURIComponent;
    // [secret used, query sent, query expected upstream]
    const cases: [string, string, string][] = [
      // F4: a bare part, a name, a bracketed name.
      [PLUS, `?${PLUS}&${TAIL}`, `?${TAIL}`],
      [PLUS, `?a=1&${PLUS}&${TAIL}`, `?a=1&${TAIL}`],
      [PLUS, `?${PLUS}=1&${TAIL}`, `?${TAIL}`],
      [PLUS, `?x[${PLUS}]=1&${TAIL}`, `?${TAIL}`],
      // `;` segments.
      [PLUS, `?a=${PLUS};b=1&${TAIL}`, `?${TAIL}`],
      [PLUS, `?a=1;${PLUS}&${TAIL}`, `?${TAIL}`],
      // F2: a raw `+`, and the encoded forms.
      [PLUS, `?x=${PLUS}&${TAIL}`, `?${TAIL}`],
      [PLUS, `?api_key=${PLUS}&${TAIL}`, `?${TAIL}`],
      [PLUS, `?${enc(PLUS)}&${TAIL}`, `?${TAIL}`],
      [PLUS, `?${enc(PLUS)}=1&${TAIL}`, `?${TAIL}`],
      [PLUS, `?a=1;${enc(PLUS)}&${TAIL}`, `?${TAIL}`],
      [PLUS, `?api_key=${enc(PLUS)}&${TAIL}`, `?${TAIL}`],
      [PLUS, `?a=%ZZ;b=${enc(PLUS)}&${TAIL}`, `?${TAIL}`],
      [PLUS, `?x=k1%2Bcanary/7c41%3d%3D&${TAIL}`, `?${TAIL}`],
      // F6: near misses an upstream may still read as the secret.
      [PLUS, `?x=${PLUS},y&${TAIL}`, `?${TAIL}`],
      [PLUS, `?x=${PLUS}%00&${TAIL}`, `?${TAIL}`],
      [PLUS, `?x=%20${PLUS}&${TAIL}`, `?${TAIL}`],
      // F3: a literal `%41` in the secret, sent raw and encoded.
      [PCT, `?x=${PCT}&${TAIL}`, `?${TAIL}`],
      [PCT, `?x=${enc(PCT)}&${TAIL}`, `?${TAIL}`],
      // F5: a secret that contains `;`, inside a `;`-joined value.
      [SEMI, `?x=a;${SEMI}&${TAIL}`, `?${TAIL}`],
      [SEMI, `?x=${enc(SEMI)}&${TAIL}`, `?${TAIL}`],
      // Nothing to drop: forwarded byte for byte.
      [PLUS, `?${TAIL}`, `?${TAIL}`],
    ];
    for (const [secret, query] of cases) {
      const status = await post(port, `${BASE}${query}`, GEMINI_BODY_REQ, {
        "x-goog-api-key": secret,
      });
      expect(status, shape(query)).toBe(200);
    }
    expect(hits).toHaveLength(cases.length);
    // Which forms reached the upstream with a secret, by their shape (the
    // secrets themselves are masked in a failure message).
    const leaked = cases
      .filter((_, i) => SECRETS.some((s) => exposes(hits[i].url, s)))
      .map(([, query]) => shape(query));
    expect(leaked).toEqual([]);
    expect(hits.map((hit) => shape(hit.url))).toEqual(
      cases.map(([, , expected]) => shape(`${BASE}${expected}`)),
    );
    // K8: the access log and the journal never show a matched secret.
    const access = logged.filter((line) => line.includes("[aimock] access"));
    expect(access).toHaveLength(cases.length);
    const loggedLeaks = logged.filter((line) => SECRETS.some((s) => exposes(line, s)));
    expect(loggedLeaks.map(shape)).toEqual([]);
    const paths = instance!.journal.getAll().map((entry) => entry.path);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((p) => SECRETS.some((s) => exposes(p, s))).map(shape)).toEqual([]);
    expect(access[0]).toContain("[REDACTED]");
  });

  it("the access log and the journal mask the matched secret under any name, raw or encoded (K8)", async () => {
    const port = await startCanaryProxy();
    const queries: [string, string][] = [
      [PLUS, `?x=${PLUS}&alt=json`],
      [PLUS, `?x=${encodeURIComponent(PLUS)}&alt=json`],
      [PLUS, `?${PLUS}&alt=json`],
      [PCT, `?note=${PCT}&alt=json`],
      [SEMI, `?x=a;${SEMI}&alt=json`],
    ];
    for (const [secret, query] of queries) {
      expect(
        await post(port, `${BASE}${query}`, GEMINI_BODY_REQ, { "x-goog-api-key": secret }),
      ).toBe(200);
    }
    const access = logged.filter((line) => line.includes("[aimock] access"));
    expect(access).toHaveLength(queries.length);
    for (const line of access) expect(line).toContain("[REDACTED]");
    expect(logged.filter((line) => SECRETS.some((s) => exposes(line, s))).map(shape)).toEqual([]);
    const paths = instance!.journal.getAll().map((entry) => entry.path);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((p) => SECRETS.some((s) => exposes(p, s))).map(shape)).toEqual([]);
    // Ordinary parameters stay readable.
    for (const line of access) expect(line).toContain("alt=json");
  });
});

describe("configured inbound secrets are masked from the first request (R6 F1)", () => {
  // Fresh canaries: the masking set is process-wide, so a secret another test
  // used would already be noted.
  const SECRET_A = "r6f1A+canary/9x=m%2Fz3";
  const SECRET_B = "r6f1B+canary/2k=n%41p8";
  const BASE = "/v1beta/models/gemini-2.5-flash:generateContent";

  /** Test oracle: `text` shows SECRET_A raw, percent-decoded or form-decoded. */
  function exposesA(text: string): boolean {
    const decode = (t: string): string =>
      t.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
        try {
          return decodeURIComponent(run);
        } catch {
          return run;
        }
      });
    return [text, decode(text), decode(text.replace(/\+/g, " "))].some((r) => r.includes(SECRET_A));
  }

  it("a secret whose key never authenticated is masked in the access log, the logger and the journal", async () => {
    const record: RecordConfig = {
      providers: { gemini: upstreamOrigin },
      providerKeys: { gemini: PROVIDER_KEY },
      fixturePath: tmpDir,
      proxyOnly: true,
    };
    instance = await createServer([], {
      auth: {
        apiKeys: [],
        keys: [
          { id: "a", secret: SECRET_A },
          { id: "b", secret: SECRET_B },
        ],
      },
      accessLog: true,
      logLevel: "debug",
      record,
    });
    const port = Number(new URL(instance.url).port);
    const target = `${BASE}?x=${encodeURIComponent(SECRET_A)}&alt=json`;
    // A wrong key: 401, written to the access log as an auth failure.
    expect(await post(port, target, GEMINI_BODY_REQ, { "x-goog-api-key": "wrong-key" })).toBe(401);
    // Key B, a fixture miss: proxied, journaled and logged.
    expect(await post(port, target, GEMINI_BODY_REQ, { "x-goog-api-key": SECRET_B })).toBe(200);
    // Forwarding is unchanged: another key's secret is kept upstream.
    expect(hits.map((hit) => exposesA(hit.url))).toEqual([true]);
    const access = logged.filter((line) => line.includes("[aimock] access"));
    expect(access).toHaveLength(2);
    for (const line of access) expect(line).toContain("x=[REDACTED]&alt=json");
    expect(logged.some((line) => line.includes("NO FIXTURE MATCH"))).toBe(true);
    expect(logged.filter(exposesA)).toHaveLength(0);
    const paths = instance.journal.getAll().map((entry) => entry.path);
    expect(paths).toEqual([`${BASE}?x=[REDACTED]&alt=json`]);
    // Key A authenticates later: the earlier entry was never stored with A.
    expect(
      await post(port, `${BASE}?alt=json`, GEMINI_BODY_REQ, { "x-goog-api-key": SECRET_A }),
    ).toBe(200);
    expect(exposesA(JSON.stringify(instance.journal.getAll()))).toBe(false);
  });

  it("a secret behind a run that is not valid UTF-8 is still dropped upstream (per-byte decoding)", async () => {
    // Every byte of an ASCII secret percent-encoded, then `%FF` in the same
    // run: the run as a whole does not decode, so only the per-byte fallback
    // reads the secret in it.
    const secret = "r6s3gap4-canary-5d1e";
    const encodedRun = [...Buffer.from(secret, "utf8")]
      .map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`)
      .join("");
    const record: RecordConfig = {
      providers: { gemini: upstreamOrigin },
      providerKeys: { gemini: PROVIDER_KEY },
      fixturePath: tmpDir,
      proxyOnly: true,
    };
    instance = await createServer([], { auth: { apiKeys: [secret] }, record });
    const port = Number(new URL(instance.url).port);
    const status = await post(port, `${BASE}?x=${encodedRun}%FF&alt=json`, GEMINI_BODY_REQ, {
      "x-goog-api-key": secret,
    });
    expect(status).toBe(200);
    expect(hits).toHaveLength(1);
    // Checker: turn every `%XX` into its byte, one byte at a time, and look
    // for the secret's bytes in what the upstream received.
    const bytes = Buffer.from(
      hits[0].url.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      ),
      "latin1",
    );
    expect(bytes.includes(Buffer.from(secret, "utf8"))).toBe(false);
    expect(hits[0].url).toBe(`${BASE}?alt=json`);
  });
});

describe("matched secret redaction helper (K8)", () => {
  it("masks every spelling of a noted secret and leaves other text alone", () => {
    const secret = "k8 helper+canary/;x";
    noteMatchedInboundSecret(secret);
    const encoded = encodeURIComponent(secret);
    for (const text of [
      `/p/${secret}/q`,
      `/p?x=${encoded}`,
      `/p?x=${encoded.toLowerCase()}`,
      `/p?x=${encoded.replace("%20", "+")}`,
      `/p?x=k8%20helper+canary%2f;x`,
    ]) {
      expect(redactMatchedSecrets(text), text).not.toContain("canary");
      expect(redactMatchedSecrets(text)).toContain("[REDACTED]");
    }
    expect(redactMatchedSecrets("/p?x=k8 helper+canary")).toBe("/p?x=k8 helper+canary");
  });
});
