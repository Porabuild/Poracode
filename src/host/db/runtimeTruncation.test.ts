import { dbAppendThreadCompletedTurn } from "@/host/db/runtimeMutations.testFixtures";
import "@/host/db/nativeReads.testFixtures";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDatabase, getSqlite, initDatabase } from "./connection";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "./migratedDatabase.testFixtures";
import { onProjectThreadDataChanged } from "./projectThreadChanges";
import { dbGetThread } from "./projectsThreads.testFixtures";
import { dbUpsertThread } from "./threadWrites.testFixtures";
import { dbUpsertProject } from "./projectWrites.testFixtures";
import { dbTruncateThreadRuntimeAfter } from "@/host/db/runtimeTruncation.testFixtures";
import {
  dbApplyThreadRuntimeEvents,
  dbFlushThreadRuntimeWrites,
  dbGetThreadRuntimeItems,
} from "./runtimeItems";
import { dbGetThreadCompletedTurns } from "./runtimeReferenceReads.testFixtures";
import { nativeBindingEnv, sqliteAvailable, testThread } from "./runtimeItems.testFixtures";

describe.skipIf(!sqliteAvailable)("dbTruncateThreadRuntimeAfter mutation contract", () => {
  let dir: string;
  let template: ClosedDatabaseTemplate;

  beforeAll(() => {
    template = createClosedDatabaseTemplate(nativeBindingEnv);
    return () => template.cleanup();
  });

  beforeEach(() => {
    if (nativeBindingEnv) {
      process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    }
    dir = mkdtempSync(join(tmpdir(), "poracode-truncate-db-test-"));
    initDatabase(template.copyInto(dir));
    dbUpsertProject(
      {
        id: "project-1",
        name: "Test project",
        location: { kind: "posix", path: "/tmp/project" },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      0,
    );
    dbUpsertThread(testThread(), 0);
  });

  afterEach(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  function seedItems(ids: string[]): void {
    dbApplyThreadRuntimeEvents(
      "thread-1",
      ids.map((itemId) => ({
        type: "item.started" as const,
        threadId: "thread-1",
        itemId,
        itemType: "assistant_message" as const,
      })),
    );
  }

  function appendTurn(anchorItemId: string | null, index: number): void {
    dbAppendThreadCompletedTurn("thread-1", {
      startedAt: `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
      endedAt: `2026-01-01T00:00:${String(index).padStart(2, "0")}.500Z`,
      anchorItemId,
    });
  }

  it("is an absolute no-op when the checkpoint does not exist", async () => {
    seedItems(["item-a", "item-b"]);
    appendTurn("item-b", 0);

    expect(dbTruncateThreadRuntimeAfter("thread-1", "missing-item")).toEqual({
      truncated: false,
      removedCompletedTurnAnchors: [],
    });
    expect((await dbGetThreadRuntimeItems("thread-1")).map((item) => item.id)).toEqual([
      "item-a",
      "item-b",
    ]);
    expect(dbGetThreadCompletedTurns("thread-1")).toHaveLength(1);
  });

  it("is an absolute no-op when the checkpoint is already the last item, leaving orphan turns untouched", async () => {
    // Orphaned turn: its anchor is not in the transcript (removed by an
    // earlier mutation). A truncate that removes no tail items must not clean
    // it up or report it — the reported metadata must never diverge from the
    // rows this call actually deleted.
    seedItems(["item-a", "item-b"]);
    appendTurn("item-b", 0);
    appendTurn("removed-elsewhere", 1);

    expect(dbTruncateThreadRuntimeAfter("thread-1", "item-b")).toEqual({
      truncated: false,
      removedCompletedTurnAnchors: [],
    });
    expect((await dbGetThreadRuntimeItems("thread-1")).map((item) => item.id)).toEqual([
      "item-a",
      "item-b",
    ]);
    expect(dbGetThreadCompletedTurns("thread-1")).toHaveLength(2);
  });

  it("removes exactly the tail items and the completed turns anchored on them", async () => {
    seedItems(["item-a", "item-b", "item-c", "item-d"]);
    appendTurn("item-a", 0);
    appendTurn("item-c", 1);
    appendTurn("item-d", 2);

    expect(dbTruncateThreadRuntimeAfter("thread-1", "item-b")).toEqual({
      truncated: true,
      removedCompletedTurnAnchors: ["item-c", "item-d"],
    });
    expect((await dbGetThreadRuntimeItems("thread-1")).map((item) => item.id)).toEqual([
      "item-a",
      "item-b",
    ]);
    expect(dbGetThreadCompletedTurns("thread-1").map((turn) => turn.anchorItemId)).toEqual([
      "item-a",
    ]);
  });

  it("does not report or delete turns orphaned by earlier mutations during a real truncation", async () => {
    seedItems(["item-a", "item-b", "item-c"]);
    appendTurn("item-c", 0);
    appendTurn("removed-elsewhere", 1);

    expect(dbTruncateThreadRuntimeAfter("thread-1", "item-a")).toEqual({
      truncated: true,
      removedCompletedTurnAnchors: ["item-c"],
    });
    expect(dbGetThreadCompletedTurns("thread-1").map((turn) => turn.anchorItemId)).toEqual([
      "removed-elsewhere",
    ]);
  });

  it("reports an actual truncation with an empty anchor list when no turns were anchored on the tail", async () => {
    seedItems(["item-a", "item-b"]);
    appendTurn("item-a", 0);

    expect(dbTruncateThreadRuntimeAfter("thread-1", "item-a")).toEqual({
      truncated: true,
      removedCompletedTurnAnchors: [],
    });
    expect((await dbGetThreadRuntimeItems("thread-1")).map((item) => item.id)).toEqual(["item-a"]);
    expect(dbGetThreadCompletedTurns("thread-1")).toHaveLength(1);
  });
  it("handles large tails without exceeding SQLite parameter limits", async () => {
    seedItems(["checkpoint"]);
    await dbFlushThreadRuntimeWrites("thread-1");
    const sqlite = getSqlite();
    const tailCount = 40_000;
    sqlite.transaction(() => {
      sqlite
        .prepare(
          `WITH RECURSIVE tail(idx) AS (
             VALUES (0)
             UNION ALL SELECT idx + 1 FROM tail WHERE idx + 1 < ?
           )
           INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state)
           SELECT 'thread-1', 'large-' || idx, idx + 1, 'assistant_message', 'completed'
           FROM tail`,
        )
        .run(tailCount);
      // Each turn anchors to its tail item. Position zero is the checkpoint.
      sqlite.exec(
        `INSERT INTO thread_completed_turns (thread_id, idx, started_at, ended_at, anchor_item_id)
         SELECT thread_id, position - 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', item_id
         FROM thread_runtime_items WHERE thread_id = 'thread-1' AND position > 0`,
      );
    })();
    const result = dbTruncateThreadRuntimeAfter("thread-1", "checkpoint");
    expect(result.truncated).toBe(true);
    expect(result.removedCompletedTurnAnchors).toHaveLength(tailCount);
    expect((await dbGetThreadRuntimeItems("thread-1")).map((item) => item.id)).toEqual([
      "checkpoint",
    ]);
    expect(dbGetThreadCompletedTurns("thread-1")).toEqual([]);
  });

  it("rolls back turn deletion if deleting the runtime tail fails", async () => {
    seedItems(["item-a", "item-b"]);
    appendTurn("item-b", 0);
    await dbFlushThreadRuntimeWrites("thread-1");
    getSqlite().exec(
      "CREATE TRIGGER reject_truncate BEFORE DELETE ON thread_runtime_items BEGIN SELECT RAISE(ABORT, 'blocked truncate'); END",
    );
    expect(() => dbTruncateThreadRuntimeAfter("thread-1", "item-a")).toThrow("blocked truncate");
    expect((await dbGetThreadRuntimeItems("thread-1")).map((item) => item.id)).toEqual([
      "item-a",
      "item-b",
    ]);
    expect(dbGetThreadCompletedTurns("thread-1").map((turn) => turn.anchorItemId)).toEqual([
      "item-b",
    ]);
  });

  it("clears the cut-off marker together with the rewound tail", () => {
    dbUpsertThread(testThread(), 0, undefined, "error");
    seedItems(["item-a", "item-b"]);
    const changed = vi.fn<() => void>();
    const stopListening = onProjectThreadDataChanged(changed);

    expect(dbTruncateThreadRuntimeAfter("thread-1", "item-b").truncated).toBe(false);
    expect(dbGetThread("thread-1")?.interruptedTurn).toBe("error");
    expect(dbTruncateThreadRuntimeAfter("thread-1", "item-a").truncated).toBe(true);
    stopListening();

    expect(dbGetThread("thread-1")).not.toHaveProperty("interruptedTurn");
    expect(changed).toHaveBeenCalledOnce();
  });

  it("keeps the rewound tail when clearing the cut-off marker fails", async () => {
    dbUpsertThread(testThread(), 0, undefined, "error");
    seedItems(["item-a", "item-b"]);
    await dbFlushThreadRuntimeWrites("thread-1");
    expect(await dbGetThreadRuntimeItems("thread-1")).toHaveLength(2);
    getSqlite().exec(
      "CREATE TRIGGER reject_marker BEFORE UPDATE OF interrupted_turn ON threads BEGIN SELECT RAISE(ABORT, 'blocked marker'); END",
    );
    expect(() => dbTruncateThreadRuntimeAfter("thread-1", "item-a")).toThrow("blocked marker");
    expect((await dbGetThreadRuntimeItems("thread-1")).map((item) => item.id)).toEqual([
      "item-a",
      "item-b",
    ]);
    expect(dbGetThread("thread-1")?.interruptedTurn).toBe("error");
  });
});
