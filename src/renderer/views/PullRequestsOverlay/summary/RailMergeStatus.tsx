import { Trans, useLingui } from "@lingui/react/macro";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { usePrMergeReadiness } from "@/renderer/hooks/usePrMergeReadiness";
import {
  formatMergeQueueEta,
  getMergeQueueRemovalMessage,
  getMergeQueueStateMessage,
  PR_TONE_BG_CLASS,
} from "@/renderer/utils/prStatus";
import { usePrDetailScope } from "../detail/prDetailScope";
import { RailSection } from "./RailSection";

/** Read-only merge readiness; the merge action itself lives in the header. */
export function RailMergeStatus() {
  const { i18n, t } = useLingui();
  const scope = usePrDetailScope();
  const readiness = usePrMergeReadiness(scope.prKey, scope.cacheKey, scope.projectId);
  const { isInMergeQueue, mergeQueue, mergeQueueRemoval } = readiness;
  return (
    <RailSection title={<Trans>Merge status</Trans>}>
      {readiness.statusLabel ? (
        <div className="flex items-center gap-2 text-xs text-foreground">
          {isInMergeQueue && readiness.state === "open" ? (
            <PrStateIcon state="open" isInMergeQueue size={13} />
          ) : (
            <span
              aria-hidden
              className={`size-2 shrink-0 rounded-full ${PR_TONE_BG_CLASS[readiness.tone]}`}
            />
          )}
          <span className="font-medium">{readiness.statusLabel}</span>
          {isInMergeQueue && mergeQueue?.position && mergeQueue.position > 0 ? (
            <span className="font-mono text-[11px] text-warning tabular-nums">
              #{mergeQueue.position}
            </span>
          ) : null}
        </div>
      ) : (
        <p className="text-xs text-muted">—</p>
      )}
      {isInMergeQueue && mergeQueue ? (
        <div className="flex flex-col gap-0.5 text-[11px] leading-snug text-muted">
          {mergeQueue.state ? <p>{t(getMergeQueueStateMessage(mergeQueue.state))}</p> : null}
          {mergeQueue.estimatedTimeToMerge && mergeQueue.estimatedTimeToMerge > 0 ? (
            <p className="tabular-nums">
              <Trans>ETA {formatMergeQueueEta(mergeQueue.estimatedTimeToMerge, i18n.locale)}</Trans>
            </p>
          ) : null}
        </div>
      ) : null}
      {!isInMergeQueue && mergeQueueRemoval ? (
        <p className="text-[11px] leading-snug text-warning">
          {t(getMergeQueueRemovalMessage(mergeQueueRemoval.reason, "sentence"))}
        </p>
      ) : null}
      {!isInMergeQueue && readiness.blockReason ? (
        <p className="text-[11px] leading-snug text-muted">{readiness.blockReason}</p>
      ) : null}
      {!isInMergeQueue && readiness.isPendingChecksBlock ? (
        <p className="text-[11px] leading-snug text-muted">
          <Trans>Waiting for checks to finish.</Trans>
        </p>
      ) : null}
      {!isInMergeQueue && readiness.isAwaitingReview ? (
        <p className="text-[11px] leading-snug text-muted">
          <Trans>Awaiting a required review.</Trans>
        </p>
      ) : null}
    </RailSection>
  );
}
