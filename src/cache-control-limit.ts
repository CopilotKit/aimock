/**
 * Anthropic's limit of 4 `cache_control` blocks per request, for `policy.cacheControlLimit`.
 *
 * Sources (platform.claude.com/docs/en/):
 * - build-with-claude/prompt-caching: at most 4 breakpoints over `tools`, `system` and `messages`.
 *   A top-level `cache_control` takes one of the 4 for the last cacheable block, unless that block
 *   has its own mark. Thinking and empty text blocks are not cacheable. Nor are sub-content blocks,
 *   so marks inside a document or search result do not count here.
 * - api/messages/create: `cache_control` may be null, and each block in the content of a
 *   `tool_result` can be a breakpoint of its own.
 * - build-with-claude/compaction-threshold: content before a `compaction` block is ignored.
 */
import { isJsonObject } from "./helpers.js";

const MAX_CACHE_CONTROL_BLOCKS = 4;

/** The error message for a request with too many `cache_control` blocks, or undefined. */
export function cacheControlLimitViolation(request: {
  tools?: unknown;
  system?: unknown;
  messages: readonly unknown[];
  cache_control?: unknown;
}): string | undefined {
  const blocks = [
    ...contentBlocks(request.tools),
    ...contentBlocks(request.system),
    ...messageBlocks(request.messages),
  ];
  let found = blocks.filter(isMarked).length;
  if (isMarked(request)) {
    const last = blocks.filter(isCacheable).at(-1);
    if (last && !isMarked(last)) found += 1;
  }
  return found > MAX_CACHE_CONTROL_BLOCKS
    ? `A maximum of ${MAX_CACHE_CONTROL_BLOCKS} blocks with cache_control may be provided. Found ${found}.`
    : undefined;
}

type Block = Record<string, unknown>;

/** The blocks of all messages from the last `compaction` block on, nested ones before their parent. */
function messageBlocks(messages: readonly unknown[]): Block[] {
  const blocks = messages.flatMap((message) =>
    isJsonObject(message) ? contentBlocks(message.content) : [],
  );
  const start = blocks.map((block) => block.type).lastIndexOf("compaction");
  return blocks
    .slice(Math.max(start, 0))
    .flatMap((block) =>
      block.type === "tool_result" ? [...contentBlocks(block.content), block] : [block],
    );
}

/** A string is one text block to the API. */
function contentBlocks(content: unknown): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content.filter((block) => isJsonObject(block)) : [];
}

function isMarked(block: { cache_control?: unknown }): boolean {
  return isJsonObject(block.cache_control);
}

function isCacheable(block: Block): boolean {
  if (block.type === "text") return block.text !== "";
  return block.type !== "thinking" && block.type !== "redacted_thinking";
}
