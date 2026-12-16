import { randomUUID } from "node:crypto";
import type { ProjectLocation } from "@/shared/contracts";
import { assertAgentLaunchAllowed } from "@/supervisor/agentLaunchGuard";
import {
  startProviderTransport,
  type ProviderTransportProcess,
} from "@/shared/native/providerTransportClient";
import { buildAgentCommand, prepareAgentLocationEnvironment } from "../../base";
import { resolveProbeSpawnCwd } from "../../probeCwd";
import { classifyMuseServeExit } from "./exitClassification";
import {
  MspRpcError,
  parseMspInitializeResult,
  type MspInitializeResult,
  type MspRequestId,
} from "./protocol";
import {
  MUSE_TRANSPORT,
  MuseMspStdioTransport,
  type MuseMspClassifiedMessage,
  type MuseMspTransport,
  type MuseMspTransportCommand,
} from "./stdioTransport";

export const MSP_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MSP_MAX_PENDING_REQUESTS = 4_096;
const MSP_MAX_TIMEOUT_MS = 24 * 60 * 60 * 1_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export type MuseMspNotificationHandler = (method: string, params: Record<string, unknown>) => void;
export type MuseMspErrorHandler = (error: Error) => void;

/**
 * Handler for server-initiated JSON-RPC requests (`approval/request`,
 * `userInput/request`). The returned object becomes the response `result`;
 * a throw answers `internal`. Every server request expects exactly one
 * answer — hanging one stalls the host side that asked.
 */
export type MuseMspServerRequestHandler = (request: {
  id: MspRequestId;
  method: string;
  params: Record<string, unknown>;
}) => Promise<Record<string, unknown>> | Record<string, unknown>;

export interface SpawnMuseServeHostOptions {
  executablePath?: string;
  extraEnv?: Record<string, string>;
  serveArgs: string[];
  label?: string;
  isolateCwd?: boolean;
}

/**
 * Spawn a `muse serve` session host with piped stdio, mirroring the Codex
 * app-server probe spawn (WSL project login-shell routing via `buildAgentCommand`,
 * own process group off Windows). Rejects when the process fails to spawn
 * or exits immediately; callers own teardown through hostd
 * plus `hostCookie` (a WSL project launch can outlive its Windows wrapper — the
 * cookie finds the surviving Linux process by environ for a bridge kill).
 */
export async function spawnMuseServeHost(
  location: ProjectLocation,
  options: SpawnMuseServeHostOptions,
): Promise<{
  child: ProviderTransportProcess;
  transport: MuseMspStdioTransport;
  commandLabel: string;
  hostCookie: string;
}> {
  const tag = options.label ?? "[muse-serve]";
  const hostCookie = randomUUID();
  await prepareAgentLocationEnvironment(location);
  const cmd = buildAgentCommand(location, "muse", options.serveArgs, options.executablePath, {
    ...options.extraEnv,
    PORACODE_MUSE_HOST_COOKIE: hostCookie,
  });
  const spawnCwd = options.isolateCwd === false ? cmd.cwd : resolveProbeSpawnCwd(location, cmd.cwd);
  // Mock-QA enforcement: the session host is a real provider CLI process, so
  // mock sessions refuse it whether it is spawned for a session or a probe.
  assertAgentLaunchAllowed("session-host");
  const { child, ready } = await startProviderTransport(MUSE_TRANSPORT, {
    command: cmd.command,
    args: cmd.args,
    ...(spawnCwd ? { cwd: spawnCwd } : {}),
    env: { ...cmd.env, TERM: "xterm-256color" },
  });
  const transport = new MuseMspStdioTransport(child);
  try {
    await ready;
  } catch (error) {
    child.kill("SIGTERM");
    throw new Error(
      `${tag} failed to spawn: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (child.exitCode !== null) {
    const classification = classifyMuseServeExit(child.exitCode, child.signalCode ?? null);
    throw new Error(
      `${tag} exited before handshake (${classification.kind}): ${classification.detail}${transport.formatOutput()}`,
    );
  }
  return { child, transport, commandLabel: `${cmd.command} ${cmd.args.join(" ")}`, hostCookie };
}

interface PendingMspRequest {
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  watchdog: NodeJS.Timeout;
}

/**
 * MSP session client. Rust owns provider-visible JSON-RPC ids, response
 * correlation, handshake sequence and request deadlines. This layer maps
 * opaque request handles to existing Promises and dispatches application
 * notifications/server requests. Unknown methods and fields stay open.
 */
export class MuseMspClient {
  private nextId = 1;
  private readonly pending = new Map<string, PendingMspRequest>();
  private readonly notificationHandlers = new Set<MuseMspNotificationHandler>();
  private readonly errorHandlers = new Set<MuseMspErrorHandler>();
  private readonly serverRequestHandlers = new Set<MuseMspServerRequestHandler>();
  private disposed = false;

  constructor(
    private readonly transport: MuseMspTransport,
    private readonly defaultTimeoutMs: number = MSP_DEFAULT_REQUEST_TIMEOUT_MS,
  ) {
    transport.setListener({
      onMessage: (message) => this.handleMessage(message),
      onClose: () => this.failPending(new Error("Muse MSP server closed the connection.")),
      onError: (error) => {
        const normalized = error instanceof Error ? error : new Error("Muse MSP transport error.");
        this.failPending(normalized);
        for (const handler of [...this.errorHandlers]) handler(normalized);
      },
    });
  }

  /**
   * `initialize` + the mandatory bare `initialized` notification. Grantable
   * capabilities (e.g. `sessionMcp` for per-session MCP configuration) must
   * be requested here; unknown names are simply never granted.
   */
  async initialize(
    clientName: string,
    clientVersion: string,
    requestedCapabilities?: readonly string[],
    options?: { experimentalApi?: boolean },
  ): Promise<MspInitializeResult> {
    const capabilities = {
      ...(options?.experimentalApi === true ? { experimentalApi: true } : {}),
      ...(requestedCapabilities && requestedCapabilities.length > 0
        ? { requestedCapabilities: [...requestedCapabilities] }
        : {}),
    };
    const result = await this.request("initialize", {
      clientInfo: { name: clientName, version: clientVersion },
      ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
    });
    this.notify("initialized");
    return parseMspInitializeResult(result);
  }

  request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    if (this.disposed) {
      return Promise.reject(new Error("Muse MSP client is disposed."));
    }
    if (this.pending.size >= MSP_MAX_PENDING_REQUESTS) {
      return Promise.reject(new Error("Too many pending Muse MSP requests."));
    }
    const requestTimeoutMs = timeoutMs ?? this.defaultTimeoutMs;
    if (
      !Number.isSafeInteger(requestTimeoutMs) ||
      requestTimeoutMs < 1 ||
      requestTimeoutMs > MSP_MAX_TIMEOUT_MS
    ) {
      return Promise.reject(new Error("Muse MSP timeout must be between 1ms and 24h."));
    }
    const requestId = `msp-${this.nextId++}`;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      // Rust owns the request deadline. Keep a slower watchdog only for a
      // broken helper that fails to emit its timeout event.
      const watchdog = setTimeout(
        () => {
          if (!this.pending.delete(requestId)) return;
          try {
            this.transport.write({ msp: "cancel", requestId });
          } catch {
            // The timeout still settles the public promise if the host has gone.
          }
          reject(new Error(`Muse MSP request timed out: ${method} (native watchdog)`));
        },
        requestTimeoutMs + Math.max(100, requestTimeoutMs),
      );
      if (typeof watchdog.unref === "function") watchdog.unref();
      this.pending.set(requestId, { resolve, reject, watchdog });
      try {
        const frame: MuseMspTransportCommand = {
          msp: "request",
          requestId,
          method,
          ...(params ? { params } : {}),
          timeoutMs: requestTimeoutMs,
        };
        this.transport.write(frame);
      } catch (error) {
        clearTimeout(watchdog);
        this.pending.delete(requestId);
        reject(error instanceof Error ? error : new Error("Muse MSP write failed."));
      }
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const frame: MuseMspTransportCommand = {
      msp: "notification",
      method,
      ...(params ? { params } : {}),
    };
    this.transport.write(frame);
  }

  onNotification(handler: MuseMspNotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    return () => {
      this.notificationHandlers.delete(handler);
    };
  }

  onError(handler: MuseMspErrorHandler): () => void {
    this.errorHandlers.add(handler);
    return () => {
      this.errorHandlers.delete(handler);
    };
  }

  /**
   * Answer server-initiated requests. The first registered handler owns the
   * answer; with no handler the client answers `methodNotFound` so the host
   * never hangs awaiting a reply. Handlers run off the read path — keep them
   * non-blocking (the stdio server never severs a wedged pipe for us).
   */
  onServerRequest(handler: MuseMspServerRequestHandler): () => void {
    this.serverRequestHandlers.add(handler);
    return () => {
      this.serverRequestHandlers.delete(handler);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.failPending(new Error("Muse MSP client is disposed."));
    this.transport.dispose();
  }

  private handleMessage(message: MuseMspClassifiedMessage): void {
    if (!isRecord(message.raw)) return;
    const raw = message.raw;
    if (message.classification === "response") {
      const id = raw["id"];
      if (typeof id !== "string") return;
      const pending = this.pending.get(id);
      if (!pending) return;
      const result = raw["result"];
      const error = raw["error"];
      if (!isRecord(result) && !isRecord(error)) return;
      this.pending.delete(id);
      clearTimeout(pending.watchdog);
      if (isRecord(result)) {
        pending.resolve(result);
      } else {
        const detail = error as Record<string, unknown>;
        const data = isRecord(detail["data"]) ? detail["data"] : undefined;
        const code = typeof detail["code"] === "number" ? detail["code"] : -32603;
        const text = typeof detail["message"] === "string" ? detail["message"] : "MSP error";
        const kind = data && typeof data["kind"] === "string" ? data["kind"] : undefined;
        const retryable =
          data && typeof data["retryable"] === "boolean" ? data["retryable"] : undefined;
        pending.reject(
          new MspRpcError(text, {
            code,
            requestId: id,
            ...(kind ? { kind } : {}),
            ...(data ? { data: { ...data } } : {}),
            ...(retryable !== undefined ? { retryable } : {}),
          }),
        );
      }
      return;
    }
    if (message.classification === "notification") {
      const method = raw["method"];
      if (typeof method !== "string") return;
      const params = isRecord(raw["params"]) ? raw["params"] : {};
      for (const handler of [...this.notificationHandlers]) {
        try {
          handler(method, params);
        } catch {
          // One bad subscriber must not break fan-out to the rest.
          // Handlers must stay non-blocking: the stdio server never severs a
          // wedged pipe for us, so slow work belongs off the read path.
        }
      }
      return;
    }
    if (message.classification === "request") {
      const id = raw["id"];
      const method = raw["method"];
      if ((typeof id !== "number" && typeof id !== "string") || typeof method !== "string") return;
      this.answerServerRequest(id, method, isRecord(raw["params"]) ? raw["params"] : {});
      return;
    }
    // Unknown frames are ignored so additive schema growth never breaks the client.
  }

  private answerServerRequest(
    id: MspRequestId,
    method: string,
    params: Record<string, unknown>,
  ): void {
    const [handler] = [...this.serverRequestHandlers];
    const respond = (
      payload: { result: Record<string, unknown> } | { error: { code: number; message: string } },
    ): void => {
      try {
        if ("result" in payload) {
          const response: MuseMspTransportCommand = { msp: "respond", id, result: payload.result };
          this.transport.write(response);
        } else {
          const response: MuseMspTransportCommand = { msp: "respond", id, error: payload.error };
          this.transport.write(response);
        }
      } catch {
        // Transport gone: the host will observe EOF; nothing left to answer with.
      }
    };
    if (!handler) {
      respond({ error: { code: -32601, message: `Unknown method: ${method}` } });
      return;
    }
    void Promise.resolve()
      .then(() => handler({ id, method, params }))
      .then(
        (result) => respond({ result }),
        (_error: unknown) => {
          console.warn("[muse] MSP server-request handler failed.");
          respond({ error: { code: -32603, message: `Handler failed for ${method}` } });
        },
      );
  }

  private failPending(error: Error): void {
    if (this.pending.size === 0) return;
    const pending = [...this.pending.entries()];
    this.pending.clear();
    for (const [requestId, { reject, watchdog }] of pending) {
      clearTimeout(watchdog);
      try {
        this.transport.write({ msp: "cancel", requestId });
      } catch {
        // The transport may already be closed; the caller still needs rejection.
      }
      reject(error);
    }
  }
}
