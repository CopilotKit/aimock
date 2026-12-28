import { isTextResponse } from "../helpers.js";
import { LLMock } from "../llmock.js";
import { matchFixture } from "../router.js";
import type { LiveFixtureResponse } from "../live-types.js";
import type { ChatCompletionRequest } from "../types.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { entryToFixture, loadFixtureFile, loadFixturesFromDir } from "../fixture-loader.js";
import type {
  FixtureFileEntry,
  FixtureToolCall,
  ToolCall,
  ToolCallResponse,
  TextResponse,
  ContentWithToolCallsResponse,
} from "../types.js";

/* ------------------------------------------------------------------ *
 * vi.mock for node:fs — defaults to the real implementation so that  *
 * every test using real files keeps working.  Individual tests in    *
 * the "fs error paths" describe block override specific functions.   *
 * ------------------------------------------------------------------ */
const fsMocks = vi.hoisted(() => ({
  readFileSync: vi.fn(),
  readdirSync: vi.fn(),
  statSync: vi.fn(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: fsMocks.readFileSync.mockImplementation(actual.readFileSync),
    readdirSync: fsMocks.readdirSync.mockImplementation(actual.readdirSync),
    statSync: fsMocks.statSync.mockImplementation(actual.statSync),
  };
});

/**
 * `vi.spyOn(console, "warn")` replaces the method in place, so the only handle
 * these afterEach hooks have is `console.warn` itself. Narrow it through a type
 * guard rather than asserting across the overloaded `Console["warn"]` signature.
 */
function isRestorableSpy(fn: unknown): fn is { mockRestore: () => void } {
  return typeof fn === "function" && "mockRestore" in fn;
}

function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), "fixture-loader-test-"));
}

function writeJson(dir: string, name: string, content: unknown): string {
  const filePath = join(dir, name);
  writeFileSync(filePath, JSON.stringify(content), "utf-8");
  return filePath;
}

describe("loadFixtureFile", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    // Restore console spies that individual tests create via vi.spyOn(console, "warn").
    // We cannot use vi.restoreAllMocks() here because the top-level vi.mock("node:fs")
    // overrides would also be wiped, breaking subsequent tests.
    const warn: unknown = console.warn;
    if (isRestorableSpy(warn)) {
      warn.mockRestore();
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("loads a single fixture file with a userMessage match", () => {
    const filePath = writeJson(tmpDir, "greeting.json", {
      fixtures: [
        {
          match: { userMessage: "hello" },
          response: { content: "Hello!" },
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0].match.userMessage).toBe("hello");
    expect(fixtures[0].response).toEqual({ content: "Hello!" });
  });

  it("loads all match fields correctly", () => {
    const filePath = writeJson(tmpDir, "full-match.json", {
      fixtures: [
        {
          match: { toolCallId: "call_123", toolName: "get_weather", model: "gpt-4" },
          response: { toolCalls: [{ name: "get_weather", arguments: "{}" }] },
          latency: 200,
          chunkSize: 10,
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(fixtures).toHaveLength(1);
    const f = fixtures[0];
    expect(f.match.toolCallId).toBe("call_123");
    expect(f.match.toolName).toBe("get_weather");
    expect(f.match.model).toBe("gpt-4");
    expect(f.latency).toBe(200);
    expect(f.chunkSize).toBe(10);
  });

  it("keeps userMessage as a string (no RegExp conversion)", () => {
    const filePath = writeJson(tmpDir, "string-match.json", {
      fixtures: [
        {
          match: { userMessage: "hello world" },
          response: { content: "Hi!" },
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(typeof fixtures[0].match.userMessage).toBe("string");
    expect(fixtures[0].match.userMessage).toBe("hello world");
  });

  it("copies endpoint match field from JSON", () => {
    const filePath = writeJson(tmpDir, "endpoint.json", {
      fixtures: [
        {
          match: { inputText: "hello world", endpoint: "embedding" },
          response: { embedding: [0.1, -0.2, 0.3] },
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0].match.endpoint).toBe("embedding");
  });

  it("leaves match.endpoint undefined when not present in JSON", () => {
    const filePath = writeJson(tmpDir, "no-endpoint.json", {
      fixtures: [
        {
          match: { userMessage: "hello" },
          response: { content: "Hi!" },
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(fixtures[0].match.endpoint).toBeUndefined();
  });

  it("loads inputText match field from JSON", () => {
    const filePath = writeJson(tmpDir, "embed.json", {
      fixtures: [
        {
          match: { inputText: "hello world" },
          response: { embedding: [0.1, -0.2, 0.3] },
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0].match.inputText).toBe("hello world");
  });

  it("loads responseFormat match field from JSON", () => {
    const filePath = writeJson(tmpDir, "json-mode.json", {
      fixtures: [
        {
          match: { userMessage: "give json", responseFormat: "json_object" },
          response: { content: '{"key":"value"}' },
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0].match.responseFormat).toBe("json_object");
  });

  it("omits latency and chunkSize when not present in JSON", () => {
    const filePath = writeJson(tmpDir, "no-optional.json", {
      fixtures: [
        {
          match: { userMessage: "hi" },
          response: { content: "hey" },
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(fixtures[0].latency).toBeUndefined();
    expect(fixtures[0].chunkSize).toBeUndefined();
  });

  it("passes through truncateAfterChunks when set", () => {
    const filePath = writeJson(tmpDir, "truncate.json", {
      fixtures: [
        {
          match: { userMessage: "truncate me" },
          response: { content: "partial" },
          truncateAfterChunks: 3,
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0].truncateAfterChunks).toBe(3);
  });

  it("passes through disconnectAfterMs when set", () => {
    const filePath = writeJson(tmpDir, "disconnect.json", {
      fixtures: [
        {
          match: { userMessage: "disconnect me" },
          response: { content: "partial" },
          disconnectAfterMs: 500,
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0].disconnectAfterMs).toBe(500);
  });

  it("passes through both truncateAfterChunks and disconnectAfterMs together", () => {
    const filePath = writeJson(tmpDir, "both-interruptions.json", {
      fixtures: [
        {
          match: { userMessage: "both" },
          response: { content: "partial" },
          truncateAfterChunks: 5,
          disconnectAfterMs: 1000,
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0].truncateAfterChunks).toBe(5);
    expect(fixtures[0].disconnectAfterMs).toBe(1000);
  });

  it("streamingProfile passthrough from JSON", () => {
    const filePath = writeJson(tmpDir, "streaming-profile.json", {
      fixtures: [
        {
          match: { userMessage: "profile" },
          response: { content: "Hello!" },
          streamingProfile: { ttft: 50, tps: 100, jitter: 0.1 },
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0].streamingProfile).toEqual({ ttft: 50, tps: 100, jitter: 0.1 });
    expect(fixtures[0].nonStreamingTiming).toBeUndefined();
  });

  it("nonStreamingTiming passthrough from JSON", () => {
    const filePath = writeJson(tmpDir, "non-streaming-timing.json", {
      fixtures: [
        {
          match: { userMessage: "profile" },
          response: { content: "Hello!" },
          streamingProfile: { ttft: 50, tps: 100 },
          nonStreamingTiming: true,
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0].nonStreamingTiming).toBe(true);
  });

  it("nonStreamingTimingAllProviders passthrough from JSON", () => {
    const filePath = writeJson(tmpDir, "non-streaming-timing-all.json", {
      fixtures: [
        {
          match: { userMessage: "profile" },
          response: { content: "Hello!" },
          streamingProfile: { ttft: 50, tps: 100 },
          nonStreamingTimingAllProviders: true,
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0].nonStreamingTimingAllProviders).toBe(true);
    expect(fixtures[0].nonStreamingTiming).toBeUndefined();
  });

  it("chaos config passthrough from JSON", () => {
    const filePath = writeJson(tmpDir, "chaos.json", {
      fixtures: [
        {
          match: { userMessage: "chaos" },
          response: { content: "Hello!" },
          chaos: { dropRate: 0.5 },
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0].chaos).toEqual({ dropRate: 0.5 });
  });

  it("passes through sequenceIndex from JSON fixtures", () => {
    const filePath = writeJson(tmpDir, "sequence.json", {
      fixtures: [
        {
          match: { userMessage: "plan", sequenceIndex: 0 },
          response: { content: "Step 1" },
        },
        {
          match: { userMessage: "plan", sequenceIndex: 1 },
          response: { content: "Step 2" },
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(fixtures).toHaveLength(2);
    expect(fixtures[0].match.sequenceIndex).toBe(0);
    expect(fixtures[1].match.sequenceIndex).toBe(1);
  });

  it("omits sequenceIndex when not present in JSON", () => {
    const filePath = writeJson(tmpDir, "no-sequence.json", {
      fixtures: [
        {
          match: { userMessage: "hello" },
          response: { content: "Hi!" },
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(fixtures[0].match.sequenceIndex).toBeUndefined();
  });

  it("omits truncateAfterChunks and disconnectAfterMs when not present in JSON", () => {
    const filePath = writeJson(tmpDir, "no-interruptions.json", {
      fixtures: [
        {
          match: { userMessage: "plain" },
          response: { content: "complete" },
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(fixtures[0].truncateAfterChunks).toBeUndefined();
    expect(fixtures[0].disconnectAfterMs).toBeUndefined();
  });

  it("loads sibling fixtures when one entry has a non-array interChunkDelaysMs", () => {
    // Untrusted fixture JSON: interChunkDelaysMs is typed number[] but may be
    // null/missing/non-array. Without an Array.isArray guard, .filter throws a
    // TypeError inside entryToFixture, aborting the entire file's load and
    // silently dropping every fixture in it.
    const filePath = writeJson(tmpDir, "bad-timings.json", {
      fixtures: [
        {
          match: { userMessage: "malformed" },
          response: { content: "bad" },
          recordedTimings: { ttftMs: 0, interChunkDelaysMs: null, totalDurationMs: 0 },
        },
        {
          match: { userMessage: "valid" },
          response: { content: "good" },
        },
      ],
    });

    const fixtures = loadFixtureFile(filePath);
    expect(fixtures).toHaveLength(2);
    expect(fixtures[1].match.userMessage).toBe("valid");
    // The malformed entry is sanitized: non-array interChunkDelaysMs -> [].
    expect(fixtures[0].recordedTimings?.interChunkDelaysMs).toEqual([]);
  });

  it("warns and returns empty array for invalid JSON", () => {
    const filePath = join(tmpDir, "bad.json");
    writeFileSync(filePath, "{ not valid json", "utf-8");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fixtures = loadFixtureFile(filePath);
    expect(fixtures).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Invalid JSON"), expect.anything());
    warn.mockRestore();
  });

  it("warns and returns empty array when fixtures key is missing", () => {
    const filePath = writeJson(tmpDir, "no-fixtures.json", { something: [] });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fixtures = loadFixtureFile(filePath);
    expect(fixtures).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("fixtures"));
    warn.mockRestore();
  });

  it("warns and returns empty array when fixtures is not an array", () => {
    const filePath = writeJson(tmpDir, "bad-fixtures.json", { fixtures: "oops" });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fixtures = loadFixtureFile(filePath);
    expect(fixtures).toHaveLength(0);
    warn.mockRestore();
  });

  it("warns and returns empty array for a non-existent file", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fixtures = loadFixtureFile(join(tmpDir, "does-not-exist.json"));
    expect(fixtures).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Could not read file"),
      expect.anything(),
    );
    warn.mockRestore();
  });
});

describe("loadFixturesFromDir", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    // Restore console spies that individual tests create via vi.spyOn(console, "warn").
    // We cannot use vi.restoreAllMocks() here because the top-level vi.mock("node:fs")
    // overrides would also be wiped, breaking subsequent tests.
    const warn: unknown = console.warn;
    if (isRestorableSpy(warn)) {
      warn.mockRestore();
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("loads multiple files and concatenates fixtures in alphabetical file order", () => {
    writeJson(tmpDir, "b-second.json", {
      fixtures: [{ match: { userMessage: "b" }, response: { content: "B" } }],
    });
    writeJson(tmpDir, "a-first.json", {
      fixtures: [{ match: { userMessage: "a" }, response: { content: "A" } }],
    });

    const fixtures = loadFixturesFromDir(tmpDir);
    expect(fixtures).toHaveLength(2);
    expect(fixtures[0].match.userMessage).toBe("a");
    expect(fixtures[1].match.userMessage).toBe("b");
  });

  it("returns all fixtures from multiple entries in one file", () => {
    writeJson(tmpDir, "multi.json", {
      fixtures: [
        { match: { userMessage: "one" }, response: { content: "1" } },
        { match: { userMessage: "two" }, response: { content: "2" } },
        { match: { userMessage: "three" }, response: { content: "3" } },
      ],
    });

    const fixtures = loadFixturesFromDir(tmpDir);
    expect(fixtures).toHaveLength(3);
  });

  it("skips invalid JSON files with a warning, still loads valid ones", () => {
    writeJson(tmpDir, "a-valid.json", {
      fixtures: [{ match: { userMessage: "ok" }, response: { content: "yes" } }],
    });
    writeFileSync(join(tmpDir, "b-invalid.json"), "{ bad json", "utf-8");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fixtures = loadFixturesFromDir(tmpDir);
    expect(fixtures).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Invalid JSON"), expect.anything());
    warn.mockRestore();
  });

  it("skips files without a fixtures array, still loads valid ones", () => {
    writeJson(tmpDir, "a-bad.json", { notFixtures: true });
    writeJson(tmpDir, "b-good.json", {
      fixtures: [{ match: { userMessage: "hi" }, response: { content: "hey" } }],
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fixtures = loadFixturesFromDir(tmpDir);
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0].match.userMessage).toBe("hi");
    warn.mockRestore();
  });

  it("ignores non-.json files", () => {
    writeFileSync(join(tmpDir, "readme.txt"), "ignore me", "utf-8");
    writeFileSync(join(tmpDir, "notes.md"), "# ignore", "utf-8");
    writeJson(tmpDir, "actual.json", {
      fixtures: [{ match: { userMessage: "real" }, response: { content: "yes" } }],
    });

    const fixtures = loadFixturesFromDir(tmpDir);
    expect(fixtures).toHaveLength(1);
  });

  it("returns empty array for an empty directory", () => {
    const fixtures = loadFixturesFromDir(tmpDir);
    expect(fixtures).toHaveLength(0);
  });

  it("returns empty array and warns for a non-existent directory", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fixtures = loadFixturesFromDir(join(tmpDir, "does-not-exist"));
    expect(fixtures).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Could not read directory"),
      expect.anything(),
    );
    warn.mockRestore();
  });

  it("loads fixtures from a nested subdirectory when given that path directly", () => {
    const subDir = join(tmpDir, "sub");
    mkdirSync(subDir);
    writeJson(subDir, "fixtures.json", {
      fixtures: [{ match: { userMessage: "nested" }, response: { content: "found" } }],
    });

    const fixtures = loadFixturesFromDir(subDir);
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0].match.userMessage).toBe("nested");
  });

  it("recurses one level into subdirectories (snapshot-style layout)", () => {
    writeJson(tmpDir, "a-valid.json", {
      fixtures: [{ match: { userMessage: "top" }, response: { content: "yes" } }],
    });
    const subDir = join(tmpDir, "greeting--hello-world");
    mkdirSync(subDir);
    writeJson(subDir, "openai.json", {
      fixtures: [{ match: { userMessage: "deep" }, response: { content: "found" } }],
    });

    const fixtures = loadFixturesFromDir(tmpDir);
    expect(fixtures).toHaveLength(2);
    expect(fixtures[0].match.userMessage).toBe("top");
    expect(fixtures[1].match.userMessage).toBe("deep");
  });

  it("loads multiple provider files from one snapshot subdirectory", () => {
    const subDir = join(tmpDir, "test-greeting");
    mkdirSync(subDir);
    writeJson(subDir, "anthropic.json", {
      fixtures: [{ match: { userMessage: "hi anthropic" }, response: { content: "A" } }],
    });
    writeJson(subDir, "openai.json", {
      fixtures: [{ match: { userMessage: "hi openai" }, response: { content: "O" } }],
    });

    const fixtures = loadFixturesFromDir(tmpDir);
    expect(fixtures).toHaveLength(2);
    // Alphabetical order within subdirectory
    expect(fixtures[0].match.userMessage).toBe("hi anthropic");
    expect(fixtures[1].match.userMessage).toBe("hi openai");
  });

  it("loads fixtures from multiple snapshot subdirectories in alphabetical order", () => {
    const subA = join(tmpDir, "a-test");
    const subB = join(tmpDir, "b-test");
    mkdirSync(subA);
    mkdirSync(subB);
    writeJson(subA, "openai.json", {
      fixtures: [{ match: { userMessage: "a" }, response: { content: "A" } }],
    });
    writeJson(subB, "openai.json", {
      fixtures: [{ match: { userMessage: "b" }, response: { content: "B" } }],
    });

    const fixtures = loadFixturesFromDir(tmpDir);
    expect(fixtures).toHaveLength(2);
    expect(fixtures[0].match.userMessage).toBe("a");
    expect(fixtures[1].match.userMessage).toBe("b");
  });

  it("recurses into nested subdirectories (full depth)", () => {
    const subDir = join(tmpDir, "level1");
    const deepDir = join(subDir, "level2");
    mkdirSync(subDir);
    mkdirSync(deepDir);
    writeJson(subDir, "openai.json", {
      fixtures: [{ match: { userMessage: "one" }, response: { content: "1" } }],
    });
    writeJson(deepDir, "openai.json", {
      fixtures: [{ match: { userMessage: "two" }, response: { content: "2" } }],
    });

    const fixtures = loadFixturesFromDir(tmpDir);
    expect(fixtures).toHaveLength(2);
    expect(fixtures[0].match.userMessage).toBe("one");
    expect(fixtures[1].match.userMessage).toBe("two");
  });

  it("recurses into deeply nested directories (3+ levels)", () => {
    // Simulate showcase layout: showcase/aimock/d6/langgraph-python/chat-basic.json
    const level1 = join(tmpDir, "d6");
    const level2 = join(level1, "langgraph-python");
    mkdirSync(level1);
    mkdirSync(level2);
    writeJson(tmpDir, "root.json", {
      fixtures: [{ match: { userMessage: "root" }, response: { content: "R" } }],
    });
    writeJson(level1, "mid.json", {
      fixtures: [{ match: { userMessage: "mid" }, response: { content: "M" } }],
    });
    writeJson(level2, "deep.json", {
      fixtures: [{ match: { userMessage: "deep" }, response: { content: "D" } }],
    });

    const fixtures = loadFixturesFromDir(tmpDir);
    expect(fixtures).toHaveLength(3);
    // Root files first, then subdirectories in sorted order, recursively
    expect(fixtures[0].match.userMessage).toBe("root");
    expect(fixtures[1].match.userMessage).toBe("mid");
    expect(fixtures[2].match.userMessage).toBe("deep");
  });

  it("recurses 4 levels deep", () => {
    const l1 = join(tmpDir, "a");
    const l2 = join(l1, "b");
    const l3 = join(l2, "c");
    mkdirSync(l1);
    mkdirSync(l2);
    mkdirSync(l3);
    writeJson(l3, "fixture.json", {
      fixtures: [{ match: { userMessage: "4-deep" }, response: { content: "found" } }],
    });

    const fixtures = loadFixturesFromDir(tmpDir);
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0].match.userMessage).toBe("4-deep");
  });

  it("top-level JSON files come before subdirectory fixtures", () => {
    writeJson(tmpDir, "z-top.json", {
      fixtures: [{ match: { userMessage: "top" }, response: { content: "T" } }],
    });
    const subDir = join(tmpDir, "a-sub");
    mkdirSync(subDir);
    writeJson(subDir, "openai.json", {
      fixtures: [{ match: { userMessage: "sub" }, response: { content: "S" } }],
    });

    const fixtures = loadFixturesFromDir(tmpDir);
    expect(fixtures).toHaveLength(2);
    // Top-level files load first (regardless of sort order vs subdirectory names)
    expect(fixtures[0].match.userMessage).toBe("top");
    expect(fixtures[1].match.userMessage).toBe("sub");
  });

  it("ignores non-.json files inside subdirectories", () => {
    const subDir = join(tmpDir, "test-sub");
    mkdirSync(subDir);
    writeFileSync(join(subDir, "readme.txt"), "ignore me", "utf-8");
    writeJson(subDir, "openai.json", {
      fixtures: [{ match: { userMessage: "real" }, response: { content: "yes" } }],
    });

    const fixtures = loadFixturesFromDir(tmpDir);
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0].match.userMessage).toBe("real");
  });
});

/* ------------------------------------------------------------------ *
 * fs error paths (uses the vi.mock overrides declared at top level)  *
 * ------------------------------------------------------------------ */
const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");

describe("fixture-loader fs error paths", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    fsMocks.readFileSync.mockImplementation(realFs.readFileSync);
    fsMocks.readdirSync.mockImplementation(realFs.readdirSync);
    fsMocks.statSync.mockImplementation(realFs.statSync);
  });

  it("loadFixtureFile warns and returns empty when readFileSync throws EACCES", () => {
    fsMocks.readFileSync.mockImplementation(() => {
      const err = new Error("permission denied") as NodeJS.ErrnoException;
      err.code = "EACCES";
      throw err;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = loadFixtureFile("/some/protected-file.json");
    expect(result).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Could not read file"),
      expect.anything(),
    );
  });

  it("loadFixturesFromDir silently skips a file when statSync throws ENOENT", () => {
    fsMocks.readdirSync.mockReturnValue(["a.json", "vanished.json", "b.json"]);
    fsMocks.statSync.mockImplementation((p: unknown) => {
      if (String(p).includes("vanished.json")) {
        const err = new Error("no such file") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return { isDirectory: () => false };
    });
    fsMocks.readFileSync.mockImplementation((p: unknown) => {
      return JSON.stringify({
        fixtures: [{ match: { userMessage: String(p) }, response: { content: "ok" } }],
      });
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = loadFixturesFromDir("/fake/dir");

    // vanished.json is silently skipped (ENOENT is not warned about per the source)
    expect(result).toHaveLength(2);

    const statWarns = warn.mock.calls.filter(
      (c) => typeof c[0] === "string" && c[0].includes("Could not stat"),
    );
    expect(statWarns).toHaveLength(0);
  });

  it("loadFixturesFromDir warns when statSync throws a non-ENOENT error (e.g. EACCES)", () => {
    fsMocks.readdirSync.mockReturnValue(["ok.json", "noperm.json"]);
    fsMocks.statSync.mockImplementation((p: unknown) => {
      if (String(p).includes("noperm.json")) {
        const err = new Error("permission denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      return { isDirectory: () => false };
    });
    fsMocks.readFileSync.mockImplementation(() => {
      return JSON.stringify({
        fixtures: [{ match: { userMessage: "x" }, response: { content: "y" } }],
      });
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = loadFixturesFromDir("/fake/dir");

    // noperm.json is skipped but a warning IS emitted for non-ENOENT errors
    expect(result).toHaveLength(1);

    const statWarns = warn.mock.calls.filter(
      (c) => typeof c[0] === "string" && c[0].includes("Could not stat"),
    );
    expect(statWarns).toHaveLength(1);
    expect(statWarns[0][0]).toContain("noperm.json");
  });
});

// ---------------------------------------------------------------------------
// validateFixtures
// ---------------------------------------------------------------------------

import { validateFixtures } from "../fixture-loader.js";
import type { Fixture } from "../types.js";

function makeFixture(overrides: Partial<Fixture> = {}): Fixture {
  return {
    match: { userMessage: "test" },
    response: { content: "Hello" },
    ...overrides,
  };
}

describe("validateFixtures", () => {
  it("returns no results for valid fixtures", () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "hello" } }),
      makeFixture({
        match: { userMessage: "weather" },
        response: { toolCalls: [{ name: "fn", arguments: "{}" }] },
      }),
      makeFixture({
        match: { userMessage: "error" },
        response: { error: { message: "err", type: "e" }, status: 500 },
      }),
    ];
    expect(validateFixtures(fixtures)).toEqual([]);
  });

  // --- Error checks ---

  it("toolCallChunks: one of the layouts", () => {
    expect(validateFixtures([makeFixture({ toolCallChunks: "interleaved" })])).toEqual([]);
    const results = validateFixtures([makeFixture({ toolCallChunks: "parallel" as never })]);
    expect(results.map((r) => r.message)).toEqual([
      `toolCallChunks must be "split", "atomic", "batched" or "interleaved"`,
    ]);
  });

  it("interruptWith: close or reset", () => {
    expect(validateFixtures([makeFixture({ interruptWith: "reset" })])).toEqual([]);
    const results = validateFixtures([makeFixture({ interruptWith: "fin" as never })]);
    expect(results.map((r) => r.message)).toEqual([`interruptWith must be "close" or "reset"`]);
  });

  it("error: unrecognized response type", () => {
    const fixtures = [makeFixture({ response: { foo: "bar" } as never })];
    const results = validateFixtures(fixtures);
    expect(results).toHaveLength(1);
    expect(results[0].severity).toBe("error");
    expect(results[0].message).toContain("not a recognized type");
  });

  it("error: empty content string", () => {
    const fixtures = [makeFixture({ response: { content: "" } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("empty string"))).toBe(
      true,
    );
  });

  it("warning: empty toolCalls array", () => {
    const fixtures = [makeFixture({ response: { toolCalls: [] } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "warning" && r.message.includes("empty"))).toBe(true);
  });

  it("error: toolCalls with empty name", () => {
    const fixtures = [makeFixture({ response: { toolCalls: [{ name: "", arguments: "{}" }] } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("name is empty"))).toBe(
      true,
    );
  });

  it("error: toolCalls with invalid JSON arguments", () => {
    const fixtures = [
      makeFixture({ response: { toolCalls: [{ name: "fn", arguments: "not json" }] } }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes("not valid JSON")),
    ).toBe(true);
  });

  // --- blocks checks (#274 F3+F8) ---
  // A malformed `blocks` array must be REJECTED at load time so it never
  // reaches the dispatch/builder (where resolveFixtureBlocks would throw AFTER
  // the journal already recorded status:200). Mirrors the toolCalls checks.

  it("error: blocks is not an array", () => {
    const fixtures = [
      makeFixture({
        response: {
          content: "ok",
          toolCalls: [{ name: "fn", arguments: "{}" }],
          blocks: "not-an-array",
        } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes("blocks must be an array")),
    ).toBe(true);
  });

  it("error: block with unknown type", () => {
    const fixtures = [
      makeFixture({
        response: {
          content: "ok",
          toolCalls: [{ name: "fn", arguments: "{}" }],
          blocks: [{ type: "bogus" }],
        } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) => r.severity === "error" && r.message.includes("type") && r.message.includes("blocks"),
      ),
    ).toBe(true);
  });

  it("error: text block with non-string text", () => {
    const fixtures = [
      makeFixture({
        response: {
          content: "ok",
          toolCalls: [{ name: "fn", arguments: "{}" }],
          // object `text` would replay as `[object Object]`
          blocks: [{ type: "text", text: { nested: true } }],
        } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) =>
          r.severity === "error" && r.message.includes("blocks[0]") && r.message.includes("text"),
      ),
    ).toBe(true);
  });

  it("error: a non-object block is rejected; an array block fails the type check (1.44.0)", () => {
    const withBlock = (block: unknown) =>
      validateFixtures([makeFixture({ response: { blocks: [block] } as never })]);
    expect(withBlock("x")).toEqual([
      { severity: "error", fixtureIndex: 0, message: "blocks[0] must be an object" },
    ]);
    const typeError = [
      {
        severity: "error",
        fixtureIndex: 0,
        message: 'blocks[0].type must be "text" or "toolCall", got undefined',
      },
    ];
    expect(withBlock(["x"])).toEqual(typeError);
    expect(withBlock([])).toEqual(typeError);
  });

  it("error: an array toolCalls entry gets the same results as any other non-object entry", () => {
    const withEntry = (entry: unknown) =>
      validateFixtures([makeFixture({ response: { toolCalls: [entry] } as never })]);
    const nonObject = withEntry("x");
    expect(nonObject.some((r) => r.severity === "error")).toBe(true);
    expect(withEntry(["x"])).toEqual(nonObject);
    expect(withEntry([])).toEqual(nonObject);
  });

  it("error: toolCall block with non-string name", () => {
    const fixtures = [
      makeFixture({
        response: {
          content: "ok",
          toolCalls: [{ name: "fn", arguments: "{}" }],
          blocks: [{ type: "toolCall", name: 123, arguments: "{}" }],
        } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) =>
          r.severity === "error" && r.message.includes("blocks[0]") && r.message.includes("name"),
      ),
    ).toBe(true);
  });

  it("error: toolCall block with empty name", () => {
    const fixtures = [
      makeFixture({
        response: {
          content: "ok",
          toolCalls: [{ name: "fn", arguments: "{}" }],
          blocks: [{ type: "toolCall", name: "", arguments: "{}" }],
        } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) =>
          r.severity === "error" && r.message.includes("blocks[0]") && r.message.includes("name"),
      ),
    ).toBe(true);
  });

  it("error: toolCall block with invalid-JSON arguments", () => {
    const fixtures = [
      makeFixture({
        response: {
          content: "ok",
          toolCalls: [{ name: "fn", arguments: "{}" }],
          blocks: [{ type: "toolCall", name: "fn", arguments: "not json" }],
        } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) =>
          r.severity === "error" &&
          r.message.includes("blocks[0]") &&
          r.message.includes("not valid JSON"),
      ),
    ).toBe(true);
  });

  it("error: toolCall block with non-string id", () => {
    const fixtures = [
      makeFixture({
        response: {
          content: "ok",
          toolCalls: [{ name: "fn", arguments: "{}" }],
          blocks: [{ type: "toolCall", name: "fn", arguments: "{}", id: 7 }],
        } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) =>
          r.severity === "error" && r.message.includes("blocks[0]") && r.message.includes("id"),
      ),
    ).toBe(true);
  });

  it("no error: a valid blocks array passes validation", () => {
    const fixtures = [
      makeFixture({
        response: {
          content: "Done.",
          toolCalls: [{ name: "search", arguments: '{"q":"x"}' }],
          blocks: [
            { type: "toolCall", name: "search", arguments: '{"q":"x"}', id: "call_1" },
            { type: "text", text: "Done." },
          ],
        } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(results.filter((r) => r.severity === "error")).toEqual([]);
  });

  // P2 (#274): empty-text block rejection + blocks/content divergence warning.

  it("error: text block with empty text string", () => {
    const fixtures = [
      makeFixture({
        response: {
          blocks: [{ type: "text", text: "" }],
        } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) =>
          r.severity === "error" && r.message.includes("blocks[0]") && r.message.includes("empty"),
      ),
    ).toBe(true);
  });

  it("warning: blocks diverge from content", () => {
    const fixtures = [
      makeFixture({
        response: {
          content: "Original text.",
          blocks: [{ type: "text", text: "Different text." }],
        } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "warning" && r.message.includes("diverge"))).toBe(
      true,
    );
  });

  it("warning: blocks diverge from toolCalls", () => {
    const fixtures = [
      makeFixture({
        response: {
          content: "Done.",
          toolCalls: [{ name: "search", arguments: "{}" }],
          blocks: [
            { type: "toolCall", name: "lookup", arguments: "{}" },
            { type: "text", text: "Done." },
          ],
        } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "warning" && r.message.includes("diverge"))).toBe(
      true,
    );
  });

  it("no warning: blocks-only fixture (no content/toolCalls)", () => {
    const fixtures = [
      makeFixture({
        response: {
          blocks: [
            { type: "toolCall", name: "search", arguments: '{"q":"x"}', id: "call_1" },
            { type: "text", text: "Done." },
          ],
        } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.message.includes("diverge"))).toBe(false);
    expect(results.filter((r) => r.severity === "error")).toEqual([]);
  });

  it("no warning: blocks matching content + toolCalls", () => {
    const fixtures = [
      makeFixture({
        response: {
          content: "Done.",
          toolCalls: [{ name: "search", arguments: '{"q":"x"}' }],
          blocks: [
            { type: "toolCall", name: "search", arguments: '{"q":"x"}', id: "call_1" },
            { type: "text", text: "Done." },
          ],
        } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.message.includes("diverge"))).toBe(false);
  });

  it("error: error response with empty message", () => {
    const fixtures = [
      makeFixture({ response: { error: { message: "", type: "e" }, status: 500 } }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes("error.message is empty")),
    ).toBe(true);
  });

  it("error: error response with invalid status code", () => {
    const fixtures = [
      makeFixture({ response: { error: { message: "err", type: "e" }, status: 1000 } }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes("not a valid HTTP status")),
    ).toBe(true);
  });

  it("accepts status code at lower boundary (200)", () => {
    const fixtures = [
      makeFixture({ response: { error: { message: "err", type: "e" }, status: 200 } }),
    ];
    const results = validateFixtures(fixtures);
    const statusErrors = results.filter(
      (r) => r.severity === "error" && r.message.includes("not a valid HTTP status"),
    );
    expect(statusErrors).toHaveLength(0);
  });

  it("rejects a 1xx status — it hangs the request instead of terminating it", () => {
    // Node accepts 1xx at writeHead, but an informational status cannot end a
    // response, so the client waits until it times out. Measured, not assumed.
    const fixtures = [
      makeFixture({ response: { error: { message: "err", type: "e" }, status: 100 } }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes("not a valid HTTP status")),
    ).toBe(true);
  });

  it("rejects status code below lower boundary (99)", () => {
    const fixtures = [
      makeFixture({ response: { error: { message: "err", type: "e" }, status: 99 } }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes("not a valid HTTP status")),
    ).toBe(true);
  });

  it("accepts status code at upper boundary (999)", () => {
    // 600-999 is unassigned, not invalid — Node sends it and a client sees it.
    const fixtures = [
      makeFixture({ response: { error: { message: "err", type: "e" }, status: 999 } }),
    ];
    const results = validateFixtures(fixtures);
    const statusErrors = results.filter(
      (r) => r.severity === "error" && r.message.includes("not a valid HTTP status"),
    );
    expect(statusErrors).toHaveLength(0);
  });

  it("error status accepted when omitted (defaults to 500 at runtime)", () => {
    const fixtures = [makeFixture({ response: { error: { message: "err", type: "e" } } })];
    const results = validateFixtures(fixtures);
    const statusErrors = results.filter(
      (r) => r.severity === "error" && r.message.includes("not a valid HTTP status"),
    );
    expect(statusErrors).toHaveLength(0);
  });

  it("error: negative latency", () => {
    const fixtures = [makeFixture({ latency: -1 })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("latency"))).toBe(true);
  });

  it("error: chunkSize < 1", () => {
    const fixtures = [makeFixture({ chunkSize: 0 })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("chunkSize"))).toBe(
      true,
    );
  });

  it("error: truncateAfterChunks < 1", () => {
    const fixtures = [makeFixture({ truncateAfterChunks: 0 })];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes("truncateAfterChunks")),
    ).toBe(true);
  });

  it("error: negative disconnectAfterMs", () => {
    const fixtures = [makeFixture({ disconnectAfterMs: -1 })];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes("disconnectAfterMs")),
    ).toBe(true);
  });

  it("error: streamingProfile.ttft is negative", () => {
    const fixtures = [makeFixture({ streamingProfile: { ttft: -1 } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("ttft"))).toBe(true);
  });

  it("no error: streamingProfile.ttft is 0", () => {
    const fixtures = [makeFixture({ streamingProfile: { ttft: 0 } })];
    const results = validateFixtures(fixtures);
    expect(results.filter((r) => r.message.includes("ttft"))).toHaveLength(0);
  });

  it("error: streamingProfile.tps is 0", () => {
    const fixtures = [makeFixture({ streamingProfile: { tps: 0 } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("tps"))).toBe(true);
  });

  it("error: streamingProfile.tps is negative", () => {
    const fixtures = [makeFixture({ streamingProfile: { tps: -5 } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("tps"))).toBe(true);
  });

  it("error: streamingProfile.jitter is negative", () => {
    const fixtures = [makeFixture({ streamingProfile: { jitter: -0.1 } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("jitter"))).toBe(true);
  });

  it("error: streamingProfile.jitter is > 1", () => {
    const fixtures = [makeFixture({ streamingProfile: { jitter: 1.5 } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("jitter"))).toBe(true);
  });

  it("no error: streamingProfile with valid values", () => {
    const fixtures = [makeFixture({ streamingProfile: { ttft: 100, tps: 50, jitter: 0.1 } })];
    expect(validateFixtures(fixtures)).toHaveLength(0);
  });

  it("error: chaos.dropRate is > 1", () => {
    const fixtures = [makeFixture({ chaos: { dropRate: 1.5 } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("dropRate"))).toBe(
      true,
    );
  });

  it("error: chaos.dropRate is negative", () => {
    const fixtures = [makeFixture({ chaos: { dropRate: -0.1 } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("dropRate"))).toBe(
      true,
    );
  });

  it("error: chaos.malformedRate is > 1", () => {
    const fixtures = [makeFixture({ chaos: { malformedRate: 2.0 } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("malformedRate"))).toBe(
      true,
    );
  });

  it("error: chaos.disconnectRate is > 1", () => {
    const fixtures = [makeFixture({ chaos: { disconnectRate: 5.0 } })];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes("disconnectRate")),
    ).toBe(true);
  });

  it("no error: chaos with boundary values (0 and 1)", () => {
    const fixtures = [
      makeFixture({ chaos: { dropRate: 0, malformedRate: 1, disconnectRate: 0.5 } }),
    ];
    expect(validateFixtures(fixtures)).toHaveLength(0);
  });

  // --- match.turnIndex / match.hasToolResult type checks ---

  it("error: turnIndex is negative", () => {
    const fixtures = [makeFixture({ match: { userMessage: "test", turnIndex: -1 } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("turnIndex"))).toBe(
      true,
    );
  });

  it("error: turnIndex is a float", () => {
    const fixtures = [makeFixture({ match: { userMessage: "test", turnIndex: 1.5 } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("turnIndex"))).toBe(
      true,
    );
  });

  it("error: turnIndex is a string", () => {
    const fixtures = [makeFixture({ match: { userMessage: "test", turnIndex: "zero" as never } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("turnIndex"))).toBe(
      true,
    );
  });

  it("no error: turnIndex is 0 (falsy but valid)", () => {
    const fixtures = [makeFixture({ match: { userMessage: "test", turnIndex: 0 } })];
    const results = validateFixtures(fixtures);
    expect(results.filter((r) => r.message.includes("turnIndex"))).toHaveLength(0);
  });

  it("no error: turnIndex is a positive integer", () => {
    const fixtures = [makeFixture({ match: { userMessage: "test", turnIndex: 3 } })];
    const results = validateFixtures(fixtures);
    expect(results.filter((r) => r.message.includes("turnIndex"))).toHaveLength(0);
  });

  it("error: hasToolResult is a string", () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "test", hasToolResult: "yes" as never } }),
    ];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("hasToolResult"))).toBe(
      true,
    );
  });

  it("no error: hasToolResult is false (falsy but valid)", () => {
    const fixtures = [makeFixture({ match: { userMessage: "test", hasToolResult: false } })];
    const results = validateFixtures(fixtures);
    expect(results.filter((r) => r.message.includes("hasToolResult"))).toHaveLength(0);
  });

  it("no error: hasToolResult is true", () => {
    const fixtures = [makeFixture({ match: { userMessage: "test", hasToolResult: true } })];
    const results = validateFixtures(fixtures);
    expect(results.filter((r) => r.message.includes("hasToolResult"))).toHaveLength(0);
  });

  // --- match.toolResultContains type checks ---

  it("error: toolResultContains is a number", () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "test", toolResultContains: 42 as never } }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes("toolResultContains")),
    ).toBe(true);
  });

  it("error: toolResultContains is an empty string", () => {
    const fixtures = [makeFixture({ match: { userMessage: "test", toolResultContains: "" } })];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes("toolResultContains")),
    ).toBe(true);
  });

  it("no error: toolResultContains is a non-empty string", () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "test", toolResultContains: "cancelled" } }),
    ];
    const results = validateFixtures(fixtures);
    expect(results.filter((r) => r.message.includes("toolResultContains"))).toHaveLength(0);
  });

  // --- match.systemMessage type checks ---

  it("error: systemMessage is a number", () => {
    const fixtures = [makeFixture({ match: { userMessage: "test", systemMessage: 42 as never } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("systemMessage"))).toBe(
      true,
    );
  });

  it("no error: systemMessage is a string", () => {
    const fixtures = [makeFixture({ match: { userMessage: "test", systemMessage: "Atai" } })];
    const results = validateFixtures(fixtures);
    expect(results.filter((r) => r.message.includes("systemMessage"))).toHaveLength(0);
  });

  it("no error: systemMessage is a non-empty array of strings", () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "test", systemMessage: ["Atai", "PST"] } }),
    ];
    const results = validateFixtures(fixtures);
    expect(results.filter((r) => r.message.includes("systemMessage"))).toHaveLength(0);
  });

  it("error: systemMessage is an empty array", () => {
    const fixtures = [makeFixture({ match: { userMessage: "test", systemMessage: [] as never } })];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) =>
          r.severity === "error" &&
          r.message.includes("systemMessage") &&
          r.message.includes("at least one"),
      ),
    ).toBe(true);
  });

  it("error: systemMessage array contains a non-string element", () => {
    const fixtures = [
      makeFixture({
        match: { userMessage: "test", systemMessage: ["ok", 42 as never] },
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) =>
          r.severity === "error" &&
          r.message.includes("systemMessage[1]") &&
          r.message.includes("must be a string"),
      ),
    ).toBe(true);
  });

  // --- match.context type checks ---

  it("validateFixtures reports error for non-string context", () => {
    const fixtures = [
      // @ts-expect-error Deliberately malformed runtime input exercises validation.
      makeFixture({ match: { userMessage: "test", context: 42 } }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes("must be a string")),
    ).toBe(true);
  });

  it("context is a valid discriminator", () => {
    const fixtures = [
      makeFixture({ match: { context: "x" } }),
      makeFixture({ match: { userMessage: "hello" } }),
    ];
    const results = validateFixtures(fixtures);
    const catchAllWarnings = results.filter(
      (r) => r.severity === "warning" && r.message.includes("catch-all"),
    );
    expect(catchAllWarnings).toHaveLength(0);
  });

  // --- Warning checks ---

  it("warning: duplicate userMessage", () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "hello" } }),
      makeFixture({ match: { userMessage: "hello" } }),
    ];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "warning" && r.message.includes("duplicate"))).toBe(
      true,
    );
  });

  it("no warning: same userMessage but different turnIndex", () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "hello", turnIndex: 0 } }),
      makeFixture({ match: { userMessage: "hello", turnIndex: 1 } }),
    ];
    const results = validateFixtures(fixtures);
    const duplicateWarnings = results.filter(
      (r) => r.severity === "warning" && r.message.includes("duplicate"),
    );
    expect(duplicateWarnings).toHaveLength(0);
  });

  it("no warning: same userMessage but different hasToolResult", () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "hello", hasToolResult: false } }),
      makeFixture({ match: { userMessage: "hello", hasToolResult: true } }),
    ];
    const results = validateFixtures(fixtures);
    const duplicateWarnings = results.filter(
      (r) => r.severity === "warning" && r.message.includes("duplicate"),
    );
    expect(duplicateWarnings).toHaveLength(0);
  });

  it('no warning: "|" inside toolName/toolNamespace does not make distinct fixtures collide', () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "d", toolName: "a|", toolNamespace: "b" } }),
      makeFixture({ match: { userMessage: "d", toolName: "a", toolNamespace: "|b" } }),
      makeFixture({ match: { userMessage: "t", toolName: "x", toolNamespace: "y" } }),
      makeFixture({ match: { userMessage: "t", toolName: "x", toolNamespace: "y" } }),
    ];
    const duplicateWarnings = validateFixtures(fixtures).filter(
      (r) => r.severity === "warning" && r.message.includes("duplicate"),
    );
    // Positive control: the true duplicate (index 3 of 2) still warns.
    expect(duplicateWarnings.map((r) => r.fixtureIndex)).toEqual([3]);
  });

  it("no warning: same userMessage but different toolResultContains", () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "hello", toolResultContains: "cancelled" } }),
      makeFixture({ match: { userMessage: "hello", toolResultContains: "chosen_" } }),
    ];
    const results = validateFixtures(fixtures);
    const duplicateWarnings = results.filter(
      (r) => r.severity === "warning" && r.message.includes("duplicate"),
    );
    expect(duplicateWarnings).toHaveLength(0);
  });

  it("no warning: same userMessage but different sequenceIndex", () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "hello", sequenceIndex: 0 } }),
      makeFixture({ match: { userMessage: "hello", sequenceIndex: 1 } }),
    ];
    const results = validateFixtures(fixtures);
    const duplicateWarnings = results.filter(
      (r) => r.severity === "warning" && r.message.includes("duplicate"),
    );
    expect(duplicateWarnings).toHaveLength(0);
  });

  it("no warning: same userMessage but different toolCallId", () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "hello", toolCallId: "call_a" } }),
      makeFixture({ match: { userMessage: "hello", toolCallId: "call_b" } }),
    ];
    const results = validateFixtures(fixtures);
    const duplicateWarnings = results.filter(
      (r) => r.severity === "warning" && r.message.includes("duplicate"),
    );
    expect(duplicateWarnings).toHaveLength(0);
  });

  it("no warning: same userMessage but different systemMessage", () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "hello", systemMessage: "persona A" } }),
      makeFixture({ match: { userMessage: "hello", systemMessage: "persona B" } }),
    ];
    const results = validateFixtures(fixtures);
    const duplicateWarnings = results.filter(
      (r) => r.severity === "warning" && r.message.includes("duplicate"),
    );
    expect(duplicateWarnings).toHaveLength(0);
  });

  it("no warning: RegExp systemMessage where source+flags would concatenate alike", () => {
    // serializeMatcher joins a RegExp's source and flags with a literal U+0000
    // separator, so /ag/i and /a/gi (both "ag" + "gi"/"i" -> "agi" if simply
    // concatenated) stay distinct dedup keys.
    const fixtures = [
      makeFixture({ match: { userMessage: "hello", systemMessage: /ag/i } }),
      makeFixture({ match: { userMessage: "hello", systemMessage: /a/gi } }),
    ];
    const results = validateFixtures(fixtures);
    const duplicateWarnings = results.filter(
      (r) => r.severity === "warning" && r.message.includes("duplicate"),
    );
    expect(duplicateWarnings).toHaveLength(0);
  });

  it("no warning: same userMessage but different model", () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "hello", model: "gpt-4o" } }),
      makeFixture({ match: { userMessage: "hello", model: "claude-opus-4" } }),
    ];
    const results = validateFixtures(fixtures);
    const duplicateWarnings = results.filter(
      (r) => r.severity === "warning" && r.message.includes("duplicate"),
    );
    expect(duplicateWarnings).toHaveLength(0);
  });

  it("no warning: same userMessage but different toolName", () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "hello", toolName: "search" } }),
      makeFixture({ match: { userMessage: "hello", toolName: "fetch" } }),
    ];
    const results = validateFixtures(fixtures);
    const duplicateWarnings = results.filter(
      (r) => r.severity === "warning" && r.message.includes("duplicate"),
    );
    expect(duplicateWarnings).toHaveLength(0);
  });

  it("no warning: same userMessage but different responseFormat", () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "hello", responseFormat: "text" } }),
      makeFixture({ match: { userMessage: "hello", responseFormat: "json_object" } }),
    ];
    const results = validateFixtures(fixtures);
    const duplicateWarnings = results.filter(
      (r) => r.severity === "warning" && r.message.includes("duplicate"),
    );
    expect(duplicateWarnings).toHaveLength(0);
  });

  it("no warning: same userMessage but different endpoint", () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "hello", endpoint: "chat" } }),
      makeFixture({ match: { userMessage: "hello", endpoint: "video" } }),
    ];
    const results = validateFixtures(fixtures);
    const duplicateWarnings = results.filter(
      (r) => r.severity === "warning" && r.message.includes("duplicate"),
    );
    expect(duplicateWarnings).toHaveLength(0);
  });

  it("no warning: same userMessage but different inputText", () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "hello", inputText: "embed A" } }),
      makeFixture({ match: { userMessage: "hello", inputText: "embed B" } }),
    ];
    const results = validateFixtures(fixtures);
    const duplicateWarnings = results.filter(
      (r) => r.severity === "warning" && r.message.includes("duplicate"),
    );
    expect(duplicateWarnings).toHaveLength(0);
  });

  it("warning: same userMessage with identical turnIndex/hasToolResult/sequenceIndex", () => {
    const fixtures = [
      makeFixture({ match: { userMessage: "hello", turnIndex: 1, hasToolResult: true } }),
      makeFixture({ match: { userMessage: "hello", turnIndex: 1, hasToolResult: true } }),
    ];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "warning" && r.message.includes("duplicate"))).toBe(
      true,
    );
  });

  it("warning: catch-all not in last position", () => {
    const fixtures = [makeFixture({ match: {} }), makeFixture({ match: { userMessage: "hello" } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "warning" && r.message.includes("catch-all"))).toBe(
      true,
    );
  });

  it("no warning for catch-all in last position", () => {
    const fixtures = [makeFixture({ match: { userMessage: "hello" } }), makeFixture({ match: {} })];
    const results = validateFixtures(fixtures);
    const catchAllWarnings = results.filter(
      (r) => r.severity === "warning" && r.message.includes("catch-all"),
    );
    expect(catchAllWarnings).toHaveLength(0);
  });

  it("reports both errors and warnings together", () => {
    const fixtures = [
      makeFixture({ match: {}, response: { content: "" } }), // catch-all + empty content
      makeFixture({ match: { userMessage: "hello" } }),
    ];
    const results = validateFixtures(fixtures);
    const errors = results.filter((r) => r.severity === "error");
    const warnings = results.filter((r) => r.severity === "warning");
    expect(errors.length).toBeGreaterThan(0);
    expect(warnings.length).toBeGreaterThan(0);
  });

  // --- Embedding response checks ---

  it("returns no results for a valid embedding fixture", () => {
    const fixtures = [
      makeFixture({
        match: { inputText: "hello" },
        response: { embedding: [0.1, -0.2, 0.3] },
      }),
    ];
    expect(validateFixtures(fixtures)).toEqual([]);
  });

  it("error: empty embedding array", () => {
    const fixtures = [
      makeFixture({
        match: { inputText: "hello" },
        response: { embedding: [] },
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes("embedding array is empty")),
    ).toBe(true);
  });

  it("error: non-number embedding elements", () => {
    const fixtures = [
      makeFixture({
        match: { inputText: "hello" },
        // @ts-expect-error Deliberately malformed runtime input exercises validation.
        response: { embedding: [0.1, "bad", 0.3] },
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("not a number"))).toBe(
      true,
    );
  });

  it.each([
    [{ embeddings: [[0.1], [0.2]], usage: { prompt_tokens: 2 } }, []],
    [{ embeddings: [[0.1], "x"] }, ["embeddingBatch.embeddings must be an array of number arrays"]],
    [[[0.1]], ["embeddingBatch.embeddings must be an array of number arrays"]],
    [{ embeddings: [[0.1]], usage: 2 }, ["embeddingBatch.usage must be an object"]],
  ])("validates embeddingBatch %j", (embeddingBatch, messages) => {
    const fixtures = [makeFixture({ response: { embedding: [0.1], embeddingBatch } as never })];
    expect(validateFixtures(fixtures).map((r) => r.message)).toEqual(messages);
  });

  it("accepts embeddingsByType with integer vectors", () => {
    const fixtures = [
      makeFixture({
        response: { embedding: [0.1, 0.2], embeddingsByType: { int8: [12, -7], ubinary: [160] } },
      }),
    ];
    expect(validateFixtures(fixtures)).toEqual([]);
  });

  it("error: embeddingsByType is not an object", () => {
    const fixtures = [
      makeFixture({ response: { embedding: [0.1], embeddingsByType: [1] } as never }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) => r.severity === "error" && r.message.includes("embeddingsByType must be an object"),
      ),
    ).toBe(true);
  });

  it("error: embeddingsByType value is not an array of integers", () => {
    for (const value of [[0.5], "12", [12, "7"]]) {
      const fixtures = [
        makeFixture({
          response: { embedding: [0.1], embeddingsByType: { int8: value } } as never,
        }),
      ];
      const results = validateFixtures(fixtures);
      expect(
        results.some(
          (r) =>
            r.severity === "error" &&
            r.message.includes("embeddingsByType.int8 must be an array of integers"),
        ),
      ).toBe(true);
    }
  });

  it("warning: embeddingsByType has an unknown key", () => {
    const fixtures = [
      makeFixture({
        response: { embedding: [0.1], embeddingsByType: { float: [0.1] } } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(results).toHaveLength(1);
    expect(results[0].severity).toBe("warning");
    expect(results[0].message).toContain("embeddingsByType.float");
  });

  it("error: reasoning is not a string", () => {
    const fixtures = [makeFixture({ response: { content: "hi", reasoning: 123 } as never })];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) => r.severity === "error" && r.message.includes("reasoning must be a string"),
      ),
    ).toBe(true);
  });

  it("warning: reasoning is empty string", () => {
    const fixtures = [makeFixture({ response: { content: "hi", reasoning: "" } })];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "warning" && r.message.includes("reasoning is empty")),
    ).toBe(true);
  });

  it("error: webSearches is not an array", () => {
    const fixtures = [
      makeFixture({ response: { content: "hi", webSearches: "not-array" } as never }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) => r.severity === "error" && r.message.includes("webSearches must be an array"),
      ),
    ).toBe(true);
  });

  it("error: webSearches element is not a string", () => {
    const fixtures = [
      makeFixture({ response: { content: "hi", webSearches: ["valid", 42] } as never }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) => r.severity === "error" && r.message.includes("webSearches[1] is not a string"),
      ),
    ).toBe(true);
  });

  it("accepts valid reasoning and webSearches", () => {
    const fixtures = [
      makeFixture({
        response: { content: "hi", reasoning: "thinking...", webSearches: ["query1", "query2"] },
      }),
    ];
    expect(validateFixtures(fixtures)).toEqual([]);
  });

  it("warning: webSearches is empty array", () => {
    const fixtures = [makeFixture({ response: { content: "hi", webSearches: [] } })];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) => r.severity === "warning" && r.message.includes("webSearches is empty array"),
      ),
    ).toBe(true);
  });

  it("warning: webSearches element is empty string", () => {
    const fixtures = [makeFixture({ response: { content: "hi", webSearches: ["valid", ""] } })];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) => r.severity === "warning" && r.message.includes("webSearches[1] is empty string"),
      ),
    ).toBe(true);
  });

  // --- ResponseOverrides validation ---

  it.each(["commentary", "final_answer"] as const)("accepts message phase %s", (phase) => {
    const fixtures = [makeFixture({ response: { content: "hi", phase } })];
    const results = validateFixtures(fixtures);
    expect(results.filter((r) => r.severity === "error")).toEqual([]);
  });

  it.each(["final", "FINAL_ANSWER", "", null, 42])("rejects invalid message phase %s", (phase) => {
    const fixtures = [makeFixture({ response: { content: "hi", phase: phase as never } })];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes('override "phase"')),
    ).toBe(true);
  });

  it("error: created as a string", () => {
    const fixtures = [makeFixture({ response: { content: "hi", created: "2024-01-01" as never } })];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes('override "created"')),
    ).toBe(true);
  });

  it("error: usage as a string", () => {
    const fixtures = [makeFixture({ response: { content: "hi", usage: "bad" as never } })];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes('override "usage"')),
    ).toBe(true);
  });

  it("error: usage with non-numeric field", () => {
    const fixtures = [
      makeFixture({
        response: { content: "hi", usage: { prompt_tokens: "ten" as never } },
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) => r.severity === "error" && r.message.includes('override "usage.prompt_tokens"'),
      ),
    ).toBe(true);
  });

  it("error: finishReason as a number", () => {
    const fixtures = [makeFixture({ response: { content: "hi", finishReason: 42 as never } })];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes('override "finishReason"')),
    ).toBe(true);
  });

  it("rejects non-string id", () => {
    const fixtures = [makeFixture({ response: { content: "hi", id: 123 as never } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes('override "id"'))).toBe(
      true,
    );
  });

  it("rejects non-string model", () => {
    const fixtures = [makeFixture({ response: { content: "hi", model: true as never } })];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes('override "model"')),
    ).toBe(true);
  });

  it("rejects non-string role", () => {
    const fixtures = [makeFixture({ response: { content: "hi", role: 42 as never } })];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes('override "role"')),
    ).toBe(true);
  });

  it("rejects non-string systemFingerprint", () => {
    const fixtures = [
      makeFixture({ response: { content: "hi", systemFingerprint: null as never } }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) => r.severity === "error" && r.message.includes('override "systemFingerprint"'),
      ),
    ).toBe(true);
  });

  it("rejects negative created", () => {
    const fixtures = [makeFixture({ response: { content: "hi", created: -1 } })];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes('override "created"')),
    ).toBe(true);
  });

  it("rejects usage as array", () => {
    const fixtures = [makeFixture({ response: { content: "hi", usage: [1, 2, 3] as never } })];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes('override "usage"')),
    ).toBe(true);
  });

  it("rejects usage as null", () => {
    const fixtures = [makeFixture({ response: { content: "hi", usage: null as never } })];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes('override "usage"')),
    ).toBe(true);
  });

  it("warns about unknown fields on response", () => {
    // A response with only a typo field like "finishreason" (no content/toolCalls/error)
    // is not recognized as any valid type
    const fixtures = [makeFixture({ response: { finishreason: "stop" } as never })];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes("not a recognized type")),
    ).toBe(true);
  });

  it("warns about unknown fields on ContentWithToolCallsResponse", () => {
    // A CWTC with an extra typo field still validates the known parts
    const fixtures = [
      makeFixture({
        response: {
          content: "hi",
          toolCalls: [{ name: "fn", arguments: "{}" }],
          finishreason: "stop",
        } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    // No error — the CWTC is valid; extra fields are silently ignored
    const errors = results.filter((r) => r.severity === "error");
    expect(errors).toHaveLength(0);
  });

  it("warns on empty content in ContentWithToolCallsResponse", () => {
    // CWTC with empty content triggers the TextResponse empty-content error
    // since isTextResponse also matches
    const fixtures = [
      makeFixture({
        response: {
          content: "",
          toolCalls: [{ name: "fn", arguments: "{}" }],
        },
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("empty"))).toBe(true);
  });

  it("rejects empty toolCalls in ContentWithToolCallsResponse", () => {
    const fixtures = [
      makeFixture({
        response: {
          content: "hi",
          toolCalls: [],
        },
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.message.includes("empty"))).toBe(true);
  });

  it("rejects missing tool name in ContentWithToolCallsResponse", () => {
    const fixtures = [
      makeFixture({
        response: {
          content: "hi",
          toolCalls: [{ name: "", arguments: "{}" }],
        },
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("name is empty"))).toBe(
      true,
    );
  });

  it("rejects invalid JSON arguments in ContentWithToolCallsResponse", () => {
    const fixtures = [
      makeFixture({
        response: {
          content: "hi",
          toolCalls: [{ name: "fn", arguments: "not json" }],
        },
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes("not valid JSON")),
    ).toBe(true);
  });

  it("rejects non-string reasoning in ContentWithToolCallsResponse", () => {
    const fixtures = [
      makeFixture({
        response: {
          content: "hi",
          toolCalls: [{ name: "fn", arguments: "{}" }],
          reasoning: 123,
        } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) => r.severity === "error" && r.message.includes("reasoning must be a string"),
      ),
    ).toBe(true);
  });

  it("rejects non-array webSearches in ContentWithToolCallsResponse", () => {
    const fixtures = [
      makeFixture({
        response: {
          content: "hi",
          toolCalls: [{ name: "fn", arguments: "{}" }],
          webSearches: "not-array",
        } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(
      results.some(
        (r) => r.severity === "error" && r.message.includes("webSearches must be an array"),
      ),
    ).toBe(true);
  });

  it("warns about unknown usage fields", () => {
    // Usage with a typo field — all fields are validated as numbers, and promt_tokens
    // is treated as a number field (just an unfamiliar name, still accepted if numeric)
    const fixtures = [
      makeFixture({
        response: { content: "hi", usage: { promt_tokens: 10 } as never },
      }),
    ];
    const results = validateFixtures(fixtures);
    // No error — unknown numeric fields in usage are silently accepted
    const usageErrors = results.filter(
      (r) => r.severity === "error" && r.message.includes("promt_tokens"),
    );
    expect(usageErrors).toHaveLength(0);
  });

  it("rejects non-string id on ToolCallResponse", () => {
    const fixtures = [
      makeFixture({
        response: {
          toolCalls: [{ name: "fn", arguments: "{}" }],
          id: 123,
        } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes('override "id"'))).toBe(
      true,
    );
  });

  it("warns about unknown fields on ToolCallResponse", () => {
    // ToolCallResponse with extra typo field — silently ignored since toolCalls is valid
    const fixtures = [
      makeFixture({
        response: {
          toolCalls: [{ name: "fn", arguments: "{}" }],
          finishreason: "tool_calls",
        } as never,
      }),
    ];
    const results = validateFixtures(fixtures);
    // No error — the ToolCallResponse is valid; extra fields are silently ignored
    const errors = results.filter((r) => r.severity === "error");
    expect(errors).toHaveLength(0);
  });

  it("accepts valid overrides without errors", () => {
    const fixtures = [
      makeFixture({
        response: {
          content: "hi",
          id: "chatcmpl-123",
          created: 1700000000,
          model: "gpt-4",
          finishReason: "stop",
          role: "assistant",
          systemFingerprint: "fp_abc",
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        },
      }),
    ];
    const results = validateFixtures(fixtures);
    // No override-related errors
    const overrideErrors = results.filter(
      (r) => r.severity === "error" && r.message.includes("override"),
    );
    expect(overrideErrors).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ *
 *  Auto-stringify: object arguments / content in fixture files        *
 * ------------------------------------------------------------------ */

/** Narrow a fixture tool call to a function call; fails loudly on a missing or custom call. */
function functionCall(tc: FixtureToolCall | undefined): ToolCall {
  if (tc === undefined) throw new Error("expected a tool call, got none");
  if (tc.type === "custom") throw new Error(`expected a function call, got custom "${tc.name}"`);
  return tc;
}

describe("validateFixtures: non-streaming timing flags must be booleans", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  for (const flag of ["nonStreamingTimingAllProviders", "nonStreamingTiming"] as const) {
    for (const bad of ["true", 1, null] as const) {
      it(`warns on ${flag}: ${JSON.stringify(bad)} loaded from a file, and keeps the value`, () => {
        const filePath = writeJson(tmpDir, `${flag}.json`, {
          fixtures: [{ match: { userMessage: "hi" }, response: { content: "Hello" }, [flag]: bad }],
        });
        const fixtures = loadFixtureFile(filePath);
        expect(fixtures).toHaveLength(1);
        // The loader passes the value through unchanged (not coerced, not dropped).
        expect(fixtures[0][flag]).toBe(bad);
        const results = validateFixtures(fixtures);
        expect(results).toEqual([
          {
            severity: "warning",
            fixtureIndex: 0,
            message: `${flag} must be a boolean, got ${typeof bad} — the opt-in is ignored`,
          },
        ]);
      });
    }

    for (const good of [true, false]) {
      it(`does not warn on ${flag}: ${good}`, () => {
        expect(validateFixtures([makeFixture({ [flag]: good })])).toEqual([]);
      });
    }
  }
});

describe("auto-stringify JSON objects in fixture entries", () => {
  it("stringifies object arguments in toolCalls", () => {
    const entry: FixtureFileEntry = {
      match: { userMessage: "test" },
      response: {
        toolCalls: [{ name: "get_weather", arguments: { city: "SF", temp: 72 } }],
      },
    };
    const fixture = entryToFixture(entry);
    const tc = functionCall((fixture.response as ToolCallResponse).toolCalls[0]);
    expect(tc.arguments).toBe('{"city":"SF","temp":72}');
  });

  it("leaves string arguments unchanged (backward compat)", () => {
    const entry: FixtureFileEntry = {
      match: { userMessage: "test" },
      response: {
        toolCalls: [{ name: "get_weather", arguments: '{"city":"SF"}' }],
      },
    };
    const fixture = entryToFixture(entry);
    const tc = functionCall((fixture.response as ToolCallResponse).toolCalls[0]);
    expect(tc.arguments).toBe('{"city":"SF"}');
  });

  it("stringifies object content (structured output)", () => {
    const entry: FixtureFileEntry = {
      match: { userMessage: "test" },
      response: {
        content: { result: "success", score: 42 },
      },
    };
    const fixture = entryToFixture(entry);
    expect((fixture.response as TextResponse).content).toBe('{"result":"success","score":42}');
  });

  it("leaves string content unchanged", () => {
    const entry: FixtureFileEntry = {
      match: { userMessage: "test" },
      response: { content: "Hello, world!" },
    };
    const fixture = entryToFixture(entry);
    expect((fixture.response as TextResponse).content).toBe("Hello, world!");
  });

  it("entryToFixture preserves context field", () => {
    const entry: FixtureFileEntry = {
      match: { context: "my-ctx", userMessage: "hi" },
      response: { content: "ok" },
    };
    const fixture = entryToFixture(entry);
    expect(fixture.match.context).toBe("my-ctx");
  });

  it("passes systemMessage through entryToFixture", () => {
    const entry: FixtureFileEntry = {
      match: { userMessage: "test", systemMessage: "name=Atai" },
      response: { content: "ok" },
    };
    const fixture = entryToFixture(entry);
    expect(fixture.match.systemMessage).toBe("name=Atai");
  });

  it("passes toolResultContains through entryToFixture", () => {
    const entry: FixtureFileEntry = {
      match: { toolCallId: "call_x", toolResultContains: '"cancelled"' },
      response: { content: "ok" },
    };
    const fixture = entryToFixture(entry);
    expect(fixture.match.toolResultContains).toBe('"cancelled"');
  });

  it("stringifies nested objects in arguments", () => {
    const entry: FixtureFileEntry = {
      match: { userMessage: "test" },
      response: {
        toolCalls: [
          {
            name: "complex_call",
            arguments: { outer: { inner: [1, 2, 3] }, flag: true },
          },
        ],
      },
    };
    const fixture = entryToFixture(entry);
    const tc = functionCall((fixture.response as ToolCallResponse).toolCalls[0]);
    expect(tc.arguments).toBe('{"outer":{"inner":[1,2,3]},"flag":true}');
  });

  it("handles content + toolCalls response with both object fields", () => {
    const entry: FixtureFileEntry = {
      match: { userMessage: "test" },
      response: {
        content: { summary: "done" },
        toolCalls: [{ name: "save", arguments: { id: 1 } }],
      },
    };
    const fixture = entryToFixture(entry);
    const resp = fixture.response as ContentWithToolCallsResponse;
    expect(resp.content).toBe('{"summary":"done"}');
    expect(functionCall(resp.toolCalls?.[0]).arguments).toBe('{"id":1}');
  });

  it("preserves ResponseOverrides fields through normalization", () => {
    const entry: FixtureFileEntry = {
      match: { userMessage: "test" },
      response: {
        content: { key: "value" },
        id: "custom-id",
        model: "custom-model",
        created: 1234567890,
        finishReason: "stop",
        role: "assistant",
        systemFingerprint: "fp-123",
        phase: "final_answer",
        usage: { prompt_tokens: 10 },
      },
    };
    const fixture = entryToFixture(entry);
    const r = fixture.response;
    if (typeof r === "function" || !isTextResponse(r)) throw new Error("expected text response");
    expect(r.content).toBe('{"key":"value"}'); // stringified
    expect(r.id).toBe("custom-id");
    expect(r.model).toBe("custom-model");
    expect(r.created).toBe(1234567890);
    expect(r.finishReason).toBe("stop");
    expect(r.role).toBe("assistant");
    expect(r.systemFingerprint).toBe("fp-123");
    expect(r.phase).toBe("final_answer");
    expect(r.usage).toEqual({ prompt_tokens: 10 });
  });

  it("stringifies array content", () => {
    const entry: FixtureFileEntry = {
      match: { userMessage: "test" },
      response: { content: [1, 2, 3] as never },
    };
    const fixture = entryToFixture(entry);
    expect((fixture.response as TextResponse).content).toBe("[1,2,3]");
  });

  it("passes null content through unchanged", () => {
    const entry: FixtureFileEntry = {
      match: { userMessage: "test" },
      response: { content: null as never },
    };
    const fixture = entryToFixture(entry);
    expect((fixture.response as TextResponse).content).toBeNull();
  });

  it("stringifies array arguments in toolCalls", () => {
    const entry: FixtureFileEntry = {
      match: { userMessage: "test" },
      response: {
        toolCalls: [{ name: "fn", arguments: [1, 2] as never }],
      },
    };
    const fixture = entryToFixture(entry);
    const tc = functionCall((fixture.response as ToolCallResponse).toolCalls[0]);
    expect(tc.arguments).toBe("[1,2]");
  });

  it("null arguments pass through unchanged", () => {
    const entry: FixtureFileEntry = {
      match: { userMessage: "test" },
      response: {
        toolCalls: [{ name: "fn", arguments: null as never }],
      },
    };
    const fixture = entryToFixture(entry);
    const tc = functionCall((fixture.response as ToolCallResponse).toolCalls[0]);
    expect(tc.arguments).toBeNull();
  });

  it("mixed string/object arguments", () => {
    const entry: FixtureFileEntry = {
      match: { userMessage: "test" },
      response: {
        toolCalls: [
          { name: "fn1", arguments: '{"a":1}' },
          { name: "fn2", arguments: { b: 2 } },
        ],
      },
    };
    const fixture = entryToFixture(entry);
    const tcs = (fixture.response as ToolCallResponse).toolCalls.map(functionCall);
    expect(tcs[0].arguments).toBe('{"a":1}');
    expect(tcs[1].arguments).toBe('{"b":2}');
  });

  it("does not mutate the original entry object", () => {
    const args = { city: "SF" };
    const entry: FixtureFileEntry = {
      match: { userMessage: "test" },
      response: {
        toolCalls: [{ name: "get_weather", arguments: args }],
      },
    };
    entryToFixture(entry);
    // Original object should be untouched
    expect(typeof args).toBe("object");
    expect(args.city).toBe("SF");
  });

  it("end-to-end: JSON round-trip through serialize + parse + entryToFixture", () => {
    // Simulate the full JSON file round-trip: author writes JSON with object
    // arguments, it gets serialized to disk, parsed back, and loaded.
    const fixtureData = {
      fixtures: [
        {
          match: { userMessage: "weather" },
          response: {
            toolCalls: [{ name: "get_weather", arguments: { city: "SF", temp: 72 } }],
          },
        },
        {
          match: { userMessage: "structured" },
          response: {
            content: { answer: 42, nested: { key: "val" } },
          },
        },
      ],
    };
    // Serialize -> parse (same as writing JSON to disk and reading it back)
    const parsed = JSON.parse(JSON.stringify(fixtureData)) as { fixtures: FixtureFileEntry[] };
    const fixtures = parsed.fixtures.map((entry) => entryToFixture(entry));

    expect(fixtures).toHaveLength(2);

    const tc = functionCall((fixtures[0].response as ToolCallResponse).toolCalls[0]);
    expect(tc.arguments).toBe('{"city":"SF","temp":72}');

    expect((fixtures[1].response as TextResponse).content).toBe(
      '{"answer":42,"nested":{"key":"val"}}',
    );
  });
});

// ---------------------------------------------------------------------------
// Fixture chaos bounds go through the ONE chaos table (F5). Before, a
// hand-rolled range check let `latencyMs: 1.5` validate while the CLI flag and
// the request header rejected it, and the runtime then rejected the fixture
// value on every request.
// ---------------------------------------------------------------------------

describe("validateFixtures chaos bounds match parseChaosField", () => {
  it("error: chaos.latencyMs is fractional", () => {
    const fixtures = [makeFixture({ chaos: { latencyMs: 1.5 } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("latencyMs"))).toBe(
      true,
    );
  });

  it("error: chaos.latencyMs is out of range", () => {
    const fixtures = [makeFixture({ chaos: { latencyMs: 30001 } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("latencyMs"))).toBe(
      true,
    );
  });

  it("error: chaos.rateLimitRate is > 1", () => {
    const fixtures = [makeFixture({ chaos: { rateLimitRate: 1.5 } })];
    const results = validateFixtures(fixtures);
    expect(results.some((r) => r.severity === "error" && r.message.includes("rateLimitRate"))).toBe(
      true,
    );
  });

  it("no error: integer latencyMs and in-range rateLimitRate", () => {
    const fixtures = [makeFixture({ chaos: { latencyMs: 30000, rateLimitRate: 1 } })];
    expect(validateFixtures(fixtures)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// ALL five chaos fields go through the ONE chaos table (G6). Before, only
// `rateLimitRate` and `latencyMs` did; `dropRate`, `malformedRate` and
// `disconnectRate` kept a hand-rolled `< 0 || > 1` check, so `NaN`, `-0` and a
// numeric STRING all validated clean and were then rejected on every request.
// ---------------------------------------------------------------------------

describe("validateFixtures: every chaos field uses parseChaosField", () => {
  const chaos = (c: { [K in keyof NonNullable<Fixture["chaos"]>]?: unknown }) =>
    // @ts-expect-error Deliberately malformed runtime input exercises validation.
    makeFixture({ chaos: c });

  it("error: chaos.dropRate is a numeric string", () => {
    const results = validateFixtures([chaos({ dropRate: "0.5" })]);
    expect(results.some((r) => r.severity === "error" && r.message.includes("dropRate"))).toBe(
      true,
    );
  });

  it("error: chaos.dropRate is NaN", () => {
    const results = validateFixtures([chaos({ dropRate: NaN })]);
    expect(results.some((r) => r.severity === "error" && r.message.includes("dropRate"))).toBe(
      true,
    );
  });

  it("error: chaos.malformedRate is negative zero", () => {
    const results = validateFixtures([chaos({ malformedRate: -0 })]);
    expect(results.some((r) => r.severity === "error" && r.message.includes("malformedRate"))).toBe(
      true,
    );
  });

  it("error: chaos.disconnectRate is a numeric string", () => {
    const results = validateFixtures([chaos({ disconnectRate: "1" })]);
    expect(
      results.some((r) => r.severity === "error" && r.message.includes("disconnectRate")),
    ).toBe(true);
  });

  it("no error: in-range numeric rates on all five fields", () => {
    const fixtures = [
      chaos({
        dropRate: 0,
        malformedRate: 0.5,
        disconnectRate: 1,
        rateLimitRate: 0.25,
        latencyMs: 10,
      }),
    ];
    expect(validateFixtures(fixtures)).toHaveLength(0);
  });
});

// Authored minimal startup/close flow; full provider projections are exercised by
// the external public registration proof and the Live replay integration suite.
function liveRegistrationFixture(): Fixture & { response: LiveFixtureResponse } {
  const configuration = {
    model: "gpt-live-1",
    audio: { format: { type: "audio/pcm", rate: 24000 } },
    delegation: { type: "client" },
  };
  const session = { ...configuration, id: "session-1", expires_at: 123, status: "active" };
  return {
    match: { endpoint: "openai-live" },
    response: {
      live: {
        version: 1,
        model: "gpt-live-1",
        mode: "client",
        audio: { encoding: "pcm16le", sampleRateHz: 24000, channels: 1 },
        configuration,
        entries: [
          {
            direction: "client",
            atMs: 0,
            event: { type: "session.start", session: configuration },
          },
          {
            direction: "server",
            atMs: 1,
            barrier: { command: 1, audioBytes: 0 },
            event: { type: "session.started", event_id: "event-1", session },
          },
          { direction: "client", atMs: 2, event: { type: "session.close" } },
          {
            direction: "server",
            atMs: 3,
            barrier: { command: 2, audioBytes: 0 },
            event: {
              type: "session.closed",
              event_id: "event-2",
              session,
              usage: { seconds: 0 },
              reason: "close_requested",
            },
          },
        ],
        bindings: [
          { entry: 1, pointer: "/event_id", name: "event-1", owner: "server", action: "define" },
          {
            entry: 1,
            pointer: "/session/id",
            name: "session-1",
            owner: "server",
            action: "define",
          },
          { entry: 3, pointer: "/event_id", name: "event-2", owner: "server", action: "define" },
          {
            entry: 3,
            pointer: "/session/id",
            name: "session-1",
            owner: "server",
            action: "reference",
          },
        ],
        capture: { source: "authored", complete: true, terminalEntry: 3 },
      },
    },
  };
}

const registerLive = {
  addFixture: (mock: LLMock, fixture: Fixture) => mock.addFixture(fixture),
  addFixtures: (mock: LLMock, fixture: Fixture) => mock.addFixtures([fixture]),
  prependFixture: (mock: LLMock, fixture: Fixture) => mock.prependFixture(fixture),
  on: (mock: LLMock, fixture: Fixture) => mock.on(fixture.match, fixture.response),
  json: (mock: LLMock, fixture: Fixture) => mock.addFixturesFromJSON(JSON.stringify([fixture])),
};

describe("Live public registration", () => {
  it.each([false, true])("defers Live factory response validation (async=%s)", (asyncFactory) => {
    const { match, response } = liveRegistrationFixture();
    let calls = 0;
    const factory = () => {
      calls++;
      return asyncFactory ? Promise.resolve(response) : response;
    };
    expect(validateFixtures([{ match, response: factory }])).toEqual([]);
    expect(calls).toBe(0);
    expect(
      validateFixtures([
        { match: { ...match, sequenceIndex: -1 }, response: factory, latency: -1 },
      ]),
    ).toEqual([
      { severity: "error", fixtureIndex: 0, message: "latency must be >= 0" },
      {
        severity: "error",
        fixtureIndex: 0,
        message: "match.sequenceIndex must be a non-negative integer",
      },
    ]);
    expect(calls).toBe(0);
  });

  it.each(Object.entries(registerLive))(
    "%s validates and clones Live transcripts",
    (_name, register) => {
      const fixture = liveRegistrationFixture();
      const mock = register(new LLMock(), fixture);
      expect(mock.getFixtures()[0].response).toEqual(fixture.response);
      fixture.response.live.entries[0].event.type = "mutated";
      expect(mock.getFixtures()[0].response).not.toEqual(fixture.response);
    },
  );

  it.each(Object.entries(registerLive))(
    "%s rejects a future barrier before insertion",
    (_name, register) => {
      const fixture = liveRegistrationFixture();
      fixture.response.live.entries[1].barrier = { command: 999999, audioBytes: 0 };
      const mock = new LLMock();
      expect(() => register(mock, fixture)).toThrow(/entries\[1\].*barrier/);
      expect(mock.getFixtures()).toHaveLength(0);
    },
  );

  it("onLive retains match/options and selects the Live endpoint", () => {
    const fixture = liveRegistrationFixture();
    const mock = new LLMock().onLive({ model: /gpt-live/ }, fixture.response.live, {
      replaySpeed: 2,
    });
    expect(mock.getFixtures()[0]).toMatchObject({
      match: { endpoint: "openai-live", model: /gpt-live/ },
      replaySpeed: 2,
    });
  });

  it("validates files and rejects malformed Live transcripts", () => {
    const dir = makeTmpDir();
    try {
      const fixture = liveRegistrationFixture();
      const path = writeJson(dir, "live.json", { fixtures: [fixture] });
      expect(new LLMock().loadFixtureFile(path).getFixtures()).toHaveLength(1);
      fixture.response.live.entries[1].barrier = { command: 999999, audioBytes: 0 };
      writeJson(dir, "live.json", { fixtures: [fixture] });
      expect(() => new LLMock().loadFixtureFile(path)).toThrow(/entries\[1\].*barrier/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(Object.entries(registerLive))("%s applies server Live limits", (_name, register) => {
    expect(() =>
      register(new LLMock({ live: { maxDurationMs: 1 } }), liveRegistrationFixture()),
    ).toThrow(/atMs/);
  });

  it("rejects cycles through the runtime builder", () => {
    const fixture = liveRegistrationFixture();
    fixture.response.live.configuration.cycle = fixture.response.live.configuration;
    expect(() => new LLMock().addFixture(fixture)).toThrow(/cycl/i);
  });

  it("reports malformed Live through the public validator", () => {
    const fixture = liveRegistrationFixture();
    fixture.response.live.entries[1].barrier = { command: 999999, audioBytes: 0 };
    expect(validateFixtures([fixture])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: "error",
          message: expect.stringMatching(/entries\[1\].*barrier/),
        }),
      ]),
    );
  });

  it("isolates Live from other endpoints, factories and model mismatches", () => {
    const fixture = liveRegistrationFixture();
    const req: ChatCompletionRequest = {
      model: "gpt-live-1",
      messages: [],
      _endpointType: "openai-live",
    };
    expect(matchFixture([fixture], req)).toBe(fixture);
    expect(matchFixture([{ ...fixture, match: {} }], req)).toBeNull();
    expect(matchFixture([{ match: {}, response: () => ({ content: "chat" }) }], req)).toBeNull();
    expect(
      matchFixture([{ match: { endpoint: "openai-live" }, response: { content: "chat" } }], req),
    ).toBeNull();
    expect(matchFixture([fixture], { ...req, model: "wrong" })).toBeNull();
    expect(matchFixture([{ ...fixture, match: {} }], { ...req, _endpointType: "chat" })).toBeNull();
  });
});
