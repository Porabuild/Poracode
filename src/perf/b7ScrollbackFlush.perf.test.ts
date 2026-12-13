/**
 * B7 — terminal scrollback append + flush.
 *
 * `TerminalScrollbackPersistence` coalesces PTY chunks in memory and flushes a
 * tail blob per thread. B7 removed the per-chunk `Buffer.byteLength` over the
 * whole accumulated batch (incremental UTF-8 accounting) and, when
 * `poracode-hostdb-writer --serve` is ready, posts each flush to the writer
 * instead of running synchronous SQLite transactions on the Node event loop.
 *
 * The first test measures the synchronous store fallback used by in-memory or
 * test databases; the second measures the async writer path end to end.
 * Baseline for the synchronous path at B7 start: ~11.5 ms append, ~0.3 ms
 * flush for 300 × 4 KiB chunks. Regression budget: 3x that baseline.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import { closeDatabase, getSqlite, initDatabase } from "@/host/db/connection";
import { createClosedDatabaseTemplate } from "@/host/db/migratedDatabase.testFixtures";
import { dbUpsertProject, dbUpsertThread } from "@/host/db/projectsThreads";
import { nativeBindingEnv, testThread } from "@/host/db/runtimeItems.testFixtures";
import { terminalScrollbackStore } from "@/host/db/terminalScrollbackStore";
import { AsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { tryResolveHostDbWriterBinary } from "@/host/db/rustWriter";
import { TerminalScrollbackPersistence } from "@/host/remote/server/terminalScrollbackPersistence";
import { measure, perfReps, report, sized, stats } from "./benchUtil";

const project: Project = {
  id: "project-1",
  name: "Repo",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-01-01T00:00:00.000Z",
};
const THREAD_ID = "thread-b7";
const CHUNK_BYTES = 4 * 1024;
const CHUNK_COUNT = sized(300, 1_200);
/**
 * Small-chunk input isolates the B7 incremental byte accounting: with 128-byte
 * chunks a 64 KiB coalesced batch re-encodes ~256 growing strings per flush
 * when the append recount is O(batch), so a regression is visible here.
 */
const SMALL_CHUNK_BYTES = 128;
const SMALL_CHUNK_COUNT = sized(9_600, 38_400);
const hostDbWriter = tryResolveHostDbWriterBinary();

function outputEvent(outputLength: number, data: string): SupervisorEvent {
  return {
    type: "thread-output",
    threadId: THREAD_ID,
    data,
    outputLength,
    terminalInstanceId: "terminal-perf",
    terminalColumns: 120,
  } as SupervisorEvent;
}

function nextChunk(seed: number, chunkBytes = CHUNK_BYTES): { seed: number; data: string } {
  const next = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  const line = `[${(next % 997).toString().padStart(3, "0")}] compiled src/module-${next % 211}.ts in ${next % 97}ms\n`;
  return {
    seed: next,
    data: line.repeat(Math.ceil(chunkBytes / line.length)).slice(0, chunkBytes),
  };
}

describe("B7 scrollback flush", () => {
  it("appends and flushes terminal output inside the budget", () => {
    const template = createClosedDatabaseTemplate(nativeBindingEnv);
    const dir = mkdtempSync(join(tmpdir(), "poracode-b7-db-"));
    mkdirSync(dir, { recursive: true });
    try {
      if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
      initDatabase(template.copyInto(dir));
      const thread = { ...testThread(), id: THREAD_ID, projectId: project.id } as Thread;
      dbUpsertProject(project, 0);
      dbUpsertThread(thread, 0);
      const store = terminalScrollbackStore(getSqlite());
      const runs = perfReps();
      const appendTimes: number[] = [];
      const flushTimes: number[] = [];
      let transcriptChars = 0;

      for (let run = 0; run < runs; run += 1) {
        const persistence = new TerminalScrollbackPersistence({
          append: store.append,
          markBoundary: store.markBoundary,
          flushIntervalMs: 60_000,
        });
        let outputLength = 0;
        let seed = run * 7_919;
        const append = measure(() => {
          for (let index = 0; index < CHUNK_COUNT; index += 1) {
            const chunk = nextChunk(seed);
            seed = chunk.seed;
            outputLength += chunk.data.length;
            persistence.handle(outputEvent(outputLength, chunk.data));
          }
        }, 1);
        appendTimes.push(append.median);
        const flush = measure(() => persistence.flush(), 1);
        flushTimes.push(flush.median);
        transcriptChars += store.read(THREAD_ID)?.transcript.length ?? 0;
        persistence.flush();
      }

      const appendStats = stats(appendTimes);
      const flushStats = stats(flushTimes);
      // Small chunks amplify a per-append recount of the whole accumulated
      // batch, so this input guards the incremental accounting specifically.
      const smallAppendTimes: number[] = [];
      for (let run = 0; run < runs; run += 1) {
        const persistence = new TerminalScrollbackPersistence({
          append: store.append,
          markBoundary: store.markBoundary,
          flushIntervalMs: 60_000,
        });
        let outputLength = 0;
        let seed = run * 104_729;
        smallAppendTimes.push(
          measure(() => {
            for (let index = 0; index < SMALL_CHUNK_COUNT; index += 1) {
              const chunk = nextChunk(seed, SMALL_CHUNK_BYTES);
              seed = chunk.seed;
              outputLength += chunk.data.length;
              persistence.handle(outputEvent(outputLength, chunk.data));
            }
          }, 1).median,
        );
        persistence.flush();
      }
      const smallAppendStats = stats(smallAppendTimes);
      report("b7-scrollback-flush", {
        inputs: {
          chunks: CHUNK_COUNT,
          chunkBytes: CHUNK_BYTES,
          smallChunks: SMALL_CHUNK_COUNT,
          smallChunkBytes: SMALL_CHUNK_BYTES,
          runs,
        },
        appendMs: appendStats,
        flushMs: flushStats,
        smallChunkAppendMs: smallAppendStats,
        transcriptChars: transcriptChars / runs,
      });
      // Baseline at B7 start: ~11.5 ms append, ~0.3 ms flush. Budgets are
      // ~3x + CI headroom; incremental byte accounting must stay under this.
      expect(appendStats.median).toBeLessThan(200);
      expect(flushStats.median).toBeLessThan(50);
      expect(smallAppendStats.median).toBeLessThan(200);
      expect(store.read(THREAD_ID)?.transcript.length).toBeGreaterThan(CHUNK_BYTES);
    } finally {
      closeDatabase();
      delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
      rmSync(dir, { recursive: true, force: true });
      template.cleanup();
    }
  });

  it.skipIf(!hostDbWriter)(
    "posts scrollback appends to the Rust writer without blocking the caller",
    async () => {
      const template = createClosedDatabaseTemplate(nativeBindingEnv);
      const dir = mkdtempSync(join(tmpdir(), "poracode-b7-rust-db-"));
      mkdirSync(dir, { recursive: true });
      const dbPath = template.copyInto(dir);
      if (!hostDbWriter) throw new Error("poracode-hostdb-writer is not available.");
      let writerToClose: AsyncDatabaseWrites | undefined;
      try {
        if (nativeBindingEnv) {
          process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
        }
        initDatabase(dbPath);
        const thread = { ...testThread(), id: THREAD_ID, projectId: project.id } as Thread;
        dbUpsertProject(project, 0);
        dbUpsertThread(thread, 0);
        const store = terminalScrollbackStore(getSqlite());
        // Start the separate writer after migration and fixture writes release SQLite.
        const writer = new AsyncDatabaseWrites(dbPath, hostDbWriter);
        writerToClose = writer;
        await vi.waitUntil(() => writer.isReady, { timeout: 10_000 });
        const persistence = new TerminalScrollbackPersistence({
          // Any synchronous fallback here would throw: the async writer must
          // own the append path for this test to pass.
          append: () => {
            throw new Error("sync scrollback append must not run with an async writer");
          },
          resolveAsyncWriter: () => writer,
          flushIntervalMs: 60_000,
        });
        let outputLength = 0;
        let seed = 7_919;
        const append = measure(() => {
          for (let index = 0; index < CHUNK_COUNT; index += 1) {
            const chunk = nextChunk(seed);
            seed = chunk.seed;
            outputLength += chunk.data.length;
            persistence.handle(outputEvent(outputLength, chunk.data));
          }
        }, 1);
        // Dispatching must only serialize batches and write to the writer's
        // stdin; the SQLite transaction runs in the helper process.
        const dispatchStart = performance.now();
        persistence.flush();
        const dispatchMs = performance.now() - dispatchStart;
        // A FIFO ping proves every posted append committed before the read.
        await writer.executeOp("ping", {});
        await vi.waitFor(() => expect(persistence.getPendingBytes()).toBe(0));
        const record = store.read(THREAD_ID);
        report("b7-scrollback-async-writer", {
          inputs: { chunks: CHUNK_COUNT, chunkBytes: CHUNK_BYTES },
          appendMs: stats([append.median]),
          flushDispatchMs: stats([dispatchMs]),
          transcriptChars: record?.transcript.length ?? 0,
          outputLength: record?.outputLength ?? 0,
        });
        expect(append.median).toBeLessThan(200);
        expect(dispatchMs).toBeLessThan(50);
        expect(record?.transcript.length).toBeGreaterThan(CHUNK_BYTES);
        expect(record?.outputLength).toBe(outputLength);
      } finally {
        await writerToClose?.close();
        closeDatabase();
        delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
        rmSync(dir, { recursive: true, force: true });
        template.cleanup();
      }
    },
  );
});
