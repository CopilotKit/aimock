import type { ToolDefinition } from "./types.js";

/**
 * The tools an Anthropic Messages request (on `/v1/messages`, or Bedrock InvokeModel, which takes
 * the same body) offers the model where the conversation ends, worked out as the real API does.
 *
 * - A tool in `tools` is offered from the start unless it is declared `defer_loading: true`,
 *   which keeps it out of the model's context until something surfaces it
 *   (https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool).
 * - A tool search surfaces a deferred tool with a `tool_reference` block: in a `tool_result`'s
 *   content for a search the client runs, or in a `tool_search_tool_result`'s `tool_references`
 *   for the API's own search. The API expands each reference into the tool's definition.
 * - A mid-conversation `role: "system"` message adds a tool with a `tool_addition` block, by
 *   reference to a tool in `tools` or by value (`tool_definition`), and withdraws one with a
 *   `tool_removal` block, from that point on; a later addition offers it again, and a definition
 *   under a name already offered replaces it
 *   (https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages).
 *
 * So `toolName` matches a tool the model could call, as the real API would let it, and never a
 * deferred tool no search has found yet. Entries without a string `name` (an `mcp_toolset`, say)
 * pass through as offered, as before. Declared tools keep their order in `tools`; tools defined
 * in the conversation follow, in the order they were added.
 */
export function offeredClaudeTools(
  tools: unknown,
  messages: unknown,
): ToolDefinition[] | undefined {
  if (!Array.isArray(tools) || tools.length === 0) {
    if (!Array.isArray(messages) || !messages.some(hasToolAddition)) return undefined;
  }
  const declared = new Map<string, Record<string, unknown>>();
  const offered = new Map<string | number, Record<string, unknown>>();
  for (const [index, tool] of (Array.isArray(tools) ? tools : []).entries()) {
    // An entry that is not a named tool passes through as offered, as before: a non-object one as
    // a tool with no fields.
    if (!isObject(tool)) {
      offered.set(index, {});
      continue;
    }
    const name = typeof tool.name === "string" ? tool.name : undefined;
    if (name === undefined) {
      offered.set(index, tool);
      continue;
    }
    declared.set(name, tool);
    if (!isDeferredTool(tool)) offered.set(name, tool);
  }
  const surface = (name: unknown): void => {
    if (typeof name !== "string") return;
    const tool = declared.get(name);
    if (tool !== undefined && !offered.has(name)) offered.set(name, tool);
  };
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isObject(message) || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!isObject(block)) continue;
      if (block.type === "tool_result" && Array.isArray(block.content)) {
        for (const inner of block.content) {
          if (isObject(inner) && inner.type === "tool_reference") surface(inner.tool_name);
        }
      } else if (block.type === "tool_search_tool_result" && isObject(block.content)) {
        const references = block.content.tool_references;
        for (const reference of Array.isArray(references) ? references : []) {
          if (isObject(reference)) surface(reference.tool_name);
        }
      } else if (message.role === "system" && isObject(block.tool)) {
        const tool = block.tool;
        if (block.type === "tool_addition" && tool.type === "tool_reference") {
          surface(tool.name);
        } else if (
          block.type === "tool_addition" &&
          tool.type === "tool_definition" &&
          isObject(tool.definition) &&
          typeof tool.definition.name === "string"
        ) {
          offered.delete(tool.definition.name);
          offered.set(tool.definition.name, tool.definition);
        } else if (block.type === "tool_removal" && typeof tool.name === "string") {
          offered.delete(tool.name);
        }
      }
    }
  }
  if (offered.size === 0) return undefined;
  return [...offered.values()].map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name as string,
      description: tool.description as string | undefined,
      parameters: tool.input_schema as object | undefined,
    },
  }));
}

function hasToolAddition(message: unknown): boolean {
  return (
    isObject(message) &&
    message.role === "system" &&
    Array.isArray(message.content) &&
    message.content.some((block) => isObject(block) && block.type === "tool_addition")
  );
}

export function isDeferredTool(tool: unknown): boolean {
  return isObject(tool) && tool.defer_loading === true;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
