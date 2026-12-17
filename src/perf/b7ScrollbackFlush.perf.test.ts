/**
 * B7 — terminal scrollback append + flush.
 *
 * Baseline for the coalescing queue: ~11.5 ms append, ~0.3 ms flush for
 * 300 × 4 KiB chunks. Production persistence now streams through the Rust
 * `poracode-hostdb-writer` (`append_thread_terminal_output_v2`).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RustHostDbWriterClient, tryResolveHostDbWriterBinary } from "@/shared/host/db/rustWriter";
import { createMigratedTestDb } from "../../tests/fixtures/hostdTestFixture";
import { measure, perfReps, report, sized, stats } from "./benchUtil";

const THREAD_ID = "thread-b7";
const CHUNK_BYTES = 4 * 1024;
const CHUNK_COUNT = sized(300, 1_200);
const SMALL_CHUNK_BYTES = 128;
const SMALL_CHUNK_COUNT = sized(9_600, 38_400);
const hostDbWriter = tryResolveHostDbWriterBinary();

function nextChunk(seed: number, chunkBytes = CHUNK_BYTES): { seed: number; data: string } {
  const next = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  const line = `[${(next % 997).toString().padStart(3, "0")}] compiled src/module-${next % 211}.ts in ${next % 97}ms\n`;
  return {
    seed: next,
    data: line.repeat(Math.ceil(chunkBytes / line.length)).slice(0, chunkBytes),
  };
}

class CoalescedScrollbackQueue {
  private readonly pending = new Map<
    string,
    { chunks: string[]; bytes: number; outputLength: number }
  >();

  append(threadId: string, data: string, outputLength: number): void {
    const entry = this.pending.get(threadId);
    if (entry) {
      entry.chunks.push(data);
      entry.bytes += Buffer.byteLength(data, "utf8");
      entry.outputLength = outputLength;
    } else {
      this.pending.set(threadId, {
        chunks: [data],
        bytes: Buffer.byteLength(data, "utf8"),
        outputLength,
      });
    }
  }

  flush(sink: (threadId: string, data: string, outputLength: number) => void): void {
    for (const [threadId, entry] of this.pending) {
      sink(threadId, entry.chunks.join(""), entry.outputLength);
    }
    this.pending.clear();
  }
}

describe("B7 scrollback flush", () => {
  it("coalesces and flushes terminal chunks inside the budget", () => {
    const runs = perfReps();
    const appendTimes: number[] = [];
    const flushTimes: number[] = [];
    let totalChars = 0;

    for (let run = 0; run < runs; run += 1) {
      const queue = new CoalescedScrollbackQueue();
      let outputLength = 0;
      let seed = run * 7_919;
      appendTimes.push(
        measure(() => {
          for (let index = 0; index < CHUNK_COUNT; index += 1) {
            const chunk = nextChunk(seed);
            seed = chunk.seed;
            outputLength += chunk.data.length;
            queue.append(THREAD_ID, chunk.data, outputLength);
          }
        }, 1).median,
      );
      flushTimes.push(
        measure(() => {
          queue.flush((_id, data) => {
            totalChars += data.length;
          });
        }, 1).median,
      );
    }

    const smallAppendTimes: number[] = [];
    for (let run = 0; run < runs; run += 1) {
      const queue = new CoalescedScrollbackQueue();
      let outputLength = 0;
      let seed = run * 104_729;
      smallAppendTimes.push(
        measure(() => {
          for (let index = 0; index < SMALL_CHUNK_COUNT; index += 1) {
            const chunk = nextChunk(seed, SMALL_CHUNK_BYTES);
            seed = chunk.seed;
            outputLength += chunk.data.length;
            queue.append(THREAD_ID, chunk.data, outputLength);
          }
        }, 1).median,
      );
      queue.flush(() => {});
    }

    const appendStats = stats(appendTimes);
    const flushStats = stats(flushTimes);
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
      transcriptChars: totalChars / runs,
    });
    expect(appendStats.median).toBeLessThan(200);
    expect(flushStats.median).toBeLessThan(50);
    expect(smallAppendStats.median).toBeLessThan(200);
    expect(totalChars / runs).toBe(CHUNK_COUNT * CHUNK_BYTES);
  });

  it.skipIf(!hostDbWriter)(
    "posts scrollback appends to the Rust writer without blocking the caller",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "poracode-b7-rust-db-"));
      const dbPath = join(dir, "state.sqlite");
      const db = createMigratedTestDb(dbPath);
      let writer: RustHostDbWriterClient | undefined;
      try {
        db.pragma("journal_mode = WAL");
        db.pragma("busy_timeout = 5000");
        db.prepare(
          "INSERT INTO projects (id, name, location_kind, location_path, created_at) VALUES (?, ?, 'posix', ?, ?)",
        ).run("project-1", "Repo", "/repo", "2026-01-01T00:00:00.000Z");
        db.prepare(
          "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) VALUES (?, ?, ?, 'codex', '{}', 'idle', 'none', ?, ?)",
        ).run(
          THREAD_ID,
          "project-1",
          "Scrollback",
          "2026-01-01T00:00:00.000Z",
          "2026-01-01T00:00:00.000Z",
        );

        writer = new RustHostDbWriterClient(dbPath, undefined, { binaryPath: hostDbWriter! });
        await writer.exec("ping", {});

        const queue = new CoalescedScrollbackQueue();
        let outputLength = 0;
        let seed = 7_919;
        const append = measure(() => {
          for (let index = 0; index < CHUNK_COUNT; index += 1) {
            const chunk = nextChunk(seed);
            seed = chunk.seed;
            outputLength += chunk.data.length;
            queue.append(THREAD_ID, chunk.data, outputLength);
          }
        }, 1);

        const pendingWrites: Promise<unknown>[] = [];
        const dispatchStart = performance.now();
        queue.flush((threadId, data, length) => {
          pendingWrites.push(
            writer!.exec("append_thread_terminal_output_v2", {
              threadId,
              data,
              outputLength: length,
            }),
          );
        });
        const dispatchMs = performance.now() - dispatchStart;
        await Promise.all(pendingWrites);
        await writer.exec("ping", {});

        const row = db
          .prepare<[string], { output_length: number; stored_chars: number }>(
            "SELECT output_length, stored_chars FROM thread_terminal_scrollback WHERE thread_id = ?",
          )
          .get(THREAD_ID);
        report("b7-scrollback-async-writer", {
          inputs: { chunks: CHUNK_COUNT, chunkBytes: CHUNK_BYTES },
          appendMs: stats([append.median]),
          flushDispatchMs: stats([dispatchMs]),
          storedChars: row?.stored_chars ?? 0,
          outputLength: row?.output_length ?? 0,
        });
        expect(append.median).toBeLessThan(200);
        expect(dispatchMs).toBeLessThan(50);
        expect(row?.stored_chars).toBeGreaterThan(CHUNK_BYTES);
        expect(row?.output_length).toBe(outputLength);
      } finally {
        await writer?.shutdown();
        if (db.open) db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
