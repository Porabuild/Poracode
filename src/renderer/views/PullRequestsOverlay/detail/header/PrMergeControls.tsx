import { useState } from "react";
import { ChevronDown, GitMerge } from "lucide-react";
import { Button, Dropdown, Label, Popover, Separator } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { PrMergeMethod } from "@/shared/contracts";
import { PixelLoader } from "@/renderer/components/common";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { MergeMethodLabel, PrMergeConfirm } from "./PrMergeConfirm";
import { MERGE_METHODS, usePrMergeFlow } from "./usePrMergeFlow";

/**
 * Merge as a menu button, built like "Check out": choosing a method (the
 * preferred one first) asks for confirmation, because merging is not undoable.
 * When the pull request is queued, exposes removal from the merge queue; when
 * the repository has merge queue enabled, promotes enqueueing as the primary CTA.
 */
export function PrMergeControls() {
  const { t } = useLingui();
  const flow = usePrMergeFlow();
  const [menuOpen, setMenuOpen] = useState(false);
  const { mergeMethods, preferredMethod } = flow.readiness;
  const ordered = [preferredMethod, ...MERGE_METHODS.filter((key) => key !== preferredMethod)];

  if (flow.isInMergeQueue && flow.supportsMergeQueue) {
    return (
      <Button
        size="sm"
        variant="ghost"
        className="text-warning hover:text-foreground"
        isDisabled={flow.busy}
        isPending={flow.queueing}
        aria-label={t`Remove from merge queue`}
        onPress={flow.dequeue}
      >
        {({ isPending }) => (
          <>
            {isPending ? (
              <PixelLoader size="xs" />
            ) : (
              <PrStateIcon state="open" isInMergeQueue size={14} />
            )}
            <Trans>Remove from merge queue</Trans>
          </>
        )}
      </Button>
    );
  }

  return (
    <Popover isOpen={flow.method !== null} onOpenChange={(open) => !open && flow.dismiss()}>
      <Popover.Trigger>
        <Dropdown isOpen={menuOpen} onOpenChange={setMenuOpen}>
          <Button
            size="sm"
            variant="ghost"
            className="text-muted hover:text-foreground"
            isDisabled={
              flow.isMergeQueueEnabled && flow.supportsMergeQueue
                ? flow.enqueueDisabled && flow.triggerDisabled
                : flow.triggerDisabled
            }
            isPending={flow.merging || flow.queueing}
            aria-label={
              flow.isMergeQueueEnabled && flow.supportsMergeQueue ? t`Add to merge queue` : t`Merge`
            }
          >
            {({ isPending }) => (
              <>
                {isPending ? (
                  <PixelLoader size="xs" />
                ) : flow.isMergeQueueEnabled && flow.supportsMergeQueue ? (
                  <PrStateIcon state="open" isInMergeQueue size={14} />
                ) : (
                  <GitMerge className="size-3.5" />
                )}
                {flow.isMergeQueueEnabled && flow.supportsMergeQueue ? (
                  <Trans>Add to merge queue</Trans>
                ) : (
                  <Trans>Merge</Trans>
                )}
                <ChevronDown className="size-3" aria-hidden />
              </>
            )}
          </Button>
          <Dropdown.Popover placement="bottom end">
            <Dropdown.Menu
              aria-label={t`Merge method`}
              disabledKeys={[
                ...MERGE_METHODS.filter((key) => !mergeMethods.includes(key)),
                ...(flow.enqueueDisabled ? ["enqueue"] : []),
              ]}
              onAction={(key) => {
                // Close the menu so it doesn't linger over the confirmation.
                setMenuOpen(false);
                if (key === "enqueue") {
                  flow.enqueue();
                  return;
                }
                flow.ask(key as PrMergeMethod);
              }}
            >
              {flow.supportsMergeQueue ? (
                <Dropdown.Item id="enqueue" textValue={t`Add to merge queue`}>
                  <PrStateIcon state="open" isInMergeQueue size={14} />
                  <Label>
                    <Trans>Add to merge queue</Trans>
                  </Label>
                </Dropdown.Item>
              ) : null}
              {flow.supportsMergeQueue ? <Separator /> : null}
              {ordered.map((key) => (
                <Dropdown.Item key={key} id={key} textValue={key}>
                  <Label>
                    <MergeMethodLabel method={key} />
                  </Label>
                </Dropdown.Item>
              ))}
            </Dropdown.Menu>
          </Dropdown.Popover>
        </Dropdown>
      </Popover.Trigger>
      <Popover.Content placement="bottom end" className="w-72">
        <Popover.Dialog>
          <PrMergeConfirm flow={flow} heading={Popover.Heading} />
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}
