import type { Project, ProjectLocation, Thread } from "@/shared/contracts";
import { projectIdentityKey } from "@/shared/projectIdentity";
import { normalizeProviderRuntimeSelection } from "@/shared/providerRuntimeSelection";
import {
  attachCachedProjectIcon,
  attachCachedProjectIcons,
  readProjectIconCacheEntries,
} from "@/host/projectIcons/projectIconCache";
import { getSqlite } from "./connection";
import { dbAssertNoRunningCheckpointRevert } from "./checkpointRevertOperations";
import { forgetMainCreatedThread, noteMainCreatedThread } from "./mainCreatedThreads";
import { notifyProjectThreadDataChanged } from "./projectThreadChanges";
import { notifyMemoryThreadDeleting } from "./memoryDeleteHook";
import { notifyThreadsDeleted } from "./deletedThreadNotifications";
import type { CatalogIntentCommittedSignal } from "./catalogIntents";
import {
  projectMutableRow,
  rowToProject,
  rowToThread,
  type ProjectRow,
  type ThreadRow,
} from "./rowMappers";
import { dbDiscardThreadRuntimeWrites } from "./runtimeItems";
import { forgetRuntimeThreadDurableGap } from "./runtimePersistenceRuntime";
import {
  assertSelectionDataReplaceable,
  assertStoredProjectDraftReplaceable,
} from "./persistedSelectionData";
import {
  prepareProjectUpsertStatement,
  prepareThreadUpsertStatement,
  runProjectUpsert,
  runThreadUpsert,
} from "./upsertStatements";

// ── Public query functions (called from IPC handlers) ───────────────

// Full legacy lists retain insertion order for tied slots, even with catalog indexes.
export function dbGetProjects(): Project[] {
  const sqlite = getSqlite();
  const rows = sqlite
    .prepare("SELECT * FROM projects ORDER BY sort_order ASC, rowid ASC")
    .all() as ProjectRow[];
  return attachCachedProjectIcons(rows.map(rowToProject), sqlite);
}

export function dbGetProject(projectId: string): Project | null {
  const sqlite = getSqlite();
  const row = sqlite.prepare("SELECT * FROM projects WHERE id = ?").get(projectId) as
    | ProjectRow
    | undefined;
  return row
    ? attachCachedProjectIcon(rowToProject(row), readProjectIconCacheEntries(sqlite))
    : null;
}

/**
 * Locate one canonical project without hydrating the full catalog. The narrow
 * SQLite projection is streamed, so a bounded registration result retains no
 * unrelated project settings or rows. Path normalization stays shared with
 * client-side duplicate repair (including Windows separators and WSL distro).
 */
export function dbFindProjectByLocation(
  location: ProjectLocation,
  platform: NodeJS.Platform = process.platform,
): Project | null {
  const identityOptions = { caseInsensitivePosix: platform === "darwin" };
  const identity = projectIdentityKey({ location }, identityOptions);
  const rows = getSqlite()
    .prepare(
      "SELECT id, location_kind, location_path, location_distro, location_linux_path, location_unc_path FROM projects WHERE location_kind = ?",
    )
    .iterate(location.kind) as Iterable<
    Pick<
      ProjectRow,
      | "id"
      | "location_kind"
      | "location_path"
      | "location_distro"
      | "location_linux_path"
      | "location_unc_path"
    >
  >;
  for (const row of rows) {
    const candidateLocation: ProjectLocation =
      row.location_kind === "wsl"
        ? {
            kind: "wsl",
            distro: row.location_distro!,
            linuxPath: row.location_linux_path!,
            uncPath: row.location_unc_path!,
          }
        : row.location_kind === "windows"
          ? { kind: "windows", path: row.location_path! }
          : { kind: "posix", path: row.location_path! };
    if (
      projectIdentityKey({ id: row.id, location: candidateLocation }, identityOptions) === identity
    ) {
      return dbGetProject(row.id);
    }
  }
  return null;
}

export function dbGetThreads(): Thread[] {
  const rows = getSqlite()
    .prepare("SELECT * FROM threads ORDER BY sort_order ASC, rowid ASC")
    .all() as ThreadRow[];
  return rows.map(rowToThread);
}

/** The only project fields the desktop tray menu reads. */
export type TrayProjectProjection = Pick<Project, "id" | "name">;
/** The only thread fields the desktop tray menu reads. */
export type TrayThreadProjection = Pick<
  Thread,
  "id" | "projectId" | "title" | "status" | "updatedAt" | "archived" | "done" | "worktreeBranch"
>;

export interface DbTraySnapshot {
  projects: TrayProjectProjection[];
  threads: TrayThreadProjection[];
}

/**
 * M2: one bounded projection for the desktop tray. `dbGetProjects` +
 * `dbGetThreads` hydrate every column and settings blob on every database
 * notification; the menu only reads two project fields and eight thread
 * fields, so the tray refresh asks for exactly those.
 */
export function dbGetTraySnapshot(): DbTraySnapshot {
  const sqlite = getSqlite();
  const projects = sqlite
    .prepare("SELECT id, name FROM projects ORDER BY sort_order ASC, rowid ASC")
    .all() as Array<Pick<ProjectRow, "id" | "name">>;
  const threads = sqlite
    .prepare(
      `SELECT id, project_id, title, status, updated_at, archived, done, worktree_branch
       FROM threads ORDER BY sort_order ASC, rowid ASC`,
    )
    .all() as Array<
    Pick<
      ThreadRow,
      | "id"
      | "project_id"
      | "title"
      | "status"
      | "updated_at"
      | "archived"
      | "done"
      | "worktree_branch"
    >
  >;
  return {
    projects: projects.map((row) => ({ id: row.id, name: row.name })),
    threads: threads.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      title: row.title,
      status: row.status as Thread["status"],
      updatedAt: row.updated_at,
      archived: row.archived === 1,
      done: row.done === 1,
      ...(row.worktree_branch ? { worktreeBranch: row.worktree_branch } : {}),
    })),
  };
}

/**
 * B6: the rank `sortOrderForThread(dbGetThreads(), id)` would compute, without
 * decoding every thread row. Kept as a rank (not the stored `sort_order`
 * value) so status persistence keeps writing the same number it always has.
 */
export function dbGetThreadSortOrder(threadId: string): number {
  const row = getSqlite()
    .prepare(
      `SELECT (
         SELECT COUNT(*) FROM threads o
         WHERE o.sort_order < t.sort_order
            OR (o.sort_order = t.sort_order AND o.rowid < t.rowid)
       ) AS rank
       FROM threads t WHERE t.id = ?`,
    )
    .get(threadId) as { rank: number } | undefined;
  return row === undefined ? -Date.now() : row.rank;
}

/** Id-only live-thread read for ownership checks (never full row hydration). */
export function dbListThreadIds(): string[] {
  return (getSqlite().prepare("SELECT id FROM threads").all() as { id: string }[]).map(
    (row) => row.id,
  );
}

/**
 * Versioned opaque cursor for {@link dbGetThreadsPage}: `tp1.` + base64url of
 * the last returned row's `(sort_order, id)` key. The prefix lets a future
 * cursor shape refuse old cursors instead of mispaging.
 */
const THREAD_PAGE_CURSOR_PREFIX = "tp1.";

export interface DbThreadPageCursor {
  sortOrder: number;
  id: string;
}

export function encodeDbThreadPageCursor(cursor: DbThreadPageCursor): string {
  return `${THREAD_PAGE_CURSOR_PREFIX}${Buffer.from(
    JSON.stringify({ s: cursor.sortOrder, i: cursor.id }),
    "utf8",
  ).toString("base64url")}`;
}

export function decodeDbThreadPageCursor(cursor: string): DbThreadPageCursor {
  if (!cursor.startsWith(THREAD_PAGE_CURSOR_PREFIX)) {
    throw new Error(`Malformed thread page cursor.`);
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(
      Buffer.from(cursor.slice(THREAD_PAGE_CURSOR_PREFIX.length), "base64url").toString("utf8"),
    ) as unknown;
  } catch {
    throw new Error("Malformed thread page cursor.");
  }
  if (
    typeof decoded !== "object" ||
    decoded === null ||
    !("s" in decoded) ||
    !("i" in decoded) ||
    typeof (decoded as { s: unknown }).s !== "number" ||
    !Number.isSafeInteger((decoded as { s: unknown }).s) ||
    typeof (decoded as { i: unknown }).i !== "string" ||
    (decoded as { i: string }).i.length === 0
  ) {
    throw new Error("Malformed thread page cursor.");
  }
  return {
    sortOrder: (decoded as { s: number }).s,
    id: (decoded as { i: string }).i,
  };
}

export interface DbThreadListPage {
  threads: Thread[];
  /** Present when higher sort_order rows remain; null at the end of the list. */
  nextCursor: string | null;
}

/**
 * The exact row order of {@link dbGetThreadsPage}. Exported so the legacy
 * bulk-read charge measures the same page window the list reader materializes
 * instead of carrying a second pagination plan.
 */
export const THREAD_PAGE_ORDER_SQL = "sort_order ASC, id ASC";

export interface DbThreadListPageQuery {
  /** Page size; callers keep one page's reply inside the 64 KiB wire bound. */
  limit: number;
  /** Continuation cursor from the previous page's `nextCursor`. */
  cursor?: string;
  /** Project-scoped read; absent means every project. */
  projectId?: string;
}

/**
 * Bounded, project-scoped, cursor-paginated counterpart of `dbGetThreads`
 * (Gate 4 hazard #3): the full-list read has no filter and every client
 * attach transferred the whole list, so consumers page instead. Ordering is
 * `(sort_order ASC, id ASC)` — the id tiebreaker makes the cursor stable, and
 * the SQL never materializes rows past the page.
 */
export function dbGetThreadsPage(query: DbThreadListPageQuery): DbThreadListPage {
  if (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > 200) {
    throw new Error("Thread page limit must be an integer between 1 and 200.");
  }
  const conditions: string[] = [];
  const params: (string | number)[] = [];
  if (query.cursor !== undefined) {
    const cursor = decodeDbThreadPageCursor(query.cursor);
    conditions.push("(sort_order > ? OR (sort_order = ? AND id > ?))");
    params.push(cursor.sortOrder, cursor.sortOrder, cursor.id);
  }
  if (query.projectId !== undefined) {
    conditions.push("project_id = ?");
    params.push(query.projectId);
  }
  const whereSql = conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
  // One extra row distinguishes "page full, more remain" from "page full, list
  // exactly exhausted", so the final page reports a null cursor instead of
  // sending the client to fetch a degenerate empty page.
  const rows = getSqlite()
    .prepare(`SELECT * FROM threads${whereSql} ORDER BY ${THREAD_PAGE_ORDER_SQL} LIMIT ?`)
    .all(...params, query.limit + 1) as ThreadRow[];
  const hasMore = rows.length > query.limit;
  const threads = rows.slice(0, query.limit).map(rowToThread);
  const lastRow = threads.length > 0 ? rows[threads.length - 1] : undefined;
  return {
    threads,
    nextCursor:
      hasMore && lastRow !== undefined
        ? encodeDbThreadPageCursor({
            sortOrder: lastRow.sort_order,
            id: lastRow.id,
          })
        : null,
  };
}

export function dbGetThread(threadId: string): Thread | null {
  const row = getSqlite().prepare("SELECT * FROM threads WHERE id = ?").get(threadId) as
    | ThreadRow
    | undefined;
  return row ? rowToThread(row) : null;
}

export function dbGetState(key: string): string | null {
  const row = getSqlite().prepare("SELECT value FROM app_state WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function dbSetState(key: string, value: string): void {
  getSqlite()
    .prepare(
      "INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run(key, value);
}

export function dbUpsertProject(project: Project, sortOrder: number): void {
  const sqlite = getSqlite();
  runProjectUpsert(prepareProjectUpsertStatement(sqlite), project, sortOrder);
  notifyProjectThreadDataChanged();
}

export function dbUpdateProject(project: Project): void {
  const sqlite = getSqlite();
  sqlite
    .transaction(() => {
      assertStoredProjectDraftReplaceable(sqlite, project.id);
      assertSelectionDataReplaceable(project.lastDraftConfig);
      sqlite
        .prepare(
          `UPDATE projects SET
         name = @name,
         icon = @icon,
         location_kind = @locationKind,
         location_path = @locationPath,
         location_distro = @locationDistro,
         location_linux_path = @locationLinuxPath,
         location_unc_path = @locationUncPath,
         last_draft_config = @lastDraftConfig,
         scripts = @scripts,
         search_settings = @searchSettings,
         worktree_location = @worktreeLocation,
         mcp_servers = @mcpServers,
         gh_account = @ghAccount,
         worktree_base_branch = @worktreeBaseBranch,
         pinned_branches = @pinnedBranches,
         plugin_overrides = @pluginOverrides,
         workspace_id = @workspaceId,
         disabled = @disabled
       WHERE id = @id`,
        )
        .run({ id: project.id, ...projectMutableRow(project) });
    })
    .immediate();
  notifyProjectThreadDataChanged();
}

export function dbUpsertThread(
  thread: Thread,
  sortOrder: number,
  onCatalogCommitted?: CatalogIntentCommittedSignal,
  /**
   * Host-owned cut-off marker, committed with the row so a crash cannot keep
   * one without the other. Absent leaves the stored marker alone.
   */
  interruptedTurn?: Thread["interruptedTurn"] | "stopped" | null,
): void {
  writeThread(thread, sortOrder, onCatalogCommitted, interruptedTurn, false);
}

/** Entry point for the legacy renderer database RPC. */
export function dbUpsertReplicaThread(thread: Thread, sortOrder: number): void {
  writeThread(thread, sortOrder, undefined, undefined, true);
}

function writeThread(
  thread: Thread,
  sortOrder: number,
  onCatalogCommitted: CatalogIntentCommittedSignal | undefined,
  interruptedTurn: Thread["interruptedTurn"] | "stopped" | null | undefined,
  replica: boolean,
): void {
  const sqlite = getSqlite();
  sqlite
    .transaction(() => {
      // A row main inserts on its own is invisible to the renderer's store until the
      // forwarded command reaches it, so shield it from `dbSyncAll`'s delete pass
      // (see mainCreatedThreads). Keep the row and ownership marker atomic across
      // the desktop/backend-host database connections.
      const isNewRow =
        sqlite.prepare("SELECT 1 FROM threads WHERE id = ?").get(thread.id) === undefined;
      const options = {
        writeThreadStatusSource: !replica,
        writeErrorMessage: !replica,
        ...(replica ? { runtimeOwner: "replica" as const } : {}),
      };
      runThreadUpsert(prepareThreadUpsertStatement(sqlite, options), thread, sortOrder, options);
      if (isNewRow) noteMainCreatedThread(thread.id);
      if (interruptedTurn !== undefined) {
        updateThreadInterruptedTurn(sqlite, thread.id, interruptedTurn);
      }
    })
    .immediate();
  onCatalogCommitted?.();
  notifyProjectThreadDataChanged();
}

/** Only the host's provider switch may replace a saved owner, including a retired one. */
export function dbRetargetThread(
  threadId: string,
  update: (current: Thread) => Thread | undefined,
): Thread | undefined {
  const sqlite = getSqlite();
  const changed = sqlite
    .transaction(() => {
      const row = sqlite.prepare("SELECT * FROM threads WHERE id = ?").get(threadId) as
        | ThreadRow
        | undefined;
      if (!row) return undefined;
      const replacement = update(rowToThread(row));
      if (!replacement) return undefined;
      const thread = normalizeProviderRuntimeSelection(replacement);
      const options = {
        runtimeOwner: "retarget",
        writeThreadStatusSource: true,
        writeErrorMessage: true,
      } as const;
      runThreadUpsert(
        prepareThreadUpsertStatement(sqlite, options),
        thread,
        row.sort_order,
        options,
      );
      updateThreadInterruptedTurn(sqlite, threadId, null);
      return thread;
    })
    .immediate();
  if (changed) notifyProjectThreadDataChanged();
  return changed;
}

/**
 * Host-side durable PR-merge settle: mark threads done without touching their
 * sidebar sort order, live status, or ownership markers (unlike
 * `dbUpsertThread`, which rewrites the whole row). Only rows not already done
 * flip, so an explicit un-done by the user is never reversed by a late event.
 */
export function dbSetThreadsDone(threadIds: readonly string[], doneAt: string): number {
  if (threadIds.length === 0) return 0;
  const result = getSqlite()
    .prepare(
      `UPDATE threads
       SET done = 1, done_at = ?, starred = 0, updated_at = ?
       WHERE done = 0 AND id IN (${threadIds.map(() => "?").join(", ")})`,
    )
    .run(doneAt, doneAt, ...threadIds);
  if (result.changes > 0) notifyProjectThreadDataChanged();
  return result.changes;
}

/** Monotonically advance `updated_at` on host-side user activity without rewriting other columns. */
export function dbTouchThreadUpdatedAt(threadId: string, updatedAt: string): boolean {
  const result = getSqlite()
    .prepare("UPDATE threads SET updated_at = ? WHERE id = ? AND updated_at < ?")
    .run(updatedAt, threadId, updatedAt);
  if (result.changes > 0) {
    notifyProjectThreadDataChanged();
    return true;
  }
  return false;
}

/** Assign a checkout without rewriting status, runtime identity or catalog order. */
export function dbAssignMainThreadWorktree(input: {
  threadId: string;
  projectId: string;
  worktreePath: string;
  worktreeBranch?: string;
}): boolean {
  const result = getSqlite()
    .prepare(
      `UPDATE threads SET worktree_path = ?, worktree_branch = ?, updated_at = ?
       WHERE id = ? AND project_id = ? AND archived = 0
         AND (worktree_path IS NULL OR worktree_path = '')`,
    )
    .run(
      input.worktreePath,
      input.worktreeBranch ?? null,
      new Date().toISOString(),
      input.threadId,
      input.projectId,
    );
  if (result.changes > 0) {
    try {
      notifyProjectThreadDataChanged();
    } catch (error) {
      console.warn("[db] thread worktree assignment committed but notification failed:", error);
    }
  }
  return result.changes > 0;
}

/** Compute against the current row; never replace runtime/configuration or catalog order. */
export function dbUpdateThreadMetadata(
  threadId: string,
  update: (thread: Thread) => Thread,
): Thread | null {
  const sqlite = getSqlite();
  const result = sqlite
    .transaction(() => {
      const current = dbGetThread(threadId);
      if (!current) return null;
      const next = update(current);
      sqlite
        .prepare(
          `UPDATE threads SET title = ?, done = ?, done_at = ?, starred = ?,
      archived = ?, archived_at = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          next.title,
          next.done ? 1 : 0,
          next.doneAt ?? null,
          next.starred ? 1 : 0,
          next.archived ? 1 : 0,
          next.archivedAt ?? null,
          next.updatedAt,
          threadId,
        );
      return next;
    })
    .immediate();
  if (result) notifyProjectThreadDataChanged();
  return result;
}

/**
 * Assign a thread to a sidebar group without touching its sort order (unlike
 * `dbUpsertThread`, which requires one). Fallback for orchestrator grouping
 * when no renderer window is up to own the metadata write.
 */
export function dbSetThreadGroup(threadId: string, groupId: string, groupName: string): void {
  getSqlite()
    .prepare("UPDATE threads SET group_id = ?, group_name = ? WHERE id = ?")
    .run(groupId, groupName, threadId);
  notifyProjectThreadDataChanged();
}

export const EXECUTION_CUSTODY_ERROR =
  "Execution custody is unresolved. Retirement is not confirmed and recovery is blocked.";

/**
 * Persisted live statuses are stale after a supervisor restart unless execution
 * custody remains unresolved for that thread.
 * DB-level counterpart of the renderer's `markThreadsInactiveOnLaunch`; the
 * headless server calls it at startup since it has no renderer to self-heal.
 * A turn that was still running is remembered as cut off by the restart, so
 * the user can resume it instead of typing "continue".
 */
export function dbMarkLiveThreadsInactive(
  pendingStopThreadIds: readonly string[] = [],
  custodyBlockedThreadIds: readonly string[] = [],
  onlyThreadIds?: readonly string[],
  admittedStates: readonly Pick<
    Thread,
    "id" | "agentKind" | "status" | "canResumeWithConfig"
  >[] = [],
): void {
  const sqlite = getSqlite();
  sqlite
    .transaction(() => {
      const applyAdmitted = sqlite.prepare(
        `UPDATE threads SET status = ?, can_resume_with_config = ?,
         active_turn_started_at = CASE
           WHEN ? IN ('launching', 'working', 'needs_approval', 'needs_reply')
             THEN active_turn_started_at ELSE NULL END
         WHERE id = ? AND agent_kind = ?`,
      );
      for (const state of admittedStates)
        applyAdmitted.run(
          state.status,
          state.canResumeWithConfig ? 1 : 0,
          state.status,
          state.id,
          state.agentKind,
        );
      sqlite
        .prepare(
          `UPDATE threads
       SET status = 'inactive', attention = 'none', active_turn_started_at = NULL,
           error_message = CASE WHEN error_message = ? THEN NULL ELSE error_message END,
           interrupted_turn = CASE
             WHEN interrupted_turn = 'stopped'
               OR id IN (SELECT value FROM json_each(?)) THEN NULL
             WHEN status IN ('launching', 'working', 'needs_approval', 'needs_reply')
               THEN 'restart'
             WHEN status = 'error' AND error_message = ? AND active_turn_started_at IS NOT NULL
               THEN 'restart'
             ELSE interrupted_turn
           END
       WHERE (status NOT IN ('inactive', 'error') OR (status = 'error' AND error_message = ?))
         AND id NOT IN (SELECT value FROM json_each(?))
         AND (? IS NULL OR id IN (SELECT value FROM json_each(?)))`,
        )
        .run(
          EXECUTION_CUSTODY_ERROR,
          JSON.stringify(pendingStopThreadIds),
          EXECUTION_CUSTODY_ERROR,
          EXECUTION_CUSTODY_ERROR,
          JSON.stringify(custodyBlockedThreadIds),
          onlyThreadIds === undefined ? null : JSON.stringify(onlyThreadIds),
          onlyThreadIds === undefined ? null : JSON.stringify(onlyThreadIds),
        );
      if (custodyBlockedThreadIds.length > 0) {
        sqlite
          .prepare(
            `UPDATE threads SET status = 'error', attention = 'error', error_message = ?,
         interrupted_turn = CASE
           WHEN interrupted_turn = 'stopped' OR id IN (SELECT value FROM json_each(?))
             THEN 'stopped'
           WHEN status IN ('launching', 'working', 'needs_approval', 'needs_reply')
             THEN 'restart'
           ELSE interrupted_turn END
         WHERE id IN (SELECT value FROM json_each(?))`,
          )
          .run(
            EXECUTION_CUSTODY_ERROR,
            JSON.stringify(pendingStopThreadIds),
            JSON.stringify(custodyBlockedThreadIds),
          );
      }
    })
    .immediate();
  notifyProjectThreadDataChanged();
}

function updateThreadInterruptedTurn(
  sqlite: ReturnType<typeof getSqlite>,
  threadId: string,
  value: Thread["interruptedTurn"] | "stopped" | null,
): boolean {
  const result = sqlite
    .prepare("UPDATE threads SET interrupted_turn = ? WHERE id = ? AND interrupted_turn IS NOT ?")
    .run(value ?? null, threadId, value ?? null);
  return result.changes > 0;
}

export function dbDeleteThread(threadId: string): void {
  // A running compound checkpoint revert holds the per-thread mutation lock
  // and its journal row is that claim's durable form: deleting mid-revert
  // would let the revert's file-restore phase run into a deleted project, so
  // the delete refuses loudly until the operation settles.
  dbAssertNoRunningCheckpointRevert([threadId]);
  notifyMemoryThreadDeleting(threadId);
  getSqlite().prepare("DELETE FROM threads WHERE id = ?").run(threadId);
  // The single-statement delete has committed; announce it so the composition's
  // reclaimer can retire the thread's attachment directory. A later bookkeeping
  // failure must not suppress the notification.
  notifyThreadsDeleted([threadId]);
  dbDiscardThreadRuntimeWrites(threadId);
  // The delete cascades the durable gap/touch rows; drop the in-memory
  // contamination, touch decision, and pending obligation too so a reused
  // thread id cannot inherit stale evidence.
  forgetRuntimeThreadDurableGap(threadId);
  forgetMainCreatedThread(threadId);
  notifyProjectThreadDataChanged();
}

export function dbDeleteProject(projectId: string): void {
  const sqlite = getSqlite();
  const threadIds = (
    sqlite.prepare("SELECT id FROM threads WHERE project_id = ?").all(projectId) as {
      id: string;
    }[]
  ).map((row) => row.id);
  // Same custody rule as dbDeleteProject's per-thread counterpart: any thread
  // of the project with a running revert blocks the whole project deletion.
  dbAssertNoRunningCheckpointRevert(threadIds);
  for (const threadId of threadIds) notifyMemoryThreadDeleting(threadId);
  // Notes are not foreign-key cascaded. A failure in either deletion must
  // retain the rows backing pending canonical events until a successful retry.
  sqlite.transaction(() => {
    sqlite.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
    sqlite.prepare("DELETE FROM project_notes WHERE project_id = ?").run(projectId);
  })();
  // The transaction (including the cascaded thread rows) has committed.
  notifyThreadsDeleted(threadIds);
  for (const threadId of threadIds) {
    dbDiscardThreadRuntimeWrites(threadId);
    forgetRuntimeThreadDurableGap(threadId);
  }
  notifyProjectThreadDataChanged();
}
