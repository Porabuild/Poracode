import { useEffect, useRef, useState } from "react";
import { Button, ButtonGroup, Dropdown, Label, Tooltip } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleStop,
  Clock3,
  Copy,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import type { GitHubActionsJob, GitHubActionsRun } from "@/shared/contracts";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { RelativeTime } from "@/renderer/components/common/RelativeTime";
import { formatShortDateTime } from "@/renderer/utils/formatTime";
import { openExternalWithFeedback } from "@/renderer/utils/openExternal";
import {
  formatIntervalDuration,
  formatRunDuration,
  formatRunTitle,
  isRunCompleted,
  isRunFailed,
  runTone,
  summarizeJobs,
} from "./gitHubActionsFormat";
import { StatusIndicator } from "./GitHubActionsStatusIcon";

function MetaItem(props: { label: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-medium text-muted">{props.label}</dt>
      <dd className="mt-0.5 flex min-w-0 items-center text-xs text-foreground">{props.children}</dd>
    </div>
  );
}

function JobRow(props: { job: GitHubActionsJob }) {
  const { t } = useLingui();
  const { job } = props;
  const hasSteps = job.steps.length > 0;
  const jobFailed = runTone(job) === "danger";
  const jobDuration = formatIntervalDuration(job.startedAt, job.completedAt);
  const completedSteps = hasSteps
    ? job.steps.filter((step) => step.status.toLowerCase() === "completed").length
    : 0;

  const jobHeader = (
    <>
      {hasSteps ? (
        <ChevronRight
          className="size-3.5 shrink-0 text-muted transition-transform duration-150 group-open:rotate-90"
          aria-hidden
        />
      ) : (
        <span className="size-3.5 shrink-0" aria-hidden />
      )}
      <StatusIndicator
        status={job.status}
        conclusion={job.conclusion}
        showLabel={false}
        size="sm"
      />
      <span
        className={`min-w-0 flex-1 truncate text-xs font-medium ${
          jobFailed ? "text-danger" : "text-foreground"
        } ${hasSteps ? "cursor-default" : ""}`}
      >
        {job.name}
      </span>
      <div className="flex shrink-0 items-center gap-2.5 text-[11px] tabular-nums text-muted">
        {hasSteps ? <span>{t`${completedSteps} of ${job.steps.length} steps`}</span> : null}
        {jobDuration ? (
          <span className="hidden min-w-[3.75rem] text-right font-mono @sm:inline">
            {jobDuration}
          </span>
        ) : null}
      </div>
      {job.url ? (
        <Tooltip delay={400}>
          <Button
            isIconOnly
            size="sm"
            variant="ghost"
            className="size-7 min-w-0 text-muted hover:text-foreground"
            aria-label={t`Open job on GitHub`}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            onPress={() => openExternalWithFeedback(job.url!)}
          >
            <ExternalLink className="size-3.5" />
          </Button>
          <Tooltip.Content placement="top">
            <Trans>Open job on GitHub</Trans>
          </Tooltip.Content>
        </Tooltip>
      ) : null}
    </>
  );

  if (!hasSteps) {
    return <div className="flex min-h-11 items-center gap-2 px-3 py-2">{jobHeader}</div>;
  }

  return (
    <details className="group">
      <summary className="flex min-h-11 list-none items-center gap-2 px-3 py-2 transition-colors hover:bg-[var(--row-hover)] [&::-webkit-details-marker]:hidden">
        {jobHeader}
      </summary>
      <div className="mb-2.5 ml-[23px] mr-3 space-y-0.5 border-l border-[var(--hairline)] pl-3.5 pt-0.5">
        {job.steps.map((step) => {
          const stepTone = runTone(step);
          const stepDuration = formatIntervalDuration(step.startedAt, step.completedAt);
          return (
            <div
              key={step.number}
              className="flex items-center gap-2.5 rounded-2xl px-1.5 py-1 text-xs transition-colors hover:bg-[var(--row-hover)]"
            >
              <StatusIndicator
                status={step.status}
                conclusion={step.conclusion}
                showLabel={false}
                size="sm"
              />
              <span
                className={`min-w-0 flex-1 truncate ${
                  stepTone === "danger"
                    ? "font-medium text-danger"
                    : stepTone === "muted"
                      ? "text-muted"
                      : "text-foreground/90"
                }`}
              >
                {step.name}
              </span>
              {stepDuration ? (
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted">
                  {stepDuration}
                </span>
              ) : null}
            </div>
          );
        })}
      </div>
    </details>
  );
}

export function GitHubActionsRunDetail(props: {
  run: GitHubActionsRun;
  loading: boolean;
  isPending: boolean;
  hasTopBanner?: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onRerun: (failedOnly: boolean) => void;
  onCancel: () => void;
  onDelete: () => void;
}) {
  const { t } = useLingui();
  const compactLayout = useCompactLayout();
  const completed = isRunCompleted(props.run);
  const failed = isRunFailed(props.run);
  const duration = formatRunDuration(props.run);
  const jobSummary = summarizeJobs(props.run.jobs);

  const jobsContainerRef = useRef<HTMLDivElement>(null);
  const [copiedSha, setCopiedSha] = useState(false);
  const [failedJobsOnly, setFailedJobsOnly] = useState(false);
  const [allExpanded, setAllExpanded] = useState(false);

  const [prevRunId, setPrevRunId] = useState(props.run.id);
  if (prevRunId !== props.run.id) {
    setPrevRunId(props.run.id);
    setCopiedSha(false);
    setFailedJobsOnly(false);
    setAllExpanded(false);
  }

  useEffect(() => {
    if (!copiedSha) return;
    const timer = window.setTimeout(() => setCopiedSha(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copiedSha]);

  function copyCommitSha() {
    if (!props.run.headSha) return;
    void navigator.clipboard
      ?.writeText(props.run.headSha)
      .then(() => {
        setCopiedSha(true);
      })
      .catch(() => {});
  }

  function toggleAllJobs() {
    const next = !allExpanded;
    setAllExpanded(next);
    const container = jobsContainerRef.current;
    if (!container) return;
    for (const details of container.querySelectorAll("details")) {
      details.open = next;
    }
  }

  const showFailedToggle = jobSummary.failed > 0 && props.run.jobs.length > 1;
  const effectiveFailedOnly = showFailedToggle && failedJobsOnly;
  const visibleJobs = effectiveFailedOnly
    ? props.run.jobs.filter((job) => runTone(job) === "danger")
    : props.run.jobs;
  const expandableCount = visibleJobs.filter((job) => job.steps.length > 0).length;
  const updatedTooltip = formatShortDateTime(props.run.updatedAt);
  const runTitle = formatRunTitle(props.run, t`Workflow run`);
  const showWorkflowSubtitle = Boolean(
    props.run.workflowName && props.run.workflowName !== runTitle,
  );

  return (
    <section
      className={`@container flex h-full min-w-0 flex-col bg-[var(--content-background)] ${
        compactLayout && !props.hasTopBanner ? "pt-[var(--m-page-header-safe-zone)]" : ""
      }`}
    >
      <div className="flex shrink-0 items-center gap-3 border-b border-[var(--hairline)] px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <StatusIndicator
              status={props.run.status}
              conclusion={props.run.conclusion}
              showLabel={false}
            />
            <h2 className="truncate text-sm font-semibold text-foreground">{runTitle}</h2>
          </div>
          <p className="mt-0.5 truncate text-xs text-muted">
            {showWorkflowSubtitle ? <>{props.run.workflowName} </> : null}
            <span className="font-mono tabular-nums">#{props.run.number}</span>
            {props.run.attempt > 1 ? (
              <span className="ml-1.5 text-muted/80">
                · <Trans>Attempt {props.run.attempt}</Trans>
              </span>
            ) : null}
          </p>
        </div>

        {compactLayout ? (
          <Dropdown>
            <Button
              isIconOnly
              size="sm"
              variant="ghost"
              aria-label={t`Run actions`}
              isDisabled={props.isPending}
            >
              <MoreHorizontal className="size-4" />
            </Button>
            <Dropdown.Popover placement="bottom end">
              <Dropdown.Menu
                aria-label={t`Run actions`}
                onAction={(key) => {
                  if (key === "refresh") props.onRefresh();
                  if (key === "open" && props.run.url) openExternalWithFeedback(props.run.url);
                  if (key === "cancel") props.onCancel();
                  if (key === "rerun") props.onRerun(false);
                  if (key === "rerun-failed") props.onRerun(true);
                  if (key === "delete") props.onDelete();
                }}
              >
                <Dropdown.Item id="refresh" textValue={t`Refresh run`}>
                  <RefreshCw className="size-3.5" />
                  <Label>
                    <Trans>Refresh run</Trans>
                  </Label>
                </Dropdown.Item>
                {props.run.url ? (
                  <Dropdown.Item id="open" textValue={t`Open on GitHub`}>
                    <ExternalLink className="size-3.5" />
                    <Label>
                      <Trans>Open on GitHub</Trans>
                    </Label>
                  </Dropdown.Item>
                ) : null}
                <Dropdown.Item id="cancel" textValue={t`Cancel workflow`} isDisabled={completed}>
                  <CircleStop className="size-3.5" />
                  <Label>
                    <Trans>Cancel workflow</Trans>
                  </Label>
                </Dropdown.Item>
                <Dropdown.Item id="rerun" textValue={t`Re-run all jobs`} isDisabled={!completed}>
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
        ) : (
          <div className="flex shrink-0 items-center gap-1">
            {!completed ? (
              <Button
                size="sm"
                variant="tertiary"
                isDisabled={props.isPending}
                onPress={props.onCancel}
              >
                <CircleStop className="size-3.5" />
                <Trans>Cancel workflow</Trans>
              </Button>
            ) : (
              <ButtonGroup size="sm" variant="tertiary">
                <Button isDisabled={props.isPending} onPress={() => props.onRerun(false)}>
                  <RotateCcw className="size-3.5" />
                  <Trans>Re-run all jobs</Trans>
                </Button>
                {failed ? (
                  <Dropdown>
                    <Button isIconOnly aria-label={t`Run actions`} isDisabled={props.isPending}>
                      <ButtonGroup.Separator />
                      <ChevronDown className="size-3.5" />
                    </Button>
                    <Dropdown.Popover placement="bottom end">
                      <Dropdown.Menu
                        aria-label={t`Run actions`}
                        onAction={() => props.onRerun(true)}
                      >
                        <Dropdown.Item id="rerun-failed" textValue={t`Re-run failed jobs`}>
                          <RotateCcw className="size-3.5" />
                          <Label>
                            <Trans>Re-run failed jobs</Trans>
                          </Label>
                        </Dropdown.Item>
                      </Dropdown.Menu>
                    </Dropdown.Popover>
                  </Dropdown>
                ) : null}
              </ButtonGroup>
            )}
            <Tooltip delay={300}>
              <Button
                isIconOnly
                size="sm"
                variant="ghost"
                className="text-muted hover:text-foreground"
                aria-label={t`Refresh run`}
                isDisabled={props.loading}
                onPress={props.onRefresh}
              >
                <RefreshCw className={`size-3.5 ${props.loading ? "animate-spin" : ""}`} />
              </Button>
              <Tooltip.Content>{t`Refresh run`}</Tooltip.Content>
            </Tooltip>
            {props.run.url ? (
              <Tooltip delay={300}>
                <Button
                  isIconOnly
                  size="sm"
                  variant="ghost"
                  className="text-muted hover:text-foreground"
                  aria-label={t`Open on GitHub`}
                  onPress={() => openExternalWithFeedback(props.run.url)}
                >
                  <ExternalLink className="size-3.5" />
                </Button>
                <Tooltip.Content>{t`Open on GitHub`}</Tooltip.Content>
              </Tooltip>
            ) : null}
            <Tooltip delay={300}>
              <Button
                isIconOnly
                size="sm"
                variant="ghost"
                className="text-muted hover:text-danger"
                aria-label={t`Delete workflow run`}
                isDisabled={!completed || props.isPending}
                onPress={props.onDelete}
              >
                <Trash2 className="size-3.5" />
              </Button>
              <Tooltip.Content>{t`Delete workflow run`}</Tooltip.Content>
            </Tooltip>
            <Tooltip delay={300}>
              <Button
                isIconOnly
                size="sm"
                variant="ghost"
                className="text-muted hover:text-foreground"
                aria-label={t`Close run details`}
                onPress={props.onClose}
              >
                <X className="size-4" />
              </Button>
              <Tooltip.Content>{t`Close run details`}</Tooltip.Content>
            </Tooltip>
          </div>
        )}
      </div>

      <div
        className={`min-h-0 flex-1 space-y-5 overflow-y-auto px-4 pt-4 [scrollbar-gutter:stable] ${
          compactLayout ? "pb-[calc(1rem+env(safe-area-inset-bottom))]" : "pb-4"
        }`}
      >
        <ContentSurface className="p-3.5">
          <dl className="grid grid-cols-2 gap-x-5 gap-y-3 @md:grid-cols-3">
            <MetaItem label={<Trans>Status</Trans>}>
              <StatusIndicator status={props.run.status} conclusion={props.run.conclusion} />
            </MetaItem>
            <MetaItem label={<Trans>Duration</Trans>}>
              {duration ? (
                <span className="inline-flex items-center gap-1 tabular-nums">
                  <Clock3 className="size-3 shrink-0 text-muted" aria-hidden />
                  {duration}
                </span>
              ) : !completed ? (
                <span className="text-muted">
                  <Trans>In progress</Trans>
                </span>
              ) : (
                "—"
              )}
            </MetaItem>
            <MetaItem label={<Trans>Event</Trans>}>
              <span className="truncate">{props.run.event || "—"}</span>
            </MetaItem>
            <MetaItem label={<Trans>Branch</Trans>}>
              <span className="inline-flex min-w-0 items-center gap-1 font-mono">
                <GitBranch className="size-3 shrink-0 text-muted" aria-hidden />
                <span className="truncate">{props.run.headBranch || "—"}</span>
              </span>
            </MetaItem>
            <MetaItem label={<Trans>Commit</Trans>}>
              {props.run.headSha ? (
                <span className="inline-flex min-w-0 items-center gap-1 font-mono">
                  <GitCommitHorizontal className="size-3 shrink-0 text-muted" aria-hidden />
                  <span>{props.run.headSha.slice(0, 7)}</span>
                  <Tooltip delay={300}>
                    <Button
                      isIconOnly
                      size="sm"
                      variant="ghost"
                      aria-label={t`Copy commit SHA`}
                      onPress={copyCommitSha}
                      className="size-5 min-w-0 rounded text-muted hover:bg-[var(--row-hover)] hover:text-foreground"
                    >
                      {copiedSha ? (
                        <Check className="size-3 text-success" aria-hidden />
                      ) : (
                        <Copy className="size-3" aria-hidden />
                      )}
                    </Button>
                    <Tooltip.Content>
                      {copiedSha ? <Trans>Copied</Trans> : <Trans>Copy commit SHA</Trans>}
                    </Tooltip.Content>
                  </Tooltip>
                </span>
              ) : (
                "—"
              )}
            </MetaItem>
            <MetaItem label={<Trans>Updated</Trans>}>
              {props.run.updatedAt ? (
                <span title={updatedTooltip || undefined} className="tabular-nums">
                  <RelativeTime iso={props.run.updatedAt} />
                </span>
              ) : (
                "—"
              )}
            </MetaItem>
          </dl>
        </ContentSurface>

        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h3 className="text-xs font-semibold text-foreground">
                <Trans>Jobs</Trans>
              </h3>
              {props.run.jobs.length > 0 ? (
                <span className="text-[11px] tabular-nums text-muted">
                  {jobSummary.failed > 0 ? (
                    <>
                      <span className="font-medium text-danger">
                        <Trans>{jobSummary.failed} failed</Trans>
                      </span>
                      {" · "}
                    </>
                  ) : null}
                  {jobSummary.active > 0 ? (
                    <>
                      <span className="text-accent">
                        <Trans>{jobSummary.active} running</Trans>
                      </span>
                      {" · "}
                    </>
                  ) : null}
                  <Trans>
                    {jobSummary.passed} of {jobSummary.total} passed
                  </Trans>
                </span>
              ) : null}
            </div>

            <div className="flex items-center gap-1">
              {showFailedToggle ? (
                <Button
                  size="sm"
                  variant={effectiveFailedOnly ? "tertiary" : "ghost"}
                  aria-pressed={effectiveFailedOnly}
                  className={`h-6 px-2 text-[11px] ${
                    effectiveFailedOnly ? "text-danger" : "text-muted hover:text-foreground"
                  }`}
                  onPress={() => setFailedJobsOnly((current) => !current)}
                >
                  <Trans>Failed only</Trans>
                </Button>
              ) : null}
              {expandableCount > 1 ? (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-[11px] text-muted hover:text-foreground"
                  onPress={toggleAllJobs}
                >
                  {allExpanded ? <Trans>Collapse all</Trans> : <Trans>Expand all</Trans>}
                </Button>
              ) : null}
            </div>
          </div>

          {props.loading && props.run.jobs.length === 0 ? (
            <ContentSurface className="flex items-center gap-2.5 px-3.5 py-4 text-xs text-muted">
              <PixelLoader size="sm" aria-hidden />
              <Trans>Loading jobs</Trans>
            </ContentSurface>
          ) : props.run.jobs.length === 0 ? (
            <ContentSurface className="px-3.5 py-4 text-xs text-muted">
              <Trans>No jobs reported for this run.</Trans>
            </ContentSurface>
          ) : (
            <ContentSurface ref={jobsContainerRef} variant="group" className="overflow-hidden">
              {visibleJobs.map((job) => (
                <JobRow key={job.id} job={job} />
              ))}
            </ContentSurface>
          )}
        </div>
      </div>
    </section>
  );
}
