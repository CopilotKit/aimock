export interface MCPMockOptions {
  port?: number;
  host?: string;
  serverInfo?: { name: string; version: string };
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
}

export interface MCPToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface MCPResourceDefinition {
  uri: string;
  name: string;
  mimeType?: string;
  description?: string;
}

export interface MCPPromptDefinition {
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

export type MCPContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | {
      type: "resource";
      resource: { uri: string; text?: string; blob?: string; mimeType?: string };
    };

export interface MCPResourceContent {
  text?: string;
  blob?: string;
  mimeType?: string;
}

export interface MCPPromptResult {
  messages: Array<{ role: string; content: MCPContent }>;
}

export interface MCPSession {
  id: string;
  initialized: boolean;
  createdAt: number;
  /** Test id supplied at `initialize`; per-request values win. */
  testId?: string;
  /** Context supplied at `initialize`; per-request values win. */
  context?: string;
  /** Undeclared-tool policy override supplied at `initialize`; per-request values win. */
  undeclared?: "allow" | "deny";
}
