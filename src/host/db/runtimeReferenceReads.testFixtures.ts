import Database from "@/shared/sqliteCompat";
import type { ThreadContextUsage } from "@/shared/contracts";
import type { ThreadTokenUsage } from "@/shared/contracts/threadTokenUsage";
import { RUNTIME_REQUEST_ITEM_TYPE } from "@/shared/contracts";
import {
  PROMPT_INDEX_MAX_PROMPTS,
  PROMPT_INDEX_TEXT_LENGTH,
  type PersistedPromptIndex,
  type PersistedRuntimePage,
} from "@/shared/ipc/schemas";
import { getSqlite } from "./profileConnection";
import { safeParse } from "./rowMappers";
import { readVerifiedDisplayImageRefItems } from "./runtimeInlineImages";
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
  TOP_LEVEL_CONVERSATION_PREDICATE,
  type RuntimeTimelineItemRow,
  type RuntimeTimelineKind,
} from "./runtimeTimelineReads";
import {
  readThreadContextUsageInSqlite,
  readThreadTokenUsageInSqlite,
} from "./runtimeUsageReads.testFixtures";
import type {
  PersistedRuntimeItem,
  PersistedCompletedTurn,
  ThreadRuntimeSummary,
} from "./runtimeItems";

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

/** Committed prefix only. The caller holds the thread fence. */
export function dbReadThreadOpenRequestItems(threadId: string): PersistedRuntimeItem[] {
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
}

/** Synchronous committed-prefix read. Only call behind a held fence. */
export function dbReadThreadRuntimeItems(
  threadId: string,
  sqlite = getSqlite(),
): PersistedRuntimeItem[] {
  return readRuntimeSnapshot(sqlite, () => {
    const rows = sqlite
      .prepare(
        "SELECT item_id, type, state, payload, streams, parent_item_id FROM thread_runtime_items WHERE thread_id = ? ORDER BY position ASC",
      )
      .all(threadId) as PersistedRuntimeItemRow[];
    return mapRuntimeItemRows(sqlite, threadId, rows);
  });
}

export function dbReadThreadRuntimeItemCursor(threadId: string): number {
  const row = getSqlite()
    .prepare(
      "SELECT COALESCE(MAX(position), -1) AS position FROM thread_runtime_items WHERE thread_id = ?",
    )
    .get(threadId) as { position: number };
  return row.position;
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
           WHERE thread_id = ? AND ${TOP_LEVEL_CONVERSATION_PREDICATE}
           ORDER BY position DESC
           LIMIT ?`,
            )
            .all(threadId, limit + 1)
        : sqlite
            .prepare(
              `SELECT item_id, position, type, state, payload, streams, parent_item_id
           FROM thread_runtime_items
           WHERE thread_id = ? AND position < ? AND ${TOP_LEVEL_CONVERSATION_PREDICATE}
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

export function dbGetThreadContextUsage(threadId: string): ThreadContextUsage | null {
  return readThreadContextUsageInSqlite(getSqlite(), threadId);
}

export function dbGetThreadTokenUsage(threadId: string): ThreadTokenUsage | null {
  return readThreadTokenUsageInSqlite(getSqlite(), threadId);
}

export { dbGetThreadRuntimeItemCommitted } from "./runtimeItemRead.testFixtures";
