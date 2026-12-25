/**
 * On-demand Class 3 provider sidecar (performance-plan Phase 6.6).
 *
 * This module is the Node half of the contract in
 * `native/crates/poracode-supervisor/src/sidecar.rs`: it reads newline-delimited
 * JSON requests from stdin, dispatches them to a provider-neutral session
 * driver, and writes protocol events to stdout. The process exits when the host
 * sends `shutdown` or closes stdin, so a host that serves no Class 3 thread
 * keeps zero Node processes alive.
 *
 * The JSON shapes are the Rust `SidecarRequest` and `SidecarEvent` enums: the
 * `type` tag is snake_case and every payload field is camelCase. Optional Rust
 * `Option` fields are omitted rather than sent as `null`.
 */
import { StringDecoder } from "node:string_decoder";
import { win32 } from "node:path";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import type { AgentSlashCommand, PromptSegment, RuntimeEvent } from "@/shared/contracts";
import { threadConfigSchema, type ThreadConfig } from "@/shared/contracts/config";
import { promptSegmentSchema } from "@/shared/contracts/thread";
import {
  BUILT_IN_MCP_SERVER_IDS,
  BUILT_IN_MCP_SERVER_NAMES,
  mcpExternalServerCandidateSchema,
  mcpServerSchema,
  type McpServer,
} from "@/shared/contracts/mcpServer";
import { diagnosticSecrets, redactDiagnosticText } from "./redactDiagnostics";
import { runtimeEventLines } from "./runtimeEventFrames";

/**
 * Version of the request/event contract implemented here; keep equal to the
 * Rust `SIDECAR_PROTOCOL_VERSION`. Version 5 replaces the narrowed text, tool,
 * request and warning events with `runtime_event` carrying any canonical
 * `RuntimeEvent`, so neither side can read the other's version 4 stream.
 * Version 6 adds `start_session.agentSettings`, `invoke_session_action`, the
 * `thinking` and `workflows` prompt settings and `session_status.slashCommands`.
 */
export const SIDECAR_PROTOCOL_VERSION = 6;

/** Default sessions one sidecar process may serve at once. */
export const DEFAULT_MAX_CONCURRENT_SESSIONS = 256;

/** Default idle timeout the host lifecycle enforces (see {@link SidecarPolicy}). */
export const DEFAULT_IDLE_TIMEOUT_MS = 60_000;

/** Default cap for one NDJSON frame, in UTF-8 bytes. */
export const DEFAULT_MAX_FRAME_BYTES = 4 * 1024 * 1024;

const DEFAULT_SIDECAR_VERSION = "dev";

/**
 * Residency limits for the sidecar.
 *
 * `idleTimeoutMs` mirrors the Rust policy. The host's `SidecarLifecycle` owns
 * idle reaping and asks the process to exit with `shutdown`; this loop only
 * exits on that request or stdin EOF, so a reaped process really does leave
 * zero Node processes behind. `maxConcurrentSessions` is enforced here: the
 * process refuses a launch past the limit instead of growing without bound.
 */
export interface SidecarPolicy {
  /** Milliseconds the host lets a session-less sidecar stay resident. */
  readonly idleTimeoutMs: number;
  /** Maximum sessions this process may serve at once. */
  readonly maxConcurrentSessions: number;
}

/** Default residency policy, matching the Rust constants. */
export const DEFAULT_SIDECAR_POLICY: SidecarPolicy = {
  idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
  maxConcurrentSessions: DEFAULT_MAX_CONCURRENT_SESSIONS,
};

/** First frame after the sidecar process starts. */
export interface SidecarHelloRequest {
  readonly type: "hello";
  readonly protocolVersion: number;
  readonly clientVersion: string;
}

/** Start one provider session in the sidecar. */
export interface SidecarStartSessionRequest {
  readonly type: "start_session";
  readonly sessionId: string;
  readonly threadId: string;
  readonly providerId: string;
  readonly cwd: string;
  readonly wslLocation?: {
    readonly distro: string;
    readonly linuxPath: string;
    readonly relayPath?: string;
  };
  readonly model?: string;
  readonly contextSize?: string;
  readonly resumeSessionId?: string;
  readonly profileEnv?: Readonly<Record<string, string>>;
  readonly mcpServers?: readonly McpServer[];
  /** The provider's saved settings as they apply to this machine. */
  readonly agentSettings?: Record<string, boolean | string>;
}

/** Send a user prompt to an existing session. */
export interface SidecarSendPromptRequest {
  readonly type: "send_prompt";
  readonly sessionId: string;
  readonly turnId: string;
  readonly prompt: string;
  /** The message's parts; providers build native attachments from them. */
  readonly segments?: PromptSegment[];
  readonly config?: SidecarPromptConfig;
  readonly mcpServers?: readonly McpServer[];
  readonly relayPath?: string;
}

const sidecarSegmentsSchema = promptSegmentSchema.array().optional();

const sidecarPromptConfigSchema = threadConfigSchema
  .pick({
    model: true,
    effort: true,
    contextSize: true,
    fast: true,
    thinking: true,
    workflows: true,
    mode: true,
    approvalPolicy: true,
    approvalsReviewer: true,
    sandboxMode: true,
  })
  .strict();

export type SidecarPromptConfig = Pick<
  ThreadConfig,
  | "model"
  | "effort"
  | "contextSize"
  | "fast"
  | "thinking"
  | "workflows"
  | "mode"
  | "approvalPolicy"
  | "approvalsReviewer"
  | "sandboxMode"
>;

/** Cancel the active turn of a session. */
export interface SidecarCancelRequest {
  readonly type: "cancel";
  readonly sessionId: string;
  readonly turnId?: string;
}

/** Release a session and its provider resources. */
export interface SidecarEndSessionRequest {
  readonly type: "end_session";
  readonly sessionId: string;
}

/** Deliver an interactive reply for a pending server request. */
export interface SidecarResolveServerRequest {
  readonly type: "resolve_server_request";
  readonly rpcId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly response: unknown;
}

/** Enqueue a native mid-turn steer onto a live session. */
export interface SidecarSteerTurnRequest {
  readonly type: "steer_turn";
  readonly rpcId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly prompt: string;
  readonly segments?: PromptSegment[];
  readonly config?: SidecarPromptConfig;
}

/** Roll back conversation history by `numTurns` completed turns. */
export interface SidecarRollbackRequest {
  readonly type: "rollback";
  readonly rpcId: string;
  readonly sessionId: string;
  readonly numTurns: number;
}

/** Capture an opaque provider-native revert anchor covering `numTurns` turns. */
export interface SidecarCreateRevertAnchorRequest {
  readonly type: "create_revert_anchor";
  readonly rpcId: string;
  readonly sessionId: string;
  readonly numTurns: number;
}

/** Restore conversation state to a previously captured revert anchor. */
export interface SidecarRestoreRevertAnchorRequest {
  readonly type: "restore_revert_anchor";
  readonly rpcId: string;
  readonly sessionId: string;
  readonly anchor: unknown;
}

/** Run one of the provider's session actions. */
export interface SidecarInvokeSessionActionRequest {
  readonly type: "invoke_session_action";
  readonly rpcId: string;
  readonly sessionId: string;
  readonly actionId: string;
  readonly payload: unknown;
}

/** Ask the sidecar to exit after it settles its sessions. */
export interface SidecarShutdownRequest {
  readonly type: "shutdown";
}

/** A request from the host, encoded as one NDJSON line. */
export type SidecarRequest =
  | SidecarHelloRequest
  | SidecarStartSessionRequest
  | SidecarSendPromptRequest
  | SidecarCancelRequest
  | SidecarEndSessionRequest
  | SidecarResolveServerRequest
  | SidecarSteerTurnRequest
  | SidecarRollbackRequest
  | SidecarCreateRevertAnchorRequest
  | SidecarRestoreRevertAnchorRequest
  | SidecarInvokeSessionActionRequest
  | SidecarShutdownRequest;

/** First frame after the sidecar is ready to serve sessions. */
export interface SidecarHelloEvent {
  readonly type: "hello";
  readonly protocolVersion: number;
  readonly sidecarVersion: string;
}

/** A `start_session` request completed successfully. */
export interface SidecarSessionStartedEvent {
  readonly type: "session_started";
  readonly sessionId: string;
}

/**
 * One canonical runtime event, unchanged apart from turn ids. It is not tied to
 * a host turn: providers also report between turns and start turns themselves.
 */
export interface SidecarRuntimeEvent {
  readonly type: "runtime_event";
  readonly sessionId: string;
  readonly event: RuntimeEvent;
}

/** A turn finished and the session is idle again. */
export interface SidecarTurnCompletedEvent {
  readonly type: "turn_completed";
  readonly sessionId: string;
  readonly turnId: string;
  readonly stopReason?: string;
}

/** Session-level status, attention, or resume-reference update. */
export interface SidecarSessionStatusEvent {
  readonly type: "session_status";
  readonly sessionId: string;
  readonly status: string;
  readonly attention?: string;
  readonly providerSessionId?: string;
  /** Present when the session's own command inventory changed. */
  readonly slashCommands?: readonly AgentSlashCommand[];
}

/** Correlated response to an interactive or control RPC request. */
export interface SidecarRpcResultEvent {
  readonly type: "rpc_result";
  readonly rpcId: string;
  readonly sessionId?: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

/** A session or sidecar-level failure. */
export interface SidecarErrorEvent {
  readonly type: "error";
  readonly sessionId?: string;
  readonly code: string;
  readonly message: string;
  readonly fatal: boolean;
}

/** A streaming update from the sidecar, encoded as one NDJSON line. */
export type SidecarEvent =
  | SidecarHelloEvent
  | SidecarSessionStartedEvent
  | SidecarRuntimeEvent
  | SidecarTurnCompletedEvent
  | SidecarSessionStatusEvent
  | SidecarRpcResultEvent
  | SidecarErrorEvent;

/** Stop reason the loop reports for a cancelled turn. */
export const SIDECAR_CANCELLED_STOP_REASON = "cancelled";

/**
 * `invoke_session_action` id the host sends before it ends a session the user
 * stopped. The result's `warning` names work that could not be confirmed
 * stopped. Mirrored in the Rust sidecar bridge.
 */
export const SIDECAR_FORCE_STOP_ACTION = "host.force-stop";
/** Hands `payload.text` to the running turn; settles once the model has it. */
export const SIDECAR_STEER_CONTEXT_ACTION = "host.steer-context";

/** Per-turn handle the loop gives the driver. */
export interface SidecarTurnContext {
  /** Session that owns the turn. */
  readonly sessionId: string;
  /** Turn the driver is running. */
  readonly turnId: string;
  /** Aborted when the host cancels the turn or the sidecar shuts down. */
  readonly signal: AbortSignal;
  /** Stream one protocol event to the host. */
  emit(event: SidecarEvent): void;
}

/** Result of one prompt turn. */
export interface SidecarTurnResult {
  /** Normalized stop reason, when the agent reports one. */
  readonly stopReason?: string;
}

/**
 * Provider session implementation hosted by the sidecar.
 *
 * The driver is selected by the opaque `providerId` on each
 * {@link SidecarStartSessionRequest}; this module never branches on a provider
 * name.
 */
export interface SidecarSessionDriver {
  /** Register an out-of-band emitter for session-scoped events (`runtime_event`, `session_status`, ...). */
  setEmitter?(emit: (event: SidecarEvent) => void): void;
  /** Start one session and resolve once it accepts prompts. */
  startSession(request: SidecarStartSessionRequest): void | Promise<void>;
  /**
   * Run one turn, streaming `runtime_event` frames to the host. The loop emits
   * `turn_completed` when the returned promise
   * settles, or immediately with {@link SIDECAR_CANCELLED_STOP_REASON} when
   * the host cancels the turn.
   */
  sendPrompt(
    request: SidecarSendPromptRequest,
    turn: SidecarTurnContext,
  ): SidecarTurnResult | void | Promise<SidecarTurnResult | void>;
  /** Release the provider state for a cancelled turn. */
  cancel(request: SidecarCancelRequest): void | Promise<void>;
  /** Release one provider session without stopping other sessions. */
  endSession?(request: SidecarEndSessionRequest): void | Promise<void>;
  /** Deliver an interactive reply for a pending server request. */
  resolveServerRequest?(request: SidecarResolveServerRequest): void | Promise<void>;
  /** Deliver a mid-turn steer onto an active session without cancelling it. */
  steerTurn?(request: SidecarSteerTurnRequest): void | Promise<void>;
  /** Roll back conversation history by `numTurns` turns. */
  rollback?(request: SidecarRollbackRequest): unknown | Promise<unknown>;
  /** Capture a provider revert anchor covering `numTurns` turns. */
  createRevertAnchor?(request: SidecarCreateRevertAnchorRequest): unknown | Promise<unknown>;
  /** Restore conversation state to a previously captured revert anchor. */
  restoreRevertAnchor?(request: SidecarRestoreRevertAnchorRequest): unknown | Promise<unknown>;
  /** Run a provider session action and resolve with its result. */
  invokeSessionAction?(request: SidecarInvokeSessionActionRequest): unknown | Promise<unknown>;
  /** Release every session before the process exits. */
  shutdown?(): void | Promise<void>;
}

/** Options for {@link runSidecarLoop}. */
export interface SidecarLoopOptions {
  /** Residency limits; defaults to {@link DEFAULT_SIDECAR_POLICY}. */
  readonly policy?: SidecarPolicy;
  /** Largest accepted NDJSON frame in UTF-8 bytes. */
  readonly maxFrameBytes?: number;
  /** Version reported in the sidecar `hello` event. */
  readonly sidecarVersion?: string;
}

/** Why the loop stopped reading requests. */
export type SidecarExitReason = "shutdown" | "eof" | "fatal";

/** Result of a completed loop. */
export interface SidecarLoopResult {
  readonly reason: SidecarExitReason;
}

interface SidecarErrorInput {
  readonly sessionId?: string;
  readonly code: string;
  readonly message: string;
  readonly fatal?: boolean;
}

interface ActiveTurn {
  readonly turnId: string;
  readonly controller: AbortController;
  settled: boolean;
}

interface LiveSession {
  readonly sessionId: string;
  readonly isWsl: boolean;
  relayPath?: string;
  start: Promise<void>;
  activeTurn: ActiveTurn | null;
}

type FrameRecord = Record<string, unknown>;

function isRecord(value: unknown): value is FrameRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseSidecarWslLocation(
  value: unknown,
  cwd: string,
): NonNullable<SidecarStartSessionRequest["wslLocation"]> | null {
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !["distro", "linuxPath", "relayPath"].includes(key)) ||
    typeof value.distro !== "string" ||
    typeof value.linuxPath !== "string"
  )
    return null;
  const { distro, linuxPath, relayPath } = value;
  if (
    !distro.trim() ||
    Buffer.byteLength(distro) > 256 ||
    distro.startsWith("-") ||
    distro === "." ||
    distro.includes("..") ||
    /\p{Cc}/u.test(distro) ||
    Array.from(distro).some((char) => '/\\:*?"<>|'.includes(char)) ||
    !linuxPath.startsWith("/") ||
    /\p{Cc}/u.test(linuxPath) ||
    linuxPath.includes("\\") ||
    linuxPath.includes(":") ||
    (linuxPath !== "/" &&
      linuxPath
        .slice(1)
        .split("/")
        .some((part) => !part || part === "." || part === "..")) ||
    cwd !== linuxPath ||
    (relayPath !== undefined && !isSidecarWslRelayPath(relayPath))
  )
    return null;
  return { distro, linuxPath, ...(relayPath !== undefined ? { relayPath } : {}) };
}

export function isSidecarWslRelayPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Buffer.byteLength(value) <= 4096 &&
    value.startsWith("/") &&
    !/[\p{Cc}\\:]/u.test(value) &&
    value.toLowerCase().endsWith(".exe") &&
    value
      .slice(1)
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function isPrivateMcpLaunchFile(value: string): boolean {
  const ordinary = value.startsWith("\\\\?\\") ? value.slice(4) : value;
  if (
    Buffer.byteLength(ordinary) > 4096 ||
    !/^[a-zA-Z]:\\/u.test(ordinary) ||
    /[\p{Cc}/:*?"<>|]/u.test(ordinary.slice(2))
  )
    return false;
  const parts = ordinary.slice(3).split("\\");
  return (
    parts.length >= 2 &&
    parts.every((part) => part !== "" && part !== "." && part !== "..") &&
    /^poracode-mcp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
      win32.dirname(ordinary).split("\\").at(-1) ?? "",
    ) &&
    win32.basename(ordinary).toLowerCase() === "mcp.json"
  );
}

export function isScopedWslMcpServer(server: McpServer, relayPath: string | undefined): boolean {
  const transport = server.transport;
  return (
    isSidecarWslRelayPath(relayPath) &&
    !server.disabledTools?.length &&
    transport.type === "stdio" &&
    transport.command === relayPath &&
    transport.cwd === undefined &&
    Object.keys(transport.env).length === 0 &&
    transport.args.length === 2 &&
    transport.args[0] === "--launch-file" &&
    typeof transport.args[1] === "string" &&
    isPrivateMcpLaunchFile(transport.args[1])
  );
}

const sidecarAgentSettingsSchema = z
  .record(z.string(), z.union([z.boolean(), z.string()]))
  .optional();

function requiredString(frame: FrameRecord, key: string): string | undefined {
  const value = frame[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionalString(
  value: unknown,
): { readonly ok: true; readonly value?: string } | { readonly ok: false } {
  if (value === undefined || value === null) return { ok: true };
  if (typeof value !== "string" || value.length === 0) return { ok: false };
  return { ok: true, value };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseMcpServers(value: unknown, relayPath?: string): McpServer[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const servers: McpServer[] = [];
  for (const item of value) {
    if (
      isRecord(item) &&
      BUILT_IN_MCP_SERVER_IDS.some(
        (id) => item.id === id && item.name === BUILT_IN_MCP_SERVER_NAMES[id],
      )
    ) {
      const parsed = mcpExternalServerCandidateSchema.safeParse(item);
      if (!parsed.success || !parsed.data.enabled) return null;
      const server = { ...parsed.data, description: "" };
      if (server.transport.type === "stdio") {
        if (!isScopedWslMcpServer(server, relayPath)) return null;
        servers.push(server);
        continue;
      }
      if (server.transport.type !== "http") return null;
      const { url, headers } = server.transport;
      const endpoint = new URL(url);
      const auth = headers.Authorization;
      if (
        endpoint.protocol !== "http:" ||
        endpoint.href !== url ||
        endpoint.hostname !== "127.0.0.1" ||
        endpoint.username ||
        endpoint.password ||
        !endpoint.port ||
        endpoint.pathname !== "/mcp" ||
        endpoint.search ||
        endpoint.hash ||
        Object.keys(headers).length !== 1 ||
        !auth?.startsWith("Bearer ") ||
        auth.length <= 7 ||
        /[\r\n\0]/u.test(auth)
      )
        return null;
      servers.push(server);
    } else {
      const parsed = mcpServerSchema.safeParse(item);
      if (!parsed.success || !parsed.data.enabled) return null;
      servers.push(parsed.data);
    }
  }
  if (new Set(servers.map((server) => server.name)).size !== servers.length) return null;
  return servers;
}

/**
 * Serializes event writes so asynchronous driver streams cannot interleave
 * partial NDJSON lines, and waits for `drain` instead of growing the stdout
 * buffer without bound.
 */
class NdjsonEventWriter {
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly output: Writable) {}

  write(event: SidecarEvent): void {
    if (this.closed) return;
    const lines =
      event.type === "runtime_event"
        ? // The host's limit counts the newline.
          runtimeEventLines(event, DEFAULT_MAX_FRAME_BYTES - 1)
        : [JSON.stringify(event)];
    for (const line of lines) this.queue = this.queue.then(() => this.writeLine(`${line}\n`));
  }

  async flush(): Promise<void> {
    this.closed = true;
    await this.queue;
  }

  private async writeLine(line: string): Promise<void> {
    if (this.output.destroyed || this.output.writableEnded) return;
    if (this.output.write(line)) return;
    await new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        this.output.off("drain", onDrain);
        this.output.off("error", onError);
        this.output.off("close", onClose);
      };
      const onDrain = (): void => {
        cleanup();
        resolve();
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(error);
      };
      const onClose = (): void => {
        cleanup();
        resolve();
      };
      this.output.once("drain", onDrain);
      this.output.once("error", onError);
      this.output.once("close", onClose);
    });
  }
}

/**
 * Run the sidecar request loop until `shutdown` or stdin EOF.
 *
 * Frames are processed in arrival order. `start_session` and `send_prompt`
 * dispatch without blocking the reader, so `cancel` and `shutdown` can arrive
 * while a turn is streaming; per-session ordering is preserved by waiting for
 * the session start and by allowing one active turn per session.
 */
export async function runSidecarLoop(
  input: Readable,
  output: Writable,
  driver: SidecarSessionDriver,
  options: SidecarLoopOptions = {},
): Promise<SidecarLoopResult> {
  const policy = options.policy ?? DEFAULT_SIDECAR_POLICY;
  if (!Number.isInteger(policy.maxConcurrentSessions) || policy.maxConcurrentSessions < 0) {
    throw new RangeError("sidecar maxConcurrentSessions must be a non-negative integer");
  }
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  if (!Number.isInteger(maxFrameBytes) || maxFrameBytes <= 0) {
    throw new RangeError("sidecar maxFrameBytes must be a positive integer");
  }

  const writer = new NdjsonEventWriter(output);
  const sessions = new Map<string, LiveSession>();
  const endingSessions = new Set<string>();
  const tasks = new Set<Promise<void>>();
  let stopReason: SidecarExitReason | null = null;
  let buffer = "";
  let discardingOversizedLine = false;

  const emit = (event: SidecarEvent): void => {
    writer.write(event);
  };
  driver.setEmitter?.(emit);

  const emitError = ({ sessionId, code, message, fatal = false }: SidecarErrorInput): void => {
    emit({
      type: "error",
      ...(sessionId !== undefined ? { sessionId } : {}),
      code,
      message,
      fatal,
    });
  };

  const track = (task: Promise<void>): void => {
    const tracked = task.catch((error: unknown) => {
      emitError({
        code: "internal_error",
        message: errorMessage(error),
        fatal: false,
      });
    });
    tasks.add(tracked);
    void tracked.then(() => {
      tasks.delete(tracked);
    });
  };

  const failInvalidFrame = (frame: FrameRecord, detail: string): void => {
    const sessionId = typeof frame.sessionId === "string" ? frame.sessionId : undefined;
    emitError({
      ...(sessionId !== undefined ? { sessionId } : {}),
      code: "invalid_frame",
      message: `invalid sidecar frame: ${detail}`,
      fatal: false,
    });
  };

  const settleTurn = (session: LiveSession, turn: ActiveTurn, stopReasonValue?: string): void => {
    if (turn.settled) return;
    turn.settled = true;
    if (session.activeTurn === turn) session.activeTurn = null;
    emit({
      type: "turn_completed",
      sessionId: session.sessionId,
      turnId: turn.turnId,
      ...(stopReasonValue !== undefined ? { stopReason: stopReasonValue } : {}),
    });
  };

  const handleHello = (frame: FrameRecord): void => {
    const protocolVersion = frame.protocolVersion;
    if (typeof protocolVersion !== "number" || !Number.isInteger(protocolVersion)) {
      failInvalidFrame(frame, "hello.protocolVersion must be an integer");
      return;
    }
    if (typeof frame.clientVersion !== "string") {
      failInvalidFrame(frame, "hello.clientVersion must be a string");
      return;
    }
    if (protocolVersion !== SIDECAR_PROTOCOL_VERSION) {
      emitError({
        code: "protocol_version_mismatch",
        message: `host speaks sidecar protocol ${protocolVersion}; this sidecar speaks ${SIDECAR_PROTOCOL_VERSION}`,
        fatal: true,
      });
      stopReason = "fatal";
    }
  };

  const handleStartSession = (frame: FrameRecord): void => {
    const sessionId = requiredString(frame, "sessionId");
    const threadId = requiredString(frame, "threadId");
    const providerId = requiredString(frame, "providerId");
    const cwd = requiredString(frame, "cwd");
    if (!sessionId || !threadId || !providerId || !cwd) {
      failInvalidFrame(frame, "start_session requires sessionId, threadId, providerId, and cwd");
      return;
    }
    const model = optionalString(frame.model);
    const contextSize = optionalString(frame.contextSize);
    const resumeSessionId = optionalString(frame.resumeSessionId);
    const profileEnv = frame.profileEnv;
    if (
      profileEnv !== undefined &&
      (!isRecord(profileEnv) ||
        Object.entries(profileEnv).some(
          ([key, value]) =>
            !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
            typeof value !== "string" ||
            value.includes("\0"),
        ))
    ) {
      failInvalidFrame(frame, "start_session profile environment is invalid");
      return;
    }
    const wslLocation =
      frame.wslLocation === undefined ? undefined : parseSidecarWslLocation(frame.wslLocation, cwd);
    if (wslLocation === null || (wslLocation !== undefined && profileEnv !== undefined)) {
      failInvalidFrame(frame, "start_session WSL location or options are invalid");
      return;
    }
    const mcpServers = parseMcpServers(frame.mcpServers, wslLocation?.relayPath);
    if (
      !mcpServers ||
      (wslLocation &&
        mcpServers.some((server) => !isScopedWslMcpServer(server, wslLocation.relayPath)))
    ) {
      failInvalidFrame(frame, "start_session MCP configuration is invalid");
      return;
    }
    if (!model.ok || !contextSize.ok || !resumeSessionId.ok) {
      failInvalidFrame(
        frame,
        "start_session model, contextSize, and resumeSessionId must be non-empty strings",
      );
      return;
    }
    const agentSettings = sidecarAgentSettingsSchema.safeParse(frame.agentSettings);
    if (!agentSettings.success) {
      failInvalidFrame(frame, "start_session agent settings are invalid");
      return;
    }
    if (sessions.has(sessionId) || endingSessions.has(sessionId)) {
      emitError({
        sessionId,
        code: "duplicate_session",
        message: `sidecar session ${sessionId} is already live`,
        fatal: false,
      });
      return;
    }
    if (sessions.size + endingSessions.size >= policy.maxConcurrentSessions) {
      emitError({
        sessionId,
        code: "session_limit",
        message: `sidecar session limit of ${policy.maxConcurrentSessions} is reached`,
        fatal: false,
      });
      return;
    }

    const request: SidecarStartSessionRequest = {
      type: "start_session",
      sessionId,
      threadId,
      providerId,
      cwd,
      ...(wslLocation !== undefined ? { wslLocation } : {}),
      ...(model.value !== undefined ? { model: model.value } : {}),
      ...(contextSize.value !== undefined ? { contextSize: contextSize.value } : {}),
      ...(resumeSessionId.value !== undefined ? { resumeSessionId: resumeSessionId.value } : {}),
      ...(profileEnv !== undefined ? { profileEnv: profileEnv as Record<string, string> } : {}),
      ...(mcpServers.length > 0 ? { mcpServers } : {}),
      ...(agentSettings.data ? { agentSettings: agentSettings.data } : {}),
    };
    const session: LiveSession = {
      sessionId,
      isWsl: wslLocation !== undefined,
      ...(wslLocation?.relayPath ? { relayPath: wslLocation.relayPath } : {}),
      start: Promise.resolve(),
      activeTurn: null,
    };
    sessions.set(sessionId, session);

    const start = Promise.resolve()
      .then(() => {
        if (sessions.get(sessionId) !== session) return;
        return driver.startSession(request);
      })
      .then(() => {
        if (sessions.get(sessionId) !== session) return;
        emit({ type: "session_started", sessionId });
      })
      .catch((error: unknown) => {
        if (sessions.get(sessionId) !== session) return;
        sessions.delete(sessionId);
        session.activeTurn = null;
        const { profileEnv: launchEnv, mcpServers: launchServers } = request;
        emitError({
          sessionId,
          code: "session_start_failed",
          message:
            launchEnv !== undefined || launchServers?.length
              ? redactDiagnosticText(
                  errorMessage(error),
                  diagnosticSecrets(launchEnv, launchServers),
                )
              : errorMessage(error),
          fatal: false,
        });
      });
    session.start = start;
    track(start);
  };

  const handleSendPrompt = (frame: FrameRecord): void => {
    const sessionId = requiredString(frame, "sessionId");
    const turnId = requiredString(frame, "turnId");
    if (!sessionId || !turnId || typeof frame.prompt !== "string") {
      failInvalidFrame(frame, "send_prompt requires sessionId, turnId, and prompt");
      return;
    }
    const session = sessions.get(sessionId);
    if (!session) {
      emitError({
        sessionId,
        code: "unknown_session",
        message: `no live sidecar session ${sessionId}`,
        fatal: false,
      });
      return;
    }
    if (session.activeTurn) {
      emitError({
        sessionId,
        code: "turn_in_progress",
        message: `sidecar session ${sessionId} already has an active turn`,
        fatal: false,
      });
      return;
    }

    const incomingRelayPath = frame.relayPath;
    if (
      incomingRelayPath !== undefined &&
      (!session.isWsl ||
        !isSidecarWslRelayPath(incomingRelayPath) ||
        (session.relayPath !== undefined && session.relayPath !== incomingRelayPath))
    ) {
      emitError({ sessionId, code: "turn_failed", message: "Invalid MCP relay identity." });
      emit({ type: "turn_completed", sessionId, turnId, stopReason: "failed" });
      return;
    }
    const relayPath = incomingRelayPath ?? session.relayPath;
    const mcpServers = parseMcpServers(frame.mcpServers, relayPath);
    const config =
      frame.config === undefined ? undefined : sidecarPromptConfigSchema.safeParse(frame.config);
    if (config && !config.success) {
      emitError({ sessionId, code: "turn_failed", message: "Invalid prompt configuration." });
      emit({ type: "turn_completed", sessionId, turnId, stopReason: "failed" });
      return;
    }
    const segments = sidecarSegmentsSchema.safeParse(frame.segments);
    if (!segments.success) {
      emitError({ sessionId, code: "turn_failed", message: "Invalid prompt segments." });
      emit({ type: "turn_completed", sessionId, turnId, stopReason: "failed" });
      return;
    }
    if (
      !mcpServers ||
      (session.isWsl && mcpServers.some((server) => !isScopedWslMcpServer(server, relayPath)))
    ) {
      emitError({ sessionId, code: "turn_failed", message: "Invalid MCP configuration." });
      emit({ type: "turn_completed", sessionId, turnId, stopReason: "failed" });
      return;
    }
    if (relayPath) session.relayPath = relayPath;

    const turn: ActiveTurn = {
      turnId,
      controller: new AbortController(),
      settled: false,
    };
    session.activeTurn = turn;
    const request: SidecarSendPromptRequest = {
      type: "send_prompt",
      sessionId,
      turnId,
      prompt: frame.prompt,
      ...(segments.data ? { segments: segments.data } : {}),
      ...(config?.success ? { config: config.data } : {}),
      ...(frame.mcpServers !== undefined ? { mcpServers } : {}),
      ...(relayPath !== undefined ? { relayPath } : {}),
    };

    const task = (async (): Promise<void> => {
      await session.start;
      if (turn.settled || session.activeTurn !== turn) return;
      if (sessions.get(sessionId) !== session) {
        session.activeTurn = null;
        return;
      }
      const context: SidecarTurnContext = {
        sessionId,
        turnId,
        signal: turn.controller.signal,
        emit: (event) => {
          if (turn.settled) return;
          emit(event);
        },
      };
      try {
        const result = await driver.sendPrompt(request, context);
        if (turn.controller.signal.aborted) {
          settleTurn(session, turn, SIDECAR_CANCELLED_STOP_REASON);
        } else {
          settleTurn(session, turn, result?.stopReason);
        }
      } catch (error: unknown) {
        if (turn.controller.signal.aborted) {
          settleTurn(session, turn, SIDECAR_CANCELLED_STOP_REASON);
        } else {
          emitError({
            sessionId,
            code: "turn_failed",
            message: errorMessage(error),
            fatal: false,
          });
          settleTurn(session, turn, "failed");
        }
      }
    })();
    track(task);
  };

  const handleEndSession = (frame: FrameRecord): void => {
    const sessionId = requiredString(frame, "sessionId");
    if (!sessionId) {
      failInvalidFrame(frame, "end_session requires sessionId");
      return;
    }
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    endingSessions.add(sessionId);
    if (session.activeTurn) {
      const turn = session.activeTurn;
      turn.controller.abort();
      settleTurn(session, turn, SIDECAR_CANCELLED_STOP_REASON);
    }
    const release = async (): Promise<void> => {
      try {
        if (!driver.endSession) throw new Error("Sidecar driver cannot release a session.");
        await driver.endSession({ type: "end_session", sessionId });
      } catch {
        emitError({
          sessionId,
          code: "session_end_failed",
          message: "Sidecar session release failed.",
        });
      } finally {
        await session.start;
        endingSessions.delete(sessionId);
      }
    };
    track(release());
  };

  const handleCancel = (frame: FrameRecord): void => {
    const sessionId = requiredString(frame, "sessionId");
    if (!sessionId) {
      failInvalidFrame(frame, "cancel requires sessionId");
      return;
    }
    const turnId = optionalString(frame.turnId);
    if (!turnId.ok) {
      failInvalidFrame(frame, "cancel.turnId must be a non-empty string when present");
      return;
    }
    const session = sessions.get(sessionId);
    if (!session) {
      emitError({
        sessionId,
        code: "unknown_session",
        message: `no live sidecar session ${sessionId}`,
        fatal: false,
      });
      return;
    }
    // Without a host turn the provider may still be running one it started itself.
    const activeTurn = session.activeTurn;
    if (activeTurn && turnId.value !== undefined && activeTurn.turnId !== turnId.value) return;

    const request: SidecarCancelRequest = {
      type: "cancel",
      sessionId,
      ...(turnId.value !== undefined ? { turnId: turnId.value } : {}),
    };
    try {
      const cancelled = driver.cancel(request);
      if (cancelled) {
        track(
          Promise.resolve(cancelled).catch((error: unknown) => {
            emitError({
              sessionId,
              code: "cancel_failed",
              message: errorMessage(error),
              fatal: false,
            });
          }),
        );
      }
    } catch (error: unknown) {
      emitError({
        sessionId,
        code: "cancel_failed",
        message: errorMessage(error),
        fatal: false,
      });
    }
    if (!activeTurn) return;
    activeTurn.controller.abort();
    settleTurn(session, activeTurn, SIDECAR_CANCELLED_STOP_REASON);
  };

  const emitRpcResult = (
    rpcId: string,
    sessionId: string | undefined,
    ok: boolean,
    extras?: { readonly result?: unknown; readonly error?: string },
  ): void => {
    emit({
      type: "rpc_result",
      rpcId,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ok,
      ...(extras?.result !== undefined ? { result: extras.result } : {}),
      ...(extras?.error !== undefined ? { error: extras.error } : {}),
    });
  };

  const runSessionRpc = (
    frame: FrameRecord,
    methodName: string,
    run: (session: LiveSession, sessionId: string) => Promise<unknown>,
  ): void => {
    const rpcId = requiredString(frame, "rpcId");
    const sessionId = requiredString(frame, "sessionId");
    if (!rpcId || !sessionId) {
      failInvalidFrame(frame, `${methodName} requires rpcId and sessionId`);
      if (rpcId) {
        emitRpcResult(rpcId, sessionId ?? undefined, false, {
          error: `invalid ${methodName} frame`,
        });
      }
      return;
    }
    const session = sessions.get(sessionId);
    if (!session) {
      emitRpcResult(rpcId, sessionId, false, {
        error: `no live sidecar session ${sessionId}`,
      });
      return;
    }
    const task = (async (): Promise<void> => {
      try {
        await session.start;
        if (sessions.get(sessionId) !== session) {
          throw new Error(`sidecar session ${sessionId} ended`);
        }
        const result = await run(session, sessionId);
        emitRpcResult(rpcId, sessionId, true, result !== undefined ? { result } : undefined);
      } catch (error: unknown) {
        emitRpcResult(rpcId, sessionId, false, { error: errorMessage(error) });
      }
    })();
    track(task);
  };

  const handleResolveServerRequest = (frame: FrameRecord): void => {
    const requestId = requiredString(frame, "requestId");
    if (!requestId) {
      const rpcId = requiredString(frame, "rpcId");
      failInvalidFrame(frame, "resolve_server_request requires requestId");
      if (rpcId) {
        emitRpcResult(rpcId, requiredString(frame, "sessionId") ?? undefined, false, {
          error: "resolve_server_request requires requestId",
        });
      }
      return;
    }
    runSessionRpc(frame, "resolve_server_request", async (_session, sessionId) => {
      if (!driver.resolveServerRequest) {
        throw new Error("Sidecar driver does not support resolve_server_request");
      }
      await driver.resolveServerRequest({
        type: "resolve_server_request",
        rpcId: String(frame.rpcId),
        sessionId,
        requestId,
        response: frame.response ?? null,
      });
      return undefined;
    });
  };

  const handleSteerTurn = (frame: FrameRecord): void => {
    const turnId = requiredString(frame, "turnId");
    const config =
      frame.config === undefined ? undefined : sidecarPromptConfigSchema.safeParse(frame.config);
    const segments = sidecarSegmentsSchema.safeParse(frame.segments);
    if (
      !turnId ||
      typeof frame.prompt !== "string" ||
      (config && !config.success) ||
      !segments.success
    ) {
      const rpcId = requiredString(frame, "rpcId");
      failInvalidFrame(frame, "steer_turn requires turnId, prompt, and valid configuration");
      if (rpcId) {
        emitRpcResult(rpcId, requiredString(frame, "sessionId") ?? undefined, false, {
          error: "steer_turn requires turnId, prompt, and valid configuration",
        });
      }
      return;
    }
    runSessionRpc(frame, "steer_turn", async (_session, sessionId) => {
      if (!driver.steerTurn) {
        throw new Error("Sidecar driver does not support steer_turn");
      }
      await driver.steerTurn({
        type: "steer_turn",
        rpcId: String(frame.rpcId),
        sessionId,
        turnId,
        prompt: String(frame.prompt),
        ...(segments.data ? { segments: segments.data } : {}),
        ...(config?.success ? { config: config.data } : {}),
      });
      return undefined;
    });
  };

  const handleRollback = (frame: FrameRecord): void => {
    const numTurns = frame.numTurns;
    if (typeof numTurns !== "number" || !Number.isInteger(numTurns) || numTurns < 0) {
      const rpcId = requiredString(frame, "rpcId");
      failInvalidFrame(frame, "rollback requires non-negative integer numTurns");
      if (rpcId) {
        emitRpcResult(rpcId, requiredString(frame, "sessionId") ?? undefined, false, {
          error: "rollback requires non-negative integer numTurns",
        });
      }
      return;
    }
    runSessionRpc(frame, "rollback", async (_session, sessionId) => {
      if (!driver.rollback) {
        throw new Error("Sidecar driver does not support rollback");
      }
      return driver.rollback({
        type: "rollback",
        rpcId: String(frame.rpcId),
        sessionId,
        numTurns,
      });
    });
  };

  const handleCreateRevertAnchor = (frame: FrameRecord): void => {
    const numTurns = frame.numTurns;
    if (typeof numTurns !== "number" || !Number.isInteger(numTurns) || numTurns < 1) {
      const rpcId = requiredString(frame, "rpcId");
      failInvalidFrame(frame, "create_revert_anchor requires positive integer numTurns");
      if (rpcId) {
        emitRpcResult(rpcId, requiredString(frame, "sessionId") ?? undefined, false, {
          error: "create_revert_anchor requires positive integer numTurns",
        });
      }
      return;
    }
    runSessionRpc(frame, "create_revert_anchor", async (_session, sessionId) => {
      if (!driver.createRevertAnchor) {
        throw new Error("Sidecar driver does not support create_revert_anchor");
      }
      return driver.createRevertAnchor({
        type: "create_revert_anchor",
        rpcId: String(frame.rpcId),
        sessionId,
        numTurns,
      });
    });
  };

  const handleRestoreRevertAnchor = (frame: FrameRecord): void => {
    if (!isRecord(frame.anchor)) {
      const rpcId = requiredString(frame, "rpcId");
      failInvalidFrame(frame, "restore_revert_anchor requires an anchor object");
      if (rpcId) {
        emitRpcResult(rpcId, requiredString(frame, "sessionId") ?? undefined, false, {
          error: "restore_revert_anchor requires an anchor object",
        });
      }
      return;
    }
    runSessionRpc(frame, "restore_revert_anchor", async (_session, sessionId) => {
      if (!driver.restoreRevertAnchor) {
        throw new Error("Sidecar driver does not support restore_revert_anchor");
      }
      return driver.restoreRevertAnchor({
        type: "restore_revert_anchor",
        rpcId: String(frame.rpcId),
        sessionId,
        anchor: frame.anchor,
      });
    });
  };

  const handleInvokeSessionAction = (frame: FrameRecord): void => {
    const actionId = requiredString(frame, "actionId");
    if (!actionId || !isRecord(frame.payload)) {
      const rpcId = requiredString(frame, "rpcId");
      failInvalidFrame(frame, "invoke_session_action requires actionId and a payload object");
      if (rpcId) {
        emitRpcResult(rpcId, requiredString(frame, "sessionId") ?? undefined, false, {
          error: "invoke_session_action requires actionId and a payload object",
        });
      }
      return;
    }
    runSessionRpc(frame, "invoke_session_action", async (_session, sessionId) => {
      if (!driver.invokeSessionAction) {
        throw new Error("Sidecar driver does not support invoke_session_action");
      }
      return driver.invokeSessionAction({
        type: "invoke_session_action",
        rpcId: String(frame.rpcId),
        sessionId,
        actionId,
        payload: frame.payload,
      });
    });
  };

  const handleFrame = (line: string): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      emitError({
        code: "malformed_frame",
        message: "invalid sidecar NDJSON",
        fatal: false,
      });
      return;
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") {
      emitError({
        code: "invalid_frame",
        message: "sidecar frame must be a JSON object with a string type",
        fatal: false,
      });
      return;
    }

    switch (parsed.type) {
      case "hello":
        handleHello(parsed);
        return;
      case "start_session":
        handleStartSession(parsed);
        return;
      case "send_prompt":
        handleSendPrompt(parsed);
        return;
      case "cancel":
        handleCancel(parsed);
        return;
      case "end_session":
        handleEndSession(parsed);
        return;
      case "resolve_server_request":
        handleResolveServerRequest(parsed);
        return;
      case "steer_turn":
        handleSteerTurn(parsed);
        return;
      case "rollback":
        handleRollback(parsed);
        return;
      case "create_revert_anchor":
        handleCreateRevertAnchor(parsed);
        return;
      case "restore_revert_anchor":
        handleRestoreRevertAnchor(parsed);
        return;
      case "invoke_session_action":
        handleInvokeSessionAction(parsed);
        return;
      case "shutdown":
        stopReason = "shutdown";
        return;
      default: {
        const sessionId = typeof parsed.sessionId === "string" ? parsed.sessionId : undefined;
        emitError({
          ...(sessionId !== undefined ? { sessionId } : {}),
          code: "unknown_frame",
          message: `unknown sidecar request type ${JSON.stringify(parsed.type)}`,
          fatal: false,
        });
      }
    }
  };

  const handleLine = (rawLine: string): void => {
    if (stopReason) return;
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    handleFrame(trimmed);
  };

  const consume = (text: string, atEof: boolean): void => {
    if (stopReason) return;
    buffer += text;
    for (;;) {
      if (stopReason) return;
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex < 0) break;
      const rawLine = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      if (discardingOversizedLine) {
        discardingOversizedLine = false;
        continue;
      }
      if (Buffer.byteLength(rawLine, "utf8") > maxFrameBytes) {
        emitError({
          code: "frame_too_large",
          message: `sidecar frame exceeds the ${maxFrameBytes}-byte line limit`,
          fatal: false,
        });
        continue;
      }
      handleLine(rawLine);
    }

    if (!discardingOversizedLine && Buffer.byteLength(buffer, "utf8") > maxFrameBytes) {
      discardingOversizedLine = true;
      buffer = "";
      emitError({
        code: "frame_too_large",
        message: `sidecar frame exceeds the ${maxFrameBytes}-byte line limit`,
        fatal: false,
      });
      return;
    }

    if (atEof && !discardingOversizedLine && buffer.length > 0 && !stopReason) {
      const tail = buffer;
      buffer = "";
      handleLine(tail);
    }
  };

  emit({
    type: "hello",
    protocolVersion: SIDECAR_PROTOCOL_VERSION,
    sidecarVersion: options.sidecarVersion ?? DEFAULT_SIDECAR_VERSION,
  });

  const decoder = new StringDecoder("utf8");
  try {
    for await (const chunk of input) {
      if (stopReason) break;
      consume(decoder.write(typeof chunk === "string" ? Buffer.from(chunk) : chunk), false);
      if (stopReason) break;
    }
    if (!stopReason) {
      consume(decoder.end(), true);
    }
  } finally {
    for (const session of sessions.values()) {
      session.activeTurn?.controller.abort();
    }
    await Promise.all(tasks);
    try {
      await driver.shutdown?.();
    } catch (error: unknown) {
      emitError({
        code: "shutdown_failed",
        message: errorMessage(error),
        fatal: false,
      });
    }
    await writer.flush();
  }

  return { reason: stopReason ?? "eof" };
}
