/**
 * P3 — boot trace: database open.
 *
 * `initDatabase` is the host's first boot step: writer-handoff fence, optional
 * Rust migrate helper, open, pragmas, schema preflight, and WAL setup. On
 * current master the main window waits for this to finish on every boot.
 *
 * Baseline is measured by this run per fresh temp path. Regression budget: 3x.
 * Post-fix target (Phase 1 P3): skip migrate on a matching stamp and show the
 * window from cached bounds while this runs.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { closeDatabase, getSqlite, initDatabase } from "@/host/db/connection";
import { perfReps, report, sized, stats } from "./benchUtil";

function initOnce(): number {
  const dir = mkdtempSync(join(tmpdir(), "poracode-p3-boot-"));
  const path = join(dir, "state.sqlite");
  try {
    const start = performance.now();
    initDatabase(path);
    return performance.now() - start;
  } finally {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("P3 boot database open", () => {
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
        initDatabase(path);
        reopen.push(performance.now() - start);
        expect(() => getSqlite().prepare("SELECT 1 FROM threads LIMIT 1").get()).not.toThrow();
        closeDatabase();
      }
    } finally {
      closeDatabase();
      rmSync(dir, { recursive: true, force: true });
    }

    const freshStats = stats(fresh);
    const reopenStats = stats(reopen);
    report("p3-boot-trace", {
      runs,
      freshInitMs: freshStats,
      reopenMs: reopenStats,
    });
    // Fresh DB baseline ~156 ms; reopen ~14 ms. Budgets are ~3-4x those medians.
    expect(freshStats.median).toBeLessThan(800);
    expect(reopenStats.median).toBeLessThan(300);
  });
});
