import { errorProfiles, type ErrorWire } from "./profiles.js";

export type ErrorPurpose =
  | "validation"
  | "strict-miss"
  | "fixture-miss"
  | "thinking"
  | "fixture"
  | "tool-argument"
  | "misbehavior"
  | "unknown-response"
  | "transport-failure"
  | "route-failure"
  | "stream-failure"
  | "invalid-misbehavior-header"
  | "authentication"
  | "legacy-auth";

export interface ErrorDetails {
  message: string;
  type?: string | null;
  param?: string | null;
  /** Explicitly retain the native OpenAI param slot; omitted preserves legacy templates. */
  includeParam?: true;
  /**
   * Anthropic `request_id` body field, set by native header-policy and auth rejects.
   * On native auth rejects it equals the `request-id` response header.
   */
  requestId?: string;
  code?: string | null;
  bodyCode?: number;
  status?: string | null;
  googleDetails?: {
    "@type": string;
    reason: string;
    domain: string;
    metadata: { code: string };
  }[];
  /**
   * Gemini Developer API inbound rejection: no key, a malformed or unknown
   * x-goog-api-key, a rejected bearer token, or credentials that match two
   * different configured keys. A bad non-Google header next to one valid
   * Google key also maps to one of these (see googleApiKeyRejectionReason).
   */
  googleApiKeyRejection?: GoogleApiKeyRejection;
  /** RPC method for the `unauthenticated` ErrorInfo metadata; omitted when the path names none. */
  googleMethod?: string;
  /**
   * Gemini `thinking` refusals on Google's OpenAI-compatible Chat Completions, which answers a
   * Google error inside a JSON list (`[{"error":{...}}]`) rather than the native `{"error":{...}}`.
   */
  googleOpenAICompat?: true;
}

export type GoogleApiKeyRejection = "missing" | "invalid" | "conflict" | "unauthenticated";

/**
 * Gemini Developer API key rejections. `code` is the HTTP status and the body
 * `error.code`. `status` is the gRPC status, `reason` is the ErrorInfo reason,
 * and `message` is the body message. `missing`, `invalid`, and
 * `unauthenticated` match live captures. `conflict` (two different valid
 * keys) has no live capture. It uses Google's INVALID_ARGUMENT shape with an
 * aimock-written message and no ErrorInfo, rather than claim the key is
 * invalid. `unauthenticated` is a rejected `Authorization: Bearer` token,
 * which Google reads as an OAuth token. Its ErrorInfo has no domain and comes
 * without a LocalizedMessage. It carries the RPC method only on `/v1beta/models`
 * and `/v1beta/models/{id}:{action}` paths, and on the `/v1/models/{id}:{action}`
 * paths aimock serves for Gemini; other paths omit `method`.
 */
export const GOOGLE_API_KEY_REJECTIONS = {
  missing: {
    code: 403,
    status: "PERMISSION_DENIED",
    reason: "ACCESS_DENIED",
    message: "Permission denied on the service.",
  },
  invalid: {
    code: 400,
    status: "INVALID_ARGUMENT",
    reason: "API_KEY_INVALID",
    message: "API key not valid. Please pass a valid API key.",
  },
  conflict: {
    code: 400,
    status: "INVALID_ARGUMENT",
    message: "Multiple different API keys were provided. Pass exactly one API key.",
  },
  unauthenticated: {
    code: 401,
    status: "UNAUTHENTICATED",
    reason: "CREDENTIALS_MISSING",
    message:
      "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.",
  },
} as const satisfies Record<
  GoogleApiKeyRejection,
  { code: number; status: string; reason?: string; message: string }
>;

type OpenAIInnerDetails = Pick<
  ErrorDetails,
  "message" | "type" | "param" | "code" | "includeParam"
>;
type OpenAIInnerBody = {
  message: string;
  type?: string | null;
  param?: string | null;
  code?: string | null;
};
type ServiceValidationBody = { error: { message: string; type: string } };
type OpenRouterErrorBody = {
  error: { code: number; message: string; metadata?: Record<string, unknown> };
};

/** Common error owner; fixed native forms preserve caller signatures and ordering. */
export function buildOpenAIError(details: OpenAIInnerDetails): OpenAIInnerBody;
export function buildOpenAIError(
  purpose: "service-validation",
  details: { message: string },
): ServiceValidationBody;
export function buildOpenAIError(
  purpose: "openrouter-error",
  details: { code: number; message: string; metadata?: Record<string, unknown> },
): OpenRouterErrorBody;
export function buildOpenAIError(
  input: OpenAIInnerDetails | "service-validation" | "openrouter-error",
  details?: { message: string; code?: number; metadata?: Record<string, unknown> },
): OpenAIInnerBody | ServiceValidationBody | OpenRouterErrorBody {
  if (input === "service-validation") {
    if (!details) throw new TypeError("Missing service validation error details");
    return {
      error: { message: details.message, type: errorProfiles.openai.validationType },
    };
  }
  if (input === "openrouter-error") {
    if (!details || typeof details.code !== "number")
      throw new TypeError("Missing OpenRouter numeric error details");
    return {
      error: {
        code: details.code,
        message: details.message,
        ...(details.metadata !== undefined && { metadata: details.metadata }),
      },
    };
  }
  return {
    message: input.message,
    type: input.type,
    ...(input.includeParam === true ? { param: input.param ?? null } : {}),
    code: input.code,
  };
}

/** Native purpose templates preserve field presence and insertion order. No status or I/O. */
export function renderError(
  wire: ErrorWire,
  purpose: ErrorPurpose,
  details: ErrorDetails,
): { body: string; headers?: Record<string, string> } {
  if (wire === "ollama-embed") {
    return { body: JSON.stringify({ error: details.message }) };
  }
  const profile = errorProfiles[wire];
  if (
    wire === "interactions" &&
    (purpose === "validation" ||
      purpose === "strict-miss" ||
      purpose === "fixture-miss" ||
      purpose === "fixture" ||
      purpose === "misbehavior" ||
      purpose === "unknown-response")
  ) {
    return {
      body: JSON.stringify({
        error: { code: details.code ?? "INVALID_ARGUMENT", message: details.message },
      }),
    };
  }
  switch (purpose) {
    case "authentication":
      if (wire === "messages") {
        return {
          body: JSON.stringify({
            type: "error",
            error: { type: "authentication_error", message: details.message },
            ...(details.requestId !== undefined ? { request_id: details.requestId } : {}),
          }),
        };
      }
      if (wire === "gemini" && details.googleApiKeyRejection !== undefined) {
        const rejection = GOOGLE_API_KEY_REJECTIONS[details.googleApiKeyRejection];
        if (details.googleApiKeyRejection === "unauthenticated") {
          return {
            body: JSON.stringify({
              error: {
                code: rejection.code,
                message: rejection.message,
                status: rejection.status,
                details: [
                  {
                    "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                    reason: GOOGLE_API_KEY_REJECTIONS.unauthenticated.reason,
                    metadata: {
                      service: "generativelanguage.googleapis.com",
                      ...(details.googleMethod !== undefined
                        ? { method: details.googleMethod }
                        : {}),
                    },
                  },
                ],
              },
            }),
          };
        }
        if (!("reason" in rejection)) {
          return {
            body: JSON.stringify({
              error: { code: rejection.code, message: rejection.message, status: rejection.status },
            }),
          };
        }
        return {
          body: JSON.stringify({
            error: {
              code: rejection.code,
              message: rejection.message,
              status: rejection.status,
              details: [
                {
                  "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                  reason: rejection.reason,
                  domain: "googleapis.com",
                  metadata: { service: "generativelanguage.googleapis.com" },
                },
                {
                  "@type": "type.googleapis.com/google.rpc.LocalizedMessage",
                  locale: "en-US",
                  message: rejection.message,
                },
              ],
            },
          }),
        };
      }
      if (wire === "gemini") {
        return {
          body: JSON.stringify({
            error: { code: 401, message: details.message, status: "UNAUTHENTICATED" },
          }),
        };
      }
      return renderError(wire, "legacy-auth", details);
    case "legacy-auth":
      return {
        body: JSON.stringify({
          error: {
            message: details.message,
            type: "authentication_error",
            code: "invalid_api_key",
          },
        }),
      };
    case "stream-failure":
      return { body: JSON.stringify({ error: { message: details.message } }) };
    case "route-failure":
      return {
        body: JSON.stringify({ error: { message: details.message, type: details.type } }),
      };
    case "invalid-misbehavior-header":
      if (wire === "ollama") return { body: JSON.stringify({ error: details.message }) };
      if (wire === "cohere") return { body: JSON.stringify({ message: details.message }) };
      if (wire === "interactions") {
        return {
          body: JSON.stringify({ error: { code: details.code, message: details.message } }),
        };
      }
      if (wire === "gemini") {
        return {
          body: JSON.stringify({
            error: { code: 400, message: details.message, status: "INVALID_ARGUMENT" },
          }),
        };
      }
      if (wire === "messages") {
        return {
          body: JSON.stringify({
            type: "error",
            error: { type: profile.validationType, code: details.code, message: details.message },
          }),
        };
      }
      if (wire === "bedrock" || wire === "bedrock-converse") {
        return {
          body: JSON.stringify({ __type: "ValidationException", message: details.message }),
        };
      }
      return {
        body: JSON.stringify({
          error: { message: details.message, type: profile.validationType, code: details.code },
        }),
      };
    case "validation":
    case "strict-miss":
    case "fixture-miss":
      if (wire === "gemini") {
        return {
          body: JSON.stringify({
            error: { message: details.message, code: details.bodyCode, status: details.status },
          }),
        };
      }
      if (wire === "openai") {
        return {
          body: JSON.stringify({
            error: buildOpenAIError({
              ...details,
              type: details.type ?? profile.validationType,
            }),
          }),
        };
      }
      return {
        body: JSON.stringify({
          error: { message: details.message, type: details.type ?? profile.validationType },
        }),
      };
    case "thinking":
      // Bedrock refuses the model's thinking errors as a ValidationException carrying the
      // model's message (InvokeModel and Converse alike).
      if (wire === "bedrock" || wire === "bedrock-converse") {
        return {
          body: JSON.stringify({ message: details.message }),
          headers: { "x-amzn-errortype": "ValidationException" },
        };
      }
      // Gemini's thought-signature refusals: 400 INVALID_ARGUMENT, natively an object and on
      // Google's OpenAI-compatible endpoint the same error inside a JSON list.
      if (wire === "gemini") {
        const error = {
          error: { code: 400, message: details.message, status: "INVALID_ARGUMENT" },
        };
        return { body: JSON.stringify(details.googleOpenAICompat ? [error] : error) };
      }
      return {
        body: JSON.stringify({
          type: "error",
          error: { type: details.type ?? profile.validationType, message: details.message },
          ...(wire === "messages" && details.requestId !== undefined
            ? { request_id: details.requestId }
            : {}),
        }),
      };
    case "fixture":
      if (wire === "gemini") {
        return {
          body: JSON.stringify({
            error: { code: details.bodyCode, message: details.message, status: details.status },
          }),
        };
      }
      if (wire === "openai") {
        return {
          body: JSON.stringify({
            error: {
              message: details.message,
              type: details.type ?? profile.fixtureType,
              param: details.param ?? null,
              code: details.code ?? null,
            },
          }),
        };
      }
      return {
        body: JSON.stringify({
          type: "error",
          error: { type: details.type ?? profile.fixtureType, message: details.message },
        }),
      };
    case "tool-argument":
      if (wire === "ollama") {
        return { body: JSON.stringify({ error: details.message, code: details.code }) };
      }
      if (wire === "interactions") {
        return {
          body: JSON.stringify({ error: { code: details.code, message: details.message } }),
        };
      }
      if (wire === "gemini") {
        return {
          body: JSON.stringify({
            error: {
              code: 500,
              message: details.message,
              status: "INTERNAL",
              details: details.googleDetails,
            },
          }),
        };
      }
      if (wire === "bedrock" || wire === "bedrock-converse") {
        return {
          body: JSON.stringify({
            __type: details.type ?? errorProfiles.bedrock.toolArgumentType,
            message: details.message,
            reason: details.code,
          }),
        };
      }
      if (wire === "messages") {
        return {
          body: JSON.stringify({
            type: "error",
            error: {
              type: details.type ?? profile.fixtureType,
              code: details.code,
              message: details.message,
            },
          }),
        };
      }
      return {
        body: JSON.stringify({
          error: {
            message: details.message,
            type: details.type ?? profile.fixtureType,
            code: details.code,
          },
        }),
      };
    case "misbehavior":
      if (wire === "openai") {
        return { body: JSON.stringify({ error: buildOpenAIError(details) }) };
      }
      if (wire === "gemini") {
        return {
          body: JSON.stringify({
            error: { code: details.bodyCode, message: details.message, status: details.status },
          }),
        };
      }
      if (wire === "cohere") {
        return { body: JSON.stringify({ message: details.message, code: details.code }) };
      }
      if (wire === "ollama") {
        return { body: JSON.stringify({ error: `${details.code}: ${details.message}` }) };
      }
      if (wire === "bedrock-converse") {
        return {
          body: JSON.stringify({
            __type: details.type,
            message: details.message,
            code: details.code,
          }),
          headers:
            details.type === undefined || details.type === null
              ? undefined
              : { "x-amzn-errortype": details.type },
        };
      }
      if (wire === "bedrock") {
        return {
          body: JSON.stringify({
            __type: details.type,
            code: details.code,
            message: details.message,
          }),
          headers:
            details.type === undefined || details.type === null
              ? undefined
              : { "x-amzn-errortype": details.type },
        };
      }
      return {
        body: JSON.stringify({
          type: "error",
          error: { type: details.type, code: details.code, message: details.message },
        }),
      };
    case "unknown-response":
      if (wire === "gemini") {
        return {
          body: JSON.stringify({
            error: { message: details.message, code: details.bodyCode, status: details.status },
          }),
        };
      }
      if (wire === "openai") {
        return {
          body: JSON.stringify({
            error: buildOpenAIError({ ...details, type: details.type ?? "server_error" }),
          }),
        };
      }
      return {
        body: JSON.stringify({
          error: { message: details.message, type: details.type ?? "server_error" },
        }),
      };
    case "transport-failure":
      return {
        body: JSON.stringify({
          error: { message: details.message, type: details.type ?? "proxy_error" },
        }),
      };
  }
}
