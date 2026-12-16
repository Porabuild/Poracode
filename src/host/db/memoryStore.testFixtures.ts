/** Parity oracle and test seeding. Managed mutations run in Rust. */
import { randomUUID } from "node:crypto";
import { getSqlite } from "./connection";
import {
  dbGetMemoryEntry,
  dbGetMemoryThreadState,
  type MemoryCandidateRow,
} from "./memoryReference.testFixtures";
import type {
  MemoryEntry,
  MemorySkillSuggestion,
  MemoryThreadMode,
  MemoryTombstone,
} from "@/shared/memory";

export function dbUpsertMemoryEntry(entry: MemoryEntry): void {
  const sqlite = getSqlite();
  sqlite
    .prepare(
      `INSERT INTO memory_entries (
         id, scope, project_id, repo_key, category, summary, body, confidence, polarity, quote,
         locked_by_user, pinned, archived, usage_count, last_used_at, created_at, updated_at, source
       ) VALUES (
         @id, @scope, @projectId, @repoKey, @category, @summary, @body, @confidence, @polarity, @quote,
         @lockedByUser, @pinned, @archived, @usageCount, @lastUsedAt, @createdAt, @updatedAt, @source
       )
       ON CONFLICT(id) DO UPDATE SET
         scope = excluded.scope,
         project_id = excluded.project_id,
         repo_key = COALESCE(excluded.repo_key, memory_entries.repo_key),
         category = excluded.category,
         summary = excluded.summary,
         body = excluded.body,
         confidence = excluded.confidence,
         polarity = excluded.polarity,
         quote = excluded.quote,
         locked_by_user = excluded.locked_by_user,
         pinned = excluded.pinned,
         archived = excluded.archived,
         usage_count = excluded.usage_count,
         last_used_at = excluded.last_used_at,
         updated_at = excluded.updated_at,
         source = excluded.source`,
    )
    .run({
      ...entry,
      repoKey: entry.repoKey ?? null,
      lockedByUser: entry.lockedByUser ? 1 : 0,
      pinned: entry.pinned ? 1 : 0,
      archived: entry.archived ? 1 : 0,
    });
  sqlite
    .prepare("DELETE FROM memory_tombstones WHERE id = ? AND deleted_at <= ?")
    .run(entry.id, entry.updatedAt);
}

export function dbDeleteMemorySuggestion(id: string): void {
  getSqlite().prepare("DELETE FROM memory_skill_suggestions WHERE id = ?").run(id);
}

export function dbDeleteMemoryEntry(
  id: string,
  deletedAt = new Date().toISOString(),
  recordTombstone = true,
): void {
  const sqlite = getSqlite();
  if (recordTombstone) {
    const existing = dbGetMemoryEntry(id);
    if (existing) {
      dbUpsertMemoryTombstone({
        id: existing.id,
        scope: existing.scope,
        projectId: existing.projectId,
        repoKey: existing.repoKey ?? null,
        deletedAt,
      });
    }
  }
  sqlite.prepare("DELETE FROM memory_entries WHERE id = ?").run(id);
}

export function dbUpsertMemoryTombstone(tombstone: MemoryTombstone): void {
  getSqlite()
    .prepare(
      `INSERT INTO memory_tombstones (id, scope, project_id, repo_key, deleted_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         scope = excluded.scope,
         project_id = excluded.project_id,
         repo_key = COALESCE(excluded.repo_key, memory_tombstones.repo_key),
         deleted_at = CASE
           WHEN excluded.deleted_at > memory_tombstones.deleted_at THEN excluded.deleted_at
           ELSE memory_tombstones.deleted_at
         END`,
    )
    .run(
      tombstone.id,
      tombstone.scope,
      tombstone.projectId,
      tombstone.repoKey ?? null,
      tombstone.deletedAt,
    );
}

export function dbTouchMemoryEntries(ids: readonly string[], at: string): void {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => "?").join(",");
  getSqlite()
    .prepare(
      `UPDATE memory_entries SET usage_count = usage_count + 1, last_used_at = ? WHERE id IN (${placeholders})`,
    )
    .run(at, ...ids);
}

export function dbInsertMemoryCandidate(candidate: MemoryCandidateRow): void {
  getSqlite()
    .prepare(
      `INSERT INTO memory_candidates (
         id, thread_id, project_id, scope, category, statement, quote, polarity,
         confidence, explicit, status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      candidate.id,
      candidate.threadId,
      candidate.projectId,
      candidate.scope,
      candidate.category,
      candidate.statement,
      candidate.quote,
      candidate.polarity,
      candidate.confidence,
      candidate.explicit ? 1 : 0,
      candidate.status,
      candidate.createdAt,
    );
}

export function dbSetCandidateStatus(id: string, status: string): void {
  getSqlite().prepare("UPDATE memory_candidates SET status = ? WHERE id = ?").run(status, id);
}

export function dbSpoolMemoryCapture(input: {
  threadId: string;
  projectId: string | null;
  text: string;
  createdAt: string;
}): void {
  getSqlite()
    .prepare(
      `INSERT INTO memory_capture_spool (id, thread_id, project_id, text, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(randomUUID(), input.threadId, input.projectId, input.text, input.createdAt);
}

export function dbDeleteMemorySpool(id: string): void {
  getSqlite().prepare("DELETE FROM memory_capture_spool WHERE id = ?").run(id);
}

export function dbSetMemoryThreadState(input: {
  threadId: string;
  mode?: MemoryThreadMode;
  cursor?: number;
  nextAttemptAt?: string | null;
  updatedAt: string;
}): void {
  const current = dbGetMemoryThreadState(input.threadId);
  getSqlite()
    .prepare(
      `INSERT INTO memory_thread_state (thread_id, mode, last_item_position, next_attempt_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         mode = excluded.mode,
         last_item_position = excluded.last_item_position,
         next_attempt_at = excluded.next_attempt_at,
         updated_at = excluded.updated_at`,
    )
    .run(
      input.threadId,
      input.mode ?? current.mode,
      input.cursor ?? current.cursor,
      input.nextAttemptAt === undefined ? current.nextAttemptAt : input.nextAttemptAt,
      input.updatedAt,
    );
}

export function dbSetMemoryMeta(key: string, value: string): void {
  getSqlite()
    .prepare(
      `INSERT INTO memory_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(key, value);
}

export function dbStartMemoryCapture(now: string): void {
  const sqlite = getSqlite();
  sqlite
    .transaction(() => {
      sqlite
        .prepare(
          `INSERT INTO memory_thread_state (thread_id, mode, last_item_position, updated_at)
       SELECT thread_id, 'learn', MAX(position), ? FROM thread_runtime_items
       WHERE parent_item_id IS NULL AND type IN ('user_message', 'assistant_message')
       GROUP BY thread_id
       ON CONFLICT(thread_id) DO UPDATE SET
         last_item_position = MAX(last_item_position, excluded.last_item_position),
         next_attempt_at = NULL,
         updated_at = excluded.updated_at`,
        )
        .run(now);
      dbSetMemoryMeta("captureCutoffAt", now);
    })
    .immediate();
}

export interface MemoryDreamRun {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  report: string;
  undo: string | null;
  undone: boolean;
}

export function dbInsertMemoryDreamRun(run: MemoryDreamRun): void {
  getSqlite()
    .prepare(
      `INSERT INTO memory_dream_runs (id, scope_key, started_at, finished_at, report_json, undo_json, undone)
       VALUES (?, 'all', ?, ?, ?, ?, ?)`,
    )
    .run(run.id, run.startedAt, run.finishedAt, run.report, run.undo, run.undone ? 1 : 0);
}

export function dbMarkMemoryDreamUndone(id: string): void {
  getSqlite().prepare("UPDATE memory_dream_runs SET undone = 1 WHERE id = ?").run(id);
}

export function dbUpsertMemorySuggestion(suggestion: MemorySkillSuggestion): void {
  getSqlite()
    .prepare(
      `INSERT INTO memory_skill_suggestions (
         id, project_id, name, description, body, scope, availability, why, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         body = excluded.body,
         scope = excluded.scope,
         availability = excluded.availability,
         status = excluded.status,
         updated_at = excluded.updated_at`,
    )
    .run(
      suggestion.id,
      suggestion.projectId,
      suggestion.name,
      suggestion.description,
      suggestion.body,
      suggestion.scope,
      suggestion.availability,
      suggestion.why,
      suggestion.status,
      suggestion.createdAt,
      suggestion.updatedAt,
    );
}

export function dbMemoryMeta(key: string): string | null {
  const row = getSqlite().prepare("SELECT value FROM memory_meta WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}
