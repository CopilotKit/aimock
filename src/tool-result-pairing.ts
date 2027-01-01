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
 *
 * The same rules hold for the other routes that take a Claude body:
 * - count_tokens: build-with-claude/token-counting says it takes the same input as a message, and
 *   https://github.com/langchain-ai/langchain/issues/29637 shows its 400 for a missing and for an
 *   unexpected result.
 * - Bedrock InvokeModel passes the model's message on in a ValidationException:
 *   https://github.com/langchain-ai/langchain-aws/issues/505. Its streaming form answers a broken
 *   history alike: https://github.com/maximhq/bifrost/issues/9540.
 *
 * Bedrock Converse has a check of its own: see converseToolResultPairingViolation.
 */
import { isJsonObject } from "./helpers.js";
import { CONVERSE_PREFIX } from "./sampling-params.js";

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

    const { missing, duplicate } = comparePairs(
      pending,
      new Map([...results].map(([id, { count }]) => [id, count])),
    );
    const unexpected: string[] = [];
    const afterEnd: string[] = [];
    for (const [id, { running }] of results) {
      const calls = pending.get(id);
      const state = states.get(id);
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

/**
 * The error message of Bedrock Converse and ConverseStream, or undefined.
 *
 * Bedrock first checks, for any model, each user message that holds `toolResult` blocks against the
 * message right before it. It does not combine consecutive user messages. Reports of its messages:
 * - missing: https://github.com/BerriAI/litellm/issues/5277 (also for results split over two
 *   messages) and, measured with Amazon Nova, https://github.com/floci-io/floci/issues/11251
 * - duplicate: https://github.com/kirodotdev/Kiro/issues/9355, also when there are more results
 *   than calls: https://github.com/BerriAI/litellm/issues/59820
 * - more results than calls: https://github.com/OpenHands/software-agent-sdk/issues/7057, where an
 *   earlier message without any result was not what Bedrock named
 *
 * A history that passes goes to the model, and Claude refuses what is left, a message with no result
 * at all: https://github.com/rancher/rancher-ai-agent/issues/584.
 */
export function converseToolResultPairingViolation(
  converseMessages: readonly unknown[],
  modelId: string,
): string | undefined {
  const messages = converseMessages.map(converseMessageAsClaude);
  for (const [index, message] of messages.entries()) {
    if (message?.role !== "user") continue;
    const results = idsOf(message.content, "tool_result", "tool_use_id");
    if (results.length === 0) continue;
    const before = messages[index - 1];
    const calls = before?.role === "assistant" ? idsOf(before.content, "tool_use", "id") : [];
    const { missing, duplicate, uncalled } = comparePairs(countIds(calls), countIds(results));
    const at = `messages.${index}.content`;
    if (duplicate.length > 0) {
      return `The toolResult blocks at ${at} contain duplicate Ids: ${duplicate.join(", ")}`;
    }
    if (results.length > calls.length) {
      return `The number of toolResult blocks at ${at} exceeds the number of toolUse blocks of previous turn.`;
    }
    if (missing.length > 0) {
      const found = uncalled.length > 0 ? `, but found: ${uncalled.join(", ")}` : "";
      return `Expected toolResult blocks at ${at} for the following Ids: ${missing.join(", ")}${found}`;
    }
  }
  if (!/claude/i.test(modelId)) return undefined;
  const violation = toolResultPairingViolation({ messages });
  return violation && `${CONVERSE_PREFIX}${violation}`;
}

/** A Converse message with its `toolUse` and `toolResult` blocks as Claude's; other blocks as is. */
function converseMessageAsClaude(message: unknown) {
  if (!isJsonObject(message)) return undefined;
  const blocks = Array.isArray(message.content)
    ? message.content.filter((b) => isJsonObject(b))
    : [];
  const content = blocks.map((block): Record<string, unknown> => {
    if (isJsonObject(block.toolUse)) {
      // Bedrock runs a tool of type "server_tool_use" itself: no result from the client.
      const type = block.toolUse.type === "server_tool_use" ? "server_tool_use" : "tool_use";
      return { type, id: block.toolUse.toolUseId };
    }
    if (isJsonObject(block.toolResult)) {
      return { type: "tool_result", tool_use_id: block.toolResult.toolUseId };
    }
    return block;
  });
  return { role: message.role, content };
}

function idsOf(blocks: Record<string, unknown>[], type: string, key: string): string[] {
  return blocks.flatMap((block) => {
    const id = block[key];
    return block.type === type && typeof id === "string" ? [id] : [];
  });
}

function countIds(ids: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  return counts;
}

/** The rule itself: one result for each call, given how often each id occurs on both sides. */
function comparePairs(calls: Map<string, number>, results: Map<string, number>) {
  return {
    missing: [...calls.keys()].filter((id) => !results.has(id)),
    // Repeated call ids break another rule, so each such call may have its result here.
    duplicate: [...results].filter(([id, n]) => n > (calls.get(id) ?? 1)).map(([id]) => id),
    uncalled: [...results.keys()].filter((id) => !calls.has(id)),
  };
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
