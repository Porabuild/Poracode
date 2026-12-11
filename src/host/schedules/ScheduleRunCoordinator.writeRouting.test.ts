import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, ScheduledTask, ScheduledTaskRun } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import { defaultSharedSettings } from "@/shared/settings";
import { ScheduleRunCoordinator, type ScheduleRunCoordinatorDeps } from "./ScheduleRunCoordinator";
import { ScheduleRunPersistenceError } from "./types";

const writer = vi.hoisted(() => {
  const state = { ready: false, denyRouting: false };
  const executeOp = vi.fn<(op: string, params: Record<string, unknown>) => Promise<unknown>>(
    async () => null,
  );
  const tryExecute = vi.fn<
    (
      op: string,
      params: Record<string, unknown>,
    ) => Promise<{ routed: false } | { routed: true; result: unknown }>
  >(async (op, params) => {
    if (!state.ready || state.denyRouting) return { routed: false } as const;
    return { routed: true as const, result: await executeOp(op, params) };
  });
  return { state, executeOp, tryExecute };
});

vi.mock("@/host/db/asyncWrites", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/db/asyncWrites")>();
  return {
    ...actual,
    isAsyncDatabaseWritesReady: () => writer.state.ready,
    tryExecuteAsyncDatabaseOp: writer.tryExecute,
  };
});

const project: Project = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "Work",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-01-01T00:00:00.000Z",
};

const task: ScheduledTask = {
  id: "11111111-1111-4111-8111-111111111111",
  projectId: project.id,
  name: "Nightly brief",
  prompt: "Summarize the day.",
  agentKind: "claude:home",
  config: { model: "claude-fable-5" },
  recurrence: { kind: "hourly", minute: 0 },
  enabled: true,
  nextRunAt: null,
  lastRunAt: null,
  lastCompletedAt: null,
  lastStatus: "never",
  lastResult: null,
  lastError: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

interface Harness {
  coordinator: ScheduleRunCoordinator;
  runs: Map<string, ScheduledTaskRun>;
  insertRun: ReturnType<typeof vi.fn>;
  updateRun: ReturnType<typeof vi.fn>;
}

function makeHarness(): Harness {
  const runs = new Map<string, ScheduledTaskRun>();
  const insertRun = vi.fn<ScheduleRunCoordinatorDeps["insertRun"]>((run) => {
    runs.set(run.id, run);
  });
  const updateRun = vi.fn<ScheduleRunCoordinatorDeps["updateRun"]>((id, patch) => {
    const current = runs.get(id);
    if (!current) return;
    runs.set(id, {
      ...current,
      ...(patch.completedAt !== undefined ? { completedAt: patch.completedAt } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
      ...(patch.error !== undefined ? { error: patch.error } : {}),
      ...(patch.result !== undefined ? { result: patch.result } : {}),
    });
  });
  const ids = ["thread-1", "run-1"];
  let idx = 0;
  const coordinator = new ScheduleRunCoordinator({
    getAgentStatuses: async () => ({ fromCache: false, windows: [], wsl: [] }),
    admitScheduleExecution: () => {},
    getThreadRuntimeItemCursor: () => -1,
    getThreadRuntimeItemsAfter: () => [],
    sendThreadCommand: () => true,
    ensureHomeProject: () => project,
    getProject: () => project,
    upsertThread: () => {},
    deleteThread: () => {},
    threadExists: () => false,
    getSharedSettings: () => defaultSharedSettings,
    insertRun,
    updateRun,
    newId: () => ids[idx++] ?? `id-${idx}`,
    startThread: async () => undefined,
  });
  return { coordinator, runs, insertRun, updateRun };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function threadState(threadId: string, status: "working" | "finished"): SupervisorEvent {
  return {
    type: "thread-state",
    threadId,
    status,
    attention: "none",
    canResumeWithConfig: false,
  };
}

beforeEach(() => {
  writer.state.ready = false;
  writer.state.denyRouting = false;
  writer.executeOp.mockClear();
  writer.tryExecute.mockClear();
});

describe("ScheduleRunCoordinator writer routing", () => {
  it("routes the run insert and settlement update through the writer", async () => {
    writer.state.ready = true;
    const { coordinator, insertRun, updateRun } = makeHarness();
    const completion = coordinator.runScheduleAsThread(task);
    await flush();

    expect(writer.executeOp).toHaveBeenCalledWith(
      "insert_schedule_run",
      expect.objectContaining({
        run: expect.objectContaining({
          id: "run-1",
          scheduleId: task.id,
          status: "running",
        }),
      }),
    );
    expect(insertRun).not.toHaveBeenCalled();

    coordinator.observeSupervisorEvent(threadState("thread-1", "working"));
    coordinator.observeSupervisorEvent(threadState("thread-1", "finished"));
    await expect(completion).resolves.toMatchObject({ runId: "run-1", status: "succeeded" });
    expect(writer.executeOp).toHaveBeenCalledWith(
      "update_schedule_run",
      expect.objectContaining({
        id: "run-1",
        patch: expect.objectContaining({ status: "succeeded" }),
      }),
    );
    expect(updateRun).not.toHaveBeenCalled();
    await coordinator.dispose();
  });

  it("keeps the synchronous run ledger when no writer is ready", async () => {
    const { coordinator, runs, insertRun, updateRun } = makeHarness();
    const completion = coordinator.runScheduleAsThread(task);
    await flush();

    expect(insertRun).toHaveBeenCalledWith(expect.objectContaining({ id: "run-1" }));
    // The awaited route still confirms no writer owns the database before it
    // falls back to the dependency.
    expect(writer.tryExecute).toHaveBeenCalledWith(
      "insert_schedule_run",
      expect.objectContaining({ run: expect.objectContaining({ id: "run-1" }) }),
    );

    coordinator.observeSupervisorEvent(threadState("thread-1", "working"));
    coordinator.observeSupervisorEvent(threadState("thread-1", "finished"));
    await expect(completion).resolves.toMatchObject({ runId: "run-1", status: "succeeded" });
    expect(updateRun).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({ status: "succeeded" }),
    );
    expect(runs.get("run-1")?.status).toBe("succeeded");
    await coordinator.dispose();
  });

  it("keeps a failed run insert unpersisted and rejects its settlement", async () => {
    writer.state.ready = true;
    const { coordinator, insertRun, updateRun } = makeHarness();
    const insertWrite = Promise.withResolvers<unknown>();
    writer.executeOp.mockImplementation((op) =>
      op === "insert_schedule_run" ? insertWrite.promise : Promise.resolve(null),
    );

    const completion = coordinator.runScheduleAsThread(task);
    const rejection = completion.then(
      () => null,
      (error: unknown) => error,
    );
    await flush();
    const pending = (
      coordinator as unknown as {
        pendingByRunId: Map<string, { persisted: boolean }>;
      }
    ).pendingByRunId.get("run-1");
    expect(pending?.persisted).toBe(false);
    expect(insertRun).not.toHaveBeenCalled();

    coordinator.observeSupervisorEvent(threadState("thread-1", "working"));
    coordinator.observeSupervisorEvent(threadState("thread-1", "finished"));
    await flush();
    // The settlement update must wait for the insert instead of committing a
    // result for a run row that does not exist.
    expect(writer.executeOp).not.toHaveBeenCalledWith(
      "update_schedule_run",
      expect.objectContaining({
        id: "run-1",
        patch: expect.objectContaining({ status: "succeeded" }),
      }),
    );

    insertWrite.reject(new Error("fixture insert failed"));
    await expect(rejection).resolves.toBeInstanceOf(ScheduleRunPersistenceError);
    expect(pending?.persisted).toBe(false);
    expect(updateRun).not.toHaveBeenCalled();
  });

  it("falls back to the dependency when the writer declines the insert", async () => {
    writer.state.ready = true;
    writer.state.denyRouting = true;
    const { coordinator, insertRun, updateRun } = makeHarness();
    const completion = coordinator.runScheduleAsThread(task);
    await flush();

    expect(writer.tryExecute).toHaveBeenCalledWith(
      "insert_schedule_run",
      expect.objectContaining({ run: expect.objectContaining({ id: "run-1" }) }),
    );
    expect(insertRun).toHaveBeenCalledTimes(1);

    coordinator.observeSupervisorEvent(threadState("thread-1", "working"));
    coordinator.observeSupervisorEvent(threadState("thread-1", "finished"));
    await expect(completion).resolves.toMatchObject({ runId: "run-1" });
    expect(updateRun).toHaveBeenCalledTimes(1);
    await coordinator.dispose();
  });
});
