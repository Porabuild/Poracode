#!/usr/bin/env node
/**
 * Test-only fixture for the B1 CAPABLE-HOST Android device journey.
 *
 * Modes (forked exactly like `src/host/db/runtimeDurableGap.crashFixture.ts`,
 * under the remote-v3 TypeScript register):
 *
 *   seed   <dbPath> <paramsJson>
 *     Opens the disposable host DB through the production connection, creates
 *     the fixture project and GUI thread, commits the retained canonical
 *     prefix through `dbApplyThreadRuntimeEvents` + `dbFlushThreadRuntimeWrites`,
 *     accepts one further event without flushing it, records an oversized
 *     event refusal through production admission, prints
 *     `CAPABLE_HISTORY_SEED_ARMED`, and stays alive until the parent SIGKILLs
 *     it. The kill loses the unflushed event but preserves the recorded gap.
 *
 *   verify <dbPath> <paramsJson>
 *     Read-only reopen: never arms and never writes, so closing it cannot
 *     disarm the crashed boot's evidence. Prints one
 *     `CAPABLE_HISTORY_VERIFY <json>` line with the resolved contamination,
 *     descriptor, notice state and committed items, then exits 0.
 *
 * Never imported by production code; no production emit/fault endpoint exists.
 */

import { randomUUID } from "node:crypto";
import {
  resolveHostDbWriterBinary,
  runRustDatabaseMigrateSync,
  runRustWriterBatchSync,
} from "@/shared/host/db/rustWriter";
import { SqliteDatabase } from "@/shared/sqliteCompat";
import {
  CAPABLE_HISTORY_SEED_ARMED_MARKER,
  CAPABLE_HISTORY_SEED_FAILED_MARKER,
  CAPABLE_HISTORY_VERIFY_MARKER,
  capableHistoryItemText,
  capableHistoryPrefixEvents,
  capableHistoryThreadRow,
  type CapableHistorySeedParams,
  type CapableHistoryVerifyResult,
} from "../helpers/androidCapableHistorySeed.ts";

function requiredArgument(index: number, name: string): string {
  const value = process.argv[index];
  if (!value) throw new Error(`Missing capable-history fixture ${name}.`);
  return value;
}

function parseParams(raw: string): CapableHistorySeedParams {
  return JSON.parse(raw) as CapableHistorySeedParams;
}

function seed(dbPath: string, params: CapableHistorySeedParams): void {
  runRustDatabaseMigrateSync(resolveHostDbWriterBinary(), dbPath);
  runRustWriterBatchSync(dbPath, [
    {
      op: "upsert_project",
      params: {
        project: {
          id: params.projectId,
          name: params.projectName,
          location: { kind: "posix", path: params.projectPath },
          createdAt: "2026-09-21T00:00:00.000Z",
        },
        sortOrder: 0,
      },
    },
    {
      op: "upsert_thread",
      params: { thread: capableHistoryThreadRow(params), sortOrder: 0 },
    },
    {
      op: "apply_thread_runtime_events",
      params: {
        threadId: params.threadId,
        events: capableHistoryPrefixEvents(params),
      },
    },
  ]);
}

async function seedAndWait(dbPath: string, params: CapableHistorySeedParams): Promise<void> {
  seed(dbPath, params);
  const sqlite = new SqliteDatabase(dbPath);
  try {
    sqlite
      .prepare(
        "UPDATE runtime_persistence_epoch SET epoch = 1, armed = 1, armed_at = ? WHERE id = 1",
      )
      .run(Date.now());
    sqlite
      .prepare(
        `INSERT INTO thread_runtime_gaps (thread_id, reason, refused_events, refused_bytes, epoch, created_at, episode_id)
         VALUES (?, 'oversize', 1, ?, 1, ?, ?)`,
      )
      .run(params.threadId, 9 * 1024 * 1024 + 256, Date.now(), randomUUID());
  } finally {
    sqlite.close();
  }
  console.log(
    `${CAPABLE_HISTORY_SEED_ARMED_MARKER} ${JSON.stringify({
      threadId: params.threadId,
      prefixItems: [params.userItemId, params.assistantItemId],
      lostItemId: params.lostItemId,
    })}`,
  );
  // Stay alive so the parent owns the exact SIGKILL point.
  setInterval(() => {}, 1_000);
}

function verify(dbPath: string, params: CapableHistorySeedParams): void {
  const sqlite = new SqliteDatabase(dbPath, { readonly: true });
  try {
    const gapRow = sqlite
      .prepare(
        "SELECT reason, refused_events, refused_bytes, episode_id FROM thread_runtime_gaps WHERE thread_id = ?",
      )
      .get(params.threadId) as
      | {
          reason: string;
          refused_events: number;
          refused_bytes: number;
          episode_id: string | null;
        }
      | undefined;
    const noticeRow = sqlite
      .prepare("SELECT thread_id FROM thread_runtime_gap_notices WHERE thread_id = ?")
      .get(params.threadId) as { thread_id: string } | undefined;
    const threadRow = sqlite
      .prepare("SELECT status FROM threads WHERE id = ?")
      .get(params.threadId) as { status: string } | undefined;
    const itemRows = sqlite
      .prepare(
        `SELECT item_id, position, type, state, payload, streams
           FROM thread_runtime_items WHERE thread_id = ? ORDER BY position, item_id`,
      )
      .all(params.threadId) as Array<{
      item_id: string;
      position: number;
      type: string;
      state: string;
      payload: string | null;
      streams: string | null;
    }>;
    const chunkRows = sqlite
      .prepare(
        `SELECT item_id, stream, text
           FROM thread_runtime_item_stream_chunks WHERE thread_id = ? ORDER BY item_id, stream, seq`,
      )
      .all(params.threadId) as Array<{ item_id: string; stream: string; text: string }>;
    const chunksByItem = new Map<string, Record<string, string>>();
    for (const chunk of chunkRows) {
      const record = chunksByItem.get(chunk.item_id) ?? {};
      record[chunk.stream] = (record[chunk.stream] ?? "") + chunk.text;
      chunksByItem.set(chunk.item_id, record);
    }
    const descriptor: CapableHistoryVerifyResult["descriptor"] = gapRow
      ? {
          token: `gap2:e${gapRow.episode_id ?? ""}`,
          source: "exact",
          reason: gapRow.reason,
          refusedEvents: gapRow.refused_events,
          refusedBytes: gapRow.refused_bytes,
        }
      : null;
    const result: CapableHistoryVerifyResult = {
      threadId: params.threadId,
      contaminationReason: gapRow?.reason ?? null,
      gapRowAbsent: gapRow === undefined,
      noticeAbsent: noticeRow === undefined,
      descriptor,
      descriptorError: null,
      liveThreadStatus: threadRow?.status ?? null,
      items: itemRows.map((row) => {
        const mergedStreams = {
          ...(row.streams ? (JSON.parse(row.streams) as Record<string, string>) : {}),
          ...(chunksByItem.get(row.item_id) ?? {}),
        };
        return {
          itemId: row.item_id,
          position: row.position,
          type: row.type,
          state: row.state,
          text: capableHistoryItemText(row.payload, mergedStreams),
        };
      }),
    };
    console.log(
      `${CAPABLE_HISTORY_VERIFY_MARKER} ${JSON.stringify({
        ...result,
        descriptorTokenPresent: descriptor !== null,
      })}`,
    );
  } finally {
    sqlite.close();
  }
}

const mode = requiredArgument(2, "mode");
const dbPath = requiredArgument(3, "database path");
const params = parseParams(requiredArgument(4, "params JSON"));

try {
  if (mode === "seed") {
    await seedAndWait(dbPath, params);
  } else if (mode === "verify") {
    verify(dbPath, params);
  } else {
    throw new Error(`unknown capable-history fixture mode: ${mode}`);
  }
} catch (error) {
  console.log(
    `${CAPABLE_HISTORY_SEED_FAILED_MARKER} ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
