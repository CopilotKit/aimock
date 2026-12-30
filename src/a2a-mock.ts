import * as http from "node:http";
import type { FixtureHold, Mountable, StreamFilter, StreamInfo } from "./types.js";
import type { Journal } from "./journal.js";
import type { MetricsRegistry } from "./metrics.js";
import type {
  A2AAgentDefinition,
  A2AArtifact,
  A2AConversationOptions,
  A2AConversationTurn,
  A2AMockOptions,
  A2APart,
  A2AStreamEvent,
  A2ATask,
} from "./a2a-types.js";
import type { PatternEntry, StreamingTaskPatternEntry } from "./a2a-handler.js";
import {
  buildAgentCard,
  createA2AMethods,
  extractText,
  findStreamingMatch,
  HOLD_NOT_STREAMED,
  TERMINAL_STATES,
} from "./a2a-handler.js";
import { createJsonRpcDispatcher, errorResponse } from "./jsonrpc.js";
import type { JsonRpcResponse } from "./jsonrpc.js";
import { generateId, flattenHeaders, readBody, resolveTestId } from "./helpers.js";
import { ConversationStore, conversationPattern, matchesConversation } from "./a2a-conversation.js";
import type { ConversationPatternEntry } from "./a2a-conversation.js";
import {
  handleStreamControl,
  holdErrorMessage,
  StreamHoldControls,
  StreamHoldRegistry,
  type HoldRecord,
  type StreamRelease,
} from "./response/hold.js";
import { httpLifecycle, markInterrupted, type DeliveryLifecycle } from "./response/lifecycle.js";
import {
  isCorsPreflight,
  localAccessViolation,
  resolveLocalAccessPolicy,
  setControlCorsHeaders,
  standalonePathname,
  writeLocalAccessRejection,
} from "./local-access.js";

/**
 * The conversation store, plus what stream hold needs: the turns each task
 * belongs to, the turn a streamed send answers, and the rejection of a held
 * turn reached by a non-streamed send (`SendMessage`, or a batched
 * `SendStreamingMessage`).
 */
class HoldAwareConversationStore extends ConversationStore {
  private turnsByTask = new Map<string, A2AConversationTurn[]>();

  constructor(private readonly allTasks: Map<string, A2ATask>) {
    super(allTasks);
  }

  override clear(): void {
    super.clear();
    this.turnsByTask.clear();
  }

  override send(
    params: unknown,
    id: string | number,
    text: string,
    entry?: ConversationPatternEntry,
  ): JsonRpcResponse {
    const taskId = (params as { message?: { taskId?: unknown } } | undefined)?.message?.taskId;
    if (this.nextTurn(taskId, text, entry)?.hold !== undefined) {
      return errorResponse(-32000, HOLD_NOT_STREAMED, id);
    }
    const { response, commit } = this.prepareTurn(params, id, text, entry);
    commit();
    return response;
  }

  /**
   * A streamed send: the reply, the `hold` of the turn it answers, and
   * `commit`, which records that turn. Nothing changes until `commit` runs,
   * so a held stream that is cut leaves the conversation as it was.
   */
  sendStreamed(
    params: unknown,
    id: string | number,
    text: string,
    entry?: ConversationPatternEntry,
  ): { response: JsonRpcResponse; hold: FixtureHold | undefined; commit: () => void } {
    return this.prepareTurn(params, id, text, entry);
  }

  private prepareTurn(
    params: unknown,
    id: string | number,
    text: string,
    entry: ConversationPatternEntry | undefined,
  ): { response: JsonRpcResponse; hold: FixtureHold | undefined; commit: () => void } {
    const taskId = (params as { message?: { taskId?: unknown } } | undefined)?.message?.taskId;
    const prepared = this.prepare(params, id, text, entry);
    const task = answeredTask(prepared.response);
    const turns =
      entry?.turns ?? (typeof taskId === "string" ? this.turnsByTask.get(taskId) : undefined);
    // Each answered turn adds a user and an agent message to the history.
    const hold = task && turns?.[task.history.length / 2 - 1]?.hold;
    const commit = (): void => {
      prepared.commit?.();
      if (task && turns) this.turnsByTask.set(task.id, turns);
    };
    return { response: prepared.response, hold, commit };
  }

  /** The turn a send would answer, when its pattern matches `text`. */
  private nextTurn(
    taskId: unknown,
    text: string,
    entry: ConversationPatternEntry | undefined,
  ): A2AConversationTurn | undefined {
    let turn: A2AConversationTurn | undefined;
    if (typeof taskId === "string" && this.owns(taskId)) {
      const task = this.allTasks.get(taskId);
      turn = task && this.turnsByTask.get(taskId)?.[task.history.length / 2];
    } else {
      turn = entry?.turns[0];
    }
    return turn && matchesConversation(text, turn.pattern) ? turn : undefined;
  }
}

function answeredTask(response: JsonRpcResponse): A2ATask | undefined {
  if (response.error) return undefined;
  return (response.result as { task?: A2ATask } | undefined)?.task;
}

/** Throw a `TypeError` naming `path` when `hold` is invalid. */
function assertValidHold(hold: unknown, path: string): void {
  const invalid = holdErrorMessage(hold, path);
  if (invalid !== undefined) throw new TypeError(invalid);
}

interface HeldStream {
  record: HoldRecord;
  lifecycle: DeliveryLifecycle;
}

export class A2AMock implements Mountable {
  private agents: Map<string, { def: A2AAgentDefinition; patterns: PatternEntry[] }> = new Map();
  private tasks: Map<string, A2ATask> = new Map();
  private conversations = new HoldAwareConversationStore(this.tasks);
  private server: http.Server | null = null;
  private journal: Journal | null = null;
  private registry: MetricsRegistry | null = null;
  private options: A2AMockOptions;
  private baseUrl = "";
  private dispatcher: ReturnType<typeof createJsonRpcDispatcher>;
  /** The registry streams register in: this mock's own until a host sets one. */
  private streamHolds = new StreamHoldRegistry();
  private ownsHoldRegistry = true;
  /** Whether `start()` or a host bound the registry (`holdRegistry()`). */
  private holdRegistryBound = false;
  private readonly holdControls = new StreamHoldControls(() => this.streamHolds);
  private readonly streamingTaskHolds = new WeakMap<StreamingTaskPatternEntry, FixtureHold>();

  constructor(options?: A2AMockOptions) {
    this.options = options ?? {};
    this.dispatcher = this.buildDispatcher();
  }

  private buildDispatcher() {
    const methods = createA2AMethods(
      this.agents,
      this.tasks,
      this.conversations,
      (entry) => this.streamingTaskHolds.has(entry),
      this.options.statelessPatterns,
    );
    return createJsonRpcDispatcher({ methods });
  }

  // ---- Agent registration ----

  registerAgent(def: A2AAgentDefinition): this {
    this.agents.set(def.name, { def, patterns: [] });
    return this;
  }

  // ---- Pattern registration ----

  onMessage(agentName: string, pattern: string | RegExp, parts: A2APart[]): this {
    const agent = this.agents.get(agentName);
    if (!agent) {
      throw new Error(`Agent "${agentName}" not registered`);
    }
    agent.patterns.push({ kind: "message", pattern, agentName, parts });
    return this;
  }

  onTask(agentName: string, pattern: string | RegExp, artifacts: A2AArtifact[]): this {
    const agent = this.agents.get(agentName);
    if (!agent) {
      throw new Error(`Agent "${agentName}" not registered`);
    }
    agent.patterns.push({ kind: "task", pattern, agentName, artifacts });
    return this;
  }

  /**
   * Stream `events` for a `SendStreamingMessage` that matches `pattern`.
   * `opts.hold` holds the stream after `afterFrames` events until a test
   * releases it; an invalid `hold` throws a `TypeError`.
   */
  onStreamingTask(
    agentName: string,
    pattern: string | RegExp,
    events: A2AStreamEvent[],
    delayMs?: number,
    opts?: { hold?: FixtureHold },
  ): this {
    const agent = this.agents.get(agentName);
    if (!agent) {
      throw new Error(`Agent "${agentName}" not registered`);
    }
    const hold = opts?.hold;
    if (hold !== undefined) assertValidHold(hold, "hold");
    const entry: StreamingTaskPatternEntry = {
      kind: "streamingTask",
      pattern,
      agentName,
      events,
      delayMs,
    };
    if (hold !== undefined) this.streamingTaskHolds.set(entry, hold);
    agent.patterns.push(entry);
    return this;
  }

  onConversation(
    agentName: string,
    turns: A2AConversationTurn[],
    options?: A2AConversationOptions,
  ): this {
    const agent = this.agents.get(agentName);
    if (!agent) throw new Error(`Agent "${agentName}" not registered`);
    if (Array.isArray(turns)) {
      turns.forEach((turn, index) => {
        if (turn?.hold !== undefined) assertValidHold(turn.hold, `turns[${index}].hold`);
      });
    }
    agent.patterns.push(conversationPattern(agentName, turns, options));
    return this;
  }

  // ---- Mountable interface ----

  private journalRequest(req: http.IncomingMessage, pathname: string, status: number): void {
    if (this.journal) {
      this.journal.add({
        // req.url keeps the mount prefix and the query string, which pathname
        // (the mount-relative sub-path) drops; the journal's ?path= and
        // ?testId= filters both read this field.
        method: req.method ?? "POST",
        path: req.url ?? pathname,
        headers: flattenHeaders(req.headers),
        body: null,
        service: "a2a",
        response: { status, fixture: null },
      });
    }
  }

  async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ): Promise<boolean> {
    // Agent card endpoint
    if (req.method === "GET" && pathname === "/.well-known/agent-card.json") {
      if (this.registry) {
        this.registry.incrementCounter("aimock_a2a_requests_total", { method: "GetAgentCard" });
      }
      const card = buildAgentCard(this.agents, this.baseUrl);
      res.writeHead(200, {
        "Content-Type": "application/json",
        "A2A-Version": "1.0",
      });
      res.end(JSON.stringify(card));
      this.journalRequest(req, pathname, 200);
      return true;
    }

    // JSON-RPC endpoint
    if (req.method === "POST" && (pathname === "/" || pathname === "")) {
      const body = await readBody(req);

      // Check for SendStreamingMessage before dispatching
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "A2A-Version": "1.0",
        });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          }),
        );
        this.journalRequest(req, pathname, 200);
        return true;
      }

      // Record A2A method metric
      if (this.registry) {
        const rpcMethod =
          typeof parsed === "object" && parsed !== null && "method" in parsed
            ? String((parsed as Record<string, unknown>).method)
            : "unknown";
        this.registry.incrementCounter("aimock_a2a_requests_total", { method: rpcMethod });
      }

      if (isStreamingRequest(parsed)) {
        await this.handleStreamingMessage(parsed as Record<string, unknown>, req, res);
        return true;
      }

      // Regular JSON-RPC dispatch
      // Add A2A-Version header before dispatching
      res.setHeader("A2A-Version", "1.0");

      await this.dispatcher(req, res, body);

      // Journal the request after the handler completes
      this.journalRequest(req, pathname, res.statusCode);

      return true;
    }

    return false;
  }

  health(): { status: string; agents: number; tasks: number } {
    return {
      status: "ok",
      agents: this.agents.size,
      tasks: this.tasks.size,
    };
  }

  setJournal(journal: Journal): void {
    this.journal = journal;
  }

  setRegistry(registry: MetricsRegistry): void {
    this.registry = registry;
  }

  /** Use the host's stream hold registry (a mount on LLMock). */
  setStreamHoldRegistry(registry: StreamHoldRegistry): void {
    this.streamHolds = registry;
    this.ownsHoldRegistry = false;
    this.holdRegistryBound = true;
  }

  // ---- Stream hold ----

  /** Snapshots of the streams that have a hold, oldest first. */
  streams(filter?: StreamFilter): StreamInfo[] {
    return this.holdControls.streams(filter);
  }

  /**
   * Resolve with the first matching stream that is held, at once if one
   * already is. `filter.state` is ignored. Rejects when `timeoutMs` (default
   * 5000) passes, when `filter.id` names a stream that finished, or on a
   * reset or shutdown.
   */
  waitForHeld(filter?: StreamFilter & { timeoutMs?: number }): Promise<StreamInfo> {
    return this.holdControls.waitForHeld(filter);
  }

  /**
   * Release a held stream by `frames` more counted frames, or `all` of the
   * rest. Throws an `Error` whose `code` is `unknown_stream`, `not_held` or
   * `finished`, as the HTTP route answers 404, 409 or 410.
   */
  releaseStream(id: string, release: StreamRelease): StreamInfo {
    return this.holdControls.releaseStream(id, release);
  }

  /**
   * @internal The stream hold registry in use: this mock's own, or the
   * host's once mounted.
   */
  holdRegistry(): StreamHoldRegistry | undefined {
    return this.holdRegistryBound ? this.streamHolds : undefined;
  }

  /** Abort this mock's held streams: all of them standalone, only its own when mounted. */
  private abortHolds(): void {
    if (this.ownsHoldRegistry) this.streamHolds.abortAll();
    else this.streamHolds.abortOwnedBy(this);
  }

  // ---- Standalone mode ----

  async start(): Promise<string> {
    if (this.server) {
      throw new Error("A2AMock server already started");
    }
    const host = this.options.host ?? "127.0.0.1";
    const port = this.options.port ?? 0;
    // A non-boolean allowCrossOrigin, a non-array allowedHosts or an invalid
    // host name throws here. A failed start changes nothing.
    const localAccess = resolveLocalAccessPolicy(host, this.options);

    return new Promise<string>((resolve, reject) => {
      const srv = http.createServer(async (req, res) => {
        // The local-access check below reads the raw Host header itself.
        const pathname = standalonePathname(req, res, localAccess);
        if (pathname === null) return;
        // Every /__aimock path is local-only, as on LLMock's control API;
        // the stream hold routes are served here, any other as before.
        if (pathname === "/__aimock" || pathname.startsWith("/__aimock/")) {
          const violation = localAccessViolation(req, localAccess);
          if (violation !== null) {
            // Logged as LLMock logs it; the standalone server always prints.
            console.warn(`A2AMock: ${req.method ?? "?"} ${pathname}: ${violation}`);
            // A loopback Origin refused only for its Host can read the 403;
            // a foreign Origin still gets no ACAO, as on LLMock.
            setControlCorsHeaders(req, res, localAccess);
            writeLocalAccessRejection(res, violation);
            return;
          }
          // The control CORS headers and preflight answer, as on LLMock. Any
          // other OPTIONS goes to the handler, as before (record mode forwards it).
          setControlCorsHeaders(req, res, localAccess);
          if (isCorsPreflight(req)) {
            res.writeHead(204);
            res.end();
            return;
          }
          const handled = await handleStreamControl(
            req,
            res,
            pathname.slice("/__aimock".length),
            this.streamHolds,
          ).catch((err) => {
            console.error("A2AMock request error:", err);
            if (!res.headersSent) {
              res.writeHead(500);
              res.end("Internal server error");
            } else if (!res.writableEnded) {
              res.end();
            }
            return true;
          });
          if (handled) return;
        }
        await this.handleRequest(req, res, pathname).catch((err) => {
          console.error("A2AMock request error:", err);
          if (!res.headersSent) {
            res.writeHead(500);
            res.end("Internal server error");
          } else if (!res.writableEnded) {
            res.end();
          }
          this.journalRequest(req, pathname, res.statusCode);
        });
      });

      srv.on("error", reject);

      srv.listen(port, host, () => {
        // Only a listening server binds a new registry, as each LLMock server
        // does: a listen error (EADDRINUSE) leaves the old one in place.
        if (this.ownsHoldRegistry) this.streamHolds = new StreamHoldRegistry();
        this.holdRegistryBound = true;
        const addr = srv.address();
        if (typeof addr === "object" && addr !== null) {
          this.baseUrl = `http://${host}:${addr.port}`;
        }
        this.server = srv;
        resolve(this.baseUrl);
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.server) {
      throw new Error("A2AMock server not started");
    }
    const srv = this.server;
    if (this.ownsHoldRegistry) this.streamHolds.close();
    else this.streamHolds.abortOwnedBy(this);
    await new Promise<void>((resolve, reject) => {
      srv.close((err: Error | undefined) => (err ? reject(err) : resolve()));
    });
    this.server = null;
  }

  get url(): string {
    if (!this.server) {
      throw new Error("A2AMock server not started");
    }
    return this.baseUrl;
  }

  // ---- Reset ----

  reset(): this {
    this.abortHolds();
    // Standalone, forget the records too, as LLMock's reset does. stop()
    // keeps them, as LLMock.stop() does. A mounted mock never clears the
    // host's registry.
    if (this.ownsHoldRegistry) this.streamHolds.clear();
    this.agents.clear();
    this.tasks.clear();
    this.conversations.clear();
    return this;
  }

  // ---- Internal: set base URL when mounted ----

  setBaseUrl(url: string): void {
    this.baseUrl = url;
  }

  // ---- Private: streaming handler ----

  private async handleStreamingMessage(
    parsed: Record<string, unknown>,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const params = parsed.params as Record<string, unknown> | undefined;
    const id = parsed.id as string | number;
    const text = extractText(params, true);
    const message = params?.message as { taskId?: unknown } | undefined;
    const owned = this.conversations.owns(message?.taskId);
    const entry = owned
      ? null
      : findStreamingMatch(text, this.agents, this.options.statelessPatterns);

    if (owned || entry?.kind === "conversation") {
      const { response, hold, commit } = this.conversations.sendStreamed(
        params,
        id,
        text,
        entry?.kind === "conversation" ? entry : undefined,
      );
      res.writeHead(200, {
        "Content-Type": response.error ? "application/json" : "text/event-stream",
        "Cache-Control": "no-cache",
        "A2A-Version": "1.0",
      });
      if (hold === undefined) {
        commit();
        res.end(
          response.error ? JSON.stringify(response) : `data: ${JSON.stringify(response)}\n\n`,
        );
        this.journalRequest(req, "/", res.statusCode);
        return;
      }
      // Held turn: its one event is the completion frame, so the hold sits
      // before it. The bytes are the same: write the event, then end.
      const held = this.registerHold(req, res, hold, 0, 0, true);
      let completed = false;
      try {
        if (held.record.gate.mustWait() && !(await this.waitAtGate(res, held.record, true))) {
          this.journalInterrupted(req, res, held, req.url ?? "/");
          return;
        }
        res.write(`data: ${JSON.stringify(response)}\n\n`);
        // Only a reply that was written counts as an answered turn.
        commit();
        held.record.gate.completionWritten();
        res.end();
        completed = true;
        const journalId = this.journalStreamed(req, res, req.url ?? "/");
        if (journalId !== undefined) held.record.setJournalId(journalId);
      } finally {
        held.record.finish(completed ? "completed" : "interrupted", held.lifecycle.reason());
        held.lifecycle.dispose();
      }
      return;
    }
    extractText(params); // Non-conversation fixtures keep the legacy throw on null parts.

    if (!entry) {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "A2A-Version": "1.0",
      });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: "No matching pattern for message" },
        }),
      );
      this.journalRequest(req, "/", res.statusCode);
      return;
    }

    // Create task for the streaming response
    const taskId = generateId("task");
    const contextId = generateId("ctx");
    const userParts: A2APart[] = params?.message
      ? (((params.message as Record<string, unknown>).parts as A2APart[]) ?? [{ text }])
      : [{ text }];

    const task: A2ATask = {
      id: taskId,
      contextId,
      status: { state: "TASK_STATE_WORKING", timestamp: new Date().toISOString() },
      artifacts: [],
      history: [
        {
          messageId: generateId("msg"),
          role: "ROLE_USER",
          parts: userParts,
        },
      ],
    };
    this.tasks.set(taskId, task);

    // Write SSE response
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "A2A-Version": "1.0",
    });

    const delayMs = entry.delayMs ?? 0;

    // Stream hold: every event is a counted frame, and the first terminal
    // status is the completion frame. With no terminal status, the last gate
    // is before `res.end()`. Without a hold, `held` and `gate` are undefined.
    const hold = this.streamingTaskHolds.get(entry);
    const completionIndex =
      hold === undefined
        ? -1
        : entry.events.findIndex(
            (event) => event.type === "status" && TERMINAL_STATES.has(event.state),
          );
    const held =
      hold === undefined
        ? undefined
        : this.registerHold(
            req,
            res,
            hold,
            entry.events.length,
            completionIndex === -1 ? entry.events.length : completionIndex,
            completionIndex !== -1,
          );
    const gate = held?.record.gate;
    let completed = false;

    try {
      for (let index = 0; index < entry.events.length; index++) {
        const event = entry.events[index];
        if (delayMs > 0) {
          await delay(delayMs, held?.lifecycle.signal);
        }

        if (held !== undefined) {
          if (
            held.lifecycle.signal.aborted ||
            (held.record.gate.mustWait() && !(await this.waitAtGate(res, held.record, index === 0)))
          ) {
            this.journalInterrupted(req, res, held, "/");
            return;
          }
        }

        let resultPayload: Record<string, unknown>;

        if (event.type === "status") {
          task.status = { state: event.state, timestamp: new Date().toISOString() };
          resultPayload = {
            task: {
              id: task.id,
              contextId: task.contextId,
              status: task.status,
            },
          };
        } else {
          // artifact event
          const artifact = {
            parts: event.parts,
            name: event.name,
            append: event.append,
            lastChunk: event.lastChunk,
          };
          task.artifacts.push({ parts: event.parts, name: event.name });
          resultPayload = {
            task: {
              id: task.id,
              contextId: task.contextId,
              status: task.status,
            },
            artifact,
          };
        }

        const envelope = JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: resultPayload,
        });

        res.write(`data: ${envelope}\n\n`);

        if (gate !== undefined) {
          gate.frameWritten();
          if (index === completionIndex) gate.completionWritten();
        }
      }

      // No terminal status: the last hold point is before `res.end()`.
      if (held !== undefined && held.record.gate.mustWait()) {
        if (!(await this.waitAtGate(res, held.record, entry.events.length === 0))) {
          this.journalInterrupted(req, res, held, "/");
          return;
        }
      }

      // Final completion — only set COMPLETED if the task is not already in a terminal state
      if (!TERMINAL_STATES.has(task.status.state)) {
        task.status = { state: "TASK_STATE_COMPLETED", timestamp: new Date().toISOString() };
      }

      res.end();
      completed = true;

      // Journal
      const journalId = this.journalStreamed(req, res, "/");
      if (held !== undefined && journalId !== undefined) held.record.setJournalId(journalId);
    } finally {
      if (held !== undefined) {
        held.record.finish(completed ? "completed" : "interrupted", held.lifecycle.reason());
        held.lifecycle.dispose();
      }
    }
  }

  // ---- Private: stream hold ----

  /** Register a held stream, with the hold-only lifecycle (client close, abort). */
  private registerHold(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    hold: FixtureHold,
    totalFrames: number,
    preCompletionFrames: number,
    hasCompletion: boolean,
  ): HeldStream {
    const lifecycle = httpLifecycle(res, null, { streaming: true });
    const record = this.streamHolds.register({
      surface: "a2a",
      testId: resolveTestId(req.headers, req.url),
      method: req.method ?? "POST",
      path: req.url ?? "/",
      hold,
      totalFrames,
      preCompletionFrames,
      hasCompletion,
      owner: this,
      lifecycle,
    });
    return { record, lifecycle };
  }

  /**
   * Hold at the gate. When no body byte was written yet, flush the head
   * first, so the client sees the response start: `writeHead` alone sends
   * nothing (and already makes `headersSent` true).
   */
  private waitAtGate(
    res: http.ServerResponse,
    record: HoldRecord,
    nothingWritten: boolean,
  ): Promise<boolean> {
    if (nothingWritten) res.flushHeaders();
    return record.gate.wait();
  }

  /** Journal a finished stream as each path did before, and return the entry id. */
  private journalStreamed(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    path: string,
  ): string | undefined {
    if (!this.journal) return undefined;
    return this.journal.add({
      method: "POST",
      path,
      headers: flattenHeaders(req.headers),
      body: null,
      service: "a2a",
      response: { status: res.statusCode, fixture: null },
    }).id;
  }

  /**
   * The hold path's interrupted end: tear down, journal, mark interrupted.
   * `path` is where a completed reply of the same kind is journaled.
   */
  private journalInterrupted(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    held: HeldStream,
    path: string,
  ): void {
    if (!res.writableEnded) res.destroy();
    if (!this.journal) return;
    const entry = this.journal.add({
      method: "POST",
      path,
      headers: flattenHeaders(req.headers),
      body: null,
      service: "a2a",
      response: { status: res.statusCode, fixture: null },
    });
    markInterrupted(entry, held.lifecycle.reason());
    held.record.setJournalId(entry.id);
  }
}

// ---- Helpers ----

function isStreamingRequest(parsed: unknown): boolean {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  return obj.method === "SendStreamingMessage";
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return new Promise((resolve) => setTimeout(resolve, ms));
  // Hold path only: the wait ends early when the stream is aborted.
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
