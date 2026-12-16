import { requireActivityFixture, type ActivityThread } from "./activity";
import { z } from "zod";
import { threadSchema } from "@/shared/contracts/thread";
import type { Project, ProjectLocation, Thread } from "@/shared/contracts";
import { projectIdentityKey } from "@/shared/projectIdentity";
import { getSqlite } from "./connection";
import { getAsyncDatabaseWrites } from "./asyncWrites";
import {
  attachCachedProjectIcon,
  attachCachedProjectIcons,
  readProjectIconCacheEntries,
} from "@/host/projectIcons/projectIconCacheRead";
import { notifyProjectThreadDataChanged } from "./projectThreadChanges";
import { rowToThread, type ProjectRow, type ThreadRow } from "./rowMappers";

// ── Public query functions (called from IPC handlers) ───────────────

function activity() {
  const writer = getAsyncDatabaseWrites();
  if (writer?.required) {
    if (!writer.activity) throw new Error("Native activity unavailable.");
    return writer.activity;
  }
  return requireActivityFixture(getSqlite());
}

export function dbGetProjects(): Project[] {
  return attachCachedProjectIcons(activity().projects(), getSqlite());
}
export function dbGetProject(id: string): Project | null {
  const project = activity().project(id);
  return project
    ? attachCachedProjectIcon(project, readProjectIconCacheEntries(getSqlite()))
    : null;
}
export function dbFindProjectByLocation(
  location: ProjectLocation,
  platform: NodeJS.Platform = process.platform,
): Project | null {
  const options = { caseInsensitivePosix: platform === "darwin" };
  const key = projectIdentityKey({ location }, options);
  return dbGetProjects().find((project) => projectIdentityKey(project, options) === key) ?? null;
}

export function dbGetThreads(view: "activity"): ActivityThread[];
export function dbGetThreads(): Thread[];
export function dbGetThreads(view?: "activity"): ActivityThread[] {
  if (view) return activity().threads();
  return requireActivityFixture(getSqlite()).fullThreads();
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

export function dbListThreadIds(): string[] {
  return activity().ids();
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

export function dbGetThread(threadId: string, view: "activity"): ActivityThread | null;
export function dbGetThread(threadId: string): Thread | null;
export function dbGetThread(threadId: string, view?: "activity"): ActivityThread | null {
  if (view) return activity().thread(threadId);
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

export const EXECUTION_CUSTODY_ERROR =
  "Execution custody is unresolved. Retirement is not confirmed and recovery is blocked.";

/** The managed host is the only writer allowed to reconcile a supervisor
 * generation. A lost owner or refusal must prevent the next launch. */
export async function dbRecoverLiveThreads(
  pendingStopThreadIds: readonly string[] = [],
  custodyBlockedThreadIds: readonly string[] = [],
  onlyThreadIds?: readonly string[],
  admittedStates: readonly Pick<
    Thread,
    "id" | "agentKind" | "status" | "canResumeWithConfig"
  >[] = [],
): Promise<void> {
  const writer = getAsyncDatabaseWrites();
  if (!writer?.required) throw new Error("Recovery requires the managed native writer.");
  await writer.executeOp("mark_live_threads_inactive", {
    pendingStopThreadIds,
    custodyBlockedThreadIds,
    onlyThreadIds,
    admittedStates,
  });
  if (getAsyncDatabaseWrites() !== writer)
    throw new Error("Native writer changed during recovery.");
  notifyProjectThreadDataChanged();
}

const recoveryReceipt = z.strictObject({
  queue: z.array(z.string()),
  updates: z.array(
    threadSchema.pick({
      id: true,
      agentKind: true,
      status: true,
      attention: true,
      canResumeWithConfig: true,
      errorMessage: true,
      updatedAt: true,
      interruptedTurn: true,
    }),
  ),
});

export async function dbProjectRecovery(input: {
  projection: "custody" | "reset";
  blocked: readonly string[];
  scopes?: readonly string[] | null;
  pending: Record<string, unknown>;
}) {
  const writer = getAsyncDatabaseWrites();
  if (!writer?.required) throw new Error("Recovery requires the managed native writer.");
  const receipt = recoveryReceipt.parse(
    await writer.executeOp("mark_live_threads_inactive", input),
  );
  if (getAsyncDatabaseWrites() !== writer)
    throw new Error("Native writer changed during recovery.");
  if (input.projection === "reset" || receipt.updates.length) notifyProjectThreadDataChanged();
  return receipt;
}
