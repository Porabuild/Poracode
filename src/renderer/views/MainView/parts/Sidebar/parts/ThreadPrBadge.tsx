import { useState } from "react";
import { Popover } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import type { ThreadPullRequestLink } from "@/shared/contracts";
import { resolveThreadPullRequestBadge } from "@/shared/threadPullRequests";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { handleKeyActivate } from "@/renderer/utils/a11y";
import { ThreadPrListPopover } from "./ThreadPrListPopover";

export interface ThreadPrBadgeProps {
  projectId: string;
  worktreePath?: string | undefined;
  pullRequests: readonly ThreadPullRequestLink[];
  compact?: boolean | undefined;
  onPress?: (() => void) | undefined;
}

export function ThreadPrBadge({
  projectId,
  worktreePath,
  pullRequests,
  compact,
  onPress,
}: ThreadPrBadgeProps) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const badge = resolveThreadPullRequestBadge(pullRequests);
  if (!badge) return null;

  const isQueued = badge.isInMergeQueue;
  const isMerged = badge.primaryState === "merged";
  const isClosed = badge.primaryState === "closed";
  const isDraft = badge.primaryState === "draft";
  const iconState = isMerged ? "merged" : isClosed ? "closed" : isDraft ? "draft" : "open";
  const toneClass =
    isQueued || badge.tone === "warning"
      ? "text-warning"
      : badge.tone === "merged"
        ? "text-[color:var(--pr-merged)]"
        : badge.tone === "danger"
          ? "text-danger"
          : badge.tone === "draft"
            ? "text-muted"
            : "text-success";

  const ariaLabel =
    badge.count > 1
      ? t`${badge.count} linked pull requests`
      : t`Linked pull request #${badge.primaryLink.number}`;

  const badgeClass = `flex shrink-0 items-center gap-0.5 rounded-2xl px-1 py-0.5 text-[10px] font-medium tabular-nums transition-colors hover:bg-[var(--row-hover)] ${toneClass} ${compact ? "poracode-compact-git-badge" : ""}`;
  const content = (
    <>
      <PrStateIcon
        state={iconState}
        isDraft={isDraft}
        isInMergeQueue={isQueued}
        tone={badge.tone === "queued" ? "warning" : badge.tone}
        size={12}
      />
      {badge.count > 1 ? <span>{badge.count}</span> : null}
    </>
  );

  if (onPress && badge.count === 1) {
    return (
      <div
        role="button"
        tabIndex={0}
        aria-label={ariaLabel}
        className={badgeClass}
        onClick={(event) => {
          event.stopPropagation();
          onPress();
        }}
        onKeyDown={(event) => handleKeyActivate(event, () => onPress(), { stopPropagation: true })}
      >
        {content}
      </div>
    );
  }

  return (
    <span
      role="presentation"
      className="inline-flex shrink-0"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") event.stopPropagation();
      }}
    >
      <Popover isOpen={open} onOpenChange={setOpen}>
        <Popover.Trigger aria-label={ariaLabel} className={badgeClass}>
          {content}
        </Popover.Trigger>
        <Popover.Content placement="right top" className="border-0 bg-transparent p-0 shadow-none">
          <ThreadPrListPopover
            projectId={projectId}
            worktreePath={worktreePath}
            pullRequests={pullRequests}
            onClose={() => setOpen(false)}
          />
        </Popover.Content>
      </Popover>
    </span>
  );
}
