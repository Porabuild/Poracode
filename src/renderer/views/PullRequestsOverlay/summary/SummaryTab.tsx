import { AlertTriangle } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { PixelLoader } from "@/renderer/components/common";
import { usePrMergeReadiness } from "@/renderer/hooks/usePrMergeReadiness";
import { useGitStore } from "@/renderer/state/gitStore";
import { reviewCacheMatchesSource } from "@/renderer/utils/forgeReviews";
import { normalizeMergeQueueRemovalReason } from "@/renderer/utils/prStatus";
import { usePrDetailScope } from "../detail/prDetailScope";
import { usePrFlow } from "../detail/prFlow";
import { PrStackSection } from "../detail/PrStackSection";
import { PrLoadError } from "../parts/PrLoadError";
import { ActivityComposer } from "./ActivityComposer";
import { ActivityFeed } from "./ActivityFeed";
import { DescriptionCard } from "./DescriptionCard";
import { RailChanges } from "./RailChanges";
import { RailChecks } from "./RailChecks";
import { RailLabels } from "./RailLabels";
import { RailMergeStatus } from "./RailMergeStatus";
import { RailReviewers } from "./RailReviewers";
import { isolatePrStack } from "@/shared/prStacks";
import { openPullRequestReview } from "@/renderer/utils/openPullRequestReview";

/**
 * Description, reactions, activity and composer in the main column, with merge
 * status, size, reviewers, labels and checks in a rail. The rail drops below the
 * main column when the tab is narrower than 900px. Both scroll together.
 */
export function SummaryTab() {
  const { t } = useLingui();
  const scope = usePrDetailScope();
  const { flow } = usePrFlow();
  const details = useGitStore((s) =>
    reviewCacheMatchesSource(scope.source, s.prDetails[scope.cacheKey]?.source)
      ? s.prDetails[scope.cacheKey]
      : undefined,
  );
  const ready = details !== undefined;
  const storedStack = useGitStore((s) => s.prStacks[scope.cacheKey]);
  const stack = storedStack ? isolatePrStack(storedStack, scope.prNumber) : null;
  const readiness = usePrMergeReadiness(scope.prKey, scope.cacheKey, scope.projectId);
  const removal = details?.mergeQueueRemoval;
  const removalBanner =
    removal && !details?.isInMergeQueue ? (
      <div
        role="status"
        className="flex items-center gap-2 rounded-4xl border border-warning/25 bg-warning/[0.08] px-3.5 py-2.5 text-xs font-medium text-warning"
      >
        <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
        <span>
          {normalizeMergeQueueRemovalReason(removal.reason) === "checks-failed" ? (
            <Trans>Removed from merge queue: checks failed</Trans>
          ) : normalizeMergeQueueRemovalReason(removal.reason) === "merge-conflict" ? (
            <Trans>Removed from merge queue: merge conflict</Trans>
          ) : (
            <Trans>Removed from merge queue</Trans>
          )}
        </span>
      </div>
    ) : null;
  const stackSection =
    stack && stack.layers.length > 1 ? (
      <PrStackSection
        currentPrNumber={scope.prNumber}
        stack={stack}
        preferredMethod={readiness.preferredMethod}
        supportsStacks={scope.source?.capabilities.stacks}
        supportsStackActions={scope.source?.capabilities.stackActions}
        pendingAction={scope.actions.pendingAction}
        onSelectPr={(prNumber) =>
          openPullRequestReview({
            projectId: scope.projectId,
            worktreePath: scope.worktreePath,
            prNumber,
          })
        }
        {...(scope.readOnly
          ? {}
          : {
              onLinkStack: scope.actions.handleLinkPrStack,
              onRestack: scope.actions.handleRestackPr,
              onMergeStack: scope.actions.handleMergePrStack,
            })}
      />
    ) : null;

  if (!ready) {
    return scope.loadError ? (
      <PrLoadError message={scope.loadError} onRetry={scope.reload} />
    ) : scope.contentReady ? (
      <p className="px-6 py-8 text-center text-xs text-muted/60">
        <Trans>This pull request could not be loaded.</Trans>
      </p>
    ) : (
      <div className={`flex items-center justify-center ${flow ? "min-h-48" : "h-full"}`}>
        <PixelLoader size="md" />
      </div>
    );
  }

  if (flow) {
    // One column: merge status leads, then the conversation, then the rest of the rail.
    return (
      <div className="flex min-w-0 flex-col gap-5 px-[var(--m-page-inline)] pb-6 pt-1">
        <aside aria-label={t`Pull request details`}>
          <RailMergeStatus />
        </aside>
        {removalBanner}
        {stackSection}
        <DescriptionCard />
        <ActivityFeed />
        <ActivityComposer />
        <div className="flex min-w-0 flex-col">
          <RailReviewers />
          <RailLabels />
          <RailChecks />
        </div>
      </div>
    );
  }

  return (
    <div className="@container h-full min-h-0 overflow-y-auto">
      <div className="mx-auto grid w-full max-w-6xl grid-cols-1 gap-6 px-6 py-4 @[900px]:grid-cols-[minmax(0,1fr)_17rem]">
        <div className="flex min-w-0 flex-col gap-5">
          {removalBanner}
          {stackSection}
          <DescriptionCard />
          <ActivityFeed />
          <ActivityComposer />
        </div>
        <aside aria-label={t`Pull request details`} className="flex min-w-0 flex-col">
          <RailMergeStatus />
          <RailChanges />
          <RailReviewers />
          <RailLabels />
          <RailChecks />
        </aside>
      </div>
    </div>
  );
}
