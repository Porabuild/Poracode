import { GitMerge } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { ResponsiveMenuSurface } from "@/renderer/components/common/ResponsiveMenuSurface";
import { MobileCircleButton } from "@/renderer/components/mobileComposer/MobileCircleButton";
import { MergeMethodLabel, PrMergeConfirm } from "../detail/header/PrMergeConfirm";
import { MERGE_METHODS, usePrMergeFlow } from "../detail/header/usePrMergeFlow";

/**
 * Merge from the compact bottom bar: an icon button that opens the merge
 * confirmation in a bottom sheet. The sheet leads with the merge method so a
 * non-default method is one tap away; merging itself is never one tap.
 */
export function PrCompactMergeAction() {
  const { t } = useLingui();
  const flow = usePrMergeFlow();
  const { mergeMethods, preferredMethod } = flow.readiness;
  if (flow.isInMergeQueue && flow.supportsMergeQueue) {
    return (
      <MobileCircleButton
        aria-label={t`Remove from merge queue`}
        isDisabled={flow.busy}
        isPending={flow.queueing}
        onPress={flow.dequeue}
      >
        <PrStateIcon state="open" isInMergeQueue size={16} />
      </MobileCircleButton>
    );
  }
  return (
    <ResponsiveMenuSurface
      isOpen={flow.method !== null}
      onOpenChange={(open) => !open && flow.dismiss()}
      label={
        flow.isMergeQueueEnabled && flow.supportsMergeQueue
          ? t`Add to merge queue`
          : t`Confirm merge`
      }
      trigger={
        <MobileCircleButton
          aria-label={
            flow.isMergeQueueEnabled && flow.supportsMergeQueue ? t`Add to merge queue` : t`Merge`
          }
          isDisabled={
            flow.isMergeQueueEnabled && flow.supportsMergeQueue
              ? flow.enqueueDisabled && flow.triggerDisabled
              : flow.triggerDisabled
          }
          isPending={flow.merging || flow.queueing}
          onPress={() => flow.ask(preferredMethod)}
        >
          {flow.isMergeQueueEnabled && flow.supportsMergeQueue ? (
            <PrStateIcon state="open" isInMergeQueue size={16} />
          ) : (
            <GitMerge className="size-4" />
          )}
        </MobileCircleButton>
      }
    >
      <div className="flex flex-col gap-1 px-3 pb-2">
        {flow.supportsMergeQueue ? (
          <button
            type="button"
            disabled={flow.enqueueDisabled}
            className="flex min-h-11 items-center gap-2 rounded-lg px-3 text-left text-sm text-warning disabled:opacity-50"
            onClick={flow.enqueue}
          >
            <PrStateIcon state="open" isInMergeQueue size={15} />
            <Trans>Add to merge queue</Trans>
          </button>
        ) : null}
        <div aria-label={t`Merge method`} className="flex flex-col gap-1">
          {MERGE_METHODS.filter((method) => mergeMethods.includes(method)).map((method) => (
            <button
              key={method}
              type="button"
              aria-pressed={flow.selected === method}
              className={`flex min-h-11 items-center rounded-lg px-3 text-left text-sm ${
                flow.selected === method ? "bg-default font-medium text-foreground" : "text-muted"
              }`}
              onClick={() => flow.ask(method)}
            >
              <MergeMethodLabel method={method} />
            </button>
          ))}
        </div>
        <PrMergeConfirm flow={flow} showMethod={false} />
      </div>
    </ResponsiveMenuSurface>
  );
}
