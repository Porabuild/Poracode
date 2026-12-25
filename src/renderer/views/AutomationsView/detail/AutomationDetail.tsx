import type { ReactNode } from "react";
import { Button, Tooltip } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { CirclePlay, Pause, Pencil, Play, Trash2 } from "lucide-react";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import {
  isShellAutomation,
  resolveScheduleAutomation,
  type AgentStatus,
  type ScheduledTask,
  type ScheduledTaskRun,
} from "@/shared/contracts";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { ItemMarkdown } from "@/renderer/components/thread/ChatPane/parts/items/ItemMarkdown";
import { formatEffortLabel } from "@/renderer/components/thread/threadDraftViewHelpers";
import { useAutomationFormat } from "../hooks/useAutomationFormat";
import { useAutomationRuns } from "../hooks/useAutomationRuns";
import type { AutomationHost } from "../hooks/useAutomationHost";
import { automationGroupId, isAutomationRunning } from "../model/automationGroups";
import { ShellOutput } from "../results/ShellOutput";
import { PaneHeader, PaneSection } from "./PaneHeader";
import { RecentRuns } from "./RecentRuns";

function Fact(props: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 text-sm">
      <dt className="shrink-0 text-muted">{props.label}</dt>
      <dd className="min-w-0 text-right text-foreground [overflow-wrap:anywhere]">
        {props.children}
      </dd>
    </div>
  );
}

export function AutomationDetail(props: {
  task: ScheduledTask;
  host: AutomationHost;
  agent: AgentStatus | undefined;
  projectName: string;
  onRunNow: (task: ScheduledTask) => void;
  onToggleEnabled: (task: ScheduledTask) => void;
  onEdit: (task: ScheduledTask) => void;
  onDelete: (task: ScheduledTask) => void;
  onOpenRun: (run: ScheduledTaskRun) => void;
}) {
  const { t } = useLingui();
  const format = useAutomationFormat();
  const { task, host, agent } = props;
  const { runs, error } = useAutomationRuns({
    scope: host.scope,
    taskId: task.id,
    eventHost: host.remoteKey,
    loadRuns: host.loadRuns,
  });
  const running = isAutomationRunning(task);
  const group = automationGroupId(task);
  const automation = resolveScheduleAutomation(task.automation);
  const shell = isShellAutomation(task);
  const { retryPolicy } = automation;
  const minutes = automation.maxRuntimeSeconds / 60;
  const status = running
    ? format.nextRun(task)
    : task.enabled
      ? t`Active`
      : group === "finished"
        ? t`Finished`
        : t`Paused`;
  const model =
    agent?.capabilities.models.find((candidate) => candidate.id === task.config.model)?.label ??
    task.config.model;

  return (
    <article className="@container space-y-6">
      <PaneHeader
        title={task.name}
        subtitle={`${status} · ${format.recurrence(task.recurrence)}`}
        actions={
          <>
            <Button
              size="sm"
              variant="tertiary"
              className="text-foreground"
              isDisabled={running}
              onPress={() => props.onRunNow(task)}
            >
              {running ? <PixelLoader size="sm" aria-hidden /> : <Play className="size-4" />}
              <Trans>Run now</Trans>
            </Button>
            {group === "finished" ? null : (
              <Button size="sm" variant="ghost" onPress={() => props.onToggleEnabled(task)}>
                {task.enabled ? <Pause className="size-4" /> : <CirclePlay className="size-4" />}
                {task.enabled ? <Trans>Pause</Trans> : <Trans>Resume</Trans>}
              </Button>
            )}
            <Button size="sm" variant="ghost" onPress={() => props.onEdit(task)}>
              <Pencil className="size-4" />
              <Trans>Edit</Trans>
            </Button>
            <Tooltip delay={0}>
              <Button
                size="sm"
                variant="ghost"
                isIconOnly
                className="text-muted hover:text-danger"
                aria-label={t`Delete automation`}
                onPress={() => props.onDelete(task)}
              >
                <Trash2 className="size-4" />
              </Button>
              <Tooltip.Content>{t`Delete automation`}</Tooltip.Content>
            </Tooltip>
          </>
        }
      />

      <div className="grid gap-6 @4xl:grid-cols-[minmax(0,1.6fr)_minmax(18rem,1fr)]">
        <div className="min-w-0 space-y-6">
          <PaneSection title={shell ? <Trans>Command</Trans> : <Trans>Instructions</Trans>}>
            <ContentSurface
              className={`p-4 whitespace-pre-wrap text-foreground [overflow-wrap:anywhere] ${shell ? "font-mono text-xs" : "text-sm"}`}
            >
              {task.prompt}
            </ContentSurface>
          </PaneSection>
          {task.lastError || task.lastResult ? (
            <PaneSection title={<Trans>Latest result</Trans>}>
              {task.lastError ? (
                <ContentSurface
                  role="alert"
                  className="p-4 text-sm whitespace-pre-wrap text-danger [overflow-wrap:anywhere]"
                >
                  {task.lastError}
                </ContentSurface>
              ) : shell ? (
                <ContentSurface className="p-4">
                  <ShellOutput text={task.lastResult ?? ""} />
                </ContentSurface>
              ) : (
                <ContentSurface className="p-4 [--lc-chat-font-size:0.875rem] [overflow-wrap:anywhere]">
                  <ItemMarkdown text={task.lastResult ?? ""} />
                </ContentSurface>
              )}
            </PaneSection>
          ) : null}
          <PaneSection title={<Trans>Recent runs</Trans>}>
            <RecentRuns runs={runs} error={error} onOpen={props.onOpenRun} />
          </PaneSection>
        </div>

        <PaneSection title={<Trans>Details</Trans>}>
          <ContentSurface className="p-4">
            <dl className="space-y-3">
              <Fact label={<Trans>Next run</Trans>}>{format.nextRun(task)}</Fact>
              <Fact label={<Trans>Last run</Trans>}>
                {task.lastRunAt ? format.dateTime(task.lastRunAt) : <Trans>Never</Trans>}
              </Fact>
              {automation.endsAt ? (
                <Fact label={<Trans>Ends</Trans>}>{format.endsAt(automation.endsAt)}</Fact>
              ) : null}
              <Fact label={<Trans>Project</Trans>}>{props.projectName}</Fact>
              {shell ? (
                <Fact label={<Trans>Action</Trans>}>
                  <Trans>Shell command</Trans>
                </Fact>
              ) : (
                <>
                  <Fact label={<Trans>Agent</Trans>}>{agent?.label ?? task.agentKind}</Fact>
                  <Fact label={<Trans>Model</Trans>}>
                    {task.config.effort
                      ? `${model} · ${formatEffortLabel(task.config.effort)}`
                      : model}
                  </Fact>
                  <Fact label={<Trans>Execution mode</Trans>}>
                    {automation.mode.kind === "heartbeat" ? (
                      <Trans>Heartbeat</Trans>
                    ) : (
                      <Trans>Single pass</Trans>
                    )}
                  </Fact>
                </>
              )}
              <Fact label={<Trans>Time limit</Trans>}>{t`${minutes} minutes`}</Fact>
              <Fact label={<Trans>Missed runs</Trans>}>
                {automation.misfirePolicy === "skip" ? (
                  <Trans>Skip missed runs</Trans>
                ) : automation.misfirePolicy === "coalesce" ? (
                  <Trans>Run once after reopening</Trans>
                ) : (
                  <Trans>Run the latest missed run</Trans>
                )}
              </Fact>
              <Fact label={<Trans>Retry policy</Trans>}>
                {retryPolicy.kind === "none" ? (
                  <Trans>No retries</Trans>
                ) : (
                  t`Up to ${retryPolicy.maxAttempts} attempts`
                )}
              </Fact>
              {automation.maxIterations === null ? null : (
                <Fact label={<Trans>Iterations</Trans>}>
                  {task.iterationCount ?? 0} / {automation.maxIterations}
                </Fact>
              )}
              {automation.completionPolicy.kind === "ai-evaluated" ? (
                <Fact label={<Trans>Stop when</Trans>}>{automation.completionPolicy.stopWhen}</Fact>
              ) : null}
            </dl>
          </ContentSurface>
        </PaneSection>
      </div>
    </article>
  );
}
