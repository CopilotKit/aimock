/**
 * The sampling parameters the Anthropic Messages API refuses together.
 *
 * From Claude Opus 4.1 on, a request may set `temperature` or `top_p`, but not both: the API
 * answers 400 `invalid_request_error`. Anthropic's docs, read 2026-12-12:
 * - Release notes, August 5, 2025: "On Opus 4.1, you can specify `temperature` or `top_p`, but
 *   not both." (https://platform.claude.com/docs/en/release-notes/overview)
 * - OpenAI SDK compatibility, `top_p`: "A request that sets both `temperature` and `top_p` also
 *   returns a 400 error." (https://platform.claude.com/docs/en/cli-sdks-libraries/libraries/openai-sdk)
 * - Amazon Bedrock: Claude Sonnet 4.5 and Haiku 4.5 take either parameter but not both, which
 *   "does not apply to any older models."
 *   (https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-anthropic-claude-messages-request-response.html)
 *
 * The message is the API's own, word for word as a run against Claude 4.5 and 4.6 returned it.
 */

export const TEMPERATURE_WITH_TOP_P_MESSAGE =
  "`temperature` and `top_p` cannot both be specified for this model.";

/**
 * Whether `model` is a Claude model that refuses `temperature` and `top_p` together: Claude Opus
 * 4.1 and every later model (4.5, 4.6, 5 and on). Older models (Claude 3.x, Sonnet 4 and Opus 4)
 * take both, and a model aimock can't read as a Claude model is left alone.
 */
export function refusesTemperatureWithTopP(model: unknown): boolean {
  if (typeof model !== "string") return false;
  // `claude-<family>-<major>[-<minor>]`, where a minor is one or two digits (a longer number is a
  // snapshot date: `claude-sonnet-4-20250514` is Sonnet 4.0).
  const found = /claude-(?:opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(model);
  if (!found) return false;
  const major = Number(found[1]);
  const minor = found[2] === undefined ? 0 : Number(found[2]);
  return major > 4 || (major === 4 && minor >= 1);
}

/** The refusal for a Messages request that sets both on a model that takes only one, or null. */
export function samplingParamsViolation(request: {
  model?: unknown;
  temperature?: unknown;
  top_p?: unknown;
}): string | null {
  const set = (value: unknown) => value !== undefined && value !== null;
  if (set(request.temperature) && set(request.top_p) && refusesTemperatureWithTopP(request.model)) {
    return TEMPERATURE_WITH_TOP_P_MESSAGE;
  }
  return null;
}
