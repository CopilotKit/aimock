import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import * as http from "node:http";
import * as net from "node:net";
import {
  inboundKeyEntry,
  inboundSecrets,
  resolveInboundAuth,
  selectInboundAuthSource,
  validateRequestApiKey,
} from "../api-key-auth.js";
import { ACCESS_LOG_PREFIX, fingerprintSecret, validateAccessLogOption } from "../access-log.js";
import {
  accessLogOption,
  startFromConfig,
  trustProxyOption,
  type AimockConfig,
} from "../config-loader.js";
import type {
  ApiKeyAuthConfig,
  MockServerOptions,
  NamedApiKeyConfig,
  RecordProviderKey,
} from "../types.js";

const CANARY = "canary-secret-q7Zx41";

/** The startup error for an auth value, or "" when it is accepted. */
function thrownMessage(value: unknown): string {
  try {
    resolveInboundAuth({ value, label: "options.auth" }, { CANARY_ENV: CANARY });
  } catch (err) {
    return (err as Error).message;
  }
  return "";
}

function fakeRequest(headers: Record<string, string>): http.IncomingMessage {
  const req = new http.IncomingMessage(new net.Socket());
  for (const [name, value] of Object.entries(headers)) {
    req.rawHeaders.push(name, value);
    req.headers[name.toLowerCase()] = value;
  }
  return req;
}

describe("named inbound keys: configuration", () => {
  it("resolves named keys with their policy and fingerprint", () => {
    const resolved = resolveInboundAuth({
      value: {
        keys: [
          { id: "partner", secret: "partner-secret-1", upstream: false },
          {
            id: "ci",
            secret: "ci-secret-1",
            providers: ["openai"],
            models: ["gpt-5.4-mini", "claude-*"],
            rpm: 60,
            concurrency: 2,
          },
        ],
      },
      label: "options.auth",
    });
    expect(resolved.policy.enabled).toBe(true);
    expect(resolved.policy.keys).toHaveLength(2);
    const partner = resolved.policy.entries?.[0];
    expect(partner).toMatchObject({ id: "partner", named: true, policy: { upstream: false } });
    expect(partner?.fingerprint).toBe(fingerprintSecret("partner-secret-1"));
    expect(resolved.policy.entries?.[1]?.policy).toEqual({
      upstream: true,
      providers: ["openai"],
      models: ["gpt-5.4-mini", "claude-*"],
      rpm: 60,
      concurrency: 2,
    });
  });

  it("keeps apiKeys-only configuration unchanged, as anonymous unrestricted keys", () => {
    const resolved = resolveInboundAuth({ value: { apiKeys: ["a1"] }, label: "options.auth" });
    expect(resolved.publicConfig).toEqual({ apiKeys: ["a1"] });
    expect(resolved.policy.entries?.[0]).toMatchObject({
      id: "anonymous",
      named: false,
      policy: { upstream: true },
    });
  });

  it("reads secretEnv from the environment", () => {
    const resolved = resolveInboundAuth(
      { value: { keys: [{ id: "env-key", secretEnv: "MY_KEY" }] }, label: "options.auth" },
      { MY_KEY: "from-env-secret" },
    );
    expect(resolved.publicConfig?.keys?.[0]?.secret).toBe("from-env-secret");
    expect(resolved.publicConfig?.keys?.[0]?.secretEnv).toBeUndefined();
  });

  it("rejects bad named keys without printing secrets", () => {
    const bad: unknown[] = [
      { keys: [{ id: "a" }] },
      { keys: [{ id: "a", secret: CANARY, secretEnv: "X" }] },
      { keys: [{ id: "", secret: CANARY }] },
      { keys: [{ id: "has space", secret: CANARY }] },
      { keys: [{ id: "a", secret: CANARY, rpm: 0 }] },
      { keys: [{ id: "a", secret: CANARY, concurrency: 1.5 }] },
      { keys: [{ id: "a", secret: CANARY, upstream: "no" }] },
      { keys: [{ id: "a", secret: CANARY, models: ["gpt*x"] }] },
      { keys: [{ id: "a", secret: CANARY, providers: [""] }] },
      { keys: [{ id: "a", secret: CANARY, providers: ["OpenAI"] }] },
      { keys: [{ id: "anonymous", secret: CANARY }] },
      { keys: [{ id: "a", secret: CANARY, typo: true }] },
      { keys: [] },
      {
        keys: [
          { id: "a", secret: CANARY },
          { id: "a", secret: "s2" },
        ],
      },
      { keys: [{ id: "a", secretEnv: "UNSET_ENV_FOR_TEST" }] },
      { keys: [{ id: "a", secretEnv: "CANARY_ENV", providers: ["nope"] }] },
    ];
    for (const value of bad) {
      expect(() =>
        resolveInboundAuth({ value, label: "options.auth" }, { CANARY_ENV: CANARY }),
      ).toThrow();
      expect(thrownMessage(value)).not.toContain(CANARY);
    }
  });

  it.each([
    ["rpm", Number.MAX_SAFE_INTEGER + 1],
    ["rpm", 1e300],
    ["concurrency", Number.MAX_SAFE_INTEGER + 1],
    ["concurrency", 2 ** 60],
  ])("rejects %s %d, above Number.MAX_SAFE_INTEGER, at startup", (field, value) => {
    const message = thrownMessage({ keys: [{ id: "k1", secret: CANARY, [field]: value }] });
    expect(message).toBe(
      `options.auth.keys[0].${field} must be a positive integer, at most ${Number.MAX_SAFE_INTEGER}`,
    );
    expect(message).not.toContain(CANARY);
  });

  it.each([null, "k1", ["k1"], 7])("rejects a keys entry that is not an object (%j)", (entry) => {
    expect(thrownMessage({ keys: [entry] })).toBe("options.auth.keys[0] must be an object");
  });

  it("accepts rpm and concurrency of exactly Number.MAX_SAFE_INTEGER", () => {
    const resolved = resolveInboundAuth({
      value: {
        keys: [
          {
            id: "k1",
            secret: "s",
            rpm: Number.MAX_SAFE_INTEGER,
            concurrency: Number.MAX_SAFE_INTEGER,
          },
        ],
      },
      label: "options.auth",
    });
    expect(resolved.policy.entries?.[0]?.policy).toMatchObject({
      rpm: Number.MAX_SAFE_INTEGER,
      concurrency: Number.MAX_SAFE_INTEGER,
    });
  });

  it.each([
    ["rpm", 1.5],
    ["concurrency", 0],
    ["rpm", -1],
  ])("rejects %s %d with the same clear message", (field, value) => {
    expect(thrownMessage({ keys: [{ id: "k1", secret: CANARY, [field]: value }] })).toBe(
      `options.auth.keys[0].${field} must be a positive integer, at most ${Number.MAX_SAFE_INTEGER}`,
    );
  });

  it("rejects an unknown or wrong-case provider, naming the key id and the value", () => {
    for (const bad of ["OpenAI", "open-ai", "Gemini"]) {
      const message = thrownMessage({
        keys: [{ id: "ci-bot", secret: CANARY, providers: ["openai", bad] }],
      });
      expect(message).toContain("ci-bot");
      expect(message).toContain(JSON.stringify(bad));
      expect(message).not.toContain(CANARY);
    }
    // Every provider key aimock routes to is accepted.
    const resolved = resolveInboundAuth({
      value: {
        keys: [
          {
            id: "all",
            secret: "all-secret",
            providers: ["openai", "anthropic", "gemini", "gemini-interactions", "vertexai"],
          },
        ],
      },
      label: "options.auth",
    });
    expect(resolved.policy.entries?.[0]?.policy.providers).toHaveLength(5);
  });

  it.each(["providers", "models"])(
    "rejects an empty %s list, which would deny everything, and says to omit it",
    (field) => {
      const message = thrownMessage({ keys: [{ id: "k1", secret: CANARY, [field]: [] }] });
      expect(message).toContain(`.${field}`);
      expect(message).toMatch(/must not be empty/);
      expect(message).toMatch(/omit it to allow all/i);
      expect(message).not.toContain(CANARY);
    },
  );

  it.each([[""], ["  "], ["a**"], ["*a*"], ["**"], [7]])("rejects the models entry %j", (entry) => {
    const message = thrownMessage({ keys: [{ id: "k1", secret: CANARY, models: [entry] }] });
    expect(message).toMatch(/models\[0\]/);
    expect(message).not.toContain(CANARY);
  });

  it("accepts exact models and one trailing '*'", () => {
    const resolved = resolveInboundAuth({
      value: { keys: [{ id: "k1", secret: "s", models: ["gpt-5", "claude-*", "*"] }] },
      label: "options.auth",
    });
    expect(resolved.policy.entries?.[0]?.policy.models).toEqual(["gpt-5", "claude-*", "*"]);
  });

  it("rejects the reserved key id anonymous", () => {
    for (const value of [
      { keys: [{ id: "anonymous", secret: CANARY }] },
      { apiKeys: ["a1"], keys: [{ id: "anonymous", secret: CANARY }] },
    ]) {
      const message = thrownMessage(value);
      expect(message).toMatch(/anonymous/);
      expect(message).toMatch(/reserved/);
      expect(message).not.toContain(CANARY);
    }
  });

  it("rejects a secret shared by two keys across apiKeys and keys", () => {
    let message = "";
    try {
      resolveInboundAuth({
        value: { apiKeys: ["dup-secret-x"], keys: [{ id: "k", secret: "dup-secret-x" }] },
        label: "options.auth",
      });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/duplicate/);
    expect(message).not.toContain("dup-secret-x");
  });
});

describe("named inbound keys: env and config precedence", () => {
  it("returns config auth untouched when neither env var is present", () => {
    const configAuth = { apiKeys: ["c1"] };
    expect(selectInboundAuthSource(configAuth, {})).toEqual({
      value: configAuth,
      label: "aimock.json.auth",
    });
  });

  it("AIMOCK_API_KEYS replaces config apiKeys and keeps config keys", () => {
    const source = selectInboundAuthSource(
      { apiKeys: ["c1"], keys: [{ id: "cfg", secret: "cfg-secret" }] },
      { AIMOCK_API_KEYS: "e1,e2" },
    );
    const resolved = resolveInboundAuth(source);
    expect(resolved.publicConfig).toEqual({
      apiKeys: ["e1", "e2"],
      keys: [{ id: "cfg", secret: "cfg-secret" }],
    });
  });

  it("AIMOCK_KEYS_JSON replaces config keys and keeps config apiKeys", () => {
    const source = selectInboundAuthSource(
      { apiKeys: ["c1"], keys: [{ id: "cfg", secret: "cfg-secret" }] },
      { AIMOCK_KEYS_JSON: JSON.stringify([{ id: "env", secret: "env-secret", rpm: 5 }]) },
    );
    const resolved = resolveInboundAuth(source);
    expect(resolved.publicConfig?.apiKeys).toEqual(["c1"]);
    expect(resolved.publicConfig?.keys?.map((k) => k.id)).toEqual(["env"]);
  });

  it("AIMOCK_KEYS_JSON alone works with no config", () => {
    const resolved = resolveInboundAuth(
      selectInboundAuthSource(undefined, {
        AIMOCK_KEYS_JSON: JSON.stringify([{ id: "env", secret: "env-secret" }]),
      }),
    );
    expect(resolved.policy.entries?.[0]?.id).toBe("env");
  });

  it("malformed AIMOCK_KEYS_JSON is a startup error", () => {
    expect(() => selectInboundAuthSource(undefined, { AIMOCK_KEYS_JSON: "{nope" })).toThrow(
      /AIMOCK_KEYS_JSON/,
    );
  });

  it.each([
    `[{"id":"k","secret":"${CANARY}`,
    `[{"id":"k","secret":"${CANARY}"}]x`,
    `${CANARY}`,
    `[{"id":"k","secret":"${CANARY}",}]`,
  ])("malformed AIMOCK_KEYS_JSON names the parse error, never the value (%#)", (text) => {
    let message = "";
    try {
      selectInboundAuthSource(undefined, { AIMOCK_KEYS_JSON: text });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/^AIMOCK_KEYS_JSON is not valid JSON \(.+\)/);
    expect(message).not.toContain(CANARY);
    expect(message).not.toContain(CANARY.slice(0, 4));
  });

  // Canaries longer than 28 characters: V8 then quotes only the first 10
  // characters of the input, followed by `...` (the truncated form).
  const LONG_CANARY = "sk-live-CANARY7f3Qx9LmZ2vB8nW4pK6tR1yH5jD0sA";
  const SAFE_DETAIL =
    /^AIMOCK_KEYS_JSON is not valid JSON \((?:at position \d+(?: \(line \d+ column \d+\))?|unexpected end of input|parse error)\): it must be a JSON array of key objects$/;

  it.each([
    // V8 short form: the whole input quoted (`"sk-l" is not valid JSON`).
    ["short form", "sk-l"],
    // V8 truncated form: the first 10 characters quoted, then `...`.
    ["truncated form", `${LONG_CANARY}"}]`],
    ["truncated form, secret after a bad token", `[x,"${LONG_CANARY}"]`],
    // V8 mid-input form: `..."<context>"...` around the bad token.
    ["mid-input form", `[{"id":"k","secret":"x"}, x, "${LONG_CANARY}"]`],
    ["mid-input form, secret before the bad token", `[{"id":"k","secret":"${LONG_CANARY}"}, x]`],
    ["position form", `[{"id":"k","secret":"${LONG_CANARY}",}]`],
    ["end of input", ""],
  ])("malformed AIMOCK_KEYS_JSON (%s) gives only a position or a fixed phrase", (_label, text) => {
    let message = "";
    try {
      selectInboundAuthSource(undefined, { AIMOCK_KEYS_JSON: text });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(SAFE_DETAIL);
    expect(message).not.toContain("sk-l");
    expect(message).not.toContain("CANARY");
    expect(message).not.toContain('"');
  });

  it("an empty AIMOCK_API_KEYS next to AIMOCK_KEYS_JSON means apiKeys []", () => {
    const resolved = resolveInboundAuth(
      selectInboundAuthSource(
        { apiKeys: ["c1"] },
        {
          AIMOCK_API_KEYS: "",
          AIMOCK_KEYS_JSON: JSON.stringify([{ id: "env", secret: "env-secret" }]),
        },
      ),
    );
    expect(resolved.publicConfig?.apiKeys).toEqual([]);
    expect(resolved.policy.entries?.map((entry) => entry.id)).toEqual(["env"]);
  });

  it("an empty AIMOCK_API_KEYS alone fails startup, as on main", () => {
    expect(() =>
      resolveInboundAuth(selectInboundAuthSource({ apiKeys: ["c1"] }, { AIMOCK_API_KEYS: "" })),
    ).toThrow(/^AIMOCK_API_KEYS\.apiKeys\[0\] must not be empty$/);
  });

  it.each([
    [{ id: "k" }, "AIMOCK_KEYS_JSON must be an array"],
    [[], "AIMOCK_KEYS_JSON must not be empty"],
    [
      [
        { id: "k", secret: CANARY },
        { id: "k", secret: "other-secret" },
      ],
      'AIMOCK_KEYS_JSON must not repeat the id "k"',
    ],
  ])("an invalid AIMOCK_KEYS_JSON value names AIMOCK_KEYS_JSON exactly (%#)", (keys, prefix) => {
    let message = "";
    try {
      resolveInboundAuth(
        selectInboundAuthSource(undefined, { AIMOCK_KEYS_JSON: JSON.stringify(keys) }),
      );
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message.startsWith(prefix), message).toBe(true);
    expect(message).not.toContain(CANARY);
  });

  it("an AIMOCK_KEYS_JSON entry error is the exact startup message", () => {
    let message = "";
    try {
      resolveInboundAuth(
        selectInboundAuthSource(undefined, {
          AIMOCK_KEYS_JSON: JSON.stringify([{ id: "k", secret: CANARY, rpm: 0 }]),
        }),
      );
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe(
      `AIMOCK_KEYS_JSON[0].rpm must be a positive integer, at most ${Number.MAX_SAFE_INTEGER}`,
    );
  });

  it.each([["not-an-object"], [["a1"]], [null], [7]])(
    "AIMOCK_KEYS_JSON with a non-object config auth %j fails, not drops it",
    (configAuth) => {
      expect(() =>
        selectInboundAuthSource(configAuth, {
          AIMOCK_KEYS_JSON: JSON.stringify([{ id: "env", secret: "env-secret" }]),
        }),
      ).toThrow(/^aimock\.json\.auth must be an object/);
    },
  );

  it("AIMOCK_KEYS_JSON with no config apiKeys gives apiKeys []", () => {
    const resolved = resolveInboundAuth(
      selectInboundAuthSource(
        { keys: [] },
        { AIMOCK_KEYS_JSON: JSON.stringify([{ id: "env", secret: "env-secret" }]) },
      ),
    );
    expect(resolved.publicConfig?.apiKeys).toEqual([]);
  });

  it("duplicate secrets between AIMOCK_API_KEYS and AIMOCK_KEYS_JSON fail", () => {
    const source = selectInboundAuthSource(undefined, {
      AIMOCK_API_KEYS: "same-secret",
      AIMOCK_KEYS_JSON: JSON.stringify([{ id: "k", secret: "same-secret" }]),
    });
    expect(() => resolveInboundAuth(source)).toThrow(/duplicate/);
  });
});

describe("named inbound keys: request matching", () => {
  it("reports which key a request used", () => {
    const resolved = resolveInboundAuth({
      value: { apiKeys: ["anon-1"], keys: [{ id: "named", secret: "named-secret" }] },
      label: "options.auth",
    });
    const named = validateRequestApiKey(
      fakeRequest({ Authorization: "Bearer named-secret" }),
      resolved.policy,
    );
    expect(named.ok).toBe(true);
    expect(named.ok && inboundKeyEntry(resolved.policy, named.index)?.id).toBe("named");
    const anon = validateRequestApiKey(fakeRequest({ "x-api-key": "anon-1" }), resolved.policy);
    expect(anon.ok && inboundKeyEntry(resolved.policy, anon.index)?.id).toBe("anonymous");
    expect(validateRequestApiKey(fakeRequest({ "x-api-key": "wrong" }), resolved.policy).ok).toBe(
      false,
    );
  });

  it("lists every inbound secret for egress stripping", () => {
    expect(inboundSecrets({ apiKeys: ["a"], keys: [{ id: "n", secret: "named-secret" }] })).toEqual(
      ["a", "named-secret"],
    );
    expect(inboundSecrets(undefined)).toEqual([]);
  });
});

describe("named inbound keys: public types", () => {
  it("keeps auth as ApiKeyAuthConfig with apiKeys required; named keys are an optional field", () => {
    expectTypeOf<ApiKeyAuthConfig["apiKeys"]>().toEqualTypeOf<readonly string[]>();
    expectTypeOf<NonNullable<MockServerOptions["auth"]>>().toEqualTypeOf<ApiKeyAuthConfig>();
    const legacy: ApiKeyAuthConfig = { apiKeys: ["x"] };
    expectTypeOf(legacy.apiKeys).toEqualTypeOf<readonly string[]>();
    // A downstream reader of auth.apiKeys still compiles.
    const opts: MockServerOptions = { auth: legacy };
    expect(opts.auth?.apiKeys.length).toBe(1);
    expect(opts.auth?.apiKeys.map((key) => key.toUpperCase())).toEqual(["X"]);
    // @ts-expect-error apiKeys stays required
    const empty: MockServerOptions["auth"] = {};
    // @ts-expect-error apiKeys stays required next to keys
    const keysOnly: MockServerOptions["auth"] = { keys: [{ id: "n", secret: "s" }] };
    const named: MockServerOptions["auth"] = { apiKeys: [], keys: [{ id: "n", secret: "s" }] };
    const both: MockServerOptions["auth"] = { apiKeys: ["x"], keys: [{ id: "n", secret: "s" }] };
    expectTypeOf<NamedApiKeyConfig["providers"]>().toEqualTypeOf<
      readonly RecordProviderKey[] | undefined
    >();
    expect([legacy, empty, keysOnly, named, both]).toHaveLength(5);
  });

  it("apiKeys [] is accepted only next to named keys", () => {
    const resolved = resolveInboundAuth({
      value: { apiKeys: [], keys: [{ id: "n", secret: "named-only" }] },
      label: "options.auth",
    });
    expect(resolved.publicConfig).toEqual({
      apiKeys: [],
      keys: [{ id: "n", secret: "named-only" }],
    });
    expect(resolved.policy.entries?.map((entry) => entry.id)).toEqual(["n"]);
    // Without named keys an empty apiKeys still fails, as on main.
    expect(thrownMessage({ apiKeys: [] })).toBe("options.auth.apiKeys must not be empty");
    expect(thrownMessage({})).toBe("options.auth.apiKeys must be an array");
  });

  it("a named-keys config without apiKeys resolves to apiKeys []", () => {
    const resolved = resolveInboundAuth({
      value: { keys: [{ id: "n", secret: "named-only" }] },
      label: "aimock.json.auth",
    });
    expect(resolved.publicConfig?.apiKeys).toEqual([]);
  });
});

describe("named inbound keys: AIMOCK_TRUST_PROXY and AIMOCK_ACCESS_LOG", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  /** Start from a config with one inbound key, send one bad key, return access-log lines. */
  async function accessLogLinesFor(config: AimockConfig): Promise<unknown[][]> {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    // A second spyOn returns the same mock: drop the calls of an earlier server.
    log.mockClear();
    const { llmock, url } = await startFromConfig({ auth: { apiKeys: ["good-key"] }, ...config });
    try {
      await fetch(`${url}/v1/models`, { headers: { authorization: "Bearer wrong-key" } });
    } finally {
      await llmock.stop();
    }
    return log.mock.calls.filter((call) => call[0] === ACCESS_LOG_PREFIX);
  }

  /** The startup error for a config, or "" when the server started (it is stopped again). */
  async function startupError(config: AimockConfig): Promise<string> {
    try {
      const { llmock } = await startFromConfig(config);
      await llmock.stop();
      return "";
    } catch (err) {
      return (err as Error).message;
    }
  }

  it.each(["", " ", "0x2", "1e1", "-1", "1.5", "two"])(
    "rejects AIMOCK_TRUST_PROXY=%j at startup, naming the variable",
    async (value) => {
      vi.stubEnv("AIMOCK_TRUST_PROXY", value);
      expect(await startupError({})).toMatch(/AIMOCK_TRUST_PROXY/);
    },
  );

  it("reads AIMOCK_TRUST_PROXY when the config omits trustProxy", () => {
    expect(trustProxyOption(undefined, { AIMOCK_TRUST_PROXY: "2" })).toBe(2);
    expect(trustProxyOption(undefined, { AIMOCK_TRUST_PROXY: " 0 " })).toBe(0);
    expect(trustProxyOption(undefined, {})).toBeUndefined();
    expect(trustProxyOption(1, { AIMOCK_TRUST_PROXY: "0x2" })).toBe(1);
  });

  it("rejects a non-integer config trustProxy", () => {
    expect(() => trustProxyOption("2", {})).toThrow(/trustProxy/);
    expect(() => trustProxyOption(-1, {})).toThrow(/trustProxy/);
  });

  // The env variable rejects a value past Number.MAX_SAFE_INTEGER; a config
  // value gets the same rule (X2).
  it.each([1e21, Number.MAX_VALUE, 2 ** 53])(
    "rejects a config trustProxy of %s at startup, as the env variable does",
    async (value) => {
      expect(() => trustProxyOption(value, {})).toThrow(
        /trustProxy must be a non-negative integer/,
      );
      expect(await startupError({ trustProxy: value })).toMatch(
        /trustProxy must be a non-negative integer/,
      );
    },
  );

  it("accepts Number.MAX_SAFE_INTEGER from config and env alike", () => {
    expect(trustProxyOption(Number.MAX_SAFE_INTEGER, {})).toBe(Number.MAX_SAFE_INTEGER);
    expect(
      trustProxyOption(undefined, { AIMOCK_TRUST_PROXY: String(Number.MAX_SAFE_INTEGER) }),
    ).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each(["yes", "on", "2", "TRUE "])(
    "rejects AIMOCK_ACCESS_LOG=%j at startup, naming the variable",
    async (value) => {
      vi.stubEnv("AIMOCK_ACCESS_LOG", value);
      expect(await startupError({})).toMatch(/AIMOCK_ACCESS_LOG/);
    },
  );

  it.each(["1", "true"])("AIMOCK_ACCESS_LOG=%s turns the access log on", async (value) => {
    vi.stubEnv("AIMOCK_ACCESS_LOG", value);
    expect(await accessLogLinesFor({})).toHaveLength(1);
  });

  it.each(["0", "false", ""])("AIMOCK_ACCESS_LOG=%j leaves the access log off", async (value) => {
    vi.stubEnv("AIMOCK_ACCESS_LOG", value);
    expect(await accessLogLinesFor({})).toHaveLength(0);
  });

  it("a config accessLog wins over AIMOCK_ACCESS_LOG, as allowCrossOrigin does", async () => {
    vi.stubEnv("AIMOCK_ACCESS_LOG", "1");
    expect(await accessLogLinesFor({ accessLog: false })).toHaveLength(0);
    vi.stubEnv("AIMOCK_ACCESS_LOG", "0");
    expect(await accessLogLinesFor({ accessLog: true })).toHaveLength(1);
  });

  // A config file with named keys and no apiKeys, as aimock.json is read.
  const NAMED_CONFIG = JSON.parse(
    '{"auth":{"keys":[{"id":"named","secret":"named-secret"}]}}',
  ) as AimockConfig;

  it("named keys turn the access log on by default", async () => {
    expect(await accessLogLinesFor(NAMED_CONFIG)).toHaveLength(1);
  });

  it("an explicit config accessLog: false wins over named keys", async () => {
    expect(await accessLogLinesFor({ ...NAMED_CONFIG, accessLog: false })).toHaveLength(0);
  });

  it.each(["0", "false"])(
    "AIMOCK_ACCESS_LOG=%s wins over named keys when the config omits accessLog",
    async (value) => {
      vi.stubEnv("AIMOCK_ACCESS_LOG", value);
      expect(await accessLogLinesFor(NAMED_CONFIG)).toHaveLength(0);
    },
  );

  it("an empty AIMOCK_ACCESS_LOG is the same as unset", () => {
    expect(accessLogOption(undefined, { AIMOCK_ACCESS_LOG: "" })).toBeUndefined();
    expect(accessLogOption(undefined, {})).toBeUndefined();
    expect(accessLogOption(undefined, { AIMOCK_ACCESS_LOG: "0" })).toBe(false);
    expect(accessLogOption(false, { AIMOCK_ACCESS_LOG: "1" })).toBe(false);
  });

  it("trims AIMOCK_ACCESS_LOG, as AIMOCK_TRUST_PROXY is trimmed", () => {
    expect(accessLogOption(undefined, { AIMOCK_ACCESS_LOG: " 1 " })).toBe(true);
    expect(accessLogOption(undefined, { AIMOCK_ACCESS_LOG: "true\n" })).toBe(true);
    expect(accessLogOption(undefined, { AIMOCK_ACCESS_LOG: "\t0" })).toBe(false);
    expect(accessLogOption(undefined, { AIMOCK_ACCESS_LOG: "  " })).toBeUndefined();
    expect(() => accessLogOption(undefined, { AIMOCK_ACCESS_LOG: " yes " })).toThrow(
      /AIMOCK_ACCESS_LOG/,
    );
  });

  it("a bigint accessLog gives the labelled TypeError", () => {
    expect(() => validateAccessLogOption(10n, "options.accessLog")).toThrow(
      /^options\.accessLog must be true or false, got 10n\.$/,
    );
  });

  it("validateAccessLogOption checks a programmatic accessLog", () => {
    expect(validateAccessLogOption(undefined)).toBeUndefined();
    expect(validateAccessLogOption(true)).toBe(true);
    expect(validateAccessLogOption(false)).toBe(false);
    for (const bad of ["true", 1, null, {}]) {
      expect(() => validateAccessLogOption(bad, "options.accessLog")).toThrow(
        /^options\.accessLog must be true or false/,
      );
    }
  });

  it("a non-boolean config accessLog fails startup, as allowCrossOrigin does", async () => {
    const config = JSON.parse('{"accessLog":"true"}') as AimockConfig;
    expect(await startupError(config)).toMatch(/accessLog must be true or false/);
  });
});
