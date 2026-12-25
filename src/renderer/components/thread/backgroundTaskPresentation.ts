import { Activity, Bot, Radio, Terminal, Workflow, Wrench, type LucideIcon } from "lucide-react";
import { msg } from "@lingui/core/macro";
import type { BackgroundTask } from "@/shared/contracts";

type TaskCategory = NonNullable<BackgroundTask["category"]> | "other";

export const BACKGROUND_TASK_CATEGORY_ICONS: Record<TaskCategory, LucideIcon> = {
  command: Terminal,
  monitor: Radio,
  tool: Wrench,
  agent: Bot,
  workflow: Workflow,
  other: Activity,
};

export const BACKGROUND_TASK_CATEGORY_LABELS = {
  command: msg`Command`,
  monitor: msg`Monitor`,
  tool: msg`Tool`,
  agent: msg`Agent`,
  workflow: msg`Workflow`,
  other: msg`Other`,
} as const;

export function backgroundTaskCategory(task: BackgroundTask): TaskCategory {
  return task.category ?? (task.kind === "command" ? "command" : "other");
}
