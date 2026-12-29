import type { FixtureHold } from "./types.js";

export interface A2AMockOptions {
  port?: number;
  host?: string;
  /**
   * Let any web origin and any Host use the standalone server's
   * `/__aimock/*` paths, such as the `/__aimock/streams` routes (default:
   * false). When off, they get the same local-only Origin and Host checks
   * as LLMock's control API (see `MockServerOptions.allowCrossOrigin`).
   * When omitted, `AIMOCK_ALLOW_CROSS_ORIGIN=1` (or `true`) turns it on.
   */
  allowCrossOrigin?: boolean;
  /**
   * Extra `Host` names the standalone server's `/__aimock/*` paths
   * accept (see `MockServerOptions.allowedHosts`). `AIMOCK_ALLOWED_HOSTS`
   * adds more. A value other than an array of host names makes `start()`
   * reject.
   */
  allowedHosts?: string[];
  /**
   * Match `/g` and `/y` message, task and streaming-task patterns from the
   * start of the text on every request, and leave the caller's `lastIndex`
   * alone (default: false). When off, `lastIndex` carries over between
   * requests, so a repeated request can miss. Conversation patterns always
   * match from the start.
   */
  statelessPatterns?: boolean;
}

export interface A2AAgentDefinition {
  name: string;
  description?: string;
  version?: string;
  skills?: Array<{ id: string; name: string; description?: string; tags?: string[] }>;
  capabilities?: { streaming?: boolean };
}

export type A2APart =
  { text: string } | { data: unknown; mediaType?: string } | { url: string; mediaType?: string };

export interface A2AArtifact {
  artifactId?: string;
  name?: string;
  description?: string;
  parts: A2APart[];
}

export interface A2ATaskResponse {
  artifacts?: A2AArtifact[];
}

export interface A2AConversationOptions {
  /** Maximum accepted message IDs retained per task for exact response replay. */
  replayLimit?: number;
}

export interface A2AConversationTurn {
  pattern: string | RegExp;
  response: {
    state: "TASK_STATE_INPUT_REQUIRED" | "TASK_STATE_COMPLETED" | "TASK_STATE_FAILED";
    parts?: A2APart[];
    artifacts?: A2AArtifact[];
  };
  /**
   * Hold this turn's streamed reply before its one event until a test
   * releases it. Only `SendStreamingMessage` streams: a `SendMessage` that
   * reaches a turn with `hold` gets JSON-RPC error -32000.
   */
  hold?: FixtureHold;
}

export type A2AStreamEvent =
  | { type: "status"; state: A2ATaskState }
  | { type: "artifact"; parts: A2APart[]; append?: boolean; lastChunk?: boolean; name?: string };

export interface A2ATask {
  id: string;
  contextId: string;
  status: { state: A2ATaskState; message?: A2AMessage; timestamp: string };
  artifacts: A2AArtifact[];
  history: A2AMessage[];
}

export type A2ARole = "ROLE_USER" | "ROLE_AGENT";

export interface A2AMessage {
  messageId: string;
  role: A2ARole;
  parts: A2APart[];
  taskId?: string;
  contextId?: string;
}

export type A2ATaskState =
  | "TASK_STATE_SUBMITTED"
  | "TASK_STATE_WORKING"
  | "TASK_STATE_COMPLETED"
  | "TASK_STATE_FAILED"
  | "TASK_STATE_CANCELED"
  | "TASK_STATE_INPUT_REQUIRED";
