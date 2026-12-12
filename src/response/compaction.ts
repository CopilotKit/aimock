import { createHash } from "node:crypto";
import type * as http from "node:http";
import type { ResponsesRequest } from "../responses.js";
import { render as renderResponsesUsage } from "./usage/codecs/responses.js";

/**
 * Whether a Responses request asks OpenAI to compact now: its last input item is
 * `{"type": "compaction_trigger"}` (developers.openai.com/api/docs/guides/compaction: "append
 * {"type": "compaction_trigger"} as the last input item"). Codex sends exactly this on its normal
 * request (openai/codex core/src/compact_remote_v2_attempt.rs).
 */
export function isCompactionRequest(req: ResponsesRequest): boolean {
  if (!Array.isArray(req.input) || req.input.length === 0) return false;
  const last = req.input[req.input.length - 1] as { type?: unknown } | null;
  return last?.type === "compaction_trigger";
}

/**
 * The opaque compaction item OpenAI answers a compaction request with: `{id: "cmp_…", type:
 * "compaction", encrypted_content}` (the API reference's `ResponseCompactionItem`). Its content is
 * not readable by design; here it is deterministic, naming how many input items it stands for and
 * their hash, so a test can tell which history a later request carries the compaction of.
 */
export function compactionItemFor(req: ResponsesRequest): {
  id: string;
  type: "compaction";
  encrypted_content: string;
} {
  const items = Array.isArray(req.input) ? req.input.slice(0, -1) : [];
  const hash = createHash("sha256").update(JSON.stringify(items)).digest("hex");
  const sealed = Buffer.from(
    JSON.stringify({ aimock: "compaction", items: items.length, sha256: hash }),
  ).toString("base64");
  return {
    id: `cmp_${hash.slice(0, 24)}`,
    type: "compaction",
    encrypted_content: `gAAAAA${sealed}`,
  };
}

/** A compaction request's whole answer: one compaction item, and what it counted. */
function compactionResponseFor(req: ResponsesRequest) {
  const item = compactionItemFor(req);
  // About 1 token per 4 bytes, as aimock estimates usage a fixture doesn't script.
  const usage = renderResponsesUsage({
    usage: {
      input_tokens: Math.ceil(Buffer.byteLength(JSON.stringify(req.input ?? []), "utf8") / 4),
      output_tokens: Math.ceil(item.encrypted_content.length / 4),
    },
  });
  return {
    id: `resp_${item.id.slice(4)}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model: req.model ?? "",
    output: [item],
    usage,
  };
}

/**
 * A compaction request's answer as events, in the order a streamed Responses answer gives them:
 * created, in progress, the one compaction item added and done, completed. Shared by the HTTP and
 * WebSocket transports.
 */
export function compactionEvents(req: ResponsesRequest): Record<string, unknown>[] {
  const response = compactionResponseFor(req);
  const item = response.output[0];
  const started = { ...response, status: "in_progress", output: [], usage: null };
  const events: Record<string, unknown>[] = [
    { type: "response.created", response: started },
    { type: "response.in_progress", response: started },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ];
  return events.map((event, sequence) => ({ ...event, sequence_number: sequence }));
}

/** A compaction request's answer, whole or as server-sent events, as OpenAI gives one. */
export function writeCompactionResponse(res: http.ServerResponse, req: ResponsesRequest): void {
  if (!req.stream) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(compactionResponseFor(req)));
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  for (const event of compactionEvents(req))
    res.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
}
