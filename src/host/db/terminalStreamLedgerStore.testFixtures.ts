import type Database from "@/shared/sqliteCompat";

type SqliteDatabase = InstanceType<typeof Database>;

/**
 * Durable stream write-back ledger (schema v83). One row per
 * `(executionGenerationId, streamGenerationId)` pair records the contiguous
 * committed raw-byte high-water: exactly the bytes whose decoding is durably
 * represented in terminal scrollback, always ending at a complete UTF-8
 * sequence boundary.
 *
 * Every write here must happen inside the same SQLite transaction as the
 * scrollback append it describes (see terminalScrollbackPersistence), so the
 * ledger can never claim durability the scrollback does not have. This module
 * therefore exposes only transactional primitives and never opens its own
 * transaction.
 *
 * Rows are created lazily on the first commit of a generation and deleted when
 * the execution retires proven-complete, or when the generation is replaced
 * after the replacement generation's first commit. A missing row never means
 * continuity: the re-adoption decision matrix treats it as replacement.
 */
export interface StreamLedgerRow {
  executionGenerationId: string;
  streamGenerationId: string;
  scopeKey: string;
  rootId: string;
  committedHighWaterByte: number;
  commitSeq: number;
  committedAt: string;
}

interface RawRow {
  execution_generation_id: string;
  stream_generation_id: string;
  scope_key: string;
  root_id: string;
  committed_high_water_byte: number;
  commit_seq: number;
  committed_at: string;
}

const toRow = (raw: RawRow): StreamLedgerRow => ({
  executionGenerationId: raw.execution_generation_id,
  streamGenerationId: raw.stream_generation_id,
  scopeKey: raw.scope_key,
  rootId: raw.root_id,
  committedHighWaterByte: raw.committed_high_water_byte,
  commitSeq: raw.commit_seq,
  committedAt: raw.committed_at,
});

export function terminalStreamLedgerStore(sqlite: SqliteDatabase) {
  const readOne = sqlite.prepare(
    `SELECT * FROM thread_terminal_stream_ledger
     WHERE execution_generation_id = ? AND stream_generation_id = ?`,
  );
  const readScope = sqlite.prepare(
    `SELECT * FROM thread_terminal_stream_ledger
     WHERE scope_key = ? ORDER BY execution_generation_id, stream_generation_id`,
  );
  const insert = sqlite.prepare(
    `INSERT INTO thread_terminal_stream_ledger (
       execution_generation_id, stream_generation_id, scope_key, root_id,
       committed_high_water_byte, commit_seq, committed_at
     ) VALUES (?, ?, ?, ?, ?, 1, ?)`,
  );
  const advance = sqlite.prepare(
    `UPDATE thread_terminal_stream_ledger
     SET committed_high_water_byte = ?, commit_seq = commit_seq + 1, committed_at = ?
     WHERE execution_generation_id = ? AND stream_generation_id = ?
       AND committed_high_water_byte <= ?`,
  );
  const remove = sqlite.prepare(
    `DELETE FROM thread_terminal_stream_ledger
     WHERE execution_generation_id = ? AND stream_generation_id = ?`,
  );
  const removeExecution = sqlite.prepare(
    `DELETE FROM thread_terminal_stream_ledger WHERE execution_generation_id = ?`,
  );
  const readExecutionRows = sqlite.prepare(
    `SELECT * FROM thread_terminal_stream_ledger
     WHERE execution_generation_id = ? ORDER BY rowid`,
  );
  const removeSiblingGenerations = sqlite.prepare(
    `DELETE FROM thread_terminal_stream_ledger
     WHERE execution_generation_id = ? AND stream_generation_id != ?`,
  );

  return {
    /** Read one generation's ledger row, or undefined when nothing ever committed. */
    read(executionGenerationId: string, streamGenerationId: string): StreamLedgerRow | undefined {
      const raw = readOne.get(executionGenerationId, streamGenerationId) as RawRow | undefined;
      return raw ? toRow(raw) : undefined;
    },

    /** Read every ledger row for one scope, for journal reconciliation joins. */
    readByScopeKey(scopeKey: string): StreamLedgerRow[] {
      return (readScope.all(scopeKey) as RawRow[]).map(toRow);
    },

    /**
     * Read every ledger row for one execution in insertion order. At steady
     * state at most one row exists per execution; two coexist only inside
     * the generation-replacement commit window, where the later row is the
     * replacement generation's truth.
     */
    readByExecution(executionGenerationId: string): StreamLedgerRow[] {
      return (readExecutionRows.all(executionGenerationId) as RawRow[]).map(toRow);
    },

    /** The execution's current generation truth: the most recently created row. */
    readLatestByExecution(executionGenerationId: string): StreamLedgerRow | undefined {
      const rows = this.readByExecution(executionGenerationId);
      return rows.length ? rows[rows.length - 1] : undefined;
    },

    /**
     * Commit a new high-water inside the caller's scrollback transaction.
     * Creates the row lazily on the first commit of the generation. The
     * high-water is strictly monotone within a generation: an equal value is
     * an idempotent no-op recommit, and a lower value is refused because the
     * only producer of regression is a host database rollback, which must
     * surface loudly at commit time rather than silently rewrite history.
     */
    commitHighWater(entry: {
      executionGenerationId: string;
      streamGenerationId: string;
      scopeKey: string;
      rootId: string;
      committedHighWaterByte: number;
      committedAt: string;
    }): StreamLedgerRow {
      if (!Number.isSafeInteger(entry.committedHighWaterByte) || entry.committedHighWaterByte < 0)
        throw new Error("Stream ledger high-water must be a non-negative safe integer.");
      const existing = this.read(entry.executionGenerationId, entry.streamGenerationId);
      if (!existing) {
        insert.run(
          entry.executionGenerationId,
          entry.streamGenerationId,
          entry.scopeKey,
          entry.rootId,
          entry.committedHighWaterByte,
          entry.committedAt,
        );
      } else {
        if (entry.scopeKey !== existing.scopeKey || entry.rootId !== existing.rootId)
          throw new Error("Stream ledger identity mismatch for an existing generation.");
        if (entry.committedHighWaterByte < existing.committedHighWaterByte)
          throw new Error(
            `Stream ledger high-water regression refused: ${entry.committedHighWaterByte} < ${existing.committedHighWaterByte}.`,
          );
        if (entry.committedHighWaterByte > existing.committedHighWaterByte) {
          const result = advance.run(
            entry.committedHighWaterByte,
            entry.committedAt,
            entry.executionGenerationId,
            entry.streamGenerationId,
            entry.committedHighWaterByte,
          );
          if (result.changes !== 1)
            throw new Error("Stream ledger high-water advance lost a concurrent update.");
        }
      }
      // Generation lifecycle: a commit for one generation retires every other
      // generation's row for the same execution — the replacement generation's
      // first commit is exactly the point where the old row stops being the
      // re-adoption truth. Atomic with the upsert inside the caller's
      // scrollback transaction, so the ledger can never transiently claim two
      // live generations.
      removeSiblingGenerations.run(entry.executionGenerationId, entry.streamGenerationId);
      return this.read(entry.executionGenerationId, entry.streamGenerationId)!;
    },

    /** Drop one generation's row after replacement or proven-complete retirement. */
    remove(executionGenerationId: string, streamGenerationId: string): void {
      remove.run(executionGenerationId, streamGenerationId);
    },

    /** Drop every stream generation row of one execution at final retirement. */
    removeExecution(executionGenerationId: string): void {
      removeExecution.run(executionGenerationId);
    },
  };
}

export type TerminalStreamLedgerStore = ReturnType<typeof terminalStreamLedgerStore>;
