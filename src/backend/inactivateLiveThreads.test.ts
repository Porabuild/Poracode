import "@/host/remote/server/threadControls.testFixtures";
import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/host/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/db")>();
  const fixtures = await import("@/host/db/projectsThreads.testFixtures");
  return {
    ...actual,
    dbGetThread: fixtures.dbGetThread,
  };
});
import type { Thread } from "@/shared/contracts";
import { closeDatabase, getSqlite, initDatabase } from "@/host/db/connection";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "@/host/db/migratedDatabase.testFixtures";
import { dbGetThread } from "@/host/db/projectsThreads.testFixtures";
import { dbUpsertThread } from "@/host/db/threadWrites.testFixtures";
import { dbUpsertProject } from "@/host/db/projectWrites.testFixtures";
import { nativeBindingEnv, sqliteAvailable } from "@/host/db/runtimeItems.testFixtures";
import {
  inactivateLiveThreads,
  refreshExecutionCustody,
} from "./inactivateLiveThreads.testFixtures";
import { ExecutionCustodyJournal } from "./executionCustody/ExecutionCustodyJournal.testFixtures";
import { persistSupervisorEvent } from "@/host/remote/server/runtimePersistence";
import {
  notePendingThreadActivity,
  notePendingThreadState,
  withPendingThreadActivity,
} from "@/host/remote/server/pendingInterruptedTurns";

function thread(id: string, status: Thread["status"]): Thread {
  return {
    id,
    projectId: "project-1",
    title: id,
    agentKind: "fixture",
    config: { model: "model" },
    status,
    attention: "none",
    canResumeWithConfig: true,
    presentationMode: "gui",
    archived: false,
    done: false,
    starred: false,
    createdAt: "2026-10-21T10:00:00Z",
    updatedAt: "2026-10-21T10:00:00Z",
  };
}

describe.skipIf(!sqliteAvailable)("inactivateLiveThreads", () => {
  let directory: string;
  let databaseTemplate: ClosedDatabaseTemplate | undefined;

  afterAll(() => databaseTemplate?.cleanup());

  beforeEach(() => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    directory = mkdtempSync(join(tmpdir(), "poracode-inactivate-"));
    databaseTemplate ??= createClosedDatabaseTemplate(nativeBindingEnv);
    initDatabase(databaseTemplate.copyInto(directory), { schemaMode: "validate" });
    dbUpsertProject(
      {
        id: "project-1",
        name: "Fixture",
        location: { kind: "posix", path: "/fixture" },
        createdAt: "2026-10-21T10:00:00Z",
      },
      0,
    );
  });
  afterEach(() => {
    closeDatabase();
    rmSync(directory, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  it("remembers a turn the reset cut off, and only that one", () => {
    dbUpsertThread(thread("running", "working"), 0);
    dbUpsertThread(thread("settled", "idle"), 1);

    const { inactiveEvents } = inactivateLiveThreads();

    expect(inactiveEvents).toEqual([
      {
        type: "thread-state",
        threadId: "running",
        status: "inactive",
        attention: "none",
        canResumeWithConfig: true,
        interruptedTurn: "restart",
      },
    ]);
    expect(dbGetThread("running")).toMatchObject({
      status: "inactive",
      interruptedTurn: "restart",
    });
    expect(dbGetThread("settled")).toMatchObject({ status: "inactive" });
    expect(dbGetThread("settled")).not.toHaveProperty("interruptedTurn");
  });

  it("refreshes only affected scopes among 1,000 unrelated threads", () => {
    getSqlite().transaction(() => {
      for (let index = 0; index < 1_000; index++)
        dbUpsertThread(thread(`unrelated-${index}`, "inactive"), index);
      dbUpsertThread(thread("target", "working"), 1_001);
    })();
    const isBlocked = vi.fn<(id: string) => boolean>((id) => id === "target");
    expect(refreshExecutionCustody(isBlocked, ["missing"])).toEqual([]);
    expect(isBlocked).not.toHaveBeenCalled();
    expect(refreshExecutionCustody(isBlocked, ["target"])).toEqual([
      expect.objectContaining({ threadId: "target", status: "error" }),
    ]);
    expect(isBlocked).toHaveBeenCalledExactlyOnceWith("target");
    isBlocked.mockClear();
    expect(refreshExecutionCustody(isBlocked, [])).toEqual([]);
    expect(isBlocked).not.toHaveBeenCalled();
    refreshExecutionCustody(isBlocked, null);
    expect(isBlocked).toHaveBeenCalledTimes(1_001);
  });

  it("publishes an explicit error clear when custody is released", () => {
    dbUpsertThread(thread("released", "working"), 0);
    expect(refreshExecutionCustody(() => true, ["released"])).toEqual([
      expect.objectContaining({ threadId: "released", status: "error" }),
    ]);

    const released = refreshExecutionCustody(() => false, ["released"]);
    expect(JSON.parse(JSON.stringify(released))).toEqual([
      {
        type: "thread-state",
        threadId: "released",
        agentKind: "fixture",
        status: "inactive",
        attention: "none",
        canResumeWithConfig: true,
        errorMessage: "",
        interruptedTurn: "restart",
      },
    ]);
    expect(dbGetThread("released")?.errorMessage).toBeUndefined();
  });

  it("does not re-emit a custody error already published before the reset sweep", () => {
    dbUpsertThread(thread("already-blocked", "working"), 0);
    dbUpsertThread(thread("newly-blocked", "working"), 1);
    expect(refreshExecutionCustody((id) => id === "already-blocked", ["already-blocked"])).toEqual([
      expect.objectContaining({ threadId: "already-blocked", status: "error" }),
    ]);
    const sweep = inactivateLiveThreads((id) => id.endsWith("blocked"));
    expect(sweep.blockedEvents).toEqual([
      expect.objectContaining({ threadId: "newly-blocked", status: "error" }),
    ]);
    expect(dbGetThread("already-blocked")).toMatchObject({
      status: "error",
      interruptedTurn: "restart",
    });
    expect(inactivateLiveThreads((id) => id.endsWith("blocked")).blockedEvents).toEqual([]);
  });

  it("publishes the committed Stop clear when the supervisor resets before cancellation settles", () => {
    dbUpsertThread(thread("stopping", "working"), 0, undefined, "stopped");
    dbUpsertThread(thread("interrupted", "working"), 1);

    const { inactiveEvents } = inactivateLiveThreads();

    expect(inactiveEvents).toEqual([
      expect.objectContaining({ threadId: "stopping", interruptedTurn: null }),
      expect.objectContaining({ threadId: "interrupted", interruptedTurn: "restart" }),
    ]);
    expect(dbGetThread("stopping")).not.toHaveProperty("interruptedTurn");
    expect(dbGetThread("interrupted")?.interruptedTurn).toBe("restart");
  });

  it("does not project a global launch contradiction onto unrelated threads", () => {
    const journal = ExecutionCustodyJournal.open({
      path: join(directory, "execution-custody.sqlite"),
      ownerGeneration: randomUUID(),
      writerGeneration: randomUUID(),
    });
    try {
      dbUpsertThread(thread("inactive", "inactive"), 0);
      dbUpsertThread({ ...thread("provider-error", "error"), errorMessage: "Provider failed." }, 1);
      dbUpsertThread(thread("blocked", "working"), 2);
      const operationId = randomUUID();
      journal.prepareControlledLaunch({ operationId, launch: { threadId: "blocked" } });
      journal.markLaunchDispatching(operationId);
      journal.markOwnerLost(operationId);
      const executorInstanceId = randomUUID();
      const executorStoreId = randomUUID();
      journal.recordExecutorInstance({
        rootId: journal.authority.rootId,
        executorInstanceId,
        executorStoreId,
        highestAcceptedEpoch: 0,
        highestAdmittedOperationSeq: 1,
        pid: 1234,
        bootId: randomUUID(),
      });
      journal.recordExecutorBarrierIdentityContradiction(executorInstanceId, {
        ...journal.authority,
        executorStoreId,
        highestAcceptedEpoch: 0,
        highestAdmittedOperationSeq: 1,
      });
      expect(journal.isGloballyBlocked()).toBe(true);
      expect(journal.isScopeBlocked("inactive")).toBe(true);

      const events = inactivateLiveThreads((id) => journal.isScopeRecoveryBlocked(id));

      expect(events.blockedEvents).toEqual([
        expect.objectContaining({ threadId: "blocked", status: "error" }),
      ]);
      expect(dbGetThread("inactive")?.status).toBe("inactive");
      expect(dbGetThread("provider-error")).toMatchObject({
        status: "error",
        errorMessage: "Provider failed.",
      });
    } finally {
      journal.close();
    }
  });

  it("keeps healthy claims working when another terminal retires and recovery refreshes", () => {
    const journal = ExecutionCustodyJournal.open({
      path: join(directory, "execution-custody.sqlite"),
      ownerGeneration: randomUUID(),
      writerGeneration: randomUUID(),
    });
    try {
      const operations = new Map<string, string>();
      for (const [index, id] of [
        "prepared",
        "dispatching",
        "running",
        "exited",
        "retiring",
        "retired",
      ].entries()) {
        dbUpsertThread({ ...thread(id, "working"), presentationMode: "terminal" }, index);
        const operationId = randomUUID();
        operations.set(id, operationId);
        journal.prepareControlledLaunch({ operationId, launch: { threadId: id } });
        if (id === "prepared") continue;
        journal.markLaunchDispatching(operationId);
        if (id === "dispatching") continue;
        journal.completeLaunch(operationId);
        if (id === "exited") journal.observeScopeExit(id);
        if (id === "retiring" || id === "retired") {
          journal.prepareRetirement(operationId);
          journal.markRetirementDispatching(operationId);
        }
      }
      journal.completeRetirement(operations.get("retired")!, {
        executorConfirmed: true,
        kernelEmpty: true,
        resourcesJoined: true,
        launchEffectsFenced: true,
      });

      const events = refreshExecutionCustody((id) => journal.isScopeRecoveryBlocked(id));

      expect(events).toEqual([]);
      for (const id of ["prepared", "dispatching", "running", "exited", "retiring"]) {
        expect(journal.isScopeBlocked(id)).toBe(true);
        expect(journal.isScopeRecoveryBlocked(id)).toBe(false);
        expect(dbGetThread(id)).toMatchObject({ status: "working" });
        expect(dbGetThread(id)).not.toHaveProperty("interruptedTurn");
        expect(() =>
          journal.prepareControlledLaunch({ operationId: randomUUID(), launch: { threadId: id } }),
        ).toThrow(/already claimed/u);
      }
    } finally {
      journal.close();
    }
  });

  it("keeps prior-owner and ambiguous claims blocked while recovery retirement is in progress", () => {
    const path = join(directory, "execution-custody.sqlite");
    const open = () =>
      ExecutionCustodyJournal.open({
        path,
        ownerGeneration: randomUUID(),
        writerGeneration: randomUUID(),
      });
    let journal = open();
    try {
      const dispatched = randomUUID();
      const retiring = randomUUID();
      journal.prepareControlledLaunch({
        operationId: dispatched,
        launch: { threadId: "old-dispatch" },
      });
      journal.markLaunchDispatching(dispatched);
      journal.prepareControlledLaunch({
        operationId: retiring,
        launch: { threadId: "old-retire" },
      });
      journal.markLaunchDispatching(retiring);
      journal.completeLaunch(retiring);
      journal.prepareRetirement(retiring);
      journal.markRetirementDispatching(retiring);
      journal.close();
      journal = open();
      expect(journal.isScopeRecoveryBlocked("old-dispatch")).toBe(true);
      expect(journal.isScopeRecoveryBlocked("old-retire")).toBe(true);

      const ambiguous = randomUUID();
      journal.prepareControlledLaunch({
        operationId: ambiguous,
        launch: { threadId: "ambiguous" },
      });
      journal.markLaunchDispatching(ambiguous);
      journal.completeLaunch(ambiguous);
      journal.markOwnerLost(ambiguous);
      expect(journal.isScopeRecoveryBlocked("ambiguous")).toBe(true);
      journal.prepareRetirement(ambiguous);
      journal.markRetirementDispatching(ambiguous);
      expect(journal.isScopeRecoveryBlocked("ambiguous")).toBe(true);
      journal.completeRetirement(ambiguous, {
        executorConfirmed: true,
        kernelEmpty: true,
        resourcesJoined: true,
        launchEffectsFenced: true,
      });
      expect(journal.isScopeRecoveryBlocked("ambiguous")).toBe(false);
      journal.prepareControlledLaunch({
        operationId: randomUUID(),
        launch: { threadId: "ambiguous" },
      });
      expect(journal.isScopeBlocked("ambiguous")).toBe(true);
      expect(journal.isScopeRecoveryBlocked("ambiguous")).toBe(false);
    } finally {
      journal.close();
    }
  });

  it("keeps an admitted session reference while fencing the queued stale status", async () => {
    dbUpsertThread({ ...thread("blocked", "working"), presentationMode: "terminal" }, 0);
    const sessionRef = {
      providerSessionId: "admitted-session",
      discoveredAt: "2026-10-21T10:00:00Z",
    };
    expect(
      persistSupervisorEvent({
        type: "thread-state",
        threadId: "blocked",
        agentKind: "fixture",
        status: "working",
        attention: "working",
        canResumeWithConfig: true,
        sessionRef,
      }),
    ).toMatchObject({ kind: "publish" });

    inactivateLiveThreads((id) => id === "blocked");
    expect(dbGetThread("blocked")).toMatchObject({
      status: "error",
      errorMessage: expect.stringContaining("custody is unresolved"),
    });
    await vi.waitFor(() => expect(dbGetThread("blocked")?.sessionRef).toMatchObject(sessionRef));
    expect(dbGetThread("blocked")).toMatchObject({
      status: "error",
      sessionRef,
      interruptedTurn: "restart",
    });
  });

  it("keeps queued metadata without restoring a recovery error after exact resolution", async () => {
    dbUpsertThread(thread("resolved-pending", "working"), 0);
    const sessionRef = {
      providerSessionId: "admitted-before-retirement",
      discoveredAt: "2026-10-21T10:00:00Z",
    };
    persistSupervisorEvent({
      type: "thread-state",
      threadId: "resolved-pending",
      agentKind: "fixture",
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
      sessionRef,
    });
    inactivateLiveThreads((id) => id === "resolved-pending");
    expect(refreshExecutionCustody(() => false)).toEqual([
      expect.objectContaining({ threadId: "resolved-pending", status: "inactive" }),
    ]);
    await vi.waitFor(() =>
      expect(dbGetThread("resolved-pending")?.sessionRef).toMatchObject(sessionRef),
    );
    expect(dbGetThread("resolved-pending")).toMatchObject({
      status: "inactive",
      sessionRef,
      interruptedTurn: "restart",
    });
    expect(dbGetThread("resolved-pending")?.errorMessage).toBeUndefined();
  });

  it("publishes a newly quarantined orphan and its later release after the startup sweep", () => {
    const journal = ExecutionCustodyJournal.open({
      path: join(directory, "execution-custody.sqlite"),
      ownerGeneration: randomUUID(),
      writerGeneration: randomUUID(),
    });
    try {
      dbUpsertThread(thread("orphan", "working"), 0);
      inactivateLiveThreads((id) => journal.isScopeRecoveryBlocked(id));
      expect(dbGetThread("orphan")).toMatchObject({
        status: "inactive",
        interruptedTurn: "restart",
      });
      dbUpsertThread(thread("unrelated", "working"), 1);

      const executorInstanceId = randomUUID();
      const executorStoreId = randomUUID();
      const operationId = randomUUID();
      journal.recordExecutorInstance({
        rootId: journal.authority.rootId,
        executorInstanceId,
        executorStoreId,
        highestAcceptedEpoch: 0,
        highestAdmittedOperationSeq: 1,
        pid: 1234,
        bootId: randomUUID(),
      });
      const item = {
        executionGenerationId: operationId,
        operationId,
        operationSeq: 1,
        scopeKey: "orphan",
        leaseId: randomUUID(),
        state: "unresolved" as const,
        pid: 4321,
        creationTicks: "132741234567890123",
        jobName: `Local\\poracode-execd-${journal.authority.rootId}-${operationId}`,
        proof: null,
      };
      const inventory = {
        ...journal.authority,
        executorInstanceId,
        executorStoreId,
        highestAcceptedEpoch: 0,
        highestAdmittedOperationSeq: 1,
      };
      expect(journal.reconcileInventory({ ...inventory, items: [item] }).unclaimed).toEqual([
        operationId,
      ]);
      expect(journal.isScopeRecoveryBlocked("orphan")).toBe(true);
      expect(() =>
        journal.prepareControlledLaunch({
          operationId: randomUUID(),
          launch: { threadId: "orphan" },
        }),
      ).toThrow(/quarantined/u);

      const refresh = () => refreshExecutionCustody((id) => journal.isScopeRecoveryBlocked(id));
      expect(refresh()).toEqual([
        expect.objectContaining({
          threadId: "orphan",
          status: "error",
          attention: "error",
          errorMessage: expect.stringContaining("custody is unresolved"),
          interruptedTurn: "restart",
        }),
      ]);
      expect(dbGetThread("orphan")).toMatchObject({ status: "error", interruptedTurn: "restart" });
      expect(refresh()).toEqual([]);
      expect(dbGetThread("unrelated")?.status).toBe("working");

      journal.reconcileInventory({
        ...inventory,
        items: [
          {
            ...item,
            state: "retired",
            proof: {
              executorConfirmed: true,
              kernelEmpty: true,
              resourcesJoined: true,
              launchEffectsFenced: true,
            },
          },
        ],
      });
      expect(refresh()).toEqual([
        expect.objectContaining({
          threadId: "orphan",
          status: "inactive",
          interruptedTurn: "restart",
        }),
      ]);
      expect(dbGetThread("orphan")).toMatchObject({
        status: "inactive",
        interruptedTurn: "restart",
      });
    } finally {
      journal.close();
    }
  });

  it.each([
    { resolveBeforeWrite: false, lateBlock: false },
    { resolveBeforeWrite: true, lateBlock: false },
    { resolveBeforeWrite: true, lateBlock: true },
  ])(
    "retains admitted resume and turn state across recovery ($resolveBeforeWrite, $lateBlock)",
    async ({ resolveBeforeWrite, lateBlock }) => {
      dbUpsertThread({ ...thread("lagging", "inactive"), canResumeWithConfig: false }, 0);
      if (lateBlock) inactivateLiveThreads(() => false);
      const sessionRef = {
        providerSessionId: "admitted-working",
        discoveredAt: "2026-10-21T10:00:00Z",
      };
      expect(
        persistSupervisorEvent({
          type: "thread-state",
          threadId: "lagging",
          agentKind: "fixture",
          status: "working",
          attention: "working",
          canResumeWithConfig: true,
          sessionRef,
        }),
      ).toMatchObject({ kind: "publish" });
      const blockedEvents = lateBlock
        ? refreshExecutionCustody((id) => id === "lagging")
        : inactivateLiveThreads((id) => id === "lagging").blockedEvents;
      expect(blockedEvents).toEqual([
        expect.objectContaining({
          threadId: "lagging",
          status: "error",
          canResumeWithConfig: true,
          interruptedTurn: "restart",
        }),
      ]);
      expect(dbGetThread("lagging")).toMatchObject({
        status: "error",
        canResumeWithConfig: true,
        interruptedTurn: "restart",
      });
      if (resolveBeforeWrite) refreshExecutionCustody(() => false);
      await vi.waitFor(() => expect(dbGetThread("lagging")?.sessionRef).toMatchObject(sessionRef));
      expect(dbGetThread("lagging")).toMatchObject({
        status: resolveBeforeWrite ? "inactive" : "error",
        canResumeWithConfig: true,
        interruptedTurn: "restart",
        sessionRef,
      });
      if (!resolveBeforeWrite) refreshExecutionCustody(() => false);
      expect(dbGetThread("lagging")).toMatchObject({
        status: "inactive",
        canResumeWithConfig: true,
        interruptedTurn: "restart",
      });
    },
  );

  it("does not invent a restart when the admitted turn already settled", async () => {
    dbUpsertThread(
      {
        ...thread("settled-lagging", "working"),
        activeTurnStartedAt: "2026-10-21T10:00:00Z",
      },
      0,
    );
    const sessionRef = {
      providerSessionId: "admitted-idle",
      discoveredAt: "2026-10-21T10:00:00Z",
    };
    persistSupervisorEvent({
      type: "thread-state",
      threadId: "settled-lagging",
      agentKind: "fixture",
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      sessionRef,
    });
    inactivateLiveThreads((id) => id === "settled-lagging");
    await vi.waitFor(() =>
      expect(dbGetThread("settled-lagging")?.sessionRef).toMatchObject(sessionRef),
    );
    refreshExecutionCustody(() => false);
    expect(dbGetThread("settled-lagging")).toMatchObject({ status: "inactive" });
    expect(dbGetThread("settled-lagging")).not.toHaveProperty("interruptedTurn");
  });

  it.each([false, true])(
    "preserves Stop across a queued write (resolve first: %s)",
    async (resolveFirst) => {
      dbUpsertThread(thread("stopped", "working"), 0, undefined, "stopped");
      const sessionRef = {
        providerSessionId: "queued-after-stop",
        discoveredAt: "2026-10-21T10:00:00Z",
      };
      persistSupervisorEvent({
        type: "thread-state",
        threadId: "stopped",
        agentKind: "fixture",
        status: "working",
        attention: "working",
        canResumeWithConfig: true,
        interruptedTurn: null,
        sessionRef,
      });
      inactivateLiveThreads((id) => id === "stopped");
      const marker = () =>
        getSqlite().prepare("SELECT interrupted_turn FROM threads WHERE id = ?").get("stopped");
      expect(marker()).toEqual({ interrupted_turn: "stopped" });
      if (resolveFirst) refreshExecutionCustody(() => false);
      await vi.waitFor(() => expect(dbGetThread("stopped")?.sessionRef).toMatchObject(sessionRef));
      expect(marker()).toEqual({ interrupted_turn: resolveFirst ? null : "stopped" });
      const released = refreshExecutionCustody(() => false);
      expect(released).toEqual(
        resolveFirst
          ? []
          : [
              {
                type: "thread-state",
                threadId: "stopped",
                agentKind: "fixture",
                status: "inactive",
                attention: "none",
                canResumeWithConfig: true,
                errorMessage: "",
                interruptedTurn: null,
              },
            ],
      );
      expect(marker()).toEqual({ interrupted_turn: null });
      expect(dbGetThread("stopped")).not.toHaveProperty("interruptedTurn");
    },
  );

  it("keeps unresolved controlled custody visible until exact retirement evidence exists", () => {
    const operationId = randomUUID();
    const journal = ExecutionCustodyJournal.open({
      path: join(directory, "execution-custody.sqlite"),
      ownerGeneration: randomUUID(),
      writerGeneration: randomUUID(),
    });
    try {
      dbUpsertThread({ ...thread("blocked", "working"), presentationMode: "terminal" }, 0);
      dbUpsertThread(thread("unrelated", "working"), 1);
      journal.prepareControlledLaunch({ operationId, launch: { threadId: "blocked" } });
      journal.markLaunchDispatching(operationId);
      journal.markOwnerLost(operationId);
      notePendingThreadState("blocked", { agentKind: "fixture", errorMessage: null });
      notePendingThreadActivity("blocked", {
        agentKind: "fixture",
        status: "working",
        attention: "working",
      });

      const result = inactivateLiveThreads((threadId) => journal.isScopeBlocked(threadId));

      expect(journal.getScopeClaim("blocked")?.state).toBe("reconciling");
      expect(result.queueEvents).not.toContainEqual(
        expect.objectContaining({ threadId: "blocked" }),
      );
      expect(result.inactiveEvents).toEqual([
        expect.objectContaining({ threadId: "unrelated", status: "inactive" }),
      ]);
      expect(result.blockedEvents).toEqual([
        expect.objectContaining({
          threadId: "blocked",
          status: "error",
          errorMessage: expect.stringContaining("custody is unresolved"),
        }),
      ]);
      expect(withPendingThreadActivity(dbGetThread("blocked")!)).toMatchObject({
        status: "error",
        errorMessage: expect.stringContaining("Retirement is not confirmed"),
        interruptedTurn: "restart",
      });
      expect(dbGetThread("unrelated")?.status).toBe("inactive");

      journal.prepareRetirement(operationId);
      journal.markRetirementDispatching(operationId);
      journal.completeRetirement(operationId, {
        executorConfirmed: true,
        kernelEmpty: true,
        resourcesJoined: true,
        launchEffectsFenced: true,
      });
      expect(journal.hasExactRetirementEvidence(operationId)).toBe(true);
      dbUpsertThread(thread("newly-active", "working"), 2);
      dbUpsertThread({ ...thread("provider-error", "error"), errorMessage: "Provider failed." }, 3);
      const resolved = refreshExecutionCustody((threadId) =>
        journal.isScopeRecoveryBlocked(threadId),
      );
      expect(resolved).toEqual([
        expect.objectContaining({
          threadId: "blocked",
          agentKind: "fixture",
          status: "inactive",
          interruptedTurn: "restart",
        }),
      ]);
      expect(dbGetThread("blocked")).toMatchObject({
        status: "inactive",
        interruptedTurn: "restart",
      });
      expect(withPendingThreadActivity(dbGetThread("blocked")!)).toMatchObject({
        status: "inactive",
        interruptedTurn: "restart",
      });
      expect(dbGetThread("newly-active")?.status).toBe("working");
      expect(dbGetThread("provider-error")).toMatchObject({
        status: "error",
        errorMessage: "Provider failed.",
      });
    } finally {
      journal.close();
    }
  });
});
