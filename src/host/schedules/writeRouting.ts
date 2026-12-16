import { assertSelectionJsonReplaceable } from "@/host/db/persistedSelectionData";
import { nativeSchedules } from "@/host/db/scheduleRuns";
import { scheduleRuntimePatchSchema } from "@/host/db/scheduleRuntimePatch";
import { scheduledTaskSchema, type ScheduledTask } from "@/shared/contracts";
import type { ScheduleStore } from "./ScheduleService";

function applyScheduleRuntimePatch(
  task: ScheduledTask,
  patch: ReturnType<typeof scheduleRuntimePatchSchema.parse>,
): ScheduledTask {
  return {
    ...task,
    ...(patch.iterationCount !== undefined ? { iterationCount: patch.iterationCount } : {}),
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    ...(patch.nextRunAt !== undefined ? { nextRunAt: patch.nextRunAt } : {}),
    ...(patch.lastRunAt !== undefined ? { lastRunAt: patch.lastRunAt } : {}),
    ...(patch.lastCompletedAt !== undefined ? { lastCompletedAt: patch.lastCompletedAt } : {}),
    ...(patch.lastStatus !== undefined ? { lastStatus: patch.lastStatus } : {}),
    ...(patch.lastResult !== undefined ? { lastResult: patch.lastResult } : {}),
    ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
    updatedAt: patch.updatedAt,
  };
}

interface Pending {
  value: ScheduledTask | null;
  receipt: Promise<void>;
  config: string | null | undefined;
}

/** The timer needs synchronous read-your-writes. External acknowledgements
 * and launches await the receipt for the exact mutation they observed. */
export function createRoutedScheduleStore(
  store: Pick<ScheduleStore, "list" | "get">,
  options: {
    reportError?: (id: string, error: unknown) => void;
    commit?: (id: string, op: string, params: Record<string, unknown>) => Promise<void>;
    storedConfig?: (id: string) => string | null;
  } = {},
): ScheduleStore {
  const writer = nativeSchedules();
  const pending = new Map<string, Pending>();
  function dispatch(
    id: string,
    value: ScheduledTask | null,
    op: string,
    params: Record<string, unknown>,
    config: string | null | undefined,
  ) {
    writer.assertOwner();
    const receipt = options.commit ? options.commit(id, op, params) : writer.write(op, params);
    const entry = { value, receipt, config };
    pending.set(id, entry);
    const retire = () => {
      if (pending.get(id) === entry) pending.delete(id);
    };
    void receipt.then(retire, (error: unknown) => {
      retire();
      try {
        options.reportError?.(id, error);
      } catch {
        /* Reporting cannot change a receipt. */
      }
    });
  }
  return {
    pending: (id) => pending.get(id)?.receipt,
    list: () => {
      writer.assertOwner();
      if (!pending.size) return store.list();
      const rows = new Map(store.list().map((task) => [task.id, task]));
      for (const [id, { value }] of pending) {
        if (value) rows.set(id, value);
        else rows.delete(id);
      }
      return [...rows.values()];
    },
    get: (id) => {
      writer.assertOwner();
      const current = pending.get(id);
      return current ? current.value : store.get(id);
    },
    upsert: (task) => {
      writer.assertOwner();
      const current = pending.get(task.id);
      const expectedConfig =
        current?.config !== undefined ? current.config : (options.storedConfig?.(task.id) ?? null);
      assertSelectionJsonReplaceable(expectedConfig);
      const validated = scheduledTaskSchema.parse(task);
      dispatch(
        task.id,
        validated,
        "upsert_schedule_reviewed",
        { task: validated, expectedConfig },
        JSON.stringify(validated.config),
      );
    },
    patchRuntime: (id, input) => {
      const patch = scheduleRuntimePatchSchema.parse(input);
      writer.assertOwner();
      const current = pending.get(id);
      const task = current ? current.value : store.get(id);
      dispatch(
        id,
        task ? applyScheduleRuntimePatch(task, patch) : null,
        "patch_schedule_runtime",
        { id, patch },
        current?.config,
      );
    },
    delete: (id) => dispatch(id, null, "delete_schedule", { id }, null),
  };
}
