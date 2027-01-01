/**
 * The sampling parameters Claude refuses, on the Messages API and on Amazon Bedrock (InvokeModel and
 * Converse). Two rules, by model:
 *
 * 1. Claude 4.7 and later (Opus 4.7, 4.8, every 5.x model) and Claude Mythos Preview no longer take
 *    sampling parameters. A non-default `temperature`, or any `top_p` or `top_k`, is refused with
 *    400 "`<param>` is deprecated for this model." `temperature: 1` (its default) is accepted.
 * 2. Claude Opus 4.1 through 4.6 take `temperature` or `top_p`, but not both.
 *
 * Older models (Claude 3.x, Sonnet 4, Opus 4) take all three, and a model aimock can't read as a
 * Claude model is left alone.
 *
 * Anthropic's docs, read 2026-12-12:
 * - Using the Messages API: "The `temperature`, `top_p`, and `top_k` sampling parameters are not
 *   supported on Claude 4.7 and later models and Claude Mythos Preview ... Setting them to a
 *   non-default value returns a 400 error."
 *   (https://platform.claude.com/docs/en/build-with-claude/working-with-messages)
 * - Release notes, August 5, 2025: "On Opus 4.1, you can specify `temperature` or `top_p`, but
 *   not both." (https://platform.claude.com/docs/en/release-notes/overview)
 * - Amazon Bedrock: Claude Sonnet 4.5 and Haiku 4.5 take either parameter but not both, which
 *   "does not apply to any older models."
 *   (https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-anthropic-claude-messages-request-response.html)
 *
 * The messages are the APIs' own, word for word. Bedrock's were captured by hand on 2026-12-12
 * (us-east-1, bedrock-2023-05-31), from Claude Haiku 5.5 and Sonnet 4.6:
 * - InvokeModel, Haiku 5.5: 400 ValidationException `{"message":"`temperature` is deprecated for
 *   this model."}`; the same for `top_p` (at 0.9 and at 1) and `top_k`; `temperature: 1` answered
 *   200. With both set, the message names `temperature`.
 * - InvokeModel, Sonnet 4.6, both set: `{"message":"`temperature` and `top_p` cannot both be
 *   specified for this model. Please use only one."}`
 * - Converse: the same messages behind "The model returned the following errors: ".
 * On the Messages API the deprecation message matches a public report from Opus 4.7
 * (https://github.com/BerriAI/litellm/issues/26444).
 *
 * Not covered: API version `2026-10-21` refuses all three at any value on every model, and its
 * message is not captured.
 */

export const TEMPERATURE_WITH_TOP_P_MESSAGE =
  "`temperature` and `top_p` cannot both be specified for this model.";

/** Bedrock's wording of the same refusal, as InvokeModel answered it. */
const BEDROCK_TEMPERATURE_WITH_TOP_P_MESSAGE = `${TEMPERATURE_WITH_TOP_P_MESSAGE} Please use only one.`;

/** Converse wraps the model's own validation message in this prefix. */
export const CONVERSE_PREFIX = "The model returned the following errors: ";

export function deprecatedSamplingMessage(param: "temperature" | "top_p" | "top_k"): string {
  return `\`${param}\` is deprecated for this model.`;
}

/** `[major, minor]` of a Claude model id (Anthropic or Bedrock form), or null. */
function claudeVersion(model: unknown): [number, number] | null {
  if (typeof model !== "string") return null;
  // `claude-<family>-<major>[-<minor>]`, where a minor is one or two digits (a longer number is a
  // snapshot date: `claude-sonnet-4-20250514` is Sonnet 4.0). Bedrock ids carry a prefix and a
  // suffix (`global.anthropic.claude-haiku-5-5`, `anthropic.claude-sonnet-4-5-20250929-v1:0`).
  const found = /claude-(?:opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(model);
  if (!found) return null;
  return [Number(found[1]), found[2] === undefined ? 0 : Number(found[2])];
}

/**
 * Whether `model` takes no sampling parameters: Claude 4.7 and later, and Claude Mythos Preview.
 */
export function dropsSamplingParams(model: unknown): boolean {
  if (typeof model === "string" && /claude-mythos-preview/.test(model)) return true;
  const version = claudeVersion(model);
  if (!version) return false;
  const [major, minor] = version;
  return major > 4 || (major === 4 && minor >= 7);
}

/**
 * Whether `model` refuses `temperature` and `top_p` together: Claude Opus 4.1 and every later model.
 * From 4.7 on, the deprecation refusal (dropsSamplingParams) comes first.
 */
export function refusesTemperatureWithTopP(model: unknown): boolean {
  if (dropsSamplingParams(model)) return true;
  const version = claudeVersion(model);
  if (!version) return false;
  const [major, minor] = version;
  return major > 4 || (major === 4 && minor >= 1);
}

export type SamplingWire = "messages" | "bedrock" | "bedrock-converse";

/**
 * The refusal for a request's sampling parameters on `model`, or null. Fields use the Messages
 * names; Converse's `inferenceConfig.topP` goes in as `top_p`.
 */
export function samplingParamsViolation(
  request: { model?: unknown; temperature?: unknown; top_p?: unknown; top_k?: unknown },
  wire: SamplingWire = "messages",
): string | null {
  const set = (value: unknown) => value !== undefined && value !== null;
  let message: string | null = null;
  if (dropsSamplingParams(request.model)) {
    if (set(request.temperature) && request.temperature !== 1) {
      message = deprecatedSamplingMessage("temperature");
    } else if (set(request.top_p)) {
      message = deprecatedSamplingMessage("top_p");
    } else if (set(request.top_k)) {
      message = deprecatedSamplingMessage("top_k");
    }
  } else if (
    set(request.temperature) &&
    set(request.top_p) &&
    refusesTemperatureWithTopP(request.model)
  ) {
    message =
      wire === "messages" ? TEMPERATURE_WITH_TOP_P_MESSAGE : BEDROCK_TEMPERATURE_WITH_TOP_P_MESSAGE;
  }
  if (message === null) return null;
  return wire === "bedrock-converse" ? `${CONVERSE_PREFIX}${message}` : message;
}

/** A Converse request's sampling parameters under their Messages names. */
export function converseSamplingParams(
  converseReq: unknown,
  model: string,
): { model: string; temperature?: unknown; top_p?: unknown; top_k?: unknown } {
  const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const config = record(record(converseReq).inferenceConfig);
  const extra = record(record(converseReq).additionalModelRequestFields);
  return {
    model,
    temperature: config.temperature ?? extra.temperature,
    top_p: config.topP ?? extra.top_p,
    top_k: extra.top_k,
  };
}
