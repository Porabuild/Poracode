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

export const WSLEXEC_BINARY_NAME = "poracode-wslexec";

/**
 * Arguments that start the serving daemon. Kept beside the protocol because
 * the binary's CLI surface is versioned with it (wslfs uses `--serve-v1`).
 */
export const WSLEXEC_SERVE_ARGS = ["--serve-v1"] as const;

/** First line printed by the daemon before any request is served. */
export interface WslexecHello {
  helper: string;
  helperVersion: string;
  protocolVersion: number;
  platform: string;
  arch: string;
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

export type WslexecRequestFields =
  | WslexecSpawnFields
  | WslexecInputFields
  | WslexecResizeFields
  | WslexecCloseFields
  | WslexecShutdownFields;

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
  | { event: "output"; executionId: string; dataBase64: string }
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
  | { type: "output"; data: Buffer }
  | { type: "exited"; exitCode?: number; signal?: number | string }
  | { type: "retired" }
  | { type: "retirement-unresolved"; detail: string }
  | { type: "daemon-lost"; error: Error };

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
