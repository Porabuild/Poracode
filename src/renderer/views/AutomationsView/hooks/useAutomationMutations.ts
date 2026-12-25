import { useEffect, useRef } from "react";
import type {
  ScheduledTask,
  ScheduledTaskInput,
  UpdateScheduleRunStatePayload,
} from "@/shared/contracts";
import { toErrorMessage } from "@/shared/errorMessage";
import { callHostProcedure } from "@/renderer/state/hostProcedures";
import { scheduleDraftInput, taskScheduleDraft } from "../model/scheduleDraft";

type SetTasks = (
  update: (tasks: ScheduledTask[]) => ScheduledTask[],
  options?: { optimistic: boolean },
) => void;

/** A quick run can finish and refresh the list before its start reply arrives. */
function replaceTask(tasks: ScheduledTask[], next: ScheduledTask): ScheduledTask[] {
  return tasks.map((task) =>
    task.id === next.id && task.updatedAt <= next.updatedAt ? next : task,
  );
}

/**
 * Every write to the selected host's automations. A result may arrive after the
 * user switched machines, so only the machine that issued a write may install it.
 */
export function useAutomationMutations(options: {
  machineId: string;
  /** The paired host to command; undefined is the attached host. */
  hostKey: string | undefined;
  setTasks: SetTasks;
  onError: (message: string) => void;
}) {
  const { machineId, hostKey, setTasks, onError } = options;
  const machineRef = useRef(machineId);
  const pendingToggles = useRef(
    new Map<string, { seq: number; baselineEnabled: boolean; tail: Promise<void> }>(),
  );
  useEffect(() => {
    machineRef.current = machineId;
    pendingToggles.current.clear();
  }, [machineId]);

  const isCurrent = () => machineRef.current === machineId;

  /** Runs a write; resolves to null when it failed or the machine changed. */
  async function attempt<T>(write: () => Promise<T>): Promise<{ value: T } | null> {
    onError("");
    try {
      const value = await write();
      return isCurrent() ? { value } : null;
    } catch (failure) {
      if (isCurrent()) onError(toErrorMessage(failure));
      return null;
    }
  }

  async function create(input: ScheduledTaskInput): Promise<ScheduledTask | null> {
    const created = await attempt(() => callHostProcedure(hostKey, "createSchedule", input));
    if (!created) return null;
    // The host's change event can refresh the list before this reply arrives.
    setTasks((tasks) => [...tasks.filter((task) => task.id !== created.value.id), created.value]);
    return created.value;
  }

  async function update(id: string, task: ScheduledTaskInput): Promise<ScheduledTask | null> {
    const updated = await attempt(() => callHostProcedure(hostKey, "updateSchedule", { id, task }));
    if (!updated) return null;
    setTasks((tasks) => replaceTask(tasks, updated.value));
    return updated.value;
  }

  async function remove(id: string): Promise<boolean> {
    const removed = await attempt(() => callHostProcedure(hostKey, "deleteSchedule", { id }));
    if (!removed) return false;
    setTasks((tasks) => tasks.filter((task) => task.id !== id));
    return true;
  }

  async function runNow(id: string): Promise<ScheduledTask | null> {
    const started = await attempt(() => callHostProcedure(hostKey, "runScheduleNow", { id }));
    if (!started) return null;
    setTasks((tasks) => replaceTask(tasks, started.value));
    return started.value;
  }

  /**
   * Flips the row at once and sends one update at a time per automation, so rapid
   * clicks land in order. If the last one fails, the row returns to the state it
   * had before the first click rather than to an intermediate optimistic one.
   */
  function toggleEnabled(task: ScheduledTask) {
    onError("");
    const enabled = !task.enabled;
    const existing = pendingToggles.current.get(task.id);
    const seq = (existing?.seq ?? 0) + 1;
    const baselineEnabled = existing ? existing.baselineEnabled : task.enabled;
    const input = { ...scheduleDraftInput(taskScheduleDraft(task)), enabled };
    const settle = (): boolean => {
      if (pendingToggles.current.get(task.id)?.seq !== seq) return false;
      pendingToggles.current.delete(task.id);
      return true;
    };
    setTasks((tasks) => replaceTask(tasks, { ...task, enabled }), { optimistic: true });
    const tail = (existing?.tail ?? Promise.resolve()).then(async () => {
      if (!isCurrent()) return;
      try {
        const next = await callHostProcedure(hostKey, "updateSchedule", {
          id: task.id,
          task: input,
        });
        if (isCurrent() && settle()) setTasks((tasks) => replaceTask(tasks, next));
      } catch (failure) {
        if (!isCurrent()) return;
        if (settle())
          setTasks((tasks) =>
            tasks.map((candidate) =>
              candidate.id === task.id && candidate.enabled === enabled
                ? { ...candidate, enabled: baselineEnabled }
                : candidate,
            ),
          );
        onError(toErrorMessage(failure));
      }
    });
    pendingToggles.current.set(task.id, { seq, baselineEnabled, tail });
  }

  return {
    create,
    update,
    remove,
    runNow,
    toggleEnabled,
    updateRun: (payload: UpdateScheduleRunStatePayload) =>
      attempt(() => callHostProcedure(hostKey, "updateScheduleRunState", payload)),
    cancelRun: (id: string) =>
      attempt(() => callHostProcedure(hostKey, "cancelScheduleRun", { id })),
  };
}
