import { z } from "zod";
import { terminalSnapshotSchema, type TerminalSnapshot } from "@/shared/contracts/thread";
import {
  TERMINAL_CURSOR_SYNC_VERSION,
  TERMINAL_CURSOR_SYNC_V2_VERSION,
  type RemoteTerminalWatchResult,
  type RemoteWebSocketServerMessage,
} from "./protocol";

export const MAX_ATTACHMENT_BODY_BYTES = 20 * 1024 * 1024;
const MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS = 200_000;

export const TERMINAL_CURSOR_SYNC_SUPPORTED_VERSIONS = [
  TERMINAL_CURSOR_SYNC_VERSION,
  TERMINAL_CURSOR_SYNC_V2_VERSION,
] as const;

export function isSupportedTerminalCursorSyncVersion(
  version: number,
): version is typeof TERMINAL_CURSOR_SYNC_VERSION | typeof TERMINAL_CURSOR_SYNC_V2_VERSION {
  return (TERMINAL_CURSOR_SYNC_SUPPORTED_VERSIONS as readonly number[]).includes(version);
}

export function buildTerminalWatchResultMessage(
  terminalId: string,
  watchId: string,
  result: RemoteTerminalWatchResult,
): Extract<RemoteWebSocketServerMessage, { type: "terminal-watch-result" }> {
  return {
    type: "terminal-watch-result",
    id: terminalId,
    cursorSync: {
      version: TERMINAL_CURSOR_SYNC_VERSION,
      watchId,
      result,
    },
  };
}

export function readyResultFromSnapshot(
  snapshot: TerminalSnapshot,
): Extract<RemoteTerminalWatchResult, { status: "ready" }> {
  return {
    status: "ready",
    generation: snapshot.generation,
    fromCursor: snapshot.fromCursor,
    toCursor: snapshot.toCursor,
    data: snapshot.data,
    processState: snapshot.processState,
    terminalSize: snapshot.terminalSize,
    ...(snapshot.columnChanges ? { columnChanges: snapshot.columnChanges } : {}),
    ...(snapshot.generationBoundaries
      ? { generationBoundaries: snapshot.generationBoundaries }
      : {}),
  };
}

/**
 * Pure helper for client/server state machines: a frame or result is stale when
 * its watchId does not match the currently installed reliable watch.
 */
export function isStaleTerminalWatchId(
  currentWatchId: string | null | undefined,
  candidateWatchId: string,
): boolean {
  return currentWatchId !== candidateWatchId;
}

/**
 * Pure helper: after a generation change, prior cursor space must not be used
 * to append old bytes onto the new instance.
 *
 * Whenever either side's generation is `null`, the range is snapshot/replace-only
 * and never append-compatible.
 */
export function canAppendTerminalCursorRange(
  previous: { generation: string | null; toCursor: number } | null,
  next: { generation: string | null; fromCursor: number },
): boolean {
  if (!previous) return true;
  if (previous.generation === null || next.generation === null) return false;
  if (previous.generation !== next.generation) return false;
  return next.fromCursor === previous.toCursor;
}

const maxBaselineBytes = MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS * 2;
const utf16le = z
  .string()
  .max(4 * Math.ceil(maxBaselineBytes / 3))
  .pipe(z.base64())
  .transform((encoded) => {
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length > maxBaselineBytes || bytes.length % 2)
      throw new Error("Invalid persisted terminal bytes.");
    return bytes.toString("utf16le");
  });

const baseline = z.strictObject({
  threadId: z.string(),
  utf16le,
  fromCursor: z.int().nonnegative(),
  toCursor: z.int().nonnegative(),
  columnChanges: terminalSnapshotSchema.shape.columnChanges,
  generationBoundaries: terminalSnapshotSchema.shape.generationBoundaries,
});

/** Verify and decode a persisted terminal baseline into a replace-only snapshot. */
export function decodeTerminalBaseline(threadId: string, result: unknown): TerminalSnapshot | null {
  if (result === null) return null;
  const parsed = baseline.safeParse(result);
  if (!parsed.success) throw new Error("Invalid terminal baseline payload.");
  const {
    threadId: id,
    utf16le: data,
    fromCursor,
    toCursor,
    columnChanges,
    generationBoundaries,
  } = parsed.data;
  if (id !== threadId || toCursor - fromCursor !== data.length)
    throw new Error("Invalid terminal baseline identity or cursor range.");
  for (const markers of [columnChanges, generationBoundaries]) {
    let previous = fromCursor;
    for (const marker of markers ?? []) {
      if (marker.fromCursor < previous || marker.fromCursor > toCursor)
        throw new Error("Invalid terminal baseline marker.");
      previous = marker.fromCursor;
    }
  }
  return {
    generation: null,
    processState: "exited",
    terminalSize: null,
    fromCursor,
    toCursor,
    data,
    ...(columnChanges ? { columnChanges } : {}),
    ...(generationBoundaries ? { generationBoundaries } : {}),
  };
}
