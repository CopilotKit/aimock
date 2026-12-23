import type { IncomingHttpHeaders } from "node:http";
import { GEMINI_V1_ACTION_RE } from "../route-registry.js";

/**
 * True for /v1beta/ paths other than /v1beta/openai/, and for the Gemini
 * model actions Google also serves under /v1/. With the native auth
 * error policy, these paths answer 403/400 for API key rejections and 401 for
 * a rejected bearer token. Google's OpenAI-compatible base URL
 * (/v1beta/openai/) is served by the OpenAI handlers. Its auth rejections keep
 * the Google 401 UNAUTHENTICATED body.
 */
export function isGeminiDeveloperApiPath(pathname: string): boolean {
  return (
    (pathname.startsWith("/v1beta/") && !pathname.startsWith("/v1beta/openai/")) ||
    GEMINI_V1_ACTION_RE.test(pathname)
  );
}

/** Inbound HTTP auth uses only provider-owned paths; shared routes stay legacy. */
export function authErrorDialectForPath(pathname: string): "messages" | "gemini" | "openai" {
  if (pathname === "/v1/messages" || pathname === "/v1/messages/count_tokens") return "messages";
  if (
    pathname.startsWith("/v1beta/") ||
    GEMINI_V1_ACTION_RE.test(pathname) ||
    /^\/v1\/projects\/[^/]+\/locations\/[^/]+\/publishers\/google\//.test(pathname)
  )
    return "gemini";
  return "openai";
}

/**
 * Shared catalog response dialect. The list route uses it only under
 * `policy.modelCatalog: "native"`. Auth retains its pathname-selected dialect.
 */
export function isAnthropicModelRequest(headers: IncomingHttpHeaders): boolean {
  return (
    headers["anthropic-version"] !== undefined ||
    (headers["x-api-key"] !== undefined && headers.authorization === undefined)
  );
}

/** Static wire facts only. Status selection and transport behavior belong to callers. */
export const errorProfiles = {
  openai: { fixtureType: "server_error", validationType: "invalid_request_error" },
  messages: {
    fixtureType: "api_error",
    validationType: "invalid_request_error",
    requiredHeaders: ["anthropic-version"],
  },
  bedrock: {
    fixtureType: "api_error",
    validationType: "invalid_request_error",
    toolArgumentType: "InternalServerException",
  },
  "bedrock-converse": {
    fixtureType: "api_error",
    validationType: "invalid_request_error",
    toolArgumentType: "InternalServerException",
  },
  ollama: { fixtureType: "server_error", validationType: "invalid_request_error" },
  "ollama-embed": { fixtureType: "server_error", validationType: "invalid_request_error" },
  cohere: { fixtureType: "server_error", validationType: "invalid_request_error" },
  interactions: { fixtureType: "server_error", validationType: "invalid_request_error" },
  gemini: { fixtureType: "server_error", validationType: "invalid_request_error" },
} as const;

export type ErrorWire = keyof typeof errorProfiles;

/** Bedrock's body-level version and other wire families have no header requirement. */
export function missingRequiredHeader(
  wire: ErrorWire,
  headers: IncomingHttpHeaders,
): string | undefined {
  if (wire !== "messages") return;
  return errorProfiles.messages.requiredHeaders.find((name) => headers[name] === undefined);
}
