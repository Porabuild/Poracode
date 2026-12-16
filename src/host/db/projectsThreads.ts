import type { ActivityThread } from "./activity";
import { z } from "zod";
import { threadSchema } from "@/shared/contracts/thread";
import type { Project, ProjectLocation, Thread } from "@/shared/contracts";
import { projectIdentityKey } from "@/shared/projectIdentity";
import { getAsyncDatabaseWrites } from "./asyncWrites";
import {
  attachCachedProjectIconFromMemory,
  attachCachedProjectIconsFromMemory,
} from "@/host/projectIcons/projectIconCache";
import { notifyProjectThreadDataChanged } from "./projectThreadChanges";

// ── Public query functions (called from IPC handlers) ───────────────

function activity() {
  const writer = getAsyncDatabaseWrites();
  if (!writer?.required || !writer.activity) throw new Error("Native activity unavailable.");
  return writer.activity;
}

export function dbGetProjects(): Project[] {
  return attachCachedProjectIconsFromMemory(activity().projects());
}

export function dbGetProject(id: string): Project | null {
  const project = activity().project(id);
  return project ? attachCachedProjectIconFromMemory(project) : null;
}
export function dbFindProjectByLocation(
  location: ProjectLocation,
  platform: NodeJS.Platform = process.platform,
): Project | null {
  const options = { caseInsensitivePosix: platform === "darwin" };
  const key = projectIdentityKey({ location }, options);
  return dbGetProjects().find((project) => projectIdentityKey(project, options) === key) ?? null;
}

export function dbGetThreads(_view: "activity"): ActivityThread[] {
  return activity().threads();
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
export function dbGetThread(threadId: string, _view: "activity"): ActivityThread | null {
  return activity().thread(threadId);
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
