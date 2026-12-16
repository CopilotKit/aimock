import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher,
  type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Fixture } from "./types.js";
import type { Logger } from "./logger.js";
import { clearFixtureQueue, type ValidationResult } from "./fixture-loader.js";

const DEBOUNCE_MS = 500;

/**
 * macOS readiness probe. A recursive `fs.watch` there is FSEvents, and FSEvents
 * starts to deliver a moment after `watch()` returns: tens of ms on an idle
 * machine, over 2 s under heavy filesystem activity elsewhere. A change in that
 * window produces no event at all. libuv folds every FSEvents watcher of the
 * process into one shared stream, so an event for a file written into a private
 * temp dir proves that the fixture watcher is live too. Closing the probe watcher
 * rebuilds that stream and opens the blind window again, so it stays open until
 * `close()`. Nothing is ever written into the fixture path. A single fixture file
 * is watched with kqueue, live when `watch()` returns, so it needs no probe.
 *
 * The wait is capped at 2 s: idle-machine readiness was measured at 0.05-0.7 s,
 * moderate load at 0.8-2.1 s, heavy load at 3-9.4 s. Past the cap, waiting buys
 * nothing: the periodic recheck reloads a change made after `ready` within about
 * 2 s (one interval plus the debounce) whether or not FSEvents is live yet.
 */
const PROBE_INTERVAL_MS = 25;
const READY_TIMEOUT_MS = 2000;
const PROBE_FILE = /^p\d+$/;

/**
 * Periodic recheck. FSEvents (and inotify, on queue overflow) can drop events
 * under heavy filesystem load elsewhere, with nothing delivered to say so: a
 * watcher live for seconds was measured losing 5 of 6 deletes. So for the life
 * of the watcher the fixture tree is stat-ed (no file is read) every interval
 * and compared with the last snapshot; a difference takes the same debounced
 * reload as an event. 1.5 s bounds a dropped change to about 2 s with the
 * debounce, at a measured idle cost well under 1% of a core for 50 files.
 */
const RECHECK_INTERVAL_MS = 1500;
/** Past this many entries the recheck stops (events only), to bound its work. */
const RECHECK_MAX_ENTRIES = 10_000;
const TOO_MANY = new Error("too many entries");

/**
 * Every file under `root` (directories are walked, not listed), with a
 * signature that changes when the file changes; null past `limit` entries. A
 * directory alone holds no fixtures: one added or removed shows as the files
 * in it. And a recorder's new directory, holding only a file MR13 ignores,
 * must not reload through the recheck.
 */
function snapshot(root: string, limit = Infinity): Map<string, string> | null {
  const out = new Map<string, string>();
  let seen = 0;
  const walk = (path: string, st: Stats): void => {
    if (++seen > limit) throw TOO_MANY;
    if (!st.isDirectory()) {
      out.set(path, `${st.size}:${st.mtimeMs}:${st.ino}`);
      return;
    }
    let names: string[];
    try {
      names = readdirSync(path);
    } catch {
      return;
    }
    for (const name of names) {
      const child = join(path, name);
      try {
        walk(child, lstatSync(child));
      } catch (err) {
        if (err === TOO_MANY) throw err;
        /* gone between readdir and lstat */
      }
    }
  };
  try {
    walk(root, statSync(root));
  } catch (err) {
    if (err === TOO_MANY) return null;
    /* gone or unreadable: an empty snapshot */
  }
  return out;
}

/** Paths in only one snapshot, or with a different signature in each. */
function changedPaths(before: Map<string, string>, after: Map<string, string>): string[] {
  const changed: string[] = [];
  for (const [path, sig] of before) if (after.get(path) !== sig) changed.push(path);
  for (const path of after.keys()) if (!before.has(path)) changed.push(path);
  return changed;
}

export function watchFixtures(
  fixturePath: string,
  fixtures: Fixture[],
  loadFn: () => Fixture[],
  opts: {
    logger: Logger;
    validate?: boolean;
    validateFn?: (fixtures: Fixture[]) => ValidationResult[];
    /** MR13: an event for a path this returns true for does not reload. */
    ignore?: (absPath: string) => boolean;
  },
): {
  close: () => void;
  /**
   * Resolves once `fixturePath` is watched live. A change made before that
   * point is found by comparison with a snapshot taken before `watch()`, and
   * reloads once; from then on a periodic recheck catches any change whose
   * file event the OS dropped.
   */
  ready: Promise<void>;
  /**
   * True while the periodic recheck covers every file (it is on, or starts at
   * `ready`); false once it stopped past the entry cap, on error or on close.
   */
  rechecking: () => boolean;
} {
  const { logger, validate, validateFn, ignore } = opts;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  // The tree as last seen by a reload, the startup reconcile or a recheck.
  let baseline: Map<string, string> | null = null;
  let recheckTimer: ReturnType<typeof setInterval> | null = null;
  let recheckCapped = false;

  function stopRecheck() {
    if (recheckTimer) clearInterval(recheckTimer);
    recheckTimer = null;
  }

  /** Reload once if anything outside `ignore` differs from `baseline`; move it. */
  function recheck(): void {
    if (closed || !baseline) return;
    const now = snapshot(fixturePath, RECHECK_MAX_ENTRIES);
    if (!now) {
      logger.warn(
        `${fixturePath} has over ${RECHECK_MAX_ENTRIES} entries; periodic recheck stopped, reloads rely on file events only`,
      );
      recheckCapped = true;
      stopRecheck();
      return;
    }
    const changed = changedPaths(baseline, now);
    baseline = now;
    if (changed.some((path) => !ignored(path))) {
      logger.debug(`${changed.length} path(s) changed since the last check`);
      scheduleReload();
    }
  }

  function reload() {
    // What this reload reads is now the baseline: a recheck after it does not
    // reload again for a change an event already reloaded.
    if (baseline) baseline = snapshot(fixturePath, RECHECK_MAX_ENTRIES) ?? baseline;
    // Before `ready`, move the startup snapshot so the reconcile does not reload twice.
    else before = snapshot(fixturePath) ?? before;
    logger.info(`File changed — reloading fixtures from ${fixturePath}...`);

    let newFixtures: Fixture[];
    try {
      newFixtures = loadFn();
    } catch (err) {
      logger.error("Failed to reload fixtures:", err);
      logger.error("Previous fixtures remain active. Fix the error and save again to retry.");
      return;
    }

    if (newFixtures.length === 0 && fixtures.length > 0) {
      logger.warn(
        "Reload produced 0 fixtures — keeping previous fixtures. Check fixture file for errors.",
      );
      return;
    }

    if (validate && validateFn) {
      const results = validateFn(newFixtures);
      const errors = results.filter((r) => r.severity === "error");
      const warnings = results.filter((r) => r.severity === "warning");

      for (const w of warnings) {
        logger.warn(`Fixture ${w.fixtureIndex}: ${w.message}`);
      }

      if (errors.length > 0) {
        for (const e of errors) {
          logger.error(`Fixture ${e.fixtureIndex}: ${e.message}`);
        }
        logger.error(`${errors.length} validation error(s) — keeping previous fixtures`);
        return;
      }
    }

    // Replace in-place to preserve array reference identity. Same door as
    // reset: a one-shot claim parked across the reload must not re-arm into it.
    clearFixtureQueue(fixtures);
    fixtures.push(...newFixtures);
    logger.info(`Reloaded ${newFixtures.length} fixture(s)`);
  }

  function scheduleReload() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(reload, DEBOUNCE_MS);
  }

  function ignored(absPath: string): boolean {
    if (!ignore) return false;
    try {
      return ignore(absPath);
    } catch {
      return false; /* a failing ignore never kills the watcher: reload */
    }
  }

  let before = snapshot(fixturePath) ?? new Map<string, string>();

  const watcher: FSWatcher = watch(fixturePath, { recursive: true }, (_event, filename) => {
    if (filename && ignored(join(fixturePath, filename))) return;
    scheduleReload();
  });

  watcher.on("error", (err: Error) => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
    closed = true; // no reconcile or recheck either: auto-reload has stopped
    stopRecheck();
    try {
      watcher.close();
    } catch {
      /* already dead */
    }
    logger.error(`File watcher error on ${fixturePath}: ${err.message}`);
    logger.error("Fixture auto-reload is no longer active. Restart the server to resume watching.");
  });

  let probeDir: string | null = null;
  let probeWatcher: FSWatcher | null = null;
  let probeTimer: ReturnType<typeof setTimeout> | null = null;
  let settled = false;
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });

  /**
   * The watcher is live (or will never be): reconcile once with the snapshot
   * taken before `watch()`, start the periodic recheck, then resolve `ready`.
   */
  function settle(): void {
    if (settled) return;
    settled = true;
    if (probeTimer) clearTimeout(probeTimer);
    probeTimer = null;
    if (!closed) {
      baseline = before;
      recheck();
      recheckTimer = setInterval(recheck, RECHECK_INTERVAL_MS);
      recheckTimer.unref();
    }
    resolveReady();
  }

  let isDir = false;
  try {
    isDir = statSync(fixturePath).isDirectory();
  } catch {
    /* gone: no probe; the recheck reports nothing either */
  }
  if (process.platform !== "darwin" || !isDir) {
    // inotify, ReadDirectoryChangesW and kqueue (one file) are live when watch() returns.
    settle();
  } else {
    try {
      const dir = mkdtempSync(join(tmpdir(), "aimock-watch-ready-"));
      probeDir = dir;
      probeWatcher = watch(dir, { recursive: true }, (_event, filename) => {
        if (filename && PROBE_FILE.test(filename)) settle();
      });
      probeWatcher.on("error", () => settle());
      const deadline = Date.now() + READY_TIMEOUT_MS;
      let n = 0;
      const tick = (): void => {
        if (settled) return;
        if (Date.now() > deadline) {
          logger.debug(
            `File watcher on ${fixturePath} did not confirm it is live within ${READY_TIMEOUT_MS} ms; changes are still caught by the periodic recheck`,
          );
          settle();
          return;
        }
        try {
          writeFileSync(join(dir, `p${n++}`), "");
        } catch {
          settle();
          return;
        }
        probeTimer = setTimeout(tick, PROBE_INTERVAL_MS);
      };
      tick();
    } catch (err) {
      logger.debug(`File watcher readiness probe unavailable: ${(err as Error).message}`);
      settle();
    }
  }

  return {
    ready,
    rechecking: () => !closed && !recheckCapped,
    close() {
      closed = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      stopRecheck();
      watcher.close();
      settle();
      try {
        probeWatcher?.close();
      } catch {
        /* already dead */
      }
      if (probeDir) rmSync(probeDir, { recursive: true, force: true });
      probeDir = null;
    },
  };
}
