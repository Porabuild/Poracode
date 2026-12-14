import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduledTask, ScheduledTaskRun } from "@/shared/contracts";
import type { ScheduleStore } from "./ScheduleService";
import { createRoutedScheduleStore } from "./writeRouting";
import { nativeSchedules } from "@/host/db/scheduleRuns";

const writer = vi.hoisted(() => ({
  state: { ready: false },
  executeOp: vi.fn<(op: string, params: Record<string, unknown>) => Promise<unknown>>(
    async () => null,
  ),
}));
vi.mock("@/host/db/asyncWrites", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/host/db/asyncWrites")>()),
  getAsyncDatabaseWrites: () => (writer.state.ready ? writer : null),
}));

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
  writer.executeOp.mockClear();
});

describe("createRoutedScheduleStore", () => {
  it("routes schedule mutations through the writer with exact op params", async () => {
    writer.state.ready = true;
    const base = memoryStore();
    const store = createRoutedScheduleStore(base, { storedConfig: () => null });

    store.upsert(task);
    store.patchRuntime(task.id, { enabled: false, updatedAt: task.updatedAt });
    store.delete(task.id);

    expect(writer.executeOp.mock.calls).toEqual([
      ["upsert_schedule_reviewed", { task, expectedConfig: null }],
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

  it("refuses all mutations without a writer", () => {
    const base = memoryStore();
    const store = createRoutedScheduleStore(base);
    expect(() => store.upsert(task)).toThrow(/Native host unavailable/);
    expect(() => store.delete(task.id)).toThrow(/Native host unavailable/);
    expect(() => store.patchRuntime(task.id, { updatedAt: task.updatedAt })).toThrow(
      /Native host unavailable/,
    );
    expect(base.upsert).not.toHaveBeenCalled();
    expect(base.delete).not.toHaveBeenCalled();
    expect(base.patchRuntime).not.toHaveBeenCalled();
  });

  it("rejects a failed receipt without applying a synchronous edit", async () => {
    writer.state.ready = true;
    const base = memoryStore();
    const failure = new Error("full");
    const reportError = vi.fn<(id: string, error: unknown) => void>();
    const store = createRoutedScheduleStore(base, { storedConfig: () => null, reportError });
    writer.executeOp.mockRejectedValueOnce(failure);
    store.upsert(task);
    await expect(store.pending?.(task.id)).rejects.toBe(failure);
    expect(store.get(task.id)).toBeNull();
    expect(reportError).toHaveBeenCalledExactlyOnceWith(task.id, failure);
    expect(base.upsert).not.toHaveBeenCalled();
  });

  it("guards the actual stored bytes before a full save", () => {
    writer.state.ready = true;
    const base = memoryStore();
    const store = createRoutedScheduleStore(base, {
      storedConfig: () => JSON.stringify({ selectionBinding: { version: 2 } }),
    });
    expect(() => store.upsert(task)).toThrow(/unsupported selection data/i);
    expect(writer.executeOp).not.toHaveBeenCalled();
    expect(base.upsert).not.toHaveBeenCalled();
  });

  it("observes a routed upsert immediately and clears the overlay once the write settles", async () => {
    writer.state.ready = true;
    const base = memoryStore();
    const store = createRoutedScheduleStore(base, { storedConfig: () => null });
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
    const store = createRoutedScheduleStore(base, { storedConfig: () => null });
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
    const store = createRoutedScheduleStore(base, { storedConfig: () => null });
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

describe("native schedule ledger", () => {
  it("waits for committed edits and uses the authoritative result", async () => {
    writer.state.ready = true;
    const ledger = nativeSchedules();
    const gate = Promise.withResolvers<unknown>();
    writer.executeOp.mockReturnValueOnce(gate.promise);
    const done = vi.fn<() => void>();
    const result = ledger.updateRunState({ id: run.id, unread: true });
    void result.then(done);
    await flush();
    expect(done).not.toHaveBeenCalled();
    expect(writer.executeOp).toHaveBeenCalledExactlyOnceWith("update_schedule_run_state", {
      id: run.id,
      unread: true,
    });
    gate.resolve(run);
    await expect(result).resolves.toEqual(run);
  });
  it("rejects a write failure and a mismatched archive receipt", async () => {
    writer.state.ready = true;
    const ledger = nativeSchedules();
    writer.executeOp
      .mockRejectedValueOnce(new Error("refused"))
      .mockResolvedValueOnce({ ...run, id: task.id });
    await expect(ledger.updateRunState({ id: run.id, archived: true })).rejects.toThrow("refused");
    await expect(ledger.updateRunState({ id: run.id, archived: true })).rejects.toThrow(
      "another run",
    );
  });
  it("cannot switch to a replacement owner after startup", async () => {
    const ledger = nativeSchedules();
    writer.state.ready = true;
    await expect(ledger.updateRunState({ id: run.id, archived: false })).rejects.toThrow(
      /Native host unavailable/,
    );
    expect(writer.executeOp).not.toHaveBeenCalled();
  });
  it("rejects a lost receipt rather than retrying after shutdown", async () => {
    writer.state.ready = true;
    const pending = nativeSchedules().updateRunState({ id: run.id, unread: false });
    writer.state.ready = false;
    await expect(pending).rejects.toThrow(/Native host unavailable/);
    expect(writer.executeOp).toHaveBeenCalledTimes(1);
  });
  it("interrupts active attempts through the original writer", async () => {
    writer.state.ready = true;
    const ledger = nativeSchedules();
    await ledger.interrupt(task.id, task.updatedAt);
    expect(writer.executeOp).toHaveBeenCalledExactlyOnceWith("interrupt_schedule_runs", {
      scheduleId: task.id,
      completedAt: task.updatedAt,
    });
    writer.state.ready = false;
    await expect(ledger.interrupt(task.id, task.updatedAt)).rejects.toThrow(
      /Native host unavailable/,
    );
    expect(writer.executeOp).toHaveBeenCalledTimes(1);
  });
  it("keeps retry transitions on the writer without rescanning a stale result", async () => {
    writer.state.ready = true;
    const ledger = nativeSchedules();
    await ledger.transitionRetry(run.id, "retry-pending");
    await ledger.transitionRetry(run.id, "retry-attempt");
    await ledger.transitionRetry(run.id, "retry-cancelled");
    expect(writer.executeOp.mock.calls).toEqual(
      ["retry-pending", "retry-attempt", "retry-cancelled"].map((phase) => [
        "transition_schedule_retry",
        { id: run.id, phase },
      ]),
    );
  });
  it("reads capped task history, including explicit limits", async () => {
    writer.state.ready = true;
    writer.executeOp.mockResolvedValueOnce([run]).mockResolvedValueOnce([run]);
    const ledger = nativeSchedules();
    expect(await ledger.history(task.id)).toEqual([run]);
    expect(await ledger.history(task.id, 3)).toEqual([run]);
    expect(writer.executeOp.mock.calls).toEqual([
      ["read_schedule_runs", { scheduleId: task.id }],
      ["read_schedule_runs", { scheduleId: task.id, limit: 3 }],
    ]);
  });
});
