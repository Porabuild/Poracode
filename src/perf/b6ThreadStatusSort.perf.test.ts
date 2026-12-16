/**
 * B6 — thread status change sort order.
 *
 * `src/host/remote/server/threadStatePersistence.ts` used to call
 * `sortOrderForThread(dbGetThreads(), threadId)` on every status change, which
 * hydrates every thread row just to rank one. The production path now calls
 * `dbGetThreadSortOrder`, a single-row rank query.
 *
 * Baseline (RESULTS.md): 1,000 threads = 2.80 ms/call, 10,000 = 23.5 ms.
 * Post-fix target: < 1 ms/call at 10,000 threads.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import { closeDatabase, getSqlite, initDatabase } from "@/host/db/connection";
import { createClosedDatabaseTemplate } from "@/host/db/migratedDatabase.testFixtures";
import { dbGetThreads, dbGetThreadSortOrder } from "@/host/db/projectsThreads.testFixtures";
import { dbUpsertThread } from "@/host/db/threadWrites.testFixtures";
import { dbUpsertProject } from "@/host/db/projectWrites.testFixtures";
import { nativeBindingEnv, testThread } from "@/host/db/runtimeItems.testFixtures";
import { sortOrderForThread } from "@/host/remote/server/snapshots";
import { measure, perfReps, report, sized } from "./benchUtil";

const project: Project = {
  id: "project-1",
  name: "Repo",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-01-01T00:00:00.000Z",
};

const AGENTS = ["claude", "codex", "gemini", "opencode"] as const;
const STATUSES = ["idle", "working", "needs_reply", "error"] as const;

function realisticThread(index: number): Thread {
  const created = new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString();
  return {
    ...testThread(),
    id: `thread-${index.toString(36).padStart(6, "0")}-${(index * 2654435761) % 1_000_000}`,
    projectId: project.id,
    title: `Investigate flaky ${["sidebar", "terminal", "git panel", "composer"][index % 4]} behaviour #${index}`,
    agentKind: AGENTS[index % AGENTS.length],
    config: {
      model: index % 2 ? "gpt-5" : "claude-sonnet-4-5",
      effort: "high",
      permissionMode: "default",
    } as Thread["config"],
    status: STATUSES[index % STATUSES.length],
    attention: STATUSES[index % STATUSES.length],
    sessionRef: {
      providerSessionId: `session-${index}-${"a".repeat(24)}`,
      discoveredAt: created,
    },
    worktreePath: `/repo/.poracode/worktrees/worktree-${index % 40}`,
    worktreeBranch: `poracode/branch-${index % 40}`,
    createdAt: created,
    updatedAt: created,
    lastTurnStartedAt: created,
    lastTurnEndedAt: created,
  } as Thread;
}

describe("B6 thread status sort order", () => {
  it("keeps one status-change rank inside 1 ms at 10,000 threads", () => {
    const threadCount = sized(1_000, 10_000);
    const calls = sized(10, 30);
    const runs = perfReps();
    const template = createClosedDatabaseTemplate(nativeBindingEnv);
    const dir = mkdtempSync(join(tmpdir(), "poracode-b6-db-"));
    mkdirSync(dir, { recursive: true });
    try {
      if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
      initDatabase(template.copyInto(dir));
      dbUpsertProject(project, 0);
      const ids: string[] = [];
      getSqlite().transaction(() => {
        for (let index = 0; index < threadCount; index += 1) {
          const thread = realisticThread(index);
          ids.push(thread.id);
          dbUpsertThread(thread, Math.floor(((index * 7) % threadCount) / 3));
        }
      })();
      const targets = Array.from(
        { length: calls },
        (_, index) => ids[(index * 7919) % ids.length]!,
      );
      const reference = dbGetThreads();
      for (const id of targets) {
        expect(dbGetThreadSortOrder(id)).toBe(sortOrderForThread(reference, id));
      }

      const singleRow = measure(() => {
        for (const id of targets) dbGetThreadSortOrder(id);
      }, runs);
      const perCall = singleRow.median / calls;
      // Baseline comparator, reported only; it is the removed full-table read.
      const fullTable = measure(() => {
        for (const id of targets) sortOrderForThread(dbGetThreads(), id);
      }, runs);
      report("b6-thread-status-sort", {
        inputs: { threads: threadCount, calls, runs },
        singleRowMsPerCall: singleRow.median / calls,
        fullTableMsPerCall: fullTable.median / calls,
      });
      // 10,000-thread baseline was 23.5 ms/call; the single-row query is ~0.15 ms.
      expect(perCall).toBeLessThan(1);
    } finally {
      closeDatabase();
      delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
      rmSync(dir, { recursive: true, force: true });
      template.cleanup();
    }
  });
});
