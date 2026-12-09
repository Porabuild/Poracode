/**
 * Wire surface of the distro-local `poracode-wslexec` binary. The Rust side
 * (`native/wslexec`) is the authoritative shape; these types mirror it
 * field-for-field. Bump both together — the binary fails closed on a
 * `protocolVersion` mismatch and the client refuses to route controlled
 * execution to that distro for the rest of the process lifetime.
 *
 * Framing mirrors wslfs: one JSON object per line over stdin/stdout. Unlike
 * wslfs, responses are not the only lines the daemon emits: `output`,
 * `exited`, `retired`, and `retirement-unresolved` arrive unsolicited and are
 * routed by `executionId`, never by request id.
 */

export const WSLEXEC_PROTOCOL_VERSION = 1;

/**
 * W3 continuity protocol. The v2 binary splits the launcher (what `wsl.exe`
 * spawns) from a long-lived detached daemon that owns executions and their
 * retained output. Frames v1 already has keep their exact shapes; v2 adds the
 * attach/inventory barrier, absolute output positions, acknowledgement,
 * re-adoption, and lease renewal.
 */
export const WSLEXEC_PROTOCOL_VERSION_V2 = 2;

export const WSLEXEC_BINARY_NAME = "poracode-wslexec";

/**
 * Arguments that start the serving daemon. Kept beside the protocol because
 * the binary's CLI surface is versioned with it (wslfs uses `--serve-v1`).
 */
export const WSLEXEC_SERVE_ARGS = ["--serve-v1"] as const;
/** v2 launcher: a thin stdio↔socket bridge in front of the detached daemon. */
export const WSLEXEC_SERVE_ARGS_V2 = ["--serve-v2"] as const;

/** First line printed by the daemon before any request is served. */
export interface WslexecHello {
  helper: string;
  helperVersion: string;
  protocolVersion: number;
  platform: string;
  arch: string;
}

/**
 * v2 hello. `executorInstanceId` identifies one daemon birth: a reconnect that
 * greets with a different id proves the daemon died and every execution with
 * it, while launcher death alone preserves it.
 */
export interface WslexecHelloV2 extends WslexecHello {
  protocolVersion: 2;
  executorInstanceId: string;
}

/** Spawn fields; the daemon mints an id when the host does not supply one. */
export interface WslexecSpawnFields {
  op: "spawn";
  executionId?: string;
  command: string;
  argv: string[];
  cwd: string;
  env?: Record<string, string>;
  cols: number;
  rows: number;
}

export interface WslexecInputFields {
  op: "input";
  executionId: string;
  dataBase64: string;
}

export interface WslexecResizeFields {
  op: "resize";
  executionId: string;
  cols: number;
  rows: number;
}

/** Polite close asks the pty's foreground group; force proves retirement. */
export interface WslexecCloseFields {
  op: "close";
  executionId: string;
  mode: "polite" | "force";
}

export interface WslexecShutdownFields {
  op: "shutdown";
}

/**
 * First frame on a fresh v2 connection: epoch is monotonically increasing per
 * distro, incarnation is random per connection. A newer attach fences every
 * older one, whose writes become dead letters (EFENCED).
 */
export interface WslexecAttachFields {
  op: "attach";
  protocolVersion: 2;
  epoch: number;
  incarnation: string;
}

/** One execution in the attach inventory barrier. */
export interface WslexecInventoryItem {
  executionId: string;
  /** Daemon-owned lifecycle: running, exited, retired, ... */
  state: string;
  pid: number;
  streamGenerationId: string;
  retainedFrom: number;
  retainedTo: number;
  exitCode?: number;
  signal?: number | string;
  retired?: boolean;
}

export interface WslexecAttachResult {
  executorInstanceId: string;
  inventory: WslexecInventoryItem[];
}

/**
 * Ask the daemon to continue one execution at the host's durable high-water.
 * The daemon replies with the verdict and then replays exactly `[highWater, T)`
 * before live output.
 */
export interface WslexecReadoptFields {
  op: "readopt";
  executionId: string;
  highWater: number;
  streamGenerationId: string;
}

export interface WslexecReadoptResult {
  verdict: "preserved" | "replaced";
  streamGenerationId: string;
  retainedFrom: number;
  retainedTo: number;
}

/** Acknowledge durably committed bytes; the daemon releases only below this. */
export interface WslexecOutputAckFields {
  op: "output-ack";
  executionId: string;
  highWater: number;
}

export interface WslexecRenewFields {
  op: "renew";
}

/** Ask for the retained final range of an exited-while-disconnected execution. */
export interface WslexecCollectFinalFields {
  op: "collect-final";
  executionId: string;
}

export type WslexecRequestFields =
  | WslexecSpawnFields
  | WslexecInputFields
  | WslexecResizeFields
  | WslexecCloseFields
  | WslexecShutdownFields
  | WslexecAttachFields
  | WslexecReadoptFields
  | WslexecOutputAckFields
  | WslexecRenewFields
  | WslexecCollectFinalFields;

/** One request line; `id` correlates the single ack/reply that follows. */
export interface WslexecRequest {
  id: number;
  request: WslexecRequestFields;
}

export interface WslexecError {
  code: string;
  detail: string;
}

/** Spawn result; other ops acknowledge with no `result`. */
export interface WslexecSpawnResult {
  executionId: string;
  pid: number;
}

/** Response line: `ok` distinguishes results from structured refusals. */
export interface WslexecResponse {
  id: number;
  ok: boolean;
  result?: Partial<WslexecSpawnResult> & Record<string, unknown>;
  error?: WslexecError;
}

/** Unsolicited per-execution event lines. */
export type WslexecEvent =
  | {
      event: "output";
      executionId: string;
      dataBase64: string;
      /** Absolute byte positions; present on v2 connections only. */
      from?: number;
      to?: number;
    }
  | {
      event: "exited";
      executionId: string;
      exitCode?: number;
      signal?: number | string;
    }
  | { event: "retired"; executionId: string; proof?: unknown }
  | {
      event: "retirement-unresolved";
      executionId: string;
      detail?: string;
    };

/** Normalized event surface the client exposes to its consumers. */
export type WslexecExecutionEvent =
  | { type: "output"; data: Buffer; from?: number; to?: number }
  | { type: "exited"; exitCode?: number; signal?: number | string }
  | { type: "retired" }
  | { type: "retirement-unresolved"; detail: string }
  /**
   * The daemon could not preserve the host's position and minted a replacement
   * stream generation. Byte accounting restarts at `retainedFrom`: the pty must
   * accept the replacement replay at its own positions instead of refusing the
   * bytes the daemon dropped as a continuity gap.
   */
  | {
      type: "stream-replaced";
      streamGenerationId: string;
      retainedFrom: number;
      retainedTo: number;
    }
  | { type: "daemon-lost"; error: Error }
  /**
   * The connection carrying this execution was fenced by a newer attach; its
   * writes are dead letters. v2 reconnects with a higher epoch, but input sent
   * on the fenced connection is lost and reported rather than replayed.
   */
  | { type: "fenced"; detail: string };

export function isWslexecHello(value: unknown): value is WslexecHello {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<WslexecHello>;
  return (
    typeof candidate.helper === "string" &&
    typeof candidate.helperVersion === "string" &&
    typeof candidate.protocolVersion === "number" &&
    typeof candidate.platform === "string" &&
    typeof candidate.arch === "string" &&
    !("id" in candidate)
  );
}

export function isWslexecHelloV2(value: unknown): value is WslexecHelloV2 {
  if (!isWslexecHello(value)) return false;
  const candidate = value as Partial<WslexecHelloV2>;
  return (
    candidate.protocolVersion === WSLEXEC_PROTOCOL_VERSION_V2 &&
    typeof candidate.executorInstanceId === "string" &&
    candidate.executorInstanceId.length > 0
  );
}

function isCursor(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Parse the attach reply, rejecting a malformed inventory rather than half-trusting it. */
export function parseWslexecAttachResult(value: unknown): WslexecAttachResult | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as { executorInstanceId?: unknown; inventory?: unknown };
  if (
    typeof candidate.executorInstanceId !== "string" ||
    candidate.executorInstanceId.length === 0 ||
    !Array.isArray(candidate.inventory)
  )
    return undefined;
  const inventory: WslexecInventoryItem[] = [];
  for (const raw of candidate.inventory) {
    if (!raw || typeof raw !== "object") return undefined;
    const item = raw as Partial<WslexecInventoryItem>;
    if (
      typeof item.executionId !== "string" ||
      item.executionId.length === 0 ||
      typeof item.state !== "string" ||
      typeof item.pid !== "number" ||
      !Number.isInteger(item.pid) ||
      typeof item.streamGenerationId !== "string" ||
      item.streamGenerationId.length === 0 ||
      !isCursor(item.retainedFrom) ||
      !isCursor(item.retainedTo) ||
      item.retainedFrom > item.retainedTo ||
      (item.exitCode !== undefined && !Number.isInteger(item.exitCode)) ||
      (item.signal !== undefined &&
        typeof item.signal !== "number" &&
        typeof item.signal !== "string") ||
      (item.retired !== undefined && typeof item.retired !== "boolean")
    )
      return undefined;
    inventory.push({
      executionId: item.executionId,
      state: item.state,
      pid: item.pid,
      streamGenerationId: item.streamGenerationId,
      retainedFrom: item.retainedFrom,
      retainedTo: item.retainedTo,
      ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
      ...(item.signal !== undefined ? { signal: item.signal } : {}),
      ...(item.retired !== undefined ? { retired: item.retired } : {}),
    });
  }
  return { executorInstanceId: candidate.executorInstanceId, inventory };
}

export function parseWslexecReadoptResult(value: unknown): WslexecReadoptResult | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<WslexecReadoptResult>;
  if (
    (candidate.verdict !== "preserved" && candidate.verdict !== "replaced") ||
    typeof candidate.streamGenerationId !== "string" ||
    candidate.streamGenerationId.length === 0 ||
    !isCursor(candidate.retainedFrom) ||
    !isCursor(candidate.retainedTo)
  )
    return undefined;
  return {
    verdict: candidate.verdict,
    streamGenerationId: candidate.streamGenerationId,
    retainedFrom: candidate.retainedFrom,
    retainedTo: candidate.retainedTo,
  };
}

export function isWslexecEvent(value: unknown): value is WslexecEvent {
  if (!value || typeof value !== "object") return false;
  const candidate = value as { event?: unknown; executionId?: unknown };
  if (typeof candidate.executionId !== "string") return false;
  return (
    candidate.event === "output" ||
    candidate.event === "exited" ||
    candidate.event === "retired" ||
    candidate.event === "retirement-unresolved"
  );
}
