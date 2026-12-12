/**
 * Provider errors recorded while recording is on.
 *
 * A recorded error is one answer in a sequence, never a cached answer: while
 * recording, the same request sent again (a retry) must reach the provider and
 * be recorded after it, as VCR-style recorders send every request of a fresh
 * recording to the network. So the router passes over these fixtures while
 * they are held here. They stay in the fixture list, and `disableRecording()`
 * releases them, so a process that records and then replays from memory gets
 * them back, in their recorded `sequenceIndex` order.
 */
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
