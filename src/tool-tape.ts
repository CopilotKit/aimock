/**
 * Tool tapes: record what an in-process tool answered and replay it in call
 * order, so an agent test that replays its model answers from fixtures can
 * replay its tool answers too (a shell running the model's commands, the file
 * system, an SDK reached inside the process: anything with no network hop for
 * aimock to sit on; a tool reached over MCP is recorded by MCP recording).
 *
 * The shape follows durable-execution engines (Temporal, AWS durable
 * functions, DBOS) and agent run journals: a named step, its input and its
 * recorded result, kept in ONE sequence per run. A call takes its place in
 * the sequence when it starts, so calls started together line up however they
 * finish. Replay never runs the tool: it returns the recorded result for that
 * place, and fails loudly, naming the recorded and the actual call, when the
 * tool or its input differs or the tape runs out.
 *
 * A tape is a JSON file beside the model fixtures of the same test id:
 * `<fixturePath>/<test-id-slug>/tool-tape.json`, or
 * `<fixturePath>/tool-tape.json` for the default test id. It carries an empty
 * `fixtures` array so every fixture loader (this release's and older ones)
 * reads the directory as before.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { DEFAULT_TEST_ID } from "./constants.js";
import { slugifyTestId } from "./helpers.js";
import { sanitizeRecording } from "./record-sanitize.js";

/** `"record"` runs the real tool and saves its answer; `"replay"` never runs it. */
export type ToolTapeMode = "record" | "replay";

export interface ToolTapeOptions<I = unknown> {
  /**
   * Default for `tapeTool`: `"replay"`. Default for `LLMock.tapeTool`:
   * `"record"` while recording is enabled (and not proxy-only), else `"replay"`.
   */
  mode?: ToolTapeMode;
  /**
   * The directory the model fixtures are recorded to. Default: the LLMock's
   * `record.fixturePath`, else `"./fixtures/recorded"` (the recorder's default).
   */
  fixturePath?: string;
  /** The test the run belongs to, as sent in `X-Test-Id`. Default: the default test id. */
  testId?: string;
  /**
   * Make the input stable before it is saved and before it is compared (drop a
   * timestamp, a temp path). Applied in both modes, so the tape and the lookup agree.
   */
  normalize?: (input: I) => unknown;
  /** Values replaced by `[REDACTED]` wherever they appear in a saved input, output or error. */
  secretValues?: readonly string[];
}

/** One recorded call. `input` is the tool's first argument, after `normalize`. */
export interface ToolTapeEntry {
  tool: string;
  input?: unknown;
  output?: unknown;
  error?: { name: string; message: string };
}

/** The tape file's content. */
export interface ToolTapeFile {
  /** Always empty: lets every fixture loader read a tape as a fixture file with no fixtures. */
  fixtures: [];
  toolTape: ToolTapeEntry[];
  _warnings?: string[];
}

/** Why a replay failed: the call differs, the tape ran out, or there is no tape. */
export type ToolTapeMismatchReason = "mismatch" | "exhausted" | "missing";

/** Thrown in replay when a call does not match the tape. Every later call of that run throws it too. */
export class ToolTapeMismatchError extends Error {
  readonly reason: ToolTapeMismatchReason;
  readonly file: string;
  /** 1-based place of the call in the run's sequence. */
  readonly call: number;
  readonly expected: { tool: string; input: unknown } | null;
  readonly actual: { tool: string; input: unknown };

  constructor(fields: {
    reason: ToolTapeMismatchReason;
    file: string;
    call: number;
    expected: { tool: string; input: unknown } | null;
    actual: { tool: string; input: unknown };
    recorded?: number;
  }) {
    const actual = describeCall(fields.actual);
    const detail =
      fields.reason === "missing"
        ? `no tool tape at ${fields.file}; record it first (enable recording, or mode "record")`
        : fields.reason === "exhausted"
          ? `${fields.file}: call ${fields.call} ${actual} has no recorded answer; the tape holds ${fields.recorded ?? 0} call(s)`
          : `${fields.file}: call ${fields.call} expected ${describeCall(fields.expected!)} but got ${actual}`;
    super(`Tool tape ${fields.reason}: ${detail}`);
    this.name = "ToolTapeMismatchError";
    this.reason = fields.reason;
    this.file = fields.file;
    this.call = fields.call;
    this.expected = fields.expected;
    this.actual = fields.actual;
  }
}

function describeCall(call: { tool: string; input: unknown }): string {
  return `${call.tool}(${call.input === undefined ? "" : stableStringify(call.input)})`;
}

/** JSON with object keys sorted, so two equal values always print the same. */
function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(v).sort()) sorted[key] = (v as Record<string, unknown>)[key];
    return sorted;
  });
}

/** The value as it reads back from the tape: a JSON copy (`undefined` stays `undefined`). */
function toJson(value: unknown, what: string): unknown {
  if (value === undefined) return undefined;
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch (err) {
    throw new TypeError(
      `Tool tape: ${what} is not JSON-serializable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return text === undefined ? undefined : (JSON.parse(text) as unknown);
}

function errorRecord(err: unknown): { name: string; message: string } {
  if (err instanceof Error) return { name: err.name, message: err.message };
  return { name: "Error", message: typeof err === "string" ? err : stableStringify(err) };
}

/** The tape file of a test id under `fixturePath`. */
export function toolTapeFile(fixturePath: string, testId: string = DEFAULT_TEST_ID): string {
  if (testId === DEFAULT_TEST_ID) return path.join(fixturePath, "tool-tape.json");
  const slug = slugifyTestId(testId);
  if (!slug) {
    throw new TypeError(
      `Tool tape: test id ${JSON.stringify(testId)} has no file-safe characters; use another test id`,
    );
  }
  return path.join(fixturePath, slug, "tool-tape.json");
}

interface TapeRun {
  mode: ToolTapeMode;
  testId: string;
  file: string;
  /** Places handed out so far: the next call takes `next`, then increments it. */
  next: number;
  /** Record: answers by place (a slow call's place stays empty until it settles). */
  entries: (ToolTapeEntry | undefined)[];
  warnings: Set<string>;
  /** Replay: the tape as read, on first use. */
  recorded?: ToolTapeEntry[] | null;
  /** Replay: the first divergence; every later call throws it. */
  diverged?: ToolTapeMismatchError;
}

/**
 * The runs in progress, one per tape file. `LLMock` keeps its own (rewound by
 * `resetMatchCounts` and `reset`); `tapeTool` uses a module-wide one, rewound
 * by `resetToolTapes`.
 *
 * @internal
 */
export class ToolTapeRuns {
  private readonly runs = new Map<string, TapeRun>();

  open(file: string, mode: ToolTapeMode, testId: string): TapeRun {
    const key = path.resolve(file);
    let run = this.runs.get(key);
    if (run === undefined || run.mode !== mode) {
      run = { mode, testId, file, next: 0, entries: [], warnings: new Set() };
      this.runs.set(key, run);
    }
    return run;
  }

  /** Start the runs of `testId` (or every run) again from the first call. */
  reset(testId?: string): void {
    for (const [key, run] of this.runs) {
      if (testId === undefined || run.testId === testId) this.runs.delete(key);
    }
  }
}

const moduleRuns = new ToolTapeRuns();

function writeTape(run: TapeRun): void {
  const content: ToolTapeFile = {
    fixtures: [],
    toolTape: run.entries.filter((e): e is ToolTapeEntry => e !== undefined),
    ...(run.warnings.size > 0 ? { _warnings: [...run.warnings] } : {}),
  };
  fs.mkdirSync(path.dirname(run.file), { recursive: true });
  const tmp = `${run.file}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(content, null, 2) + "\n");
  fs.renameSync(tmp, run.file);
}

function readTape(file: string): ToolTapeEntry[] | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const parsed = JSON.parse(text) as Partial<ToolTapeFile>;
  if (!Array.isArray(parsed.toolTape)) {
    throw new TypeError(`Tool tape: ${file} has no "toolTape" array`);
  }
  return parsed.toolTape;
}

/** @internal The wrapper behind `tapeTool` and `LLMock.tapeTool`. */
export function wrapToolWithTape<A extends unknown[], R>(
  runs: ToolTapeRuns,
  name: string,
  fn: (...args: A) => R | Promise<R>,
  opts: ToolTapeOptions<A[0]>,
  defaults: () => { mode: ToolTapeMode; fixturePath?: string },
): (...args: A) => Promise<Awaited<R>> {
  if (typeof name !== "string" || name === "") {
    throw new TypeError("tapeTool: name must be a non-empty string");
  }
  if (typeof fn !== "function") throw new TypeError("tapeTool: fn must be a function");
  const secrets = opts.secretValues ?? [];

  /** The input or answer as it is saved (and compared): normalized, JSON, secrets redacted. */
  function saved(value: unknown, pointer: string, run: TapeRun): unknown {
    const json = toJson(value, `the ${pointer.slice(1)} of tool ${name}`);
    const { value: clean, warnings } = sanitizeRecording(json, secrets, () => false);
    for (const w of warnings) run.warnings.add(`${name} ${pointer}${w}`);
    return clean;
  }

  return async (...args: A): Promise<Awaited<R>> => {
    // Everything up to the first `await` runs when the call starts, so the
    // call's place in the sequence is taken in call-start order.
    const base = defaults();
    const mode = opts.mode ?? base.mode;
    const testId = opts.testId ?? DEFAULT_TEST_ID;
    const fixturePath = opts.fixturePath ?? base.fixturePath ?? "./fixtures/recorded";
    const run = runs.open(toolTapeFile(fixturePath, testId), mode, testId);
    const place = run.next++;
    const rawInput = opts.normalize ? opts.normalize(args[0]) : args[0];

    if (mode === "record") {
      const input = saved(rawInput, "/input", run);
      let output: unknown;
      try {
        output = saved(await fn(...args), "/output", run);
      } catch (err) {
        run.entries[place] = { tool: name, input, error: errorRecord(err) };
        writeTape(run);
        throw err;
      }
      run.entries[place] = { tool: name, input, output };
      writeTape(run);
      // The JSON copy, as replay returns it, so a test that passes recording passes replay.
      return output as Awaited<R>;
    }

    const actual = { tool: name, input: saved(rawInput, "/input", run) };
    if (run.diverged) throw run.diverged;
    if (run.recorded === undefined) run.recorded = readTape(run.file);
    const call = place + 1;
    const fail = (
      reason: ToolTapeMismatchReason,
      expected: ToolTapeEntry | null,
    ): ToolTapeMismatchError => {
      run.diverged = new ToolTapeMismatchError({
        reason,
        file: run.file,
        call,
        expected: expected && { tool: expected.tool, input: expected.input },
        actual,
        recorded: run.recorded?.length,
      });
      return run.diverged;
    };
    if (run.recorded === null) throw fail("missing", null);
    const entry = run.recorded[place];
    if (entry === undefined) throw fail("exhausted", null);
    if (entry.tool !== name || stableStringify(entry.input) !== stableStringify(actual.input)) {
      throw fail("mismatch", entry);
    }
    if (entry.error) {
      const err = new Error(entry.error.message);
      err.name = entry.error.name;
      throw err;
    }
    return toJson(entry.output, "a recorded output") as Awaited<R>;
  };
}

/**
 * Wrap an async tool so its answers are recorded to a tape and replayed from
 * it. Record: runs `fn` and saves `{ tool, input, output }` (or the error it
 * threw) in call order. Replay (the default here): never runs `fn`; returns
 * the recorded answer for the call's place in the run, and throws
 * `ToolTapeMismatchError` naming the recorded and the actual call when the
 * tool or its input differs, or when the tape runs out.
 *
 * `input` is the tool's first argument; further arguments (an SDK's call
 * options, an abort signal) are passed to `fn` when recording and ignored for
 * matching. Inputs and outputs must be JSON-serializable; both modes return
 * the JSON copy. Use `LLMock.tapeTool` to take the mode and fixture path from
 * the LLMock's recording settings.
 */
export function tapeTool<A extends unknown[], R>(
  name: string,
  fn: (...args: A) => R | Promise<R>,
  opts: ToolTapeOptions<A[0]> = {},
): (...args: A) => Promise<Awaited<R>> {
  return wrapToolWithTape(moduleRuns, name, fn, opts, () => ({ mode: "replay" }));
}

/** Start the `tapeTool` runs of `testId` (or every run) again from the first call. */
export function resetToolTapes(testId?: string): void {
  moduleRuns.reset(testId);
}
