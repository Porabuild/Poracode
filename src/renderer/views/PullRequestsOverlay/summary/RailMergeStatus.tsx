import { Trans, useLingui } from "@lingui/react/macro";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { usePrMergeReadiness } from "@/renderer/hooks/usePrMergeReadiness";
import { normalizeMergeQueueRemovalReason, PR_TONE_BG_CLASS } from "@/renderer/utils/prStatus";
import { usePrDetailScope } from "../detail/prDetailScope";
import { RailSection } from "./RailSection";

function formatEta(seconds: number, locale: string): string {
  const unit = (value: number, name: "second" | "minute" | "hour") =>
    new Intl.NumberFormat(locale, { style: "unit", unit: name, unitDisplay: "narrow" }).format(
      value,
    );
  if (seconds < 60) return unit(Math.max(1, Math.round(seconds)), "second");
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return unit(minutes, "minute");
  const rem = minutes % 60;
  const hours = unit(Math.floor(minutes / 60), "hour");
  return rem > 0 ? `${hours} ${unit(rem, "minute")}` : hours;
}

/** Read-only merge readiness; the merge action itself lives in the header. */
export function RailMergeStatus() {
  const { i18n } = useLingui();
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
          {mergeQueue.state ? (
            <p>
              {mergeQueue.state === "awaiting-checks" || mergeQueue.state === "awaiting_checks" ? (
                <Trans>Waiting for merge queue checks.</Trans>
              ) : mergeQueue.state === "mergeable" ? (
                <Trans>Ready to merge from queue.</Trans>
              ) : mergeQueue.state === "locked" ? (
                <Trans>Queue entry locked while merging.</Trans>
              ) : mergeQueue.state === "unmergeable" ? (
                <Trans>Queue entry cannot be merged.</Trans>
              ) : (
                <Trans>Queued for merge.</Trans>
              )}
            </p>
          ) : null}
          {mergeQueue.estimatedTimeToMerge && mergeQueue.estimatedTimeToMerge > 0 ? (
            <p className="tabular-nums">
              <Trans>ETA {formatEta(mergeQueue.estimatedTimeToMerge, i18n.locale)}</Trans>
            </p>
          ) : null}
        </div>
      ) : null}
      {!isInMergeQueue && mergeQueueRemoval ? (
        <p className="text-[11px] leading-snug text-warning">
          {normalizeMergeQueueRemovalReason(mergeQueueRemoval.reason) === "checks-failed" ? (
            <Trans>Removed from merge queue: checks failed.</Trans>
          ) : normalizeMergeQueueRemovalReason(mergeQueueRemoval.reason) === "merge-conflict" ? (
            <Trans>Removed from merge queue: merge conflict.</Trans>
          ) : (
            <Trans>Removed from merge queue.</Trans>
          )}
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
