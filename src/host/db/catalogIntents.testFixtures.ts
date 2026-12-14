import { dbGetThread } from "./projectsThreads.testFixtures";
import type { Thread } from "@/shared/contracts/thread";
import type { ProjectDraftConfig } from "@/shared/contracts";
import { pinThreadConfigCrew } from "@/shared/crew";
import {
  reorderCatalogBlockIds,
  reorderCatalogIds,
  type CatalogReorderPlacement,
} from "@/shared/catalogOrder";
import { getSqlite } from "./connection";
import { notifyProjectThreadDataChanged } from "./projectThreadChanges";
import {
  assertSelectionDataReplaceable,
  assertStoredProjectDraftReplaceable,
} from "./persistedSelectionData";

// Independent SQLite reference used only by the shadow parity suite.
import type {
  CatalogIntentCommittedSignal,
  DbProjectReorderOutcome,
  DbThreadReorderOutcome,
} from "./catalogIntents";

export interface CatalogOrderRow {
  readonly id: string;
  readonly sortOrder: number;
}

export interface CatalogThreadOrderRow extends CatalogOrderRow {
  readonly projectId: string;
}

interface SortOrderUpdate {
  readonly id: string;
  readonly sortOrder: number;
}

/** Host's complete project order; no mutable project payload is materialized. */
export function dbReadProjectOrderRows(): CatalogOrderRow[] {
  const rows = getSqlite()
    .prepare("SELECT id, sort_order FROM projects ORDER BY sort_order ASC, id ASC")
    .all() as { id: string; sort_order: number }[];
  return rows.map((row) => ({ id: row.id, sortOrder: row.sort_order }));
}

/** One project's authoritative thread order, in the host's `(sort_order, id)` order. */
export function dbReadThreadOrderRowsByProject(projectId: string): CatalogThreadOrderRow[] {
  const rows = getSqlite()
    .prepare(
      `SELECT id, project_id, sort_order FROM threads
       WHERE project_id = ? ORDER BY sort_order ASC, id ASC`,
    )
    .all(projectId) as { id: string; project_id: string; sort_order: number }[];
  return rows.map((row) => ({
    id: row.id,
    projectId: row.project_id,
    sortOrder: row.sort_order,
  }));
}

function dbReadThreadOrderRowsByIds(threadIds: readonly string[]): CatalogThreadOrderRow[] {
  if (threadIds.length === 0) return [];
  const rows = getSqlite()
    .prepare(
      `SELECT id, project_id, sort_order FROM threads
       WHERE id IN (${threadIds.map(() => "?").join(", ")})`,
    )
    .all(...threadIds) as { id: string; project_id: string; sort_order: number }[];
  return rows.map((row) => ({
    id: row.id,
    projectId: row.project_id,
    sortOrder: row.sort_order,
  }));
}

/** The complete thread order (ids only) for the duplicate-value renumber fallback. */
function dbReadAllThreadOrderRows(): CatalogThreadOrderRow[] {
  const rows = getSqlite()
    .prepare("SELECT id, project_id, sort_order FROM threads ORDER BY sort_order ASC, id ASC")
    .all() as { id: string; project_id: string; sort_order: number }[];
  return rows.map((row) => ({
    id: row.id,
    projectId: row.project_id,
    sortOrder: row.sort_order,
  }));
}

function dbProjectExists(projectId: string): boolean {
  return getSqlite().prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId) !== undefined;
}

/**
 * True when the rows carry strictly increasing ordering keys, so assigning
 * the list's own values to a permuted sequence is deterministic. Duplicate or
 * descending values require the full renumber fallback.
 */
function hasStrictlyIncreasingSortOrder(rows: readonly CatalogOrderRow[]): boolean {
  for (let index = 1; index < rows.length; index += 1) {
    if (rows[index]!.sortOrder <= rows[index - 1]!.sortOrder) return false;
  }
  return true;
}

/**
 * Minimal write plan for a permuted list: each new position keeps the ordering
 * value of the position it now occupies, so only rows whose value actually
 * moves are written and every unrelated row (other projects, unloaded rows)
 * retains its exact spot. Returns null when the current values are not
 * distinct, which the caller resolves with {@link planFullRenumber}.
 */
function planSlotPreservingUpdates(
  rows: readonly CatalogOrderRow[],
  nextIds: readonly string[],
): SortOrderUpdate[] | null {
  if (!hasStrictlyIncreasingSortOrder(rows)) return null;
  const current = new Map(rows.map((row) => [row.id, row.sortOrder]));
  const updates: SortOrderUpdate[] = [];
  nextIds.forEach((id, index) => {
    const slot = rows[index]!.sortOrder;
    if (current.get(id) !== slot) updates.push({ id, sortOrder: slot });
  });
  return updates;
}

/**
 * Deterministic fallback when slot values collide: renumber the complete
 * authoritative sequence to `0..n-1` (moving a project's subsequence into its
 * existing global slots first). Order becomes unambiguous; unrelated rows keep
 * their relative order and every non-order field.
 */
function planFullRenumber(
  rows: readonly CatalogOrderRow[],
  nextIds: readonly string[],
): SortOrderUpdate[] {
  const current = new Map(rows.map((row) => [row.id, row.sortOrder]));
  const updates: SortOrderUpdate[] = [];
  nextIds.forEach((id, index) => {
    if (current.get(id) !== index) updates.push({ id, sortOrder: index });
  });
  return updates;
}

function applySortOrderUpdates(
  table: "projects" | "threads",
  updates: readonly SortOrderUpdate[],
  onCommitted?: CatalogIntentCommittedSignal,
): void {
  if (updates.length === 0) return;
  const sqlite = getSqlite();
  const statement = sqlite.prepare(`UPDATE ${table} SET sort_order = ? WHERE id = ?`);
  sqlite
    .transaction(() => {
      for (const update of updates) statement.run(update.sortOrder, update.id);
    })
    .immediate();
  // The transaction above is the effect: signal before the listener fan-out,
  // which may throw and would otherwise be misreported as a pre-effect failure.
  onCommitted?.();
  notifyProjectThreadDataChanged();
}

/**
 * Relative move of one project over the host's own complete project order.
 * Rows the caller did not name never change position.
 */
export function dbReorderProjectRelative(
  input: {
    readonly projectId: string;
    readonly targetProjectId: string;
    readonly placement: CatalogReorderPlacement;
  },
  onCommitted?: CatalogIntentCommittedSignal,
): DbProjectReorderOutcome {
  const rows = dbReadProjectOrderRows();
  const ids = rows.map((row) => row.id);
  if (!ids.includes(input.projectId)) return { status: "project_missing" };
  if (input.projectId !== input.targetProjectId && !ids.includes(input.targetProjectId)) {
    return { status: "target_missing" };
  }
  const nextIds = reorderCatalogIds(ids, input.projectId, input.targetProjectId, input.placement);
  if (nextIds === ids) return { status: "noop" };
  const updates = planSlotPreservingUpdates(rows, nextIds) ?? planFullRenumber(rows, nextIds);
  if (updates.length === 0) return { status: "noop" };
  applySortOrderUpdates("projects", updates, onCommitted);
  return { status: "applied", changed: updates.length };
}

/**
 * Relative move of a contiguous thread block, project-only by default. The
 * explicit `catalog` scope is reserved for `reorder-flat`: its target may be
 * in another project, but every source still must belong to projectId. The
 * block's order comes from the host's sequence, and the route's path anchor
 * must be the block's first entry.
 * A target inside the block is a no-op, matching the renderer drag semantics.
 */
export function dbReorderThreadBlockRelative(
  input: {
    readonly projectId: string;
    readonly anchorThreadId: string;
    readonly threadIds: readonly string[];
    readonly targetThreadId: string;
    readonly placement: CatalogReorderPlacement;
    readonly scope?: "project" | "catalog";
  },
  onCommitted?: CatalogIntentCommittedSignal,
): DbThreadReorderOutcome {
  if (new Set(input.threadIds).size !== input.threadIds.length) {
    return { status: "block_duplicate" };
  }
  if (input.threadIds[0] !== input.anchorThreadId) return { status: "anchor_mismatch" };
  if (!dbProjectExists(input.projectId)) return { status: "project_missing" };

  const namedIds = [...new Set([...input.threadIds, input.targetThreadId])];
  const namedRows = dbReadThreadOrderRowsByIds(namedIds);
  const rowsById = new Map(namedRows.map((row) => [row.id, row]));
  const missing = namedIds.filter((id) => !rowsById.has(id));
  if (missing.length > 0) return { status: "thread_missing", threadIds: missing };
  const catalogScope = input.scope === "catalog";
  const projectScopedIds = catalogScope ? input.threadIds : namedIds;
  const mismatched = projectScopedIds.filter(
    (id) => rowsById.get(id)!.projectId !== input.projectId,
  );
  if (mismatched.length > 0) return { status: "project_mismatch", threadIds: mismatched };

  const orderRows = catalogScope
    ? dbReadAllThreadOrderRows()
    : dbReadThreadOrderRowsByProject(input.projectId);
  const scopedIds = orderRows.map((row) => row.id);
  const nextIds = reorderCatalogBlockIds(
    scopedIds,
    input.threadIds,
    input.targetThreadId,
    input.placement,
  );
  if (nextIds === scopedIds) return { status: "noop" };

  const slotUpdates = planSlotPreservingUpdates(orderRows, nextIds);
  if (slotUpdates !== null) {
    if (slotUpdates.length === 0) return { status: "noop" };
    applySortOrderUpdates("threads", slotUpdates, onCommitted);
    return { status: "applied", changed: slotUpdates.length };
  }

  // Duplicate keys: put the scoped sequence into its existing global slots
  // before renumbering. Catalog scope already contains every host row.
  const allRows = catalogScope ? orderRows : dbReadAllThreadOrderRows();
  const scopedIdSet = new Set(scopedIds);
  let cursor = 0;
  const nextGlobalIds = allRows.map((row) =>
    scopedIdSet.has(row.id) ? nextIds[cursor++]! : row.id,
  );
  const updates = planFullRenumber(allRows, nextGlobalIds);
  if (updates.length === 0) return { status: "noop" };
  applySortOrderUpdates("threads", updates, onCommitted);
  return { status: "applied", changed: updates.length };
}

/**
 * Single-column nullable project workspace assignment (`null` clears).
 * Returns false when the project row no longer exists; no other column,
 * including `sort_order`, is touched.
 */
export function dbSetProjectWorkspace(
  projectId: string,
  workspaceId: string | null,
  onCommitted?: CatalogIntentCommittedSignal,
): boolean {
  const result = getSqlite()
    .prepare("UPDATE projects SET workspace_id = ? WHERE id = ?")
    .run(workspaceId, projectId);
  if (result.changes === 0) return false;
  onCommitted?.();
  notifyProjectThreadDataChanged();
  return true;
}

/**
 * Single-column nullable thread workspace assignment (`null` clears).
 * Status, session ref, group, sort order, and config are untouched.
 */
export function dbSetThreadWorkspace(
  threadId: string,
  workspaceId: string | null,
  onCommitted?: CatalogIntentCommittedSignal,
): boolean {
  const result = getSqlite()
    .prepare("UPDATE threads SET workspace_id = ? WHERE id = ?")
    .run(workspaceId, threadId);
  if (result.changes === 0) return false;
  onCommitted?.();
  notifyProjectThreadDataChanged();
  return true;
}

/**
 * Single-column project draft-config persistence (`null` clears). The value is
 * already validated against `projectDraftConfigSchema` at the wire boundary.
 */
export function dbSetProjectLastDraftConfig(
  projectId: string,
  lastDraftConfig: ProjectDraftConfig | null,
  onCommitted?: CatalogIntentCommittedSignal,
): boolean {
  const sqlite = getSqlite();
  const result = sqlite
    .transaction(() => {
      assertStoredProjectDraftReplaceable(sqlite, projectId);
      assertSelectionDataReplaceable(lastDraftConfig);
      return sqlite
        .prepare("UPDATE projects SET last_draft_config = ? WHERE id = ?")
        .run(
          lastDraftConfig === null ? null : JSON.stringify(pinThreadConfigCrew(lastDraftConfig)),
          projectId,
        );
    })
    .immediate();
  if (result.changes === 0) return false;
  onCommitted?.();
  notifyProjectThreadDataChanged();
  return true;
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
