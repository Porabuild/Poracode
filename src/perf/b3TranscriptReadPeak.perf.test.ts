/**
 * B3 — transcript read peak.
 *
 * `dbReadThreadRuntimeItems` loads and decodes the whole thread transcript,
 * then `buildHandoffTranscriptContext` trims it to the destination's character
 * budget only afterwards. On a long thread both the rows and the formatted
 * transcript live in memory at once.
 *
 * Compare full client formatting with the actual native handoff text,
 * including both stream hydration and JSON transport. The original task
 * and short visible tails can fit even when the raw streams would not.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import { closeDatabase, getSqlite, initDatabase } from "@/host/db/connection";
import { createClosedDatabaseTemplate } from "@/host/db/migratedDatabase.testFixtures";
import { dbUpsertThread } from "@/host/db/threadWrites.testFixtures";
import { dbUpsertProject } from "@/host/db/projectWrites.testFixtures";
import { dbReadThreadRuntimeItems } from "@/host/db/runtimeReferenceReads.testFixtures";
import { nativeBindingEnv, testThread } from "@/host/db/runtimeItems.testFixtures";
import { AsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { tryResolveHostDbWriterBinary } from "@/host/db/rustWriter";
import { buildHandoffTranscriptContext, handoffTranscriptHeader } from "@/shared/handoffTranscript";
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

function seedTranscript(): void {
  const thread = { ...testThread(), id: THREAD_ID, projectId: project.id } as Thread;
  dbUpsertProject(project, 0);
  dbUpsertThread(thread, 0);
  const sqlite = getSqlite();
  const insert = sqlite.prepare(
    `INSERT INTO thread_runtime_items
       (thread_id, item_id, position, type, state, payload, streams, parent_item_id)
     VALUES (?, ?, ?, 'assistant_message', 'completed', ?, ?, NULL)`,
  );
  sqlite.transaction(() => {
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

describe("B3 transcript read peak", () => {
  it("reads and formats a long transcript inside the budget", () => {
    const template = createClosedDatabaseTemplate(nativeBindingEnv);
    const dir = mkdtempSync(join(tmpdir(), "poracode-b3-db-"));
    mkdirSync(dir, { recursive: true });
    try {
      if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
      initDatabase(template.copyInto(dir));
      seedTranscript();
      const thread = { ...testThread(), id: THREAD_ID, projectId: project.id } as Thread;
      const runs = perfReps();
      // Warm payload parsing/formatting so the first sample is not a cold outlier.
      buildHandoffTranscriptContext(thread, "perf", dbReadThreadRuntimeItems(THREAD_ID), BUDGET);

      const reads: number[] = [];
      const handoffs: number[] = [];
      let totalChars = 0;
      for (let run = 0; run < runs; run += 1) {
        const read = measure(() => {
          const items = dbReadThreadRuntimeItems(THREAD_ID);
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
          const items = dbReadThreadRuntimeItems(THREAD_ID);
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
      // Baseline here: ~2 ms read, ~1.7 ms read+handoff; 25 ms keeps CI
      // scheduling noise from flipping a fast assertion.
      expect(readStats.median).toBeLessThan(25);
      expect(handoffStats.median).toBeLessThan(25);
    } finally {
      closeDatabase();
      delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
      rmSync(dir, { recursive: true, force: true });
      template.cleanup();
    }
  });

  it.skipIf(!hostDbWriter)("reads only the budgeted slice through the Rust writer", async () => {
    const template = createClosedDatabaseTemplate(nativeBindingEnv);
    const dir = mkdtempSync(join(tmpdir(), "poracode-b3-rust-db-"));
    mkdirSync(dir, { recursive: true });
    const dbPath = template.copyInto(dir);
    if (!hostDbWriter) throw new Error("poracode-hostdb-writer is not available.");
    let writerToClose: AsyncDatabaseWrites | undefined;
    try {
      if (nativeBindingEnv) {
        process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
      }
      initDatabase(dbPath);
      seedTranscript();
      const thread = { ...testThread(), id: THREAD_ID, projectId: project.id } as Thread;
      const header = handoffTranscriptHeader("perf");
      const expected = buildHandoffTranscriptContext(
        thread,
        "perf",
        dbReadThreadRuntimeItems(THREAD_ID),
        BUDGET,
      )?.summary;
      // Start the separate writer after migration and fixture writes release SQLite.
      const writer = new AsyncDatabaseWrites(dbPath, hostDbWriter);
      writerToClose = writer;
      await vi.waitUntil(() => writer.isReady, { timeout: 10_000 });

      let boundedResult = "";
      const baseline = await measureRead(() => {
        const items = dbReadThreadRuntimeItems(THREAD_ID);
        expect(items.length).toBe(ITEM_COUNT);
        const context = buildHandoffTranscriptContext(thread, "perf", items, BUDGET);
        expect(context?.summary.length).toBeGreaterThan(0);
      });
      const bounded = await measureRead(async () => {
        const result = await writer.executeOp<string | null>("read_handoff_transcript", {
          threadId: THREAD_ID,
          maxChars: BUDGET - header.length,
        });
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
      // The writer returns only the slice, so Node allocates strictly less.
      expect(bounded.heap.median).toBeLessThan(baseline.heap.median);
      expect(bounded.time.median).toBeLessThan(baseline.time.median);
    } finally {
      await writerToClose?.close();
      closeDatabase();
      delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
      rmSync(dir, { recursive: true, force: true });
      template.cleanup();
    }
  });
});
