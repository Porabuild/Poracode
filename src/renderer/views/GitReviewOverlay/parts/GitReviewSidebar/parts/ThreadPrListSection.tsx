import { useState } from "react";
import { Tooltip } from "@heroui/react";
import { ChevronDown, ChevronRight, Link2 } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { PrMergeMethod, ThreadPullRequestLink } from "@/shared/contracts";
import { orderThreadPullRequestsForDisplay } from "@/shared/threadPullRequests";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { ThreadPrRow } from "@/renderer/components/thread/ThreadPrRow";
import { useScrollFade } from "@/renderer/hooks/useScrollFade";
import { openExternalWithFeedback } from "@/renderer/utils/openExternal";
import { useGitReviewSectionPadX } from "../gitReviewPadXContext";
import { GitReviewSection } from "./GitReviewSection";
import { openPullRequestReview } from "@/renderer/utils/openPullRequestReview";

export interface ThreadPrListSectionProps {
  projectId: string;
  currentRepository?: string | undefined;
  worktreePath?: string | undefined;
  pullRequests: readonly ThreadPullRequestLink[];
  activePrNumber?: number | undefined;
  onLinkPr?: (() => void) | undefined;
  onUnlink: (link: ThreadPullRequestLink) => Promise<void>;
  onMarkReady?: ((link: ThreadPullRequestLink) => Promise<void>) | undefined;
  onConvertToDraft?: ((link: ThreadPullRequestLink) => Promise<void>) | undefined;
  onClose?: ((link: ThreadPullRequestLink) => Promise<void>) | undefined;
  onReopen?: ((link: ThreadPullRequestLink) => Promise<void>) | undefined;
  onUpdateBranch?: ((link: ThreadPullRequestLink) => Promise<void>) | undefined;
  onMerge?: ((link: ThreadPullRequestLink, method: PrMergeMethod) => Promise<void>) | undefined;
  onEnqueue?: ((link: ThreadPullRequestLink) => Promise<void>) | undefined;
  onDequeue?: ((link: ThreadPullRequestLink) => Promise<void>) | undefined;
  supportsMergeQueue?: boolean | undefined;
  mergeMethods?: readonly PrMergeMethod[] | undefined;
  preferredMergeMethod?: PrMergeMethod | undefined;
}

export function ThreadPrListSection({
  projectId,
  currentRepository,
  worktreePath,
  pullRequests,
  activePrNumber,
  onLinkPr,
  onUnlink,
  onMarkReady,
  onConvertToDraft,
  onClose,
  onReopen,
  onUpdateBranch,
  onMerge,
  onEnqueue,
  onDequeue,
  supportsMergeQueue,
  mergeMethods,
  preferredMergeMethod,
}: ThreadPrListSectionProps) {
  const { t } = useLingui();
  const sectionPadX = useGitReviewSectionPadX();
  const [expanded, setExpanded] = useState(false);
  const { setScrollContainer, scrollFadeStyle } = useScrollFade({ maxFadePx: 18 });

  if (pullRequests.length === 0) return null;
  const ordered = orderThreadPullRequestsForDisplay(pullRequests);
  const normalizedCurrentRepo = currentRepository?.trim().toLowerCase() ?? "";
  const distinctRepos = new Set(
    ordered.map(({ effective }) => effective.repository.trim().toLowerCase()).filter(Boolean),
  );
  const showRepoOnRows =
    distinctRepos.size > 1 ||
    (Boolean(normalizedCurrentRepo) &&
      ordered.some(
        ({ effective }) =>
          effective.repository &&
          effective.repository.trim().toLowerCase() !== normalizedCurrentRepo,
      ));
  const primary = ordered[0]?.effective;
  const primaryQueued = Boolean(primary?.isInMergeQueue && primary.state === "open");
  const primaryQueuePos = primary?.mergeQueue?.position;
  const matchesActivePr = activePrNumber !== undefined && primary?.number === activePrNumber;
  const distinctStateItems: {
    key: string;
    state: "open" | "merged" | "closed" | "draft";
    isDraft: boolean;
    isInMergeQueue: boolean;
  }[] = [];
  if (matchesActivePr) {
    const seen = new Set<string>();
    for (const { effective } of ordered) {
      const state = effective.state ?? "open";
      const isQueued = Boolean(effective.isInMergeQueue && state === "open");
      const isDraft = Boolean(effective.isDraft || state === "draft");
      const key = isQueued ? "queued" : isDraft ? "draft" : state;
      if (seen.has(key)) continue;
      seen.add(key);
      distinctStateItems.push({ key, state, isDraft, isInMergeQueue: isQueued });
      if (distinctStateItems.length >= 3) break;
    }
  }
  const queuePos = primaryQueuePos;
  const headerAlignClass = sectionPadX === "px-2" ? "-mx-1.5 px-1.5" : "px-2";

  function openReview(link: ThreadPullRequestLink) {
    if (link.projectId === projectId) {
      openPullRequestReview({ projectId, worktreePath, prNumber: link.number });
      return;
    }
    if (link.url) openExternalWithFeedback(link.url);
  }

  return (
    <GitReviewSection>
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className={`group/header flex min-h-6 min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-3xl py-1 text-left text-xs font-medium text-muted transition-colors hover:bg-[var(--row-hover)] hover:text-foreground ${headerAlignClass}`}
          >
            {expanded ? (
              <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3 shrink-0" aria-hidden="true" />
            )}
            <span className="truncate">
              <Trans>Pull requests</Trans>
            </span>
            <span className="font-normal tabular-nums text-muted/60">{ordered.length}</span>
            {!expanded && primary ? (
              matchesActivePr ? (
                <span className="ml-auto flex shrink-0 items-center gap-1">
                  {distinctStateItems.map((item) => (
                    <PrStateIcon
                      key={item.key}
                      state={item.state}
                      isDraft={item.isDraft}
                      isInMergeQueue={item.isInMergeQueue}
                      size={12}
                    />
                  ))}
                </span>
              ) : (
                <span className="ml-auto inline-flex min-w-0 shrink-0 items-center gap-1 text-[11px] font-medium tabular-nums">
                  <PrStateIcon
                    state={primary.state ?? "open"}
                    isDraft={primary.isDraft}
                    isInMergeQueue={primaryQueued}
                    size={12}
                  />
                  {primaryQueued ? (
                    <span className="inline-flex items-center rounded-2xl border border-warning/25 bg-warning/12 px-1.5 py-0.5 text-[10px] font-medium leading-none text-warning tabular-nums">
                      {queuePos && queuePos > 0 ? (
                        <Trans>Queued #{queuePos}</Trans>
                      ) : (
                        <Trans>Queued</Trans>
                      )}
                    </span>
                  ) : (
                    <span className="text-muted">#{primary.number}</span>
                  )}
                </span>
              )
            ) : null}
          </button>
          {onLinkPr ? (
            <Tooltip delay={300}>
              <Tooltip.Trigger tabIndex={-1} role="none">
                <button
                  type="button"
                  aria-label={t`Link PR…`}
                  onClick={onLinkPr}
                  className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-3xl text-muted transition-colors hover:bg-[var(--row-hover)] hover:text-foreground"
                >
                  <Link2 className="size-3.5" aria-hidden="true" />
                </button>
              </Tooltip.Trigger>
              <Tooltip.Content placement="top">
                <Trans>Link PR…</Trans>
              </Tooltip.Content>
            </Tooltip>
          ) : null}
        </div>

        {expanded ? (
          <ContentSurface variant="panel" className="overflow-hidden">
            <div
              ref={setScrollContainer}
              style={scrollFadeStyle}
              className="flex max-h-52 flex-col gap-0.5 overflow-y-auto overflow-x-hidden p-1"
            >
              {ordered.map(({ effective: link, stackPosition, stackSize }, index) => {
                const resolvedStack =
                  link.stack && link.stack.size > 1
                    ? { position: link.stack.position, size: link.stack.size }
                    : stackPosition && stackSize && stackSize > 1
                      ? { position: stackPosition, size: stackSize }
                      : undefined;
                const prevRow = index > 0 ? ordered[index - 1] : undefined;
                const nextRow = index + 1 < ordered.length ? ordered[index + 1] : undefined;
                const prevStack =
                  prevRow?.effective.stack && prevRow.effective.stack.size > 1
                    ? prevRow.effective.stack
                    : prevRow?.stackPosition && prevRow.stackSize && prevRow.stackSize > 1
                      ? { position: prevRow.stackPosition, size: prevRow.stackSize }
                      : undefined;
                const nextStack =
                  nextRow?.effective.stack && nextRow.effective.stack.size > 1
                    ? nextRow.effective.stack
                    : nextRow?.stackPosition && nextRow.stackSize && nextRow.stackSize > 1
                      ? { position: nextRow.stackPosition, size: nextRow.stackSize }
                      : undefined;
                const repoKey = link.repository.trim().toLowerCase();
                const stackConnectTop = Boolean(
                  resolvedStack &&
                  prevStack &&
                  resolvedStack.size === prevStack.size &&
                  resolvedStack.position === prevStack.position + 1 &&
                  prevRow?.effective.repository.trim().toLowerCase() === repoKey,
                );
                const stackConnectBottom = Boolean(
                  resolvedStack &&
                  nextStack &&
                  resolvedStack.size === nextStack.size &&
                  nextStack.position === resolvedStack.position + 1 &&
                  nextRow?.effective.repository.trim().toLowerCase() === repoKey,
                );
                return (
                  <ThreadPrRow
                    key={`${link.projectId}:${link.repository}#${link.number}`}
                    item={{
                      projectId: link.projectId,
                      repository: link.repository,
                      number: link.number,
                      url: link.url,
                      title: link.title,
                      state: link.state ?? "open",
                      isDraft: Boolean(link.isDraft),
                      isInMergeQueue: Boolean(link.isInMergeQueue),
                      mergeQueue: link.mergeQueue,
                      checksStatus: link.checksStatus,
                      reviewDecision: link.reviewDecision,
                      mergeable: link.mergeable,
                      mergeStateStatus: link.mergeStateStatus,
                      stack: resolvedStack,
                      additions: link.additions,
                      deletions: link.deletions,
                    }}
                    currentProjectId={projectId}
                    currentRepository={currentRepository}
                    showRepository={showRepoOnRows}
                    stackConnectTop={stackConnectTop}
                    stackConnectBottom={stackConnectBottom}
                    supportsMergeQueue={supportsMergeQueue}
                    mergeMethods={mergeMethods}
                    preferredMergeMethod={preferredMergeMethod}
                    onOpen={() => openReview(link)}
                    onMarkReady={onMarkReady ? () => onMarkReady(link) : undefined}
                    onConvertToDraft={onConvertToDraft ? () => onConvertToDraft(link) : undefined}
                    onClose={onClose ? () => onClose(link) : undefined}
                    onReopen={onReopen ? () => onReopen(link) : undefined}
                    onUpdateBranch={onUpdateBranch ? () => onUpdateBranch(link) : undefined}
                    onMerge={onMerge ? (method) => onMerge(link, method) : undefined}
                    onEnqueue={onEnqueue ? () => onEnqueue(link) : undefined}
                    onDequeue={onDequeue ? () => onDequeue(link) : undefined}
                    onUnlink={() => onUnlink(link)}
                  />
                );
              })}
            </div>
          </ContentSurface>
        ) : null}
      </div>
    </GitReviewSection>
  );
}
