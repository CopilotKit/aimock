import { randomBytes } from "node:crypto";
import { surrogateSafeChunks } from "./helpers.js";
import type { Logger } from "./logger.js";
import type { FixtureResponse, ToolSearch, WireId } from "./types.js";

/**
 * Anthropic's server-side tool search on the Claude Messages wire
 * (https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool).
 *
 * The request declares a search tool, `{ type: "tool_search_tool_bm25_20251119", name:
 * "tool_search_tool_bm25" }` or the regex variant, beside tools marked `defer_loading: true`. The
 * answer holds a `server_tool_use` block calling it (`query` for BM25, `pattern` for regex), the
 * `tool_search_tool_result` block naming the tools it found, then the calls to those tools. The
 * client passes both blocks back unchanged and never answers the `srvtoolu_...` id.
 */

/** A tool search as served: the request's search tool, its input, and what it found. */
export interface ServedToolSearch {
  id: string;
  name: string;
  input: Record<string, unknown>;
  found: string[];
}

interface ClaudeEvent {
  type: string;
  [key: string]: unknown;
}

const SEARCH_TOOL_TYPE = /^tool_search_tool_(bm25|regex)(_\d+)?$/;

/** The tool search tool a request declares: its name and input key, or undefined. */
function requestSearchTool(tools: unknown): { name: string; inputKey: string } | undefined {
  if (!Array.isArray(tools)) return undefined;
  for (const tool of tools) {
    if (!isObject(tool) || typeof tool.type !== "string") continue;
    const variant = SEARCH_TOOL_TYPE.exec(tool.type)?.[1];
    if (variant === undefined) continue;
    return {
      name: typeof tool.name === "string" ? tool.name : `tool_search_tool_${variant}`,
      inputKey: variant === "regex" ? "pattern" : "query",
    };
  }
  return undefined;
}

/**
 * A fixture's `toolSearches` as this request serves them. The real API can only search with a
 * search tool the request declares, so a request without one gets none, with a warning (as a
 * fixture's `webSearches` is ignored where the wire cannot serve it). A found tool the request
 * does not define is served as written, with a warning: the API's next request would refuse
 * that `tool_reference`.
 */
export function resolveClaudeToolSearches(
  toolSearches: ToolSearch[] | undefined,
  tools: unknown,
  logger: Logger,
): ServedToolSearch[] {
  if (!toolSearches?.length) return [];
  const searchTool = requestSearchTool(tools);
  if (searchTool === undefined) {
    logger.warn(
      "toolSearches in fixture response need a tool search tool (tool_search_tool_bm25_* or tool_search_tool_regex_*) in the request's tools — ignoring",
    );
    return [];
  }
  const defined = new Set(
    (tools as unknown[]).flatMap((tool) =>
      isObject(tool) && typeof tool.name === "string" ? [tool.name] : [],
    ),
  );
  return toolSearches.map((search) => {
    for (const name of search.found) {
      if (!defined.has(name)) {
        logger.warn(
          `toolSearches found "${name}", which the request's tools do not define — the API refuses a tool_reference to an undefined tool`,
        );
      }
    }
    return {
      id: search.id || `srvtoolu_${randomBytes(12).toString("base64url")}`,
      name: searchTool.name,
      input: {
        [searchTool.inputKey]: search.query,
        ...(search.limit !== undefined ? { limit: search.limit } : {}),
      },
      found: [...search.found],
    };
  });
}

/** The `server_tool_use` and `tool_search_tool_result` content blocks of one search. */
export function toolSearchContentBlocks(search: ServedToolSearch): object[] {
  return [
    { type: "server_tool_use", id: search.id, name: search.name, input: search.input },
    toolSearchResultBlock(search),
  ];
}

function toolSearchResultBlock(search: ServedToolSearch): object {
  return {
    type: "tool_search_tool_result",
    tool_use_id: search.id,
    content: {
      type: "tool_search_tool_search_result",
      tool_references: search.found.map((tool_name) => ({ type: "tool_reference", tool_name })),
    },
  };
}

/**
 * The streamed form, from block `index` on: `server_tool_use` opens with an empty input that
 * `input_json_delta`s fill in, and `tool_search_tool_result` arrives whole on its
 * `content_block_start`. Two content blocks per search.
 */
export function toolSearchStreamEvents(
  searches: ServedToolSearch[],
  index: number,
  chunkSize: number,
): ClaudeEvent[] {
  const events: ClaudeEvent[] = [];
  for (const search of searches) {
    events.push({
      type: "content_block_start",
      index,
      content_block: { type: "server_tool_use", id: search.id, name: search.name, input: {} },
    });
    const json = JSON.stringify(search.input);
    for (const slice of surrogateSafeChunks(json, chunkSize)) {
      events.push({
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: slice },
      });
    }
    events.push({ type: "content_block_stop", index });
    index++;
    events.push({
      type: "content_block_start",
      index,
      content_block: toolSearchResultBlock(search),
    });
    events.push({ type: "content_block_stop", index });
    index++;
  }
  return events;
}

/**
 * A `tool_result` answering a server tool's `srvtoolu_...` id from the previous assistant turn,
 * which the API rejects: a server tool's result is the API's own block, and "Don't return a
 * tool_result for the srvtoolu_... ID: the API rejects the request". This holds for every server
 * tool (tool search, web search, code execution): a `tool_result` must answer a `tool_use` block
 * in the previous message, and a `server_tool_use` block is not one. Returns the API's message,
 * or undefined.
 */
export function serverToolResultViolation(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let i = 1; i < messages.length; i++) {
    const message = messages[i];
    const previous = messages[i - 1];
    if (!isObject(message) || message.role !== "user" || !Array.isArray(message.content)) continue;
    if (!isObject(previous) || previous.role !== "assistant" || !Array.isArray(previous.content))
      continue;
    const serverIds = new Set(
      previous.content.flatMap((block) =>
        isObject(block) && block.type === "server_tool_use" && typeof block.id === "string"
          ? [block.id]
          : [],
      ),
    );
    if (serverIds.size === 0) continue;
    for (const [j, block] of message.content.entries()) {
      if (
        isObject(block) &&
        block.type === "tool_result" &&
        typeof block.tool_use_id === "string" &&
        serverIds.has(block.tool_use_id)
      ) {
        return `messages.${i}.content.${j}: unexpected \`tool_use_id\` found in \`tool_result\` blocks: ${block.tool_use_id}. Each \`tool_result\` block must have a corresponding \`tool_use\` block in the previous message.`;
      }
    }
  }
  return undefined;
}

/**
 * The tool searches in a recorded Anthropic answer's content blocks, as a fixture's
 * `toolSearches`: each `tool_search_tool_result` that found tools, paired with the
 * `server_tool_use` that asked (its `query` or `pattern`, and `limit`). A search that failed
 * (`tool_search_tool_result_error`) is not recorded: a fixture has no field for it.
 */
export function recordedToolSearches(blocks: unknown[]): ToolSearch[] {
  const calls = new Map<string, Record<string, unknown>>();
  const searches: ToolSearch[] = [];
  for (const block of blocks) {
    if (!isObject(block)) continue;
    if (block.type === "server_tool_use" && typeof block.id === "string" && isObject(block.input)) {
      calls.set(block.id, block.input);
      continue;
    }
    if (block.type !== "tool_search_tool_result" || typeof block.tool_use_id !== "string") continue;
    const input = calls.get(block.tool_use_id);
    const content = block.content;
    if (input === undefined || !isObject(content)) continue;
    if (content.type !== "tool_search_tool_search_result") continue;
    const query = typeof input.query === "string" ? input.query : input.pattern;
    if (typeof query !== "string") continue;
    const references = Array.isArray(content.tool_references) ? content.tool_references : [];
    searches.push({
      query,
      found: references.flatMap((reference) =>
        isObject(reference) && typeof reference.tool_name === "string" ? [reference.tool_name] : [],
      ),
      id: block.tool_use_id,
      ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
    });
  }
  return searches;
}

/**
 * Tool search is Anthropic's (the Messages API serves it); every other wire ignores a fixture's
 * `toolSearches`, with a warning, as it ignores `webSearches` where it cannot serve them.
 * Bedrock InvokeModel takes the Messages body but does not serve them yet.
 */
export function warnUnservedToolSearches(
  wire: WireId,
  response: FixtureResponse,
  logger: Logger,
): void {
  if (wire === "anthropic") return;
  const searches = (response as { toolSearches?: unknown }).toolSearches;
  if (Array.isArray(searches) && searches.length > 0) {
    logger.warn(`toolSearches in fixture response are not supported for ${wire} — ignoring`);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
