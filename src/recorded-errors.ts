/**
 * Provider errors recorded while recording is on.
 *
 * A recorded error is one answer in a sequence, never a cached answer: while
 * recording, the same request sent again (a retry) must reach the provider and
 * be recorded after it, as VCR-style recorders send every request of a fresh
 * recording to the network. So every matcher passes over these fixtures while
 * they are held here. They stay in the fixture list, and `disableRecording()`
 * releases them, so a process that records and then replays from memory gets
 * them back, in their recorded `sequenceIndex` order.
 *
 * Every recorder that saves an error answer (the LLM and media recorder, the
 * catalog GETs, a video job that ended failed) goes through
 * {@link sequenceRecordedError}, so replay plays the recorded errors once each,
 * in order, and then the answer that followed them, which keeps answering
 * repeats.
 */
import { isDeepStrictEqual } from "node:util";
import type { Fixture, FixtureMatch } from "./types.js";

const held = new WeakSet<object>();

export function holdRecordedError(fixture: object): void {
  held.add(fixture);
}

export function isHeldRecordedError(fixture: object): boolean {
  return held.has(fixture);
}

export function releaseRecordedErrors(fixtures: readonly object[]): void {
  for (const fixture of fixtures) held.delete(fixture);
}

/** Whether two matches select the same requests, `sequenceIndex` aside. */
function sameMatchCriteria(a: FixtureMatch, b: FixtureMatch): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  keys.delete("sequenceIndex");
  for (const key of keys) {
    const k = key as keyof FixtureMatch;
    if (!isDeepStrictEqual(a[k], b[k])) return false;
  }
  return true;
}

/**
 * The `sequenceIndex` for a newly recorded provider error: one past the
 * highest index among sequenced fixtures with the same match (loaded or
 * recorded earlier), or 0 for the first.
 */
export function nextErrorSequenceIndex(fixtures: readonly Fixture[], match: FixtureMatch): number {
  let next = 0;
  for (const f of fixtures) {
    const index = f.match.sequenceIndex;
    if (index !== undefined && index >= next && sameMatchCriteria(f.match, match)) {
      next = index + 1;
    }
  }
  return next;
}

/**
 * Make a just-recorded error answer the next one in its request's sequence
 * and hold it from serving while recording is on. Call it before the fixture
 * is registered, so no request can match it in between.
 */
export function sequenceRecordedError(fixture: Fixture, fixtures: readonly Fixture[]): void {
  fixture.match.sequenceIndex = nextErrorSequenceIndex(fixtures, fixture.match);
  holdRecordedError(fixture);
}
