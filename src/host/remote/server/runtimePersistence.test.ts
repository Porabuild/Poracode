import { dbTouchThreadUpdatedAt } from "@/host/db/catalogIntents";
import { startNativeTestWriter } from "@/host/db/nativeWriter.testFixtures";
import "@/host/remote/server/threadControls.testFixtures";
import { dbMarkLiveThreadsInactive } from "@/host/db/liveThreads.testFixtures";
import "@/host/db/nativeReads.testFixtures";
import {
  enableAsyncDatabaseWrites,
  startManagedDatabase,
  getAsyncDatabaseWrites,
  closeAsyncDatabaseWrites,
} from "@/host/db/asyncWrites";
import { resolveHostDbWriterBinary } from "@/host/db/rustWriter";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "@/shared/sqliteCompat";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "@/shared/contracts";
import { BackendHostCore } from "@/backend/BackendHostCore";
import { inactivateLiveThreads } from "@/backend/inactivateLiveThreads.testFixtures";
import { nativeBindingEnv, sqliteAvailable, testThread } from "@/host/db/runtimeItems.testFixtures";
import { closeDatabase, getSqlite, initDatabase } from "@/host/db/connection";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "@/host/db/migratedDatabase.testFixtures";
import * as projectsThreads from "@/host/db/projectsThreads";
import { dbGetThread } from "@/host/db/projectsThreads.testFixtures";
import { dbUpsertThread } from "@/host/db/threadWrites.testFixtures";
import { dbUpsertProject } from "@/host/db/projectWrites.testFixtures";
import {
  dbApplyThreadRuntimeEvents,
  dbFlushThreadRuntimeWrites,
  dbGetThreadRuntimeItems,
  dbReplaceThreadRuntimeSnapshot,
} from "@/host/db/runtimeItems";
import {
  getRuntimeDurableGapPendingThreadIds,
  getRuntimePersistenceSample,
  getRuntimePersistenceState,
  attachRuntimePersistenceDurableGapFromCurrentConnection,
  armRuntimeThreadForLaunch,
  barrierRuntimeWrites,
  runtimePersistenceController,
} from "@/host/db/runtimePersistenceRuntime";
import { withPendingInterruptedTurn, withPendingThreadActivity } from "./pendingInterruptedTurns";
import { persistSupervisorEvent, resetDeferredThreadResetsForTests } from "./runtimePersistence";

const THREAD_ID = "thread-1";

function started(): RuntimeEvent {
  return {
    type: "item.started",
    threadId: THREAD_ID,
    itemId: "a",
    itemType: "command_execution",
  } as RuntimeEvent;
}

function delta(text: string): RuntimeEvent {
  return {
    type: "content.delta",
    threadId: THREAD_ID,
    itemId: "a",
    stream: "command_output",
    delta: text,
  } as RuntimeEvent;
}

describe.skipIf(!sqliteAvailable)("persistSupervisorEvent failure contract", () => {
  let dir: string;
  let template: ClosedDatabaseTemplate;

  beforeAll(() => {
    template = createClosedDatabaseTemplate(nativeBindingEnv);
    return () => template.cleanup();
  });

  beforeEach(() => {
    const nativeDbGetThread = projectsThreads.dbGetThread;
    vi.spyOn(projectsThreads, "dbGetThread").mockImplementation(
      (threadId: string, view: "activity") =>
        getAsyncDatabaseWrites()?.required
          ? nativeDbGetThread(threadId, view)
          : dbGetThread(threadId, view),
    );
    if (nativeBindingEnv) {
      process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    }
    dir = mkdtempSync(join(tmpdir(), "poracode-runtime-persistence-test-"));
    initDatabase(template.copyInto(dir));
    dbUpsertProject(
      {
        id: "project-1",
        name: "Persistence project",
        location: { kind: "posix", path: "/tmp/project" },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      0,
    );
    dbUpsertThread(testThread(), 0);
    resetDeferredThreadResetsForTests();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await closeAsyncDatabaseWrites();
    getSqlite().pragma("query_only = OFF");
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
    vi.restoreAllMocks();
  });

  it("drains the native state change and its completed turn before writer close", async () => {
    const path = join(dir, "state.sqlite");
    await startManagedDatabase(path, resolveHostDbWriterBinary(), ["--serve", "--database", path]);
    try {
      await vi.waitUntil(() => getAsyncDatabaseWrites() !== null, { timeout: 5000 });
      const writer = getAsyncDatabaseWrites()!;
      const execute = vi.spyOn(writer, "executeOp");
      const state = {
        type: "thread-state",
        threadId: THREAD_ID,
        attention: "none",
        canResumeWithConfig: true,
      } as const;
      persistSupervisorEvent({ ...state, status: "working" });
      await runtimePersistenceController.drainControlOperations();
      expect(dbGetThread(THREAD_ID)?.status).toBe("working");
      persistSupervisorEvent({
        type: "thread-runtime-event",
        threadId: THREAD_ID,
        event: started(),
      });
      persistSupervisorEvent({ ...state, status: "idle" });
      await runtimePersistenceController.drainControlOperations();
      expect(execute).toHaveBeenCalledWith(
        "persist_thread_state",
        expect.objectContaining({ status: "idle" }),
      );
      expect(dbGetThread(THREAD_ID)?.status).toBe("idle");
      expect(
        getSqlite().prepare("SELECT anchor_item_id FROM thread_completed_turns").all(),
      ).toEqual([{ anchor_item_id: "a" }]);
    } finally {
      await closeAsyncDatabaseWrites();
    }
  });

  it("retries real SQLite writer contention with ordered usage and transcript custody", async () => {
    attachRuntimePersistenceDurableGapFromCurrentConnection();
    armRuntimeThreadForLaunch(THREAD_ID);
    const sqlite = getSqlite();
    const blocker = new Database(
      join(dir, "state.sqlite"),
      nativeBindingEnv ? { nativeBinding: nativeBindingEnv } : {},
    );
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const usage = (counter: number): RuntimeEvent => ({
      type: "usage.spent",
      threadId: THREAD_ID,
      usage: {
        counterKind: "cumulative",
        counter,
        scopeId: "contention",
        epoch: 0,
        sampleId: `cumulative-${counter}`,
      },
    });
    const call: RuntimeEvent = {
      type: "usage.spent",
      threadId: THREAD_ID,
      usage: {
        counterKind: "per-call",
        counter: 50,
        scopeId: "contention-call",
        epoch: 0,
        sampleId: "call-once",
      },
    };
    try {
      blocker.exec("BEGIN IMMEDIATE");
      expect(
        persistSupervisorEvent({
          type: "thread-runtime-events",
          threadId: THREAD_ID,
          events: [started(), delta("before"), usage(1000)],
        }),
      ).toMatchObject({ kind: "publish" });
      expect(barrierRuntimeWrites(THREAD_ID)).toMatchObject({
        kind: "degraded",
        errorClass: "retryable",
        error: { code: "SQLITE_BUSY" },
      });
      expect(errors).toHaveBeenCalled();
      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM thread_runtime_items").get()).toEqual({
        n: 0,
      });
      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM usage_events").get()).toEqual({ n: 0 });
      expect(
        persistSupervisorEvent({
          type: "thread-runtime-events",
          threadId: THREAD_ID,
          events: [delta("after"), usage(1200), call, call],
        }),
      ).toMatchObject({ kind: "publish" });
      expect(getRuntimePersistenceSample()?.pendingEvents).toBe(7);
      blocker.exec("COMMIT");
      await expect.poll(() => getRuntimePersistenceSample()?.pendingEvents).toBe(0);
      expect((await dbGetThreadRuntimeItems(THREAD_ID))[0]?.streams.command_output).toBe(
        "beforeafter",
      );
      expect(sqlite.prepare("SELECT SUM(value) AS n FROM usage_events").get()).toEqual({ n: 250 });
      expect(
        persistSupervisorEvent({
          type: "thread-runtime-events",
          threadId: THREAD_ID,
          events: [usage(1000), usage(1200), call],
        }),
      ).toMatchObject({ kind: "publish" });
      await dbFlushThreadRuntimeWrites(THREAD_ID);
      expect(sqlite.prepare("SELECT SUM(value) AS n FROM usage_events").get()).toEqual({ n: 250 });
      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM usage_token_samples").get()).toEqual({
        n: 1,
      });
    } finally {
      if (blocker.inTransaction) blocker.exec("ROLLBACK");
      blocker.close();
    }
  });

  it("never throws into the supervisor handler and refuses to accept without durable evidence", async () => {
    const sqlite = getSqlite();
    sqlite.pragma("query_only = ON");
    // B1 arm-before-accept: with storage read-only the boot cannot arm, so the
    // batch is withheld and NOT accepted (no shorter transcript can be
    // published); the failed exact gap is a bounded pending obligation.
    const outcome = persistSupervisorEvent({
      type: "thread-runtime-events",
      threadId: THREAD_ID,
      events: [started(), delta("kept")],
    });
    expect(outcome).toMatchObject({ kind: "withhold", reason: "refused", threadIds: [THREAD_ID] });
    expect(getRuntimePersistenceSample()?.pendingEvents).toBe(0);
    expect(getRuntimeDurableGapPendingThreadIds()).toContain(THREAD_ID);

    // Storage recovers: only the authoritative rebase repairs the explicit
    // refusal, and the pending obligation is superseded by it.
    sqlite.pragma("query_only = OFF");
    await dbReplaceThreadRuntimeSnapshot(THREAD_ID, [], [], null);
    expect(getRuntimeDurableGapPendingThreadIds()).toEqual([]);
    expect(await dbGetThreadRuntimeItems(THREAD_ID)).toEqual([]);
  });

  it("defers a thread reset over a typed-degraded barrier and applies it after recovery", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    dbApplyThreadRuntimeEvents(THREAD_ID, [started(), delta("before reset")]);
    await dbFlushThreadRuntimeWrites(THREAD_ID);
    expect(await dbGetThreadRuntimeItems(THREAD_ID)).toHaveLength(1);

    const sqlite = getSqlite();
    sqlite.pragma("query_only = ON");
    const published: string[] = [];
    // The reset supersedes earlier data but must not discard uncommitted
    // accepted events; with a failing storage path it is deferred, not applied
    // and not published.
    expect(() =>
      persistSupervisorEvent(
        { type: "thread-reset", threadId: THREAD_ID },
        {
          publishDeferredEvent: (event) => {
            published.push(event.type);
          },
        },
      ),
    ).not.toThrow();

    // First attempt fails against the read-only database. The typed barrier
    // degradation must stay `degraded` (storage), never escalate to `refusing`.
    await vi.advanceTimersByTimeAsync(10);
    expect(published).toEqual([]);
    expect(getRuntimePersistenceState()).toMatchObject({
      state: "degraded",
      errorClass: "storage",
    });
    expect(sqlite.pragma("query_only", { simple: true })).toBe(1);

    sqlite.pragma("query_only = OFF");
    // The retrying control op applies the rebase and publishes it exactly once.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(published).toEqual(["thread-reset"]);
    expect(await dbGetThreadRuntimeItems(THREAD_ID)).toHaveLength(0);
    expect(getRuntimePersistenceState()?.state).not.toBe("refusing");
  });

  it.each([
    { reported: "error" as const, stored: "error" },
    { reported: null, stored: undefined },
  ])(
    "keeps a reported cut-off marker ($reported) when a newer state replaces its queued write",
    async ({ reported, stored }) => {
      vi.useFakeTimers();
      dbUpsertThread(testThread(), 0, undefined, "restart");
      const state = {
        type: "thread-state",
        threadId: THREAD_ID,
        attention: "none",
        canResumeWithConfig: true,
      } as const;
      persistSupervisorEvent({ ...state, status: "error", interruptedTurn: reported });
      persistSupervisorEvent({ ...state, status: "idle" });
      // Reads made before the row write lands already show the reported marker.
      expect(withPendingInterruptedTurn(dbGetThread(THREAD_ID)!).interruptedTurn).toBe(stored);
      await vi.advanceTimersByTimeAsync(10);
      expect(dbGetThread(THREAD_ID)).toMatchObject({ status: "idle" });
      expect(dbGetThread(THREAD_ID)?.interruptedTurn).toBe(stored);
      expect(withPendingInterruptedTurn(dbGetThread(THREAD_ID)!)).toEqual(dbGetThread(THREAD_ID));
    },
  );

  it.each([false, true])("keeps a specific error through a rebroadcast (Stop=%s)", async (stop) => {
    vi.useFakeTimers();
    const state = {
      type: "thread-state",
      threadId: THREAD_ID,
      status: "error",
      attention: "error",
      canResumeWithConfig: true,
    } as const;
    persistSupervisorEvent({ ...state, errorMessage: "Weekly quota exhausted." });
    persistSupervisorEvent({ ...state, ...(stop ? { turnStopRequested: true } : {}) });
    await vi.advanceTimersByTimeAsync(10);
    expect(dbGetThread(THREAD_ID)?.errorMessage).toBe("Weekly quota exhausted.");
  });

  it.each([false, true])(
    "does not revive an earlier error after a retry (Stop=%s)",
    async (stop) => {
      vi.useFakeTimers();
      dbUpsertThread({ ...testThread(), status: "error", errorMessage: "Previous failure" }, 0);
      const state = {
        type: "thread-state",
        threadId: THREAD_ID,
        attention: "none",
        canResumeWithConfig: true,
      } as const;
      persistSupervisorEvent({ ...state, status: "working" });
      persistSupervisorEvent({
        ...state,
        status: "error",
        ...(stop ? { turnStopRequested: true } : {}),
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(dbGetThread(THREAD_ID)).toMatchObject({ status: "error" });
      expect(dbGetThread(THREAD_ID)).not.toHaveProperty("errorMessage");
    },
  );

  it("rejects a departed provider's failure before snapshot projection and coalescing", async () => {
    vi.useFakeTimers();
    dbUpsertThread({ ...testThread(), agentKind: "provider-b" }, 0);
    const state = {
      type: "thread-state",
      threadId: THREAD_ID,
      attention: "none",
      canResumeWithConfig: true,
    } as const;
    expect(
      persistSupervisorEvent({
        ...state,
        agentKind: "provider-a",
        status: "error",
        interruptedTurn: "error",
      }),
    ).toMatchObject({ kind: "withhold" });
    expect(withPendingInterruptedTurn(dbGetThread(THREAD_ID)!).interruptedTurn).toBeUndefined();
    persistSupervisorEvent({ ...state, agentKind: "provider-b", status: "idle" });
    await vi.advanceTimersByTimeAsync(10);
    expect(dbGetThread(THREAD_ID)).toMatchObject({ agentKind: "provider-b", status: "idle" });
    expect(dbGetThread(THREAD_ID)?.interruptedTurn).toBeUndefined();
  });

  it("persists a successor state received while the previous state awaits a worker prefix", async () => {
    vi.useFakeTimers();
    const runtime = await import("@/host/db/runtimePersistenceRuntime");
    const gate = Promise.withResolvers<number>();
    const commit = vi
      .spyOn(runtime, "commitRuntimeThreadPrefixAsync")
      .mockReturnValue(gate.promise);
    dbUpsertThread({ ...testThread(), status: "working" }, 0);
    const state = {
      type: "thread-state",
      threadId: THREAD_ID,
      attention: "none",
      canResumeWithConfig: true,
    } as const;
    persistSupervisorEvent({ ...state, status: "idle" });
    await vi.advanceTimersByTimeAsync(0);
    expect(commit).toHaveBeenCalledOnce();
    persistSupervisorEvent({ ...state, status: "error", interruptedTurn: "error" });
    gate.resolve(0);
    await vi.advanceTimersByTimeAsync(10);
    expect(dbGetThread(THREAD_ID)).toMatchObject({ status: "error", interruptedTurn: "error" });
  });

  it.each(["working", "idle"] as const)(
    "keeps accepted Stop across an immediate restart while cancellation is %s",
    async (status) => {
      vi.useFakeTimers();
      dbUpsertThread({ ...testThread(), status: "working" }, 0);
      const state = {
        type: "thread-state",
        threadId: THREAD_ID,
        attention: "none",
        canResumeWithConfig: true,
        turnStopRequested: true,
      } as const;
      persistSupervisorEvent({ ...state, status: "working", interruptedTurn: null });
      // A later status coalesces the clear while the provider winds down.
      persistSupervisorEvent({ ...state, status });
      expect(withPendingInterruptedTurn(dbGetThread(THREAD_ID)!).interruptedTurn).toBeUndefined();
      await vi.advanceTimersByTimeAsync(10);
      expect(
        getSqlite().prepare("SELECT interrupted_turn FROM threads WHERE id = ?").get(THREAD_ID),
      ).toEqual({ interrupted_turn: status === "working" ? "stopped" : null });
      expect(dbGetThread(THREAD_ID)?.interruptedTurn).toBeUndefined();
      dbMarkLiveThreadsInactive();
      expect(dbGetThread(THREAD_ID)).toMatchObject({ status: "inactive" });
      expect(dbGetThread(THREAD_ID)?.interruptedTurn).toBeUndefined();
    },
  );

  it("clears Stop intent when the next turn starts, so a later restart is recoverable", async () => {
    vi.useFakeTimers();
    dbUpsertThread({ ...testThread(), status: "idle" }, 0, undefined, "stopped");
    persistSupervisorEvent({
      type: "thread-state",
      threadId: THREAD_ID,
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
      interruptedTurn: null,
    });
    await vi.advanceTimersByTimeAsync(10);
    dbMarkLiveThreadsInactive();
    expect(dbGetThread(THREAD_ID)?.interruptedTurn).toBe("restart");
  });

  it.each([false, true])(
    "keeps Stop across reset after the first queued attempt (busy: %s)",
    async (busy) => {
      vi.useFakeTimers();
      dbUpsertThread({ ...testThread(), status: "working" }, 0);
      const write = busy
        ? vi.spyOn(getSqlite(), "transaction").mockImplementationOnce(() => {
            throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
          })
        : null;
      persistSupervisorEvent({
        type: "thread-state",
        threadId: THREAD_ID,
        status: "working",
        attention: "working",
        canResumeWithConfig: true,
        interruptedTurn: null,
        turnStopRequested: true,
      });
      // Let the first queued attempt run. A busy writer must preserve Stop
      // across recovery even before its retry is due.
      await vi.advanceTimersByTimeAsync(0);
      expect(Boolean(write?.mock.calls.length)).toBe(busy);
      write?.mockRestore();

      expect(
        getSqlite().prepare("SELECT interrupted_turn FROM threads WHERE id = ?").get(THREAD_ID),
      ).toEqual({ interrupted_turn: busy ? null : "stopped" });
      const { inactiveEvents } = inactivateLiveThreads();
      expect(inactiveEvents).toEqual([
        expect.objectContaining({ threadId: THREAD_ID, interruptedTurn: null }),
      ]);
      for (const event of inactiveEvents) persistSupervisorEvent(event);
      await vi.advanceTimersByTimeAsync(10);
      expect(dbGetThread(THREAD_ID)).toMatchObject({ status: "inactive" });
      expect(dbGetThread(THREAD_ID)).not.toHaveProperty("interruptedTurn");
    },
  );

  it("retains Stop until a not-yet-visible thread row can be written", async () => {
    vi.useFakeTimers();
    getSqlite().prepare("DELETE FROM threads WHERE id = ?").run(THREAD_ID);
    persistSupervisorEvent({
      type: "thread-state",
      threadId: THREAD_ID,
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
      interruptedTurn: null,
      turnStopRequested: true,
    });
    dbUpsertThread({ ...testThread(), status: "working" }, 0);
    await vi.advanceTimersByTimeAsync(10);
    dbMarkLiveThreadsInactive();
    expect(dbGetThread(THREAD_ID)).not.toHaveProperty("interruptedTurn");
  });

  it("does not project or coalesce a valid pending marker after provider replacement", async () => {
    vi.useFakeTimers();
    dbUpsertThread({ ...testThread(), agentKind: "provider-a" }, 0);
    const state = {
      type: "thread-state",
      threadId: THREAD_ID,
      attention: "none",
      canResumeWithConfig: true,
    } as const;
    persistSupervisorEvent({
      ...state,
      agentKind: "provider-a",
      status: "error",
      interruptedTurn: "error",
    });
    expect(withPendingInterruptedTurn(dbGetThread(THREAD_ID)!).interruptedTurn).toBe("error");
    dbUpsertThread({ ...testThread(), agentKind: "provider-b" }, 0);
    expect(withPendingInterruptedTurn(dbGetThread(THREAD_ID)!).interruptedTurn).toBeUndefined();
    persistSupervisorEvent({ ...state, agentKind: "provider-b", status: "idle" });
    await vi.advanceTimersByTimeAsync(10);
    expect(dbGetThread(THREAD_ID)?.interruptedTurn).toBeUndefined();
  });

  it("does not let a late failure overwrite the successor's already queued completion", async () => {
    vi.useFakeTimers();
    dbUpsertThread({ ...testThread(), agentKind: "provider-b", status: "working" }, 0);
    const state = {
      type: "thread-state",
      threadId: THREAD_ID,
      attention: "none",
      canResumeWithConfig: true,
    } as const;
    persistSupervisorEvent({ ...state, agentKind: "provider-b", status: "idle" });
    persistSupervisorEvent({
      ...state,
      agentKind: "provider-a",
      status: "error",
      interruptedTurn: "error",
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(dbGetThread(THREAD_ID)).toMatchObject({ status: "idle", agentKind: "provider-b" });
    expect(dbGetThread(THREAD_ID)?.interruptedTurn).toBeUndefined();
  });

  it.each(["success", "missing", "last", "failed"] as const)(
    "retires pre-rewind state only after a successful public rewind (%s)",
    async (outcome) => {
      dbUpsertThread({ ...testThread(), status: "idle" }, 0);
      dbApplyThreadRuntimeEvents(
        THREAD_ID,
        ["checkpoint", "failed-reply"].map((itemId) => ({
          type: "item.started" as const,
          threadId: THREAD_ID,
          itemId,
          itemType: "assistant_message" as const,
        })),
      );
      await dbFlushThreadRuntimeWrites(THREAD_ID);
      vi.useFakeTimers();
      const state = {
        type: "thread-state",
        threadId: THREAD_ID,
        attention: "none",
        canResumeWithConfig: true,
      } as const;
      persistSupervisorEvent({ ...state, status: "working", interruptedTurn: null });
      persistSupervisorEvent({ ...state, status: "error", interruptedTurn: "error" });
      expect(withPendingInterruptedTurn(dbGetThread(THREAD_ID)!).interruptedTurn).toBe("error");
      const onEvent = vi.fn<() => void>();
      const host = Object.assign(Object.create(BackendHostCore.prototype), {
        closing: false,
        pendingReverts: new Set<Promise<void>>(),
        supervisorClient: {
          runThreadMutation: (_id: string, run: () => Promise<unknown>) => run(),
        },
        options: { onEvent },
      }) as BackendHostCore;
      const checkpoint =
        outcome === "missing" ? "missing" : outcome === "last" ? "failed-reply" : "checkpoint";
      await enableAsyncDatabaseWrites(
        join(dir, "state.sqlite"),
        resolveHostDbWriterBinary(),
      ).waitUntilReady();
      if (outcome === "failed")
        getSqlite().exec(
          "CREATE TRIGGER reject_rewind BEFORE DELETE ON thread_runtime_items BEGIN SELECT RAISE(ABORT,'blocked rewind'); END",
        );
      let truncated = false;
      let failure: unknown;
      try {
        truncated = (await host.truncateThreadRuntime(THREAD_ID, checkpoint)).truncated;
      } catch (error) {
        failure = error;
      }
      expect(truncated).toBe(outcome === "success");
      expect(failure instanceof Error).toBe(outcome === "failed");
      const expected = outcome === "success" ? undefined : "error";
      expect(withPendingInterruptedTurn(dbGetThread(THREAD_ID)!).interruptedTurn).toBe(expected);
      expect(onEvent).toHaveBeenCalledTimes(outcome === "success" ? 1 : 0);
      await vi.advanceTimersByTimeAsync(10);
      await runtimePersistenceController.drainControlOperations();
      expect(dbGetThread(THREAD_ID)?.interruptedTurn).toBe(expected);
      // A later turn still owns its newly admitted interruption.
      persistSupervisorEvent({ ...state, status: "error", interruptedTurn: "restart" });
      expect(withPendingInterruptedTurn(dbGetThread(THREAD_ID)!).interruptedTurn).toBe("restart");
      await vi.advanceTimersByTimeAsync(10);
      await runtimePersistenceController.drainControlOperations();
      expect(dbGetThread(THREAD_ID)?.interruptedTurn).toBe("restart");
    },
  );

  it("binds older untagged events to the provider that owned the thread at admission", async () => {
    vi.useFakeTimers();
    dbUpsertThread({ ...testThread(), agentKind: "provider-a" }, 0);
    persistSupervisorEvent({
      type: "thread-state",
      threadId: THREAD_ID,
      attention: "none",
      canResumeWithConfig: true,
      status: "error",
      interruptedTurn: "error",
    });
    dbUpsertThread({ ...testThread(), agentKind: "provider-b", status: "idle" }, 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(dbGetThread(THREAD_ID)).toMatchObject({ status: "idle", agentKind: "provider-b" });
    expect(withPendingInterruptedTurn(dbGetThread(THREAD_ID)!).interruptedTurn).toBeUndefined();
  });

  it("publishes state for a thread whose row is not visible yet and writes it once the row lands", async () => {
    vi.useFakeTimers();
    const threadId = "thread-not-yet-visible";
    const event = {
      type: "thread-state",
      threadId,
      agentKind: "codex",
      attention: "none",
      canResumeWithConfig: true,
      status: "idle",
    } as const;
    expect(persistSupervisorEvent(event)).toEqual({ kind: "publish", event });
    dbUpsertThread({ ...testThread(), id: threadId }, 1);
    await vi.advanceTimersByTimeAsync(10);
    expect(dbGetThread(threadId)).toMatchObject({ status: "idle", canResumeWithConfig: true });
  });

  it("retains authoritative updatedAt across coalesced working-to-idle states and pre-flush reads", async () => {
    vi.useFakeTimers();
    const initialUpdatedAt = "2026-10-07T10:00:00.000Z";
    dbUpsertThread({ ...testThread(), status: "idle", updatedAt: initialUpdatedAt }, 0);
    vi.setSystemTime(new Date("2026-10-07T10:05:00.000Z"));
    const workingOutcome = persistSupervisorEvent({
      type: "thread-state",
      threadId: THREAD_ID,
      agentKind: testThread().agentKind,
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
    });
    expect(workingOutcome).toMatchObject({
      kind: "publish",
      event: { status: "working", updatedAt: "2026-10-07T10:05:00.000Z" },
    });
    expect(withPendingThreadActivity(dbGetThread(THREAD_ID)!)).toMatchObject({
      status: "working",
      updatedAt: "2026-10-07T10:05:00.000Z",
    });

    // A quick completion arrives before the control queue flushes, replacing the queued op.
    vi.setSystemTime(new Date("2026-10-07T10:05:00.200Z"));
    persistSupervisorEvent({
      type: "thread-state",
      threadId: THREAD_ID,
      agentKind: testThread().agentKind,
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });
    expect(withPendingThreadActivity(dbGetThread(THREAD_ID)!)).toMatchObject({
      status: "idle",
      updatedAt: "2026-10-07T10:05:00.000Z",
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(dbGetThread(THREAD_ID)).toMatchObject({
      status: "idle",
      updatedAt: "2026-10-07T10:05:00.000Z",
    });
  });

  it("advances updated_at monotonically via dbTouchThreadUpdatedAt without regression from queued state", async () => {
    await startNativeTestWriter(join(dir, "state.sqlite"));
    vi.useFakeTimers();
    dbUpsertThread(
      { ...testThread(), status: "working", updatedAt: "2026-10-07T10:05:00.000Z" },
      0,
    );
    expect(await dbTouchThreadUpdatedAt(THREAD_ID, "2026-10-07T10:04:00.000Z")).toBe(false);
    expect(await dbTouchThreadUpdatedAt(THREAD_ID, "2026-10-07T10:06:00.000Z")).toBe(true);
    expect(dbGetThread(THREAD_ID)?.updatedAt).toBe("2026-10-07T10:06:00.000Z");

    vi.setSystemTime(new Date("2026-10-07T10:05:30.000Z"));
    persistSupervisorEvent({
      type: "thread-state",
      threadId: THREAD_ID,
      agentKind: testThread().agentKind,
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(dbGetThread(THREAD_ID)?.updatedAt).toBe("2026-10-07T10:06:00.000Z");
  });
});
