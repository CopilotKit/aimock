/**
 * Declarative request normalisation: regular-expression rules that rewrite
 * the text of a request's messages before aimock matches it and before it
 * records it, so a value that changes between a recording and its replay (a
 * timestamp, a date note, a generated id) does not make the replay miss.
 *
 * The rules run on the request aimock matches and saves, never on the request
 * it forwards upstream while recording: the provider still sees what was sent.
 * They run before a `requestTransform` function, so both compose.
 */
import type { ChatCompletionRequest, ChatMessage, ContentPart } from "./types.js";

/** One normalisation rule: every match of `pattern` in a message's text becomes `replacement`. */
export interface NormalizeRule {
  /** A JavaScript regular expression source, e.g. `<date_and_time>[\\s\\S]*?</date_and_time>`. */
  pattern: string;
  /** Regular expression flags. Default `"g"`; `g` is always added. */
  flags?: string;
  /** What each match becomes. Default `""` (the match is removed). */
  replacement?: string;
}

type CompiledRule = { regex: RegExp; replacement: string };

/** Thrown when a normalisation rule is not a valid regular expression. */
export class InvalidNormalizeRuleError extends Error {
  constructor(rule: unknown, reason: string) {
    super(`aimock: invalid normalize rule ${JSON.stringify(rule)}: ${reason}`);
    this.name = "InvalidNormalizeRuleError";
  }
}

function compileRule(rule: NormalizeRule): CompiledRule {
  if (rule === null || typeof rule !== "object" || typeof rule.pattern !== "string") {
    throw new InvalidNormalizeRuleError(rule, "expected { pattern: string, flags?, replacement? }");
  }
  if (rule.pattern === "") throw new InvalidNormalizeRuleError(rule, "pattern is empty");
  if (rule.replacement !== undefined && typeof rule.replacement !== "string") {
    throw new InvalidNormalizeRuleError(rule, "replacement must be a string");
  }
  const flags = rule.flags ?? "";
  if (typeof flags !== "string")
    throw new InvalidNormalizeRuleError(rule, "flags must be a string");
  try {
    return {
      regex: new RegExp(rule.pattern, flags.includes("g") ? flags : `${flags}g`),
      replacement: rule.replacement ?? "",
    };
  } catch (err) {
    throw new InvalidNormalizeRuleError(rule, err instanceof Error ? err.message : String(err));
  }
}

function applyRules(text: string, rules: CompiledRule[]): string {
  let out = text;
  for (const { regex, replacement } of rules) out = out.replace(regex, replacement);
  return out;
}

function normalizeContent(
  content: ChatMessage["content"],
  rules: CompiledRule[],
): ChatMessage["content"] {
  if (typeof content === "string") return applyRules(content, rules);
  if (!Array.isArray(content)) return content;
  let changed = false;
  const parts = content.flatMap((part): ContentPart[] => {
    if (typeof part.text !== "string") return [part];
    const text = applyRules(part.text, rules);
    if (text === part.text) return [part];
    changed = true;
    // A text part that held only the volatile value is gone, as if never sent.
    return text === "" ? [] : [{ ...part, text }];
  });
  return changed ? parts : content;
}

/**
 * Compile `rules` into a request transform. Throws
 * {@link InvalidNormalizeRuleError} on the first invalid rule, so a bad rule
 * fails when aimock starts rather than on the first request.
 */
export function compileNormalizeRules(
  rules: readonly NormalizeRule[],
): (req: ChatCompletionRequest) => ChatCompletionRequest {
  const compiled = rules.map(compileRule);
  return (req) => {
    if (!Array.isArray(req.messages)) return req;
    let changed = false;
    const messages = req.messages.map((message) => {
      const content = normalizeContent(message.content, compiled);
      if (content === message.content) return message;
      changed = true;
      return { ...message, content };
    });
    return changed ? { ...req, messages } : req;
  };
}

/**
 * The request transform aimock applies: the normalisation rules first, then
 * the caller's own `requestTransform`. Undefined when neither is set.
 */
export function composeRequestTransform(
  rules: readonly NormalizeRule[] | undefined,
  transform: ((req: ChatCompletionRequest) => ChatCompletionRequest) | undefined,
): ((req: ChatCompletionRequest) => ChatCompletionRequest) | undefined {
  if (!rules || rules.length === 0) return transform;
  const normalize = compileNormalizeRules(rules);
  return transform ? (req) => transform(normalize(req)) : normalize;
}

/**
 * Parse one `--normalize` CLI value: `/pattern/flags` (a regular expression
 * literal) or a bare pattern. Matches are removed.
 */
export function parseNormalizeFlag(value: string): NormalizeRule {
  const literal = /^\/(.+)\/([a-z]*)$/s.exec(value);
  const rule: NormalizeRule = literal
    ? { pattern: literal[1], flags: literal[2] }
    : { pattern: value };
  compileRule(rule);
  return rule;
}
