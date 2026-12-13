import type { LiveOptions } from "./live-types.js";
import { normalizeLiveFixture } from "./live-fixture.js";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type {
  ChatCompletionRequest,
  Fixture,
  FixtureFile,
  FixtureFileEntry,
  FixtureFileResponse,
  FixtureMatch,
  FixtureResponse,
  RawResponse,
  ResponseOverrides,
} from "./types.js";
import {
  isLiveResponse,
  isTextResponse,
  isToolCallResponse,
  isCombinedFixtureResponse,
  isErrorResponse,
  isEmbeddingResponse,
  isImageResponse,
  isAudioResponse,
  isTranscriptionResponse,
  isVideoResponse,
  isJSONResponse,
  isRawResponse,
  fixtureListTarget,
  fixtureCitationsProblem,
  fixtureFilesProblem,
  resolveServedBlockOutcome,
  isPlainObject,
  COHERE_INTEGER_EMBEDDING_TYPES,
  unstreamableResponseKind,
} from "./helpers.js";
import { checkRawResponse, type RawCheckContext } from "./raw-validation.js";
import type { Logger } from "./logger.js";
import { CHAOS_FIELDS, CHAOS_FIELD_NAMES, parseChaosField } from "./chaos.js";
import { MAX_CHAOS_SEED_LENGTH, normalizeChaosSeed } from "./chaos-random.js";
import { Message, build, fixed, jsonText, msg, quote, within } from "./message-text.js";
import { MCP_FAKES_ECHO_LIMIT } from "./constants.js";
import { getUsageFieldDefinition } from "./response/usage/fields.js";
import { validateHold } from "./response/hold.js";
import { catalogFixtureIssues } from "./catalog-fixture.js";
import {
  copyFixtureMisbehaviorPosition,
  parseMisbehavior,
  setFixtureMisbehaviorPosition,
  validateFixtureMisbehavior,
  type MisbehaviorRule,
} from "./misbehavior.js";

/**
 * Auto-stringify object-valued `content` and `toolCalls[].arguments` fields.
 * This lets fixture authors write plain JSON objects instead of escaped strings.
 * All other fields (including ResponseOverrides, and the ErrorResponse
 * `fallthrough` OpenRouter-failover flag) pass through unmodified via the
 * shallow clone below.
 */
export function normalizeResponse(
  raw: FixtureFileResponse,
  liveOptions?: LiveOptions,
): FixtureResponse {
  if (isLiveResponse(raw)) return normalizeLiveFixture(raw, liveOptions);
  // Shallow-clone so we don't mutate the parsed JSON input.
  const response = { ...raw } as Record<string, unknown>;

  // Auto-stringify object content (e.g. structured output)
  if (typeof response.content === "object" && response.content !== null) {
    response.content = JSON.stringify(response.content);
  }

  // Auto-stringify object arguments in toolCalls
  if (Array.isArray(response.toolCalls)) {
    response.toolCalls = (response.toolCalls as Array<Record<string, unknown>>).map((tc) => {
      if (typeof tc.arguments === "object" && tc.arguments !== null) {
        return { ...tc, arguments: JSON.stringify(tc.arguments) };
      }
      return tc;
    });
  }

  // Carry the optional ordered `blocks` array through, mirroring the
  // toolCalls[].arguments idiom above: auto-stringify object `arguments` on
  // each `toolCall` block. Gated on Array.isArray so a malformed (non-array)
  // `blocks` value passes through untouched rather than crashing — downstream
  // validation/builders own shape rejection. Absent `blocks` → key absent.
  if (Array.isArray(response.blocks)) {
    response.blocks = (response.blocks as Array<Record<string, unknown>>).map((block) => {
      if (
        block != null &&
        block.type === "toolCall" &&
        typeof block.arguments === "object" &&
        block.arguments !== null
      ) {
        return { ...block, arguments: JSON.stringify(block.arguments) };
      }
      return block;
    });
  }

  return response as unknown as FixtureResponse;
}

/**
 * @internal Normalize `responsesBlocks` and `customToolCalls` in place, for a
 * server with `responsesTools: "extended"`: stringify object `arguments` on
 * `toolCall` blocks, and give a `customToolCalls` entry with no `type` the
 * type `"custom"`. A custom call's free-text `input` is never stringified.
 * {@link normalizeResponse} leaves both keys as written, as 1.44.0 did.
 */
export function normalizeResponsesToolsKeys(response: Record<string, unknown>): void {
  if (Array.isArray(response.responsesBlocks)) {
    response.responsesBlocks = (response.responsesBlocks as unknown[]).map((block) => {
      const b = block as Record<string, unknown> | null;
      if (
        b !== null &&
        typeof b === "object" &&
        b.type === "toolCall" &&
        typeof b.arguments === "object" &&
        b.arguments !== null
      ) {
        return { ...b, arguments: JSON.stringify(b.arguments) };
      }
      return block;
    });
  }
  if (Array.isArray(response.customToolCalls)) {
    response.customToolCalls = (response.customToolCalls as unknown[]).map((tc) => {
      const entry = tc as Record<string, unknown> | null;
      return entry !== null && typeof entry === "object" && entry.type === undefined
        ? { ...entry, type: "custom" }
        : tc;
    });
  }
}

class InvalidFixtureMatchError extends TypeError {}

export function entryToFixture(
  entry: FixtureFileEntry,
  logger?: Logger,
  liveOptions?: LiveOptions,
  source?: { file: string; index: number },
): Fixture {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    throw new TypeError("Fixture entry must be an object");
  }
  if (entry.match == null) {
    throw new TypeError("Fixture match must be an object");
  }
  if (typeof entry.match !== "object" || Array.isArray(entry.match)) {
    throw new InvalidFixtureMatchError("Fixture match must be an object");
  }
  const fixture: Fixture = {
    match: {
      userMessage: entry.match.userMessage,
      systemMessage: entry.match.systemMessage,
      inputText: entry.match.inputText,
      ...(entry.match.embeddingRequest !== undefined && {
        embeddingRequest: entry.match.embeddingRequest,
      }),
      toolCallId: entry.match.toolCallId,
      toolResultContains: entry.match.toolResultContains,
      toolName: entry.match.toolName,
      model: entry.match.model,
      responseFormat: entry.match.responseFormat,
      endpoint: entry.match.endpoint,
      ...(entry.match.sequenceIndex !== undefined && { sequenceIndex: entry.match.sequenceIndex }),
      ...(entry.match.turnIndex !== undefined && {
        turnIndex: entry.match.turnIndex,
      }),
      ...(entry.match.hasToolResult !== undefined && {
        hasToolResult: entry.match.hasToolResult,
      }),
      ...(entry.match.requestHash !== undefined && { requestHash: entry.match.requestHash }),
      ...(entry.match.context !== undefined && { context: entry.match.context }),
      ...(entry.match.catalogRequest !== undefined && {
        catalogRequest: entry.match.catalogRequest,
      }),
    },
    response:
      entry.match.endpoint === "openai-live"
        ? normalizeLiveFixture(entry.response, liveOptions)
        : normalizeResponse(entry.response, liveOptions),
    ...(entry.latency !== undefined && { latency: entry.latency }),
    ...(entry.chunkSize !== undefined && { chunkSize: entry.chunkSize }),
    ...(entry.truncateAfterChunks !== undefined && {
      truncateAfterChunks: entry.truncateAfterChunks,
    }),
    ...(entry.disconnectAfterMs !== undefined && { disconnectAfterMs: entry.disconnectAfterMs }),
    ...(entry.interruptWith !== undefined && { interruptWith: entry.interruptWith }),
    ...(entry.toolCallChunks !== undefined && { toolCallChunks: entry.toolCallChunks }),
    ...(entry.streamingProfile !== undefined && { streamingProfile: entry.streamingProfile }),
    ...(entry.recordedTimings !== undefined && { recordedTimings: entry.recordedTimings }),
    ...(entry.replaySpeed != null && { replaySpeed: entry.replaySpeed }),
    ...(entry.chaos !== undefined && { chaos: entry.chaos }),
    ...(entry.hold !== undefined && { hold: entry.hold }),
    ...(entry.openRouterProcessing !== undefined && {
      openRouterProcessing: entry.openRouterProcessing,
    }),
    ...(entry.nonStreamingTiming !== undefined && {
      nonStreamingTiming: entry.nonStreamingTiming,
    }),
    ...(entry.nonStreamingTimingAllProviders !== undefined && {
      nonStreamingTimingAllProviders: entry.nonStreamingTimingAllProviders,
    }),
    ...(entry.metadata !== undefined && { metadata: entry.metadata }),
  };

  if (source) setFixtureMisbehaviorPosition(fixture, `${source.file}#${source.index}`);

  // `match.toolNamespace`, `customToolCalls` and `responsesBlocks` are held,
  // not read: 1.44.0 dropped the first and kept the others as written, so the
  // fixture looks exactly as it did then. Only a server with responsesTools
  // "extended" applies them (markFixtureResponsesToolsExtended).
  const heldToolNamespace = entry.match.toolNamespace !== undefined;
  const response: unknown = fixture.response;
  const heldResponseKeys =
    entry.match.endpoint !== "openai-live" &&
    !isLiveResponse(entry.response) &&
    typeof response === "object" &&
    response !== null &&
    ("customToolCalls" in response || "responsesBlocks" in response);
  if (heldToolNamespace || heldResponseKeys) {
    heldResponsesTools.set(fixture, {
      ...(heldToolNamespace && { toolNamespace: entry.match.toolNamespace }),
      normalize: heldResponseKeys,
    });
  }

  // A `misbehavior` key is held, not read: only a server with misbehavior
  // enabled recognizes it (enableHeldFixtureMisbehavior). Otherwise it is
  // unused data, as in 1.44.0.
  if (entry.misbehavior !== undefined) {
    heldFixtureMisbehavior.set(fixture, {
      value: entry.misbehavior,
      path: source ? `fixtures[${source.index}].misbehavior` : "misbehavior",
      file: source?.file ?? null,
    });
  }

  // Sanitize recordedTimings to guard against NaN or negative values that
  // would silently degrade replay timing calculations.
  if (fixture.recordedTimings) {
    const rt = fixture.recordedTimings;
    if (!Number.isFinite(rt.ttftMs) || rt.ttftMs < 0) rt.ttftMs = 0;
    rt.interChunkDelaysMs = Array.isArray(rt.interChunkDelaysMs)
      ? rt.interChunkDelaysMs.filter((d) => Number.isFinite(d) && d >= 0)
      : [];
    if (!Number.isFinite(rt.totalDurationMs) || rt.totalDurationMs < 0) rt.totalDurationMs = 0;
  }

  if (fixture.replaySpeed != null && fixture.replaySpeed <= 0) {
    logger?.warn(`Fixture replaySpeed must be positive, got ${fixture.replaySpeed}. Ignoring.`);
    delete fixture.replaySpeed;
  }

  return fixture;
}

/**
 * Serialise a match value (string | string[] | RegExp | undefined) into a
 * dedup-key fragment that is kind-aware, so a string, a RegExp with the same
 * source, and an array containing that string do not collide. A plain template
 * literal would coerce `/foo/` and `"foo"` to the same text and join `["foo"]`
 * to `"foo"`, wrongly deduping fixtures that the router would treat as distinct.
 * Used by the duplicate-userMessage dedup key in validateFixtures.
 */
function serializeMatcher(value: string | string[] | RegExp | undefined): string {
  if (value === undefined) return "";
  if (value instanceof RegExp) return `re:${value.source}\u0000${value.flags}`;
  if (Array.isArray(value)) return `arr:${JSON.stringify(value)}`;
  return `str:${value}`;
}

// Logging helper — uses logger if provided, falls back to console.warn.
function warn(logger: Logger | undefined, msg: string, ...rest: unknown[]): void {
  if (logger) {
    logger.warn(msg, ...rest);
  } else {
    console.warn(`[fixture-loader] ${msg}`, ...rest);
  }
}

/**
 * A parsed JSON value, or `null` when the file could not be read or parsed (warned).
 *
 * @internal Shared with fixture-loader-services.ts.
 */
export function readFixtureJson(
  filePath: string,
  logger: Logger | undefined,
): { value: unknown } | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf-8");
  } catch (err) {
    warn(logger, `Could not read file ${filePath}:`, err);
    return null;
  }

  try {
    return { value: JSON.parse(raw) };
  } catch (err) {
    warn(logger, `Invalid JSON in ${filePath}:`, err);
    return null;
  }
}

/**
 * `parsed` is a JSON object with an own top-level `mcpFakes` key.
 *
 * @internal Shared with fixture-loader-services.ts.
 */
export function hasMcpFakesKey(parsed: unknown): parsed is Record<string, unknown> {
  return (
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    Object.prototype.hasOwnProperty.call(parsed, "mcpFakes")
  );
}

/**
 * The LLM fixtures of a parsed file. A missing or non-array `fixtures` is
 * warned and gives none, except that a file with `mcpFakes` may leave
 * `fixtures` out (`fixturesOptional`, spec 5.4). An entry whose `match` is
 * not an object is skipped with a warning; any other bad entry throws.
 *
 * @internal Shared with fixture-loader-services.ts.
 */
export function fixturesOf(
  parsed: unknown,
  filePath: string,
  logger: Logger | undefined,
  liveOptions: LiveOptions | undefined,
  fixturesOptional: boolean,
  source = filePath,
): Fixture[] {
  if (
    fixturesOptional &&
    typeof parsed === "object" &&
    parsed !== null &&
    !Object.prototype.hasOwnProperty.call(parsed, "fixtures")
  ) {
    return [];
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray((parsed as FixtureFile).fixtures)
  ) {
    warn(logger, `Missing or invalid "fixtures" array in ${filePath}`);
    return [];
  }

  const fixtures: Fixture[] = [];
  for (const [index, entry] of (parsed as FixtureFile).fixtures.entries()) {
    try {
      fixtures.push(entryToFixture(entry, logger, liveOptions, { file: source, index }));
    } catch (error) {
      if (!(error instanceof InvalidFixtureMatchError)) throw error;
      warn(logger, `Skipping fixture at index ${index} in ${filePath}: ${error.message}`);
    }
  }
  return fixtures;
}

/**
 * B13: the old loaders return LLM fixtures only, so a file with `mcpFakes`
 * fails loud instead of losing its fakes.
 */
function cannotCarryFakes(filePath: string): FixtureLoadError {
  return new FixtureLoadError({
    rule: "mcp-fakes/loader-cannot-carry-fakes",
    file: filePath,
    blockId: null,
    entryId: null,
    detail: msg`top-level "mcpFakes" key: loadFixtureFile and loadFixturesFromDir cannot carry MCP fakes; use loadFixtureFileWithServices or loadFixturesFromDirWithServices, or LLMock.loadFixtureFile or LLMock.loadFixtureDir`,
  });
}

/**
 * Load the LLM fixtures of one file. Throws a `FixtureLoadError` (rule
 * `mcp-fakes/loader-cannot-carry-fakes`) when the file has a top-level
 * `mcpFakes` key; use `loadFixtureFileWithServices` (fixture-loader-services.ts) for such files.
 */
export function loadFixtureFile(
  filePath: string,
  logger?: Logger,
  liveOptions?: LiveOptions,
): Fixture[] {
  return loadLlmFixtureFile(filePath, filePath, logger, liveOptions);
}

function loadLlmFixtureFile(
  filePath: string,
  source: string,
  logger: Logger | undefined,
  liveOptions: LiveOptions | undefined,
): Fixture[] {
  const read = readFixtureJson(filePath, logger);
  if (read === null) return [];
  if (hasMcpFakesKey(read.value)) throw cannotCarryFakes(filePath);
  return fixturesOf(read.value, filePath, logger, liveOptions, false, source);
}

/**
 * The `.json` files (sorted) and the subdirectories (sorted) of `dirPath`,
 * or `null` when it cannot be read (warned).
 *
 * @internal Shared with fixture-loader-services.ts.
 */
export function listFixtureDir(
  dirPath: string,
  logger: Logger | undefined,
): { jsonFiles: string[]; subdirs: string[] } | null {
  let entries: string[];
  try {
    entries = readdirSync(dirPath);
  } catch (err) {
    warn(logger, `Could not read directory ${dirPath}:`, err);
    return null;
  }

  const jsonFiles: string[] = [];
  const subdirs: string[] = [];
  for (const name of entries) {
    const fullPath = join(dirPath, name);
    try {
      if (statSync(fullPath).isDirectory()) {
        subdirs.push(name);
        continue;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        warn(logger, `Could not stat ${fullPath}:`, err);
      }
      continue;
    }
    if (name.endsWith(".json")) {
      jsonFiles.push(name);
    }
  }
  jsonFiles.sort();
  subdirs.sort();
  return { jsonFiles, subdirs };
}

/**
 * Load the LLM fixtures of every `.json` file under `dirPath`. Throws a
 * `FixtureLoadError` (rule `mcp-fakes/loader-cannot-carry-fakes`) on the
 * first file with a top-level `mcpFakes` key; use
 * `loadFixturesFromDirWithServices` (fixture-loader-services.ts) for such
 * directories.
 */
export function loadFixturesFromDir(
  dirPath: string,
  logger?: Logger,
  liveOptions?: LiveOptions,
): Fixture[] {
  return loadLlmFixtureDir(dirPath, "", logger, liveOptions);
}

function loadLlmFixtureDir(
  dirPath: string,
  relDir: string,
  logger: Logger | undefined,
  liveOptions: LiveOptions | undefined,
): Fixture[] {
  const listing = listFixtureDir(dirPath, logger);
  if (listing === null) return [];

  const fixtures: Fixture[] = [];
  for (const name of listing.jsonFiles) {
    const filePath = join(dirPath, name);
    fixtures.push(...loadLlmFixtureFile(filePath, relDir + name, logger, liveOptions));
  }

  // Recurse into all subdirectories (full depth) to support nested layouts
  // like showcase/aimock/d6/<integration>/<feature>.json.
  for (const sub of listing.subdirs) {
    fixtures.push(
      ...loadLlmFixtureDir(join(dirPath, sub), `${relDir}${sub}/`, logger, liveOptions),
    );
  }

  return fixtures;
}

// ---------------------------------------------------------------------------
// Fixture validation
// ---------------------------------------------------------------------------

/**
 * The fixture indices a finding's message NAMES, carried as data.
 *
 * Two rules (`duplicate userMessage` and the catch-all ordering check) name
 * OTHER fixtures in the array they were given, so their message text embeds an
 * index. A consumer that validates a different array than the one the reader
 * sees — `aimock validate` runs the rules per file and then over the union of
 * every file — has to renumber those indices, and the only safe way to do that
 * is to re-render from the numbers rather than to rewrite the rendered prose:
 * `duplicate userMessage` interpolates the fixture's OWN `userMessage`, so a
 * regex over the message corrupts user-authored text that happens to read
 * "fixture 3".
 */
export type ValidationRef =
  | { rule: "duplicate-user-message"; userMessage: string; shadows: number }
  | { rule: "catch-all-not-last"; shadowsFrom: number; shadowsThrough: number };

const INVALID_ARGUMENTS_HINT =
  "to send invalid JSON on purpose, use `misbehavior: tool-args-invalid-json`";

export interface ValidationResult {
  severity: "error" | "warning";
  fixtureIndex: number;
  message: string;
  /** Present only on the rules whose message names other fixtures. */
  ref?: ValidationRef;
}

/**
 * Render a ref-carrying finding's message with each named index passed through
 * `renderIndex`. With `String` it reproduces the message `validateFixtures`
 * itself emits; `aimock validate` passes a renderer that resolves a union
 * index to `<file> #<index-in-that-file>`.
 */
export function renderValidationRef(
  ref: ValidationRef,
  renderIndex: (fixtureIndex: number) => string,
): string {
  return ref.rule === "duplicate-user-message"
    ? `duplicate userMessage '${ref.userMessage}' — shadows fixture ${renderIndex(ref.shadows)}`
    : `empty match acts as catch-all but is not the last fixture — shadows fixtures ${renderIndex(
        ref.shadowsFrom,
      )}+`;
}

function validateReasoning(
  response: { reasoning?: unknown },
  fixtureIndex: number,
  results: ValidationResult[],
): void {
  if (response.reasoning !== undefined) {
    if (typeof response.reasoning !== "string") {
      results.push({
        severity: "error",
        fixtureIndex,
        message: "reasoning must be a string",
      });
    } else if (response.reasoning === "") {
      results.push({
        severity: "warning",
        fixtureIndex,
        message: "reasoning is empty string — no reasoning events will be emitted",
      });
    }
  }
}

/** The wires that read `files` and `citations`; every other wire ignores them. */
const CITATIONS_FILES_WIRES =
  "Chat Completions, Anthropic Messages, Gemini or the OpenAI Responses API";

/**
 * Generated `files` and source `citations`. A malformed value is not a load
 * error (registration never throws for it, as in the release that added the
 * keys); each request the fixture serves on Chat Completions, Anthropic,
 * Gemini or the Responses API answers a coded 500 instead, so warn here with
 * the same message. Citations are checked against the text they cite when
 * served ({@link citedText}). A turn with no text (tool calls only, blocks
 * with no text block, or empty content) has nothing to cite, so any
 * non-empty `citations` there is reported exactly as the wires report it.
 */
function validateCitationsAndFiles(
  response: {
    content?: unknown;
    files?: unknown;
    citations?: unknown;
    toolCalls?: unknown;
    customToolCalls?: unknown;
    blocks?: unknown;
    responsesBlocks?: unknown;
  },
  fixtureIndex: number,
  results: ValidationResult[],
): void {
  const filesProblem = fixtureFilesProblem(response.files);
  if (filesProblem !== undefined) {
    results.push({
      severity: "warning",
      fixtureIndex,
      message: `${filesProblem} — requests it serves on ${CITATIONS_FILES_WIRES} answer a 500 (aimock_invalid_fixture_file)`,
    });
  }
  const text = citedText(response);
  if (text === undefined) return;
  const citationsProblem = fixtureCitationsProblem(response.citations, text);
  if (citationsProblem !== undefined) {
    results.push({
      severity: "warning",
      fixtureIndex,
      message: `${citationsProblem} — requests it serves on ${CITATIONS_FILES_WIRES} answer a 500 (aimock_invalid_fixture_citation)`,
    });
  }
}

/**
 * The text a fixture's citations index when served: the joined text of every
 * text block when `responsesBlocks` or `blocks` is non-empty (through the
 * same {@link resolveServedBlockOutcome} the providers use; empty when no
 * block is text), else a string `content`, else empty for a tool-only turn.
 * Empty text means a turn with nothing to cite. Undefined for a response
 * that is neither (validated elsewhere) and for a malformed blocks array,
 * which `validateBlocks` reports as an error.
 */
function citedText(response: {
  content?: unknown;
  blocks?: unknown;
  responsesBlocks?: unknown;
  toolCalls?: unknown;
  customToolCalls?: unknown;
}): string | undefined {
  const hasBlocks =
    (Array.isArray(response.blocks) && response.blocks.length > 0) ||
    (Array.isArray(response.responsesBlocks) && response.responsesBlocks.length > 0);
  if (hasBlocks) {
    try {
      return resolveServedBlockOutcome(response)?.content;
    } catch {
      return undefined;
    }
  }
  if (typeof response.content === "string") return response.content;
  if (Array.isArray(response.toolCalls) || Array.isArray(response.customToolCalls)) return "";
  return undefined;
}

function validateWebSearches(
  response: { webSearches?: unknown },
  fixtureIndex: number,
  results: ValidationResult[],
): void {
  if (response.webSearches !== undefined) {
    if (!Array.isArray(response.webSearches)) {
      results.push({
        severity: "error",
        fixtureIndex,
        message: "webSearches must be an array of strings",
      });
    } else if (response.webSearches.length === 0) {
      results.push({
        severity: "warning",
        fixtureIndex,
        message: "webSearches is empty array — no web search events will be emitted",
      });
    } else {
      for (let j = 0; j < response.webSearches.length; j++) {
        if (typeof response.webSearches[j] !== "string") {
          results.push({
            severity: "error",
            fixtureIndex,
            message: `webSearches[${j}] is not a string`,
          });
          break;
        }
        if (response.webSearches[j] === "") {
          results.push({
            severity: "warning",
            fixtureIndex,
            message: `webSearches[${j}] is empty string`,
          });
        }
      }
    }
  }
}

/**
 * `toolSearches` (Anthropic server-side tool search, see `ToolSearch` in types.ts): each entry a
 * `{ query, found, id?, limit? }`, served before the tool calls they found. A text response
 * has no tool calls to serve them with, so it ignores them (a warning).
 */
function validateToolSearches(
  response: { toolSearches?: unknown },
  fixtureIndex: number,
  results: ValidationResult[],
  servable: boolean,
): void {
  const searches = response.toolSearches;
  if (searches === undefined) return;
  const error = (message: string): void => {
    results.push({ severity: "error", fixtureIndex, message });
  };
  if (!Array.isArray(searches)) {
    error("toolSearches must be an array of { query, found } objects");
    return;
  }
  if (!servable) {
    results.push({
      severity: "warning",
      fixtureIndex,
      message: "toolSearches on a text response are ignored — they are served with toolCalls",
    });
  }
  for (const [j, search] of searches.entries()) {
    if (typeof search !== "object" || search === null || Array.isArray(search)) {
      error(`toolSearches[${j}] must be an object`);
      continue;
    }
    const { query, found, id, limit } = search as Record<string, unknown>;
    if (typeof query !== "string" || query === "") {
      error(`toolSearches[${j}].query must be a non-empty string`);
    }
    if (!Array.isArray(found) || found.some((name) => typeof name !== "string" || name === "")) {
      error(`toolSearches[${j}].found must be an array of tool names`);
    }
    if (id !== undefined && (typeof id !== "string" || !id.startsWith("srvtoolu_"))) {
      error(`toolSearches[${j}].id must be a "srvtoolu_..." string`);
    }
    if (
      limit !== undefined &&
      (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 10_000)
    ) {
      error(`toolSearches[${j}].limit must be an integer from 1 to 10000`);
    }
  }
}

/**
 * Path (`customToolCalls[j]` or `responsesBlocks[j]`) of the first custom
 * tool call a static fixture response carries, or undefined. Factory
 * responses are skipped.
 */
function firstCustomToolCallPath(response: unknown): string | undefined {
  if (response === null || typeof response !== "object") return undefined;
  const r = response as { customToolCalls?: unknown; responsesBlocks?: unknown };
  if (Array.isArray(r.customToolCalls) && r.customToolCalls.length > 0) {
    return "customToolCalls[0]";
  }
  if (Array.isArray(r.responsesBlocks)) {
    const j = r.responsesBlocks.findIndex(
      (b) =>
        b !== null && typeof b === "object" && (b as { type?: unknown }).type === "customToolCall",
    );
    if (j >= 0) return `responsesBlocks[${j}]`;
  }
  return undefined;
}

/**
 * Checks for the OpenAI Responses keys `customToolCalls` and
 * `responsesBlocks`. Both are new, so their findings never touch a fixture an
 * earlier release accepted. A custom tool call takes a non-empty string
 * `name`, a string `input` (empty: warning), no `arguments`, a string `id`
 * when present and a non-empty string `namespace` when present.
 * `responsesBlocks` follows the `blocks` rules plus `customToolCall` blocks,
 * and may not be combined with `blocks`.
 */
function validateResponsesToolKeys(
  response: unknown,
  fixtureIndex: number,
  results: ValidationResult[],
): void {
  if (response === null || typeof response !== "object") return;
  const r = response as { customToolCalls?: unknown; responsesBlocks?: unknown; blocks?: unknown };
  const error = (message: string) => results.push({ severity: "error", fixtureIndex, message });
  const warning = (message: string) => results.push({ severity: "warning", fixtureIndex, message });
  const checkCustom = (tc: Record<string, unknown>, path: string) => {
    if (typeof tc.name !== "string" || tc.name === "") {
      error(`${path}.name must be a non-empty string`);
    }
    if (typeof tc.input !== "string") {
      error(`${path}.input must be a string for a custom tool call`);
    } else if (tc.input === "") {
      warning(`${path}.input is empty`);
    }
    if (tc.arguments !== undefined) {
      error(`${path}.arguments is not valid on a custom tool call; use input`);
    }
    if (tc.id !== undefined && typeof tc.id !== "string") {
      error(`${path}.id must be a string, got ${typeof tc.id}`);
    }
    if (tc.namespace !== undefined && (typeof tc.namespace !== "string" || tc.namespace === "")) {
      error(`${path}.namespace must be a non-empty string`);
    }
  };
  if (r.customToolCalls !== undefined) {
    if (!Array.isArray(r.customToolCalls)) {
      error(`customToolCalls must be an array, got ${typeof r.customToolCalls}`);
    } else {
      r.customToolCalls.forEach((entry: unknown, j) => {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
          error(`customToolCalls[${j}] must be an object`);
          return;
        }
        const tc = entry as Record<string, unknown>;
        if (tc.type !== undefined && tc.type !== "custom") {
          error(`customToolCalls[${j}].type must be "custom" when present`);
        }
        checkCustom(tc, `customToolCalls[${j}]`);
      });
    }
  }
  if (r.responsesBlocks === undefined) return;
  if (!Array.isArray(r.responsesBlocks)) {
    error(`responsesBlocks must be an array, got ${typeof r.responsesBlocks}`);
    return;
  }
  if (Array.isArray(r.blocks) && r.blocks.length > 0 && r.responsesBlocks.length > 0) {
    error("blocks and responsesBlocks cannot both be set; use responsesBlocks alone");
  }
  r.responsesBlocks.forEach((entry: unknown, j) => {
    const path = `responsesBlocks[${j}]`;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      error(`${path} must be an object`);
      return;
    }
    const block = entry as Record<string, unknown>;
    if (block.type === "text") {
      if (typeof block.text !== "string") error(`${path}.text must be a string`);
      textMetadataProblems(block).forEach((problem) => warning(`${path}.${problem}`));
      return;
    }
    if (block.type === "customToolCall") {
      checkCustom(block, path);
      return;
    }
    if (block.type !== "toolCall") {
      error(
        `${path}.type must be "text", "toolCall" or "customToolCall", got ${JSON.stringify(block.type)}`,
      );
      return;
    }
    if (typeof block.name !== "string" || block.name === "") {
      error(`${path}.name must be a non-empty string`);
    }
    if (block.id !== undefined && typeof block.id !== "string") {
      error(`${path}.id must be a string, got ${typeof block.id}`);
    }
    if (block.input !== undefined) {
      error(`${path}.input is only valid on a "customToolCall" block`);
    }
    if (
      block.namespace !== undefined &&
      (typeof block.namespace !== "string" || block.namespace === "")
    ) {
      error(`${path}.namespace must be a non-empty string`);
    }
    const args = block.arguments;
    if (typeof args === "string") {
      try {
        JSON.parse(args);
      } catch {
        error(`${path}.arguments is not valid JSON: ${args}; ${INVALID_ARGUMENTS_HINT}`);
      }
    } else if (args === null || typeof args !== "object") {
      error(`${path}.arguments must be a string or an object`);
    }
  });
}

/**
 * Problems with a text block's optional `annotations`, `citations` and
 * `continuesMessage`. `null` (the provider SDKs' own "no citations" value)
 * reads as absent, as it does at serve time. Each is a warning, not a load
 * error: earlier releases ignored these keys on a text block, and a malformed
 * value is dropped when served, so registration never throws for it.
 */
function textMetadataProblems(block: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const key of ["annotations", "citations"] as const) {
    const value = block[key];
    if (value !== undefined && value !== null && !isCitationArray(value)) {
      problems.push(`${key} must be an array of objects — ignored when served`);
    }
  }
  if (block.continuesMessage !== undefined && typeof block.continuesMessage !== "boolean") {
    problems.push(
      `continuesMessage must be a boolean, got ${typeof block.continuesMessage} — ignored when served`,
    );
  }
  return problems;
}

function isCitationObject(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** An array of plain objects. Array.from turns holes into `undefined`, so a sparse array fails. */
function isCitationArray(value: unknown): value is unknown[] {
  return Array.isArray(value) && Array.from(value).every(isCitationObject);
}

/** True when a text block carries valid, non-empty `annotations` or `citations`. */
function carriesCitationData(block: Record<string, unknown>): boolean {
  return (["annotations", "citations"] as const).some((key) => {
    const value = block[key];
    return isCitationArray(value) && value.length > 0;
  });
}

function validateBlocks(
  response: { blocks?: unknown; content?: unknown; toolCalls?: unknown },
  fixtureIndex: number,
  results: ValidationResult[],
): void {
  if (response.blocks === undefined) return;

  // Mirrors the toolCalls checks: reject malformed `blocks` at LOAD time so a
  // bad blocks array never reaches the dispatch/builder (where
  // resolveFixtureBlocks throws AFTER the journal has already recorded
  // status:200, yielding a journal-200/client-500 mismatch). #274 F3+F8.
  if (!Array.isArray(response.blocks)) {
    results.push({
      severity: "error",
      fixtureIndex,
      message: `blocks must be an array, got ${typeof response.blocks}`,
    });
    return;
  }

  for (let j = 0; j < response.blocks.length; j++) {
    const block = response.blocks[j] as Record<string, unknown> | null | undefined;
    if (typeof block !== "object" || block === null) {
      results.push({
        severity: "error",
        fixtureIndex,
        message: `blocks[${j}] must be an object`,
      });
      continue;
    }
    if (block.type !== "text" && block.type !== "toolCall") {
      results.push({
        severity: "error",
        fixtureIndex,
        message: `blocks[${j}].type must be "text" or "toolCall", got ${JSON.stringify(block.type)}`,
      });
      continue;
    }
    if (block.type === "text") {
      if (typeof block.text !== "string") {
        results.push({
          severity: "error",
          fixtureIndex,
          message: `blocks[${j}].text must be a string, got ${typeof block.text}`,
        });
      } else if (block.text === "" && !carriesCitationData(block)) {
        // Mirror the content/toolCalls "empty string" rejection: an empty-text
        // block produces a meaningless/spurious wire chunk on replay. A block
        // whose citations point at an empty span is the one exception.
        results.push({
          severity: "error",
          fixtureIndex,
          message: `blocks[${j}].text is empty string`,
        });
      }
      for (const problem of textMetadataProblems(block)) {
        results.push({ severity: "warning", fixtureIndex, message: `blocks[${j}].${problem}` });
      }
    } else {
      // toolCall block — mirror toolCalls[] name + arguments checks.
      if (typeof block.name !== "string" || block.name === "") {
        results.push({
          severity: "error",
          fixtureIndex,
          message: `blocks[${j}].name must be a non-empty string`,
        });
      }
      // `arguments` is JSON-string in runtime form (normalizeResponse already
      // stringified object/array args); accept a valid-JSON string or an object.
      if (typeof block.arguments === "string") {
        try {
          JSON.parse(block.arguments);
        } catch {
          results.push({
            severity: "error",
            fixtureIndex,
            message: `blocks[${j}].arguments is not valid JSON: ${block.arguments}; ${INVALID_ARGUMENTS_HINT}`,
          });
        }
      } else if (typeof block.arguments !== "object" || block.arguments === null) {
        results.push({
          severity: "error",
          fixtureIndex,
          message: `blocks[${j}].arguments must be a JSON string or object, got ${typeof block.arguments}`,
        });
      }
      if (block.id !== undefined && typeof block.id !== "string") {
        results.push({
          severity: "error",
          fixtureIndex,
          message: `blocks[${j}].id must be a string, got ${typeof block.id}`,
        });
      }
    }
  }

  // blocks-vs-content/toolCalls divergence (#274 P2). When a fixture carries
  // BOTH `blocks` AND legacy `content`/`toolCalls` (allowed but unusual now
  // that blocks-only is first-class), builders stream `blocks` and IGNORE the
  // redundant `content`/`toolCalls`. If those disagree it is a silent footgun,
  // so WARN (not a hard error). Stay silent on the clean blocks-only path
  // (neither legacy field present) — that is the intended shape.
  const hasLegacyContent = typeof response.content === "string";
  const hasLegacyToolCalls = Array.isArray(response.toolCalls);
  if ((hasLegacyContent || hasLegacyToolCalls) && Array.isArray(response.blocks)) {
    const textBlocks = response.blocks.filter(
      (b): b is { type: "text"; text: string } =>
        b != null &&
        typeof b === "object" &&
        (b as { type?: unknown }).type === "text" &&
        typeof (b as { text?: unknown }).text === "string",
    );
    const toolCallBlockNames = response.blocks
      .filter(
        (b): b is { type: "toolCall"; name: string } =>
          b != null &&
          typeof b === "object" &&
          (b as { type?: unknown }).type === "toolCall" &&
          typeof (b as { name?: unknown }).name === "string",
      )
      .map((b) => b.name);

    // Text divergence: blocks' concatenated text vs legacy `content`.
    if (hasLegacyContent) {
      const blocksText = textBlocks.map((b) => b.text).join("");
      if (blocksText !== response.content) {
        results.push({
          severity: "warning",
          fixtureIndex,
          message:
            "blocks text diverges from content — builders stream blocks and ignore the redundant content field",
        });
      }
    }

    // ToolCall divergence: blocks' ordered toolCall names vs legacy `toolCalls`.
    if (hasLegacyToolCalls) {
      const legacyNames = (response.toolCalls as Array<{ name?: unknown }>).map((tc) =>
        typeof tc?.name === "string" ? tc.name : undefined,
      );
      const sameNames =
        legacyNames.length === toolCallBlockNames.length &&
        legacyNames.every((n, k) => n === toolCallBlockNames[k]);
      if (!sameNames) {
        results.push({
          severity: "warning",
          fixtureIndex,
          message:
            "blocks toolCalls diverge from toolCalls — builders stream blocks and ignore the redundant toolCalls field",
        });
      }
    }
  }
}

/**
 * Human-readable form of the status range an injected error may carry.
 * Measured on Node v26: `res.writeHead` throws outside 100-999 (the injected
 * error is then lost and the caller sees a generic 500), and a 1xx status is
 * accepted but cannot terminate a response, so it hangs the request until the
 * client times out. 600-999 is unassigned, NOT invalid — Node sends it and a
 * client sees it — so a mock server allows it.
 */
export const INJECTED_STATUS_RANGE =
  "an integer between 200 and 999 (1xx cannot terminate a response and would hang the client)";

/**
 * Shared by the three doors that queue an error whose `status` reaches
 * `res.writeHead`: a fixture's `response.status` (below), `POST
 * /__aimock/error`, and `LLMock.nextRequestError`.
 */
export function isInjectableStatus(status: unknown): status is number {
  // The typeof is for the COMPILER — it narrows `unknown` so the comparisons
  // below type-check. At runtime `Number.isInteger` already excludes every
  // non-number, so mutating it away fails nothing.
  if (typeof status !== "number") return false;
  return Number.isInteger(status) && status >= 200 && status <= 999;
}

/**
 * An injected error is only a valid response for endpoints that can carry an
 * error envelope. Mirrors the router's endpoint-compat table
 * (matchFixtureDiagnostic in router.ts): error responses are compatible with
 * chat / embedding / realtime* / fal / the four elevenlabs-voice* slots and
 * with requests that carry no endpoint type, but NOT with multimedia endpoints
 * (image, speech, video, transcription, …). Whether files / fine-tuning /
 * batches belong here is an open design question — not widened yet.
 */
function isErrorEndpointCompatible(req: ChatCompletionRequest): boolean {
  const reqEndpoint = req._endpointType as string | undefined;
  return (
    reqEndpoint === undefined ||
    reqEndpoint === "chat" ||
    reqEndpoint === "embedding" ||
    reqEndpoint.startsWith("realtime") ||
    reqEndpoint === "fal" ||
    reqEndpoint === "elevenlabs-voice-design" ||
    reqEndpoint === "elevenlabs-voice" ||
    reqEndpoint === "elevenlabs-voice-get" ||
    reqEndpoint === "elevenlabs-voice-delete" ||
    reqEndpoint === "elevenlabs-stt" ||
    reqEndpoint === "elevenlabs-audio-isolation" ||
    reqEndpoint === "byteplus-tts"
  );
}

/**
 * Queue a one-shot injected error at the FRONT of `fixtures` — shared by
 * `LLMock.nextRequestError` and `POST /__aimock/error` so both doors gate and
 * consume identically. The caller validates `status` (`isInjectableStatus`).
 *
 * The fixture is consumed exactly when its error body is actually WRITTEN to a
 * client, not when its predicate is evaluated and not when its factory happens
 * to run. Handlers that await chaos claim it synchronously at selection
 * (`claimOneShotError`) so two concurrent requests cannot both pick it across
 * the chaos-latency await, and RELEASES the claim (`releaseOneShotError`) on
 * every exit that ends the request without writing that body — a terminal
 * chaos action, or a client that left during the chaos-latency delay — unless
 * the queue was cleared (`clearFixtureQueue`) in between, in which case the
 * stale claim is dropped rather than re-armed into the reset queue. The
 * claim cannot simply be deferred past the chaos gate instead: the chaos
 * config is resolved FROM the selected fixture, and a claim taken after the
 * latency await re-opens the concurrency race the claim-at-selection closes.
 * The OpenRouter `models[]` loop cannot burn it by resolving a candidate it
 * then fails past — the error is `fallthrough: false` (terminal) so the
 * candidate that selects it serves it. The factory still performs the same
 * idempotent claim for handlers that only reach the fixture via
 * `resolveResponse` without an intervening await (realtime and fal). Consuming at
 * predicate time burned the error unserved whenever a later fixture won
 * selection (e.g. a behind-the-count `turnIndex` fixture) and spliced the
 * array while the router was still iterating it, skipping the very fixture
 * that then won. The predicate gate keeps an incompatible request (an image
 * call) from selecting it at all, so the error stays pending for its intended
 * endpoint.
 */
const oneShotErrorFixtures = new WeakSet<Fixture>();

/** True for a fixture queued by `queueOneShotError` (still armed or not). */
export function isOneShotError(fixture: Fixture): boolean {
  return oneShotErrorFixtures.has(fixture);
}

/**
 * Claim (consume) a one-shot error fixture. Returns true when this call
 * removed it from `fixtures`; false when another request already claimed it,
 * in which case the caller must NOT serve it and must re-select.
 */
export function claimOneShotError(fixtures: Fixture[], fixture: Fixture): boolean {
  const idx = fixtures.indexOf(fixture);
  if (idx === -1) return false;
  fixtures.splice(idx, 1);
  oneShotClaimGeneration.set(fixture, queueGeneration(fixtures));
  return true;
}

/**
 * Generation of each fixture queue, bumped by `clearFixtureQueue`. A one-shot
 * claim records the generation it was taken under; a release under a LATER
 * generation means the queue was cleared or reset while the claim was parked
 * (in the chaos-latency await) and the claim is stale — re-arming it would
 * plant the previous test's injection in the next test's freshly reset queue.
 * Keyed by the caller's array (a server's own list resolves to it): every
 * clear path preserves the array reference (`length = 0`), so the counter
 * follows the live queue.
 */
const fixtureQueueGeneration = new WeakMap<Fixture[], number>();
const oneShotClaimGeneration = new WeakMap<Fixture, number>();

function queueGeneration(fixtures: Fixture[]): number {
  return fixtureQueueGeneration.get(fixtureListTarget(fixtures)) ?? 0;
}

/**
 * Empty a fixture queue in place (array identity preserved — the running
 * server reads this same array on every request) and invalidate every
 * outstanding one-shot claim against it, so a release that lands after the
 * clear is a no-op instead of re-arming into the emptied queue. The ONE door
 * for `POST /__aimock/reset`, `DELETE /__aimock/fixtures` and
 * `LLMock.clearFixtures`; a bare `fixtures.length = 0` misses the second half.
 */
export function clearFixtureQueue(fixtures: Fixture[]): void {
  fixtures.length = 0;
  fixtureQueueGeneration.set(fixtureListTarget(fixtures), queueGeneration(fixtures) + 1);
}

/**
 * Re-arm a one-shot error that was claimed for a request which then ended
 * WITHOUT writing the error body — a terminal chaos action (drop / disconnect
 * / rateLimit / malformed) or a client that hung up during the chaos-latency
 * delay. Without this the injection is burned unserved and the NEXT request
 * gets a 200, which is exactly the outcome `nextRequestError` promises not to
 * produce. A no-op for a fixture that is not a one-shot, and for one still
 * present in `fixtures` (never claimed, or already re-armed) so a double
 * release cannot duplicate the injection — and for a claim taken before the
 * queue was last cleared, so a reset that raced the request stays a reset.
 */
export function releaseOneShotError(fixtures: Fixture[], fixture: Fixture | null): void {
  if (fixture === null || !oneShotErrorFixtures.has(fixture)) return;
  if (fixtures.includes(fixture)) return;
  // Claimed under an earlier generation: the queue was cleared/reset while
  // this request was parked. The clear disarmed the injection — stay cleared.
  if (oneShotClaimGeneration.get(fixture) !== queueGeneration(fixtures)) return;
  // Front, matching `queueOneShotError`: the one-shot wins registration-order
  // ties against everything else, exactly as it did before it was claimed.
  fixtures.unshift(fixture);
}

export function queueOneShotError(
  fixtures: Fixture[],
  status: number,
  errorBody?: { message?: string; type?: string; code?: string },
): Fixture {
  const errorResponse: FixtureResponse = {
    error: {
      message: errorBody?.message ?? "Injected error",
      type: errorBody?.type ?? "server_error",
      code: errorBody?.code,
    },
    status,
    // Terminal in the OpenRouter `models[]` loop: the candidate that selects
    // (and thereby claims) the one-shot serves it instead of failing past it.
    fallthrough: false,
  };
  const fixture: Fixture = {
    match: { predicate: isErrorEndpointCompatible },
    response: () => {
      // Idempotent: a no-op when the handler already claimed at selection.
      claimOneShotError(fixtures, fixture);
      return errorResponse;
    },
  };
  oneShotErrorFixtures.add(fixture);
  // Insert at front so it wins registration-order ties against everything else.
  fixtures.unshift(fixture);
  return fixture;
}

/**
 * @internal Spec 5.6: whether a fixture `match.endpoint` can stream, so can
 * carry `hold`. `satisfies` makes this exhaustive over the endpoint union: a
 * new endpoint is a compile error until it is listed here.
 */
export const HOLD_ENDPOINT_STREAMS = {
  chat: true,
  transcription: true,
  realtime: true,
  "realtime-transcription": true,
  "realtime-translation": true,
  "openai-live": true,
  image: false,
  speech: false,
  translation: false,
  video: false,
  embedding: false,
  "audio-gen": false,
  "elevenlabs-tts": false,
  "elevenlabs-voice-design": false,
  "elevenlabs-voice": false,
  "elevenlabs-voice-get": false,
  "elevenlabs-voice-delete": false,
  "elevenlabs-stt": false,
  "elevenlabs-audio-isolation": false,
  "byteplus-tts": false,
  "fal-audio": false,
  fal: false,
  catalog: false,
} as const satisfies Record<NonNullable<FixtureMatch["endpoint"]>, boolean>;

/**
 * @internal Spec 5.6: why a fixture's `hold` can never apply, as load-error
 * messages: an endpoint that never streams, or a static reply shape that
 * cannot stream. `[]` when the fixture has no `hold`, or can stream. The one
 * rule both `validateFixtures` and the programmatic adds apply.
 */
export function holdStreamIssues(fixture: Fixture): string[] {
  if (fixture.hold === undefined) return [];
  const issues: string[] = [];
  const endpoint = fixture.match.endpoint;
  if (
    endpoint !== undefined &&
    Object.hasOwn(HOLD_ENDPOINT_STREAMS, endpoint) &&
    !HOLD_ENDPOINT_STREAMS[endpoint]
  ) {
    issues.push(`hold is not supported on endpoint "${endpoint}": its replies cannot stream`);
  }
  const response = fixture.response;
  const kind = typeof response !== "function" ? unstreamableResponseKind(response) : undefined;
  if (kind !== undefined) {
    issues.push(`hold is not supported on a ${kind} response: it cannot stream`);
  }
  return issues;
}

/**
 * @internal The errors of a fixture's `hold` value ({@link validateHold}),
 * for the programmatic adds to reject at add time as the loader does.
 */
export function holdValueIssues(fixture: Fixture): string[] {
  if (fixture.hold === undefined) return [];
  return validateHold(fixture.hold, "hold")
    .filter((issue) => issue.severity === "error")
    .map((issue) => issue.message);
}

export function validateFixtures(
  fixtures: Fixture[],
  liveOptions?: LiveOptions,
): ValidationResult[] {
  const results: ValidationResult[] = [];

  const seenUserMessages = new Map<string, number>();

  for (let i = 0; i < fixtures.length; i++) {
    const original = fixtures[i];
    // Only a fixture loaded for a server with responsesTools "extended" has its
    // `match.toolNamespace`, `customToolCalls` and `responsesBlocks` checked;
    // for any other fixture they are unused data, as in 1.44.0.
    const f = responsesToolsExtendedFixtures.has(original)
      ? original
      : withoutResponsesToolsKeys(original);
    const response = f.response;

    // Only a fixture recognized under enabled misbehavior is checked; for any
    // other fixture a `misbehavior` key is unused data, as in 1.44.0.
    const misbehaviorIssue = misbehaviorEnabledFixtures.has(original)
      ? validateFixtureMisbehavior(original, `fixtures[${i}].misbehavior`)
      : undefined;
    if (misbehaviorIssue) {
      results.push({ severity: "error", fixtureIndex: i, message: misbehaviorIssue.message });
    } else if (misbehaviorEnabledFixtures.has(original) && f.misbehavior !== undefined) {
      const parsed = parseMisbehavior(f.misbehavior);
      if (parsed.ok && parsed.config.seed === undefined) {
        for (const fault of parsed.config.faults) {
          if (fault.rate !== undefined && fault.rate < 1 && fault.times === undefined) {
            results.push({
              severity: "warning",
              fixtureIndex: i,
              message:
                "probabilistic fault without a seed is reproducible only per test id order; set seed to pin it",
            });
          }
        }
      }
    }

    if (
      typeof response !== "function" &&
      (isLiveResponse(response) || f.match.endpoint === "openai-live")
    ) {
      try {
        normalizeLiveFixture(response, liveOptions);
      } catch (error) {
        results.push({
          severity: "error",
          fixtureIndex: i,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Skip response-shape validation for function responses — they are
    // evaluated at runtime so we cannot statically inspect them.
    if (typeof response === "function") {
      // Still validate match fields and numeric options below.
    } else {
      // --- Error checks ---

      // Response type recognition
      // Note: isCombinedFixtureResponse must be checked before isTextResponse
      // and isToolCallResponse since it is a structural superset of both.
      if (
        !isCombinedFixtureResponse(response) &&
        !isTextResponse(response) &&
        !isToolCallResponse(response) &&
        !isErrorResponse(response) &&
        !isEmbeddingResponse(response) &&
        !isImageResponse(response) &&
        !isAudioResponse(response) &&
        !isTranscriptionResponse(response) &&
        !isVideoResponse(response) &&
        !isJSONResponse(response) &&
        !isLiveResponse(response) &&
        !isRawResponse(response)
      ) {
        results.push({
          severity: "error",
          fixtureIndex: i,
          message:
            "response is not a recognized type (must have content, toolCalls, error, embedding, image, audio, transcription, video, json, live, or raw)",
        });
      }

      // Raw passthrough checks. isRawResponse is false whenever another type's
      // marker is present, so a typed fixture with a stray `raw` key gets no
      // finding here, exactly as before raw fixtures existed.
      if (isRawResponse(response)) {
        const context = rawFixtureContext(original, response);
        for (const finding of checkRawResponse(response.raw, context)) {
          results.push({ severity: finding.severity, fixtureIndex: i, message: finding.message });
        }
        if (f.chunkSize !== undefined) {
          results.push({
            severity: "warning",
            fixtureIndex: i,
            message: "chunkSize is ignored for raw fixtures: each event is one frame",
          });
        }
        if (f.openRouterProcessing !== undefined) {
          results.push({
            severity: "warning",
            fixtureIndex: i,
            message: "openRouterProcessing is ignored for raw fixtures",
          });
        }
      }

      // When a non-empty ordered `blocks` array is present, the builders stream
      // `blocks` and IGNORE the legacy `content` mirror (see validateBlocks's
      // divergence note + isCombinedFixtureResponse's BLOCKS-ONLY clause).
      // So an empty-string `content` is harmless in that case and must NOT raise
      // the "content is empty string" hard error. Fixtures WITHOUT blocks keep
      // the error (an empty content with no blocks produces no output).
      const hasNonEmptyBlocks =
        (Array.isArray((response as { blocks?: unknown }).blocks) &&
          (response as { blocks: unknown[] }).blocks.length > 0) ||
        (Array.isArray((response as { responsesBlocks?: unknown }).responsesBlocks) &&
          (response as { responsesBlocks: unknown[] }).responsesBlocks.length > 0);
      const hasCustomToolCalls =
        Array.isArray((response as { customToolCalls?: unknown }).customToolCalls) &&
        (response as { customToolCalls: unknown[] }).customToolCalls.length > 0;

      // Text response checks
      if (isTextResponse(response)) {
        if (response.content === "" && !hasNonEmptyBlocks) {
          results.push({
            severity: "error",
            fixtureIndex: i,
            message: "content is empty string",
          });
        }
        validateReasoning(response, i, results);
        validateWebSearches(response, i, results);
        validateToolSearches(response as { toolSearches?: unknown }, i, results, false);
      }

      // ContentWithToolCalls response checks
      if (isCombinedFixtureResponse(response)) {
        // The guard now also matches a BLOCKS-ONLY fixture (non-empty `blocks`,
        // no `content`/`toolCalls`). For that shape the content/toolCalls checks
        // below don't apply (and `content`/`toolCalls` are undefined) — the
        // ordered `blocks` array is validated separately by `validateBlocks`
        // immediately after this block. So gate the legacy field checks on the
        // fields actually being present, mirroring the builders' branch-on-blocks.
        if (typeof response.content === "string") {
          if (response.content === "" && !hasNonEmptyBlocks) {
            results.push({
              severity: "error",
              fixtureIndex: i,
              message: "content is empty string",
            });
          }
        }
        if (Array.isArray(response.toolCalls)) {
          if (response.toolCalls.length === 0 && !hasCustomToolCalls) {
            results.push({
              severity: "warning",
              fixtureIndex: i,
              message: "toolCalls array is empty — fixture will never produce tool calls",
            });
          }
          for (let j = 0; j < response.toolCalls.length; j++) {
            const tc = response.toolCalls[j];
            if (!tc.name) {
              results.push({
                severity: "error",
                fixtureIndex: i,
                message: `toolCalls[${j}].name is empty`,
              });
            }
            try {
              JSON.parse(tc.arguments);
            } catch {
              results.push({
                severity: "error",
                fixtureIndex: i,
                message: `toolCalls[${j}].arguments is not valid JSON: ${tc.arguments}; ${INVALID_ARGUMENTS_HINT}`,
              });
            }
          }
        }
        validateReasoning(response, i, results);
        validateWebSearches(response, i, results);
        validateToolSearches(response, i, results, true);
      }

      // Optional ordered `blocks` checks — validated whenever present on the
      // response, regardless of which content/toolCalls guard matched, so a
      // malformed blocks array is rejected at LOAD rather than at dispatch.
      validateBlocks(
        response as { blocks?: unknown; content?: unknown; toolCalls?: unknown },
        i,
        results,
      );
      // OpenAI Responses keys (new): customToolCalls and responsesBlocks.
      validateResponsesToolKeys(response, i, results);
      // Generated `files` and source `citations`.
      validateCitationsAndFiles(
        response as Parameters<typeof validateCitationsAndFiles>[0],
        i,
        results,
      );

      // Tool call response checks
      if (isToolCallResponse(response)) {
        if (response.toolCalls.length === 0 && !hasCustomToolCalls) {
          results.push({
            severity: "warning",
            fixtureIndex: i,
            message: "toolCalls array is empty — fixture will never produce tool calls",
          });
        }
        for (let j = 0; j < response.toolCalls.length; j++) {
          const tc = response.toolCalls[j];
          if (!tc.name) {
            results.push({
              severity: "error",
              fixtureIndex: i,
              message: `toolCalls[${j}].name is empty`,
            });
          }
          try {
            JSON.parse(tc.arguments);
          } catch {
            results.push({
              severity: "error",
              fixtureIndex: i,
              message: `toolCalls[${j}].arguments is not valid JSON: ${tc.arguments}; ${INVALID_ARGUMENTS_HINT}`,
            });
          }
        }
        validateWebSearches(response, i, results);
        validateToolSearches(response, i, results, true);
      }

      // Error response checks
      if (isErrorResponse(response)) {
        if (!response.error.message) {
          results.push({
            severity: "error",
            fixtureIndex: i,
            message: "error.message is empty",
          });
        }
        // Shared with `POST /__aimock/error` and `LLMock.nextRequestError`
        // (see `isInjectableStatus` above): a fixture's status lands on the same
        // `res.writeHead`, so it is accepted or rejected identically.
        if (response.status !== undefined && !isInjectableStatus(response.status)) {
          results.push({
            severity: "error",
            fixtureIndex: i,
            message: `error status ${response.status} is not a valid HTTP status code — must be ${INJECTED_STATUS_RANGE}`,
          });
        }
        // `fallthrough` gates OpenRouter `models[]` failover and is read as
        // `!== false`, so a non-boolean (`"false"`, 0, null) would silently
        // fall through — the OPPOSITE of the intended terminal behavior. Reject
        // it at load so the fail-closed half cannot quietly fail open.
        if (response.fallthrough !== undefined && typeof response.fallthrough !== "boolean") {
          results.push({
            severity: "error",
            fixtureIndex: i,
            message: `error.fallthrough must be a boolean, got ${typeof response.fallthrough}`,
          });
        }
      }

      // Embedding response checks
      if (isEmbeddingResponse(response)) {
        if (response.embedding.length === 0) {
          results.push({
            severity: "error",
            fixtureIndex: i,
            message: "embedding array is empty",
          });
        }
        for (let j = 0; j < response.embedding.length; j++) {
          if (typeof response.embedding[j] !== "number") {
            results.push({
              severity: "error",
              fixtureIndex: i,
              message: `embedding[${j}] is not a number`,
            });
            break; // one error is enough
          }
        }
        const byType: unknown = response.embeddingsByType;
        if (byType !== undefined && !isPlainObject(byType)) {
          results.push({
            severity: "error",
            fixtureIndex: i,
            message: "embeddingsByType must be an object",
          });
        } else if (byType !== undefined) {
          for (const [key, value] of Object.entries(byType)) {
            if (!(COHERE_INTEGER_EMBEDDING_TYPES as readonly string[]).includes(key)) {
              results.push({
                severity: "warning",
                fixtureIndex: i,
                message: `embeddingsByType.${key} is ignored (expected int8, uint8, binary or ubinary)`,
              });
            } else if (!Array.isArray(value) || !value.every(Number.isInteger)) {
              results.push({
                severity: "error",
                fixtureIndex: i,
                message: `embeddingsByType.${key} must be an array of integers`,
              });
            }
          }
        }
      }

      // Audio response checks — validate object-form audio
      if (isAudioResponse(response) && typeof response.audio === "object") {
        const audioObj = response.audio;
        if (typeof audioObj.b64Json !== "string" || audioObj.b64Json === "") {
          results.push({
            severity: "error",
            fixtureIndex: i,
            message: "audio.b64Json must be a non-empty string",
          });
        }
        if (audioObj.contentType !== undefined && typeof audioObj.contentType !== "string") {
          results.push({
            severity: "error",
            fixtureIndex: i,
            message: `audio.contentType must be a string, got ${typeof audioObj.contentType}`,
          });
        }
      }

      // Validate ResponseOverrides fields
      if (
        isTextResponse(response) ||
        isToolCallResponse(response) ||
        isCombinedFixtureResponse(response)
      ) {
        const r = response as ResponseOverrides;
        if (r.id !== undefined && typeof r.id !== "string") {
          results.push({
            severity: "error",
            fixtureIndex: i,
            message: `override "id" must be a string, got ${typeof r.id}`,
          });
        }
        if (r.created !== undefined && (typeof r.created !== "number" || r.created < 0)) {
          results.push({
            severity: "error",
            fixtureIndex: i,
            message: `override "created" must be a non-negative number`,
          });
        }
        if (r.model !== undefined && typeof r.model !== "string") {
          results.push({
            severity: "error",
            fixtureIndex: i,
            message: `override "model" must be a string, got ${typeof r.model}`,
          });
        }
        if (r.finishReason !== undefined && typeof r.finishReason !== "string") {
          results.push({
            severity: "error",
            fixtureIndex: i,
            message: `override "finishReason" must be a string, got ${typeof r.finishReason}`,
          });
        }
        if (r.role !== undefined && typeof r.role !== "string") {
          results.push({
            severity: "error",
            fixtureIndex: i,
            message: `override "role" must be a string, got ${typeof r.role}`,
          });
        }
        if (r.phase !== undefined && r.phase !== "commentary" && r.phase !== "final_answer") {
          results.push({
            severity: "error",
            fixtureIndex: i,
            message: 'override "phase" must be "commentary" or "final_answer"',
          });
        }
        if (r.systemFingerprint !== undefined && typeof r.systemFingerprint !== "string") {
          results.push({
            severity: "error",
            fixtureIndex: i,
            message: `override "systemFingerprint" must be a string, got ${typeof r.systemFingerprint}`,
          });
        }
        if (r.usage !== undefined) {
          if (typeof r.usage !== "object" || r.usage === null || Array.isArray(r.usage)) {
            results.push({
              severity: "error",
              fixtureIndex: i,
              message: `override "usage" must be an object`,
            });
          } else {
            // Numeric token fields must be numbers, but the OpenRouter cost
            // sub-fields carry non-numeric shapes (see ResponseOverrides.usage
            // in types.ts): cost_details / prompt_tokens_details /
            // completion_tokens_details are objects and is_byok is a boolean.
            // Validate each per its documented type so cost-scripting fixtures
            // are not rejected with a misleading "must be a number" error.
            // Known numeric inner scalars per object field (see
            // OpenRouterUsageExtras in types.ts). Validating only these keeps
            // the index-signature ([key: string]: unknown) escape hatch open
            // for forward-compat fields while still catching malformed values
            // on the documented ones — otherwise a bad inner scalar (e.g.
            // cost_details.upstream_inference_cost: "abc") passes load-time
            // validation and only blows up at replay in the canonical SDK.
            for (const key of Object.keys(r.usage)) {
              const val = (r.usage as Record<string, unknown>)[key];
              if (val === undefined) continue;
              const definition = getUsageFieldDefinition(key);
              if (definition.kind === "number-or-object" && typeof val === "number") continue;
              if (definition.kind === "object" || definition.kind === "number-or-object") {
                if (typeof val !== "object" || val === null || Array.isArray(val)) {
                  results.push({
                    severity: "error",
                    fixtureIndex: i,
                    message: `override "usage.${key}" must be ${definition.kind === "number-or-object" ? "a number or object" : "an object"}, got ${
                      Array.isArray(val) ? "array" : typeof val
                    }`,
                  });
                } else {
                  // Type-check the documented inner scalars; each is optional
                  // (required-if-present), so only validate keys that are set.
                  const inner = val as Record<string, unknown>;
                  for (const innerKey of definition.numericMembers) {
                    const innerVal = inner[innerKey];
                    if (innerVal !== undefined && typeof innerVal !== "number") {
                      results.push({
                        severity: "error",
                        fixtureIndex: i,
                        message: `override "usage.${key}.${innerKey}" must be a number, got ${typeof innerVal}`,
                      });
                    }
                  }
                }
              } else if (definition.kind === "boolean") {
                if (typeof val !== "boolean") {
                  results.push({
                    severity: "error",
                    fixtureIndex: i,
                    message: `override "usage.is_byok" must be a boolean, got ${typeof val}`,
                  });
                }
              } else if (definition.kind === "string") {
                if (typeof val !== "string") {
                  results.push({
                    severity: "error",
                    fixtureIndex: i,
                    message: `override "usage.${key}" must be a string, got ${typeof val}`,
                  });
                }
              } else if (definition.kind === "list") {
                // Gemini's per-modality lists, Converse's cacheDetails: an array
                // of objects whose documented counts are numbers and whose
                // documented labels (modality, ttl) are strings.
                if (!Array.isArray(val)) {
                  results.push({
                    severity: "error",
                    fixtureIndex: i,
                    message: `override "usage.${key}" must be an array, got ${val === null ? "null" : typeof val}`,
                  });
                } else {
                  val.forEach((entry: unknown, index: number) => {
                    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
                      results.push({
                        severity: "error",
                        fixtureIndex: i,
                        message: `override "usage.${key}[${index}]" must be an object`,
                      });
                      return;
                    }
                    const members = entry as Record<string, unknown>;
                    for (const member of definition.numericMembers) {
                      if (members[member] !== undefined && typeof members[member] !== "number") {
                        results.push({
                          severity: "error",
                          fixtureIndex: i,
                          message: `override "usage.${key}[${index}].${member}" must be a number, got ${typeof members[member]}`,
                        });
                      }
                    }
                    for (const member of definition.stringMembers) {
                      if (members[member] !== undefined && typeof members[member] !== "string") {
                        results.push({
                          severity: "error",
                          fixtureIndex: i,
                          message: `override "usage.${key}[${index}].${member}" must be a string, got ${typeof members[member]}`,
                        });
                      }
                    }
                  });
                }
              } else if (typeof val !== "number") {
                results.push({
                  severity: "error",
                  fixtureIndex: i,
                  message: `override "usage.${key}" must be a number, got ${typeof val}`,
                });
              }
            }
          }
        }
      }
    } // end: skip response-shape validation for function responses

    // Numeric sanity checks
    if (f.latency !== undefined && f.latency < 0) {
      results.push({
        severity: "error",
        fixtureIndex: i,
        message: "latency must be >= 0",
      });
    }
    if (f.chunkSize !== undefined && f.chunkSize < 1) {
      results.push({
        severity: "error",
        fixtureIndex: i,
        message: "chunkSize must be >= 1",
      });
    }
    if (f.truncateAfterChunks !== undefined && f.truncateAfterChunks < 1) {
      results.push({
        severity: "error",
        fixtureIndex: i,
        message: "truncateAfterChunks must be >= 1",
      });
    }
    if (f.disconnectAfterMs !== undefined && f.disconnectAfterMs < 0) {
      results.push({
        severity: "error",
        fixtureIndex: i,
        message: "disconnectAfterMs must be >= 0",
      });
    }
    if (
      f.interruptWith !== undefined &&
      f.interruptWith !== "close" &&
      f.interruptWith !== "reset"
    ) {
      results.push({
        severity: "error",
        fixtureIndex: i,
        message: `interruptWith must be "close" or "reset"`,
      });
    }
    if (
      f.toolCallChunks !== undefined &&
      !["split", "atomic", "batched", "interleaved"].includes(f.toolCallChunks)
    ) {
      results.push({
        severity: "error",
        fixtureIndex: i,
        message: `toolCallChunks must be "split", "atomic", "batched" or "interleaved"`,
      });
    }
    // Stream hold: the shared validator, then the truncation interaction (5.3).
    if (f.hold !== undefined) {
      const holdIssues = validateHold(f.hold, "hold");
      for (const issue of holdIssues) {
        results.push({ severity: issue.severity, fixtureIndex: i, message: issue.message });
      }
      if (
        !holdIssues.some((issue) => issue.severity === "error") &&
        f.truncateAfterChunks !== undefined &&
        f.truncateAfterChunks <= f.hold.afterFrames
      ) {
        results.push({
          severity: "warning",
          fixtureIndex: i,
          message: `truncateAfterChunks (${f.truncateAfterChunks}) <= hold.afterFrames (${f.hold.afterFrames}): the stream is truncated before it is held`,
        });
      }
      for (const message of holdStreamIssues(f)) {
        results.push({ severity: "error", fixtureIndex: i, message });
      }
    }
    // The non-streaming timing opt-ins are read as `=== true`, so a non-boolean
    // from JSON (`"true"`, 1) silently does nothing. Warn, but do not reject:
    // the loader passes the value through and rejecting it would be breaking.
    for (const flag of ["nonStreamingTiming", "nonStreamingTimingAllProviders"] as const) {
      const value: unknown = f[flag];
      if (value !== undefined && typeof value !== "boolean") {
        results.push({
          severity: "warning",
          fixtureIndex: i,
          message: `${flag} must be a boolean, got ${typeof value} — the opt-in is ignored`,
        });
      }
    }
    if (f.streamingProfile !== undefined) {
      const sp = f.streamingProfile;
      if (sp.ttft !== undefined && sp.ttft < 0) {
        results.push({
          severity: "error",
          fixtureIndex: i,
          message: "streamingProfile.ttft must be >= 0",
        });
      }
      if (sp.tps !== undefined && sp.tps <= 0) {
        results.push({
          severity: "error",
          fixtureIndex: i,
          message: "streamingProfile.tps must be > 0",
        });
      }
      if (sp.jitter !== undefined && (sp.jitter < 0 || sp.jitter > 1)) {
        results.push({
          severity: "error",
          fixtureIndex: i,
          message: "streamingProfile.jitter must be between 0 and 1",
        });
      }
    }
    // `chaos` must be a plain object before its fields are read. `null` threw
    // a TypeError here, so no such fixture ever validated: it is an error. An
    // array or a primitive validated clean and is ignored at request time, so
    // it stays loadable: a warning, like a rejected `chaos.seed`.
    const chaosValue: unknown = f.chaos;
    const chaosIsObject =
      typeof chaosValue === "object" && chaosValue !== null && !Array.isArray(chaosValue);
    if (chaosValue !== undefined && !chaosIsObject) {
      results.push({
        severity: chaosValue === null ? "error" : "warning",
        fixtureIndex: i,
        message:
          chaosValue === null
            ? "chaos must be an object"
            : "chaos must be an object; it is ignored",
      });
    }
    if (chaosIsObject) {
      // EVERY chaos field is routed through the ONE chaos table, so a fixture
      // cannot accept a value the CLI, the header and the runtime reject. The
      // hand-rolled `< 0 || > 1` checks this replaces let `NaN`, `-0` and a
      // numeric string (`dropRate: "0.5"`) validate clean, and `latencyMs: 1.5`
      // through; the runtime then rejected the fixture value on every request.
      // A fixture is typed data, like the control API's JSON body: the field
      // must be a number. A numeric STRING is a type error here, not a wire
      // spelling to be parsed — the header API is the surface that takes text.
      const ch = f.chaos as Record<string, unknown>;
      for (const field of CHAOS_FIELD_NAMES) {
        const value = ch[field];
        if (value === undefined) continue;
        const accepted = typeof value === "number" ? parseChaosField(field, value) : undefined;
        if (accepted === undefined) {
          const shape = CHAOS_FIELDS[field].integer ? "a whole number of ms" : "a number";
          results.push({
            severity: "error",
            fixtureIndex: i,
            message: `chaos.${field} must be ${shape} between 0 and ${CHAOS_FIELDS[field].max}`,
          });
        }
      }
      // A warning, not an error: `seed` was ignored before it existed, so a
      // fixture that already carried a bad one must keep loading. At request
      // time a rejected seed is skipped like any rejected chaos value.
      if (ch.seed !== undefined && normalizeChaosSeed(ch.seed) === undefined) {
        results.push({
          severity: "warning",
          fixtureIndex: i,
          message: `chaos.seed must be a finite number or 1-${MAX_CHAOS_SEED_LENGTH} visible ASCII characters without spaces or commas; it is ignored`,
        });
      }
    }

    // Match field type checks
    if (f.match.turnIndex !== undefined) {
      if (
        typeof f.match.turnIndex !== "number" ||
        f.match.turnIndex < 0 ||
        !Number.isInteger(f.match.turnIndex)
      ) {
        results.push({
          severity: "error",
          fixtureIndex: i,
          message: "match.turnIndex must be a non-negative integer",
        });
      }
    }
    if (f.match.sequenceIndex !== undefined) {
      if (
        typeof f.match.sequenceIndex !== "number" ||
        f.match.sequenceIndex < 0 ||
        !Number.isInteger(f.match.sequenceIndex)
      ) {
        results.push({
          severity: "error",
          fixtureIndex: i,
          message: "match.sequenceIndex must be a non-negative integer",
        });
      }
    }
    if (f.match.hasToolResult !== undefined && typeof f.match.hasToolResult !== "boolean") {
      results.push({
        severity: "error",
        fixtureIndex: i,
        message: `match.hasToolResult must be a boolean, got ${typeof f.match.hasToolResult}`,
      });
    }
    if (f.match.requestHash !== undefined) {
      if (typeof f.match.requestHash !== "string" || f.match.requestHash.length === 0) {
        results.push({
          severity: "error",
          fixtureIndex: i,
          message: "match.requestHash must be a non-empty string",
        });
      }
    }
    if (f.match.toolResultContains !== undefined) {
      if (typeof f.match.toolResultContains !== "string") {
        results.push({
          severity: "error",
          fixtureIndex: i,
          message: `match.toolResultContains must be a string, got ${typeof f.match.toolResultContains}`,
        });
      } else if (f.match.toolResultContains.length === 0) {
        // An empty substring is always contained, so the gate would silently
        // act as "last message is any tool result" — reject it as an authoring
        // mistake rather than let it shadow later fixtures.
        results.push({
          severity: "error",
          fixtureIndex: i,
          message: "match.toolResultContains must be a non-empty string",
        });
      }
    }
    if (f.match.toolNamespace !== undefined) {
      if (typeof f.match.toolNamespace !== "string") {
        results.push({
          severity: "error",
          fixtureIndex: i,
          message: `match.toolNamespace must be a string, got ${typeof f.match.toolNamespace}`,
        });
      } else if (f.match.toolNamespace.length === 0) {
        // OpenAI's spec gives a namespace tool a non-empty name
        // (openai/openai-openapi openapi.yaml 2.3.0, NamespaceToolParam: `name`
        // has `minLength: 1`), and aimock drops a namespace tool named "", so
        // this value never matches. Reject it as an authoring mistake.
        results.push({
          severity: "error",
          fixtureIndex: i,
          message: "match.toolNamespace must be a non-empty string",
        });
      }
    }
    if (
      typeof f.match.toolNamespace === "string" &&
      f.match.toolNamespace !== "" &&
      f.match.endpoint !== undefined &&
      f.match.endpoint !== "chat"
    ) {
      // Only the OpenAI Responses adapter attaches tool namespaces. Its
      // requests carry endpoint "chat", which every chat-style adapter shares,
      // so any other endpoint never sees a namespace.
      results.push({
        severity: "warning",
        fixtureIndex: i,
        message: `match.toolNamespace never matches with endpoint ${JSON.stringify(f.match.endpoint)} — only OpenAI Responses requests (endpoint "chat") carry tool namespaces`,
      });
    }
    const customCallPath =
      f.match.endpoint !== undefined && f.match.endpoint !== "chat"
        ? firstCustomToolCallPath(f.response)
        : undefined;
    if (customCallPath !== undefined) {
      // No non-"chat" endpoint can carry a custom tool call, but the failure
      // differs per wire, so the text names no status or error code.
      results.push({
        severity: "warning",
        fixtureIndex: i,
        message: `${customCallPath} is a custom tool call, which only OpenAI Responses requests (endpoint "chat") can carry — endpoint ${JSON.stringify(f.match.endpoint)} never serves it, so a request that matches this fixture gets an error instead`,
      });
    }
    if (f.match.systemMessage !== undefined) {
      const sm = f.match.systemMessage;
      if (typeof sm === "string") {
        // ok
      } else if (Array.isArray(sm)) {
        if (sm.length === 0) {
          results.push({
            severity: "error",
            fixtureIndex: i,
            message: `match.systemMessage array must contain at least one substring`,
          });
        } else {
          for (let j = 0; j < sm.length; j++) {
            if (typeof sm[j] !== "string") {
              results.push({
                severity: "error",
                fixtureIndex: i,
                message: `match.systemMessage[${j}] must be a string, got ${typeof sm[j]}`,
              });
            }
          }
        }
      } else {
        results.push({
          severity: "error",
          fixtureIndex: i,
          message: `match.systemMessage must be a string or string[], got ${typeof sm}`,
        });
      }
    }
    if (f.match.context !== undefined && typeof f.match.context !== "string") {
      results.push({
        severity: "error",
        fixtureIndex: i,
        message: `match.context must be a string, got ${typeof f.match.context}`,
      });
    }
    for (const message of catalogFixtureIssues(f)) {
      results.push({ severity: "error", fixtureIndex: i, message });
    }

    // --- Warning checks ---

    // Duplicate userMessage shadowing — two fixtures are only genuine
    // duplicates when they would match the SAME requests, so the dedup key must
    // include EVERY match discriminator the router (matchFixtureDiagnostic in
    // router.ts) actually gates on: userMessage, systemMessage, inputText,
    // toolCallId, toolResultContains, toolName, model, responseFormat, endpoint,
    // context, embeddingRequest, sequenceIndex, turnIndex, and hasToolResult. Omitting any of these
    // (the old key only carried turnIndex/hasToolResult/toolResultContains/
    // sequenceIndex/context) flags two legitimately-distinct fixtures — e.g. two
    // that differ ONLY in toolCallId or model — as false duplicates.
    //
    // `predicate` is a function and cannot be compared for equivalence, so it is
    // never folded into a shared key: a fixture carrying a predicate is treated
    // as unconditionally distinct (keyed by its own index) so it neither shadows
    // nor is shadowed by another fixture on the userMessage axis.
    //
    // Values are serialised kind-aware so RegExp / string[] matchers do not
    // collide (a template literal would coerce a RegExp to its source and an
    // array via join, losing the distinction) — mirroring describeMatch in
    // router.ts.
    const um = f.match.userMessage;
    if (typeof um === "string" && um) {
      const m = f.match;
      const dedupKey =
        m.predicate !== undefined
          ? `predicate:${i}`
          : [
              serializeMatcher(m.userMessage),
              serializeMatcher(m.systemMessage),
              serializeMatcher(m.inputText),
              m.toolCallId,
              m.toolResultContains,
              m.toolName,
              serializeMatcher(m.model),
              m.responseFormat,
              m.endpoint,
              m.context,
              m.sequenceIndex,
              m.turnIndex,
              m.hasToolResult,
              // Appended only when set, so every key without it is unchanged.
              ...(m.toolNamespace !== undefined ? [`toolNamespace=${m.toolNamespace}`] : []),
              ...(m.embeddingRequest !== undefined ? [JSON.stringify(m.embeddingRequest)] : []),
              ...(m.requestHash !== undefined ? [`requestHash=${m.requestHash}`] : []),
            ]
              .map((v) => (v === undefined ? "" : String(v)))
              .join("|");
      const prev = seenUserMessages.get(dedupKey);
      if (prev !== undefined) {
        const ref: ValidationRef = {
          rule: "duplicate-user-message",
          userMessage: um,
          shadows: prev,
        };
        results.push({
          severity: "warning",
          fixtureIndex: i,
          message: renderValidationRef(ref, String),
          ref,
        });
      } else {
        seenUserMessages.set(dedupKey, i);
      }
    }

    // Catch-all not in last position
    const match = f.match;
    const hasDiscriminator =
      match.endpoint !== undefined ||
      match.context !== undefined ||
      match.userMessage !== undefined ||
      match.systemMessage !== undefined ||
      match.inputText !== undefined ||
      match.embeddingRequest !== undefined ||
      match.responseFormat !== undefined ||
      match.toolCallId !== undefined ||
      match.toolResultContains !== undefined ||
      match.toolName !== undefined ||
      match.toolNamespace !== undefined ||
      match.model !== undefined ||
      match.predicate !== undefined ||
      match.turnIndex !== undefined ||
      match.sequenceIndex !== undefined ||
      match.hasToolResult !== undefined ||
      match.requestHash !== undefined;

    if (!hasDiscriminator && i < fixtures.length - 1) {
      const ref: ValidationRef = {
        rule: "catch-all-not-last",
        shadowsFrom: i + 1,
        shadowsThrough: fixtures.length - 1,
      };
      results.push({
        severity: "warning",
        fixtureIndex: i,
        message: renderValidationRef(ref, String),
        ref,
      });
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// FixtureLoadError — the error type for fail-loud fixture-load cases
// ---------------------------------------------------------------------------

/**
 * The `rule` values owned by MCP fakes (prefix `mcp-fakes/`). The
 * bad-block letters: (a) no scope, (b)
 * malformed scope, (c) shared + deny, (d) bad call entry, (e) duplicate tool,
 * (f) entry-id or block-id collision, (g) bad block/tool shape, (h) unknown
 * key on a block, tool or call entry, (i) mcpFakes, or one of its blocks, has
 * the wrong JSON type, mcpFakes holds no blocks, or an add has an invalid
 * origin or source item, (j) anyArgs not `true`.
 */
export const MCP_FAKES_LOAD_RULES = [
  "mcp-fakes/bad-block:a",
  "mcp-fakes/bad-block:b",
  "mcp-fakes/bad-block:c",
  "mcp-fakes/bad-block:d",
  "mcp-fakes/bad-block:e",
  "mcp-fakes/bad-block:f",
  "mcp-fakes/bad-block:g",
  "mcp-fakes/bad-block:h",
  "mcp-fakes/bad-block:i",
  "mcp-fakes/bad-block:j",
  "mcp-fakes/mount-conflict",
  "mcp-fakes/loader-cannot-carry-fakes",
  "mcp-fakes/watch-reload-changed",
] as const;

export type McpFakesLoadRule = (typeof MCP_FAKES_LOAD_RULES)[number];

/**
 * Every known `FixtureLoadError` rule, by prefix. A feature that throws
 * `FixtureLoadError` adds its own prefix here, with its rule values as a
 * union of string literals; a module can add one by declaration merging.
 */
export interface FixtureLoadRuleRegistry {
  "mcp-fakes": McpFakesLoadRule;
}

/**
 * A known `FixtureLoadError` rule, namespaced `<prefix>/<name>`. Each
 * registered value must start with its own prefix and `/` (any other value
 * drops out of the union), so a misspelled or unregistered rule fails to
 * compile.
 */
export type FixtureLoadRule = {
  [P in keyof FixtureLoadRuleRegistry]: FixtureLoadRuleRegistry[P] & `${P}/${string}`;
}[keyof FixtureLoadRuleRegistry];

export interface FixtureLoadErrorInit {
  /** Namespaced `<prefix>/<name>`, one of {@link FixtureLoadRuleRegistry}. */
  rule: FixtureLoadRule;
  /** Source of the offending input (path, URL, `control-api#<n>`, `code#<n>`), or null. */
  file: string | null;
  /** `<source><load>[<block>]` of the offending block; omit or null when not tied to a block. */
  blockId?: string | null;
  /**
   * Entry id when one entry caused it (bad-block cases d, f, j, and h on a
   * call entry); omit or null otherwise.
   */
  entryId?: string | null;
  /**
   * The offending key or value, in words: text, or a `Message` from the
   * message builder (message-text.ts), whose user parts are quoted and cut
   * once. Cut to `MCP_FAKES_ECHO_LIMIT` chars in the message (see `capPart`).
   */
  detail: string | Message;
}

export interface FixtureLoadErrorJSON {
  /** `"FixtureLoadError"`, or a subclass's own name (e.g. `"McpFakesAddError"`). */
  name: string;
  rule: string;
  file: string | null;
  blockId?: string | null;
  entryId?: string | null;
  message: string;
}

/**
 * `text` with every run of line breaks, and the spaces around it, folded to
 * one space: CR, LF, VT, FF, NEL, and the Unicode line and paragraph
 * separators.
 */
function oneLine(text: string): string {
  return text.replace(/\s*[\r\n\v\f\u0085\u2028\u2029]+\s*/g, " ");
}

/**
 * The `detail` as a `FixtureLoadError` message adds it: built in a budget of
 * its own, cut to at most `MCP_FAKES_ECHO_LIMIT` chars in all, with each of
 * its user parts cut once. A text detail is folded onto one line, gets the
 * escaping of every JSON text part (`jsonText`: each control char left, C0,
 * DEL or C1, and the line and paragraph separators as `\uXXXX`) and is cut
 * as JSON text (it is
 * made of fixed text, paths and quoted values, where a backslash only starts
 * a JSON escape; a stray one only moves the cut back a few chars).
 */
function capPart(detail: string | Message): Message {
  const message = typeof detail === "string" ? msg`${jsonText(oneLine(detail))}` : detail;
  return within(MCP_FAKES_ECHO_LIMIT, message);
}

/**
 * One `file`, `blockId` or `entryId` as the message names it: JSON-quoted
 * (control chars escaped, so a name can neither break the line nor pose as
 * the message layout), and cut once to `MCP_FAKES_ECHO_LIMIT` chars at most.
 * An empty string is `""`, so the message names every part `toJSON()` keeps.
 */
function namePart(text: string): Message {
  return msg`${quote(text)}`;
}

/**
 * The message of a `FixtureLoadError` or `MisbehaviorConfigError`: the
 * `file`, every non-null `blockId` and `entryId`, then `[rule] detail`.
 */
function loadErrorMessage(init: {
  rule: string;
  file: string | null;
  blockId?: string | null;
  entryId?: string | null;
  detail: string | Message;
}): string {
  const file = init.file === null ? msg`<no file>` : namePart(init.file);
  const block = init.blockId == null ? msg`` : msg`, block ${namePart(init.blockId)}`;
  const entry = init.entryId == null ? msg`` : msg`, entry ${namePart(init.entryId)}`;
  return oneLine(
    build(msg`${file}${block}${entry}: [${fixed(init.rule)}] ${capPart(init.detail)}`),
  );
}

/**
 * Thrown for a fixture-load case aimock cannot honor (fail-loud rule). Only
 * MCP fakes use it (misbehavior throws its own `MisbehaviorConfigError`);
 * other fixture-loader paths log warnings.
 * `blockId` and `entryId` are own properties only when supplied, so
 * `toJSON()` (the control API's HTTP 400 `details`) omits them otherwise.
 * The message names `file` and every non-null `blockId` and `entryId`, an
 * empty string as `""`, so it agrees with `toJSON()`. `options.cause` (the
 * standard `ErrorOptions`) keeps the underlying error, such as a JSON parse
 * failure; `toJSON()` leaves it out.
 */
export class FixtureLoadError extends Error {
  /** Typed `string` so a subclass can set its own name. */
  override readonly name: string = "FixtureLoadError";
  readonly rule: FixtureLoadRule;
  readonly file: string | null;
  declare readonly blockId?: string | null;
  declare readonly entryId?: string | null;

  constructor(init: FixtureLoadErrorInit, options?: ErrorOptions) {
    super(loadErrorMessage(init), options);
    this.rule = init.rule;
    this.file = init.file;
    if (init.blockId !== undefined) {
      Object.defineProperty(this, "blockId", {
        value: init.blockId,
        enumerable: true,
        writable: false,
      });
    }
    if (init.entryId !== undefined) {
      Object.defineProperty(this, "entryId", {
        value: init.entryId,
        enumerable: true,
        writable: false,
      });
    }
  }

  toJSON(): FixtureLoadErrorJSON {
    const json: FixtureLoadErrorJSON = {
      name: this.name,
      rule: this.rule,
      file: this.file,
      message: this.message,
    };
    if (this.blockId !== undefined) json.blockId = this.blockId;
    if (this.entryId !== undefined) json.entryId = this.entryId;
    return json;
  }
}

// ---------------------------------------------------------------------------
// Misbehavior in fixtures: recognized only when misbehavior is enabled
// ---------------------------------------------------------------------------

export interface MisbehaviorConfigErrorJSON {
  /** `"MisbehaviorConfigError"`. */
  name: string;
  rule: string;
  file: string | null;
  message: string;
}

/**
 * Thrown for an invalid fixture `misbehavior` key, or one that cannot apply
 * to its fixture, on a server with misbehavior enabled (`enableMisbehavior:
 * true`, CLI `--misbehavior`). Without that opt-in the key is unused data
 * and nothing throws. The message has the `FixtureLoadError` layout:
 * `"<file>": [<rule>] <detail>`.
 */
export class MisbehaviorConfigError extends Error {
  override readonly name: string = "MisbehaviorConfigError";
  readonly rule: MisbehaviorRule;
  readonly file: string | null;

  constructor(init: { rule: MisbehaviorRule; file: string | null; detail: string }) {
    super(loadErrorMessage(init));
    this.rule = init.rule;
    this.file = init.file;
  }

  toJSON(): MisbehaviorConfigErrorJSON {
    return { name: this.name, rule: this.rule, file: this.file, message: this.message };
  }
}

/** A fixture entry's `misbehavior` value, held until misbehavior is enabled. */
interface HeldMisbehavior {
  value: unknown;
  /** Path for messages, e.g. `fixtures[2].misbehavior`. */
  path: string;
  file: string | null;
}

const heldFixtureMisbehavior = new WeakMap<Fixture, HeldMisbehavior>();
const responsesToolsExtendedFixtures = new WeakSet<Fixture>();

/** The keys a loaded fixture holds until a server with responsesTools "extended" reads them. */
interface HeldResponsesTools {
  /** `match.toolNamespace` as written, when the entry set it. */
  toolNamespace?: unknown;
  /** Whether the response carries `customToolCalls` / `responsesBlocks` to normalize. */
  normalize: boolean;
}

const heldResponsesTools = new WeakMap<Fixture, HeldResponsesTools>();

/**
 * @internal Mark a fixture for a server with `responsesTools: "extended"`,
 * where that server made the fixture itself (its own load, `--validate`, the
 * control API): the held `match.toolNamespace` is applied and
 * `customToolCalls` / `responsesBlocks` are normalized in place, and
 * `validateFixtures` checks those keys. Idempotent. A fixture the caller
 * passed in is never marked: an extended server reads it through
 * {@link responsesToolsExtendedView}, so another server sharing it still sees
 * it as 1.44.0 loaded it.
 */
export function markFixtureResponsesToolsExtended(fixture: Fixture): void {
  responsesToolsExtendedFixtures.add(fixture);
  const held = heldResponsesTools.get(fixture);
  if (held === undefined) return;
  heldResponsesTools.delete(fixture);
  if (held.toolNamespace !== undefined) {
    fixture.match = withHeldToolNamespace(fixture.match, held.toolNamespace);
  }
  if (held.normalize) {
    normalizeResponsesToolsKeys(fixture.response as unknown as Record<string, unknown>);
  }
}

/**
 * `match` with `toolNamespace` after `toolName`, in the same key order the
 * listing and journal have always shown in extended mode.
 */
function withHeldToolNamespace(match: FixtureMatch, toolNamespace: unknown): FixtureMatch {
  const rebuilt: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(match)) {
    rebuilt[key] = value;
    if (key === "toolName") rebuilt.toolNamespace = toolNamespace;
  }
  if (!("toolNamespace" in rebuilt)) rebuilt.toolNamespace = toolNamespace;
  return rebuilt as FixtureMatch;
}

/**
 * The extended view of one held fixture. `match` and `response` record the
 * fixture's values the view was built from, so it is rebuilt only when the
 * fixture's own `match` or `response` is replaced.
 */
interface ExtendedView {
  view: Fixture;
  match?: FixtureMatch;
  viewMatch?: FixtureMatch;
  response?: Fixture["response"];
  viewResponse?: Fixture["response"];
}

const extendedViews = new WeakMap<Fixture, ExtendedView>();
/** Each extended view's fixture, so identity bookkeeping can name the caller's object. */
const extendedViewSources = new WeakMap<Fixture, Fixture>();

/**
 * @internal The fixture an extended view was made from
 * ({@link responsesToolsExtendedView}); any other fixture is itself. An
 * extended server counts and journals the caller's fixture, not its view, so
 * the identity APIs (`getFixtureMatchCount`, `findByFixture`, the count-map
 * keys, `JournalEntry.response.fixture`) take the object the caller passed in.
 */
export function responsesToolsViewSource(fixture: Fixture): Fixture {
  return extendedViewSources.get(fixture) ?? fixture;
}

/**
 * @internal The fixture as a server with `responsesTools: "extended"` reads
 * it. A fixture with held keys gets a separate object, one per fixture, with
 * `match.toolNamespace` applied and `customToolCalls` / `responsesBlocks`
 * normalized, as {@link markFixtureResponsesToolsExtended} would leave it.
 * The fixture itself is not changed, so a legacy server that shares it is
 * unaffected. Every other property is read from the fixture on each call.
 * A fixture with nothing held is returned as it is.
 */
export function responsesToolsExtendedView(fixture: Fixture): Fixture {
  const held = heldResponsesTools.get(fixture);
  if (held === undefined) return fixture;
  let cached = extendedViews.get(fixture);
  if (cached === undefined) {
    cached = { view: {} as Fixture };
    responsesToolsExtendedFixtures.add(cached.view);
    extendedViewSources.set(cached.view, fixture);
    extendedViews.set(fixture, cached);
  }
  if (cached.viewMatch === undefined || cached.match !== fixture.match) {
    cached.match = fixture.match;
    cached.viewMatch =
      held.toolNamespace !== undefined
        ? withHeldToolNamespace(fixture.match, held.toolNamespace)
        : fixture.match;
  }
  if (!("viewResponse" in cached) || cached.response !== fixture.response) {
    cached.response = fixture.response;
    let viewResponse = fixture.response;
    if (held.normalize && typeof viewResponse === "object" && viewResponse !== null) {
      const copy = { ...(viewResponse as unknown as Record<string, unknown>) };
      normalizeResponsesToolsKeys(copy);
      viewResponse = copy as unknown as FixtureResponse;
    }
    cached.viewResponse = viewResponse;
  }
  const view = cached.view as unknown as Record<string, unknown>;
  const source = fixture as unknown as Record<string, unknown>;
  for (const key of Object.keys(view)) if (!(key in source)) delete view[key];
  for (const key of Object.keys(source)) {
    view[key] =
      key === "match" ? cached.viewMatch : key === "response" ? cached.viewResponse : source[key];
  }
  copyFixtureMisbehaviorPosition(fixture, cached.view);
  return cached.view;
}

/**
 * The fixture as 1.44.0 saw it: without `match.toolNamespace`,
 * `customToolCalls` and `responsesBlocks`. Returns the same object when none
 * is set; factory responses are left as they are.
 */
function withoutResponsesToolsKeys(fixture: Fixture): Fixture {
  let match = fixture.match;
  if ("toolNamespace" in match) {
    const copy = { ...match };
    delete copy.toolNamespace;
    match = copy;
  }
  let response = fixture.response;
  if (
    typeof response !== "function" &&
    response !== null &&
    typeof response === "object" &&
    ("customToolCalls" in response || "responsesBlocks" in response)
  ) {
    const copy = { ...(response as unknown as Record<string, unknown>) };
    delete copy.customToolCalls;
    delete copy.responsesBlocks;
    response = copy as unknown as FixtureResponse;
  }
  if (match === fixture.match && response === fixture.response) return fixture;
  return { ...fixture, match, response };
}
const misbehaviorEnabledFixtures = new WeakSet<Fixture>();

/**
 * @internal Recognize the `misbehavior` key a loaded fixture entry carried,
 * for a server with misbehavior enabled: parse it onto the fixture (in place;
 * the loader made the object) and check it applies, or throw
 * `MisbehaviorConfigError`. A fixture with no held key is left unchanged.
 */
export function enableHeldFixtureMisbehavior(fixture: Fixture): void {
  const held = heldFixtureMisbehavior.get(fixture);
  if (held === undefined) return;
  // A raw fixture's own misbehavior is a fixture error, named as such
  // (checkRawResponse reports the same at load and at serve time).
  if (typeof fixture.response !== "function" && isRawResponse(fixture.response)) {
    throw new MisbehaviorConfigError({
      rule: "misbehavior/not-applicable",
      file: held.file,
      detail: `${held.path}: misbehavior does not apply to raw fixtures`,
    });
  }
  const parsed = parseMisbehavior(held.value, held.path);
  if (parsed.ok) fixture.misbehavior = parsed.config;
  const issue = parsed.ok ? validateFixtureMisbehavior(fixture, held.path) : parsed.issue;
  if (issue) {
    throw new MisbehaviorConfigError({ rule: issue.rule, file: held.file, detail: issue.message });
  }
  heldFixtureMisbehavior.delete(fixture);
  misbehaviorEnabledFixtures.add(fixture);
}

/**
 * @internal The facts about a raw fixture that {@link checkRawResponse} checks
 * beyond `raw` itself, for `served`, the response as this server reads it.
 * Load validation and serve time both use it, so they agree:
 *
 * - `otherResponseKeys`: top-level keys of the fixture's response as written
 *   that `served` lacks. Only `customToolCalls` / `responsesBlocks` are ever
 *   dropped (on a legacy server), and a fixture that writes either next to
 *   `raw` is not a raw fixture to the router.
 * - `fixtureMisbehavior`: the fixture sets its own `misbehavior`, recognized
 *   or still held.
 */
export function rawFixtureContext(fixture: Fixture, served: RawResponse): RawCheckContext {
  const source = responsesToolsViewSource(fixture);
  const written = fixture.response;
  return {
    otherResponseKeys:
      typeof written === "function" ? [] : Object.keys(written).filter((key) => !(key in served)),
    fixtureMisbehavior: fixture.misbehavior !== undefined || heldFixtureMisbehavior.has(source),
  };
}

/**
 * @internal Mark a fixture whose `misbehavior` a server with misbehavior
 * enabled has recognized, so `validateFixtures` checks it.
 */
export function markFixtureMisbehaviorEnabled(fixture: Fixture): void {
  misbehaviorEnabledFixtures.add(fixture);
}
