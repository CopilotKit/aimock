import { describe, it, expect, afterEach, vi } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  type FSWatcher,
  type WatchListener,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { watchFixtures } from "../watcher.js";
import { loadFixturesFromDir } from "../fixture-loader.js";
import { Logger } from "../logger.js";
import type { Fixture } from "../types.js";

// The real fs.watch on real files. A path in `deaf` is watched for real, but
// every event for it is dropped: what FSEvents (or an overflowed inotify)
// does under heavy filesystem load elsewhere, with nothing delivered to say so.
const fsState = vi.hoisted(() => ({
  deaf: new Set<string>(),
  /** Drop every event of the macOS readiness probe too, so `ready` waits its full cap. */
  deafProbe: false,
  watchers: [] as FSWatcher[],
  listeners: [] as WatchListener<string>[],
}));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const watch = (
    path: string,
    options: { recursive?: boolean },
    listener: WatchListener<string>,
  ) => {
    const deaf =
      fsState.deaf.has(path) ||
      (fsState.deafProbe && basename(path).startsWith("aimock-watch-ready-"));
    const w = real.watch(path, options, deaf ? () => {} : listener);
    if (deaf) {
      fsState.watchers.push(w);
      fsState.listeners.push(listener);
    }
    return w;
  };
  return { ...real, watch: watch as unknown as typeof real.watch };
});

const RECHECK_INTERVAL_MS = 1500;
const DEBOUNCE_MS = 500;
/** One recheck interval plus the debounce, and slack for a loaded machine. */
const RECHECK_BOUND_MS = RECHECK_INTERVAL_MS + DEBOUNCE_MS + 8000;
/**
 * Per test and per hook. Under heavy filesystem load an FSEvents `close()` was
 * measured blocking 1-7.6 s (it is synchronous), and each test closes two
 * watchers on top of `ready` (capped at 2 s) and a poll.
 */
const LOAD_BUDGET_MS = 60_000;

const fixture = (msg: string) => ({ match: { userMessage: msg }, response: { content: msg } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  fsState.deaf.clear();
  fsState.deafProbe = false;
  fsState.watchers.length = 0;
  fsState.listeners.length = 0;
  vi.restoreAllMocks();
}, LOAD_BUDGET_MS);

function fixtureDir(): { dir: string; a: string } {
  const dir = mkdtempSync(join(tmpdir(), "aimock-watcher-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "llm"));
  const a = join(dir, "llm", "a.json");
  writeFileSync(a, JSON.stringify({ fixtures: [fixture("a")] }));
  writeFileSync(join(dir, "llm", "b.json"), JSON.stringify({ fixtures: [fixture("b")] }));
  return { dir, a };
}

function watched(dir: string) {
  const logger = new Logger("silent");
  const fixtures: Fixture[] = loadFixturesFromDir(dir, logger);
  let loads = 0;
  const w = watchFixtures(
    dir,
    fixtures,
    () => {
      loads++;
      return loadFixturesFromDir(dir, logger);
    },
    { logger },
  );
  cleanups.push(() => w.close());
  return { w, fixtures, loads: () => loads };
}

describe("watchFixtures readiness", { timeout: LOAD_BUDGET_MS }, () => {
  it("a fixture deleted right after `ready` reloads", async () => {
    const { dir, a } = fixtureDir();
    const { w, fixtures } = watched(dir);
    await w.ready;
    unlinkSync(a);
    await expect.poll(() => fixtures.length, { timeout: RECHECK_BOUND_MS }).toBe(1);
  });

  it("a fixture edited right after `ready` reloads", async () => {
    const { dir, a } = fixtureDir();
    const { w, fixtures } = watched(dir);
    await w.ready;
    writeFileSync(a, JSON.stringify({ fixtures: [fixture("a"), fixture("again")] }));
    await expect.poll(() => fixtures.length, { timeout: RECHECK_BOUND_MS }).toBe(3);
  });

  it("a fixture edited before the watcher is live still reloads, once", async () => {
    const { dir, a } = fixtureDir();
    const { w, fixtures, loads } = watched(dir);
    writeFileSync(a, JSON.stringify({ fixtures: [fixture("a"), fixture("again")] }));
    await w.ready;
    await expect.poll(() => fixtures.length, { timeout: RECHECK_BOUND_MS }).toBe(3);
    await sleep(2 * RECHECK_INTERVAL_MS);
    expect(loads()).toBe(1);
  });

  it("does not reload when nothing changed, and writes nothing into the fixture dir", async () => {
    const { dir } = fixtureDir();
    const before = readdirSync(dir, { recursive: true }).sort();
    const { w, loads } = watched(dir);
    await w.ready;
    await sleep(2 * RECHECK_INTERVAL_MS + DEBOUNCE_MS);
    expect(loads()).toBe(0);
    expect(readdirSync(dir, { recursive: true }).sort()).toEqual(before);
  });

  it("a reload before the watcher is live is not repeated by the startup reconcile", async () => {
    // macOS: with the probe deaf, `ready` waits its full cap, so the event's
    // debounced reload runs first. Elsewhere `ready` is immediate and this
    // only checks the single reload.
    const { dir, a } = fixtureDir();
    fsState.deaf.add(dir);
    fsState.deafProbe = true;
    const { w, fixtures, loads } = watched(dir);
    writeFileSync(a, JSON.stringify({ fixtures: [fixture("a"), fixture("again")] }));
    fsState.listeners[0]("change", join("llm", "a.json"));
    await expect.poll(() => fixtures.length, { timeout: RECHECK_BOUND_MS }).toBe(3);
    await w.ready;
    await sleep(DEBOUNCE_MS + 500);
    expect(loads()).toBe(1);
  });

  it("close() before the watcher is live resolves `ready` without a reload", async () => {
    const { dir, a } = fixtureDir();
    const { w, loads } = watched(dir);
    writeFileSync(a, JSON.stringify({ fixtures: [] }));
    w.close();
    await w.ready;
    await sleep(RECHECK_INTERVAL_MS + DEBOUNCE_MS);
    expect(loads()).toBe(0);
  });
});

describe("watchFixtures periodic recheck", { timeout: LOAD_BUDGET_MS }, () => {
  it("an edit whose file event was dropped reloads within one interval", async () => {
    const { dir, a } = fixtureDir();
    fsState.deaf.add(dir);
    const { w, fixtures, loads } = watched(dir);
    await w.ready;
    writeFileSync(a, JSON.stringify({ fixtures: [fixture("a"), fixture("again")] }));
    await expect.poll(() => fixtures.length, { timeout: RECHECK_BOUND_MS }).toBe(3);
    expect(loads()).toBe(1);
  });

  it("a delete whose file event was dropped reloads within one interval", async () => {
    const { dir, a } = fixtureDir();
    fsState.deaf.add(dir);
    const { w, fixtures } = watched(dir);
    await w.ready;
    unlinkSync(a);
    await expect.poll(() => fixtures.length, { timeout: RECHECK_BOUND_MS }).toBe(1);
  });

  it("a change seen by both a file event and the recheck reloads once", async () => {
    // Drive both sides by hand: the file event, then a recheck after its reload.
    const realSetInterval = globalThis.setInterval;
    let recheck: (() => void) | null = null;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
      if (ms !== RECHECK_INTERVAL_MS) return realSetInterval(fn, ms);
      recheck = fn;
      return realSetInterval(() => {}, 2 ** 30);
    }) as typeof setInterval);
    const { dir, a } = fixtureDir();
    fsState.deaf.add(dir);
    const { w, fixtures, loads } = watched(dir);
    await w.ready;
    expect(recheck).not.toBeNull();
    writeFileSync(a, JSON.stringify({ fixtures: [fixture("a"), fixture("again")] }));
    fsState.listeners[0]("change", join("llm", "a.json"));
    await expect.poll(() => fixtures.length, { timeout: RECHECK_BOUND_MS }).toBe(3);
    recheck!();
    await sleep(DEBOUNCE_MS + 500);
    expect(loads()).toBe(1);
  });

  it("the recheck timer never holds the process open, and close() clears it", async () => {
    const setSpy = vi.spyOn(globalThis, "setInterval");
    const clearSpy = vi.spyOn(globalThis, "clearInterval");
    const { dir } = fixtureDir();
    const { w } = watched(dir);
    await w.ready;
    const at = setSpy.mock.calls.findIndex((args) => args[1] === RECHECK_INTERVAL_MS);
    expect(at).toBeGreaterThanOrEqual(0);
    const timer = setSpy.mock.results[at].value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    w.close();
    expect(clearSpy).toHaveBeenCalledWith(timer);
  });

  it("a watcher error clears the recheck timer", async () => {
    const setSpy = vi.spyOn(globalThis, "setInterval");
    const clearSpy = vi.spyOn(globalThis, "clearInterval");
    const { dir, a } = fixtureDir();
    fsState.deaf.add(dir);
    const { w, loads } = watched(dir);
    await w.ready;
    const at = setSpy.mock.calls.findIndex((args) => args[1] === RECHECK_INTERVAL_MS);
    const timer = setSpy.mock.results[at].value as NodeJS.Timeout;
    fsState.watchers[0].emit("error", new Error("watcher died"));
    expect(clearSpy).toHaveBeenCalledWith(timer);
    unlinkSync(a);
    await sleep(RECHECK_INTERVAL_MS + DEBOUNCE_MS + 500);
    expect(loads()).toBe(0);
  });
});
