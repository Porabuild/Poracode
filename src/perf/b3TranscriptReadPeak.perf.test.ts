/**
 * B3 — transcript read peak.
 *
 * Full-transcript SQLite read loads and decodes the whole thread transcript,
 * then `buildHandoffTranscriptContext` trims it to the destination's character
 * budget only afterwards. On a long thread both the rows and the formatted
 * transcript live in memory at once.
 *
 * Compare full client formatting with the Rust `read_handoff_transcript` slice.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import type { TranscriptItemLike } from "@/shared/handoffTranscriptRows";
import { RustHostDbWriterClient, tryResolveHostDbWriterBinary } from "@/shared/host/db/rustWriter";
import type SqliteDatabase from "@/shared/sqliteCompat";
import { buildHandoffTranscriptContext, handoffTranscriptHeader } from "@/shared/handoffTranscript";
import { createMigratedTestDb } from "../../tests/fixtures/hostdTestFixture";
import { gc, measure, perfReps, report, sized, stats, type PerfStats } from "./benchUtil";

const project: Project = {
  id: "project-1",
  name: "Repo",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-01-01T00:00:00.000Z",
};

const ITEM_COUNT = sized(20, 60);
const CHARS_PER_ITEM = sized(48 * 1024, 128 * 1024);
const THREAD_ID = "thread-b3";
const BUDGET = sized(200_000, 600_000);
const hostDbWriter = tryResolveHostDbWriterBinary();

function fixtureThread(): Thread {
  return {
    id: THREAD_ID,
    projectId: project.id,
    title: "Runtime persistence",
    agentKind: "codex",
    config: { model: "gpt-5" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    presentationMode: "gui",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function seedTranscript(db: SqliteDatabase): void {
  const thread = fixtureThread();
  db.prepare(
    "INSERT INTO projects (id, name, location_kind, location_path, created_at) VALUES (?, ?, 'posix', ?, ?)",
  ).run(project.id, project.name, "/repo", project.createdAt);
  db.prepare(
    "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    thread.id,
    thread.projectId,
    thread.title,
    thread.agentKind,
    JSON.stringify(thread.config),
    thread.status,
    thread.attention,
    thread.createdAt,
    thread.updatedAt,
  );
  const insert = db.prepare(
    `INSERT INTO thread_runtime_items
       (thread_id, item_id, position, type, state, payload, streams, parent_item_id)
     VALUES (?, ?, ?, 'assistant_message', 'completed', ?, ?, NULL)`,
  );
  db.transaction(() => {
    for (let index = 0; index < ITEM_COUNT; index += 1) {
      let text = `Assistant turn ${index}.\n`;
      while (text.length < CHARS_PER_ITEM) {
        text += `step ${index}: compiled src/module-${text.length % 311}.ts (${(text.length * 2654435761) >>> 0}) in ${text.length % 97}ms\n`;
      }
      insert.run(
        THREAD_ID,
        `item-${index.toString().padStart(4, "0")}`,
        index,
        JSON.stringify({ model: "gpt-5" }),
        JSON.stringify({ assistant_text: text.slice(0, CHARS_PER_ITEM) }),
      );
    }
  })();
}

function readThreadRuntimeItems(db: SqliteDatabase, threadId: string): TranscriptItemLike[] {
  const rows = db
    .prepare<
      [string],
      { item_id: string; type: string; state: string; payload: string; streams: string }
    >(
      "SELECT item_id, type, state, payload, streams FROM thread_runtime_items WHERE thread_id = ? ORDER BY position ASC",
    )
    .all(threadId);
  return rows.map((row) => ({
    id: row.item_id,
    type: row.type,
    state: row.state as TranscriptItemLike["state"],
    payload: JSON.parse(row.payload) as Record<string, unknown>,
    streams: JSON.parse(row.streams) as Record<string, string>,
  }));
}

/** Time one read and the heap it leaves behind before the next GC. */
async function measureRead(read: () => void | Promise<void>): Promise<{
  heap: PerfStats;
  time: PerfStats;
}> {
  const runs = perfReps();
  const heap: number[] = [];
  const time: number[] = [];
  for (let run = 0; run < runs; run += 1) {
    gc();
    const before = process.memoryUsage().heapUsed;
    const start = performance.now();
    await read();
    time.push(performance.now() - start);
    heap.push(Math.max(0, process.memoryUsage().heapUsed - before));
  }
  gc();
  return { heap: stats(heap), time: stats(time) };
}

describe.skipIf(!hostDbWriter)("B3 transcript read peak", () => {
  it("reads and formats a long transcript inside the budget", () => {
    const dir = mkdtempSync(join(tmpdir(), "poracode-b3-db-"));
    const db = createMigratedTestDb(join(dir, "state.sqlite"));
    try {
      db.pragma("journal_mode = WAL");
      seedTranscript(db);
      const thread = fixtureThread();
      const runs = perfReps();
      buildHandoffTranscriptContext(thread, "perf", readThreadRuntimeItems(db, THREAD_ID), BUDGET);

      const reads: number[] = [];
      const handoffs: number[] = [];
      let totalChars = 0;
      for (let run = 0; run < runs; run += 1) {
        const read = measure(() => {
          const items = readThreadRuntimeItems(db, THREAD_ID);
          expect(items.length).toBe(ITEM_COUNT);
          totalChars = items.reduce(
            (total, item) =>
              total +
              Object.values(item.streams).reduce((sum, text) => sum + (text as string).length, 0),
            0,
          );
        }, 1);
        reads.push(read.median);
        const handoff = measure(() => {
          const items = readThreadRuntimeItems(db, THREAD_ID);
          const context = buildHandoffTranscriptContext(thread, "perf", items, BUDGET);
          expect(context?.summary.length).toBeGreaterThan(0);
        }, 1);
        handoffs.push(handoff.median);
      }

      const readStats = stats(reads);
      const handoffStats = stats(handoffs);
      report("b3-transcript-read-peak", {
        inputs: { items: ITEM_COUNT, charsPerItem: CHARS_PER_ITEM, streamChars: totalChars, runs },
        readMs: readStats,
        readPlusHandoffMs: handoffStats,
      });
      expect(readStats.median).toBeLessThan(50);
      expect(handoffStats.median).toBeLessThan(50);
    } finally {
      if (db.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads only the budgeted slice through the Rust writer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "poracode-b3-rust-db-"));
    const dbPath = join(dir, "state.sqlite");
    const db = createMigratedTestDb(dbPath);
    let writer: RustHostDbWriterClient | undefined;
    try {
      db.pragma("journal_mode = WAL");
      db.pragma("busy_timeout = 5000");
      seedTranscript(db);
      const thread = fixtureThread();
      const header = handoffTranscriptHeader("perf");
      const expected = buildHandoffTranscriptContext(
        thread,
        "perf",
        readThreadRuntimeItems(db, THREAD_ID),
        BUDGET,
      )?.summary;

      writer = new RustHostDbWriterClient(dbPath, undefined, { binaryPath: hostDbWriter! });
      await writer.exec("ping", {});

      let boundedResult = "";
      const baseline = await measureRead(() => {
        const items = readThreadRuntimeItems(db, THREAD_ID);
        expect(items.length).toBe(ITEM_COUNT);
        const context = buildHandoffTranscriptContext(thread, "perf", items, BUDGET);
        expect(context?.summary.length).toBeGreaterThan(0);
      });
      const bounded = await measureRead(async () => {
        const result = (await writer!.exec("read_handoff_transcript", {
          threadId: THREAD_ID,
          maxChars: BUDGET - header.length,
        })) as string | null;
        if (!result) throw new Error("Rust writer returned no transcript.");
        boundedResult = header + result;
      });
      expect(boundedResult).toBe(expected);
      expect(boundedResult.length).toBeLessThanOrEqual(BUDGET);
      expect(boundedResult.match(/Assistant:\n/g)).toHaveLength(ITEM_COUNT);
      report("b3-transcript-bounded-rust", {
        inputs: {
          items: ITEM_COUNT,
          charsPerItem: CHARS_PER_ITEM,
          budget: BUDGET,
          returnedItems: boundedResult.match(/Assistant:\n/g)?.length,
          returnedChars: boundedResult.length,
        },
        nodeHeapBytes: { unbounded: baseline.heap, bounded: bounded.heap },
        readMs: { unbounded: baseline.time, bounded: bounded.time },
      });
      expect(bounded.heap.median).toBeLessThan(baseline.heap.median);
      expect(bounded.time.median).toBeLessThan(25);
      expect(
        process.env.PORACODE_PERF_FULL !== "1" || bounded.time.median < baseline.time.median,
      ).toBe(true);
    } finally {
      await writer?.shutdown();
      if (db.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
