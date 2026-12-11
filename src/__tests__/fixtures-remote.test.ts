import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AddressInfo, createServer as createNetServer } from "node:net";
import { gzipSync, deflateSync, deflateRawSync, brotliCompressSync } from "node:zlib";
import { Logger } from "../logger.js";
import {
  resolveFixturesValue,
  looksLikeUrl,
  defaultCacheRoot,
  REMOTE_FETCH_TIMEOUT_MS,
  REMOTE_MAX_BYTES,
  isPrivateAddress,
  assertAllowedHost,
  guardedLookup,
} from "../fixtures-remote.js";

// DNS stub for the rebinding test: hostnames registered in `dnsStub` answer
// the pre-flight check (`dns/promises.lookup`) with one address and the
// connect-time lookup (`dns.lookup` callback API) with another.  Every other
// hostname passes through to the real resolver.
const dnsStub = vi.hoisted(() => ({
  hosts: new Map<string, { preflight: string; connect: string }>(),
}));

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  const lookup = ((hostname: string, options?: unknown) => {
    const stub = dnsStub.hosts.get(hostname);
    if (stub) return Promise.resolve([{ address: stub.preflight, family: 4 }]);
    return (actual.lookup as (h: string, o?: unknown) => Promise<unknown>)(hostname, options);
  }) as typeof actual.lookup;
  return { ...actual, lookup, default: { ...actual, lookup } };
});

vi.mock("node:dns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns")>();
  const lookup = ((
    hostname: string,
    options: { all?: boolean },
    callback: (err: Error | null, address: unknown, family?: number) => void,
  ) => {
    const stub = dnsStub.hosts.get(hostname);
    if (!stub) {
      return (actual.lookup as (h: string, o: unknown, cb: unknown) => void)(
        hostname,
        options,
        callback,
      );
    }
    const addrs = [{ address: stub.connect, family: 4 }];
    if (options.all) return callback(null, addrs);
    return callback(null, stub.connect, 4);
  }) as typeof actual.lookup;
  return { ...actual, lookup, default: { ...actual, lookup } };
});

// All integration tests below hit 127.0.0.1 via ephemeral http servers.
// The SSRF denylist rejects private addresses by default; opt in for the
// whole file so fixture fetches against local test servers are allowed.
let prevAllowPrivate: string | undefined;
beforeAll(() => {
  prevAllowPrivate = process.env.AIMOCK_ALLOW_PRIVATE_URLS;
  process.env.AIMOCK_ALLOW_PRIVATE_URLS = "1";
});
afterAll(() => {
  if (prevAllowPrivate === undefined) delete process.env.AIMOCK_ALLOW_PRIVATE_URLS;
  else process.env.AIMOCK_ALLOW_PRIVATE_URLS = prevAllowPrivate;
});

const VALID_FIXTURE_JSON = JSON.stringify({
  fixtures: [
    {
      match: { userMessage: "hello" },
      response: { content: "Hello from remote!" },
    },
  ],
});

function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), "aimock-remote-test-"));
}

interface FakeServerHandle {
  server: Server;
  url: string;
  close: () => Promise<void>;
}

/**
 * Build a Logger whose `warn` writes into the provided sink. Uses a subclass so
 * the concrete `Logger` type is preserved without type casts.
 */
class CapturingLogger extends Logger {
  private sink: string[];
  constructor(sink: string[]) {
    super("silent");
    this.sink = sink;
  }
  warn(...args: unknown[]): void {
    this.sink.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  }
}

function makeCapturingLogger(sink: string[]): Logger {
  return new CapturingLogger(sink);
}

function startFakeServer(
  handler: (
    req: import("node:http").IncomingMessage,
    res: import("node:http").ServerResponse,
  ) => void,
): Promise<FakeServerHandle> {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      const url = `http://127.0.0.1:${addr.port}`;
      resolve({
        server,
        url,
        close: () =>
          new Promise<void>((res) => {
            server.close(() => res());
          }),
      });
    });
  });
}

describe("looksLikeUrl", () => {
  it("recognizes http(s)/ftp/file schemes", () => {
    expect(looksLikeUrl("https://example.com/x.json")).toBe(true);
    expect(looksLikeUrl("http://example.com/x.json")).toBe(true);
    expect(looksLikeUrl("file:///tmp/x.json")).toBe(true);
    expect(looksLikeUrl("ftp://host/x.json")).toBe(true);
  });

  it("treats local paths as non-URL", () => {
    expect(looksLikeUrl("./fixtures")).toBe(false);
    expect(looksLikeUrl("/tmp/fixtures.json")).toBe(false);
    expect(looksLikeUrl("fixtures.json")).toBe(false);
    expect(looksLikeUrl("C:\\users\\foo\\fixtures.json")).toBe(false);
  });
});

describe("defaultCacheRoot", () => {
  it("honors XDG_CACHE_HOME when set", () => {
    const prev = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = "/custom/xdg";
    try {
      expect(defaultCacheRoot()).toBe("/custom/xdg/aimock/fixtures");
    } finally {
      if (prev === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prev;
    }
  });
});

describe("resolveFixturesValue: local path", () => {
  it("returns the resolved local path unchanged for filesystem inputs", async () => {
    const tmp = makeTmpDir();
    try {
      const file = join(tmp, "fx.json");
      writeFileSync(file, VALID_FIXTURE_JSON, "utf-8");
      const result = await resolveFixturesValue(file, {
        validateOnLoad: true,
        logger: new Logger("silent"),
      });
      expect(result.path).toBe(file);
      expect(result.source).toBe(file);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("resolveFixturesValue: unsupported scheme", () => {
  it("rejects file:// scheme with a clear error", async () => {
    await expect(
      resolveFixturesValue("file:///tmp/foo.json", {
        validateOnLoad: true,
        logger: new Logger("silent"),
      }),
    ).rejects.toThrow(/Unsupported --fixtures URL scheme "file"/);
  });

  it("rejects ftp:// scheme with a clear error", async () => {
    await expect(
      resolveFixturesValue("ftp://host/foo.json", {
        validateOnLoad: true,
        logger: new Logger("silent"),
      }),
    ).rejects.toThrow(/Unsupported --fixtures URL scheme "ftp"/);
  });
});

describe("resolveFixturesValue: http(s) success", () => {
  let cacheDir: string;

  beforeEach(() => {
    cacheDir = makeTmpDir();
  });

  afterEach(() => {
    rmSync(cacheDir, { recursive: true, force: true });
  });

  it("fetches JSON, caches to disk, and returns cached path", async () => {
    const server = await startFakeServer((_req, res) => {
      // 50ms delay to match test plan
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(VALID_FIXTURE_JSON);
      }, 50);
    });
    try {
      const url = `${server.url}/fixtures.json`;
      const result = await resolveFixturesValue(url, {
        validateOnLoad: true,
        logger: new Logger("silent"),
        cacheRoot: cacheDir,
      });
      expect(result.source).toBe(url);
      expect(result.path).toContain(cacheDir);
      expect(readFileSync(result.path, "utf-8")).toBe(VALID_FIXTURE_JSON);
    } finally {
      await server.close();
    }
  });
});

describe("resolveFixturesValue: http(s) failure modes", () => {
  let cacheDir: string;

  beforeEach(() => {
    cacheDir = makeTmpDir();
  });

  afterEach(() => {
    rmSync(cacheDir, { recursive: true, force: true });
  });

  it("throws on HTTP 500 with no cache and validateOnLoad=true (fail loud)", async () => {
    const server = await startFakeServer((_req, res) => {
      res.writeHead(500);
      res.end("boom");
    });
    try {
      const url = `${server.url}/fx.json`;
      await expect(
        resolveFixturesValue(url, {
          validateOnLoad: true,
          logger: new Logger("silent"),
          cacheRoot: cacheDir,
        }),
      ).rejects.toThrow(/Failed to fetch.*HTTP 500/);
    } finally {
      await server.close();
    }
  });

  it("returns empty path and warns without validateOnLoad when fetch fails and no cache", async () => {
    const server = await startFakeServer((_req, res) => {
      res.writeHead(500);
      res.end("boom");
    });
    const warnLines: string[] = [];
    const logger: Logger = {
      info: () => {},
      warn: (msg: string) => warnLines.push(msg),
      error: () => {},
      debug: () => {},
    } as unknown as Logger;
    try {
      const url = `${server.url}/fx.json`;
      const result = await resolveFixturesValue(url, {
        validateOnLoad: false,
        logger,
        cacheRoot: cacheDir,
      });
      expect(result.path).toBe("");
      expect(warnLines.join("\n")).toMatch(/no cached copy/);
    } finally {
      await server.close();
    }
  });

  it("falls back to pre-seeded cache on fetch failure with validateOnLoad=true", async () => {
    const server = await startFakeServer((_req, res) => {
      res.writeHead(500);
      res.end("boom");
    });
    try {
      const url = `${server.url}/fx.json`;
      // Pre-seed cache with the same hashing convention used by the helper.
      const { createHash } = await import("node:crypto");
      const digest = createHash("sha256").update(url).digest("hex");
      const cachedDir = join(cacheDir, digest);
      mkdirSync(cachedDir, { recursive: true });
      const cachedFile = join(cachedDir, "fixtures.json");
      writeFileSync(cachedFile, VALID_FIXTURE_JSON, "utf-8");

      const warnLines: string[] = [];
      const logger = makeCapturingLogger(warnLines);

      const result = await resolveFixturesValue(url, {
        validateOnLoad: true,
        logger,
        cacheRoot: cacheDir,
      });
      expect(result.path).toBe(cachedFile);
      expect(existsSync(result.path)).toBe(true);
      expect(warnLines.join("\n")).toMatch(/using cached copy/);
    } finally {
      await server.close();
    }
  });

  it("times out with a fail-loud error when upstream never responds", async () => {
    // Start a server that accepts the connection but never writes a response.
    const server = await startFakeServer(() => {
      /* black hole */
    });
    try {
      const url = `${server.url}/fx.json`;
      await expect(
        resolveFixturesValue(url, {
          validateOnLoad: true,
          logger: new Logger("silent"),
          cacheRoot: cacheDir,
          timeoutMs: 200,
        }),
      ).rejects.toThrow(/timed out after 200ms/);
    } finally {
      await server.close();
    }
  });

  it("rejects responses that exceed the max-size cap", async () => {
    const big = "x".repeat(4096);
    const server = await startFakeServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(big);
    });
    try {
      const url = `${server.url}/fx.json`;
      await expect(
        resolveFixturesValue(url, {
          validateOnLoad: true,
          logger: new Logger("silent"),
          cacheRoot: cacheDir,
          maxBytes: 512,
        }),
      ).rejects.toThrow(/response too large/);
    } finally {
      await server.close();
    }
  });

  it("rejects oversized responses declared via content-length", async () => {
    const server = await startFakeServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": "999999999",
      });
      res.end("{}");
    });
    try {
      const url = `${server.url}/fx.json`;
      await expect(
        resolveFixturesValue(url, {
          validateOnLoad: true,
          logger: new Logger("silent"),
          cacheRoot: cacheDir,
          maxBytes: 1024,
        }),
      ).rejects.toThrow(/response too large/);
    } finally {
      await server.close();
    }
  });

  it("throws on invalid JSON response with validateOnLoad=true", async () => {
    const server = await startFakeServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{ not valid json");
    });
    try {
      const url = `${server.url}/fx.json`;
      await expect(
        resolveFixturesValue(url, {
          validateOnLoad: true,
          logger: new Logger("silent"),
          cacheRoot: cacheDir,
        }),
      ).rejects.toThrow();
    } finally {
      await server.close();
    }
  });
});

/* ================================================================== */
/* Gap #5 — default timeout + max-bytes constants are exported         */
/* ================================================================== */

describe("fixtures-remote: exported defaults", () => {
  it("exposes a 10s default fetch timeout constant", () => {
    expect(REMOTE_FETCH_TIMEOUT_MS).toBe(10_000);
  });

  it("exposes a 50 MB default max-body constant", () => {
    expect(REMOTE_MAX_BYTES).toBe(50 * 1024 * 1024);
  });
});

/* ================================================================== */
/* Gap #3 — lying Content-Length + oversized stream                    */
/* ================================================================== */

describe("resolveFixturesValue: lying Content-Length", () => {
  let cacheDir: string;

  beforeEach(() => {
    cacheDir = makeTmpDir();
  });

  afterEach(() => {
    rmSync(cacheDir, { recursive: true, force: true });
  });

  it("enforces the byte cap incrementally when body streams past the cap via chunked encoding", async () => {
    // Chunked transfer-encoding (no Content-Length) is the real bypass vector:
    // the server can stream an unbounded body and there's no header-level size
    // hint.  The incremental check must abort mid-stream once the limit is hit.
    const maxBytes = 1024;
    const chunk = "x".repeat(4096); // single chunk exceeds the cap by 4x
    const server = await startFakeServer((_req, res) => {
      // Explicitly use chunked framing — do NOT set Content-Length.
      res.writeHead(200, {
        "content-type": "application/json",
        "transfer-encoding": "chunked",
      });
      // Write multiple chunks to force the incremental check to run against
      // partial totals rather than the whole body at once.
      res.write(chunk);
      res.write(chunk);
      res.write(chunk);
      res.end(chunk);
    });
    try {
      const url = `${server.url}/fx.json`;
      await expect(
        resolveFixturesValue(url, {
          validateOnLoad: true,
          logger: new Logger("silent"),
          cacheRoot: cacheDir,
          maxBytes,
        }),
      ).rejects.toThrow(/response too large/);
    } finally {
      await server.close();
    }
  });

  it("rejects with a fail-loud error when Content-Length under-declares body size (truncation safety)", async () => {
    // A server that lies with a small CL header but emits a larger body
    // causes the client reader to truncate.  The CHANGELOG guarantee is
    // fail-loud behavior: invalid-JSON (the truncated payload) must throw
    // rather than silently succeed with a corrupted fixture.  The cap itself
    // is not bypassed in this scenario because Node's fetch bounds reads by
    // the declared Content-Length — this test pins the fail-loud contract.
    const server = await startFakeServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": "50",
      });
      // Body of valid JSON padded past the declared 50 bytes — client sees
      // only the first 50 bytes, which is truncated / invalid JSON.
      res.end('{"fixtures":[' + " ".repeat(4096) + "]}");
    });
    try {
      const url = `${server.url}/fx.json`;
      await expect(
        resolveFixturesValue(url, {
          validateOnLoad: true,
          logger: new Logger("silent"),
          cacheRoot: cacheDir,
        }),
      ).rejects.toThrow();
    } finally {
      await server.close();
    }
  });
});

/* ================================================================== */
/* Gap #1 — SSRF denylist                                              */
/* ================================================================== */

describe("isPrivateAddress: table-driven address classification", () => {
  const blocked: Array<[string, string]> = [
    ["127.0.0.1", "IPv4 loopback"],
    ["127.255.255.254", "IPv4 loopback end"],
    ["10.0.0.1", "RFC1918 10/8"],
    ["10.255.255.255", "RFC1918 10/8 end"],
    ["172.16.0.1", "RFC1918 172.16/12"],
    ["172.31.255.255", "RFC1918 172.16/12 end"],
    ["192.168.0.1", "RFC1918 192.168/16"],
    ["169.254.169.254", "cloud metadata endpoint"],
    ["169.254.0.1", "link-local"],
    ["100.64.0.1", "CGNAT 100.64/10"],
    ["198.18.0.1", "benchmarking 198.18/15"],
    ["0.0.0.0", "unspecified 0/8"],
    ["224.0.0.1", "multicast 224/4"],
    ["240.0.0.1", "reserved 240/4"],
    ["255.255.255.255", "broadcast"],
    ["::1", "IPv6 loopback"],
    ["::", "IPv6 unspecified"],
    ["fe80::1", "IPv6 link-local"],
    ["fc00::1", "IPv6 ULA"],
    ["fd12:3456::1", "IPv6 ULA fd"],
    ["[::1]", "bracketed IPv6 loopback (URL.hostname form)"],
    ["[::]", "bracketed IPv6 unspecified"],
    ["[fd00::1]", "bracketed IPv6 ULA"],
    ["[fe80::1]", "bracketed IPv6 link-local"],
    ["fe80::1%lo0", "zone-scoped IPv6 link-local"],
    ["ff02::1", "IPv6 multicast"],
    ["[ff02::1]", "bracketed IPv6 multicast"],
    ["::ffff:127.0.0.1", "IPv4-mapped loopback (dotted)"],
    ["[::ffff:7f00:1]", "IPv4-mapped loopback (hex, URL-normalized)"],
    ["0:0:0:0:0:ffff:7f00:1", "IPv4-mapped loopback (uncompressed)"],
    ["[::ffff:a9fe:a9fe]", "IPv4-mapped cloud metadata"],
    ["::ffff:10.0.0.1", "IPv4-mapped RFC1918"],
    ["::127.0.0.1", "IPv4-compatible loopback"],
    ["64:ff9b::7f00:1", "NAT64 loopback"],
    ["64:ff9b::a9fe:a9fe", "NAT64 cloud metadata"],
    ["2002:7f00:1::1", "6to4 loopback"],
    ["2002:a9fe:a9fe::1", "6to4 cloud metadata"],
    ["fec0::1", "IPv6 deprecated site-local fec0::/10"],
    ["[feff::1]", "bracketed IPv6 site-local fec0::/10 end"],
    ["[::ffff:0:7f00:1]", "SIIT IPv4-translated loopback ::ffff:0:0:0/96"],
    ["::ffff:0:a9fe:a9fe", "SIIT IPv4-translated cloud metadata"],
    ["2001::1", "Teredo 2001::/32"],
    ["[2001:0:4136:e378:8000:63bf:3fff:fdd2]", "bracketed Teredo"],
  ];

  const allowed: Array<[string, string]> = [
    ["8.8.8.8", "public Google DNS"],
    ["1.1.1.1", "public Cloudflare"],
    ["140.82.114.4", "public GitHub"],
    ["2606:4700::1111", "public IPv6 Cloudflare"],
    ["[2606:4700::1111]", "bracketed public IPv6"],
    ["[::ffff:808:808]", "IPv4-mapped public 8.8.8.8"],
    ["64:ff9b::808:808", "NAT64 public 8.8.8.8"],
    ["2002:808:808::1", "6to4 public 8.8.8.8"],
    ["2001:4860:4860::8888", "public IPv6 Google DNS (outside Teredo 2001::/32)"],
    ["example.com", "non-literal hostname"],
  ];

  for (const [addr, label] of blocked) {
    it(`rejects ${addr} (${label}) as private`, () => {
      expect(isPrivateAddress(addr)).toBe(true);
    });
  }

  for (const [addr, label] of allowed) {
    it(`accepts ${addr} (${label}) as public`, () => {
      expect(isPrivateAddress(addr)).toBe(false);
    });
  }
});

describe("assertAllowedHost: env opt-out + denylist enforcement", () => {
  let savedEnv: string | undefined;

  beforeEach(() => {
    savedEnv = process.env.AIMOCK_ALLOW_PRIVATE_URLS;
  });

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.AIMOCK_ALLOW_PRIVATE_URLS;
    else process.env.AIMOCK_ALLOW_PRIVATE_URLS = savedEnv;
  });

  it("permits 127.0.0.1 when AIMOCK_ALLOW_PRIVATE_URLS=1", async () => {
    process.env.AIMOCK_ALLOW_PRIVATE_URLS = "1";
    await expect(assertAllowedHost("127.0.0.1")).resolves.toBeUndefined();
  });

  it("rejects 127.0.0.1 when AIMOCK_ALLOW_PRIVATE_URLS is unset", async () => {
    delete process.env.AIMOCK_ALLOW_PRIVATE_URLS;
    await expect(assertAllowedHost("127.0.0.1")).rejects.toThrow(/private address|not allowed/i);
  });

  it("rejects bracketed IPv6 literals as URL.hostname returns them", async () => {
    delete process.env.AIMOCK_ALLOW_PRIVATE_URLS;
    for (const host of ["[::1]", "[::ffff:7f00:1]", "[fd00::1]", "[::ffff:a9fe:a9fe]"]) {
      await expect(assertAllowedHost(host)).rejects.toThrow(/private address/i);
    }
  });

  it("rejects hostnames that resolve to loopback (localhost)", async () => {
    delete process.env.AIMOCK_ALLOW_PRIVATE_URLS;
    await expect(assertAllowedHost("localhost")).rejects.toThrow(/resolves to private address/i);
  });

  it("rejects literal 169.254.169.254 (cloud metadata) by default", async () => {
    delete process.env.AIMOCK_ALLOW_PRIVATE_URLS;
    await expect(assertAllowedHost("169.254.169.254")).rejects.toThrow(
      /private address|not allowed/i,
    );
  });
});

describe("resolveFixturesValue: SSRF integration", () => {
  let cacheDir: string;
  let savedEnv: string | undefined;

  beforeEach(() => {
    cacheDir = makeTmpDir();
    savedEnv = process.env.AIMOCK_ALLOW_PRIVATE_URLS;
  });

  afterEach(() => {
    rmSync(cacheDir, { recursive: true, force: true });
    if (savedEnv === undefined) delete process.env.AIMOCK_ALLOW_PRIVATE_URLS;
    else process.env.AIMOCK_ALLOW_PRIVATE_URLS = savedEnv;
  });

  it("rejects http://169.254.169.254/ (cloud-metadata endpoint) without opt-out", async () => {
    delete process.env.AIMOCK_ALLOW_PRIVATE_URLS;
    await expect(
      resolveFixturesValue("http://169.254.169.254/latest/meta-data/", {
        validateOnLoad: true,
        logger: new Logger("silent"),
        cacheRoot: cacheDir,
      }),
    ).rejects.toThrow(/private address|not allowed/i);
  });

  it("rejects http://127.0.0.1:<port>/ without opt-out (even with a reachable server)", async () => {
    // Spin up a local server; even with it reachable the denylist must reject
    // the URL because AIMOCK_ALLOW_PRIVATE_URLS is unset.
    const server = await startFakeServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(VALID_FIXTURE_JSON);
    });
    try {
      delete process.env.AIMOCK_ALLOW_PRIVATE_URLS;
      await expect(
        resolveFixturesValue(`${server.url}/fx.json`, {
          validateOnLoad: true,
          logger: new Logger("silent"),
          cacheRoot: cacheDir,
        }),
      ).rejects.toThrow(/private address|not allowed/i);
    } finally {
      await server.close();
    }
  });

  it("rejects http://[::1]:<port>/ without opt-out and never contacts the server", async () => {
    let hits = 0;
    const server = createServer((_req, res) => {
      hits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(VALID_FIXTURE_JSON);
    });
    await new Promise<void>((res) => server.listen(0, "::1", () => res()));
    const { port } = server.address() as AddressInfo;
    try {
      delete process.env.AIMOCK_ALLOW_PRIVATE_URLS;
      for (const host of ["[::1]", "[::]", "[0:0:0:0:0:0:0:1]"]) {
        await expect(
          resolveFixturesValue(`http://${host}:${port}/fx.json`, {
            validateOnLoad: true,
            logger: new Logger("silent"),
            cacheRoot: cacheDir,
          }),
        ).rejects.toThrow(/private address/i);
      }
      expect(hits).toBe(0);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
    }
  });

  it("rejects http://[::ffff:7f00:1]:<port>/ (IPv4-mapped loopback) and never contacts the server", async () => {
    let hits = 0;
    const server = await startFakeServer((_req, res) => {
      hits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(VALID_FIXTURE_JSON);
    });
    try {
      delete process.env.AIMOCK_ALLOW_PRIVATE_URLS;
      const port = new URL(server.url).port;
      for (const host of ["[::ffff:7f00:1]", "[::ffff:127.0.0.1]"]) {
        await expect(
          resolveFixturesValue(`http://${host}:${port}/fx.json`, {
            validateOnLoad: true,
            logger: new Logger("silent"),
            cacheRoot: cacheDir,
          }),
        ).rejects.toThrow(/private address/i);
      }
      expect(hits).toBe(0);
    } finally {
      await server.close();
    }
  });

  it("permits http://127.0.0.1:<port>/ when AIMOCK_ALLOW_PRIVATE_URLS=1", async () => {
    const server = await startFakeServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(VALID_FIXTURE_JSON);
    });
    try {
      process.env.AIMOCK_ALLOW_PRIVATE_URLS = "1";
      const result = await resolveFixturesValue(`${server.url}/fx.json`, {
        validateOnLoad: true,
        logger: new Logger("silent"),
        cacheRoot: cacheDir,
      });
      expect(result.path).toContain(cacheDir);
    } finally {
      await server.close();
    }
  });
});

/* ================================================================== */
/* Gap #2 — redirect rejection (fail loud, no scheme bypass)           */
/* ================================================================== */

describe("resolveFixturesValue: redirect rejection", () => {
  let cacheDir: string;

  beforeEach(() => {
    cacheDir = makeTmpDir();
  });

  afterEach(() => {
    rmSync(cacheDir, { recursive: true, force: true });
  });

  it("rejects 302 → file:///... without following (scheme-bypass defense)", async () => {
    const server = await startFakeServer((_req, res) => {
      res.writeHead(302, { location: "file:///etc/passwd" });
      res.end();
    });
    try {
      const url = `${server.url}/fx.json`;
      await expect(
        resolveFixturesValue(url, {
          validateOnLoad: true,
          logger: new Logger("silent"),
          cacheRoot: cacheDir,
        }),
      ).rejects.toThrow(/redirect/i);
    } finally {
      await server.close();
    }
  });

  it("rejects 302 → https://other-allowed/ (redirects disabled entirely)", async () => {
    const server = await startFakeServer((_req, res) => {
      res.writeHead(302, { location: "https://example.invalid/other.json" });
      res.end();
    });
    try {
      const url = `${server.url}/fx.json`;
      await expect(
        resolveFixturesValue(url, {
          validateOnLoad: true,
          logger: new Logger("silent"),
          cacheRoot: cacheDir,
        }),
      ).rejects.toThrow(/redirect/i);
    } finally {
      await server.close();
    }
  });
});

/* ================================================================== */
/* Error-status responses release their socket                         */
/* ================================================================== */

describe("resolveFixturesValue: error status releases the upstream socket", () => {
  let cacheDir: string;

  beforeEach(() => {
    cacheDir = makeTmpDir();
  });

  afterEach(() => {
    rmSync(cacheDir, { recursive: true, force: true });
  });

  // The server sends headers plus a partial body and never ends the response,
  // so the socket closes only if the client cancels the body.
  async function expectSocketClosedAfterThrow(
    status: number,
    expected: RegExp,
    encoding?: "gzip" | "deflate",
  ): Promise<void> {
    let socketClosed: Promise<void> | undefined;
    // An encoded body is a valid prefix of a compressed stream, so the decoder
    // waits for more input instead of failing and tearing down the socket.
    const json = Buffer.from(VALID_FIXTURE_JSON + " ".repeat(10_000), "utf-8");
    const partial = encoding
      ? (encoding === "gzip" ? gzipSync(json) : deflateSync(json)).subarray(0, 20)
      : Buffer.from("partial body that never ends");
    const server = await startFakeServer((req, res) => {
      socketClosed = new Promise<void>((resolve) => req.socket.once("close", () => resolve()));
      res.writeHead(status, {
        location: "https://example.invalid/next.json",
        ...(encoding ? { "content-encoding": encoding } : {}),
      });
      res.write(partial);
    });
    try {
      await expect(
        resolveFixturesValue(`${server.url}/fx.json`, {
          validateOnLoad: true,
          logger: new Logger("silent"),
          cacheRoot: cacheDir,
          timeoutMs: 30_000,
        }),
      ).rejects.toThrow(expected);
      expect(socketClosed).toBeDefined();
      const outcome = await Promise.race([
        socketClosed!.then(() => "closed" as const),
        new Promise<"open">((resolve) => setTimeout(() => resolve("open"), 1_000)),
      ]);
      expect(outcome).toBe("closed");
    } finally {
      server.server.closeAllConnections();
      await server.close();
    }
  }

  it("closes the socket after rejecting a 302 with an unfinished body", async () => {
    await expectSocketClosedAfterThrow(302, /redirect/i);
  });

  it("closes the socket after rejecting a 500 with an unfinished body", async () => {
    await expectSocketClosedAfterThrow(500, /HTTP 500/);
  });

  it.each([
    [302, "gzip", /redirect/i],
    [302, "deflate", /redirect/i],
    [404, "gzip", /HTTP 404/],
    [404, "deflate", /HTTP 404/],
  ] as const)(
    "closes the socket after rejecting a %d with an unfinished %s body",
    async (status, encoding, expected) => {
      await expectSocketClosedAfterThrow(status, expected, encoding);
    },
  );
});

describe("guardedLookup: connect-time private-address enforcement", () => {
  let savedEnv: string | undefined;

  beforeEach(() => {
    savedEnv = process.env.AIMOCK_ALLOW_PRIVATE_URLS;
  });

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.AIMOCK_ALLOW_PRIVATE_URLS;
    else process.env.AIMOCK_ALLOW_PRIVATE_URLS = savedEnv;
  });

  function lookup(host: string, all: boolean): Promise<unknown> {
    return new Promise((resolve, reject) => {
      guardedLookup(host, { all }, (err, address) => (err ? reject(err) : resolve(address)));
    });
  }

  it("refuses a hostname that resolves to a private address at connect time", async () => {
    delete process.env.AIMOCK_ALLOW_PRIVATE_URLS;
    await expect(lookup("localhost", false)).rejects.toThrow(/resolves to private address/i);
    await expect(lookup("localhost", true)).rejects.toThrow(/resolves to private address/i);
  });

  it("returns the resolved address when AIMOCK_ALLOW_PRIVATE_URLS=1", async () => {
    process.env.AIMOCK_ALLOW_PRIVATE_URLS = "1";
    const single = await lookup("localhost", false);
    expect(typeof single).toBe("string");
    const many = await lookup("localhost", true);
    expect(Array.isArray(many)).toBe(true);
  });
});

describe("guardedFetch: hostile status lines", () => {
  let cacheDir: string;

  beforeEach(() => {
    cacheDir = makeTmpDir();
  });

  afterEach(() => {
    rmSync(cacheDir, { recursive: true, force: true });
  });

  // Raw TCP server: node:http's ServerResponse refuses to emit a 999 status.
  async function startStatus999Server(): Promise<{ url: string; close: () => Promise<void> }> {
    const server = createNetServer((sock) => {
      sock.once("data", () => {
        const body = VALID_FIXTURE_JSON;
        sock.end(
          `HTTP/1.1 999 Weird\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
      });
      sock.on("error", () => {});
    });
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
    const { port } = server.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${port}`,
      close: () => new Promise<void>((res) => server.close(() => res())),
    };
  }

  it("rejects an out-of-range status (999) instead of crashing, with validateOnLoad=true", async () => {
    const server = await startStatus999Server();
    try {
      await expect(
        resolveFixturesValue(`${server.url}/fx.json`, {
          validateOnLoad: true,
          logger: new Logger("silent"),
          cacheRoot: cacheDir,
        }),
      ).rejects.toThrow(/invalid HTTP status 999/i);
    } finally {
      await server.close();
    }
  });

  it("falls back to the cached copy when upstream returns status 999", async () => {
    const server = await startStatus999Server();
    try {
      const url = `${server.url}/fx.json`;
      const { createHash } = await import("node:crypto");
      const digest = createHash("sha256").update(url).digest("hex");
      const seeded = join(cacheDir, digest, "fixtures.json");
      mkdirSync(join(cacheDir, digest), { recursive: true });
      writeFileSync(seeded, VALID_FIXTURE_JSON, "utf-8");
      const warnings: string[] = [];
      const result = await resolveFixturesValue(url, {
        validateOnLoad: true,
        logger: makeCapturingLogger(warnings),
        cacheRoot: cacheDir,
      });
      expect(result.path).toBe(seeded);
      expect(warnings.join("\n")).toMatch(/invalid HTTP status 999.*using cached copy/i);
    } finally {
      await server.close();
    }
  });

  it("skips (empty path) on status 999 with validateOnLoad=false and no cache", async () => {
    const server = await startStatus999Server();
    try {
      const warnings: string[] = [];
      const result = await resolveFixturesValue(`${server.url}/fx.json`, {
        validateOnLoad: false,
        logger: makeCapturingLogger(warnings),
        cacheRoot: cacheDir,
      });
      expect(result.path).toBe("");
      expect(warnings.join("\n")).toMatch(/invalid HTTP status 999.*skipping/i);
    } finally {
      await server.close();
    }
  });
});

describe("resolveFixturesValue: DNS rebinding between pre-flight check and connect", () => {
  let cacheDir: string;
  let savedEnv: string | undefined;

  beforeEach(() => {
    cacheDir = makeTmpDir();
    savedEnv = process.env.AIMOCK_ALLOW_PRIVATE_URLS;
  });

  afterEach(() => {
    dnsStub.hosts.clear();
    rmSync(cacheDir, { recursive: true, force: true });
    if (savedEnv === undefined) delete process.env.AIMOCK_ALLOW_PRIVATE_URLS;
    else process.env.AIMOCK_ALLOW_PRIVATE_URLS = savedEnv;
  });

  it("refuses a host that passes the pre-flight check (public IP) but resolves to 127.0.0.1 at connect time", async () => {
    let hits = 0;
    const server = await startFakeServer((_req, res) => {
      hits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(VALID_FIXTURE_JSON);
    });
    try {
      delete process.env.AIMOCK_ALLOW_PRIVATE_URLS;
      const host = "rebind.aimock-test.invalid";
      dnsStub.hosts.set(host, { preflight: "93.184.216.34", connect: "127.0.0.1" });
      // Pre-flight alone passes: the host looks public on the first lookup.
      await expect(assertAllowedHost(host)).resolves.toBeUndefined();

      const port = new URL(server.url).port;
      await expect(
        resolveFixturesValue(`http://${host}:${port}/fx.json`, {
          validateOnLoad: true,
          logger: new Logger("silent"),
          cacheRoot: cacheDir,
        }),
      ).rejects.toThrow(/resolves to private address 127\.0\.0\.1/i);
      expect(hits).toBe(0);
    } finally {
      await server.close();
    }
  });
});

describe("guardedFetch: parity with built-in fetch (headers + decompression)", () => {
  let cacheDir: string;

  beforeEach(() => {
    cacheDir = makeTmpDir();
  });

  afterEach(() => {
    rmSync(cacheDir, { recursive: true, force: true });
  });

  const encoders: Array<[string, (b: Buffer) => Buffer]> = [
    ["gzip", (b) => gzipSync(b)],
    ["x-gzip", (b) => gzipSync(b)],
    ["deflate", (b) => deflateSync(b)],
    ["br", (b) => brotliCompressSync(b)],
  ];

  it.each(encoders)(
    "loads a fixture served with Content-Encoding: %s",
    async (encoding, encode) => {
      const compressed = encode(Buffer.from(VALID_FIXTURE_JSON, "utf-8"));
      const server = await startFakeServer((_req, res) => {
        // Like an S3 object stored with Content-Encoding metadata: always
        // compressed, regardless of the request's Accept-Encoding.
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": encoding,
          "content-length": String(compressed.byteLength),
        });
        res.end(compressed);
      });
      try {
        const result = await resolveFixturesValue(`${server.url}/f.json`, {
          validateOnLoad: true,
          logger: new Logger("silent"),
          cacheRoot: cacheDir,
        });
        expect(readFileSync(result.path, "utf-8")).toBe(VALID_FIXTURE_JSON);
      } finally {
        await server.close();
      }
    },
  );

  it("loads a raw-deflate body (no zlib wrapper) served with Content-Encoding: deflate", async () => {
    // Built-in fetch accepts raw deflate under "deflate", so guardedFetch must too.
    const compressed = deflateRawSync(Buffer.from(VALID_FIXTURE_JSON, "utf-8"));
    const server = await startFakeServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "deflate" });
      res.end(compressed);
    });
    try {
      const result = await resolveFixturesValue(`${server.url}/f.json`, {
        validateOnLoad: true,
        logger: new Logger("silent"),
        cacheRoot: cacheDir,
      });
      expect(readFileSync(result.path, "utf-8")).toBe(VALID_FIXTURE_JSON);
    } finally {
      await server.close();
    }
  });

  it("sends the default request headers built-in fetch sends", async () => {
    let seen: import("node:http").IncomingHttpHeaders = {};
    const server = await startFakeServer((req, res) => {
      seen = req.headers;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(VALID_FIXTURE_JSON);
    });
    try {
      await resolveFixturesValue(`${server.url}/f.json`, {
        validateOnLoad: true,
        logger: new Logger("silent"),
        cacheRoot: cacheDir,
      });
      expect(seen["user-agent"]).toBe("node");
      expect(seen["accept"]).toBe("*/*");
      expect(seen["accept-language"]).toBe("*");
      expect(seen["accept-encoding"]).toMatch(/gzip/);
      expect(seen["accept-encoding"]).toMatch(/deflate/);
    } finally {
      await server.close();
    }
  });

  it("loads from a host that returns 403 when User-Agent is missing", async () => {
    const server = await startFakeServer((req, res) => {
      if (!req.headers["user-agent"]) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("Forbidden: User-Agent required");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(VALID_FIXTURE_JSON);
    });
    try {
      const result = await resolveFixturesValue(`${server.url}/f.json`, {
        validateOnLoad: true,
        logger: new Logger("silent"),
        cacheRoot: cacheDir,
      });
      expect(readFileSync(result.path, "utf-8")).toBe(VALID_FIXTURE_JSON);
    } finally {
      await server.close();
    }
  });

  it("applies the size limit to DECOMPRESSED bytes (gzip bomb is rejected)", async () => {
    const maxBytes = 64 * 1024;
    // ~4 MB of JSON that gzips to a few KB: far under the cap on the wire,
    // far over it once inflated.
    const inflated = Buffer.from(
      JSON.stringify({ fixtures: [], pad: " ".repeat(4 * 1024 * 1024) }),
      "utf-8",
    );
    const compressed = gzipSync(inflated);
    expect(compressed.byteLength).toBeLessThan(maxBytes);
    const server = await startFakeServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "content-length": String(compressed.byteLength),
      });
      res.end(compressed);
    });
    try {
      await expect(
        resolveFixturesValue(`${server.url}/f.json`, {
          validateOnLoad: true,
          logger: new Logger("silent"),
          cacheRoot: cacheDir,
          maxBytes,
        }),
      ).rejects.toThrow(/response too large/);
    } finally {
      await server.close();
    }
  });

  it("rejects (does not crash) on a corrupt gzip body", async () => {
    const server = await startFakeServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      res.end(Buffer.from("this is not gzip data at all"));
    });
    try {
      await expect(
        resolveFixturesValue(`${server.url}/f.json`, {
          validateOnLoad: true,
          logger: new Logger("silent"),
          cacheRoot: cacheDir,
        }),
      ).rejects.toThrow(/Failed to fetch/);
    } finally {
      await server.close();
    }
  });
  it.each([
    ["corrupt", Buffer.from("this is not gzip data at all"), /incorrect header check/],
    [
      "truncated",
      gzipSync(Buffer.from(VALID_FIXTURE_JSON, "utf-8")).subarray(0, 20),
      /unexpected end of file/,
    ],
  ])("reports the zlib reason for a %s gzip body", async (_label, body, reason) => {
    const server = await startFakeServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      res.end(body);
    });
    try {
      await expect(
        resolveFixturesValue(`${server.url}/f.json`, {
          validateOnLoad: true,
          logger: new Logger("silent"),
          cacheRoot: cacheDir,
        }),
      ).rejects.toThrow(reason);
    } finally {
      await server.close();
    }
  });

  it("loads a body with 5 stacked codings (the built-in fetch maximum)", async () => {
    let compressed = Buffer.from(VALID_FIXTURE_JSON, "utf-8");
    for (let i = 0; i < 5; i++) compressed = gzipSync(compressed);
    const server = await startFakeServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip, gzip, gzip, gzip, gzip",
      });
      res.end(compressed);
    });
    try {
      const result = await resolveFixturesValue(`${server.url}/f.json`, {
        validateOnLoad: true,
        logger: new Logger("silent"),
        cacheRoot: cacheDir,
      });
      expect(readFileSync(result.path, "utf-8")).toBe(VALID_FIXTURE_JSON);
    } finally {
      await server.close();
    }
  });

  it.each([6, 1000])(
    "rejects %i stacked codings without reading the body and releases the socket",
    async (count) => {
      let socketClosed!: Promise<void>;
      const server = await startFakeServer((req, res) => {
        socketClosed = new Promise((r) => req.socket.once("close", () => r()));
        // Headers only: the body never ends, so a client that read it would
        // hang until the fetch timeout.
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": Array(count).fill("gzip").join(", "),
        });
        res.write("x");
      });
      try {
        await expect(
          resolveFixturesValue(`${server.url}/f.json`, {
            validateOnLoad: true,
            logger: new Logger("silent"),
            cacheRoot: cacheDir,
            timeoutMs: 30_000,
          }),
        ).rejects.toThrow(
          new RegExp(`too many content-encodings in response: ${count}, maximum allowed is 5`),
        );
        await socketClosed;
      } finally {
        server.server.closeAllConnections();
        await server.close();
      }
    },
    10_000,
  );
});

describe("resolveFixturesValue: stalled upstream reports a timeout", () => {
  let cacheDir: string;

  beforeEach(() => {
    cacheDir = makeTmpDir();
  });

  afterEach(() => {
    rmSync(cacheDir, { recursive: true, force: true });
  });

  // Each server accepts the request and then stops sending, so only the
  // fetch timeout can end it.  The error must name the timeout, as it does
  // with built-in fetch.
  const json = Buffer.from(VALID_FIXTURE_JSON + " ".repeat(10_000), "utf-8");
  const stalls: Array<[string, (res: import("node:http").ServerResponse) => void]> = [
    ["no response at all", () => {}],
    ["identity headers only", (res) => res.writeHead(200).flushHeaders()],
    [
      "gzip headers only",
      (res) => res.writeHead(200, { "content-encoding": "gzip" }).flushHeaders(),
    ],
    [
      "identity headers and part of the body",
      (res) => {
        res.writeHead(200);
        res.write(json.subarray(0, 100));
      },
    ],
    [
      "gzip headers and part of the body",
      (res) => {
        res.writeHead(200, { "content-encoding": "gzip" });
        res.write(gzipSync(json).subarray(0, 20));
      },
    ],
  ];

  it.each(stalls)("reports a timeout when the upstream stalls after %s", async (_name, stall) => {
    const server = await startFakeServer((_req, res) => stall(res));
    try {
      await expect(
        resolveFixturesValue(`${server.url}/fx.json`, {
          validateOnLoad: true,
          logger: new Logger("silent"),
          cacheRoot: cacheDir,
          timeoutMs: 200,
        }),
      ).rejects.toThrow(/timed out after 200ms/);
    } finally {
      server.server.closeAllConnections();
      await server.close();
    }
  });
});
