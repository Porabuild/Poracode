import type { TerminalColumnChange } from "@/shared/terminalColumnHistory";
import type { TerminalGenerationBoundary } from "@/shared/contracts/thread";
import { getSqlite } from "./connection";
import { withRuntimeBusyTimeout } from "./runtimeBusyTimeout";
import { terminalScrollbackStore } from "./terminalScrollbackStore";
import type { StreamCommitRef } from "./terminalScrollbackStore";
export { MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS } from "./terminalScrollbackStore";

export function dbGetThreadTerminalScrollback(threadId: string): string {
  return dbGetThreadTerminalScrollbackRecord(threadId)?.transcript ?? "";
}

/**
 * Transcript plus absolute **JS string code-unit** output length for
 * cursor-sync snapshots (UTF-16 units = `String.length`, not code points).
 * `columnChanges` carries validated terminal-width markers for the retained
 * window when known; absent means every retained unit has unknown geometry.
 * Returns null when no row exists (distinct from empty transcript).
 */
export function dbGetThreadTerminalScrollbackRecord(threadId: string): {
  transcript: string;
  outputLength: number;
  columnChanges?: TerminalColumnChange[];
  generationBoundaries?: TerminalGenerationBoundary[];
} | null {
  return terminalScrollbackStore(getSqlite()).read(threadId);
}

export function dbMarkThreadTerminalGeneration(
  threadId: string,
  boundary: TerminalGenerationBoundary,
): void {
  withRuntimeBusyTimeout(() =>
    terminalScrollbackStore(getSqlite()).markBoundary(threadId, boundary),
  );
}

/**
 * Appends one coalesced supervisor output batch. `outputLength` is the
 * supervisor's absolute JS code-unit offset, so an offset mismatch means a new
 * terminal generation and **replaces** stale scrollback instead of joining two
 * unrelated PTY sessions (restart / generation change). `columnChanges` marks
 * absolute UTF-16 cursors where the observed terminal width changed inside this
 * batch; omitting it keeps the legacy raw-only append.
 */
export function dbAppendThreadTerminalOutput(
  threadId: string,
  data: string,
  outputLength: number,
  columnChanges?: TerminalColumnChange[],
  streamCommit?: StreamCommitRef,
): void {
  if (!data) return;
  withRuntimeBusyTimeout(() =>
    terminalScrollbackStore(getSqlite()).append(
      threadId,
      data,
      outputLength,
      columnChanges,
      streamCommit,
    ),
  );
}

export function dbClearThreadTerminalScrollback(threadId: string): void {
  getSqlite().prepare("DELETE FROM thread_terminal_scrollback WHERE thread_id = ?").run(threadId);
}
