/**
 * Anthropic's `tool_use` / `tool_result` pairing rules, for `policy.toolResultPairing`.
 *
 * Sources (platform.claude.com/docs/en/):
 * - agents-and-tools/tool-use/handle-tool-calls: one result per call, in the next user message.
 * - agents-and-tools/tool-use/make-tool-calls-async and async-tool-errors: late results, one
 *   result per call in a message, and the error texts used below.
 * - api/messages/create: consecutive messages of one role are combined into one turn.
 * - build-with-claude/compaction-threshold: content before a `compaction` block is ignored.
 * - build-with-claude/message-threads: a continue request holds only the new messages.
 */
import { isJsonObject } from "./helpers.js";

/**
 * What a call accepts after its first result: more results while "running", none once
 * "final" (never async) or "ended" (was async). "compacted" calls are not judged.
 */
type CallState = "running" | "final" | "ended" | "compacted";

/** The error message for the first turn that breaks the pairing rules, or undefined. */
export function toolResultPairingViolation(request: {
  messages: readonly unknown[];
  thread?: unknown;
}): string | undefined {
  // The calls that a continue request answers can be in the stored part of the conversation.
  const continuesThread = isJsonObject(request.thread) && request.thread.type === "continue";
  const states = new Map<string, CallState>();
  let pending = new Map<string, number>();
  let violation: string | undefined;

  for (const turn of combinedTurns(request.messages)) {
    if (turn.role === "assistant") {
      pending = new Map();
      for (const block of turn.blocks) {
        if (block.type === "compaction") {
          for (const id of [...states.keys(), ...pending.keys()]) states.set(id, "compacted");
          pending.clear();
          violation = undefined;
        } else if (block.type === "tool_use" && typeof block.id === "string") {
          pending.set(block.id, (pending.get(block.id) ?? 0) + 1);
        }
      }
      continue;
    }

    const results = new Map<string, { count: number; running: boolean }>();
    for (const block of turn.blocks) {
      if (block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
      const count = (results.get(block.tool_use_id)?.count ?? 0) + 1;
      results.set(block.tool_use_id, { count, running: block.status === "running" });
    }

    const missing = [...pending.keys()].filter((id) => !results.has(id));
    const duplicate: string[] = [];
    const unexpected: string[] = [];
    const afterEnd: string[] = [];
    for (const [id, { count, running }] of results) {
      const calls = pending.get(id);
      const state = states.get(id);
      // Repeated `tool_use` ids break another rule, so each such call may have its result here.
      if (count > (calls ?? 1)) duplicate.push(id);
      if (calls === undefined) {
        if (state === "ended") afterEnd.push(id);
        else if (state === "final" || (state === undefined && !continuesThread)) {
          unexpected.push(id);
        }
      }
      if (calls === undefined && state === "compacted") continue;
      if (running) states.set(id, "running");
      else states.set(id, calls === undefined && state !== "final" ? "ended" : "final");
    }
    pending = new Map();
    violation ??= describe(turn.index, { missing, duplicate, unexpected, afterEnd });
  }
  return violation;
}

interface Turn {
  role: "user" | "assistant";
  /** Position in `messages` of the turn's first message. */
  index: number;
  blocks: Record<string, unknown>[];
}

/** Turns as the API reads them. Other roles (`system`) do not separate two turns. */
function combinedTurns(messages: readonly unknown[]): Turn[] {
  const turns: Turn[] = [];
  for (const [index, message] of messages.entries()) {
    if (!isJsonObject(message)) continue;
    const { role, content } = message;
    if (role !== "user" && role !== "assistant") continue;
    let turn = turns.at(-1);
    if (turn?.role !== role) {
      turn = { role, index, blocks: [] };
      turns.push(turn);
    }
    if (Array.isArray(content)) turn.blocks.push(...content.filter((b) => isJsonObject(b)));
  }
  return turns;
}

function describe(
  index: number,
  ids: { missing: string[]; duplicate: string[]; unexpected: string[]; afterEnd: string[] },
): string | undefined {
  const problems: string[] = [];
  if (ids.missing.length > 0) {
    problems.push(
      `\`tool_use\` ids were found without \`tool_result\` blocks immediately after: ${ids.missing.join(", ")}`,
    );
  }
  if (ids.duplicate.length > 0) {
    problems.push(
      `each tool_use must have a single result. Found multiple \`tool_result\` blocks with id: ${ids.duplicate.join(", ")}`,
    );
  }
  if (ids.unexpected.length > 0) {
    problems.push(
      `unexpected \`tool_use_id\` found in \`tool_result\` blocks: ${ids.unexpected.join(", ")}`,
    );
  }
  if (ids.afterEnd.length > 0) {
    problems.push(`\`tool_result\` was sent after the call ended: ${ids.afterEnd.join(", ")}`);
  }
  return problems.length > 0 ? `messages.${index}: ${problems.join("; ")}` : undefined;
}
