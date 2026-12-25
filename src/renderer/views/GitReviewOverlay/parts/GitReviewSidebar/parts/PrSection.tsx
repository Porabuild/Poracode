import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  Eye,
  ExternalLink,
  GitBranch,
  Layers,
  Link2,
  RefreshCw,
  ShieldOff,
} from "lucide-react";
import { Link, ToggleButton, Tooltip } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { PrWatch } from "@/shared/contracts";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { openExternalWithFeedback } from "@/renderer/utils/openExternal";
import {
  usePrBaseBranch,
  usePrNumber,
  usePrState,
  usePrTitle,
  usePrUrl,
} from "@/renderer/state/gitSelectors";
import { useGitStore } from "@/renderer/state/gitStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import {
  normalizeMergeQueueRemovalReason,
  PR_TONE_BG_CLASS,
  PR_TONE_TEXT_CLASS,
} from "@/renderer/utils/prStatus";
import { GitReviewSection } from "./GitReviewSection";
import { PrChecksIndicator } from "./PrChecksIndicator";
import { STACK_MERGE_BLOCKER_MESSAGES } from "@/renderer/views/PullRequestsOverlay/detail/prStackMessages";
import { PanelMenu } from "./PanelMenu";
import { PrStackLayers } from "./PrStackLayers";
import { PrWatchControls } from "./PrWatchControls";
import { usePrPanelActions, type PrPanelActionsInput } from "./usePrPanelActions";
import { openPullRequestReview } from "@/renderer/utils/openPullRequestReview";

/** Status of the active pull request, with the actions the panel footer is not offering. */
export function PrSection(
  props: PrPanelActionsInput & {
    worktreePath?: string | undefined;
    /** Off for a repository whose pull requests only its website can show. */
    opensInApp?: boolean | undefined;
    /** The footer currently offers this pull request's next step. */
    footerOwnsNextStep?: boolean | undefined;
    onBypassChange?: ((bypass: boolean) => void) | undefined;
    onLinkPr?: (() => void) | undefined;
    /** Refetch live PR data, hydrate missing details once, and power the refresh icon. */
    onRefreshPr?: (() => void | Promise<void>) | undefined;
    /** Reloads the stack too, since another layer can change while this one does not. */
    onRefreshStack?: (() => void) | undefined;
    isRefreshingPr?: boolean | undefined;
    initialWatch?: PrWatch | null | undefined;
    onInitialWatchUsed?: (() => void) | undefined;
  },
) {
  const {
    prKey,
    projectId,
    worktreePath,
    opensInApp = true,
    prLoading,
    bypass = false,
    footerOwnsNextStep = false,
    onBypassChange,
    onLinkPr,
    onRefreshPr,
    onRefreshStack,
    isRefreshingPr,
    initialWatch,
    onInitialWatchUsed,
  } = props;
  const { t } = useLingui();
  const state = usePrState(prKey);
  const number = usePrNumber(prKey);
  const title = usePrTitle(prKey);
  const url = usePrUrl(prKey);
  const baseBranch = usePrBaseBranch(prKey);
  const cacheKey = number !== undefined ? `${projectId}#${number}` : undefined;
  const details = useGitStore((s) => (cacheKey ? s.prDetails[cacheKey] : undefined));
  const source = useGitStore((s) => s.prData[prKey]?.source);
  const actions = usePrPanelActions(props);
  const {
    isInMergeQueue,
    mergeQueue,
    mergeQueueRemoval,
    tone,
    statusLabel,
    isPendingChecksBlock,
    isAwaitingReview,
    isSoftBlock,
    isBlocked,
    blockReason,
    canBypass,
    capabilities,
  } = actions.readiness;
  const { stack, mergeScope } = actions;
  const [stackOpen, setStackOpen] = useState(false);
  const stackSize = stack?.layers.length ?? 0;
  const stackPosition = stack ? stack.layers.findIndex((layer) => layer.number === number) + 1 : 0;
  const stackBlocker = state === "open" ? mergeScope?.blocker : null;
  const stackBlockerMessage = stackBlocker ? STACK_MERGE_BLOCKER_MESSAGES[stackBlocker] : undefined;
  const requestedDetailsKey = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (
      !cacheKey ||
      details ||
      !onRefreshPr ||
      isRefreshingPr ||
      state === "merged" ||
      state === "closed" ||
      requestedDetailsKey.current === cacheKey
    ) {
      return;
    }
    requestedDetailsKey.current = cacheKey;
    void onRefreshPr();
  }, [cacheKey, details, isRefreshingPr, onRefreshPr, state]);

  const indicatorColor = PR_TONE_BG_CLASS[tone];
  const queuePositionSuffix =
    isInMergeQueue && mergeQueue?.position && mergeQueue.position > 0
      ? ` #${mergeQueue.position}`
      : "";
  const fallbackTitle =
    title ||
    (state === "merged"
      ? t`Merged`
      : state === "closed"
        ? t`Closed`
        : state === "draft"
          ? ""
          : t`Open`);

  const canReview = number !== undefined && state !== "merged" && state !== "closed";
  // Offer refresh for live PRs only — a merged/closed PR's head branch is often
  // gone, so a by-branch refetch is pointless. Mirrors `canReview`'s exclusions.
  const canRefresh = Boolean(onRefreshPr) && state !== "merged" && state !== "closed";

  const menuGroups = [
    footerOwnsNextStep
      ? []
      : [...(actions.primary ? [actions.primary] : []), ...actions.alternatives],
    [
      ...(onLinkPr
        ? [
            {
              id: "link-pr",
              label: t`Link PR…`,
              icon: <Link2 className="size-3.5" />,
              onAction: onLinkPr,
            },
          ]
        : []),
      ...(canRefresh
        ? [
            {
              id: "refresh",
              label: t`Refresh`,
              icon: <RefreshCw className="size-3.5" />,
              isDisabled: isRefreshingPr,
              onAction: () => {
                onRefreshStack?.();
                void onRefreshPr?.();
              },
            },
          ]
        : []),
    ],
    actions.maintenance,
  ];

  return (
    <GitReviewSection>
      <div className="flex items-center gap-2">
        {isInMergeQueue && state === "open" ? (
          <PrStateIcon state="open" isInMergeQueue size={13} />
        ) : (
          <span className={`size-2 shrink-0 rounded-full ${indicatorColor}`} aria-hidden />
        )}
        {statusLabel ? (
          <span className={`shrink-0 text-[10px] font-medium ${PR_TONE_TEXT_CLASS[tone]}`}>
            {statusLabel}
            {queuePositionSuffix}
          </span>
        ) : null}
        <Link
          className="flex min-w-0 flex-1 items-center gap-1.5 text-xs leading-tight text-muted no-underline hover:text-foreground hover:underline focus-visible:text-primary focus-visible:underline"
          isDisabled={!url}
          onPress={() => {
            if (url) openExternalWithFeedback(url);
          }}
        >
          <span className="min-w-0 truncate leading-tight" title={title || undefined}>
            #{number}
            {fallbackTitle ? ` - ${fallbackTitle}` : ""}
          </span>
          <ExternalLink className="size-3.5 shrink-0" />
        </Link>
        {opensInApp && canReview && details?.headBranch && (
          <PrWatchControls
            projectId={projectId}
            prNumber={number}
            headBranch={details.headBranch}
            {...((details.source ?? source) ? { source: (details.source ?? source)! } : {})}
            {...(capabilities
              ? {
                  autoMergeAvailable: capabilities.autoMerge,
                  autoFixAvailable: capabilities.autoFix,
                }
              : {})}
            {...(worktreePath ? { worktreePath } : {})}
            {...(onRefreshPr ? { onRefreshPr } : {})}
            {...(initialWatch !== undefined ? { initialWatch } : {})}
            {...(onInitialWatchUsed ? { onInitialWatchUsed } : {})}
          />
        )}
        {opensInApp && canReview && (
          <Tooltip delay={300}>
            <Tooltip.Trigger>
              <button
                type="button"
                aria-label={t`Review PR`}
                className="rounded-3xl p-0.5 text-muted transition-colors hover:bg-[var(--row-hover)] hover:text-foreground"
                onClick={() =>
                  usePanelStore.getState().setPrReviewContext({
                    projectId,
                    ...(worktreePath !== undefined ? { worktreePath } : {}),
                    prNumber: number,
                    prKey,
                  })
                }
              >
                <Eye className="size-3.5" />
              </button>
            </Tooltip.Trigger>
            <Tooltip.Content placement="top">
              <Trans>Review PR</Trans>
            </Tooltip.Content>
          </Tooltip>
        )}
        <PanelMenu label={t`Pull request options`} groups={menuGroups} isBusy={isRefreshingPr} />
      </div>
      {(baseBranch || details || stack) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] leading-none text-muted tabular-nums">
          {baseBranch && (
            <span
              className="flex min-w-0 items-center gap-1"
              aria-label={`${t`Target branch`}: ${baseBranch}`}
              title={`${t`Target branch`}: ${baseBranch}`}
            >
              <GitBranch className="size-3 shrink-0" aria-hidden />
              <span className="truncate font-mono text-foreground">{baseBranch}</span>
            </span>
          )}
          {details && (
            <>
              <span
                className="flex shrink-0 items-center gap-1.5 whitespace-nowrap"
                aria-label={t`${details.additions} additions and ${details.deletions} deletions`}
              >
                <span className="text-success" aria-hidden>
                  +{details.additions}
                </span>
                <span className="text-danger" aria-hidden>
                  −{details.deletions}
                </span>
              </span>
              <PrChecksIndicator
                checks={details.checks}
                projectId={projectId}
                {...((details.source ?? source) ? { source: (details.source ?? source)! } : {})}
              />
            </>
          )}
          {stack && (
            <button
              type="button"
              aria-expanded={stackOpen}
              aria-label={t`Stack ${stackPosition}/${stackSize}`}
              onClick={() => setStackOpen((open) => !open)}
              className="m-git-stack-toggle -my-1 ml-auto flex shrink-0 items-center gap-1 rounded-3xl px-1.5 py-1 transition-colors hover:bg-[var(--row-hover)] hover:text-foreground"
            >
              <Layers className="size-3" aria-hidden />
              {stackPosition}/{stackSize}
              <ChevronDown
                className={`size-3 transition-transform ${stackOpen ? "rotate-180" : ""}`}
                aria-hidden
              />
            </button>
          )}
        </div>
      )}
      {stack && stackOpen && number !== undefined && (
        <PrStackLayers
          stack={stack}
          currentPrNumber={number}
          onSelect={(prNumber) => {
            if (opensInApp) openPullRequestReview({ projectId, worktreePath, prNumber });
            else if (url) openExternalWithFeedback(url.replace(/\d+$/, String(prNumber)));
          }}
        />
      )}
      {stackBlockerMessage && (
        <span className="block text-xs text-warning">{t(stackBlockerMessage)}</span>
      )}
      {state === "open" && (
        <>
          {mergeQueueRemoval && !isInMergeQueue && (
            <div className="flex flex-col gap-0.5 rounded-3xl border border-warning/25 bg-warning/[0.08] px-2.5 py-2 text-xs text-warning">
              <div className="flex items-center gap-1.5 font-medium">
                <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
                <span>
                  {normalizeMergeQueueRemovalReason(mergeQueueRemoval.reason) ===
                  "checks-failed" ? (
                    <Trans>Removed from merge queue: checks failed</Trans>
                  ) : normalizeMergeQueueRemovalReason(mergeQueueRemoval.reason) ===
                    "merge-conflict" ? (
                    <Trans>Removed from merge queue: merge conflict</Trans>
                  ) : (
                    <Trans>Removed from merge queue</Trans>
                  )}
                </span>
              </div>
            </div>
          )}
          {isBlocked && !isInMergeQueue && (
            <div className="flex flex-col gap-1 text-xs">
              <div
                className={`flex items-center gap-2 ${isSoftBlock ? "text-warning" : "text-danger"}`}
              >
                <AlertTriangle className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate font-medium">
                  {isPendingChecksBlock ? (
                    <Trans>Checks pending</Trans>
                  ) : isAwaitingReview ? (
                    <Trans>Awaiting review</Trans>
                  ) : (
                    <Trans>Merging is blocked</Trans>
                  )}
                </span>
                {canBypass && onBypassChange && (
                  <Tooltip>
                    <ToggleButton
                      isIconOnly
                      size="sm"
                      variant="ghost"
                      isSelected={bypass}
                      onChange={onBypassChange}
                      isDisabled={prLoading}
                      aria-label={t`Bypass branch protection rules`}
                      className={`size-5 shrink-0 ${
                        isSoftBlock
                          ? "text-warning data-[selected=true]:bg-warning data-[selected=true]:text-warning-foreground"
                          : "text-danger data-[selected=true]:bg-danger data-[selected=true]:text-white"
                      }`}
                    >
                      <ShieldOff className="size-3" />
                    </ToggleButton>
                    <Tooltip.Content placement="top">
                      <Trans>Bypass branch protection rules (admin merge)</Trans>
                    </Tooltip.Content>
                  </Tooltip>
                )}
              </div>
              {!isSoftBlock && blockReason && <span className="text-muted">{blockReason}</span>}
            </div>
          )}
        </>
      )}
    </GitReviewSection>
  );
}
