/**
 * B6 — thread status change sort order.
 *
 * Baseline (RESULTS.md): 1,000 threads = 2.80 ms/call, 10,000 = 23.5 ms.
 * Single-row `SELECT sort_order FROM threads WHERE id = ?` target: < 1 ms/call
 * at 10,000 threads.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type SqliteDatabase from "@/shared/sqliteCompat";
import { tryResolveHostDbWriterBinary } from "@/shared/host/db/rustWriter";
import { createMigratedTestDb } from "../../tests/fixtures/hostdTestFixture";
import { measure, perfReps, report, sized } from "./benchUtil";

const hasHostDbWriter = tryResolveHostDbWriterBinary() !== null;

const AGENTS = ["claude", "codex", "gemini", "opencode"] as const;
const STATUSES = ["idle", "working", "needs_reply", "error"] as const;

function dbGetThreadSortOrder(db: SqliteDatabase, id: string): number {
  const row = db
    .prepare<[string], { sort_order: number }>("SELECT sort_order FROM threads WHERE id = ?")
    .get(id);
  return row?.sort_order ?? 0;
}

function dbGetThreads(db: SqliteDatabase): Array<{ id: string; sortOrder: number }> {
  return db
    .prepare<[], { id: string; sort_order: number }>(
      "SELECT id, sort_order FROM threads ORDER BY sort_order ASC, rowid ASC",
    )
    .all()
    .map((row) => ({ id: row.id, sortOrder: row.sort_order }));
}

function sortOrderForThread(
  threads: readonly { id: string; sortOrder: number }[],
  id: string,
): number {
  return threads.find((t) => t.id === id)?.sortOrder ?? 0;
}

describe.skipIf(!hasHostDbWriter)("B6 thread status sort order", () => {
  it("keeps one status-change rank inside 1 ms at 10,000 threads", () => {
    const threadCount = sized(1_000, 10_000);
    const calls = sized(10, 30);
    const runs = perfReps();
    const dir = mkdtempSync(join(tmpdir(), "poracode-b6-db-"));
    const dbPath = join(dir, "state.sqlite");
    const db = createMigratedTestDb(dbPath);
    try {
      db.pragma("journal_mode = WAL");
      db.prepare(
        "INSERT INTO projects (id, name, location_kind, location_path, created_at) VALUES (?, ?, 'posix', ?, ?)",
      ).run("project-1", "Repo", "/repo", "2026-01-01T00:00:00.000Z");

      const insert = db.prepare(
        "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, session_ref, worktree_path, worktree_branch, sort_order, created_at, updated_at, last_turn_started_at, last_turn_ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const ids: string[] = [];
      db.transaction(() => {
        for (let index = 0; index < threadCount; index += 1) {
          const created = new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString();
          const id = `thread-${index.toString(36).padStart(6, "0")}-${(index * 2654435761) % 1_000_000}`;
          ids.push(id);
          insert.run(
            id,
            "project-1",
            `Investigate flaky ${["sidebar", "terminal", "git panel", "composer"][index % 4]} behaviour #${index}`,
            AGENTS[index % AGENTS.length],
            JSON.stringify({
              model: index % 2 ? "gpt-5" : "claude-sonnet-4-5",
              effort: "high",
              permissionMode: "default",
            }),
            STATUSES[index % STATUSES.length],
            STATUSES[index % STATUSES.length],
            JSON.stringify({
              providerSessionId: `session-${index}-${"a".repeat(24)}`,
              discoveredAt: created,
            }),
            `/repo/.poracode/worktrees/worktree-${index % 40}`,
            `poracode/branch-${index % 40}`,
            Math.floor(((index * 7) % threadCount) / 3),
            created,
            created,
            created,
            created,
          );
        }
      })();
      const targets = Array.from(
        { length: calls },
        (_, index) => ids[(index * 7919) % ids.length]!,
      );
      const reference = dbGetThreads(db);
      for (const id of targets) {
        expect(dbGetThreadSortOrder(db, id)).toBe(sortOrderForThread(reference, id));
      }

      const singleRow = measure(() => {
        for (const id of targets) dbGetThreadSortOrder(db, id);
      }, runs);
      const perCall = singleRow.median / calls;
      const fullTable = measure(() => {
        for (const id of targets) sortOrderForThread(dbGetThreads(db), id);
      }, runs);
      report("b6-thread-status-sort", {
        inputs: { threads: threadCount, calls, runs },
        singleRowMsPerCall: singleRow.median / calls,
        fullTableMsPerCall: fullTable.median / calls,
      });
      expect(perCall).toBeLessThan(1);
    } finally {
      if (db.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
