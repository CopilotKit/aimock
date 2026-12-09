import { describe, expect, it } from "vitest";
import { runFrameLoop, type FrameSink } from "../response/frame-loop.js";
import type { StreamGate } from "../response/hold.js";
import type { DeliveryLifecycle } from "../response/lifecycle.js";

// Frame-loop edge of the hold gate that no real client can reach on demand:
// a response that other code ended while the stream was held at the trailer.

describe("runFrameLoop with a hold gate", () => {
  it("returns false (not completed) when the response ended during a trailer hold", async () => {
    let ended = false;
    const sink: FrameSink = {
      gone: () => false,
      writableEnded: () => ended,
      write: () => {},
      end: () => {
        ended = true;
      },
      headersSent: () => false,
      setHeader: () => {},
    };
    let waits = 0;
    const gate: StreamGate = {
      mustWait: () => waits === 0,
      wait: async () => {
        waits++;
        ended = true; // Something else ended the response while held.
        return true;
      },
      frameWritten: () => {},
      completionWritten: () => {},
      onHeldChange: () => {},
    };
    const lifecycle: DeliveryLifecycle = {
      signal: new AbortController().signal,
      cause: () => undefined,
      reason: () => undefined,
      tick: () => {},
      dispose: () => {},
      abortHold: () => {},
    };
    const codec = { headers: {}, encode: () => "x", counts: () => false };
    const result = await runFrameLoop(sink, ["frame"], codec, {}, { lifecycle, gate });
    expect(waits).toBe(1);
    expect(result).toBe(false);
  });
});
