import type { ChatCompletionRequest, ResponseOverrides } from "../../../types.js";
import { estimatePromptTokens, estimateTokens } from "../estimate.js";

type CountVariant =
  | { kind: "ordinary-zero" }
  | { kind: "fixture"; overrides: ResponseOverrides }
  | {
      kind: "applied-chat-estimate";
      messages: ChatCompletionRequest["messages"];
      completion: string;
    };

/** Render counts only; callers retain duration fields and their insertion order. */
export function render(
  variant: CountVariant,
  position?: "both",
): {
  prompt_eval_count: number;
  eval_count: number;
};
export function render(variant: CountVariant, position: "prompt"): { prompt_eval_count: number };
export function render(variant: CountVariant, position: "completion"): { eval_count: number };
export function render(variant: CountVariant, position: "prompt" | "completion" | "both" = "both") {
  let promptCount = 0;
  let completionCount = 0;
  if (variant.kind === "fixture") {
    // Same native precedence and partial handling as the other codecs: a
    // missing count stays 0.
    const usage = variant.overrides.usage;
    promptCount = usage?.prompt_tokens ?? usage?.input_tokens ?? 0;
    completionCount = usage?.completion_tokens ?? usage?.output_tokens ?? 0;
  } else if (variant.kind === "applied-chat-estimate") {
    promptCount = estimatePromptTokens(variant.messages);
    completionCount = estimateTokens(variant.completion);
  }
  if (position === "prompt") return { prompt_eval_count: promptCount };
  if (position === "completion") return { eval_count: completionCount };
  return { prompt_eval_count: promptCount, eval_count: completionCount };
}
