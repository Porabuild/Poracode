import { useShallow } from "zustand/shallow";
import { Tooltip } from "@heroui/react";
import { GitBranch, GitFork, GitPullRequest } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { getBasename } from "@/shared/pathUtils";
import {
  dedupeThreadPullRequests,
  resolveThreadPullRequestBadge,
} from "@/shared/threadPullRequests";
import {
  closeAllPanels,
  openGitReview,
  showGitReviewPage,
  showGitReviewPanel,
} from "@/renderer/actions/panelActions";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { DiffStat } from "@/renderer/components/common";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { floatingBubblePillClass } from "@/renderer/components/layout/floatingGlass";
import { useGitStore } from "@/renderer/state/gitStore";
import { resolvePrKey } from "@/renderer/state/gitSelectors";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useThread } from "@/renderer/state/useThread";
import { useThreadChanges } from "./useThreadChanges";
import {
  aggregatePrChecksStatus,
  combineChecksStatus,
  getPrStatusTone,
  isPrVisible,
  PR_TONE_TEXT_CLASS,
  PR_STATUS_LABEL,
  describePrStatus,
} from "@/renderer/utils/prStatus";

/**
 * Translucent Git/worktree identity that floats over the top-right corner of
 * the composer. Worktrees remain visible when clean as an icon-only control;
 * root project scopes render only when they have changes. Clicking toggles the
 * docked Git review panel for the same scope.
 */
export function ThreadChangesBubble(props: {
  threadId?: string | undefined;
  projectId: string;
  worktreePath?: string | undefined;
  worktreeName?: string | undefined;
  compact?: boolean | undefined;
}) {
  const { t } = useLingui();
  const compactLayout = useCompactLayout();
  const linkedPrs = useThread(props.threadId)?.pullRequests;
  const { insertions, deletions } = useThreadChanges(props.projectId, props.worktreePath);
  const {
    prNumber,
    prState,
    prIsDraft,
    isInMergeQueue,
    checksStatus,
    reviewDecision,
    mergeable,
    mergeStateStatus,
    branch,
  } = useGitStore(
    useShallow((s) => {
      const status = props.worktreePath
        ? s.worktreeStatuses[props.worktreePath]
        : s.statuses[props.projectId];
      const pr = s.prData[resolvePrKey(props.projectId, props.worktreePath)];
      const details = pr?.number ? s.prDetails[`${props.projectId}#${pr.number}`] : undefined;
      return {
        prNumber: pr?.number,
        prState: pr?.state,
        prIsDraft: pr?.isDraft ?? false,
        isInMergeQueue: details?.isInMergeQueue ?? pr?.isInMergeQueue ?? false,
        reviewDecision: pr?.reviewDecision,
        mergeable: pr?.mergeable,
        mergeStateStatus: pr?.mergeStateStatus,
        branch: status?.branch ?? "",
        checksStatus: combineChecksStatus(
          aggregatePrChecksStatus(details?.checks),
          pr?.checksStatus,
        ),
      };
    }),
  );
  // Active only when the current Git surface is showing this thread's scope.
  const isOpen = usePanelStore((s) => {
    const sameContext =
      s.gitReviewContext?.projectId === props.projectId &&
      s.gitReviewContext?.worktreePath === props.worktreePath;
    return compactLayout
      ? sameContext && s.gitOverlayOpen && !s.gitReviewAsPanel
      : sameContext && s.rightPanelTab === "git" && s.gitReviewAsPanel;
  });

  const hasChanges = insertions > 0 || deletions > 0;
  const hasVisiblePr =
    prNumber !== undefined && isPrVisible(prState, props.worktreePath !== undefined);
  const linkedBadge = !hasVisiblePr ? resolveThreadPullRequestBadge(linkedPrs ?? []) : null;
  const dedupedLinkedPrs = linkedPrs ? dedupeThreadPullRequests(linkedPrs) : [];
  const extraLinkedCount = hasVisiblePr
    ? dedupedLinkedPrs.filter(
        (link) => !(link.projectId === props.projectId && link.number === prNumber),
      ).length
    : linkedBadge && linkedBadge.count > 1
      ? linkedBadge.count - 1
      : 0;
  const worktreeName =
    props.worktreeName ?? (props.worktreePath ? getBasename(props.worktreePath) : undefined);
  const scopeName = worktreeName || branch || undefined;

  if (!hasChanges && !props.worktreePath && !hasVisiblePr && !linkedBadge) return null;

  const badgeToneClass = hasVisiblePr
    ? PR_TONE_TEXT_CLASS[
        getPrStatusTone(
          prState,
          checksStatus,
          { reviewDecision, mergeable, mergeStateStatus },
          isInMergeQueue,
        )
      ]
    : "";

  // The label replaces the visible text for screen readers, so it carries the status too.
  const linkedState = linkedBadge?.primaryState === "queued" ? "open" : linkedBadge?.primaryState;
  let prStatusText = "";
  if (hasVisiblePr) {
    const phrase = describePrStatus(
      prState,
      checksStatus,
      { reviewDecision, mergeable, mergeStateStatus },
      isInMergeQueue,
    );
    prStatusText = `#${prNumber} ${t(PR_STATUS_LABEL[phrase])}`;
  } else if (linkedBadge) {
    const link = linkedBadge.primaryLink;
    const phrase = describePrStatus(
      linkedState,
      link.checksStatus,
      link,
      linkedBadge.isInMergeQueue,
    );
    prStatusText = `#${link.number} ${t(PR_STATUS_LABEL[phrase])}`;
  }
  const diffText = hasChanges ? `+${insertions} -${deletions}` : "";
  const describe = (action: string) => [action, prStatusText, diffText].filter(Boolean).join(", ");

  const prIconNode = hasVisiblePr ? (
    <>
      {isInMergeQueue && prState === "open" && !prIsDraft ? (
        <PrStateIcon state="open" isInMergeQueue size={14} />
      ) : (
        <GitPullRequest className={`size-3.5 shrink-0 ${badgeToneClass}`} />
      )}
      <span>#{prNumber}</span>
      {extraLinkedCount > 0 ? (
        <span className="inline-flex h-4 items-center rounded-full bg-foreground/[0.08] px-1.5 text-[10px] font-medium leading-none text-muted tabular-nums">
          +{extraLinkedCount}
        </span>
      ) : null}
    </>
  ) : linkedBadge ? (
    <>
      <PrStateIcon
        state={linkedState}
        isDraft={linkedBadge.primaryState === "draft"}
        isInMergeQueue={linkedBadge.isInMergeQueue}
        tone={linkedBadge.tone === "queued" ? "warning" : linkedBadge.tone}
        size={14}
      />
      <span>#{linkedBadge.primaryLink.number}</span>
      {extraLinkedCount > 0 ? (
        <span className="inline-flex h-4 items-center rounded-full bg-foreground/[0.08] px-1.5 text-[10px] font-medium leading-none text-muted tabular-nums">
          +{extraLinkedCount}
        </span>
      ) : null}
    </>
  ) : props.worktreePath ? (
    <GitFork className="size-3.5 shrink-0 text-muted" />
  ) : null;

  if (props.compact) {
    return (
      <button
        type="button"
        className="m-chip"
        {...(scopeName ? { title: scopeName } : {})}
        aria-label={describe(t`Review changes`)}
        onClick={() => openGitReview(props.projectId, props.worktreePath, props.threadId)}
      >
        {prIconNode ?? <GitBranch className="size-3.5 shrink-0 text-muted" />}
        {hasChanges ? <DiffStat insertions={insertions} deletions={deletions} /> : null}
      </button>
    );
  }

  const bubble = (
    <button
      type="button"
      {...(!worktreeName ? { title: isOpen ? t`Close changes` : t`Review changes` } : {})}
      aria-label={describe(isOpen ? t`Close changes` : t`Review changes`)}
      aria-pressed={isOpen}
      /* Sized to a 28px pill — same height as the scroll-to-bottom circle and the
         rail's icon buttons, so the floating chrome shares one scale. */
      className={`${floatingBubblePillClass} ${
        hasChanges || hasVisiblePr || linkedBadge ? "px-3" : "w-7 justify-center px-0"
      }`}
      onClick={() => {
        if (isOpen) {
          closeAllPanels();
          return;
        }
        if (compactLayout) {
          showGitReviewPage(props.projectId, props.worktreePath, props.threadId);
        } else {
          showGitReviewPanel(props.projectId, props.worktreePath, props.threadId);
        }
      }}
    >
      {prIconNode}
      <DiffStat
        animated
        {...(prIconNode && hasChanges ? { className: "ml-0.5 flex items-center gap-1" } : {})}
        insertions={insertions}
        deletions={deletions}
      />
    </button>
  );

  // The caller positions this (with the other composer bubbles) in one
  // out-of-flow wrapper so HeroUI's tooltip trigger measures the real button.
  return worktreeName ? (
    <Tooltip delay={0}>
      <Tooltip.Trigger>{bubble}</Tooltip.Trigger>
      <Tooltip.Content placement="top">{worktreeName}</Tooltip.Content>
    </Tooltip>
  ) : (
    bubble
  );
}
