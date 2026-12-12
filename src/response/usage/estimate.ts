import type { ChatCompletionRequest, ChatMessage } from "../../types.js";

/**
 * Characters per token. OpenAI ("1 token is approximately 4 characters") and
 * Google ("a token is equivalent to about 4 characters") publish the same rule
 * of thumb for English text.
 */
const CHARS_PER_TOKEN = 4;

/**
 * Rough token count estimation based on character length.
 * Uses the ~4 characters per token heuristic common for English text.
 */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / CHARS_PER_TOKEN));
}

/**
 * The parts of a normalized request a provider bills as input. Every wire
 * aimock serves (Chat Completions, Responses, Messages, Gemini, Bedrock
 * InvokeModel and Converse, Ollama, Cohere, Realtime, Interactions) is
 * converted to this shape before it is answered: the system prompt or
 * instructions become a system message, tool calls become `tool_calls`, tool
 * results become tool messages and tool definitions become `tools`.
 */
export type PromptSource = Pick<ChatCompletionRequest, "messages" | "tools" | "customTools">;

/** The text one message carries into the prompt: its content and the tool calls it made. */
function messagePromptText(message: ChatMessage): string {
  // Request bodies are untrusted JSON; skip anything that is not a message.
  if (message == null || typeof message !== "object") return "";
  let text = "";
  if (typeof message.content === "string") {
    text += message.content;
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part != null && typeof part.text === "string") text += part.text;
    }
  }
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      text += (call?.function?.name ?? "") + (call?.function?.arguments ?? "");
    }
  }
  if (Array.isArray(message.custom_tool_calls)) {
    for (const call of message.custom_tool_calls) {
      text += (call?.name ?? "") + (call?.input ?? "");
    }
  }
  return text;
}

/**
 * Everything a provider bills as prompt input, as text: the system prompt and
 * every message (text content, tool calls' names and arguments, tool results),
 * plus the tool definitions offered. Real providers count all of it (OpenAI:
 * "Tool definitions (function schemas, MCP servers, etc.) add tokens to the
 * context"; Anthropic bills the `tools` parameter and `tool_use` /
 * `tool_result` blocks as input; Gemini counts system instructions as input).
 */
export function requestPromptText(
  source: PromptSource | ChatCompletionRequest["messages"] | undefined,
): string {
  if (source === undefined || source === null) return "";
  const messages = Array.isArray(source) ? source : source.messages;
  let text = Array.isArray(messages) ? messages.map(messagePromptText).join("") : "";
  if (!Array.isArray(source)) {
    if (Array.isArray(source.tools) && source.tools.length > 0) {
      text += JSON.stringify(source.tools);
    }
    if (Array.isArray(source.customTools) && source.customTools.length > 0) {
      text += JSON.stringify(source.customTools);
    }
  }
  return text;
}

/** Estimate prompt tokens from a request's messages array (no tool definitions). */
export function estimatePromptTokens(messages: ChatCompletionRequest["messages"]): number {
  return estimateTokens(requestPromptText(messages));
}

/** Estimate the prompt tokens a provider would bill for the whole request. */
export function estimateRequestPromptTokens(request: PromptSource): number {
  return estimateTokens(requestPromptText(request));
}
