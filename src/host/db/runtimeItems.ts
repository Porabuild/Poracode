import Database from "better-sqlite3";
import type { RuntimeEvent, ThreadContextUsage } from "@/shared/contracts";
import type { ThreadTokenUsage } from "@/shared/contracts/threadTokenUsage";
import { RUNTIME_REQUEST_ITEM_TYPE } from "@/shared/contracts";
import {
  PROMPT_INDEX_MAX_PROMPTS,
  PROMPT_INDEX_TEXT_LENGTH,
  type PersistedPromptIndex,
  type PersistedRuntimePage,
} from "@/shared/ipc/schemas";
import { getSqlite } from "./connection";
import { readDatabaseAsync } from "./asyncReads";
import { safeParse } from "./rowMappers";
import { dbGetThreadRuntimeItemCommitted, type RuntimeItemReadOptions } from "./runtimeItemRead";
import { clearThreadStreamChunks, writeItemStreams } from "./runtimeStreamStore";
import {
  externalizeRuntimeItemPayload,
  prepareRuntimeItemPayloadsForRead,
  readVerifiedDisplayImageRefItems,
  syncRuntimeItemInlineImageRefs,
} from "./runtimeInlineImages";
import { readRuntimeSnapshot } from "./runtimeReadSnapshot";
import { runtimeStreamHasContent } from "./runtimeStreamHeadProbes";
import {
  chunkValues,
  classifyRuntimeTimelineEntry,
  mapRuntimeItemRows,
  placeholders,
  projectSavedCrossagentRoute,
  runtimeItemState,
  selectRuntimePageRows,
  type RuntimeTimelineItemRow,
  type RuntimeTimelineKind,
} from "./runtimeTimelineReads";
import {
  applyRuntimeEvents,
  beginRuntimeFence,
  discardRuntimeWrites,
  flushRuntimeFence,
  getRuntimeDurableGapRebaseEpoch,
  hasPendingRuntimeWrites,
  readRuntimeFenceAsync,
  releaseRuntimeFence,
  runThreadRuntimeMutation,
  runtimePersistenceController,
  tryRunThreadRuntimeMutation,
} from "./runtimePersistenceRuntime";
import { clearThreadDurableGapRowsInTransaction } from "./runtimeDurableGap";
import { notifyProjectThreadDataChanged } from "./projectThreadChanges";
import {
  readThreadContextUsageInSqlite,
  readThreadTokenUsageInSqlite,
  replaceThreadContextUsageInSqlite,
  threadExistsInSqlite,
  withRuntimeBusyTimeout,
} from "./runtimeItemsWriter";
import {
  RuntimePersistenceContaminatedError,
  RuntimePersistenceDegradedError,
  type RuntimeAdmission,
  type RuntimeFenceResult,
} from "./runtimePersistenceTypes";

/**
 * Persisted canonical chat items per thread. Stored as a flat table keyed by
 * (thread_id, item_id); ordered by `position` to preserve insertion order.
 * Mirrors the renderer's `RuntimeChatItem` shape (id, type, state, payload,
 * streams) so the chat UI can hydrate on reopen.
 */
export interface PersistedRuntimeItem {
  id: string;
  type: string;
  state: "started" | "updated" | "completed";
  payload?: unknown;
  streams: Record<string, string>;
  parentItemId?: string | undefined;
}

export interface ThreadRuntimeSummary {
  itemCount: number;
  latestItemId?: string | undefined;
  latestItemType?: string | undefined;
  latestItemState?: PersistedRuntimeItem["state"] | undefined;
  contextUsage?: ThreadContextUsage | undefined;
}

const SQLITE_IN_CHUNK_SIZE = 500;

/** Row shape of the ordered-transcript reader; shared with the bounded reader. */
type PersistedRuntimeItemRow = RuntimeTimelineItemRow;

interface PositionedPersistedRuntimeItemRow extends PersistedRuntimeItemRow {
  position: number;
}

interface ThreadRuntimeSummaryStatementRunner {
  all(...values: string[]): unknown[];
}

interface ThreadRuntimeSummaryQueryRunner {
  prepare(sql: string): ThreadRuntimeSummaryStatementRunner;
}

/**
 * Low-cost shell snapshot summary: count runtime items and read only the latest
 * item metadata/context usage for many threads at once. This avoids decoding
 * every persisted chat payload on every remote `/api/snapshot` refresh.
 */
export function dbReadThreadRuntimeSummaries(
  sqlite: ThreadRuntimeSummaryQueryRunner,
  threadIds: readonly string[],
): Record<string, ThreadRuntimeSummary> {
  const ids = [...new Set(threadIds)].filter((id) => id.length > 0);
  const summaries: Record<string, ThreadRuntimeSummary> = {};
  for (const id of ids) {
    summaries[id] = { itemCount: 0 };
  }
  for (const chunk of chunkValues(ids, SQLITE_IN_CHUNK_SIZE)) {
    if (chunk.length === 0) continue;
    const sqlPlaceholders = placeholders(chunk.length);
    const runtimeRows = sqlite
      .prepare(
        `
        SELECT thread_id, item_count, item_id, type, state
        FROM (
          SELECT
            thread_id,
            item_id,
            type,
            state,
            COUNT(*) OVER (PARTITION BY thread_id) AS item_count,
            ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY position DESC) AS rn
          FROM thread_runtime_items
          WHERE thread_id IN (${sqlPlaceholders})
        )
        WHERE rn = 1
        `,
      )
      .all(...chunk) as Array<{
      thread_id: string;
      item_count: number;
      item_id: string;
      type: string;
      state: string;
    }>;
    for (const row of runtimeRows) {
      const currentSummary = summaries[row.thread_id] ?? { itemCount: 0 };
      summaries[row.thread_id] = {
        ...currentSummary,
        itemCount: row.item_count,
        latestItemId: row.item_id,
        latestItemType: row.type,
        latestItemState: runtimeItemState(row.state),
      };
    }

    const usageRows = sqlite
      .prepare(
        `SELECT thread_id, usage FROM thread_context_usage WHERE thread_id IN (${sqlPlaceholders})`,
      )
      .all(...chunk) as Array<{ thread_id: string; usage: string }>;
    for (const row of usageRows) {
      const parsed = safeParse(row.usage);
      if (!parsed || typeof parsed !== "object") continue;
      const currentSummary = summaries[row.thread_id] ?? { itemCount: 0 };
      summaries[row.thread_id] = {
        ...currentSummary,
        contextUsage: parsed as ThreadContextUsage,
      };
    }
  }
  return summaries;
}

/**
 * Committed-only projection for shell summaries. Summaries are not an ordered
 * transcript: they deliberately do not flush pending canonical events, carry no
 * cursor, and disclose lag. Callers that need a cursor-consistent transcript
 * use the fence-based readers.
 */
export function dbGetThreadRuntimeSummariesCommitted(
  threadIds: readonly string[],
): Record<string, ThreadRuntimeSummary> {
  return dbReadThreadRuntimeSummaries(getSqlite(), threadIds);
}

/**
 * Run a cursor-bearing ordered-transcript read behind the asynchronous
 * committed-prefix fence: pin the prefix, commit it in chunks, then read
 * synchronously in the same turn the fence is held. Throws typed refusals for
 * degraded, contaminated, cancelled, or deadline outcomes so a short
 * transcript is never served as current.
 */
async function readThreadWithFence<T>(threadId: string, read: () => T | Promise<T>): Promise<T> {
  const token = beginRuntimeFence(threadId);
  const result = await flushRuntimeFence(token);
  if (result.kind !== "committed") throw fenceRefusalError(threadId, result);
  return readRuntimeFenceAsync(token, read);
}

/** Maps a failed fence outcome to the typed read refusal. */
export function fenceRefusalError(
  threadId: string,
  result: Exclude<RuntimeFenceResult, { kind: "committed" }>,
): RuntimePersistenceDegradedError | RuntimePersistenceContaminatedError {
  if (result.kind === "contaminated") {
    return new RuntimePersistenceContaminatedError(
      threadId,
      result.reason,
      result.refusedEvents,
      result.refusedBytes,
      250,
    );
  }
  if (result.kind === "degraded") {
    return new RuntimePersistenceDegradedError(
      threadId,
      0,
      0,
      result.errorClass,
      250,
      result.error,
    );
  }
  return new RuntimePersistenceDegradedError(
    threadId,
    0,
    0,
    "retryable",
    250,
    new Error(
      result.kind === "cancelled"
        ? "Runtime fence was cancelled."
        : "Runtime fence deadline elapsed.",
    ),
  );
}

/**
 * Ordered canonical transcript for a thread. Fenced: the content is exactly
 * the committed prefix at the request's pinned cursor, or a typed refusal.
 */
export function dbGetThreadRuntimeItems(threadId: string): Promise<PersistedRuntimeItem[]> {
  return readThreadWithFence(threadId, () =>
    readDatabaseAsync("runtimeItems", [threadId], () => dbReadThreadRuntimeItems(threadId)),
  ).then((items) => items.map(projectSavedCrossagentRoute));
}

/** Request previews need only the open request rows in the committed prefix. */
export function dbGetThreadOpenRequestItems(threadId: string): Promise<PersistedRuntimeItem[]> {
  return readThreadWithFence(threadId, () => {
    const sqlite = getSqlite();
    return readRuntimeSnapshot(sqlite, () => {
      const rows = sqlite
        .prepare(
          `SELECT item_id, type, state, payload, streams, parent_item_id
         FROM thread_runtime_items
         WHERE thread_id = ? AND type GLOB '*request*' AND state <> 'completed'
         ORDER BY position ASC`,
        )
        .all(threadId) as PersistedRuntimeItemRow[];
      return mapRuntimeItemRows(sqlite, threadId, rows);
    });
  });
}

/** Synchronous committed-prefix read. Only call behind a held fence. */
export function dbReadThreadRuntimeItems(threadId: string): PersistedRuntimeItem[] {
  const sqlite = getSqlite();
  return readRuntimeSnapshot(sqlite, () => {
    const rows = sqlite
      .prepare(
        "SELECT item_id, type, state, payload, streams, parent_item_id FROM thread_runtime_items WHERE thread_id = ? ORDER BY position ASC",
      )
      .all(threadId) as PersistedRuntimeItemRow[];
    return mapRuntimeItemRows(sqlite, threadId, rows);
  });
}

/**
 * Synchronous committed-prefix read bounded through `anchorItemId` (plus any
 * post-anchor descendants whose `parent_item_id` resolves into the inherited
 * prefix). Avoids decoding post-anchor turns or stream chunks during a fork.
 */
export function dbReadThreadRuntimeItemsThroughAnchor(
  threadId: string,
  anchorItemId: string,
): PersistedRuntimeItem[] {
  const sqlite = getSqlite();
  return readRuntimeSnapshot(sqlite, () => {
    const anchorRow = sqlite
      .prepare("SELECT position FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?")
      .get(threadId, anchorItemId) as { position: number } | undefined;
    if (!anchorRow) return [];
    const prefixRows = sqlite
      .prepare(
        `SELECT item_id, type, state, payload, streams, parent_item_id
         FROM thread_runtime_items
         WHERE thread_id = ? AND position <= ?
         ORDER BY position ASC`,
      )
      .all(threadId, anchorRow.position) as PersistedRuntimeItemRow[];
    const postChildRefs = sqlite
      .prepare(
        `SELECT item_id, parent_item_id
         FROM thread_runtime_items
         WHERE thread_id = ? AND position > ? AND parent_item_id IS NOT NULL
         ORDER BY position ASC`,
      )
      .all(threadId, anchorRow.position) as Array<{ item_id: string; parent_item_id: string }>;
    if (postChildRefs.length === 0) {
      return mapRuntimeItemRows(sqlite, threadId, prefixRows);
    }
    const inheritedIds = new Set(prefixRows.map((row) => row.item_id));
    const postDescendantIds: string[] = [];
    for (const ref of postChildRefs) {
      if (inheritedIds.has(ref.parent_item_id)) {
        inheritedIds.add(ref.item_id);
        postDescendantIds.push(ref.item_id);
      }
    }
    if (postDescendantIds.length === 0) {
      return mapRuntimeItemRows(sqlite, threadId, prefixRows);
    }
    const postRows: PositionedPersistedRuntimeItemRow[] = [];
    for (const chunk of chunkValues(postDescendantIds, SQLITE_IN_CHUNK_SIZE)) {
      const rows = sqlite
        .prepare(
          `SELECT item_id, position, type, state, payload, streams, parent_item_id
           FROM thread_runtime_items
           WHERE thread_id = ? AND item_id IN (${placeholders(chunk.length)})`,
        )
        .all(threadId, ...chunk) as PositionedPersistedRuntimeItemRow[];
      postRows.push(...rows);
    }
    postRows.sort((a, b) => a.position - b.position);
    return mapRuntimeItemRows(sqlite, threadId, [...prefixRows, ...postRows]);
  });
}

/** Capture the committed pre-turn position, including buffered prior turns. */
export function dbGetThreadRuntimeItemCursor(threadId: string): Promise<number> {
  return readThreadWithFence(threadId, () =>
    readDatabaseAsync("runtimeCursor", [threadId], () => dbReadThreadRuntimeItemCursor(threadId)),
  );
}

export function dbReadThreadRuntimeItemCursor(threadId: string): number {
  const row = getSqlite()
    .prepare(
      "SELECT COALESCE(MAX(position), -1) AS position FROM thread_runtime_items WHERE thread_id = ?",
    )
    .get(threadId) as { position: number };
  return row.position;
}

/** Read only bounded result evidence through the same fence and stream decoder as history. */
export function dbGetThreadRuntimeItemsAfter(
  threadId: string,
  cursor: number,
): Promise<PersistedRuntimeItem[]> {
  return readThreadWithFence(threadId, () =>
    readDatabaseAsync("runtimeItemsAfter", [threadId, cursor], () =>
      dbReadThreadRuntimeItemsAfter(threadId, cursor),
    ),
  );
}

export function dbReadThreadRuntimeItemsAfter(
  threadId: string,
  cursor: number,
): PersistedRuntimeItem[] {
  const sqlite = getSqlite();
  return readRuntimeSnapshot(sqlite, () => {
    const rows = sqlite
      .prepare(
        `SELECT item_id, type, state, payload, streams, parent_item_id FROM thread_runtime_items
         WHERE thread_id = ? AND position > ? AND type IN ('assistant_message', 'file_change')
         ORDER BY position DESC LIMIT 500`,
      )
      .all(threadId, cursor) as PersistedRuntimeItemRow[];
    return mapRuntimeItemRows(sqlite, threadId, rows.reverse());
  });
}

export { dbGetThreadRuntimeItemCommitted, type RuntimeItemReadOptions } from "./runtimeItemRead";

/** Fenced single-item read for consumers of newly published runtime references. */
export function dbGetThreadRuntimeItem(
  threadId: string,
  itemId: string,
  options: RuntimeItemReadOptions = {},
): Promise<PersistedRuntimeItem | null> {
  return readThreadWithFence(threadId, () =>
    readDatabaseAsync("runtimeItem", [threadId, itemId, options], () =>
      dbGetThreadRuntimeItemCommitted(threadId, itemId, options),
    ),
  );
}

/** Fenced ordered-transcript read for the latest goal even when it precedes the page window. */
export function dbGetLatestThreadGoalItem(threadId: string): Promise<PersistedRuntimeItem | null> {
  return readThreadWithFence(threadId, () =>
    readDatabaseAsync("latestGoal", [threadId], () => dbReadLatestThreadGoalItem(threadId)),
  );
}

/**
 * Fenced read of the newest top-level user prompts in transcript order. Only
 * the fields a preview needs are read, by path and truncated in SQL, so the
 * result is bounded by prompt count and a block's body (an inline image) is
 * never copied.
 */
export function dbGetThreadPromptIndex(threadId: string): Promise<PersistedPromptIndex> {
  return readThreadWithFence(threadId, () =>
    readDatabaseAsync("promptIndex", [threadId], () => dbReadThreadPromptIndex(threadId)),
  );
}

/**
 * SQL fragment for one preview field of the content block json_each is
 * visiting as `alias`, read by path so a block body is never copied.
 */
function promptBlockField(alias: string, field: string): string {
  return `json_extract(thread_runtime_items.payload, '$.content[' || ${alias}.key || '].${field}')`;
}

/**
 * Synchronous committed-prefix read. Only call behind a held fence. The
 * aggregate `ORDER BY` needs SQLite 3.44+; the bundled better-sqlite3 ships
 * 3.53, and an older paired host's failure degrades to no index client-side.
 */
export function dbReadThreadPromptIndex(
  threadId: string,
  maxPrompts: number = PROMPT_INDEX_MAX_PROMPTS,
): PersistedPromptIndex {
  const sqlite = getSqlite();
  return readRuntimeSnapshot(sqlite, () => {
    const field = (name: string) => promptBlockField("block", name);
    const attachmentField = (name: string) => promptBlockField("attachment", name);
    const attachmentPath = `replace(COALESCE(${attachmentField("path")}, ''), '\\', '/')`;
    // The whitespace JS `trim` covers (ASCII plus Unicode spaces), so a
    // prompt of only those characters falls back to its attachment here too.
    const whitespace =
      "char(9, 10, 11, 12, 13, 32, 160, 5760, " +
      "8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8232, 8233, " +
      "8239, 8287, 12288, 65279)";
    // One extra row tells whether older prompts were left out.
    const rows = sqlite
      .prepare(
        `SELECT item_id, position,
           COALESCE((
             SELECT CASE
               WHEN trim(preview.text, ${whitespace}) = ''
                 THEN COALESCE(preview.attachment, '')
               ELSE preview.text END
             FROM (
               SELECT
                 substr(COALESCE(group_concat(
                   -- The tokens mirror buildUserPromptText, so chip-led prompts
                   -- (a skill invocation with only whitespace text) preview
                   -- the same loaded and indexed.
                   CASE ${field("kind")}
                     WHEN 'text' THEN substr(COALESCE(${field("text")}, ''), 1, ?)
                     WHEN 'skill' THEN CASE
                       WHEN COALESCE(${field("pluginName")}, '') <> ''
                         THEN '@' || ${field("pluginName")}
                       ELSE COALESCE(${field("invocation")}, '') END
                     WHEN 'mcp' THEN '@' || COALESCE(${field("name")}, '')
                     WHEN 'thread' THEN '@' || CASE
                       WHEN COALESCE(${field("title")}, '') <> '' THEN ${field("title")}
                       ELSE COALESCE(${field("threadId")}, '') END
                     WHEN 'diff_comment' THEN substr(
                       'Review comment on ' || COALESCE(${field("path")}, '')
                       || ':' || CASE WHEN ${field("side")} = 'old' THEN '-' ELSE '+' END
                       || COALESCE(${field("lineNumber")}, '')
                       || ' (' || CASE WHEN ${field("staged")} THEN 'staged' ELSE 'unstaged' END
                       || '):' || char(10)
                       || trim(COALESCE(${field("body")}, ''), ${whitespace}), 1, ?)
                     WHEN 'file' THEN CASE
                       WHEN ${field("source")} = 'attachment' THEN ''
                       ELSE substr(COALESCE(${field("path")}, ''), 1, ?) END
                     ELSE ''
                   END, '' ORDER BY block.key), ''), 1, ?) AS text,
                 -- A prompt without inline text previews as its first named
                 -- attachment, like the loaded preview does.
                 (SELECT substr(display, 1, ?)
                  FROM (
                    -- Like the loaded preview (name ?? basename of path), so
                    -- an empty-string name is kept (and then skipped below),
                    -- not replaced by the path's file name.
                    SELECT CASE
                      WHEN ${attachmentField("name")} IS NOT NULL
                        THEN ${attachmentField("name")}
                      ELSE replace(${attachmentPath},
                        rtrim(${attachmentPath}, replace(${attachmentPath}, '/', ' ')), '')
                    END AS display
                    FROM json_each(thread_runtime_items.payload, '$.content') AS attachment
                    WHERE json_type(thread_runtime_items.payload, '$.content') = 'array'
                      AND ${attachmentField("kind")} IN ('image', 'file')
                      AND ${attachmentField("source")} = 'attachment'
                    ORDER BY attachment.key
                  )
                  WHERE display <> ''
                  LIMIT 1) AS attachment
               FROM json_each(thread_runtime_items.payload, '$.content') AS block
               -- A payload whose content is not an array must yield no preview
               -- rather than make the whole read fail; the aggregate over zero
               -- rows is NULL and COALESCE turns it into empty text.
               WHERE json_type(thread_runtime_items.payload, '$.content') = 'array'
             ) AS preview
           ), '') AS text
         FROM thread_runtime_items
         WHERE thread_id = ? AND type = 'user_message' AND parent_item_id IS NULL
           AND json_valid(payload)
           -- A prompt the app sent for the user (payload.automatic) is no prompt
           -- on the rail or the sticky bar; rows without the field stay.
           AND COALESCE(json_extract(payload, '$.automatic'), 0) <> 1
         ORDER BY position DESC
         LIMIT ?`,
      )
      .all(
        PROMPT_INDEX_TEXT_LENGTH,
        PROMPT_INDEX_TEXT_LENGTH,
        PROMPT_INDEX_TEXT_LENGTH,
        PROMPT_INDEX_TEXT_LENGTH,
        PROMPT_INDEX_TEXT_LENGTH,
        threadId,
        maxPrompts + 1,
      ) as Array<{
      item_id: string;
      position: number;
      text: string;
    }>;
    const truncated = rows.length > maxPrompts;
    return {
      prompts: rows
        .slice(0, maxPrompts)
        .reverse()
        .map((row) => ({ itemId: row.item_id, position: row.position, text: row.text })),
      truncated,
    };
  });
}

/** Synchronous committed-prefix read. Only call behind a held fence. */
export function dbReadLatestThreadGoalItem(threadId: string): PersistedRuntimeItem | null {
  const sqlite = getSqlite();
  return readRuntimeSnapshot(sqlite, () => {
    const row = sqlite
      .prepare(
        `SELECT item_id, type, state, payload, streams, parent_item_id
         FROM thread_runtime_items
         WHERE thread_id = ? AND type = 'goal'
         ORDER BY position DESC
         LIMIT 1`,
      )
      .get(threadId) as PersistedRuntimeItemRow | undefined;
    if (!row) return null;
    return mapRuntimeItemRows(sqlite, threadId, [row], { includeStreamTails: false })[0] ?? null;
  });
}

/** Fenced ordered-transcript page. Content is the committed prefix or typed refusal. */
export function dbGetThreadRuntimeItemsPage(
  threadId: string,
  beforePosition: number | undefined,
  limit: number,
  targetTimelineEntryCount?: number,
): Promise<PersistedRuntimePage> {
  return readThreadWithFence(threadId, () =>
    readDatabaseAsync(
      "runtimePage",
      [threadId, beforePosition, limit, targetTimelineEntryCount],
      () => dbReadThreadRuntimeItemsPage(threadId, beforePosition, limit, targetTimelineEntryCount),
    ),
  );
}

/**
 * Tool-call candidates that may still be running, including older completed
 * rows whose payload retained a running status. Lifecycle maintenance classifies
 * them with the shared tool predicates after committing the accepted prefix.
 * The optional thread filter keeps that authoritative re-read thread-scoped.
 *
 * This scans the tool rows at boot/reset only. Completed payloads use a guarded
 * JSON read so malformed historical data cannot prevent the maintenance pass.
 */
export function dbReadRunningToolCallItems(
  threadId?: string,
  includeLegacyCompleted = true,
): Array<{
  threadId: string;
  itemId: string;
  payload: unknown;
}> {
  const sqlite = getSqlite();
  const rows = readRuntimeSnapshot(sqlite, () => {
    const statement = sqlite.prepare(
      `SELECT thread_id, item_id, payload
       FROM thread_runtime_items
       WHERE type = 'tool_call'
         AND (state != 'completed'
           ${includeLegacyCompleted ? "OR ((instr(payload, 'running') > 0 OR instr(payload, char(92) || 'u') > 0) AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.status') END = 'running')" : ""})
         ${threadId === undefined ? "" : "AND thread_id = ?"}`,
    );
    const selectedRows = (
      threadId === undefined ? statement.all() : statement.all(threadId)
    ) as Array<{
      thread_id: string;
      item_id: string;
      payload: string | null;
    }>;
    const stubRowsByThread = new Map<string, Array<{ item_id: string; payload: string | null }>>();
    for (const row of selectedRows) {
      if (!row.payload?.includes("$poracodeInlineImageBlob")) continue;
      const threadRows = stubRowsByThread.get(row.thread_id) ?? [];
      threadRows.push(row);
      stubRowsByThread.set(row.thread_id, threadRows);
    }
    const rehydratedByThread = new Map<string, Map<string, unknown>>();
    for (const [selectedThreadId, payloadRows] of stubRowsByThread) {
      const prepared = prepareRuntimeItemPayloadsForRead(sqlite, selectedThreadId, payloadRows);
      rehydratedByThread.set(
        selectedThreadId,
        new Map([...prepared].map(([itemId, value]) => [itemId, value.payload])),
      );
    }
    return selectedRows.map((row) => ({
      threadId: row.thread_id,
      itemId: row.item_id,
      payload:
        rehydratedByThread.get(row.thread_id)?.get(row.item_id) ??
        (row.payload === null ? undefined : safeParse(row.payload)),
    }));
  });
  if (includeLegacyCompleted && threadId === undefined) {
    sqlite.pragma("shrink_memory");
  }
  return rows;
}

/** Synchronous committed-prefix page read. Only call behind a held fence. */
export function dbReadThreadRuntimeItemsPage(
  threadId: string,
  beforePosition: number | undefined,
  limit: number,
  targetTimelineEntryCount?: number,
): PersistedRuntimePage {
  const sqlite = getSqlite();
  return readRuntimeSnapshot(sqlite, () =>
    readRuntimeItemsPageInSnapshot(
      sqlite,
      threadId,
      beforePosition,
      limit,
      targetTimelineEntryCount,
    ),
  );
}

function readRuntimeItemsPageInSnapshot(
  sqlite: InstanceType<typeof Database>,
  threadId: string,
  beforePosition: number | undefined,
  limit: number,
  targetTimelineEntryCount: number | undefined,
): PersistedRuntimePage {
  const childParentIds = new Set(
    (
      sqlite
        .prepare(
          "SELECT DISTINCT parent_item_id FROM thread_runtime_items WHERE thread_id = ? AND parent_item_id IS NOT NULL",
        )
        .all(threadId) as Array<{ parent_item_id: string }>
    ).map((row) => row.parent_item_id),
  );
  const readTailRows = sqlite.prepare(
    `SELECT item_id, position, type, state, payload, streams, parent_item_id
     FROM thread_runtime_items
     WHERE thread_id = ?
     ORDER BY position DESC
     LIMIT ?`,
  );
  const readOlderRows = sqlite.prepare(
    `SELECT item_id, position, type, state, payload, streams, parent_item_id
     FROM thread_runtime_items
     WHERE thread_id = ? AND position < ?
     ORDER BY position DESC
     LIMIT ?`,
  );
  const readRows = (cursor: number | undefined, rowLimit: number) =>
    (cursor === undefined
      ? readTailRows.all(threadId, rowLimit)
      : readOlderRows.all(threadId, cursor, rowLimit)) as PositionedPersistedRuntimeItemRow[];

  const isTimelineGroup = (row: PositionedPersistedRuntimeItemRow): boolean =>
    classifyRuntimeTimelineRow(sqlite, threadId, row, childParentIds) !== "item";

  if (targetTimelineEntryCount === undefined) {
    const page = selectRuntimePageRows({
      readRows,
      isTimelineGroup,
      classify: (row) => classifyRuntimeTimelineRow(sqlite, threadId, row, childParentIds),
      ...(beforePosition !== undefined ? { beforePosition } : {}),
      limit,
    });
    return {
      items: mapRuntimeItemRows(sqlite, threadId, [...page.rows].reverse()).map(
        projectSavedCrossagentRoute,
      ),
      nextCursor: page.hasMore ? (page.rows.at(-1)?.position ?? null) : null,
    };
  }

  const page = selectRuntimePageRows({
    readRows,
    isTimelineGroup,
    classify: (row) => classifyRuntimeTimelineRow(sqlite, threadId, row, childParentIds),
    ...(beforePosition !== undefined ? { beforePosition } : {}),
    limit,
    targetTimelineEntryCount,
  });
  return {
    items: mapRuntimeItemRows(sqlite, threadId, [...page.rows].reverse()).map(
      projectSavedCrossagentRoute,
    ),
    nextCursor: page.hasMore ? (page.rows.at(-1)?.position ?? null) : null,
  };
}

/** Fenced ordered-transcript page of conversational messages. */
export function dbGetThreadConversationItemsPage(
  threadId: string,
  beforePosition: number | undefined,
  limit: number,
): Promise<PersistedRuntimePage> {
  return readThreadWithFence(threadId, () =>
    readDatabaseAsync("conversationPage", [threadId, beforePosition, limit], () =>
      dbReadThreadConversationItemsPage(threadId, beforePosition, limit),
    ),
  );
}

/** Synchronous committed-prefix read. Only call behind a held fence. */
export function dbReadThreadConversationItemsPage(
  threadId: string,
  beforePosition: number | undefined,
  limit: number,
): PersistedRuntimePage {
  const sqlite = getSqlite();
  return readRuntimeSnapshot(sqlite, () => {
    const rows = (
      beforePosition === undefined
        ? sqlite
            .prepare(
              `SELECT item_id, position, type, state, payload, streams, parent_item_id
           FROM thread_runtime_items
           WHERE thread_id = ? AND parent_item_id IS NULL
             AND type IN ('user_message', 'assistant_message')
           ORDER BY position DESC
           LIMIT ?`,
            )
            .all(threadId, limit + 1)
        : sqlite
            .prepare(
              `SELECT item_id, position, type, state, payload, streams, parent_item_id
           FROM thread_runtime_items
           WHERE thread_id = ? AND position < ? AND parent_item_id IS NULL
             AND type IN ('user_message', 'assistant_message')
           ORDER BY position DESC
           LIMIT ?`,
            )
            .all(threadId, beforePosition, limit + 1)
    ) as PositionedPersistedRuntimeItemRow[];
    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit).reverse();
    return {
      items: mapRuntimeItemRows(sqlite, threadId, pageRows),
      nextCursor: hasMore ? (pageRows[0]?.position ?? null) : null,
    };
  });
}

/**
 * Legacy adapter over the shared classifier: it supplies the two lazy text
 * probes (parsed payload for named tools, stream content for completed
 * reasoning) and nothing else. The hidden/group/item decision itself lives in
 * `runtimeTimelineReads.ts` and is shared with the bounded history reader.
 */
function classifyRuntimeTimelineRow(
  sqlite: InstanceType<typeof Database>,
  threadId: string,
  row: PositionedPersistedRuntimeItemRow,
  childParentIds: ReadonlySet<string>,
): RuntimeTimelineKind {
  let cachedPayload: Record<string, unknown> | undefined;
  let parsed = false;
  const readPayload = (): Record<string, unknown> | undefined => {
    if (!parsed) {
      parsed = true;
      const parsedPayload = row.payload ? safeParse(row.payload) : undefined;
      cachedPayload =
        parsedPayload && typeof parsedPayload === "object"
          ? (parsedPayload as Record<string, unknown>)
          : undefined;
    }
    return cachedPayload;
  };
  return classifyRuntimeTimelineEntry({
    itemId: row.item_id,
    type: row.type,
    state: row.state,
    parentItemId: row.parent_item_id,
    childParentIds,
    payload: readPayload,
    hasExternalizedDisplayImage: () => {
      const payload = readPayload();
      return payload
        ? readVerifiedDisplayImageRefItems(sqlite, threadId, [
            { itemId: row.item_id, payload },
          ]).has(row.item_id)
        : false;
    },
    reasoningHasContent: () => {
      return runtimeStreamHasContent(sqlite, threadId, row.item_id, "reasoning_text", row.streams);
    },
  });
}

/**
 * Applies the supervisor's canonical runtime events to SQLite through the
 * bounded persistence controller. The controller owns admission, retry, and
 * producer backpressure; the queue coalesces each item's consecutive deltas
 * and writes once per window, so a streaming item costs a few row rewrites per
 * second instead of one per chunk.
 *
 * The returned admission is the accepted/committed boundary: a refusal means
 * the events were NOT accepted into host memory and the caller must treat the
 * producer as backpressured, never as durable.
 */
export function dbApplyThreadRuntimeEvents(
  threadId: string,
  events: readonly RuntimeEvent[],
): RuntimeAdmission {
  if (events.length === 0) {
    return {
      kind: "accepted",
      persistSeq: 0,
      estimatedBytes: 0,
      acceptedEvents: 0,
      refusedEvents: 0,
      refusedBytes: 0,
    };
  }
  return applyRuntimeEvents(threadId, events);
}

/**
 * Bounded asynchronous prefix flush for callers that need accepted runtime
 * events committed before their own follow-up work. There is no synchronous
 * "flush and claim latest" API left: the fence commits the pinned prefix in
 * chunks and refuses typed instead of fabricating a complete result.
 */
export async function dbFlushThreadRuntimeWrites(threadId?: string): Promise<void> {
  const threadIds =
    threadId !== undefined ? [threadId] : runtimePersistenceController.pendingThreadIds();
  for (const pendingThreadId of threadIds) {
    const token = beginRuntimeFence(pendingThreadId);
    const result = await flushRuntimeFence(token);
    if (result.kind !== "committed") {
      throw fenceRefusalError(pendingThreadId, result);
    }
    // This caller commits a prefix without reading behind it, so it owns the
    // release: a held fence would pin the thread until its max-hold timer.
    releaseRuntimeFence(token);
  }
}

export function dbDiscardThreadRuntimeWrites(threadId: string): void {
  discardRuntimeWrites(threadId);
}

export function dbHasPendingThreadRuntimeWrites(threadId?: string): boolean {
  return hasPendingRuntimeWrites(threadId);
}

/**
 * Wholesale runtime replacement. This is an authoritative rebase: the gate
 * commits the accepted prefix for a clean thread, applies the replacement, and
 * records an explicit supersede for a contaminated thread (the rebase is that
 * thread's recovery).
 */
export async function dbReplaceThreadRuntimeItems(
  threadId: string,
  items: PersistedRuntimeItem[],
): Promise<void> {
  await runThreadRuntimeMutation(threadId, "replace", () => {
    const sqlite = getSqlite();
    withRuntimeBusyTimeout(() => {
      sqlite
        .transaction(() => {
          if (!threadExistsInSqlite(sqlite, threadId)) return;
          replaceThreadRuntimeItemsInSqlite(sqlite, threadId, items);
        })
        .immediate();
    });
  });
}

function replaceThreadRuntimeItemsInSqlite(
  sqlite: InstanceType<typeof Database>,
  threadId: string,
  items: PersistedRuntimeItem[],
): void {
  // Authoritative rebase: clear exact gap evidence and older-epoch touches in
  // the SAME transaction as the transcript replacement. The current boot's
  // touch is preserved when it existed, so a live producer that was launched
  // in this boot stays covered across the rebase (it re-enters through the
  // mandatory admission touch, which is a no-op while that row survives).
  clearThreadDurableGapRowsInTransaction(sqlite, threadId, getRuntimeDurableGapRebaseEpoch());
  // A wholesale replace supplies each item's complete stream text, so any
  // append-only tail left from streaming is stale and must go with it.
  const replace = sqlite.prepare(
    `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload, streams, parent_item_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(thread_id, item_id) DO UPDATE SET
       position = excluded.position,
       type = excluded.type,
       state = excluded.state,
       payload = excluded.payload,
       streams = excluded.streams,
       parent_item_id = excluded.parent_item_id`,
  );
  clearThreadStreamChunks(sqlite, threadId);
  const incomingIds = new Set(items.map((it) => it.id));
  const existing = sqlite
    .prepare("SELECT item_id FROM thread_runtime_items WHERE thread_id = ?")
    .all(threadId) as Array<{ item_id: string }>;
  const removeStmt = sqlite.prepare(
    "DELETE FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
  );
  for (const row of existing) {
    if (!incomingIds.has(row.item_id)) {
      removeStmt.run(threadId, row.item_id);
    }
  }
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    const { persistedPayloadJson, refs } = externalizeRuntimeItemPayload(sqlite, it.payload);
    replace.run(
      threadId,
      it.id,
      i,
      it.type,
      it.state,
      persistedPayloadJson,
      "{}",
      it.parentItemId ?? null,
    );
    syncRuntimeItemInlineImageRefs(sqlite, threadId, it.id, refs);
    writeItemStreams(sqlite, threadId, it.id, it.streams ?? {});
  }
}

/**
 * Deletion is an authoritative rebase: the gate cancels any active fence (its
 * reader settles `cancelled`), explicitly discards the thread's buffered
 * writes, and deletes the rows in one mutation. Contamination is cleared
 * because the rows are gone.
 */
export async function dbClearThreadRuntimeItems(threadId: string): Promise<void> {
  await runThreadRuntimeMutation(threadId, "delete", () => {
    const sqlite = getSqlite();
    withRuntimeBusyTimeout(() => {
      sqlite
        .transaction(() => {
          sqlite.prepare("DELETE FROM thread_runtime_items WHERE thread_id = ?").run(threadId);
          // Authoritative rebase: durable gap evidence goes with the transcript
          // in the same transaction.
          clearThreadDurableGapRowsInTransaction(
            sqlite,
            threadId,
            getRuntimeDurableGapRebaseEpoch(),
          );
        })
        .immediate();
    });
  });
}

/**
 * Deletes the tail after the retained checkpoint and reports its removed turn
 * anchors from the same transaction. Unrelated orphan turns survive. Callers
 * publish a truncation only when rows were removed, so a no-op cannot later
 * replay as a destructive client event.
 *
 * Synchronous by contract (the checkpoint-revert boundary): the mutation gate
 * grants it only when no fence/mutation is active for the thread; otherwise it
 * throws typed busy instead of landing inside a fence's flush/read window.
 * Truncate is not an authoritative rebase (it preserves a prefix), so a
 * contaminated thread refuses typed rather than silently dropping the hole.
 */
export function dbTruncateThreadRuntimeAfter(
  threadId: string,
  itemId: string,
): {
  truncated: boolean;
  removedCompletedTurnAnchors: string[];
} {
  return tryRunThreadRuntimeMutation(threadId, "truncate", () => {
    const sqlite = getSqlite();
    let truncated = false;
    let clearedInterruptedTurn = false;
    let removedCompletedTurnAnchors: string[] = [];
    withRuntimeBusyTimeout(() => {
      sqlite
        .transaction(() => {
          const checkpoint = sqlite
            .prepare(
              "SELECT position FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
            )
            .get(threadId, itemId) as { position: number } | undefined;
          if (!checkpoint) return;
          // Select and delete anchored turns before deleting their tail items;
          // the shared subquery keeps both metadata and deletion scoped to this tail.
          const removedTurnAnchors = (
            sqlite
              .prepare(
                `SELECT anchor_item_id FROM thread_completed_turns
             WHERE thread_id = ?
               AND anchor_item_id IN (
                 SELECT item_id FROM thread_runtime_items
                 WHERE thread_id = ? AND position > ?
               )`,
              )
              .all(threadId, threadId, checkpoint.position) as Array<{ anchor_item_id: string }>
          ).map((row) => row.anchor_item_id);
          sqlite
            .prepare(
              `DELETE FROM thread_completed_turns
           WHERE thread_id = ? AND anchor_item_id IN (
             SELECT item_id FROM thread_runtime_items
             WHERE thread_id = ? AND position > ?
           )`,
            )
            .run(threadId, threadId, checkpoint.position);
          const deletedItems = sqlite
            .prepare("DELETE FROM thread_runtime_items WHERE thread_id = ? AND position > ?")
            .run(threadId, checkpoint.position);
          truncated = deletedItems.changes > 0;
          removedCompletedTurnAnchors = [...new Set(removedTurnAnchors)];
          if (!truncated) return;
          // A cut-off turn is always the latest one, so the rewind removed it.
          clearedInterruptedTurn =
            sqlite
              .prepare(
                "UPDATE threads SET interrupted_turn = NULL WHERE id = ? AND interrupted_turn IS NOT NULL",
              )
              .run(threadId).changes > 0;
        })
        .immediate();
    });
    if (clearedInterruptedTurn) notifyProjectThreadDataChanged();
    return { truncated, removedCompletedTurnAnchors };
  });
}

/**
 * Frozen per-turn timing window. One row per completed turn (first user
 * input → thread settles back to idle). Mirrors the renderer's
 * `CompletedTurnRecord` shape.
 */
export interface PersistedCompletedTurn {
  startedAt: string;
  endedAt: string;
  anchorItemId: string | null;
}

export function dbGetThreadCompletedTurns(threadId: string): PersistedCompletedTurn[] {
  // Committed-only projection used by control writes and snapshots; the
  // control-op retry rebuilds it after a failed attempt.
  const sqlite = getSqlite();
  const rows = sqlite
    .prepare(
      "SELECT started_at, ended_at, anchor_item_id FROM thread_completed_turns WHERE thread_id = ? ORDER BY idx ASC",
    )
    .all(threadId) as Array<{
    started_at: string;
    ended_at: string;
    anchor_item_id: string | null;
  }>;
  return rows.map((row) => ({
    startedAt: row.started_at,
    endedAt: row.ended_at,
    anchorItemId: row.anchor_item_id,
  }));
}

export function dbAppendThreadCompletedTurn(threadId: string, turn: PersistedCompletedTurn): void {
  // Idempotent control write (dedupe by turn timestamps); runs through the
  // controller's retrying control queue, never as a synchronous flush.
  const sqlite = getSqlite();
  withRuntimeBusyTimeout(() => {
    sqlite
      .transaction(() => {
        if (!threadExistsInSqlite(sqlite, threadId)) return;
        const duplicate = sqlite
          .prepare(
            `SELECT 1 AS ok
             FROM thread_completed_turns
             WHERE thread_id = ? AND started_at = ? AND ended_at = ?
             LIMIT 1`,
          )
          .get(threadId, turn.startedAt, turn.endedAt) as { ok: number } | undefined;
        if (duplicate) return;
        const row = sqlite
          .prepare(
            "SELECT COALESCE(MAX(idx), -1) + 1 AS idx FROM thread_completed_turns WHERE thread_id = ?",
          )
          .get(threadId) as { idx: number };
        sqlite
          .prepare(
            `INSERT INTO thread_completed_turns
             (thread_id, idx, started_at, ended_at, anchor_item_id)
           VALUES (?, ?, ?, ?, ?)`,
          )
          .run(threadId, row.idx, turn.startedAt, turn.endedAt, turn.anchorItemId);
      })
      .immediate();
  });
}

export function dbGetLatestThreadRuntimeAnchorItemId(threadId: string): string | null {
  const row = getSqlite()
    .prepare(
      `SELECT item_id
       FROM thread_runtime_items
       WHERE thread_id = ?
         AND type NOT IN ('user_message', 'plan', 'goal', 'error', 'provider_handoff', 'model_switch')
         AND type != ?
         AND parent_item_id IS NULL
       ORDER BY position DESC
       LIMIT 1`,
    )
    .get(threadId, RUNTIME_REQUEST_ITEM_TYPE) as { item_id: string } | undefined;
  return row?.item_id ?? null;
}

export function dbReplaceThreadCompletedTurns(
  threadId: string,
  turns: PersistedCompletedTurn[],
): void {
  const sqlite = getSqlite();
  withRuntimeBusyTimeout(() => {
    sqlite
      .transaction(() => {
        if (!threadExistsInSqlite(sqlite, threadId)) return;
        replaceThreadCompletedTurnsInSqlite(sqlite, threadId, turns);
      })
      .immediate();
  });
}

/**
 * Apply a snapshot replacement without the per-thread gate. Only the
 * controller's mutation gate may call this, from inside a granted `replace`/
 * `reset` mutation, because the gate already committed the accepted prefix (or
 * explicitly superseded it for a contaminated rebase).
 */
export function replaceThreadRuntimeSnapshotUnchecked(
  threadId: string,
  items: PersistedRuntimeItem[],
  turns: PersistedCompletedTurn[],
  contextUsage: ThreadContextUsage | null | undefined,
): void {
  const sqlite = getSqlite();
  withRuntimeBusyTimeout(() => {
    sqlite
      .transaction(() => {
        if (!threadExistsInSqlite(sqlite, threadId)) return;
        replaceThreadRuntimeItemsInSqlite(sqlite, threadId, items);
        replaceThreadCompletedTurnsInSqlite(sqlite, threadId, turns);
        if (contextUsage !== undefined) {
          replaceThreadContextUsageInSqlite(sqlite, threadId, contextUsage);
        }
      })
      .immediate();
  });
}

/**
 * Snapshot replacement. This is an authoritative rebase: the gate commits the
 * accepted prefix for a clean thread, applies the replacement, and records an
 * explicit supersede for a contaminated thread (the reset is that thread's
 * recovery). A failed replacement keeps both the pending prefix and the
 * contamination.
 */
export async function dbReplaceThreadRuntimeSnapshot(
  threadId: string,
  items: PersistedRuntimeItem[],
  turns: PersistedCompletedTurn[],
  contextUsage: ThreadContextUsage | null | undefined,
): Promise<void> {
  await runThreadRuntimeMutation(threadId, "replace", () =>
    replaceThreadRuntimeSnapshotUnchecked(threadId, items, turns, contextUsage),
  );
}

export function dbGetThreadContextUsage(threadId: string): ThreadContextUsage | null {
  return readThreadContextUsageInSqlite(getSqlite(), threadId);
}

export function dbGetThreadTokenUsage(threadId: string): ThreadTokenUsage | null {
  return readThreadTokenUsageInSqlite(getSqlite(), threadId);
}

function replaceThreadCompletedTurnsInSqlite(
  sqlite: InstanceType<typeof Database>,
  threadId: string,
  turns: PersistedCompletedTurn[],
): void {
  const insert = sqlite.prepare(
    `INSERT INTO thread_completed_turns (thread_id, idx, started_at, ended_at, anchor_item_id)
       VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(thread_id, idx) DO UPDATE SET
       started_at = excluded.started_at,
       ended_at = excluded.ended_at,
       anchor_item_id = excluded.anchor_item_id`,
  );
  const remove = sqlite.prepare(
    "DELETE FROM thread_completed_turns WHERE thread_id = ? AND idx >= ?",
  );
  remove.run(threadId, turns.length);
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    insert.run(threadId, i, turn.startedAt, turn.endedAt, turn.anchorItemId ?? null);
  }
}
