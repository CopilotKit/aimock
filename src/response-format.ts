import { isJsonObject } from "./helpers.js";
import type { ChatCompletionRequest, FixtureMatch } from "./types.js";

/**
 * The normalized JSON-mode request field (#706). Every provider converter maps
 * its own JSON-mode field onto this one Chat Completions shape, so a fixture's
 * `match.responseFormat` (see {@link responseFormatMatches}) compares one
 * value, whatever provider the request came from:
 *
 * - JSON output without a schema becomes `{ type: "json_object" }`.
 * - JSON output with a schema becomes
 *   `{ type: "json_schema", json_schema: { schema, name? } }`.
 *
 * The router only reads `type`; the schema is kept so the request hash and the
 * journal show what the client asked for.
 */
export type ResponseFormat = NonNullable<ChatCompletionRequest["response_format"]>;

/**
 * `{ response_format }` to spread into a converted request, or `{}` when the
 * request asked for no JSON output, so a plain request has no such key (its
 * journaled body stays as it was).
 */
export function responseFormatField(format: ResponseFormat | undefined): {
  response_format?: ResponseFormat;
} {
  return format === undefined ? {} : { response_format: format };
}

/** `{ type: "json_object" }`, or `json_schema` with the schema when one is given. */
export function jsonResponseFormat(schema?: unknown, name?: unknown): ResponseFormat {
  if (schema === undefined || schema === null) return { type: "json_object" };
  return {
    type: "json_schema",
    json_schema: { ...(typeof name === "string" && { name }), schema },
  };
}

const JSON_MODE_TYPES: ReadonlySet<string> = new Set(["json_object", "json_schema"]);

/**
 * The matches `onJsonOutput` built. Kept outside the match object, so the
 * fixture `getFixtures()` returns (and any serialization of it) shows only
 * `responseFormat: "json_object"`, as before.
 */
const anyJsonModeMatches = new WeakSet<FixtureMatch>();

/** Mark `match` so its `responseFormat` matches any JSON-mode request. */
export function matchAnyJsonMode(match: FixtureMatch): FixtureMatch {
  anyJsonModeMatches.add(match);
  return match;
}

/**
 * The fixture's `responseFormat` check. An explicit `responseFormat` matches
 * the request's normalized `response_format.type` exactly. The match
 * `onJsonOutput` built matches any JSON-mode request: `json_object` or
 * `json_schema`.
 */
export function responseFormatMatches(match: FixtureMatch, req: ChatCompletionRequest): boolean {
  if (match.responseFormat === undefined) return true;
  const type = req.response_format?.type;
  if (anyJsonModeMatches.has(match)) return type !== undefined && JSON_MODE_TYPES.has(type);
  return type === match.responseFormat;
}

const JSON_MIME = "application/json";

/**
 * Gemini `generateContent` (`generationConfig`): `responseMimeType:
 * "application/json"` asks for JSON, and `responseSchema` (OpenAPI subset) or
 * `responseJsonSchema` (JSON Schema) adds a schema. A schema with no MIME type
 * also asks for JSON. Any other MIME type (`text/plain`, `text/x.enum`) is not
 * JSON output. Read after `normalizeGeminiRequest`, so snake_case is covered.
 */
export function geminiResponseFormat(config: unknown): ResponseFormat | undefined {
  if (!isJsonObject(config)) return undefined;
  const mime = config.responseMimeType;
  const schema = config.responseJsonSchema ?? config.responseSchema;
  if (mime !== undefined && mime !== JSON_MIME) return undefined;
  if (mime === undefined && (schema === undefined || schema === null)) return undefined;
  return jsonResponseFormat(schema);
}

/**
 * Gemini Interactions: `response_format` is a `TextResponseFormat`
 * (`{ type: "text", mime_type: "application/json", schema? }`) or an array of
 * output formats holding one. The earlier shape, `response_mime_type:
 * "application/json"` with a bare JSON schema in `response_format`, is read too.
 */
export function interactionsResponseFormat(
  req: Record<string, unknown>,
): ResponseFormat | undefined {
  const formats = Array.isArray(req.response_format) ? req.response_format : [req.response_format];
  const text = formats.find((f) => isJsonObject(f) && f.type === "text");
  if (isJsonObject(text)) {
    return text.mime_type === JSON_MIME ? jsonResponseFormat(text.schema) : undefined;
  }
  if (req.response_mime_type !== JSON_MIME) return undefined;
  return jsonResponseFormat(isJsonObject(req.response_format) ? req.response_format : undefined);
}

/** Ollama `/api/chat` and `/api/generate`: `format: "json"`, or a JSON schema object. */
export function ollamaResponseFormat(format: unknown): ResponseFormat | undefined {
  if (format === "json") return jsonResponseFormat();
  if (isJsonObject(format)) return jsonResponseFormat(format);
  return undefined;
}

/**
 * Anthropic Messages body (on `/v1/messages`, and Bedrock InvokeModel for
 * Claude): `output_config.format: { type: "json_schema", schema }`, or the
 * earlier beta field `output_format` of the same shape.
 */
export function claudeResponseFormat(req: Record<string, unknown>): ResponseFormat | undefined {
  const config = req.output_config;
  const format =
    isJsonObject(config) && config.format !== undefined ? config.format : req.output_format;
  if (!isJsonObject(format) || format.type !== "json_schema") return undefined;
  return jsonResponseFormat(format.schema ?? {});
}

/**
 * Bedrock Converse: `outputConfig.textFormat: { type: "json_schema", structure:
 * { jsonSchema: { schema, name } } }`, where `schema` is a JSON string. A
 * string that parses is stored as the object; one that does not is kept as is.
 */
export function converseResponseFormat(outputConfig: unknown): ResponseFormat | undefined {
  if (!isJsonObject(outputConfig)) return undefined;
  const textFormat = outputConfig.textFormat;
  if (!isJsonObject(textFormat) || textFormat.type !== "json_schema") return undefined;
  const structure = textFormat.structure;
  const jsonSchema = isJsonObject(structure) ? structure.jsonSchema : undefined;
  if (!isJsonObject(jsonSchema)) return jsonResponseFormat({});
  return jsonResponseFormat(parseSchema(jsonSchema.schema) ?? {}, jsonSchema.name);
}

function parseSchema(schema: unknown): unknown {
  if (typeof schema !== "string") return schema;
  try {
    return JSON.parse(schema) as unknown;
  } catch {
    return schema;
  }
}
