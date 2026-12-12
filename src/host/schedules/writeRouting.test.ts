import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduledTask, ScheduledTaskRun } from "@/shared/contracts";
import type { ScheduleStore } from "./ScheduleService";
import {
  createRoutedScheduleStore,
  projectScheduleRunState,
  routeScheduleRunState,
  routeScheduleRunsInterrupt,
} from "./writeRouting";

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

const task: ScheduledTask = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Nightly brief",
  prompt: "Summarize the day.",
  agentKind: "claude:home",
  config: { model: "claude-fable-5" },
  recurrence: { kind: "hourly", minute: 0 },
  enabled: true,
  nextRunAt: "2026-07-10T01:00:00.000Z",
  lastRunAt: null,
  lastCompletedAt: null,
  lastStatus: "never",
  lastResult: null,
  lastError: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-07-10T00:00:00.000Z",
};

const run: ScheduledTaskRun = {
  id: "22222222-2222-4222-8222-222222222222",
  scheduleId: task.id,
  threadId: "thread-1",
  scheduledFor: "2026-07-10T00:00:00.000Z",
  trigger: "scheduled",
  attempt: 1,
  iteration: 1,
  startedAt: "2026-07-10T00:00:00.000Z",
  completedAt: null,
  status: "running",
  summary: null,
  error: null,
  result: null,
  automationSnapshot: {
    version: 1,
    mode: { kind: "new-thread" },
    maxRuntimeSeconds: 3600,
    maxIterations: null,
    stopOnError: false,
    misfirePolicy: "coalesce",
    retryPolicy: { kind: "none" },
    completionPolicy: { kind: "none" },
  },
};

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function memoryStore() {
  const tasks = new Map<string, ScheduledTask>();
  const store: ScheduleStore = {
    list: () => [...tasks.values()],
    get: (id) => tasks.get(id) ?? null,
    upsert: vi.fn<ScheduleStore["upsert"]>((entry) => {
      tasks.set(entry.id, entry);
    }),
    patchRuntime: vi.fn<ScheduleStore["patchRuntime"]>(),
    delete: vi.fn<ScheduleStore["delete"]>(),
  };
  return store;
}

beforeEach(() => {
  writer.state.ready = false;
  writer.state.denyRouting = false;
  writer.executeOp.mockClear();
  writer.tryExecute.mockClear();
});

describe("createRoutedScheduleStore", () => {
  it("routes schedule mutations through the writer with exact op params", async () => {
    writer.state.ready = true;
    const base = memoryStore();
    const store = createRoutedScheduleStore(base);

    store.upsert(task);
    store.patchRuntime(task.id, { enabled: false, updatedAt: task.updatedAt });
    store.delete(task.id);

    expect(writer.executeOp.mock.calls).toEqual([
      ["upsert_schedule", { task }],
      [
        "patch_schedule_runtime",
        { id: task.id, patch: { enabled: false, updatedAt: task.updatedAt } },
      ],
      ["delete_schedule", { id: task.id }],
    ]);
    expect(base.upsert).not.toHaveBeenCalled();
    expect(base.patchRuntime).not.toHaveBeenCalled();
    expect(base.delete).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(base.upsert).not.toHaveBeenCalled();
  });

  it("keeps the synchronous SQLite store when no writer is ready", () => {
    const base = memoryStore();
    const store = createRoutedScheduleStore(base);

    store.upsert(task);
    store.patchRuntime(task.id, { enabled: false, updatedAt: task.updatedAt });
    store.delete(task.id);

    expect(base.upsert).toHaveBeenCalledWith(task);
    expect(base.patchRuntime).toHaveBeenCalledWith(task.id, {
      enabled: false,
      updatedAt: task.updatedAt,
    });
    expect(base.delete).toHaveBeenCalledWith(task.id);
    expect(writer.tryExecute).not.toHaveBeenCalled();
  });

  it("falls back once the writer declines the op during routing", async () => {
    writer.state.ready = true;
    writer.state.denyRouting = true;
    const base = memoryStore();
    const store = createRoutedScheduleStore(base);

    store.upsert(task);

    expect(writer.tryExecute).toHaveBeenCalledWith("upsert_schedule", { task });
    expect(base.upsert).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(base.upsert).toHaveBeenCalledWith(task);
  });

  it("runs the caller's stored-selection guard before a routed full save", () => {
    writer.state.ready = true;
    const base = memoryStore();
    const guard = vi.fn<(entry: ScheduledTask) => void>(() => {
      throw new Error("unsupported stored selection");
    });
    const store = createRoutedScheduleStore(base, { assertReplaceable: guard });

    expect(() => store.upsert(task)).toThrow("unsupported stored selection");
    expect(guard).toHaveBeenCalledWith(task);
    expect(writer.tryExecute).not.toHaveBeenCalled();
    expect(base.upsert).not.toHaveBeenCalled();
  });

  it("observes a routed upsert immediately and clears the overlay once the write settles", async () => {
    writer.state.ready = true;
    const base = memoryStore();
    const store = createRoutedScheduleStore(base);
    const pendingWrite = Promise.withResolvers<unknown>();
    writer.executeOp.mockImplementationOnce(() => pendingWrite.promise);
    const updated = { ...task, name: "Updated brief" };

    store.upsert(updated);

    expect(store.get(task.id)).toEqual(updated);
    expect(store.list()).toEqual([updated]);
    expect(base.get(task.id)).toBeNull();

    pendingWrite.resolve(null);
    await vi.waitFor(() => expect(store.get(task.id)).toBeNull());
    expect(store.list()).toEqual([]);
  });

  it("observes a routed runtime patch and delete immediately over the stored rows", async () => {
    writer.state.ready = true;
    const base = memoryStore();
    base.upsert(task);
    const store = createRoutedScheduleStore(base);
    const patch = { enabled: false, nextRunAt: null, updatedAt: task.updatedAt };
    const patchWrite = Promise.withResolvers<unknown>();
    writer.executeOp.mockImplementationOnce(() => patchWrite.promise);

    store.patchRuntime(task.id, patch);

    expect(store.get(task.id)).toEqual({ ...task, enabled: false, nextRunAt: null });
    expect(store.list()).toEqual([{ ...task, enabled: false, nextRunAt: null }]);
    expect(base.get(task.id)).toEqual(task);

    patchWrite.resolve(null);
    await vi.waitFor(() => expect(store.get(task.id)).toEqual(task));

    const deleteWrite = Promise.withResolvers<unknown>();
    writer.executeOp.mockImplementationOnce(() => deleteWrite.promise);
    store.delete(task.id);

    expect(store.get(task.id)).toBeNull();
    expect(store.list()).toEqual([]);
    expect(base.get(task.id)).toEqual(task);

    deleteWrite.resolve(null);
    await vi.waitFor(() => expect(store.get(task.id)).toEqual(task));
  });

  it("keeps a newer pending write when an older routed write settles", async () => {
    writer.state.ready = true;
    const base = memoryStore();
    base.upsert(task);
    const store = createRoutedScheduleStore(base);
    const firstWrite = Promise.withResolvers<unknown>();
    const secondWrite = Promise.withResolvers<unknown>();
    writer.executeOp
      .mockImplementationOnce(() => firstWrite.promise)
      .mockImplementationOnce(() => secondWrite.promise);

    store.upsert({ ...task, name: "Updated brief" });
    store.delete(task.id);
    expect(store.get(task.id)).toBeNull();

    firstWrite.resolve(null);
    await flush();
    // The newer delete still owns the overlay after the older upsert settles.
    expect(store.get(task.id)).toBeNull();

    secondWrite.resolve(null);
    await vi.waitFor(() => expect(store.get(task.id)).toEqual(task));
  });
});

describe("routeScheduleRunState", () => {
  it("posts the unread transition and returns the local projection", () => {
    writer.state.ready = true;
    const fallback = vi.fn<() => ScheduledTaskRun | null>(() => null);
    const result = routeScheduleRunState(
      { id: run.id, unread: false },
      {
        fallback,
        current: () => run,
        now: () => "2026-07-10T00:05:00.000Z",
      },
    );

    expect(writer.executeOp).toHaveBeenCalledWith("update_schedule_run_state", {
      id: run.id,
      unread: false,
    });
    expect(fallback).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      id: run.id,
      result: { outcome: "unknown", severity: "info", unread: false, archivedAt: null },
    });
  });

  it("passes the archive timestamp so the projection matches the writer", () => {
    writer.state.ready = true;
    const archivedAt = "2026-07-10T00:05:00.000Z";
    const current = {
      ...run,
      result: {
        outcome: "no-findings" as const,
        summary: "Done",
        severity: "info" as const,
        unread: true,
        archivedAt: null,
        changedFiles: [],
        stopReason: null,
      },
    };
    const result = routeScheduleRunState(
      { id: run.id, archived: true },
      { fallback: () => null, current: () => current, now: () => archivedAt },
    );

    expect(writer.executeOp).toHaveBeenCalledWith("update_schedule_run_state", {
      id: run.id,
      archived: true,
      archivedAt,
    });
    expect(result?.result).toMatchObject({ archivedAt, unread: false });
    expect(projectScheduleRunState(current, { id: run.id, archived: true }, archivedAt)).toEqual(
      result,
    );
  });

  it("uses the SQLite transition when no writer is ready", () => {
    const fallback = vi.fn<() => ScheduledTaskRun | null>(() => run);
    expect(
      routeScheduleRunState(
        { id: run.id, unread: false },
        { fallback, current: () => run, now: () => "2026-07-10T00:05:00.000Z" },
      ),
    ).toBe(run);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(writer.tryExecute).not.toHaveBeenCalled();
  });

  it("persists through SQLite when the writer declines during routing", async () => {
    writer.state.ready = true;
    writer.state.denyRouting = true;
    const fallback = vi.fn<() => ScheduledTaskRun | null>(() => run);
    routeScheduleRunState(
      { id: run.id, unread: false },
      { fallback, current: () => run, now: () => "2026-07-10T00:05:00.000Z" },
    );
    expect(fallback).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(fallback).toHaveBeenCalledTimes(1);
  });
});

describe("routeScheduleRunsInterrupt", () => {
  it("routes startup interruption when the writer is ready", () => {
    writer.state.ready = true;
    const fallback = vi.fn<() => void>();
    routeScheduleRunsInterrupt(task.id, "2026-07-10T00:05:00.000Z", fallback);
    expect(writer.executeOp).toHaveBeenCalledWith("interrupt_schedule_runs", {
      scheduleId: task.id,
      completedAt: "2026-07-10T00:05:00.000Z",
    });
    expect(fallback).not.toHaveBeenCalled();
  });

  it("runs the wired startup sweep when no writer is ready", () => {
    const fallback = vi.fn<() => void>();
    routeScheduleRunsInterrupt(task.id, "2026-07-10T00:05:00.000Z", fallback);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(writer.tryExecute).not.toHaveBeenCalled();
  });
});
