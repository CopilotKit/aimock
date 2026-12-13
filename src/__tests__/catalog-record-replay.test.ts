/**
 * Record and replay of the catalog GETs (model listings, model details and key
 * checks). In record mode aimock forwards each one to the configured provider,
 * hands the client the provider's real status and body, and saves the answer
 * under the request's test id; a later run replays it with no provider at all.
 * Without a recording the synthesized catalog answers, exactly as before.
 *
 * The fake upstream answers like the real providers: their real list and
 * detail bodies, and the error each one really sends for a wrong key (OpenAI,
 * Anthropic and OpenRouter 401; Gemini 400 API_KEY_INVALID).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer, type ServerInstance } from "../server.js";
import { loadFixturesFromDir, validateFixtures, entryToFixture } from "../fixture-loader.js";
import { slugifyTestId } from "../helpers.js";
import type { FixtureFileEntry } from "../types.js";

// ---------------------------------------------------------------------------
// The fake providers
// ---------------------------------------------------------------------------

const OPENAI_KEY = "sk-proj-realopenaikey0123456789";
const ANTHROPIC_KEY = "sk-ant-api03-realanthropickey0123456789";
const GEMINI_KEY = "AIzaSyRealGeminiKey0123456789abcdef";
const OPENROUTER_KEY = "sk-or-v1-realopenrouterkey0123456789";
const WRONG_KEY = "sk-wrong-key-abcdefghijklmnop7890";
const ALL_KEYS = [OPENAI_KEY, ANTHROPIC_KEY, GEMINI_KEY, OPENROUTER_KEY, WRONG_KEY];

const OPENAI_LIST = {
  object: "list",
  data: [
    { id: "gpt-4o-mini", object: "model", created: 1721172741, owned_by: "system" },
    { id: "gpt-4.1", object: "model", created: 1744316542, owned_by: "system" },
  ],
};
const OPENAI_MODEL = {
  id: "gpt-4o-mini",
  object: "model",
  created: 1721172741,
  owned_by: "system",
};
const OPENAI_401 = {
  error: {
    message:
      "Incorrect API key provided: sk-wrong***7890. You can find your API key at https://platform.openai.com/account/api-keys.",
    type: "invalid_request_error",
    param: null,
    code: "invalid_api_key",
  },
};

const ANTHROPIC_PAGE = {
  data: [
    {
      type: "model",
      id: "claude-sonnet-4-5-20250929",
      display_name: "Claude Sonnet 4.5",
      created_at: "2025-09-29T00:00:00Z",
    },
  ],
  has_more: true,
  first_id: "claude-sonnet-4-5-20250929",
  last_id: "claude-sonnet-4-5-20250929",
};
const ANTHROPIC_MODEL = ANTHROPIC_PAGE.data[0];
const ANTHROPIC_401 = {
  type: "error",
  error: { type: "authentication_error", message: "invalid x-api-key" },
  request_id: "req_011CVzWgN4mVdX2tK8Lq7aBc",
};

const GEMINI_LIST = {
  models: [
    {
      name: "models/gemini-2.5-flash",
      version: "001",
      displayName: "Gemini 2.5 Flash",
      inputTokenLimit: 1048576,
      outputTokenLimit: 65536,
      supportedGenerationMethods: ["generateContent", "countTokens"],
      temperature: 1,
      topP: 0.95,
      topK: 64,
      maxTemperature: 2,
      thinking: true,
    },
  ],
  nextPageToken: "Ch5tb2RlbHMvZ2VtaW5pLTIuNS1mbGFzaA==",
};
const GEMINI_MODEL = GEMINI_LIST.models[0];
const GEMINI_400 = {
  error: {
    code: 400,
    message: "API key not valid. Please pass a valid API key.",
    status: "INVALID_ARGUMENT",
    details: [
      {
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        reason: "API_KEY_INVALID",
        domain: "googleapis.com",
        metadata: { service: "generativelanguage.googleapis.com" },
      },
      {
        "@type": "type.googleapis.com/google.rpc.LocalizedMessage",
        locale: "en-US",
        message: "API key not valid. Please pass a valid API key.",
      },
    ],
  },
};

const OPENROUTER_MODELS = {
  data: [{ id: "openai/gpt-4o-mini", canonical_slug: "openai/gpt-4o-mini", name: "GPT-4o-mini" }],
};
const OPENROUTER_KEY_INFO = {
  data: {
    label: "sk-or-v1-0e6...1c96",
    limit: null,
    usage: 0.0123,
    is_free_tier: false,
    limit_remaining: null,
  },
};
const OPENROUTER_CREDITS = { data: { total_credits: 10, total_usage: 0.0123 } };
const OPENROUTER_401 = { error: { message: "User not found.", code: 401 } };

const OLLAMA_TAGS = {
  models: [
    {
      name: "llama3.2:latest",
      model: "llama3.2:latest",
      modified_at: "2025-11-02T10:11:12.123456789Z",
      size: 2019393189,
      digest: "a80c4f17acd55265feec403c7aef86be0c25983ab279d83f3bcd3abbcb5b8b72",
      details: {
        parent_model: "",
        format: "gguf",
        family: "llama",
        families: ["llama"],
        parameter_size: "3.2B",
        quantization_level: "Q4_K_M",
      },
    },
  ],
};

interface UpstreamHit {
  url: string;
  headers: http.IncomingHttpHeaders;
}

function bearer(req: http.IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  return auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : undefined;
}

function startFakeProviders(): Promise<{
  url: string;
  hits: UpstreamHit[];
  close: () => Promise<void>;
}> {
  const hits: UpstreamHit[] = [];
  const server = http.createServer((req, res) => {
    hits.push({ url: req.url ?? "", headers: req.headers });
    const url = new URL(req.url ?? "/", "http://upstream");
    const send = (status: number, body: unknown, contentType = "application/json"): void => {
      res.writeHead(status, { "Content-Type": contentType });
      res.end(JSON.stringify(body));
    };
    const p = url.pathname;
    if (p.startsWith("/v1beta/models")) {
      const key = req.headers["x-goog-api-key"] ?? url.searchParams.get("key");
      if (key !== GEMINI_KEY) return send(400, GEMINI_400, "application/json; charset=UTF-8");
      return send(
        200,
        p === "/v1beta/models" ? GEMINI_LIST : GEMINI_MODEL,
        "application/json; charset=UTF-8",
      );
    }
    if (p.startsWith("/v1/models") && req.headers["anthropic-version"] !== undefined) {
      if (req.headers["x-api-key"] !== ANTHROPIC_KEY) return send(401, ANTHROPIC_401);
      return send(200, p === "/v1/models" ? ANTHROPIC_PAGE : ANTHROPIC_MODEL);
    }
    if (p.startsWith("/v1/models")) {
      if (bearer(req) !== OPENAI_KEY) return send(401, OPENAI_401);
      return send(200, p === "/v1/models" ? OPENAI_LIST : OPENAI_MODEL);
    }
    if (p.startsWith("/api/v1/")) {
      if (bearer(req) !== OPENROUTER_KEY) return send(401, OPENROUTER_401);
      if (p === "/api/v1/models") return send(200, OPENROUTER_MODELS);
      if (p === "/api/v1/key") return send(200, OPENROUTER_KEY_INFO);
      if (p === "/api/v1/credits") return send(200, OPENROUTER_CREDITS);
    }
    if (p === "/api/tags") return send(200, OLLAMA_TAGS, "application/json; charset=utf-8");
    send(404, { error: "fake provider: unknown path" });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${port}`,
        hits,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

// ---------------------------------------------------------------------------
// The cases: every catalog GET, with a working key and a wrong one
// ---------------------------------------------------------------------------

interface CatalogCase {
  name: string;
  provider: "openai" | "anthropic" | "gemini" | "openrouter" | "ollama";
  path: string;
  headers: (key: string) => Record<string, string>;
  /** Builds the query when the key travels in the URL. */
  query?: (key: string) => string;
  ok: { status: number; body: unknown };
  wrong?: { status: number; body: unknown };
}

const anthropicHeaders = (key: string) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" });
const bearerHeaders = (key: string) => ({ authorization: `Bearer ${key}` });

const CASES: CatalogCase[] = [
  {
    name: "openai list",
    provider: "openai",
    path: "/v1/models",
    headers: bearerHeaders,
    ok: { status: 200, body: OPENAI_LIST },
    wrong: { status: 401, body: OPENAI_401 },
  },
  {
    name: "openai detail",
    provider: "openai",
    path: "/v1/models/gpt-4o-mini",
    headers: bearerHeaders,
    ok: { status: 200, body: OPENAI_MODEL },
    wrong: { status: 401, body: OPENAI_401 },
  },
  {
    name: "anthropic list",
    provider: "anthropic",
    path: "/v1/models?limit=1",
    headers: anthropicHeaders,
    ok: { status: 200, body: ANTHROPIC_PAGE },
    wrong: { status: 401, body: ANTHROPIC_401 },
  },
  {
    name: "anthropic detail",
    provider: "anthropic",
    path: "/v1/models/claude-sonnet-4-5-20250929",
    headers: anthropicHeaders,
    ok: { status: 200, body: ANTHROPIC_MODEL },
    wrong: { status: 401, body: ANTHROPIC_401 },
  },
  {
    name: "gemini list key in query",
    provider: "gemini",
    path: "/v1beta/models",
    headers: () => ({}),
    query: (key) => `pageSize=50&key=${key}`,
    ok: { status: 200, body: GEMINI_LIST },
    wrong: { status: 400, body: GEMINI_400 },
  },
  {
    name: "gemini detail key in header",
    provider: "gemini",
    path: "/v1beta/models/gemini-2.5-flash",
    headers: (key) => ({ "x-goog-api-key": key }),
    ok: { status: 200, body: GEMINI_MODEL },
    wrong: { status: 400, body: GEMINI_400 },
  },
  {
    name: "openrouter models",
    provider: "openrouter",
    path: "/api/v1/models",
    headers: bearerHeaders,
    ok: { status: 200, body: OPENROUTER_MODELS },
    wrong: { status: 401, body: OPENROUTER_401 },
  },
  {
    name: "openrouter key",
    provider: "openrouter",
    path: "/api/v1/key",
    headers: bearerHeaders,
    ok: { status: 200, body: OPENROUTER_KEY_INFO },
    wrong: { status: 401, body: OPENROUTER_401 },
  },
  {
    name: "openrouter credits",
    provider: "openrouter",
    path: "/api/v1/credits",
    headers: bearerHeaders,
    ok: { status: 200, body: OPENROUTER_CREDITS },
    wrong: { status: 401, body: OPENROUTER_401 },
  },
  {
    name: "ollama tags",
    provider: "ollama",
    path: "/api/tags",
    headers: () => ({}),
    ok: { status: 200, body: OLLAMA_TAGS },
  },
];

const REAL_KEY: Record<CatalogCase["provider"], string> = {
  openai: OPENAI_KEY,
  anthropic: ANTHROPIC_KEY,
  gemini: GEMINI_KEY,
  openrouter: OPENROUTER_KEY,
  ollama: "unused",
};

function requestUrl(base: string, c: CatalogCase, key: string): string {
  if (!c.query) return `${base}${c.path}`;
  return `${base}${c.path}${c.path.includes("?") ? "&" : "?"}${c.query(key)}`;
}

async function get(
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; contentType: string | null; body: unknown }> {
  const res = await fetch(url, { headers });
  const text = await res.text();
  return {
    status: res.status,
    contentType: res.headers.get("content-type"),
    body: JSON.parse(text),
  };
}

function okTestId(c: CatalogCase): string {
  return `catalog > ${c.name} > working key`;
}
function wrongTestId(c: CatalogCase): string {
  return `catalog > ${c.name} > wrong key`;
}

function readTree(dir: string): string[] {
  const out: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) out.push(...readTree(full));
    else out.push(fs.readFileSync(full, "utf-8"));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Record once, then replay with no provider
// ---------------------------------------------------------------------------

describe("catalog GETs record the provider's real answer and replay it", () => {
  let upstream: Awaited<ReturnType<typeof startFakeProviders>>;
  let recorder: ServerInstance;
  let fixturePath: string;
  const recorded = new Map<string, { status: number; contentType: string | null; body: unknown }>();

  beforeAll(async () => {
    upstream = await startFakeProviders();
    fixturePath = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-catalog-record-"));
    recorder = await createServer([], {
      port: 0,
      logLevel: "silent",
      record: {
        providers: {
          openai: upstream.url,
          anthropic: upstream.url,
          gemini: upstream.url,
          openrouter: upstream.url,
          ollama: upstream.url,
        },
        fixturePath,
      },
    });

    for (const c of CASES) {
      const key = REAL_KEY[c.provider];
      recorded.set(
        okTestId(c),
        await get(requestUrl(recorder.url, c, key), {
          ...c.headers(key),
          "X-Test-Id": okTestId(c),
        }),
      );
      if (c.wrong) {
        recorded.set(
          wrongTestId(c),
          await get(requestUrl(recorder.url, c, WRONG_KEY), {
            ...c.headers(WRONG_KEY),
            "X-Test-Id": wrongTestId(c),
          }),
        );
      }
    }
    await new Promise<void>((r) => recorder.server.close(() => r()));
  });

  afterAll(async () => {
    await upstream?.close();
    if (fixturePath) fs.rmSync(fixturePath, { recursive: true, force: true });
  });

  it.each(CASES)("$name: record mode hands back the provider's real status and body", (c) => {
    const ok = recorded.get(okTestId(c));
    expect(ok?.status).toBe(c.ok.status);
    expect(ok?.body).toEqual(c.ok.body);
    if (c.wrong) {
      const wrong = recorded.get(wrongTestId(c));
      expect(wrong?.status).toBe(c.wrong.status);
      expect(wrong?.body).toEqual(c.wrong.body);
    }
  });

  it("each answer is saved under its own test id, in the provider's file", () => {
    for (const c of CASES) {
      for (const testId of c.wrong ? [okTestId(c), wrongTestId(c)] : [okTestId(c)]) {
        const file = path.join(fixturePath, slugifyTestId(testId), `${c.provider}.json`);
        expect(fs.existsSync(file), file).toBe(true);
      }
    }
  });

  it("no credential is ever written to a recording", () => {
    const files = readTree(fixturePath);
    expect(files.length).toBeGreaterThan(0);
    for (const text of files) {
      for (const key of ALL_KEYS) expect(text).not.toContain(key);
      // No header is saved. (Anthropic's own 401 message names "x-api-key", so
      // look for the header as a saved key, not the word.)
      for (const header of ["authorization", "x-api-key", "x-goog-api-key"]) {
        expect(text.toLowerCase()).not.toContain(`"${header}":`);
      }
    }
  });

  it("the recordings load and pass validation", () => {
    const fixtures = loadFixturesFromDir(fixturePath);
    expect(fixtures.length).toBe(CASES.reduce((n, c) => n + (c.wrong ? 2 : 1), 0));
    expect(validateFixtures(fixtures).filter((r) => r.severity === "error")).toEqual([]);
  });

  it.each([false, true])(
    "replay (strict %s) serves each recording under its own test id with no provider",
    async (strict) => {
      const hitsBefore = upstream.hits.length;
      const replay = await createServer(loadFixturesFromDir(fixturePath), {
        port: 0,
        logLevel: "silent",
        strict,
      });
      try {
        for (const c of CASES) {
          // No key at all on replay: the answer comes from the recording.
          const ok = await get(requestUrl(replay.url, c, "sk-aimock-placeholder"), {
            ...c.headers("sk-aimock-placeholder"),
            "X-Test-Id": okTestId(c),
          });
          expect(ok.status, c.name).toBe(c.ok.status);
          expect(ok.body, c.name).toEqual(c.ok.body);
          expect(ok.contentType, c.name).toContain("application/json");
          if (c.wrong) {
            const wrong = await get(requestUrl(replay.url, c, "sk-aimock-placeholder"), {
              ...c.headers("sk-aimock-placeholder"),
              "X-Test-Id": wrongTestId(c),
            });
            expect(wrong.status, c.name).toBe(c.wrong.status);
            expect(wrong.body, c.name).toEqual(c.wrong.body);
          }
        }
      } finally {
        await new Promise<void>((r) => replay.server.close(() => r()));
      }
      expect(upstream.hits.length).toBe(hitsBefore);
    },
  );

  it("an unrecorded catalog GET still gets the synthesized answer", async () => {
    const replay = await createServer(loadFixturesFromDir(fixturePath), {
      port: 0,
      logLevel: "silent",
    });
    try {
      const res = await get(`${replay.url}/v1/models`, {
        authorization: "Bearer sk-aimock-placeholder",
        "X-Test-Id": "catalog > never recorded",
      });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ object: "list" });
      const data = (res.body as { data: { owned_by: string }[] }).data;
      expect(data.length).toBeGreaterThan(0);
      for (const model of data) expect(model.owned_by).toBe("aimock");
    } finally {
      await new Promise<void>((r) => replay.server.close(() => r()));
    }
  });
});

// ---------------------------------------------------------------------------
// aimock's own provider keys replace a placeholder, as they do for POSTs
// ---------------------------------------------------------------------------

describe("catalog GETs use record.providerKeys like every other recorded request", () => {
  it("a placeholder key is replaced by the configured key, and neither is saved", async () => {
    const upstream = await startFakeProviders();
    const fixturePath = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-catalog-keys-"));
    const recorder = await createServer([], {
      port: 0,
      logLevel: "silent",
      record: {
        providers: { openai: upstream.url, gemini: upstream.url },
        providerKeys: { openai: OPENAI_KEY, gemini: GEMINI_KEY },
        fixturePath,
      },
    });
    try {
      const openai = await get(`${recorder.url}/v1/models`, {
        authorization: "Bearer sk-aimock-placeholder",
        "X-Test-Id": "catalog keys > openai",
      });
      expect(openai.status).toBe(200);
      expect(openai.body).toEqual(OPENAI_LIST);

      const gemini = await get(`${recorder.url}/v1beta/models?key=sk-aimock-placeholder`, {
        "X-Test-Id": "catalog keys > gemini",
      });
      expect(gemini.status).toBe(200);
      expect(gemini.body).toEqual(GEMINI_LIST);

      const geminiHit = upstream.hits.find((h) => h.url.startsWith("/v1beta/models"));
      expect(geminiHit?.headers["x-goog-api-key"]).toBe(GEMINI_KEY);
      expect(geminiHit?.url).not.toContain("sk-aimock-placeholder");

      for (const text of readTree(fixturePath)) {
        expect(text).not.toContain(OPENAI_KEY);
        expect(text).not.toContain(GEMINI_KEY);
        expect(text).not.toContain("sk-aimock-placeholder");
      }
    } finally {
      await new Promise<void>((r) => recorder.server.close(() => r()));
      await upstream.close();
      fs.rmSync(fixturePath, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// The fixture shape is checked when it is loaded
// ---------------------------------------------------------------------------

describe("catalog fixtures are validated at load", () => {
  const valid: FixtureFileEntry = {
    match: {
      endpoint: "catalog",
      catalogRequest: {
        provider: "anthropic",
        method: "GET",
        path: "/v1/models",
        query: "limit=1",
      },
    },
    response: { json: ANTHROPIC_PAGE, status: 200 },
  } as FixtureFileEntry;

  it("a well-formed catalog fixture has no findings", () => {
    expect(validateFixtures([entryToFixture(valid)])).toEqual([]);
  });

  it.each([
    ["no catalogRequest", { match: { endpoint: "catalog" }, response: { json: {} } }],
    [
      "an unknown provider",
      {
        match: { endpoint: "catalog", catalogRequest: { provider: "acme", path: "/v1/models" } },
        response: { json: {} },
      },
    ],
    [
      "a method other than GET",
      {
        match: {
          endpoint: "catalog",
          catalogRequest: { provider: "openai", method: "POST", path: "/v1/models" },
        },
        response: { json: {} },
      },
    ],
    [
      "a path without a leading slash",
      {
        match: { endpoint: "catalog", catalogRequest: { provider: "openai", path: "v1/models" } },
        response: { json: {} },
      },
    ],
    [
      "a response that is not json",
      {
        match: { endpoint: "catalog", catalogRequest: { provider: "openai", path: "/v1/models" } },
        response: { content: "hello" },
      },
    ],
    [
      "catalogRequest without endpoint catalog",
      {
        match: { catalogRequest: { provider: "openai", path: "/v1/models" } },
        response: { json: {} },
      },
    ],
  ])("%s is an error", (_name, entry) => {
    const results = validateFixtures([entryToFixture(entry as unknown as FixtureFileEntry)]);
    expect(results.some((r) => r.severity === "error")).toBe(true);
  });
});
