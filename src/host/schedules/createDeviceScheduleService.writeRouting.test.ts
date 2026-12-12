import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduledTask, ScheduledTaskInput, ScheduledTaskRun } from "@/shared/contracts";
import { closeDatabase, getSqlite, initDatabase } from "@/host/db/connection";
import { nativeBindingEnv } from "@/host/db/runtimeItems.testFixtures";
import { dbGetSchedule, dbUpsertSchedule } from "@/host/db/schedules";
import { dbInsertScheduleRun } from "@/host/db/scheduleRuns";
import { createDeviceScheduleService } from "./index";

const writer = vi.hoisted(() => {
  const state = { ready: false };
  const executeOp = vi.fn<(op: string, params: Record<string, unknown>) => Promise<unknown>>(
    async () => null,
  );
  const tryExecute = vi.fn<
    (
      op: string,
      params: Record<string, unknown>,
    ) => Promise<{ routed: false } | { routed: true; result: unknown }>
  >(async (op, params) => {
    if (!state.ready) return { routed: false } as const;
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

const input: ScheduledTaskInput = {
  name: "Nightly brief",
  prompt: "Summarize the day.",
  agentKind: "claude:home",
  config: { model: "claude-fable-5" },
  recurrence: { kind: "hourly", minute: 0 },
  enabled: true,
};

const task: ScheduledTask = {
  id: "11111111-1111-4111-8111-111111111111",
  ...input,
  automation: {
    version: 1,
    mode: { kind: "new-thread" },
    maxRuntimeSeconds: 3600,
    maxIterations: null,
    stopOnError: false,
    misfirePolicy: "coalesce",
    retryPolicy: { kind: "none" },
    completionPolicy: { kind: "none" },
  },
  nextRunAt: "2026-07-10T01:00:00.000Z",
  lastRunAt: null,
  lastCompletedAt: null,
  lastStatus: "never",
  lastResult: null,
  lastError: null,
  iterationCount: 0,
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
  automationSnapshot: task.automation!,
};

const priorBinding = process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
beforeEach(() => {
  if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
  initDatabase(":memory:");
  dbUpsertSchedule(task);
  dbInsertScheduleRun(run);
  writer.state.ready = false;
  writer.executeOp.mockClear();
  writer.tryExecute.mockClear();
});
afterEach(() => {
  closeDatabase();
  if (priorBinding === undefined) delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  else process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = priorBinding;
});

describe("createDeviceScheduleService writer routing", () => {
  it("routes schedule create and run-state writes when the writer is ready", () => {
    writer.state.ready = true;
    const service = createDeviceScheduleService({
      runTask: async () => "Done",
      onError: () => {},
    });

    const created = service.create(input);
    expect(writer.executeOp).toHaveBeenCalledWith("upsert_schedule", { task: created });
    expect(dbGetSchedule(created.id)).toBeNull();

    const updated = service.updateRunState({ id: run.id, unread: false });
    expect(writer.executeOp).toHaveBeenCalledWith("update_schedule_run_state", {
      id: run.id,
      unread: false,
    });
    expect(updated?.result).toMatchObject({ unread: false, archivedAt: null });
    service.dispose();
  });

  it("keeps the synchronous store and run-state transition without a writer", () => {
    const service = createDeviceScheduleService({ runTask: async () => "Done" });

    const created = service.create(input);
    expect(dbGetSchedule(created.id)?.name).toBe(input.name);
    expect(writer.tryExecute).not.toHaveBeenCalled();

    const updated = service.updateRunState({ id: run.id, archived: true });
    expect(updated?.result).toMatchObject({ unread: false, archivedAt: expect.any(String) });
    service.dispose();
  });

  it("refuses a routed full save over unsupported stored selection bytes", () => {
    getSqlite()
      .prepare("UPDATE scheduled_tasks SET config = ? WHERE id = ?")
      .run(JSON.stringify({ model: "claude-fable-5", selectionBinding: { version: 2 } }), task.id);
    writer.state.ready = true;
    const service = createDeviceScheduleService({
      runTask: async () => "Done",
      onError: () => {},
    });

    expect(() => service.update(task.id, input)).toThrow(/unsupported selection data/i);
    expect(writer.executeOp).not.toHaveBeenCalled();
    service.dispose();
  });
});
