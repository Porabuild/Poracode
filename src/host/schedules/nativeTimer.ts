import { z } from "zod";
import {
  resolveScheduleAutomation,
  scheduledTaskSchema,
  scheduledTaskConfigSchema,
  type ScheduledTask,
} from "@/shared/contracts";
import { hasUnsupportedSelectionBinding } from "@/shared/persistedSelectionBinding";
import { msg } from "@/shared/messages";
import { bindNativeStorage } from "@/host/db/nativeStorage";
import { ScheduleExecutionAdmissionError } from "@/host/db/scheduleAdmissionError";
import { normalizeTimeZones } from "@/host/db/scheduleRuns";

const entry = z.strictObject({ task: scheduledTaskSchema, config: z.string() });
type Entry = z.infer<typeof entry>;

/** The timer needs synchronous reads between ticks. Its committed view is
 * populated once per owner, then only by the exact rows returned by Rust.
 * No display projection can authorize a replacement or a provider launch. */
export function nativeTimer() {
  const owner = bindNativeStorage();
  const rows = new Map<string, Entry>();
  let loading: Promise<void> | undefined;
  let ready = false;
  function requireReady() {
    owner.assertOwner();
    if (!ready) throw new Error("Schedule timer has not loaded.");
  }
  function prepare() {
    return (loading ??= owner
      .request("read_schedule_timer", {})
      .then((result) => {
        const entries = entry.array().parse(result);
        normalizeTimeZones(entries.map((e) => e.task));
        for (const item of entries) rows.set(item.task.id, item);
        ready = true;
      })
      .catch((error: unknown) => {
        loading = undefined;
        throw error;
      }));
  }
  function changed() {
    return new ScheduleExecutionAdmissionError("stale", msg("schedule.executionStale"));
  }
  const activeReads = new Set<{ id: string; invalidated: boolean }>();
  return {
    prepare,
    list() {
      requireReady();
      return Array.from(rows.values(), (item) => structuredClone(item.task));
    },
    get(id: string) {
      requireReady();
      return structuredClone(rows.get(id)?.task ?? null);
    },
    storedConfig(id: string) {
      requireReady();
      return rows.get(id)?.config ?? null;
    },
    async commit(id: string, op: string, params: Record<string, unknown>) {
      requireReady();
      for (const read of activeReads) if (read.id === id) read.invalidated = true;
      const result = entry
        .nullable()
        .parse(await owner.request("change_schedule_timer", { op, params }));
      if (op === "upsert_schedule_reviewed" && !result)
        throw new Error("Missing schedule receipt.");
      if (!result) rows.delete(id);
      else {
        if (result.task.id !== id) throw new Error("Incorrect schedule receipt.");
        normalizeTimeZones([result.task]);
        rows.set(id, result);
      }
    },
    async admit(task: ScheduledTask) {
      requireReady();
      if (hasUnsupportedSelectionBinding(task.config))
        throw new ScheduleExecutionAdmissionError(
          "unsupported",
          msg("modelSelection.unsupportedStoredData"),
        );
      scheduledTaskConfigSchema.parse(task.config);
      const read = { id: task.id, invalidated: false };
      activeReads.add(read);
      try {
        const result = await owner.request("admit_schedule_execution", {
          task: { ...task, automation: resolveScheduleAutomation(task.automation) },
        });
        if (read.invalidated) throw changed();
        if (result === "unsupported")
          throw new ScheduleExecutionAdmissionError(
            "unsupported",
            msg("modelSelection.unsupportedStoredData"),
          );
        if (result === "missing")
          throw new ScheduleExecutionAdmissionError("missing", msg("schedule.executionStale"));
        if (result !== "accepted") throw changed();
      } finally {
        activeReads.delete(read);
      }
    },
  };
}
