import type { SpawnOptions } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { MessagePortMain } from "electron";
import type {
  RemoteHttpBridgeSettledMessage,
  RemoteHttpBridgeStats,
} from "@/shared/remote/httpBridgeProtocol";

/** Structural slice of `WebContents` the supervisor needs (test-injectable). */
export interface RemoteHttpBridgeRendererTarget {
  readonly id: number;
  isDestroyed(): boolean;
  postMessage(channel: string, message: unknown, transfer: MessagePortMain[]): void;
}

/** Structural slice of `ChildProcess` (`poracode-hostd --remote-http-bridge-v1`) the supervisor needs. */
export interface RemoteHttpBridgeChildProcessLike {
  readonly pid?: number | undefined;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  kill(): boolean;
  once(event: "spawn", listener: () => void): unknown;
  on(event: "spawn", listener: () => void): unknown;
  on(event: "exit", listener: (code: number | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  off?(event: "spawn" | "exit" | "error", listener: (...args: unknown[]) => void): unknown;
}

export interface RemoteHttpBridgeSupervisorOptions {
  readonly hostdPath: string;
  readonly isPackaged?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly createChannel?: () => { port1: MessagePortMain; port2: MessagePortMain };
  readonly spawnHostd?: (
    binaryPath: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => RemoteHttpBridgeChildProcessLike;
  /** Spawn deadline for one attempt (tests shrink it). */
  readonly spawnTimeoutMs?: number;
  /** Linger delay before force-closing a settled port (tests shrink it). */
  readonly portLingerMs?: number;
  /** Payload-free settle notification for diagnostics/live probes. */
  readonly onSettled?: (message: RemoteHttpBridgeSettledMessage) => void;
  readonly log?: (message: string) => void;
}

export interface ActiveRecord {
  readonly requestId: string;
  readonly senderId: number;
  /**
   * Assigned once the shared start publishes a generation. A reservation is
   * inserted synchronously with generation 0 *before* the start is awaited, so
   * duplicate/cap admission counts include pending starts and a pre-port
   * cancel/window abort can retire the reservation.
   */
  generation: number;
  state: "starting" | "active";
  /** Set when a pre-port cancel or window lifecycle event retires this record. */
  cancelled: boolean;
  safetyTimer: ReturnType<typeof setTimeout> | null;
  port: MessagePortMain | null;
  lingerTimer: ReturnType<typeof setTimeout> | null;
  terminalPosted: boolean;
  detachPort: (() => void) | null;
}

/**
 * One owned child-process attempt. It exists from before `spawn` until the
 * child is published, retired on failure, or its exit event is handled. A
 * retired attempt is never published as the supervisor's live child, and every
 * attempt consumes a generation before spawning so a retry cannot reuse one.
 */
export interface BridgeProcessAttempt {
  readonly child: RemoteHttpBridgeChildProcessLike;
  readonly generation: number;
  retired: boolean;
  ready: boolean;
  spawnTimer: ReturnType<typeof setTimeout> | null;
  resolveReady: (() => void) | null;
  rejectReady: ((error: Error) => void) | null;
  /** Detaches the persistent exit/error/stdout listeners once the attempt is over. */
  detach: (() => void) | null;
}

export const EMPTY_STATS: RemoteHttpBridgeStats = {
  activeRequests: 0,
  openedRequests: 0,
  completedRequests: 0,
  failedRequests: 0,
  cancelledRequests: 0,
  timedOutRequests: 0,
  rejectedRequests: 0,
  protocolViolations: 0,
  uploadedBytes: 0,
  downloadedBytes: 0,
  retainedUploadBytes: 0,
  peakRetainedUploadBytes: 0,
  reservedUploadBytes: 0,
  uploadAccountedBytes: 0,
  peakUploadAccountedBytes: 0,
};

export const SPAWN_TIMEOUT_MS = 10_000;
export const STATS_QUERY_TIMEOUT_MS = 2000;

export function unrefTimer(timer: unknown): void {
  (timer as { unref?: () => void } | null)?.unref?.();
}

export function clearTimer(timer: ReturnType<typeof setTimeout> | null): void {
  if (timer !== null) clearTimeout(timer);
}
