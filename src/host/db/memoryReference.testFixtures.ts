import type {
  MemoryCategory,
  MemoryEntry,
  MemoryPolarity,
  MemoryScope,
  MemoryThreadMode,
} from "@/shared/memory";
import { getSqlite } from "@/host/db/profileConnection";
interface EntryRow {
  id: string;
  scope: MemoryScope;
  project_id: string | null;
  repo_key: string | null;
  category: MemoryCategory;
  summary: string;
  body: string;
  confidence: number;
  polarity: MemoryPolarity;
  quote: string | null;
  locked_by_user: number;
  pinned: number;
  archived: number;
  usage_count: number;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
  source: MemoryEntry["source"];
}

function mapEntry(row: EntryRow): MemoryEntry {
  return {
    id: row.id,
    scope: row.scope,
    projectId: row.project_id,
    repoKey: row.repo_key ?? null,
    category: row.category,
    summary: row.summary,
    body: row.body,
    confidence: row.confidence,
    polarity: row.polarity,
    quote: row.quote,
    lockedByUser: row.locked_by_user === 1,
    pinned: row.pinned === 1,
    archived: row.archived === 1,
    usageCount: row.usage_count,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    source: row.source,
  };
}

export function dbGetMemoryEntry(id: string): MemoryEntry | undefined {
  const row = getSqlite().prepare("SELECT * FROM memory_entries WHERE id = ?").get(id) as
    | EntryRow
    | undefined;
  return row ? mapEntry(row) : undefined;
}

export interface MemoryCandidateRow {
  id: string;
  threadId: string | null;
  projectId: string | null;
  scope: MemoryScope;
  category: MemoryCategory;
  statement: string;
  quote: string | null;
  polarity: MemoryPolarity;
  confidence: number;
  explicit: boolean;
  status: string;
  createdAt: string;
}

export function dbGetMemoryThreadState(threadId: string): {
  mode: MemoryThreadMode;
  cursor: number;
  nextAttemptAt: string | null;
} {
  const row = getSqlite()
    .prepare(
      "SELECT mode, last_item_position, next_attempt_at FROM memory_thread_state WHERE thread_id = ?",
    )
    .get(threadId) as
    | { mode: MemoryThreadMode; last_item_position: number; next_attempt_at: string | null }
    | undefined;
  return row
    ? { mode: row.mode, cursor: row.last_item_position, nextAttemptAt: row.next_attempt_at }
    : { mode: "learn", cursor: -1, nextAttemptAt: null };
}
