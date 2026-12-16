import type Database from "@/shared/sqliteCompat";
import { readRuntimeSnapshot } from "./runtimeReadSnapshot";
import {
  MAX_TERMINAL_GENERATION_BOUNDARIES,
  terminalGenerationBoundarySchema,
  type TerminalGenerationBoundary,
} from "@/shared/contracts/thread";
import {
  knownTerminalColumns,
  MAX_TERMINAL_COLUMN_CHANGES,
  type TerminalColumnChange,
} from "@/shared/terminalColumnHistory";

import { MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS } from "./terminalScrollbackStore";
type SqliteDatabase = InstanceType<typeof Database>;
export interface ScrollbackRow {
  transcript: string;
  output_length: number;
  chunked: number;
  stored_chars: number;
  next_seq: number;
  column_changes: string | null;
  generation_boundaries: string | null;
}

export function readGenerationBoundaries(value: string | null): TerminalGenerationBoundary[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.length > MAX_TERMINAL_GENERATION_BOUNDARIES) return [];
    const boundaries: TerminalGenerationBoundary[] = [];
    for (const entry of parsed) {
      const result = terminalGenerationBoundarySchema.safeParse(entry);
      if (!result.success || result.data.fromCursor < (boundaries.at(-1)?.fromCursor ?? 0))
        return [];
      boundaries.push(result.data);
    }
    return boundaries;
  } catch {
    return [];
  }
}
/**
 * Read the bounded `{toCursor, changes}` geometry blob written by schema 80.
 * Metadata is trusted only when it still describes this row's exact output
 * cursor and every marker has a valid absolute UTF-16 cursor and column count;
 * anything else is discarded as unknown geometry without touching raw reads.
 */
export function readColumnChanges(
  value: string | null | undefined,
  outputLength: number,
): TerminalColumnChange[] {
  if (!value) return [];
  let stored: unknown;
  try {
    stored = JSON.parse(value);
  } catch {
    return [];
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return [];
  const { toCursor, changes } = stored as { toCursor?: unknown; changes?: unknown };
  if (toCursor !== outputLength || !Array.isArray(changes)) return [];
  if (changes.length > MAX_TERMINAL_COLUMN_CHANGES) return [];
  const result: TerminalColumnChange[] = [];
  let previousCursor = -1;
  for (const entry of changes) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const { fromCursor, columns } = entry as { fromCursor?: unknown; columns?: unknown };
    if (
      typeof fromCursor !== "number" ||
      !Number.isSafeInteger(fromCursor) ||
      fromCursor < 0 ||
      fromCursor > outputLength ||
      fromCursor < previousCursor
    ) {
      return [];
    }
    if (
      columns !== null &&
      (typeof columns !== "number" || knownTerminalColumns(columns) === null)
    ) {
      return [];
    }
    previousCursor = fromCursor;
    result.push({ fromCursor, columns: columns as number | null });
  }
  return result;
}

// The native writer can replace or prune chunks between SELECTs. Pin the
// cursor, geometry, generation boundaries and chunk bytes to one snapshot.
function createStore(sqlite: SqliteDatabase) {
  const read =
    sqlite.prepare(`SELECT transcript, output_length, chunked, stored_chars, next_seq, column_changes, generation_boundaries
    FROM thread_terminal_scrollback WHERE thread_id = ?`);
  const chunks = sqlite.prepare(`SELECT data FROM thread_terminal_scrollback_chunks
    WHERE thread_id = ? ORDER BY seq`);
  return {
    read: (threadId: string) =>
      readRuntimeSnapshot(sqlite, () => {
        const row = read.get(threadId) as ScrollbackRow | undefined;
        if (!row) return null;
        const transcript = row.chunked
          ? (chunks.all(threadId) as { data: Buffer }[])
              .map((chunk) => chunk.data.toString("utf16le"))
              .join("")
              .slice(-MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS)
          : row.transcript;
        const columnChanges = readColumnChanges(row.column_changes, row.output_length);
        const generationBoundaries = readGenerationBoundaries(row.generation_boundaries).filter(
          (boundary) =>
            boundary.fromCursor >= row.output_length - transcript.length &&
            boundary.fromCursor <= row.output_length,
        );
        return {
          transcript,
          outputLength: row.output_length,
          ...(columnChanges.length ? { columnChanges } : {}),
          ...(generationBoundaries.length ? { generationBoundaries } : {}),
        };
      }),
  };
}

// Statement caches are connection-scoped, not transcript caches.
// Closed connections can be collected without retaining process-lifetime state.
const stores = new WeakMap<SqliteDatabase, ReturnType<typeof createStore>>();
export function terminalScrollbackStore(sqlite: SqliteDatabase) {
  let store = stores.get(sqlite);
  if (!store) {
    store = createStore(sqlite);
    stores.set(sqlite, store);
  }
  return store;
}
