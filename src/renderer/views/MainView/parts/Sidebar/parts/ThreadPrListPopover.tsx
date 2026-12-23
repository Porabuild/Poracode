import { Layers } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { ThreadPullRequestLink } from "@/shared/contracts";
import { orderThreadPullRequestsForDisplay } from "@/shared/threadPullRequests";
import { PopoverSurface } from "@/renderer/components/common/PopoverSurface";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { useScrollFade } from "@/renderer/hooks/useScrollFade";
import { openExternalWithFeedback } from "@/renderer/utils/openExternal";
import { usePanelStore } from "@/renderer/state/panelStore";
import {
  describePrStatus,
  getPrStatusTone,
  PR_STATUS_LABEL,
  PR_TONE_TEXT_CLASS,
} from "@/renderer/utils/prStatus";

export interface ThreadPrListPopoverProps {
  projectId: string;
  worktreePath?: string | undefined;
  pullRequests: readonly ThreadPullRequestLink[];
  onClose?: (() => void) | undefined;
}

export function ThreadPrListPopover({
  projectId,
  worktreePath,
  pullRequests,
  onClose,
}: ThreadPrListPopoverProps) {
  const { t } = useLingui();
  const { setScrollContainer, scrollFadeStyle } = useScrollFade({ maxFadePx: 16 });
  const ordered = orderThreadPullRequestsForDisplay(pullRequests);
  const hasMultipleRepos =
    new Set(ordered.map((item) => item.effective.repository).filter(Boolean)).size > 1;

  function openPullRequest(link: ThreadPullRequestLink) {
    onClose?.();
    if (link.projectId === projectId && link.number > 0) {
      usePanelStore.getState().setPrReviewContext({
        projectId,
        ...(worktreePath ? { worktreePath } : {}),
        prNumber: link.number,
      });
      return;
    }
    if (link.url) {
      openExternalWithFeedback(link.url);
    }
  }

  return (
    <PopoverSurface className="w-80 max-w-[calc(100vw-2rem)] p-1.5">
      <div className="flex items-center justify-between px-2 pb-1.5 pt-1 text-[11px] font-medium text-muted">
        <span>
          <Trans>Pull requests</Trans>
        </span>
        <span className="font-normal tabular-nums text-muted/70">{ordered.length}</span>
      </div>
      <div
        ref={setScrollContainer}
        style={scrollFadeStyle}
        className="flex max-h-72 flex-col gap-0.5 overflow-y-auto overflow-x-hidden"
        role="list"
      >
        {ordered.map(({ effective: link, stackPosition, stackSize }) => {
          const state = link.state ?? "open";
          const isQueued = Boolean(link.isInMergeQueue && state === "open");
          const mergeStatus = {
            reviewDecision: link.reviewDecision,
            mergeable: link.mergeable,
            mergeStateStatus: link.mergeStateStatus,
          };
          const phrase = describePrStatus(state, link.checksStatus, mergeStatus, isQueued);
          const tone = getPrStatusTone(state, link.checksStatus, mergeStatus, isQueued);
          const queuePositionSuffix =
            isQueued && link.mergeQueue?.position && link.mergeQueue.position > 0
              ? ` #${link.mergeQueue.position}`
              : "";
          const statusText = `${t(PR_STATUS_LABEL[phrase])}${queuePositionSuffix}`;
          const refText =
            hasMultipleRepos && link.repository
              ? `${link.repository} #${link.number}`
              : `#${link.number}`;
          const resolvedStack =
            link.stack && link.stack.size > 1
              ? { position: link.stack.position, size: link.stack.size }
              : stackPosition && stackSize && stackSize > 1
                ? { position: stackPosition, size: stackSize }
                : undefined;
          const hasDiff = link.additions !== undefined || link.deletions !== undefined;
          return (
            <div key={`${link.projectId}:${link.repository}#${link.number}`} role="listitem">
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  openPullRequest(link);
                }}
                className="flex w-full flex-col gap-1 rounded-3xl px-2 py-1.5 text-left transition-colors hover:bg-[var(--row-hover)] focus-visible:bg-[var(--row-hover)] focus-visible:outline-none"
              >
                <span className="block w-full truncate text-xs font-medium text-foreground">
                  {link.title || <Trans>Pull request #{link.number}</Trans>}
                </span>
                <span className="flex w-full min-w-0 items-center gap-1.5 text-[11px] text-muted">
                  <PrStateIcon
                    state={state}
                    isDraft={link.isDraft}
                    isInMergeQueue={isQueued}
                    size={12}
                  />
                  {isQueued ? (
                    <span className="inline-flex shrink-0 items-center rounded-2xl border border-warning/25 bg-warning/12 px-1.5 py-0.5 text-[10px] font-medium leading-none text-warning tabular-nums">
                      {statusText}
                    </span>
                  ) : (
                    <span className={`shrink-0 font-medium ${PR_TONE_TEXT_CLASS[tone]}`}>
                      {statusText}
                    </span>
                  )}
                  <span className="min-w-0 truncate font-mono text-[10px] text-muted/90">
                    {refText}
                  </span>
                  {resolvedStack ? (
                    <span
                      className="inline-flex shrink-0 items-center gap-0.5 rounded-2xl border border-[var(--hairline-soft)] bg-foreground/[0.04] px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted tabular-nums"
                      title={t`Stack ${resolvedStack.position}/${resolvedStack.size}`}
                    >
                      <Layers className="size-2.5" aria-hidden="true" />
                      {resolvedStack.position}/{resolvedStack.size}
                    </span>
                  ) : null}
                  {hasDiff ? (
                    <span className="ml-auto flex shrink-0 items-center gap-1 pl-1 text-[10px] font-medium tabular-nums">
                      <span className="text-success">
                        +{(link.additions ?? 0).toLocaleString()}
                      </span>
                      <span className="text-danger">−{(link.deletions ?? 0).toLocaleString()}</span>
                    </span>
                  ) : null}
                </span>
              </button>
            </div>
          );
        })}
      </div>
    </PopoverSurface>
  );
}
