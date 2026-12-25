import { Popover } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { useHoverPopover } from "@/renderer/hooks/useHoverPopover";
import type { PrMergeReadiness } from "@/renderer/hooks/usePrMergeReadiness";
import {
  formatMergeQueueEta,
  getMergeQueueRemovalMessage,
  getMergeQueueStateMessage,
  PR_TONE_BG_CLASS,
  PR_TONE_TEXT_CLASS,
} from "@/renderer/utils/prStatus";

export type PrStatusIndicatorReadiness = Pick<
  PrMergeReadiness,
  | "state"
  | "tone"
  | "statusLabel"
  | "isInMergeQueue"
  | "mergeQueue"
  | "mergeQueueRemoval"
  | "isPendingChecksBlock"
  | "isAwaitingReview"
  | "isBlocked"
  | "blockReason"
  | "reviewDecision"
>;

export interface PrStatusIndicatorProps {
  readiness: PrStatusIndicatorReadiness;
  stackBlockerMessage?: string | undefined;
}

/** Compact PR status dot (or queue icon) with full status details in a hover/click popover. */
export function PrStatusIndicator(props: PrStatusIndicatorProps) {
  const { readiness, stackBlockerMessage } = props;
  const {
    state,
    tone,
    statusLabel,
    isInMergeQueue,
    mergeQueue,
    mergeQueueRemoval,
    isPendingChecksBlock,
    isAwaitingReview,
    isBlocked,
    blockReason,
    reviewDecision,
  } = readiness;
  const { i18n, t } = useLingui();
  const {
    isOpen,
    openedByHover,
    handleOpenChange,
    handleMouseEnterTrigger,
    handleMouseLeave,
    handleMouseEnterContent,
  } = useHoverPopover();

  const isOpenPr = state === "open";
  const isQueuedOpen = isOpenPr && isInMergeQueue;
  const isUnqueuedOpen = isOpenPr && !isInMergeQueue;
  const queuePosition =
    isQueuedOpen && mergeQueue?.position && mergeQueue.position > 0
      ? mergeQueue.position
      : undefined;
  const triggerAriaLabel = statusLabel
    ? queuePosition !== undefined
      ? `${statusLabel} #${queuePosition}`
      : statusLabel
    : t`Merge status`;

  const queueStateText =
    isQueuedOpen && mergeQueue?.state ? t(getMergeQueueStateMessage(mergeQueue.state)) : undefined;
  const queueEtaSeconds =
    isQueuedOpen && mergeQueue?.estimatedTimeToMerge && mergeQueue.estimatedTimeToMerge > 0
      ? mergeQueue.estimatedTimeToMerge
      : undefined;
  const queueRemovalText =
    isUnqueuedOpen && mergeQueueRemoval
      ? t(getMergeQueueRemovalMessage(mergeQueueRemoval.reason, "sentence"))
      : undefined;
  const readinessReasonText = isUnqueuedOpen
    ? isPendingChecksBlock
      ? t`Waiting for checks to finish.`
      : isAwaitingReview
        ? t`Awaiting a required review.`
        : blockReason
    : undefined;
  const reviewNote = isUnqueuedOpen
    ? reviewDecision === "CHANGES_REQUESTED"
      ? { toneClass: "text-danger", text: t`Changes requested` }
      : reviewDecision === "APPROVED" && !isBlocked
        ? { toneClass: "text-success", text: t`Approved` }
        : undefined
    : undefined;
  const hasDetails = Boolean(
    queueStateText ||
    queueEtaSeconds !== undefined ||
    queueRemovalText ||
    readinessReasonText ||
    reviewNote ||
    stackBlockerMessage,
  );

  const icon = isQueuedOpen ? (
    <PrStateIcon state="open" isInMergeQueue size={13} />
  ) : (
    <span className={`size-2 shrink-0 rounded-full ${PR_TONE_BG_CLASS[tone]}`} aria-hidden />
  );

  const popoverBody = (
    <div
      className="flex flex-col overflow-hidden"
      onMouseEnter={handleMouseEnterContent}
      onMouseLeave={handleMouseLeave}
    >
      <div className={`px-3 py-2 ${hasDetails ? "border-b border-[var(--hairline)]" : ""}`}>
        <div className="flex items-center gap-2">
          {icon}
          <span className={`font-medium ${PR_TONE_TEXT_CLASS[tone]}`}>
            {statusLabel ?? t`Merge status`}
          </span>
          {queuePosition !== undefined ? (
            <span className="ml-auto font-mono text-[11px] text-warning tabular-nums">
              #{queuePosition}
            </span>
          ) : null}
        </div>
      </div>
      {hasDetails ? (
        <div className="flex flex-col gap-1 px-3 py-2 text-[11px] leading-snug text-muted">
          {queueStateText ? <p>{queueStateText}</p> : null}
          {queueEtaSeconds !== undefined ? (
            <p className="tabular-nums">
              <Trans>ETA {formatMergeQueueEta(queueEtaSeconds, i18n.locale)}</Trans>
            </p>
          ) : null}
          {queueRemovalText ? <p className="text-warning">{queueRemovalText}</p> : null}
          {readinessReasonText ? <p>{readinessReasonText}</p> : null}
          {reviewNote ? <p className={reviewNote.toneClass}>{reviewNote.text}</p> : null}
          {stackBlockerMessage ? <p className="text-warning">{stackBlockerMessage}</p> : null}
        </div>
      ) : null}
    </div>
  );

  return (
    <Popover isOpen={isOpen} onOpenChange={handleOpenChange}>
      <Popover.Trigger
        aria-label={triggerAriaLabel}
        className="m-git-status-toggle -ml-1 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-3xl transition-colors hover:bg-[var(--row-hover)]"
        onMouseEnter={handleMouseEnterTrigger}
        onMouseLeave={handleMouseLeave}
      >
        {icon}
      </Popover.Trigger>
      <Popover.Content
        placement="bottom start"
        isNonModal
        className="min-w-44 max-w-[min(17rem,calc(100vw-2rem))] p-0"
      >
        {/* Avoid mounting Popover.Dialog on hover so React Aria does not steal
            or trap keyboard focus while the user is typing elsewhere. */}
        {openedByHover ? (
          <div
            role="region"
            aria-label={t`Merge status`}
            className="flex flex-col overflow-hidden text-xs"
          >
            {popoverBody}
          </div>
        ) : (
          <Popover.Dialog
            aria-label={t`Merge status`}
            className="flex flex-col overflow-hidden !p-0 text-xs"
          >
            {popoverBody}
          </Popover.Dialog>
        )}
      </Popover.Content>
    </Popover>
  );
}
