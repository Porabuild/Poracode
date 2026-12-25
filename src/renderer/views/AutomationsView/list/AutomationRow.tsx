import { useLingui } from "@lingui/react/macro";
import type { ScheduledTask } from "@/shared/contracts";
import { AutomationIcon } from "./AutomationIcon";
import { useAutomationFormat } from "../hooks/useAutomationFormat";
import { automationGroupId, isAutomationRunning } from "../model/automationGroups";

export function AutomationRow(props: {
  task: ScheduledTask;
  projectName: string;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const { t } = useLingui();
  const format = useAutomationFormat();
  const { task, selected } = props;
  const group = automationGroupId(task);
  const tone =
    group === "attention" ? "text-danger" : selected ? "text-foreground/70" : "text-muted";
  const status = isAutomationRunning(task)
    ? format.nextRun(task)
    : group === "attention"
      ? task.lastStatus === "failed"
        ? t`Last run failed`
        : t`Last run was interrupted`
      : group === "active" && task.recurrence.kind !== "once"
        ? t`Next ${format.nextRun(task)}`
        : null;

  return (
    <button
      type="button"
      aria-current={selected ? "true" : undefined}
      onClick={() => props.onSelect(task.id)}
      className={`flex w-full items-start gap-2.5 rounded-3xl px-2.5 py-2 text-left outline-none transition-colors focus-visible:focus-ring ${
        selected ? "bg-[var(--row-active)]" : "hover:bg-[var(--row-hover)]"
      }`}
    >
      <AutomationIcon task={task} className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0 flex-1 space-y-0.5">
        <span className="block truncate text-sm font-medium text-foreground">{task.name}</span>
        <span className="block truncate text-xs text-muted">
          {format.recurrence(task.recurrence)} · {props.projectName}
        </span>
        {status ? <span className={`block truncate text-xs ${tone}`}>{status}</span> : null}
      </span>
    </button>
  );
}
