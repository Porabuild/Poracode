import type Database from "better-sqlite3";
import type { Project, Thread } from "@/shared/contracts";
import { rowToProject, type ProjectRow } from "./rowMappers";
import { getSqlite } from "./connection";
import { bindActivityFixture } from "./activity";
import { rowToThread, type ThreadRow } from "./rowMappers";

export function attachActivityFixture(sqlite: Database.Database) {
  bindActivityFixture(sqlite, {
    project: dbGetProject,
    projects: dbGetProjects,
    thread: dbGetThread,
    threads: dbGetThreads,
    fullThreads: dbGetThreads,
    ids: dbListThreadIds,
  });
}
// Full legacy lists retain insertion order for tied slots, even with catalog indexes.
export function dbGetProjects(): Project[] {
  const rows = getSqlite()
    .prepare("SELECT * FROM projects ORDER BY sort_order ASC, rowid ASC")
    .all() as ProjectRow[];
  return rows.map(rowToProject);
}

export function dbGetProject(projectId: string): Project | null {
  const row = getSqlite().prepare("SELECT * FROM projects WHERE id = ?").get(projectId) as
    | ProjectRow
    | undefined;
  return row ? rowToProject(row) : null;
}

export function dbGetThread(threadId: string): Thread | null {
  const row = getSqlite().prepare("SELECT * FROM threads WHERE id = ?").get(threadId) as
    | ThreadRow
    | undefined;
  return row ? rowToThread(row) : null;
}

/** Id-only live-thread read for ownership checks (never full row hydration). */
function dbListThreadIds(): string[] {
  return (getSqlite().prepare("SELECT id FROM threads").all() as { id: string }[]).map(
    (row) => row.id,
  );
}

export function dbGetThreads() {
  const rows = getSqlite()
    .prepare("SELECT * FROM threads ORDER BY sort_order ASC, rowid ASC")
    .all() as ThreadRow[];
  return rows.map(rowToThread);
}
