import {
  DEFAULT_MAX_CONCURRENT_SESSIONS,
  SIDECAR_CANCELLED_STOP_REASON,
  type SidecarCancelRequest,
  type SidecarCreateRevertAnchorRequest,
  type SidecarEvent,
  type SidecarResolveServerRequest,
  type SidecarRestoreRevertAnchorRequest,
  type SidecarRollbackRequest,
  type SidecarSendPromptRequest,
  type SidecarSessionDriver,
  type SidecarStartSessionRequest,
  type SidecarSteerTurnRequest,
  type SidecarToolCallStatus,
  type SidecarTurnContext,
  type SidecarTurnResult,
} from "./sidecarEntry";
import type {
  ProjectLocation,
  ProviderRevertAnchor,
  RuntimeEvent,
  SessionRef,
  ThreadConfig,
  ThreadServerRequestId,
} from "@/shared/contracts";
import type { CreateStructuredSessionInput, StructuredSessionHandle } from "../agents/base";

const CLAUDE_MODULE_SPECIFIER = "@/supervisor/agents/claude/sdkSession";
const CURSOR_MODULE_SPECIFIER = "@/supervisor/agents/cursor";

const TOOL_ITEM_TYPES = new Set<string>([
  "tool_call",
  "mcp_tool_call",
  "dynamic_tool_call",
  "command_execution",
  "file_change",
  "web_search",
]);

/** Factory that constructs a Class 3 structured session handle for one request. */
export type Class3SessionFactory = (
  input: CreateStructuredSessionInput,
) => Promise<StructuredSessionHandle>;

/** Configuration for {@link createProductionSidecarDriver}. */
export interface ProductionSidecarDriverOptions {
  /** Maximum live sessions this driver accepts at once. */
  readonly maxConcurrentSessions?: number;
  /** Optional provider loader overrides, intended for unit tests. */
  readonly loaders?: ReadonlyMap<string, Class3SessionFactory>;
}

interface ActiveTurnState {
  readonly turnId: string;
  readonly context: SidecarTurnContext;
  readonly toolNames: Map<string, string>;
  lastError?: string;
  interrupted: boolean;
  settled: boolean;
  resolve(result: SidecarTurnResult): void;
  reject(error: Error): void;
  cleanup(): void;
}

interface ManagedSession {
  readonly sessionId: string;
  readonly config: ThreadConfig;
  handle: StructuredSessionHandle | null;
  activeTurn: ActiveTurnState | null;
  disposed: boolean;
}

function providerIdFromSpecifier(specifier: string): string {
  const match = /^@\/supervisor\/agents\/([^/]+)/.exec(specifier);
  if (!match?.[1]) {
    throw new Error(`Invalid provider module specifier: ${specifier}`);
  }
  return match[1];
}

function toProjectLocation(cwd: string): ProjectLocation {
  if (process.platform === "win32" || /^[a-zA-Z]:[\\/]|^\\\\/.test(cwd)) {
    return { kind: "windows", path: cwd };
  }
  return { kind: "posix", path: cwd };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readToolName(itemType: string, payload: unknown): string {
  if (isRecord(payload) && typeof payload.name === "string" && payload.name.length > 0) {
    return payload.name;
  }
  return itemType;
}

function readToolInput(itemType: string, payload: unknown): unknown {
  if (!isRecord(payload)) return undefined;
  if ("args" in payload && payload.args !== undefined) {
    return payload.args;
  }
  if (itemType === "command_execution") {
    return {
      ...(typeof payload.command === "string" ? { command: payload.command } : {}),
      ...(typeof payload.cwd === "string" ? { cwd: payload.cwd } : {}),
    };
  }
  if (itemType === "file_change") {
    return {
      ...(typeof payload.path === "string" ? { path: payload.path } : {}),
      ...(typeof payload.changeKind === "string" ? { changeKind: payload.changeKind } : {}),
    };
  }
  if (itemType === "web_search") {
    return {
      ...(typeof payload.query === "string" ? { query: payload.query } : {}),
      ...(typeof payload.url === "string" ? { url: payload.url } : {}),
    };
  }
  return undefined;
}

function mapToolStatus(
  payload: unknown,
  defaultStatus: SidecarToolCallStatus,
): SidecarToolCallStatus {
  if (!isRecord(payload) || typeof payload.status !== "string") {
    return defaultStatus;
  }
  if (payload.status === "error") return "failed";
  if (payload.status === "success") return "completed";
  if (payload.status === "running") return "running";
  return defaultStatus;
}

async function createClaudeSession(
  input: CreateStructuredSessionInput,
): Promise<StructuredSessionHandle> {
  const { ClaudeSdkSession } = await import("@/supervisor/agents/claude/sdkSession");
  return ClaudeSdkSession.create(input);
}

async function createCursorSession(
  input: CreateStructuredSessionInput,
): Promise<StructuredSessionHandle> {
  const { createGrokSdkSession } = await import("@/supervisor/agents/cursor");
  return createGrokSdkSession(input);
}

function createDefaultLoaders(): ReadonlyMap<string, Class3SessionFactory> {
  return new Map<string, Class3SessionFactory>([
    [providerIdFromSpecifier(CLAUDE_MODULE_SPECIFIER), createClaudeSession],
    [providerIdFromSpecifier(CURSOR_MODULE_SPECIFIER), createCursorSession],
  ]);
}

function isCompletedWithoutTurnResult(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    (result as { outcome?: unknown }).outcome === "completed-without-turn"
  );
}

/**
 * Create the production Class 3 sidecar driver.
 *
 * Lazily imports only Class 3 SDK provider adapters on demand when
 * `startSession` requests them, keeping startup free of unused provider SDKs
 * and refusing unknown providers or excess concurrent sessions.
 */
export function createProductionSidecarDriver(
  options: ProductionSidecarDriverOptions = {},
): SidecarSessionDriver {
  const maxConcurrentSessions = options.maxConcurrentSessions ?? DEFAULT_MAX_CONCURRENT_SESSIONS;
  if (!Number.isInteger(maxConcurrentSessions) || maxConcurrentSessions < 0) {
    throw new RangeError("sidecar maxConcurrentSessions must be a non-negative integer");
  }

  const loaders = options.loaders ?? createDefaultLoaders();
  const sessions = new Map<string, ManagedSession>();
  let shuttingDown = false;
  let globalEmit: ((event: SidecarEvent) => void) | undefined;

  const emitSessionEvent = (session: ManagedSession, event: SidecarEvent): void => {
    if (session.activeTurn && !session.activeTurn.settled) {
      session.activeTurn.context.emit(event);
      return;
    }
    globalEmit?.(event);
  };

  const settleTurnSuccess = (session: ManagedSession, result: SidecarTurnResult): void => {
    const turn = session.activeTurn;
    if (!turn || turn.settled) return;
    turn.settled = true;
    session.activeTurn = null;
    turn.cleanup();
    turn.resolve(result);
  };

  const settleTurnFailure = (session: ManagedSession, error: Error): void => {
    const turn = session.activeTurn;
    if (!turn || turn.settled) return;
    turn.settled = true;
    session.activeTurn = null;
    turn.cleanup();
    turn.reject(error);
  };

  const emitTurnEvent = (turn: ActiveTurnState, event: SidecarEvent): void => {
    if (!turn.settled) {
      turn.context.emit(event);
    }
  };

  const interruptActiveTurnOnce = async (
    handle: StructuredSessionHandle,
    turn: ActiveTurnState,
  ): Promise<void> => {
    if (turn.interrupted) return;
    turn.interrupted = true;
    await handle.interruptTurn?.();
  };

  const handleRuntimeEvent = (session: ManagedSession, event: RuntimeEvent): void => {
    if (event.type === "request.opened") {
      emitSessionEvent(session, {
        type: "request_opened",
        sessionId: session.sessionId,
        requestId: String(event.requestId),
        method: event.requestType,
        params: event.payload,
      });
      return;
    }
    if (event.type === "request.resolved") {
      emitSessionEvent(session, {
        type: "request_resolved",
        sessionId: session.sessionId,
        requestId: String(event.requestId),
      });
      return;
    }

    const turn = session.activeTurn;
    if (!turn || turn.settled) return;

    switch (event.type) {
      case "content.delta": {
        if (event.stream === "assistant_text" && event.delta.length > 0) {
          emitTurnEvent(turn, {
            type: "text_delta",
            sessionId: session.sessionId,
            turnId: turn.turnId,
            delta: event.delta,
          });
        }
        return;
      }
      case "item.started": {
        if (!TOOL_ITEM_TYPES.has(event.itemType)) return;
        const name = readToolName(event.itemType, event.payload);
        turn.toolNames.set(event.itemId, name);
        const input = readToolInput(event.itemType, event.payload);
        emitTurnEvent(turn, {
          type: "tool_call",
          sessionId: session.sessionId,
          turnId: turn.turnId,
          toolCallId: event.itemId,
          name,
          status: "running",
          ...(input !== undefined ? { input } : {}),
        });
        return;
      }
      case "item.updated": {
        const trackedName = turn.toolNames.get(event.itemId);
        if (!trackedName) return;
        emitTurnEvent(turn, {
          type: "tool_call",
          sessionId: session.sessionId,
          turnId: turn.turnId,
          toolCallId: event.itemId,
          name: trackedName,
          status: mapToolStatus(event.payload, "running"),
        });
        return;
      }
      case "item.completed": {
        const trackedName = turn.toolNames.get(event.itemId);
        if (!trackedName) return;
        turn.toolNames.delete(event.itemId);
        emitTurnEvent(turn, {
          type: "tool_call",
          sessionId: session.sessionId,
          turnId: turn.turnId,
          toolCallId: event.itemId,
          name: trackedName,
          status: mapToolStatus(event.payload, "completed"),
        });
        return;
      }
      case "error": {
        turn.lastError = event.message;
        emitTurnEvent(turn, {
          type: "error",
          sessionId: session.sessionId,
          code: event.reason ?? "provider_error",
          message: event.message,
          fatal: false,
        });
        return;
      }
      case "turn.completed": {
        if (event.state === "interrupted" || turn.context.signal.aborted) {
          settleTurnSuccess(session, { stopReason: SIDECAR_CANCELLED_STOP_REASON });
          return;
        }
        if (event.state === "failed") {
          settleTurnFailure(session, new Error(turn.lastError ?? "Sidecar turn failed."));
          return;
        }
        settleTurnSuccess(session, { stopReason: "end_turn" });
        return;
      }
      default:
        return;
    }
  };

  return {
    setEmitter(emit: (event: SidecarEvent) => void): void {
      globalEmit = emit;
    },

    async startSession(request: SidecarStartSessionRequest): Promise<void> {
      if (shuttingDown) {
        throw new Error("Sidecar driver is shutting down.");
      }
      if (sessions.has(request.sessionId)) {
        throw new Error(`Sidecar session ${request.sessionId} is already live.`);
      }
      if (sessions.size >= maxConcurrentSessions) {
        throw new Error(`Sidecar session limit of ${maxConcurrentSessions} is reached.`);
      }
      const factory = loaders.get(request.providerId);
      if (!factory) {
        throw new Error(`Unsupported sidecar provider: ${request.providerId}`);
      }

      const config: ThreadConfig = {
        model: request.model ?? "auto",
      };
      const session: ManagedSession = {
        sessionId: request.sessionId,
        config,
        handle: null,
        activeTurn: null,
        disposed: false,
      };
      // Reserve capacity synchronously across the lazy dynamic import and
      // activation handshake so concurrent launches cannot exceed the limit.
      sessions.set(request.sessionId, session);

      const sessionRef: SessionRef | undefined = request.resumeSessionId
        ? {
            providerSessionId: request.resumeSessionId,
            discoveredAt: new Date().toISOString(),
          }
        : undefined;

      let handle: StructuredSessionHandle | undefined;
      try {
        handle = await factory({
          threadId: request.threadId,
          projectLocation: toProjectLocation(request.cwd),
          config,
          presentationMode: "gui",
          ...(sessionRef ? { sessionRef } : {}),
        });
        if (shuttingDown || session.disposed) {
          await handle.dispose().catch(() => {});
          throw new Error("Sidecar session was shut down before activation.");
        }
        const activeHandle = handle;
        session.handle = activeHandle;
        activeHandle.setListener({
          onUpdate: (update) => {
            if (session.disposed) return;
            const currentRef = activeHandle.getSessionRef?.();
            if (update.status !== undefined || update.attention !== undefined || currentRef) {
              emitSessionEvent(session, {
                type: "session_status",
                sessionId: session.sessionId,
                status: update.status ?? "idle",
                ...(update.attention !== undefined ? { attention: update.attention } : {}),
                ...(currentRef?.providerSessionId
                  ? { providerSessionId: currentRef.providerSessionId }
                  : {}),
              });
            }
          },
          onError: (errorMessage) => {
            settleTurnFailure(session, new Error(errorMessage));
          },
          onClose: () => {
            if (session.activeTurn?.context.signal.aborted) {
              settleTurnSuccess(session, { stopReason: SIDECAR_CANCELLED_STOP_REASON });
            } else {
              settleTurnFailure(
                session,
                new Error("Sidecar provider session closed unexpectedly."),
              );
            }
          },
          onRuntimeEvent: (event) => {
            handleRuntimeEvent(session, event);
          },
        });
        await handle.activate?.();
        if (shuttingDown || session.disposed) {
          throw new Error("Sidecar session was shut down during activation.");
        }
        await handle.openThread?.(config, sessionRef);
        if (shuttingDown || session.disposed) {
          throw new Error("Sidecar session was shut down while opening thread.");
        }
      } catch (error) {
        sessions.delete(request.sessionId);
        session.disposed = true;
        if (handle) {
          await handle.dispose().catch(() => {});
        }
        throw error;
      }
    },

    async sendPrompt(
      request: SidecarSendPromptRequest,
      turn: SidecarTurnContext,
    ): Promise<SidecarTurnResult | void> {
      const session = sessions.get(request.sessionId);
      if (!session?.handle || session.disposed) {
        throw new Error(`No live sidecar session ${request.sessionId}`);
      }
      if (session.activeTurn && !session.activeTurn.settled) {
        throw new Error(`Sidecar session ${request.sessionId} already has an active turn.`);
      }
      if (!session.handle.startTurn) {
        throw new Error("Provider session does not support startTurn.");
      }

      const handle = session.handle;
      return new Promise<SidecarTurnResult>((resolve, reject) => {
        const activeTurn: ActiveTurnState = {
          turnId: request.turnId,
          context: turn,
          toolNames: new Map(),
          interrupted: false,
          settled: false,
          resolve,
          reject,
          cleanup: () => {
            turn.signal.removeEventListener("abort", onAbort);
          },
        };
        const onAbort = (): void => {
          void interruptActiveTurnOnce(handle, activeTurn).catch(() => {});
          settleTurnSuccess(session, { stopReason: SIDECAR_CANCELLED_STOP_REASON });
        };
        session.activeTurn = activeTurn;

        if (turn.signal.aborted) {
          onAbort();
          return;
        }
        turn.signal.addEventListener("abort", onAbort, { once: true });

        void Promise.resolve()
          .then(() => handle.startTurn?.(request.prompt, session.config))
          .then((result) => {
            if (isCompletedWithoutTurnResult(result)) {
              settleTurnSuccess(session, { stopReason: "completed_without_turn" });
            }
          })
          .catch((error: unknown) => {
            if (turn.signal.aborted) {
              settleTurnSuccess(session, { stopReason: SIDECAR_CANCELLED_STOP_REASON });
              return;
            }
            settleTurnFailure(session, error instanceof Error ? error : new Error(String(error)));
          });
      });
    },

    async cancel(request: SidecarCancelRequest): Promise<void> {
      const session = sessions.get(request.sessionId);
      if (!session?.handle || session.disposed) return;
      const activeTurn = session.activeTurn;
      if (!activeTurn || activeTurn.settled) return;
      if (request.turnId !== undefined && activeTurn.turnId !== request.turnId) return;

      try {
        await interruptActiveTurnOnce(session.handle, activeTurn);
      } finally {
        settleTurnSuccess(session, { stopReason: SIDECAR_CANCELLED_STOP_REASON });
      }
    },

    async resolveServerRequest(request: SidecarResolveServerRequest): Promise<void> {
      const session = sessions.get(request.sessionId);
      if (!session?.handle || session.disposed) {
        throw new Error(`No live sidecar session ${request.sessionId}`);
      }
      if (!session.handle.resolveServerRequest) {
        throw new Error("Provider session does not support resolveServerRequest.");
      }
      await session.handle.resolveServerRequest(
        request.requestId as ThreadServerRequestId,
        request.response,
      );
    },

    async steerTurn(request: SidecarSteerTurnRequest): Promise<void> {
      const session = sessions.get(request.sessionId);
      if (!session?.handle || session.disposed) {
        throw new Error(`No live sidecar session ${request.sessionId}`);
      }
      if (!session.handle.steerTurn) {
        throw new Error("Provider session does not support native steerTurn.");
      }
      await session.handle.steerTurn(request.prompt, session.config, undefined, {
        userMessageItemId: request.turnId,
      });
    },

    async rollback(request: SidecarRollbackRequest): Promise<unknown> {
      const session = sessions.get(request.sessionId);
      if (!session?.handle || session.disposed) {
        throw new Error(`No live sidecar session ${request.sessionId}`);
      }
      if (!session.handle.rollbackThread) {
        throw new Error("Provider session does not support rollback.");
      }
      return session.handle.rollbackThread(request.numTurns, session.config);
    },

    async createRevertAnchor(request: SidecarCreateRevertAnchorRequest): Promise<unknown> {
      const session = sessions.get(request.sessionId);
      if (!session?.handle || session.disposed) {
        throw new Error(`No live sidecar session ${request.sessionId}`);
      }
      if (!session.handle.createRevertAnchor) {
        return null;
      }
      return session.handle.createRevertAnchor(request.numTurns, session.config);
    },

    async restoreRevertAnchor(request: SidecarRestoreRevertAnchorRequest): Promise<unknown> {
      const session = sessions.get(request.sessionId);
      if (!session?.handle || session.disposed) {
        throw new Error(`No live sidecar session ${request.sessionId}`);
      }
      if (!session.handle.restoreToRevertAnchor) {
        throw new Error("Provider session does not support restoreToRevertAnchor.");
      }
      return session.handle.restoreToRevertAnchor(
        request.anchor as ProviderRevertAnchor,
        session.config,
      );
    },

    async shutdown(): Promise<void> {
      shuttingDown = true;
      const liveSessions = [...sessions.values()];
      sessions.clear();
      for (const session of liveSessions) {
        session.disposed = true;
        settleTurnSuccess(session, { stopReason: SIDECAR_CANCELLED_STOP_REASON });
      }
      await Promise.allSettled(
        liveSessions.map((session) => session.handle?.dispose() ?? Promise.resolve()),
      );
    },
  };
}
