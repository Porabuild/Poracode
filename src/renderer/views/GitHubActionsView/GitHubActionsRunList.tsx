import { Button, Dropdown, Label, Link, Tooltip } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  CircleStop,
  Clock3,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  MoreHorizontal,
  RotateCcw,
  Trash2,
  Workflow,
} from "lucide-react";
import type { GitHubActionsRun } from "@/shared/contracts";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { EmptyState } from "@/renderer/components/common/EmptyState";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { RelativeTime } from "@/renderer/components/common/RelativeTime";
import { ResponsiveContextMenu } from "@/renderer/components/common/ResponsiveContextMenu";
import { SidebarButton } from "@/renderer/components/common/SidebarButton";
import { formatShortDateTime } from "@/renderer/utils/formatTime";
import { openExternalWithFeedback } from "@/renderer/utils/openExternal";
import {
  formatRunDuration,
  formatRunTitle,
  isRunCompleted,
  isRunFailed,
} from "./gitHubActionsFormat";
import { StatusIndicator } from "./GitHubActionsStatusIcon";

export function GitHubActionsRunList(props: {
  runs: GitHubActionsRun[];
  selectedRunId: number | null;
  loading: boolean;
  pendingRunId: number | null;
  hasActiveFilters?: boolean;
  onClearFilters?: () => void;
  onSelectRun: (runId: number | null) => void;
  onRerun: (run: GitHubActionsRun, failedOnly: boolean) => void;
  onCancel: (run: GitHubActionsRun) => void;
  onDelete: (run: GitHubActionsRun) => void;
}) {
  const { t } = useLingui();
  const compactLayout = useCompactLayout();

  if (props.runs.length === 0) {
    if (props.loading) {
      return compactLayout ? (
        <div className="flex justify-center py-12 text-muted">
          <PixelLoader size="md" aria-label={t`Loading workflow runs`} />
        </div>
      ) : (
        <ContentSurface variant="group" className="overflow-hidden">
          <div className="sr-only" role="status">
            {t`Loading workflow runs`}
          </div>
          {Array.from({ length: 6 }, (_, index) => (
            <div key={index} className="flex min-h-[58px] items-center gap-3 px-3.5 py-2.5">
              <div className="size-4 shrink-0 rounded-full bg-foreground/[0.08]" />
              <div className="min-w-0 flex-1 space-y-2">
                <div className="h-3.5 w-2/5 rounded bg-foreground/[0.08]" />
                <div className="h-2.5 w-1/3 rounded bg-foreground/[0.05]" />
              </div>
              <div className="h-3 w-14 shrink-0 rounded bg-foreground/[0.05]" />
            </div>
          ))}
        </ContentSurface>
      );
    }

    if (props.hasActiveFilters) {
      return (
        <EmptyState
          density="spacious"
          framed
          icon={<Workflow className="size-7" />}
          title={<Trans>No matching workflow runs.</Trans>}
          description={<Trans>Try adjusting your search or filter criteria.</Trans>}
          action={
            props.onClearFilters ? (
              <Button size="sm" variant="tertiary" onPress={props.onClearFilters}>
                <Trans>Clear filters</Trans>
              </Button>
            ) : null
          }
        />
      );
    }

    return (
      <EmptyState
        density="spacious"
        framed
        icon={<Workflow className="size-8" />}
        title={<Trans>No workflow runs found.</Trans>}
      />
    );
  }

  if (compactLayout) {
    return (
      <nav aria-label={t`Workflow runs`}>
        {props.runs.map((run) => {
          const completed = isRunCompleted(run);
          const failed = isRunFailed(run);
          const duration = formatRunDuration(run);
          const title = formatRunTitle(run, t`Workflow run`);
          return (
            <ResponsiveContextMenu
              key={run.id}
              label={title}
              items={[
                ...(run.url
                  ? [
                      {
                        id: "open",
                        label: t`Open on GitHub`,
                        icon: <ExternalLink className="size-4" />,
                      },
                    ]
                  : []),
                {
                  id: "cancel",
                  label: t`Cancel workflow`,
                  icon: <CircleStop className="size-4" />,
                  isDisabled: completed,
                },
                {
                  id: "rerun",
                  label: t`Re-run all jobs`,
                  icon: <RotateCcw className="size-4" />,
                  isDisabled: !completed,
                },
                ...(failed
                  ? [
                      {
                        id: "rerun-failed",
                        label: t`Re-run failed jobs`,
                        icon: <RotateCcw className="size-4" />,
                      },
                    ]
                  : []),
                {
                  id: "delete",
                  label: t`Delete workflow run`,
                  icon: <Trash2 className="size-4" />,
                  variant: "danger" as const,
                  isDisabled: !completed,
                },
              ]}
              onAction={(key) => {
                if (key === "open" && run.url) void openExternalWithFeedback(run.url);
                if (key === "rerun") props.onRerun(run, false);
                if (key === "rerun-failed") props.onRerun(run, true);
                if (key === "cancel") props.onCancel(run);
                if (key === "delete") props.onDelete(run);
              }}
            >
              <SidebarButton
                className="poracode-sidebar-thread-row"
                size="xs"
                icon={
                  <StatusIndicator
                    status={run.status}
                    conclusion={run.conclusion}
                    showLabel={false}
                  />
                }
                label={
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="truncate font-medium text-foreground">{title}</span>
                    <span className="flex min-w-0 items-center gap-2 text-[10px] text-muted">
                      {run.headBranch ? (
                        <span className="truncate font-mono">{run.headBranch}</span>
                      ) : null}
                      {run.event ? <span className="truncate">{run.event}</span> : null}
                      <span className="shrink-0 tabular-nums">#{run.number}</span>
                      {duration ? <span className="shrink-0 tabular-nums">{duration}</span> : null}
                      {run.createdAt ? (
                        <RelativeTime iso={run.createdAt} className="shrink-0 tabular-nums" />
                      ) : null}
                    </span>
                  </span>
                }
                isDisabled={props.pendingRunId === run.id}
                onPress={() => props.onSelectRun(run.id)}
              />
            </ResponsiveContextMenu>
          );
        })}
      </nav>
    );
  }

  return (
    <ContentSurface variant="group" className="overflow-hidden">
      {props.runs.map((run) => {
        const selected = props.selectedRunId === run.id;
        const completed = isRunCompleted(run);
        const failed = isRunFailed(run);
        const duration = formatRunDuration(run);
        const title = formatRunTitle(run, t`Workflow run`);
        const createdTooltip = formatShortDateTime(run.createdAt);

        return (
          <div
            key={run.id}
            data-selected={selected ? "" : undefined}
            className={`group flex min-h-[58px] w-full items-center gap-2 pr-2.5 transition-colors ${
              selected ? "bg-[var(--row-active)]" : "hover:bg-[var(--row-hover)]"
            }`}
          >
            <Link
              aria-label={title}
              className="group/row flex min-h-[58px] min-w-0 flex-1 items-center gap-3 py-2.5 pl-3.5 pr-1 text-left no-underline"
              {...(selected ? { "aria-current": "true" as const } : {})}
              onPress={() => props.onSelectRun(run.id)}
            >
              <StatusIndicator status={run.status} conclusion={run.conclusion} showLabel={false} />

              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-baseline gap-2">
                  <span className="min-w-0 max-w-full truncate text-[13px] font-medium text-foreground underline-offset-2 group-hover/row:underline">
                    {title}
                  </span>
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted">
                    #{run.number}
                  </span>
                </div>

                <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted">
                  {run.headBranch ? (
                    <span className="inline-flex min-w-0 max-w-[16rem] items-center gap-1 font-mono">
                      <GitBranch className="size-3 shrink-0 opacity-70" aria-hidden />
                      <span className="truncate">{run.headBranch}</span>
                    </span>
                  ) : null}
                  {run.headSha ? (
                    <span className="hidden items-center gap-1 font-mono @md:inline-flex">
                      <GitCommitHorizontal className="size-3 shrink-0 opacity-70" aria-hidden />
                      <span>{run.headSha.slice(0, 7)}</span>
                    </span>
                  ) : null}
                  {run.event ? <span className="truncate text-muted/85">{run.event}</span> : null}
                </div>
              </div>

              <div className="hidden shrink-0 items-center gap-3 text-[11px] tabular-nums text-muted @sm:flex">
                {duration ? (
                  <span className="inline-flex items-center gap-1">
                    <Clock3 className="size-3 shrink-0 opacity-70" aria-hidden />
                    <span>{duration}</span>
                  </span>
                ) : null}
                {run.createdAt ? (
                  <span className="min-w-[2.25rem] text-right" title={createdTooltip || undefined}>
                    <RelativeTime iso={run.createdAt} />
                  </span>
                ) : null}
              </div>
            </Link>

            <div className="flex shrink-0 items-center justify-end gap-0.5">
              {run.url ? (
                <Tooltip delay={400}>
                  <Button
                    isIconOnly
                    size="sm"
                    variant="ghost"
                    className="size-7 min-w-0 text-muted hover:text-foreground"
                    aria-label={t`Open on GitHub`}
                    onPress={() => openExternalWithFeedback(run.url)}
                  >
                    <ExternalLink className="size-3.5" />
                  </Button>
                  <Tooltip.Content placement="top">
                    <Trans>Open on GitHub</Trans>
                  </Tooltip.Content>
                </Tooltip>
              ) : null}
              <Dropdown>
                <Button
                  isIconOnly
                  size="sm"
                  variant="ghost"
                  className="size-7 min-w-0 text-muted hover:text-foreground"
                  aria-label={t`Run actions`}
                  isDisabled={props.pendingRunId === run.id}
                >
                  <MoreHorizontal className="size-3.5" />
                </Button>
                <Dropdown.Popover placement="bottom end">
                  <Dropdown.Menu
                    aria-label={t`Run actions`}
                    onAction={(key) => {
                      if (key === "rerun") props.onRerun(run, false);
                      if (key === "rerun-failed") props.onRerun(run, true);
                      if (key === "cancel") props.onCancel(run);
                      if (key === "delete") props.onDelete(run);
                    }}
                  >
                    <Dropdown.Item
                      id="cancel"
                      textValue={t`Cancel workflow`}
                      isDisabled={completed}
                    >
                      <CircleStop className="size-3.5" />
                      <Label>
                        <Trans>Cancel workflow</Trans>
                      </Label>
                    </Dropdown.Item>
                    <Dropdown.Item
                      id="rerun"
                      textValue={t`Re-run all jobs`}
                      isDisabled={!completed}
                    >
                      <RotateCcw className="size-3.5" />
                      <Label>
                        <Trans>Re-run all jobs</Trans>
                      </Label>
                    </Dropdown.Item>
                    {failed ? (
                      <Dropdown.Item id="rerun-failed" textValue={t`Re-run failed jobs`}>
                        <RotateCcw className="size-3.5" />
                        <Label>
                          <Trans>Re-run failed jobs</Trans>
                        </Label>
                      </Dropdown.Item>
                    ) : null}
                    <Dropdown.Item
                      id="delete"
                      textValue={t`Delete workflow run`}
                      variant="danger"
                      isDisabled={!completed}
                    >
                      <Trash2 className="size-3.5" />
                      <Label>
                        <Trans>Delete workflow run</Trans>
                      </Label>
                    </Dropdown.Item>
                  </Dropdown.Menu>
                </Dropdown.Popover>
              </Dropdown>
            </div>
          </div>
        );
      })}
    </ContentSurface>
  );
}
