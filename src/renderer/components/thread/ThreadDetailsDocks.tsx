import { useState } from "react";
import { useShallow } from "zustand/shallow";
import { Tooltip } from "@heroui/react";
import { FolderGit2, GitBranch } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import type {
  ForgeRepository,
  PrData,
  PrMergeQueueEntry,
  PrMergeQueueRemoval,
  PrState,
} from "@/shared/contracts";
import { orderThreadPullRequestsForDisplay } from "@/shared/threadPullRequests";
import { getProjectFsPath } from "@/shared/wsl";
import {
  repositoriesMatch,
  resolveMatchingForgeSource,
} from "@/renderer/actions/threadPrControlActions";
import { useProject, useThread } from "@/renderer/state/useThread";
import { resolvePrKey } from "@/renderer/state/gitSelectors";
import { useGitStore } from "@/renderer/state/gitStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import {
  aggregatePrChecksStatus,
  combineChecksStatus,
  isPrActive,
  isPrVisible,
  summarizePrChecks,
  type PrCheckTone,
} from "@/renderer/utils/prStatus";
import { HostUsageStatus } from "@/renderer/components/providers/HostUsageView";
import {
  threadUsageAgent,
  useHostProviderUsage,
} from "@/renderer/components/providers/useHostProviderUsage";
import { ProviderUsageCircle } from "@/renderer/components/providers/ProviderUsageCircle";
import { UsageWindowBars } from "@/renderer/components/providers/UsageWindowBars";
import { UsageCostLine } from "@/renderer/components/providers/UsageCostLine";
import { UsageTooltipBody } from "@/renderer/components/providers/UsageTooltipBody";
import {
  UsageCreditsRow,
  summarizeUsageSnapshot,
} from "@/renderer/components/providers/UsageProviderCardView";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import {
  formatCreditBalance,
  formatMoney,
  formatTokens,
  formatWindowValue,
  usageWindowDisplayLabel,
} from "@/renderer/components/providers/usageFormat";
import { pickUsageRings } from "@/renderer/components/providers/usageProviders";
import { usageToneColor } from "@/renderer/components/providers/usageTone";
import {
  THREAD_DOCK_SUMMARY_RING_SIZE,
  ThreadDockBody,
  ThreadDockCollapseButton,
  ThreadDockHeader,
  ThreadDockSection,
} from "./ThreadDockUI";
import { CopyValueButton } from "./CopyValueButton";

export type ThreadWorkspaceInfoRow = {
  label: string;
  value: string;
  mono: boolean;
  stacked: boolean;
  copyable: boolean;
};

export interface ThreadWorkspacePullRequestItem {
  projectId: string;
  repository: string;
  number: number;
  url: string;
  title?: string | undefined;
  state: PrState;
  isDraft: boolean;
  isInMergeQueue: boolean;
  mergeQueue?: PrMergeQueueEntry | undefined;
  mergeQueueRemoval?: PrMergeQueueRemoval | undefined;
  checksStatus?: string | undefined;
  checksPassed?: number | undefined;
  checksTotal?: number | undefined;
  checksTone?: PrCheckTone | undefined;
  reviewDecision?: PrData["reviewDecision"] | undefined;
  mergeable?: PrData["mergeable"] | undefined;
  mergeStateStatus?: PrData["mergeStateStatus"] | undefined;
  stack?: { position: number; size: number } | undefined;
  stackDepth?: number | undefined;
  additions?: number | undefined;
  deletions?: number | undefined;
  source?: ForgeRepository | undefined;
  headSha?: string | undefined;
  canUnlink: boolean;
}

/**
 * Live-enriched linked and branch pull requests for a thread, shared by the
 * standalone Changes dock and the Thread info hover preview.
 */
export function useThreadPullRequests(threadId: string) {
  const selectedThread = useThread(threadId);
  const project = useProject(selectedThread?.projectId);
  const projectId = selectedThread?.projectId;
  const worktreePath = selectedThread?.worktreePath;
  const worktreeBranch = selectedThread?.worktreeBranch;
  const branch =
    useGitStore((state) =>
      worktreePath
        ? state.worktreeStatuses[worktreePath]?.branch
        : projectId
          ? state.statuses[projectId]?.branch
          : undefined,
    ) ?? worktreeBranch;
  const livePr = useGitStore((state) =>
    projectId ? state.prData[resolvePrKey(projectId, worktreePath)] : undefined,
  );
  const orderedLinks = orderThreadPullRequestsForDisplay(selectedThread?.pullRequests ?? []);
  const detailKeys = new Set<string>();
  for (const { effective: link } of orderedLinks) {
    detailKeys.add(`${link.projectId}#${link.number}`);
  }
  if (projectId && livePr) {
    detailKeys.add(`${projectId}#${livePr.number}`);
  }
  const trackedKeys = [...detailKeys];
  const prDetailsMap = useGitStore(
    useShallow((state) => {
      const picked: Partial<Record<string, (typeof state.prDetails)[string]>> = {};
      for (const key of trackedKeys) {
        picked[key] = state.prDetails[key];
      }
      return picked;
    }),
  );
  const pullRequests: ThreadWorkspacePullRequestItem[] = orderedLinks.map(
    ({ effective: link, depth, stackPosition, stackSize }) => {
      const matchesLive = Boolean(
        livePr &&
        projectId &&
        link.projectId === projectId &&
        link.number === livePr.number &&
        repositoriesMatch(livePr.source?.repository, link.repository),
      );
      const details = prDetailsMap[`${link.projectId}#${link.number}`];
      const checksSummary =
        details?.checks && details.checks.length > 0
          ? summarizePrChecks(details.checks)
          : undefined;
      const detailsChecksStatus = details?.checks
        ? aggregatePrChecksStatus(details.checks)
        : undefined;
      const isInMergeQueue =
        details?.isInMergeQueue ??
        (matchesLive ? livePr?.isInMergeQueue : undefined) ??
        Boolean(link.isInMergeQueue);
      const state: PrState = matchesLive
        ? (livePr?.state ?? link.state ?? "open")
        : (link.state ?? "open");
      const resolvedStack =
        matchesLive && livePr?.stack && livePr.stack.size > 1
          ? { position: livePr.stack.position, size: livePr.stack.size }
          : link.stack && link.stack.size > 1
            ? { position: link.stack.position, size: link.stack.size }
            : stackPosition && stackSize && stackSize > 1
              ? { position: stackPosition, size: stackSize }
              : undefined;
      const checksTotal =
        checksSummary && checksSummary.relevantTotal > 0 ? checksSummary.relevantTotal : undefined;
      const sameRepoLiveSource = resolveMatchingForgeSource(link.repository, livePr?.source);
      const source = matchesLive
        ? (livePr?.source ?? details?.source)
        : (details?.source ?? sameRepoLiveSource);
      const headSha = matchesLive ? livePr?.headSha : undefined;
      return {
        projectId: link.projectId,
        repository: link.repository,
        number: link.number,
        url: matchesLive ? (livePr?.url ?? link.url) : link.url,
        title: matchesLive ? (livePr?.title ?? link.title) : link.title,
        state,
        isDraft: matchesLive ? (livePr?.isDraft ?? Boolean(link.isDraft)) : Boolean(link.isDraft),
        isInMergeQueue,
        mergeQueue:
          details?.mergeQueue ?? (matchesLive ? livePr?.mergeQueue : undefined) ?? link.mergeQueue,
        mergeQueueRemoval: details?.mergeQueueRemoval,
        checksStatus: combineChecksStatus(
          detailsChecksStatus,
          matchesLive ? livePr?.checksStatus : link.checksStatus,
        ),
        checksPassed: checksTotal !== undefined ? checksSummary?.passed : undefined,
        checksTotal,
        checksTone: checksTotal !== undefined ? checksSummary?.tone : undefined,
        reviewDecision: matchesLive
          ? (livePr?.reviewDecision ?? link.reviewDecision)
          : link.reviewDecision,
        mergeable: matchesLive ? (livePr?.mergeable ?? link.mergeable) : link.mergeable,
        mergeStateStatus: matchesLive
          ? (livePr?.mergeStateStatus ?? link.mergeStateStatus)
          : link.mergeStateStatus,
        stack: resolvedStack,
        ...(depth > 0 ? { stackDepth: depth } : {}),
        additions: details?.additions ?? link.additions,
        deletions: details?.deletions ?? link.deletions,
        ...(source ? { source } : {}),
        ...(headSha ? { headSha } : {}),
        canUnlink: true,
      };
    },
  );
  if (projectId && livePr && isPrVisible(livePr.state, Boolean(worktreePath))) {
    const liveDetails = prDetailsMap[`${projectId}#${livePr.number}`];
    const liveRepo = livePr.source?.repository ?? liveDetails?.source?.repository ?? "";
    const alreadyListed = pullRequests.some(
      (item) =>
        item.projectId === projectId &&
        item.number === livePr.number &&
        repositoriesMatch(item.repository, liveRepo),
    );
    if (!alreadyListed) {
      const checksSummary =
        liveDetails?.checks && liveDetails.checks.length > 0
          ? summarizePrChecks(liveDetails.checks)
          : undefined;
      const checksTotal =
        checksSummary && checksSummary.relevantTotal > 0 ? checksSummary.relevantTotal : undefined;
      const liveSource = livePr.source ?? liveDetails?.source;
      const liveHeadSha = livePr.headSha;
      const liveItem: ThreadWorkspacePullRequestItem = {
        projectId,
        repository: liveRepo,
        number: livePr.number,
        url: livePr.url,
        title: livePr.title,
        state: livePr.state,
        isDraft: livePr.isDraft,
        isInMergeQueue: liveDetails?.isInMergeQueue ?? livePr.isInMergeQueue ?? false,
        mergeQueue: liveDetails?.mergeQueue ?? livePr.mergeQueue,
        mergeQueueRemoval: liveDetails?.mergeQueueRemoval,
        checksStatus: combineChecksStatus(
          aggregatePrChecksStatus(liveDetails?.checks),
          livePr.checksStatus,
        ),
        checksPassed: checksTotal !== undefined ? checksSummary?.passed : undefined,
        checksTotal,
        checksTone: checksTotal !== undefined ? checksSummary?.tone : undefined,
        reviewDecision: livePr.reviewDecision,
        mergeable: livePr.mergeable,
        mergeStateStatus: livePr.mergeStateStatus,
        stack:
          livePr.stack && livePr.stack.size > 1
            ? { position: livePr.stack.position, size: livePr.stack.size }
            : undefined,
        additions: liveDetails?.additions,
        deletions: liveDetails?.deletions,
        ...(liveSource ? { source: liveSource } : {}),
        ...(liveHeadSha ? { headSha: liveHeadSha } : {}),
        canUnlink: false,
      };
      if (isPrActive(liveItem.state)) {
        pullRequests.unshift(liveItem);
      } else {
        pullRequests.push(liveItem);
      }
    }
  }
  return {
    thread: selectedThread,
    project,
    projectId,
    worktreePath,
    branch,
    livePr,
    pullRequests,
  };
}

/**
 * Thread/workspace metadata shared by the Thread info dock and the header
 * Info preview. Reads only thread, project, and cached git state; it never
 * mounts a dock or opens the panel.
 */
export function useThreadWorkspaceInfo(threadId: string) {
  const { t } = useLingui();
  const selectedThread = useThread(threadId);
  const project = useProject(selectedThread?.projectId);
  const projectId = selectedThread?.projectId;
  const projectName = project?.name;
  const projectPath = project?.location ? getProjectFsPath(project.location) : undefined;
  const worktreePath = selectedThread?.worktreePath;
  const worktreeBranch = selectedThread?.worktreeBranch;
  const sessionId = selectedThread?.sessionRef?.providerSessionId;
  const branch =
    useGitStore((state) =>
      worktreePath
        ? state.worktreeStatuses[worktreePath]?.branch
        : projectId
          ? state.statuses[projectId]?.branch
          : undefined,
    ) ?? worktreeBranch;
  const rows = [
    { label: t`Workspace`, value: projectName, mono: false, stacked: false, copyable: false },
    { label: t`Branch`, value: branch, mono: true, stacked: false, copyable: true },
    { label: t`Session ID`, value: sessionId, mono: true, stacked: false, copyable: true },
    { label: t`Path`, value: projectPath, mono: true, stacked: true, copyable: true },
    { label: t`Worktree`, value: worktreePath, mono: true, stacked: true, copyable: true },
  ].filter((row): row is ThreadWorkspaceInfoRow => Boolean(row.value));
  return {
    thread: selectedThread,
    projectId,
    projectName,
    projectPath,
    worktreePath,
    branch,
    sessionId,
    rows,
    collapsedSummary: branch || projectName,
  };
}

export function ThreadWorkspaceDock({ threadId }: { threadId: string }) {
  const { t } = useLingui();
  const [collapsed, setCollapsed] = useState(true);
  const {
    thread: selectedThread,
    projectId,
    branch,
    rows,
    collapsedSummary,
  } = useThreadWorkspaceInfo(threadId);
  if (!selectedThread || !projectId) return null;

  return (
    <ThreadDockSection placement="right" collapsed={collapsed} ariaLabel={t`Thread info`}>
      <ThreadDockHeader
        icon={FolderGit2}
        title={t`Thread info`}
        collapse={{ collapsed, onToggle: () => setCollapsed(!collapsed) }}
        actions={
          <ThreadDockCollapseButton
            collapsed={collapsed}
            label={collapsed ? t`Expand thread info` : t`Collapse thread info`}
            onPress={() => setCollapsed(!collapsed)}
          />
        }
      >
        {collapsed && collapsedSummary ? (
          <span
            className="ml-auto inline-flex min-w-0 max-w-[11rem] items-center gap-1 rounded-2xl border border-[var(--hairline-soft)] bg-foreground/[0.04] px-1.5 py-0.5 text-[11px] leading-tight text-muted"
            title={collapsedSummary}
          >
            {branch ? (
              <GitBranch className="size-3 shrink-0 text-muted/80" aria-hidden="true" />
            ) : null}
            <span className={`truncate ${branch ? "font-mono" : ""}`}>{collapsedSummary}</span>
          </span>
        ) : null}
      </ThreadDockHeader>
      {!collapsed ? (
        <ThreadDockBody>
          <dl className="space-y-2">
            {rows.map((row) =>
              row.stacked ? (
                <div key={row.label} className="group/row min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-[11px] text-muted">{row.label}</dt>
                    {row.copyable ? <CopyValueButton value={row.value} /> : null}
                  </div>
                  <dd className="mt-0.5 select-text break-words font-mono text-[11px] leading-4 text-foreground/90 [overflow-wrap:anywhere]">
                    {row.value}
                  </dd>
                </div>
              ) : (
                <div
                  key={row.label}
                  className="group/row flex min-w-0 items-center justify-between gap-3"
                >
                  <dt className="shrink-0 text-[11px] text-muted">{row.label}</dt>
                  <dd className="flex min-w-0 items-center text-right">
                    <span
                      className={`select-text truncate text-foreground ${
                        row.mono ? "font-mono text-[11px]" : "font-medium"
                      }`}
                      title={row.value}
                    >
                      {row.value}
                    </span>
                    {row.copyable ? <CopyValueButton value={row.value} /> : null}
                  </dd>
                </div>
              ),
            )}
          </dl>
        </ThreadDockBody>
      ) : null}
    </ThreadDockSection>
  );
}

export function useThreadAgentUsage(threadId: string) {
  const thread = useThread(threadId);
  const project = useProject(thread?.projectId);
  const remoteServerId =
    thread?.remoteServerId ?? project?.remoteServerId ?? project?.location.remoteServerId;
  const {
    snapshot,
    label,
    view: host,
  } = useHostProviderUsage(
    remoteServerId,
    thread ? threadUsageAgent(thread, project?.location) : undefined,
  );
  const reported = snapshot?.status === "ok" ? snapshot : undefined;
  const showEstimatedCost = useSharedSettings((state) => state.usage.showEstimatedCost);
  const selectedRingGroup = useSharedSettings((state) =>
    reported ? state.usage.selectedRingGroups[reported.providerId] : undefined,
  );
  const { showCost, credits, hasWindows } = summarizeUsageSnapshot(reported, showEstimatedCost);
  if (!thread || (!hasWindows && !showCost && !reported?.tokens && !credits)) {
    return null;
  }
  return { remoteServerId, reported, showCost, credits, label, host, selectedRingGroup };
}

export function ThreadAgentUsageDock({ usage }: { usage: ReturnType<typeof useThreadAgentUsage> }) {
  const { t } = useLingui();
  const [collapsed, setCollapsed] = useState(true);
  const displayMode = useSharedSettings((state) => state.usageDisplayMode);
  if (!usage?.reported) return null;
  const { remoteServerId, reported, showCost, credits, label, host, selectedRingGroup } = usage;
  const hasWindows = reported.windows.length > 0;
  const { outer, inner } = hasWindows
    ? pickUsageRings(reported.providerId, reported.windows, selectedRingGroup)
    : { outer: undefined, inner: undefined };
  const ringWindows = [outer, inner].filter((w): w is NonNullable<typeof w> => w !== undefined);
  const highestRingPercent =
    ringWindows.length > 0
      ? Math.max(...ringWindows.map((window) => window.usedPercent))
      : undefined;
  const ringPercentSummary =
    ringWindows.length > 0
      ? ringWindows.map((window) => formatWindowValue(window, displayMode)).join(" · ")
      : undefined;
  const windowSummaryText = hasWindows
    ? reported.windows
        .map(
          (window) =>
            `${usageWindowDisplayLabel(window)} ${formatWindowValue(window, displayMode)}`,
        )
        .join(" · ")
    : undefined;
  const nonWindowSummary =
    showCost && reported.cost
      ? `${reported.cost.estimated ? "~" : ""}${formatMoney(reported.cost.amount, reported.cost.currency)}`
      : credits
        ? credits.unlimited
          ? t`Unlimited`
          : formatCreditBalance(credits)
        : reported.tokens?.total !== undefined
          ? t`${formatTokens(reported.tokens.total)} tokens`
          : undefined;
  const hasFooterContent =
    (reported.tokens?.total !== undefined && (!showCost || reported.tokens.total === 0)) ||
    showCost ||
    Boolean(remoteServerId);
  return (
    <ThreadDockSection placement="right" collapsed={collapsed} ariaLabel={t`Agent usage`}>
      <ThreadDockHeader
        icon={
          <span
            role="img"
            aria-label={label}
            className="inline-flex size-4 shrink-0 items-center justify-center"
          >
            <ProviderIcon
              kind={reported.providerId}
              tone="active"
              fallbackLabel={label}
              className="size-3.5 shrink-0"
            />
          </span>
        }
        title={t`Usage`}
        collapse={{ collapsed, onToggle: () => setCollapsed(!collapsed) }}
        actions={
          <ThreadDockCollapseButton
            collapsed={collapsed}
            label={collapsed ? t`Expand agent usage` : t`Collapse agent usage`}
            onPress={() => setCollapsed(!collapsed)}
          />
        }
      >
        {collapsed ? (
          hasWindows ? (
            <Tooltip delay={150}>
              <Tooltip.Trigger
                className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums"
                tabIndex={-1}
                role="none"
              >
                <ProviderUsageCircle
                  kind={reported.providerId}
                  windows={reported.windows}
                  size={THREAD_DOCK_SUMMARY_RING_SIZE}
                  showProviderIcon={false}
                  ringGroup={selectedRingGroup}
                />
                {ringPercentSummary ? (
                  <span style={{ color: usageToneColor(highestRingPercent) }}>
                    {ringPercentSummary}
                  </span>
                ) : null}
                {windowSummaryText ? <span className="sr-only">{windowSummaryText}</span> : null}
              </Tooltip.Trigger>
              <Tooltip.Content placement="top" offset={8} className="px-2 py-1.5 text-xs">
                <UsageTooltipBody id={reported.providerId} label={label} snapshot={reported} />
              </Tooltip.Content>
            </Tooltip>
          ) : nonWindowSummary ? (
            <span className="ml-auto min-w-0 truncate text-right text-[11px] tabular-nums text-muted">
              {nonWindowSummary}
            </span>
          ) : null
        ) : null}
      </ThreadDockHeader>
      {!collapsed ? (
        <ThreadDockBody className="min-w-0 space-y-2.5">
          {label || reported.plan ? (
            <div className="flex items-baseline justify-between gap-2 text-[11px]">
              <span className="truncate font-medium text-foreground">{label}</span>
              {reported.plan ? (
                <span className="shrink-0 truncate text-muted">{reported.plan}</span>
              ) : null}
            </div>
          ) : null}
          {hasWindows ? <UsageWindowBars windows={reported.windows} /> : null}
          {credits ? <UsageCreditsRow credits={credits} showSeparator={hasWindows} /> : null}
          {hasFooterContent ? (
            <div
              className={`space-y-1.5 ${hasWindows || credits ? "border-t border-[var(--hairline-soft)] pt-2" : ""}`}
            >
              {reported.tokens?.total !== undefined &&
              (!showCost || reported.tokens.total === 0) ? (
                <p className="tabular-nums text-xs text-muted">
                  <Trans>{formatTokens(reported.tokens.total)} tokens</Trans>
                  {reported.tokens.period ? ` · ${reported.tokens.period}` : null}
                </p>
              ) : null}
              {showCost ? (
                <UsageCostLine snapshot={reported} className="break-words text-xs text-muted" />
              ) : null}
              {remoteServerId ? (
                <HostUsageStatus view={host} className="text-xs text-muted" />
              ) : null}
            </div>
          ) : null}
        </ThreadDockBody>
      ) : null}
    </ThreadDockSection>
  );
}
