import { describe, expect, it, vi } from "vitest";
import type { Project, ScheduledTask, ScheduledTaskRun } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import { defaultSharedSettings } from "@/shared/settings";
import { ScheduleRunCoordinator, type ScheduleRunCoordinatorDeps } from "./ScheduleRunCoordinator";
import { ScheduleRunPersistenceError } from "./types";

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

function makeHarness() {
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
  const startThread = vi.fn<ScheduleRunCoordinatorDeps["startThread"]>(async () => undefined);
  const admitScheduleExecution = vi.fn<ScheduleRunCoordinatorDeps["admitScheduleExecution"]>();
  const coordinator = new ScheduleRunCoordinator({
    getAgentStatuses: async () => ({ fromCache: false, windows: [], wsl: [] }),
    admitScheduleExecution,
    getThreadRuntimeItemCursor: () => -1,
    getScheduleRunResultItems: async () => ({ summary: null, changedFiles: [] }),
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
    startThread,
  });
  return { coordinator, admitScheduleExecution, runs, insertRun, updateRun, startThread };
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

describe("ScheduleRunCoordinator durable admission", () => {
  it("awaits insert before dispatch and settlement", async () => {
    const { coordinator, insertRun, startThread, updateRun } = makeHarness();
    const gate = Promise.withResolvers<void>();
    insertRun.mockReturnValueOnce(gate.promise);
    const completion = coordinator.runScheduleAsThread(task);
    await flush();
    expect(insertRun).toHaveBeenCalledOnce();
    expect(startThread).not.toHaveBeenCalled();
    gate.resolve();
    await flush();
    expect(startThread).toHaveBeenCalledOnce();
    coordinator.observeSupervisorEvent(threadState("thread-1", "working"));
    coordinator.observeSupervisorEvent(threadState("thread-1", "finished"));
    await expect(completion).resolves.toMatchObject({ status: "succeeded" });
    expect(updateRun).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({ status: "succeeded" }),
    );
    await coordinator.dispose();
  });
  it("settles through an injected in-memory ledger in isolation", async () => {
    const { coordinator, runs, insertRun, updateRun } = makeHarness();
    const completion = coordinator.runScheduleAsThread(task);
    await flush();
    expect(insertRun).toHaveBeenCalledWith(expect.objectContaining({ id: "run-1" }));
    coordinator.observeSupervisorEvent(threadState("thread-1", "working"));
    coordinator.observeSupervisorEvent(threadState("thread-1", "finished"));
    await expect(completion).resolves.toMatchObject({ runId: "run-1", status: "succeeded" });
    expect(updateRun).toHaveBeenCalledTimes(1);
    expect(runs.get("run-1")?.status).toBe("succeeded");
    await coordinator.dispose();
  });
  it("never dispatches a failed insert or attempts to settle its missing row", async () => {
    const { coordinator, insertRun, startThread, updateRun } = makeHarness();
    insertRun.mockRejectedValueOnce(new Error("refused"));
    await expect(coordinator.runScheduleAsThread(task)).rejects.toBeInstanceOf(
      ScheduleRunPersistenceError,
    );
    expect(startThread).not.toHaveBeenCalled();
    expect(updateRun).not.toHaveBeenCalled();
    expect(insertRun).toHaveBeenCalledOnce();
    await coordinator.dispose();
  });
  it("checks for edits during the native insert before launching", async () => {
    const { coordinator, insertRun, startThread, updateRun, admitScheduleExecution } =
      makeHarness();
    const gate = Promise.withResolvers<void>();
    insertRun.mockReturnValueOnce(gate.promise);
    const completion = coordinator.runScheduleAsThread(task);
    await flush();
    expect(insertRun).toHaveBeenCalledOnce();
    admitScheduleExecution.mockImplementation(() => {
      throw new Error("edited during insert");
    });
    gate.resolve();
    await expect(completion).resolves.toMatchObject({ status: "failed" });
    expect(startThread).not.toHaveBeenCalled();
    expect(updateRun).toHaveBeenCalledWith("run-1", expect.objectContaining({ status: "failed" }));
    await coordinator.dispose();
  });

  it("joins a pending receipt on cancellation and never dispatches", async () => {
    const { coordinator, insertRun, startThread, updateRun } = makeHarness();
    const gate = Promise.withResolvers<void>();
    insertRun.mockReturnValueOnce(gate.promise);
    const completion = coordinator.runScheduleAsThread(task);
    await flush();
    expect(coordinator.cancelRun("run-1")).toBe(true);
    gate.resolve();
    await expect(completion).resolves.toMatchObject({ status: "cancelled" });
    expect(startThread).not.toHaveBeenCalled();
    expect(updateRun).toHaveBeenCalledTimes(1);
    await coordinator.dispose();
  });
});
