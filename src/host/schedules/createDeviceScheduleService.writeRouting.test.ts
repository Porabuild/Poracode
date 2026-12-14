import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduledTask, ScheduledTaskInput, ScheduledTaskRun } from "@/shared/contracts";
import { closeDatabase, getSqlite, initDatabase } from "@/host/db/connection";
import { nativeBindingEnv } from "@/host/db/runtimeItems.testFixtures";
import { dbGetSchedule } from "@/host/db/schedules.testFixtures";
import { dbUpsertSchedule } from "@/host/db/schedules.testFixtures";
import { dbInsertScheduleRun } from "@/host/db/scheduleRuns.testFixtures";
import { createDeviceScheduleService } from "./index";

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
});
afterEach(() => {
  closeDatabase();
  if (priorBinding === undefined) delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  else process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = priorBinding;
});

describe("createDeviceScheduleService writer routing", () => {
  it("routes schedule create and run-state writes when the writer is ready", async () => {
    writer.state.ready = true;
    const service = createDeviceScheduleService({
      runTask: async () => "Done",
      onError: () => {},
    });

    writer.executeOp.mockResolvedValueOnce([]);
    await service.prepare();
    writer.executeOp.mockImplementationOnce(async (_op, { params }) => {
      const { task: created } = params as { task: ScheduledTask };
      return { task: created, config: JSON.stringify(created.config) };
    });
    const created = service.create(input);
    expect(writer.executeOp).toHaveBeenCalledWith("change_schedule_timer", {
      op: "upsert_schedule_reviewed",
      params: { task: created, expectedConfig: null },
    });
    expect(dbGetSchedule(created.id)).toBeNull();

    await service.pending(created.id);
    writer.executeOp.mockResolvedValueOnce({
      ...run,
      result: {
        outcome: "unknown",
        summary: null,
        severity: "info",
        unread: false,
        archivedAt: null,
        changedFiles: [],
        stopReason: null,
      },
    });
    const updated = await service.updateRunState({ id: run.id, unread: false });
    expect(writer.executeOp).toHaveBeenCalledWith("update_schedule_run_state", {
      id: run.id,
      unread: false,
    });
    expect(updated?.result).toMatchObject({ unread: false, archivedAt: null });
    service.dispose();
  });

  it("fails closed without a writer and leaves the SQLite ledger untouched", async () => {
    const service = createDeviceScheduleService({ runTask: async () => "Done" });
    expect(() => service.create(input)).toThrow(/Native host unavailable/);
    await expect(service.updateRunState({ id: run.id, archived: true })).rejects.toThrow(
      /Native host unavailable/,
    );
    expect(getSqlite().prepare("SELECT archived_at FROM scheduled_task_runs").get()).toEqual({
      archived_at: null,
    });
    expect(writer.executeOp).not.toHaveBeenCalled();
    service.dispose();
  });

  it("refuses a routed full save over unsupported stored selection bytes", async () => {
    getSqlite()
      .prepare("UPDATE scheduled_tasks SET config = ? WHERE id = ?")
      .run(JSON.stringify({ model: "claude-fable-5", selectionBinding: { version: 2 } }), task.id);
    writer.state.ready = true;
    const service = createDeviceScheduleService({
      runTask: async () => "Done",
      onError: () => {},
    });

    const row = getSqlite()
      .prepare("SELECT config FROM scheduled_tasks WHERE id=?")
      .get(task.id) as { config: string };
    writer.executeOp.mockResolvedValueOnce([{ task: dbGetSchedule(task.id), config: row.config }]);
    await service.prepare();
    writer.executeOp.mockClear();
    expect(() => service.update(task.id, input)).toThrow(/unsupported selection data/i);
    expect(writer.executeOp).not.toHaveBeenCalled();
    service.dispose();
  });
});
