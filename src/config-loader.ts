import * as fs from "node:fs";
import * as path from "node:path";
import { LLMock, createLLMockWithResolvedAuth } from "./llmock.js";
import { resolveInboundAuth, selectInboundAuthSource } from "./api-key-auth.js";
import { MCPMock } from "./mcp-mock.js";
import { configToolHandlers } from "./mcp-handler.js";
import { A2AMock } from "./a2a-mock.js";
import { AGUIMock } from "./agui-mock.js";
import type {
  AimockPolicy,
  ApiKeyAuthConfig,
  ChaosConfig,
  FixtureHold,
  McpRecordConfig,
  MisbehaviorConfig,
  MisbehaviorFaultId,
  Mountable,
  RecordConfig,
  ResponsesToolsMode,
} from "./types.js";
import { parseMisbehavior } from "./misbehavior.js";
import type { MCPToolDefinition, MCPPromptDefinition } from "./mcp-types.js";
import type {
  A2AAgentDefinition,
  A2APart,
  A2AArtifact,
  A2AStreamEvent,
  A2AConversationTurn,
} from "./a2a-types.js";
import type { AGUIEvent, AGUIFixtureError } from "./agui-types.js";
import { buildTextResponse } from "./agui-handler.js";
import { VectorMock } from "./vector-mock.js";
import type { QueryResult } from "./vector-types.js";
import { Logger } from "./logger.js";
import { wireMcpRecording } from "./mcp-recorder.js";
import { assignPolicyEntry, parsePolicy, parsePolicyEntry } from "./response/policy.js";
import { validateHold } from "./response/hold.js";
import type { NormalizeRule } from "./normalize.js";
import { parseStrictIntegerText } from "./helpers.js";
import { validateAccessLogOption } from "./access-log.js";

export interface MCPConfigTool extends MCPToolDefinition {
  result?: string;
}

export interface MCPConfigResource {
  uri: string;
  name: string;
  mimeType?: string;
  description?: string;
  text?: string;
  blob?: string;
}

export interface MCPConfigPrompt extends MCPPromptDefinition {
  result?: {
    messages: Array<{ role: string; content: { type: string; text: string } }>;
  };
}

export interface MCPConfig {
  path?: string;
  serverInfo?: { name: string; version: string };
  tools?: MCPConfigTool[];
  resources?: MCPConfigResource[];
  prompts?: MCPConfigPrompt[];
}

export interface A2AConfigPattern {
  pattern: string;
  parts?: A2APart[];
  artifacts?: A2AArtifact[];
  events?: A2AStreamEvent[];
  delayMs?: number;
}

/** A streaming task pattern, which may also hold its stream. */
export interface A2AConfigStreamingPattern extends A2AConfigPattern {
  hold?: FixtureHold;
}

export interface A2AConfigAgent extends A2AAgentDefinition {
  conversations?: Array<{
    turns: Array<Omit<A2AConversationTurn, "pattern"> & { pattern: string }>;
    replayLimit?: number;
  }>;
  messages?: A2AConfigPattern[];
  tasks?: A2AConfigPattern[];
  streamingTasks?: A2AConfigStreamingPattern[];
}

export interface A2AConfig {
  path?: string;
  agents?: A2AConfigAgent[];
}

export interface AGUIConfigFixture {
  match: {
    message?: string;
    toolCallId?: string;
    toolName?: string;
    stateKey?: string;
    sequenceIndex?: number;
  };
  text?: string; // shorthand: uses buildTextResponse
  events?: AGUIEvent[]; // raw events
  delayMs?: number;
  /** An HTTP error the agent answered (as the AG-UI recorder writes it). */
  error?: AGUIFixtureError;
}

export interface AGUIConfig {
  path?: string; // mount path, default "/agui"
  fixtures?: AGUIConfigFixture[];
}

export interface VectorConfigCollection {
  name: string;
  dimension: number;
  vectors?: Array<{
    id: string;
    values: number[];
    metadata?: Record<string, unknown>;
  }>;
  queryResults?: QueryResult[];
}

export interface VectorConfig {
  path?: string;
  collections?: VectorConfigCollection[];
}

/** `llm.record` in a config file: the LLM `RecordConfig`, plus MCP record mounts (C10). */
export interface AimockRecordConfig extends RecordConfig {
  /** MR1: mount path → upstream URL, or a full MCP record config. */
  mcp?: Record<string, string | McpRecordConfig>;
}

export interface AimockConfig {
  /**
   * Inbound keys: `apiKeys`, named `keys`, or both. A config file may omit
   * `apiKeys` next to `keys` (it reads as `[]`). Env AIMOCK_API_KEYS replaces
   * `apiKeys`; env AIMOCK_KEYS_JSON replaces `keys`.
   */
  auth?: ApiKeyAuthConfig;
  /**
   * Trusted reverse-proxy hops for the access-log client IP (default 0). A
   * non-negative safe integer (at most Number.MAX_SAFE_INTEGER); anything
   * else, including `null`, fails startup. When this key is
   * omitted, env AIMOCK_TRUST_PROXY sets it (decimal digits only; `0x2`,
   * `1e1`, `-1` and an empty value fail startup), as AIMOCK_ALLOW_CROSS_ORIGIN
   * is read only when the config omits `allowCrossOrigin`.
   */
  trustProxy?: number;
  /**
   * Access log for upstream and denied requests, plus sampled `auth_failure`
   * lines for rejected inbound credentials (default: on when named keys are
   * set, else off). An explicit `false` turns it off even with named keys.
   * Must be a boolean: any other value fails startup. When this key is
   * omitted, env AIMOCK_ACCESS_LOG sets it (surrounding whitespace trimmed):
   * `1` or `true` turns it on, `0` or `false` turns it off, empty is the same
   * as unset, and any other value fails startup.
   */
  accessLog?: boolean;
  llm?: {
    fixtures?: string;
    latency?: number;
    chunkSize?: number;
    replaySpeed?: number;
    logLevel?: "silent" | "warn" | "info" | "debug";
    chaos?: ChaosConfig;
    /**
     * Server-wide misbehavior defaults. Read only when misbehavior is enabled
     * (`llm.enableMisbehavior: true` or `aimock --misbehavior`); otherwise the
     * key is ignored with a warning, as 1.44.0 ignored it.
     */
    misbehavior?: MisbehaviorConfig | MisbehaviorFaultId;
    /** See `MockServerOptions.enableMisbehavior`. */
    enableMisbehavior?: boolean;
    record?: AimockRecordConfig;
    /**
     * Turns on `llm.record.mcp`. Without it the key is ignored with a warning,
     * as 1.44.0 ignored it.
     */
    enableMcpRecording?: boolean;
    /** See `MockServerOptions.strictToolArguments`. */
    strictToolArguments?: boolean;
    /** See `MockServerOptions.responsesTools`. */
    responsesTools?: ResponsesToolsMode;
    /** See `MockServerOptions.policy`. Independent of `strict`. */
    policy?: AimockPolicy;
    /** See `MockServerOptions.normalize`. An invalid rule fails at startup. */
    normalize?: NormalizeRule[];
  };
  mcp?: MCPConfig;
  a2a?: A2AConfig;
  agui?: AGUIConfig;
  vector?: VectorConfig;
  services?: { search?: boolean; rerank?: boolean; moderate?: boolean };
  metrics?: boolean;
  /** See `MockServerOptions.allowCrossOrigin`. */
  allowCrossOrigin?: boolean;
  /** See `MockServerOptions.allowedHosts`. An array or a comma-separated string. */
  allowedHosts?: string[] | string;
  strict?: boolean;
  port?: number;
  host?: string;
}

/** C10: the LLM part of `llm.record`. `mcp` is MCP-only; no `providers` means no LLM recording. */
function llmRecordOf(record: AimockRecordConfig | undefined): RecordConfig | undefined {
  if (!record) return undefined;
  const { mcp: _mcp, ...llm } = record;
  void _mcp; // repo pattern for an intentionally unused binding (byteplus-video.ts:1379-1380)
  return llm.providers === undefined ? undefined : llm;
}

export function loadConfig(configPath: string): AimockConfig {
  const raw = fs.readFileSync(configPath, "utf-8");
  return JSON.parse(raw) as AimockConfig;
}

/** C3: `llm.record.mcp` is an object with at least one mount. */
function hasMcpRecordMount(mcp: unknown): boolean {
  return (
    typeof mcp === "object" && mcp !== null && !Array.isArray(mcp) && Object.keys(mcp).length > 0
  );
}

/**
 * Command-line overrides for `startFromConfig`. The opt-in flags win over the
 * matching `llm.*` config keys.
 */
export interface StartFromConfigOverrides {
  port?: number;
  host?: string;
  /** `aimock --misbehavior`: overrides `llm.enableMisbehavior`. */
  enableMisbehavior?: boolean;
  /** `aimock --strict-tool-arguments`: overrides `llm.strictToolArguments`. */
  strictToolArguments?: boolean;
  /** `aimock --responses-tools`: overrides `llm.responsesTools`. */
  responsesTools?: ResponsesToolsMode;
  /** `aimock --policy`: overrides individual keys from `llm.policy`. */
  policy?: AimockPolicy;
  /** `aimock --allow-cross-origin`: overrides `allowCrossOrigin`. */
  allowCrossOrigin?: boolean;
  /** `aimock --allowed-hosts`: added to `allowedHosts`. */
  allowedHosts?: string[];
  /** `aimock --normalize`: added to `llm.normalize`. */
  normalize?: NormalizeRule[];
}

/** Both CLI entry points use the shared policy parser and treat failures as usage errors. */
export function parsePolicyFlags(entries: string[]) {
  const policy: AimockPolicy = {};
  for (const entry of entries) {
    const separator = entry.indexOf("=");
    if (separator < 0) {
      return {
        ok: false,
        error: `Invalid --policy ${JSON.stringify(entry)}: expected key=value.`,
      } as const;
    }
    const parsed = parsePolicyEntry(entry.slice(0, separator), entry.slice(separator + 1));
    if (!parsed.ok) {
      return {
        ok: false,
        error: `Invalid --policy ${JSON.stringify(entry)}: ${parsed.reason} Use key=value.`,
      } as const;
    }
    assignPolicyEntry(policy, parsed);
  }
  return { ok: true, policy } as const;
}

/**
 * `trustProxy` from a config value, else from env AIMOCK_TRUST_PROXY (read
 * only when the config omits the key, as AIMOCK_ALLOW_CROSS_ORIGIN is). Both
 * must be a non-negative safe integer (at most Number.MAX_SAFE_INTEGER, so
 * `1e21` in the config and `99999999999999999999` in the env both fail); the
 * env value must be decimal digits
 * (after trimming), so `0x2`, `1e1` and an empty value fail. Throws a
 * TypeError that names the source.
 */
export function trustProxyOption(
  configValue: unknown,
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  if (configValue !== undefined) {
    if (typeof configValue !== "number" || !Number.isSafeInteger(configValue) || configValue < 0) {
      throw new TypeError(
        `trustProxy must be a non-negative integer, got ${JSON.stringify(configValue)}.`,
      );
    }
    return configValue;
  }
  const text = env.AIMOCK_TRUST_PROXY;
  if (text === undefined) return undefined;
  const hops = parseStrictIntegerText(text.trim());
  if (hops === null) {
    throw new TypeError(
      `AIMOCK_TRUST_PROXY must be a non-negative integer, got ${JSON.stringify(text)}.`,
    );
  }
  return hops;
}

/**
 * `accessLog` from a config value, else from env AIMOCK_ACCESS_LOG (read only
 * when the config omits the key, as AIMOCK_ALLOW_CROSS_ORIGIN is). The config
 * value must be a boolean. The env value turns the log on with `1` or `true`
 * (the AIMOCK_ALLOW_CROSS_ORIGIN spellings) and off with `0` or `false`, after
 * leading and trailing whitespace is trimmed; an empty or whitespace-only
 * value is the same as unset. Any other value is a TypeError naming the
 * variable. `undefined` means neither source set it: the server then turns
 * the log on only for named keys. An explicit `false` is kept, so it turns
 * the log off even with named keys.
 */
export function accessLogOption(
  configValue: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean | undefined {
  if (configValue !== undefined) return validateAccessLogOption(configValue);
  const raw = env.AIMOCK_ACCESS_LOG;
  if (raw === undefined) return undefined;
  // Trimmed, as AIMOCK_TRUST_PROXY is, so a stray space or newline is no error.
  const text = raw.trim();
  if (text === "") return undefined;
  if (text === "0" || text === "false") return false;
  if (text === "1" || text === "true") return true;
  throw new TypeError(`AIMOCK_ACCESS_LOG must be 1, true, 0 or false, got ${JSON.stringify(raw)}.`);
}

export async function startFromConfig(
  config: AimockConfig,
  overrides?: StartFromConfigOverrides,
): Promise<{ llmock: LLMock; url: string }> {
  const logger = new Logger("info");
  const policy = {
    ...parsePolicy(config.llm?.policy, (message) => logger.warn(message)),
    ...parsePolicy(overrides?.policy, (message) => logger.warn(message)),
  };
  // 1.44.0 ignored these keys, so a non-boolean value (such as the string
  // "true") is ignored with a warning, as `llm.misbehavior` is, and the
  // option stays off unless a CLI flag turns it on (`llm.enableMcpRecording`
  // has no CLI flag).
  const booleanOptIn = (
    key: "enableMisbehavior" | "enableMcpRecording" | "strictToolArguments",
  ): boolean | undefined => {
    const value: unknown = config.llm?.[key];
    if (value === undefined || typeof value === "boolean") return value;
    logger.warn(
      `Ignoring llm.${key} because it must be true or false, got ${JSON.stringify(value)}.`,
    );
    return undefined;
  };
  const configEnableMisbehavior = booleanOptIn("enableMisbehavior");
  const configStrictToolArguments = booleanOptIn("strictToolArguments");
  // MCP recording also needs an explicit opt-in. 1.44.0 ignored
  // `llm.record.mcp`, so without `llm.enableMcpRecording: true` the key is
  // ignored (with a warning): nothing is mounted or validated and the log level
  // is unchanged. With the opt-in, an invalid value fails startup.
  const enableMcpRecording = booleanOptIn("enableMcpRecording") === true;
  // `allowCrossOrigin` turns a security control off, so only a real boolean is
  // accepted: a string such as "false" would be truthy and fails startup.
  const allowCrossOrigin: unknown = config.allowCrossOrigin;
  if (allowCrossOrigin !== undefined && typeof allowCrossOrigin !== "boolean") {
    throw new TypeError(
      `allowCrossOrigin must be true or false, got ${JSON.stringify(allowCrossOrigin)}.`,
    );
  }
  // `allowedHosts` widens a security control, so a malformed value fails
  // startup. The server validates each host name.
  const rawAllowedHosts: unknown = config.allowedHosts;
  let allowedHosts: string[] | undefined;
  if (typeof rawAllowedHosts === "string") {
    allowedHosts = rawAllowedHosts
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry !== "");
  } else if (
    Array.isArray(rawAllowedHosts) &&
    rawAllowedHosts.every((entry: unknown) => typeof entry === "string")
  ) {
    allowedHosts = rawAllowedHosts;
  } else if (rawAllowedHosts !== undefined) {
    throw new TypeError(
      `allowedHosts must be an array of host names or a comma-separated string, got ${JSON.stringify(rawAllowedHosts)}.`,
    );
  }
  // The override is typed `string[]`, but a JavaScript caller can pass a
  // string, which the spread below would split into single characters. Check
  // it as the config field is checked, so a bad value names the field.
  const rawOverrideHosts: unknown = overrides?.allowedHosts;
  if (
    rawOverrideHosts !== undefined &&
    !(
      Array.isArray(rawOverrideHosts) &&
      rawOverrideHosts.every((entry: unknown) => typeof entry === "string")
    )
  ) {
    throw new TypeError(
      `overrides.allowedHosts must be an array of host names, got ${JSON.stringify(rawOverrideHosts)}.`,
    );
  }
  const mcpRecord = enableMcpRecording ? config.llm?.record?.mcp : undefined;
  // Misbehavior needs an explicit opt-in that a 1.44.0 config cannot contain.
  // 1.44.0 ignored `llm.misbehavior`, so without the opt-in the key is ignored
  // (with a warning) and the server serves exactly what 1.44.0 served. With the
  // opt-in, an invalid value fails startup like any other enabled-mode error.
  const enableMisbehavior = (overrides?.enableMisbehavior ?? configEnableMisbehavior) === true;
  let misbehavior: MisbehaviorConfig | undefined;
  if (config.llm?.misbehavior !== undefined) {
    if (!enableMisbehavior) {
      logger.warn(
        "Ignoring llm.misbehavior because misbehavior is not enabled. Set llm.enableMisbehavior: true or pass --misbehavior to use it.",
      );
    } else {
      const parsed = parseMisbehavior(config.llm.misbehavior, "llm.misbehavior");
      if (!parsed.ok) {
        throw new TypeError(`${parsed.issue.rule}: ${parsed.issue.path}: ${parsed.issue.message}`);
      }
      misbehavior = parsed.config;
    }
  }
  if (config.llm?.record?.mcp !== undefined && !enableMcpRecording) {
    logger.warn(
      "Ignoring llm.record.mcp because MCP recording is not enabled. Set llm.enableMcpRecording: true to use it.",
    );
  }

  // 1.44.0 ignored `llm.responsesTools`, so an invalid value is ignored with a
  // warning (as `llm.misbehavior` is) and the server runs in "legacy" mode,
  // unless `--responses-tools` sets the mode. The warning names the mode that
  // actually runs.
  let responsesTools = config.llm?.responsesTools;
  if (
    responsesTools !== undefined &&
    responsesTools !== "legacy" &&
    responsesTools !== "extended"
  ) {
    const effective =
      overrides?.responsesTools !== undefined
        ? `"${overrides.responsesTools}" from --responses-tools`
        : '"legacy"';
    logger.warn(
      `Ignoring llm.responsesTools because it must be "legacy" or "extended", got ${JSON.stringify(responsesTools)}. Using ${effective}.`,
    );
    responsesTools = undefined;
  }

  // A non-positive replaySpeed fails calculateDelay's `speed > 0` check and applies the
  // full delay rather than none. Mirrors the fixture-level guard in fixture-loader.ts.
  let replaySpeed = config.llm?.replaySpeed;
  if (replaySpeed != null && (!Number.isFinite(replaySpeed) || replaySpeed <= 0)) {
    logger.warn(`llm.replaySpeed must be a positive number, got ${replaySpeed}. Ignoring.`);
    replaySpeed = undefined;
  }

  // Load fixtures if specified
  const resolvedAuth = resolveInboundAuth(selectInboundAuthSource(config.auth));
  // A config value wins; the env var is read only when the key is omitted.
  // Both parsers throw on a malformed value, so startup fails here.
  const trustProxy = trustProxyOption(config.trustProxy);
  const accessLog = accessLogOption(config.accessLog);
  const llmock = createLLMockWithResolvedAuth(
    {
      port: overrides?.port ?? config.port ?? 0,
      host: overrides?.host ?? config.host ?? "127.0.0.1",
      latency: config.llm?.latency,
      chunkSize: config.llm?.chunkSize,
      replaySpeed,
      // llm.record.mcp reports skipped or failed recordings only as MCP-RECORD: warnings,
      // so an enabled config with at least one mount defaults to "warn" rather than the silent
      // default. An empty llm.record.mcp records nothing. An explicit logLevel wins.
      logLevel: config.llm?.logLevel ?? (hasMcpRecordMount(mcpRecord) ? "warn" : undefined),
      chaos: config.llm?.chaos,
      misbehavior,
      ...(enableMisbehavior ? { enableMisbehavior: true } : {}),
      record: llmRecordOf(config.llm?.record),
      metrics: config.metrics,
      allowCrossOrigin: overrides?.allowCrossOrigin ?? allowCrossOrigin,
      ...(allowedHosts !== undefined || overrides?.allowedHosts !== undefined
        ? { allowedHosts: [...(allowedHosts ?? []), ...(overrides?.allowedHosts ?? [])] }
        : {}),
      strict: config.strict,
      ...(trustProxy !== undefined ? { trustProxy } : {}),
      ...(accessLog !== undefined ? { accessLog } : {}),
      strictToolArguments: overrides?.strictToolArguments ?? configStrictToolArguments,
      responsesTools: overrides?.responsesTools ?? responsesTools,
      policy,
      ...(config.llm?.normalize || overrides?.normalize
        ? { normalize: [...(config.llm?.normalize ?? []), ...(overrides?.normalize ?? [])] }
        : {}),
    },
    resolvedAuth,
  );

  // What this function mounted, by path (MR1: llm.record.mcp records through an MCP mount).
  const configMounts = new Map<string, Mountable>();

  if (config.llm?.fixtures) {
    const fixturePath = path.resolve(config.llm.fixtures);
    const stat = fs.statSync(fixturePath);
    if (stat.isDirectory()) {
      llmock.loadFixtureDir(fixturePath);
    } else {
      llmock.loadFixtureFile(fixturePath);
    }
  }

  // MCP
  if (config.mcp) {
    const mcpConfig = config.mcp;
    const mcp = new MCPMock({
      serverInfo: mcpConfig.serverInfo,
    });

    if (mcpConfig.tools) {
      for (const tool of mcpConfig.tools) {
        const { result, ...def } = tool;
        mcp.addTool(def);
        if (result !== undefined) {
          const answer = () => result;
          configToolHandlers.add(answer);
          mcp.onToolCall(def.name, answer);
        }
      }
    }

    if (mcpConfig.resources) {
      for (const res of mcpConfig.resources) {
        mcp.addResource(
          { uri: res.uri, name: res.name, mimeType: res.mimeType, description: res.description },
          res.text !== undefined || res.blob !== undefined
            ? { text: res.text, blob: res.blob, mimeType: res.mimeType }
            : undefined,
        );
      }
    }

    if (mcpConfig.prompts) {
      for (const prompt of mcpConfig.prompts) {
        const { result, ...def } = prompt;
        if (result) {
          mcp.addPrompt(def, () => result as import("./mcp-types.js").MCPPromptResult);
        } else {
          mcp.addPrompt(def);
        }
      }
    }

    const mcpPath = mcpConfig.path ?? "/mcp";
    llmock.mount(mcpPath, mcp);
    configMounts.set(mcpPath, mcp);
    logger.info(`MCPMock mounted at ${mcpPath}`);
  }

  // A2A
  if (config.a2a) {
    const a2aConfig = config.a2a;
    const a2a = new A2AMock();

    if (a2aConfig.agents) {
      // Stream hold: an error throws a TypeError, an unknown key inside it warns.
      const checkHold = (hold: unknown, at: string): void => {
        const issues = validateHold(hold, at);
        const errors = issues.filter((issue) => issue.severity === "error");
        if (errors.length > 0) {
          throw new TypeError(errors.map((issue) => issue.message).join("; "));
        }
        for (const issue of issues) logger.warn(issue.message);
      };
      a2aConfig.agents.forEach((agentConfig, a) => {
        const at = `a2a.agents[${a}]`;
        // Message and task replies never stream (spec 5.6).
        for (const [key, patterns] of [
          ["messages", agentConfig.messages],
          ["tasks", agentConfig.tasks],
        ] as const) {
          (patterns ?? []).forEach((p, i) => {
            if (typeof p === "object" && p !== null && "hold" in p) {
              throw new TypeError(
                `${at}.${key}[${i}].hold is not supported: only streamingTasks and conversation turns stream`,
              );
            }
          });
        }
        (agentConfig.streamingTasks ?? []).forEach((s, i) => {
          if (s.hold !== undefined) checkHold(s.hold, `${at}.streamingTasks[${i}].hold`);
        });
        (agentConfig.conversations ?? []).forEach((c, i) => {
          (c.turns ?? []).forEach((t, j) => {
            if (t.hold !== undefined) {
              checkHold(t.hold, `${at}.conversations[${i}].turns[${j}].hold`);
            }
          });
        });
      });
      for (const agentConfig of a2aConfig.agents) {
        const { messages, tasks, streamingTasks, conversations, ...def } = agentConfig;
        a2a.registerAgent(def);

        if (messages) {
          for (const m of messages) {
            a2a.onMessage(def.name, m.pattern, m.parts ?? [{ text: "" }]);
          }
        }

        if (tasks) {
          for (const t of tasks) {
            a2a.onTask(def.name, t.pattern, t.artifacts ?? []);
          }
        }

        if (streamingTasks) {
          for (const s of streamingTasks) {
            a2a.onStreamingTask(
              def.name,
              s.pattern,
              s.events ?? [],
              s.delayMs,
              s.hold !== undefined ? { hold: s.hold } : undefined,
            );
          }
        }
        for (const conversation of conversations ?? []) {
          a2a.onConversation(def.name, conversation.turns, {
            replayLimit: conversation.replayLimit,
          });
        }
      }
    }

    const a2aPath = a2aConfig.path ?? "/a2a";
    llmock.mount(a2aPath, a2a);
    configMounts.set(a2aPath, a2a);
    logger.info(`A2AMock mounted at ${a2aPath}`);
  }

  // AG-UI
  if (config.agui) {
    const aguiConfig = config.agui;
    const agui = new AGUIMock();

    (aguiConfig.fixtures ?? []).forEach((f, i) => {
      if (typeof f === "object" && f !== null && "hold" in f) {
        throw new TypeError(
          `agui.fixtures[${i}].hold is not supported: AG-UI does not support stream hold`,
        );
      }
    });

    if (aguiConfig.fixtures) {
      for (const f of aguiConfig.fixtures) {
        if (f.match.toolCallId && f.text && !f.events) {
          logger.warn(
            `AG-UI fixture uses text shorthand with toolCallId — text shorthand ignores toolCallId matching; use events[] instead (match: ${JSON.stringify(f.match)})`,
          );
        }
        if (f.text) {
          if (f.match.message !== undefined) {
            agui.onMessage(f.match.message, f.text, { delayMs: f.delayMs });
          } else {
            // No message pattern — register via addFixture so it only matches
            // on other criteria (toolCallId, toolName, stateKey) instead of
            // becoming a catch-all that matches every request.
            agui.addFixture({
              match: {
                toolCallId: f.match.toolCallId,
                toolName: f.match.toolName,
                stateKey: f.match.stateKey,
              },
              events: buildTextResponse(f.text),
              delayMs: f.delayMs,
            });
          }
        } else if (f.events || f.error) {
          agui.addFixture({
            match: {
              message: f.match.message,
              toolCallId: f.match.toolCallId,
              toolName: f.match.toolName,
              stateKey: f.match.stateKey,
              ...(f.match.sequenceIndex !== undefined && {
                sequenceIndex: f.match.sequenceIndex,
              }),
            },
            events: f.events ?? [],
            delayMs: f.delayMs,
            ...(f.error && { error: f.error }),
          });
        } else {
          logger.warn(
            `AG-UI fixture has neither text nor events — it will be skipped (match: ${JSON.stringify(f.match)})`,
          );
        }
      }
    }

    const aguiPath = aguiConfig.path ?? "/agui";
    llmock.mount(aguiPath, agui);
    configMounts.set(aguiPath, agui);
    logger.info(`AGUIMock mounted at ${aguiPath}`);
  }

  // Vector
  if (config.vector) {
    const vectorConfig = config.vector;
    const vector = new VectorMock();

    if (vectorConfig.collections) {
      for (const col of vectorConfig.collections) {
        vector.addCollection(col.name, { dimension: col.dimension });

        if (col.vectors && col.vectors.length > 0) {
          vector.upsert(col.name, col.vectors);
        }

        if (col.queryResults) {
          vector.onQuery(col.name, col.queryResults);
        }
      }
    }

    const vectorPath = vectorConfig.path ?? "/vector";
    llmock.mount(vectorPath, vector);
    configMounts.set(vectorPath, vector);
    logger.info(`VectorMock mounted at ${vectorPath}`);
  }

  // MR1: llm.record.mcp — record mounts (auto-mount an MCPMock where none is).
  // Read only with llm.enableMcpRecording: true. Any value that is present is then
  // validated, so null, false, 0 and "" fail at start too.
  if (mcpRecord !== undefined) {
    wireMcpRecording(llmock, mcpRecord, {
      mounted: configMounts,
      mcpMock: MCPMock,
      fixtures: config.llm?.fixtures,
      fixturePath: config.llm?.record?.fixturePath,
      strict: config.strict,
      env: process.env,
    });
  }

  // Services — configure default catch-all responses
  if (config.services) {
    if (config.services.search) {
      llmock.onSearch(/.*/, []);
      logger.info("Search service enabled with default empty results");
    }
    if (config.services.rerank) {
      llmock.onRerank(/.*/, []);
      logger.info("Rerank service enabled with default empty results");
    }
    if (config.services.moderate) {
      llmock.onModerate(/.*/, { flagged: false, categories: {} });
      logger.info("Moderation service enabled with default unflagged results");
    }
  }

  const url = await llmock.start();
  return { llmock, url };
}
