import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_CONCURRENT_SESSIONS,
  isScopedWslMcpServer,
  isSidecarWslRelayPath,
  parseSidecarWslLocation,
  SIDECAR_CANCELLED_STOP_REASON,
  type SidecarCancelRequest,
  type SidecarEndSessionRequest,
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
import { parseWslUncPath, toWslUncPath } from "@/shared/wsl";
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
export interface Class3SessionFactory {
  (input: CreateStructuredSessionInput): Promise<StructuredSessionHandle>;
  readonly supportsWsl?: boolean;
  readonly supportsWslMcp?: boolean;
}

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
  readonly tools: Map<
    string,
    {
      name: string;
      itemType: string;
      status: SidecarToolCallStatus;
      input?: unknown;
      result?: unknown;
    }
  >;
  lastError?: string;
  interrupted: boolean;
  started: boolean;
  settled: boolean;
  resolve(result: SidecarTurnResult): void;
  reject(error: Error): void;
  cleanup(): void;
}

interface ManagedSession {
  readonly hasProfileEnv: boolean;
  readonly isWsl: boolean;
  readonly supportsWslMcp: boolean;
  relayPath?: string;
  readonly sessionId: string;
  readonly launchConfig: ThreadConfig;
  config: ThreadConfig;
  handle: StructuredSessionHandle | null;
  disposal: Promise<void> | null;
  activeTurn: ActiveTurnState | null;
  interruption: Promise<void> | null;
  finishInterruptedTurn: ((error?: Error) => void) | null;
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
  if (
    itemType === "command_execution" &&
    (typeof payload.command === "string" || typeof payload.cwd === "string")
  ) {
    return {
      ...(typeof payload.command === "string" ? { command: payload.command } : {}),
      ...(typeof payload.cwd === "string" ? { cwd: payload.cwd } : {}),
    };
  }
  if (
    itemType === "file_change" &&
    (typeof payload.path === "string" || typeof payload.changeKind === "string")
  ) {
    return {
      ...(typeof payload.path === "string" ? { path: payload.path } : {}),
      ...(typeof payload.changeKind === "string" ? { changeKind: payload.changeKind } : {}),
    };
  }
  if (
    itemType === "web_search" &&
    (typeof payload.query === "string" || typeof payload.url === "string")
  ) {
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
  return ClaudeSdkSession.createSidecar(input);
}

async function createCursorSession(
  input: CreateStructuredSessionInput,
): Promise<StructuredSessionHandle> {
  const { createGrokSdkSession } = await import("@/supervisor/agents/cursor");
  return createGrokSdkSession(input);
}

function createDefaultLoaders(): ReadonlyMap<string, Class3SessionFactory> {
  return new Map<string, Class3SessionFactory>([
    [
      providerIdFromSpecifier(CLAUDE_MODULE_SPECIFIER),
      Object.assign(createClaudeSession, { supportsWsl: true, supportsWslMcp: true }),
    ],
    [
      providerIdFromSpecifier(CURSOR_MODULE_SPECIFIER),
      Object.assign(createCursorSession, { supportsWsl: true }),
    ],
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

  const disposeSession = (session: ManagedSession): Promise<void> => {
    session.finishInterruptedTurn?.(new Error("Sidecar session closed during interruption."));
    if (session.disposal) return session.disposal;
    const handle = session.handle;
    if (!handle) return Promise.resolve();
    const disposal = Promise.resolve()
      .then(() => handle.dispose())
      .then(() => {
        session.handle = null;
        if (sessions.get(session.sessionId) === session) sessions.delete(session.sessionId);
      })
      .finally(() => {
        session.disposal = null;
      });
    session.disposal = disposal;
    return disposal;
  };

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
    session: ManagedSession,
    handle: StructuredSessionHandle,
    turn: ActiveTurnState,
  ): Promise<void> => {
    if (turn.interrupted || !turn.started) return;
    turn.interrupted = true;
    const request = Promise.resolve().then(() => handle.interruptTurn?.());
    const interruption = handle.waitsForInterruptedTurnCompletion
      ? new Promise<void>((resolve, reject) => {
          let acknowledged = false;
          let completed = false;
          session.finishInterruptedTurn = (error) => {
            if (error) return reject(error);
            completed = true;
            if (acknowledged) resolve();
          };
          void request.then(() => {
            acknowledged = true;
            if (completed) resolve();
          }, reject);
        })
      : request;
    session.interruption = interruption;
    const clear = (): void => {
      if (session.interruption === interruption) {
        session.interruption = null;
        session.finishInterruptedTurn = null;
      }
    };
    void interruption.then(clear, () => {});
    await Promise.race([request, interruption]);
  };

  const handleRuntimeEvent = (session: ManagedSession, event: RuntimeEvent): void => {
    if (session.disposed) return;
    if (event.type === "warning" && event.presentation === "notice") {
      emitSessionEvent(session, {
        type: "session_warning",
        sessionId: session.sessionId,
        message: session.hasProfileEnv ? "Sidecar provider reported a warning." : event.message,
        presentation: "notice",
      });
      return;
    }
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
    if (!turn || turn.settled || !turn.started) return;

    switch (event.type) {
      case "content.delta": {
        if (event.stream === "assistant_text" && event.delta.length > 0) {
          emitTurnEvent(turn, {
            type: "text_delta",
            sessionId: session.sessionId,
            turnId: turn.turnId,
            delta: event.delta,
          });
        } else if (event.stream === "reasoning_text" && event.delta.length > 0) {
          emitTurnEvent(turn, {
            type: "runtime_event",
            sessionId: session.sessionId,
            turnId: turn.turnId,
            event,
          });
        }
        return;
      }
      case "usage.spent":
      case "context.updated": {
        emitTurnEvent(turn, {
          type: "runtime_event",
          sessionId: session.sessionId,
          turnId: turn.turnId,
          event,
        });
        return;
      }
      case "item.started": {
        if (!TOOL_ITEM_TYPES.has(event.itemType)) return;
        const name = readToolName(event.itemType, event.payload);
        if (turn.tools.has(event.itemId)) return;
        const input = readToolInput(event.itemType, event.payload);
        turn.tools.set(event.itemId, {
          name,
          itemType: event.itemType,
          status: "running",
          ...(input !== undefined ? { input } : {}),
        });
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
        const tool = turn.tools.get(event.itemId);
        if (!tool) return;
        if (tool.status === "running") tool.status = mapToolStatus(event.payload, tool.status);
        const input = readToolInput(tool.itemType, event.payload);
        if (input !== undefined) tool.input = input;
        if (isRecord(event.payload) && event.payload.result !== undefined) {
          tool.result = event.payload.result;
        }
        // Canonical updates can already carry a terminal status. The
        // subsequent completion owns the single terminal sidecar event.
        if (tool.status !== "running") return;
        emitTurnEvent(turn, {
          type: "tool_call",
          sessionId: session.sessionId,
          turnId: turn.turnId,
          toolCallId: event.itemId,
          name: tool.name,
          status: "running",
          ...(input !== undefined ? { input } : {}),
          ...(isRecord(event.payload) && event.payload.result !== undefined
            ? { result: event.payload.result }
            : {}),
        });
        return;
      }
      case "item.completed": {
        const tool = turn.tools.get(event.itemId);
        if (!tool) return;
        turn.tools.delete(event.itemId);
        const status =
          tool.status === "failed"
            ? "failed"
            : mapToolStatus(event.payload, tool.status === "running" ? "completed" : tool.status);
        const input = readToolInput(tool.itemType, event.payload) ?? tool.input;
        const result =
          isRecord(event.payload) && event.payload.result !== undefined
            ? event.payload.result
            : tool.result;
        emitTurnEvent(turn, {
          type: "tool_call",
          sessionId: session.sessionId,
          turnId: turn.turnId,
          toolCallId: event.itemId,
          name: tool.name,
          status,
          ...(input !== undefined ? { input } : {}),
          ...(result !== undefined ? { result } : {}),
        });
        return;
      }
      case "error": {
        const message = session.hasProfileEnv ? "Sidecar provider turn failed." : event.message;
        turn.lastError = message;
        emitTurnEvent(turn, {
          type: "error",
          sessionId: session.sessionId,
          code: session.hasProfileEnv ? "provider_error" : (event.reason ?? "provider_error"),
          message,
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
      const wslLocation =
        request.wslLocation === undefined
          ? undefined
          : parseSidecarWslLocation(request.wslLocation, request.cwd);
      if (
        wslLocation === null ||
        (wslLocation !== undefined &&
          (!factory?.supportsWsl ||
            request.profileEnv !== undefined ||
            ((request.mcpServers?.length ?? 0) > 0 &&
              (!factory?.supportsWslMcp ||
                request.mcpServers!.some(
                  (server) => !isScopedWslMcpServer(server, wslLocation.relayPath),
                ))))) ||
        (wslLocation === undefined && parseWslUncPath(request.cwd) !== null)
      ) {
        throw new Error("Invalid sidecar WSL location or options.");
      }
      if (!factory) {
        throw new Error(`Unsupported sidecar provider: ${request.providerId}`);
      }
      if (
        request.profileEnv !== undefined &&
        request.providerId !== providerIdFromSpecifier(CLAUDE_MODULE_SPECIFIER) &&
        request.providerId !== providerIdFromSpecifier(CURSOR_MODULE_SPECIFIER)
      ) {
        throw new Error("This sidecar provider does not support a profile environment.");
      }
      if (request.mcpServers?.some((server) => server.disabledTools?.length)) {
        throw new Error("This sidecar provider cannot enforce the requested MCP configuration.");
      }

      const config: ThreadConfig = {
        model: request.model ?? "auto",
        ...(request.contextSize !== undefined ? { contextSize: request.contextSize } : {}),
      };
      const session: ManagedSession = {
        hasProfileEnv: request.profileEnv !== undefined,
        isWsl: wslLocation !== undefined,
        supportsWslMcp: factory?.supportsWslMcp === true,
        ...(wslLocation?.relayPath ? { relayPath: wslLocation.relayPath } : {}),
        sessionId: request.sessionId,
        launchConfig: config,
        config,
        handle: null,
        disposal: null,
        activeTurn: null,
        interruption: null,
        finishInterruptedTurn: null,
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
          projectLocation: wslLocation
            ? {
                kind: "wsl",
                distro: wslLocation.distro,
                linuxPath: wslLocation.linuxPath,
                uncPath: toWslUncPath(wslLocation.distro, wslLocation.linuxPath),
              }
            : toProjectLocation(request.cwd),
          config,
          presentationMode: "gui",
          ...(request.profileEnv !== undefined ? { env: { ...request.profileEnv } } : {}),
          ...(request.mcpServers?.length ? { mcpServers: request.mcpServers } : {}),
          ...(sessionRef ? { sessionRef } : {}),
        });
        session.handle = handle;
        if (shuttingDown || session.disposed) {
          throw new Error("Sidecar session was shut down before activation.");
        }
        const activeHandle = handle;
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
            settleTurnFailure(
              session,
              new Error(session.hasProfileEnv ? "Sidecar provider turn failed." : errorMessage),
            );
          },
          onClose: () => {
            session.finishInterruptedTurn?.(
              new Error("Sidecar session closed during interruption."),
            );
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
            if (event.type === "turn.completed") session.finishInterruptedTurn?.();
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
        session.disposed = true;
        if (session.handle) {
          await disposeSession(session).catch(() => {});
        } else if (sessions.get(request.sessionId) === session) {
          sessions.delete(request.sessionId);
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

      if (
        request.relayPath !== undefined &&
        (!session.isWsl ||
          !isSidecarWslRelayPath(request.relayPath) ||
          (session.relayPath !== undefined && session.relayPath !== request.relayPath))
      ) {
        throw new Error("Invalid sidecar MCP relay identity.");
      }
      const relayPath = request.relayPath ?? session.relayPath;
      if (
        session.isWsl &&
        (request.mcpServers?.length ?? 0) > 0 &&
        (!session.supportsWslMcp ||
          request.mcpServers!.some((server) => !isScopedWslMcpServer(server, relayPath)))
      ) {
        throw new Error("This sidecar provider cannot configure MCP in WSL.");
      }
      if (
        request.mcpServers !== undefined &&
        (!session.handle.updateMcpServers ||
          request.mcpServers.some((server) => server.disabledTools?.length))
      ) {
        throw new Error("This sidecar provider cannot enforce the requested MCP configuration.");
      }

      const handle = session.handle;
      if (relayPath) session.relayPath = relayPath;
      return new Promise<SidecarTurnResult>((resolve, reject) => {
        const activeTurn: ActiveTurnState = {
          turnId: request.turnId,
          context: turn,
          tools: new Map(),
          interrupted: false,
          started: false,
          settled: false,
          resolve,
          reject,
          cleanup: () => {
            turn.signal.removeEventListener("abort", onAbort);
          },
        };
        const onAbort = (): void => {
          void interruptActiveTurnOnce(session, handle, activeTurn).catch(() => {});
          settleTurnSuccess(session, { stopReason: SIDECAR_CANCELLED_STOP_REASON });
        };
        session.activeTurn = activeTurn;

        if (turn.signal.aborted) {
          onAbort();
          return;
        }
        turn.signal.addEventListener("abort", onAbort, { once: true });

        void Promise.resolve()
          .then(async () => {
            if (turn.signal.aborted) return;
            if (session.interruption) {
              let timer: ReturnType<typeof setTimeout> | undefined;
              let finishWait: (() => void) | undefined;
              try {
                await Promise.race([
                  session.interruption,
                  new Promise<void>((resume, failWait) => {
                    finishWait = () => resume();
                    turn.signal.addEventListener("abort", finishWait, { once: true });
                    timer = setTimeout(
                      () => failWait(new Error("Previous sidecar interruption did not finish.")),
                      DEFAULT_IDLE_TIMEOUT_MS,
                    );
                    if (turn.signal.aborted) resume();
                  }),
                ]);
              } finally {
                if (timer !== undefined) clearTimeout(timer);
                if (finishWait) turn.signal.removeEventListener("abort", finishWait);
              }
            }
            if (session.activeTurn !== activeTurn || turn.signal.aborted) return;
            if (request.mcpServers !== undefined)
              await handle.updateMcpServers!(request.mcpServers);
            if (session.activeTurn !== activeTurn || turn.signal.aborted) return;
            activeTurn.started = true;
            session.config = request.config ?? session.launchConfig;
            return handle.startTurn?.(request.prompt, session.config, request.segments);
          })
          .then((result) => {
            if (session.activeTurn !== activeTurn || turn.signal.aborted) return;
            if (isCompletedWithoutTurnResult(result)) {
              settleTurnSuccess(session, { stopReason: "completed_without_turn" });
            }
          })
          .catch((error: unknown) => {
            if (session.activeTurn !== activeTurn || turn.signal.aborted) return;
            settleTurnFailure(
              session,
              session.hasProfileEnv
                ? new Error("Sidecar provider turn failed.")
                : error instanceof Error
                  ? error
                  : new Error(String(error)),
            );
          });
      });
    },

    async endSession(request: SidecarEndSessionRequest): Promise<void> {
      const session = sessions.get(request.sessionId);
      if (!session || session.disposed) return;
      session.disposed = true;
      settleTurnSuccess(session, { stopReason: SIDECAR_CANCELLED_STOP_REASON });
      try {
        await disposeSession(session);
      } catch {
        // A failed disposal retains the handle and its slot. Retry once while
        // the session is still owned, without stopping unrelated sessions.
        await disposeSession(session);
      }
    },

    async cancel(request: SidecarCancelRequest): Promise<void> {
      const session = sessions.get(request.sessionId);
      if (!session?.handle || session.disposed) return;
      const activeTurn = session.activeTurn;
      if (!activeTurn || activeTurn.settled) return;
      if (request.turnId !== undefined && activeTurn.turnId !== request.turnId) return;

      try {
        await interruptActiveTurnOnce(session, session.handle, activeTurn);
      } finally {
        if (session.activeTurn === activeTurn)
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
      await session.handle.steerTurn(
        request.prompt,
        request.config ?? session.config,
        request.segments,
        { userMessageItemId: request.turnId },
      );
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
      for (const session of liveSessions) {
        session.disposed = true;
        settleTurnSuccess(session, { stopReason: SIDECAR_CANCELLED_STOP_REASON });
      }
      const results = await Promise.allSettled(
        liveSessions.map(async (session) => {
          await session.disposal?.catch(() => {});
          await disposeSession(session);
        }),
      );
      if (results.some((result) => result.status === "rejected")) {
        throw new Error("Sidecar provider session cleanup failed.");
      }
    },
  };
}
