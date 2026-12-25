import type { ScheduledTask } from "@/shared/contracts";
import { nextScheduleRunAt } from "@/shared/schedules";

export const AUTOMATION_GROUP_IDS = ["attention", "active", "paused", "finished"] as const;
export type AutomationGroupId = (typeof AUTOMATION_GROUP_IDS)[number];

export interface AutomationGroup {
  id: AutomationGroupId;
  tasks: ScheduledTask[];
}

export function isAutomationRunning(task: ScheduledTask): boolean {
  return task.lastStatus === "running" || task.lastStatus === "waiting-for-approval";
}

/** Whether no scheduled time is left before the automation's end date. */
function hasReachedEnd(task: ScheduledTask, now: number): boolean {
  const endsAt = task.automation?.endsAt;
  if (!endsAt) return false;
  const end = Date.parse(endsAt);
  try {
    const next = nextScheduleRunAt(task.recurrence, now);
    return next === null || Date.parse(next) > end;
  } catch {
    // The host may know a time zone or cron expression that this client does not.
    return end <= now;
  }
}

/** A disabled automation that has nothing left to run, as opposed to one the user paused. */
function hasFinished(task: ScheduledTask): boolean {
  if (task.enabled) return false;
  if (task.recurrence.kind === "once") {
    return (
      task.lastRunAt !== null && Date.parse(task.lastRunAt) >= Date.parse(task.recurrence.runAt)
    );
  }
  if (hasReachedEnd(task, Date.now())) return true;
  const limit = task.automation?.maxIterations ?? null;
  return limit !== null && (task.iterationCount ?? 0) >= limit;
}

export function automationGroupId(task: ScheduledTask): AutomationGroupId {
  if (
    task.lastStatus === "waiting-for-approval" ||
    task.lastStatus === "failed" ||
    task.lastStatus === "interrupted"
  )
    return "attention";
  // The host disables a one-time automation as it launches, so check the run first.
  if (task.lastStatus === "running" || task.enabled) return "active";
  return hasFinished(task) ? "finished" : "paused";
}

function nextRunOrder(task: ScheduledTask): number {
  return task.nextRunAt ? Date.parse(task.nextRunAt) : Number.POSITIVE_INFINITY;
}

/** Non-empty groups in display order; soonest next run first, then by name. */
export function groupAutomations(tasks: readonly ScheduledTask[], query = ""): AutomationGroup[] {
  const needle = query.trim().toLocaleLowerCase();
  const matching = needle
    ? tasks.filter(
        (task) =>
          task.name.toLocaleLowerCase().includes(needle) ||
          task.prompt.toLocaleLowerCase().includes(needle),
      )
    : tasks;
  return AUTOMATION_GROUP_IDS.map((id) => ({
    id,
    tasks: matching
      .filter((task) => automationGroupId(task) === id)
      .sort((left, right) => {
        const a = nextRunOrder(left);
        const b = nextRunOrder(right);
        return a === b ? left.name.localeCompare(right.name) : a - b;
      }),
  })).filter((group) => group.tasks.length > 0);
}
