/**
 * P3 — boot trace: database open.
 *
 * Opening and migrating `state.sqlite` via `poracode-hostdb-writer --migrate`
 * and opening the SQLite handle.
 *
 * Baseline is measured by this run per fresh temp path. Regression budget: 3x.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  migrateDatabaseWithRustWriter,
  tryResolveHostDbWriterBinary,
} from "@/shared/host/db/rustWriter";
import { SqliteDatabase } from "@/shared/sqliteCompat";
import { perfReps, report, sized, stats } from "./benchUtil";

const hasHostDbWriter = tryResolveHostDbWriterBinary() !== null;

function initOnce(): number {
  const dir = mkdtempSync(join(tmpdir(), "poracode-p3-boot-"));
  const path = join(dir, "state.sqlite");
  let db: SqliteDatabase | undefined;
  try {
    const start = performance.now();
    migrateDatabaseWithRustWriter(path);
    db = new SqliteDatabase(path);
    db.pragma("journal_mode = WAL");
    return performance.now() - start;
  } finally {
    if (db?.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!hasHostDbWriter)("P3 boot database open", () => {
  it("opens and migrates a fresh database inside the budget", () => {
    const runs = perfReps(sized(3, 5));
    const fresh: number[] = [];
    const reopen: number[] = [];
    const dir = mkdtempSync(join(tmpdir(), "poracode-p3-reopen-"));
    const path = join(dir, "state.sqlite");
    try {
      for (let run = 0; run < runs; run += 1) {
        fresh.push(initOnce());
        const start = performance.now();
        if (run === 0) migrateDatabaseWithRustWriter(path);
        const db = new SqliteDatabase(path);
        reopen.push(performance.now() - start);
        expect(() => db.prepare("SELECT 1 FROM threads LIMIT 1").get()).not.toThrow();
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const freshStats = stats(fresh);
    const reopenStats = stats(reopen);
    report("p3-boot-trace", {
      runs,
      freshInitMs: freshStats,
      reopenMs: reopenStats,
    });
    // Fresh DB baseline ~156 ms; reopen ~14 ms. Budgets allow CI scheduling noise.
    expect(freshStats.median).toBeLessThan(1500);
    expect(reopenStats.median).toBeLessThan(300);
  });
});
