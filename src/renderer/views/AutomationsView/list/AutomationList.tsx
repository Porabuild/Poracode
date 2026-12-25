import type { ReactNode } from "react";
import { Plural, Trans } from "@lingui/react/macro";
import type { ScheduledTask } from "@/shared/contracts";
import { EmptyState } from "@/renderer/components/common/EmptyState";
import { AutomationRow } from "./AutomationRow";
import type { AutomationGroup, AutomationGroupId } from "../model/automationGroups";

const groupTitles: Record<AutomationGroupId, ReactNode> = {
  attention: <Trans>Needs attention</Trans>,
  active: <Trans>Active</Trans>,
  paused: <Trans>Paused</Trans>,
  finished: <Trans>Finished</Trans>,
};

export function AutomationList(props: {
  groups: AutomationGroup[];
  selectedId: string | null;
  hiddenByWorkspaceCount: number;
  projectName: (task: ScheduledTask) => string;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="space-y-4">
      {props.groups.map((group) => (
        <section key={group.id} className="space-y-0.5">
          <h2 className="px-2.5 pb-1 text-xs font-medium text-muted">
            {groupTitles[group.id]}{" "}
            <span className="font-normal tabular-nums text-muted/70">{group.tasks.length}</span>
          </h2>
          {group.tasks.map((task) => (
            <AutomationRow
              key={task.id}
              task={task}
              projectName={props.projectName(task)}
              selected={task.id === props.selectedId}
              onSelect={props.onSelect}
            />
          ))}
        </section>
      ))}
      {props.groups.length === 0 ? (
        <EmptyState density="compact">
          <Trans>No matching automations.</Trans>
        </EmptyState>
      ) : null}
      {props.hiddenByWorkspaceCount > 0 ? (
        <p className="px-2.5 text-xs text-muted">
          <Plural
            value={props.hiddenByWorkspaceCount}
            one="# automation belongs to a project in another workspace."
            other="# automations belong to projects in another workspace."
          />
        </p>
      ) : null}
    </div>
  );
}
