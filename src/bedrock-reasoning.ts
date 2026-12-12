/**
 * Recorded reasoning artifacts put back into a replayed Bedrock answer.
 *
 * A recorded turn keeps the reasoning block's `reasoningSignature` and each redacted block's opaque
 * data (`redactedThinking`). A client that hands reasoning back (Claude's signed thinking, which must
 * return unchanged; xAI Grok's signed reasoning) needs them replayed as the provider sent them.
 * Converse carries them as `reasoningContent`; InvokeModel carries Claude's own Messages blocks.
 *
 * `reasoning` here is what the handler resolved to show: `undefined` means no reasoning block, and
 * `""` a block with no visible text, as Claude's newer models send by default
 * (`thinking.display: "omitted"`, the thinking encrypted in the signature alone).
 */

/** The recorded reasoning artifacts a fixture response may carry (see TextResponse). */
export function reasoningArtifactsOf(response: object): {
  signature?: string;
  redacted: string[];
} {
  const { reasoningSignature, redactedThinking } = response as {
    reasoningSignature?: unknown;
    redactedThinking?: unknown;
  };
  return {
    ...(typeof reasoningSignature === "string" && reasoningSignature
      ? { signature: reasoningSignature }
      : {}),
    redacted: Array.isArray(redactedThinking)
      ? redactedThinking.filter((one): one is string => typeof one === "string" && !!one)
      : [],
  };
}

type InvokeStreamEvent = { eventType: string; payload: object };
type InvokePayload = { type?: unknown; index?: unknown; delta?: { type?: unknown } };

/**
 * An InvokeModel stream (Claude's Messages events, one per `chunk`) with a recorded signature and
 * redacted thinking put back as the Anthropic replay puts them (messages.ts): each redacted block
 * leading the turn (its data on `content_block_start`, no delta), then the thinking block closed by
 * its real `signature_delta`, later blocks' indices moved up to make room. No artifacts: unchanged.
 */
export function withInvokeReasoningArtifacts(
  events: InvokeStreamEvent[],
  reasoning: string | undefined,
  response: object,
): InvokeStreamEvent[] {
  const { signature, redacted } = reasoningArtifactsOf(response);
  const signs = reasoning !== undefined && signature !== undefined;
  if (!signs && redacted.length === 0) return events;
  const payloadOf = (event: InvokeStreamEvent) => event.payload as InvokePayload;
  const out = events.map((event): InvokeStreamEvent => {
    const payload = payloadOf(event);
    const moved =
      typeof payload.index === "number" && redacted.length > 0
        ? { ...event.payload, index: payload.index + redacted.length }
        : event.payload;
    return signs &&
      payload.index === 0 &&
      payload.type === "content_block_delta" &&
      payload.delta?.type === "signature_delta"
      ? { ...event, payload: { ...moved, delta: { type: "signature_delta", signature } } }
      : { ...event, payload: moved };
  });
  const eventType = out[0]?.eventType ?? "chunk";
  const after = out.findIndex((event) => payloadOf(event).type === "message_start") + 1;
  out.splice(
    after,
    0,
    ...redacted.flatMap((data, at): InvokeStreamEvent[] => [
      {
        eventType,
        payload: {
          type: "content_block_start",
          index: at,
          content_block: { type: "redacted_thinking", data },
        },
      },
      { eventType, payload: { type: "content_block_stop", index: at } },
    ]),
  );
  return out;
}

/** The same for a non-streaming InvokeModel answer's content blocks. */
export function withInvokeReasoningArtifactsBody(
  body: object,
  reasoning: string | undefined,
  response: object,
): object {
  const { signature, redacted } = reasoningArtifactsOf(response);
  const signs = reasoning !== undefined && signature !== undefined;
  if (!signs && redacted.length === 0) return body;
  const blocks = (body as { content?: unknown }).content;
  if (!Array.isArray(blocks)) return body;
  const content = (blocks as Array<Record<string, unknown>>).map((block) =>
    signs && block.type === "thinking" ? { ...block, signature } : block,
  );
  content.unshift(...redacted.map((data) => ({ type: "redacted_thinking", data })));
  return { ...body, content };
}
