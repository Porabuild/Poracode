import { useState } from "react";
import { Button, Modal } from "@heroui/react";
import { GitMerge, Layers, Link2, RefreshCw } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { PrMergeMethod, PrStackInfo, PrStackLayer } from "@/shared/contracts";
import { PixelLoader } from "@/renderer/components/common";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { computeStackMergeScope } from "@/shared/prStacks";

export interface PrStackSectionProps {
  currentPrNumber: number;
  stack: PrStackInfo;
  preferredMethod: PrMergeMethod;
  supportsStacks?: boolean | undefined;
  supportsStackActions?: boolean | undefined;
  pendingAction?: string | null | undefined;
  onSelectPr: (prNumber: number) => void;
  onRestack?: (
    expectedLayers: { number: number; headBranch: string; headSha: string }[],
  ) => Promise<void>;
  onMergeStack?: (
    expectedLayers: { number: number; headBranch: string; headSha: string }[],
    method: PrMergeMethod,
    stackNumber?: number,
  ) => Promise<void>;
  onLinkStack?: () => Promise<void>;
}

function toPins(layers: readonly PrStackLayer[]) {
  return layers
    .filter((layer) => Boolean(layer.headSha))
    .map((layer) => ({
      number: layer.number,
      headBranch: layer.headBranch,
      headSha: layer.headSha!,
    }));
}

export function PrStackSection({
  currentPrNumber,
  stack,
  preferredMethod,
  supportsStacks,
  supportsStackActions,
  pendingAction,
  onSelectPr,
  onRestack,
  onMergeStack,
  onLinkStack,
}: PrStackSectionProps) {
  const { t } = useLingui();
  const [confirmRestackOpen, setConfirmRestackOpen] = useState(false);

  if (stack.layers.length < 2) return null;

  const openLayers = stack.layers.filter(
    (layer) => layer.state === "open" || layer.state === "draft",
  );
  const restackPins = toPins(openLayers);
  const canRestack =
    Boolean(supportsStackActions && onRestack) &&
    restackPins.length > 0 &&
    restackPins.length === openLayers.length;

  const mergeScope = computeStackMergeScope(stack, currentPrNumber);
  const canMergeStack =
    Boolean(supportsStackActions && onMergeStack) &&
    mergeScope.blocker === null &&
    mergeScope.expectedLayers.length > 0;
  const mergeBlockerText =
    mergeScope.blocker === "draft-layers"
      ? t`Lower layers include a draft PR.`
      : mergeScope.blocker === "closed-layers"
        ? t`Lower layers include a closed PR.`
        : mergeScope.blocker === "missing-revisions"
          ? t`Refresh to load head commits before merging the stack.`
          : undefined;

  const isBusy = Boolean(pendingAction);

  return (
    <section aria-label={t`Stacked pull requests`} className="overflow-hidden content-surface">
      <div className="flex flex-wrap items-center justify-between gap-2 bg-foreground/[0.03] px-3 py-1.5">
        <div className="flex items-center gap-2">
          <Layers className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
          <h3 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted">
            <Trans>Stacked pull requests</Trans>
          </h3>
          <span className="inline-flex h-4 shrink-0 items-center rounded-2xl border border-[var(--hairline-soft)] bg-foreground/[0.04] px-1.5 font-mono text-[10px] leading-none text-muted tabular-nums">
            {stack.kind === "native" && stack.number ? (
              <Trans>Stack #{stack.number}</Trans>
            ) : (
              <Trans>{stack.layers.length} layers</Trans>
            )}
          </span>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-1">
          {stack.kind === "derived" && supportsStacks && onLinkStack ? (
            <Button
              size="sm"
              variant="ghost"
              className="h-6 min-h-0 gap-1 px-2 text-[11px] font-medium text-muted hover:text-foreground"
              isDisabled={isBusy}
              isPending={pendingAction === "link-stack"}
              onPress={() => void onLinkStack()}
            >
              {({ isPending }) => (
                <>
                  {isPending ? <PixelLoader size="xs" /> : <Link2 className="size-3" />}
                  <Trans>Link on GitHub</Trans>
                </>
              )}
            </Button>
          ) : null}
          {canRestack ? (
            <Button
              size="sm"
              variant="ghost"
              className="h-6 min-h-0 gap-1 px-2 text-[11px] font-medium text-muted hover:text-foreground"
              isDisabled={isBusy}
              isPending={pendingAction === "restack"}
              onPress={() => {
                if (restackPins.length > 1) setConfirmRestackOpen(true);
                else void onRestack?.(restackPins);
              }}
            >
              {({ isPending }) => (
                <>
                  {isPending ? <PixelLoader size="xs" /> : <RefreshCw className="size-3" />}
                  <Trans>Restack</Trans>
                </>
              )}
            </Button>
          ) : null}
          {supportsStackActions && onMergeStack ? (
            <Button
              size="sm"
              variant="tertiary"
              className="h-6 min-h-0 gap-1 px-2 text-[11px] font-medium"
              isDisabled={isBusy || !canMergeStack}
              isPending={pendingAction === "merge-stack"}
              onPress={() =>
                void onMergeStack(mergeScope.expectedLayers, preferredMethod, stack.number)
              }
            >
              {({ isPending }) => (
                <>
                  {isPending ? <PixelLoader size="xs" /> : <GitMerge className="size-3" />}
                  <Trans>Merge stack</Trans>
                </>
              )}
            </Button>
          ) : null}
        </div>
      </div>

      <div className="p-1.5">
        <ol className="flex flex-col gap-0.5">
          {stack.layers.map((layer, index) => {
            const isCurrent = layer.number === currentPrNumber;
            return (
              <li key={layer.number}>
                <button
                  type="button"
                  aria-current={isCurrent ? "step" : undefined}
                  onClick={() => onSelectPr(layer.number)}
                  className={`flex w-full items-center gap-2 rounded-3xl px-2.5 py-1.5 text-left text-xs transition-colors ${
                    isCurrent
                      ? "bg-[var(--row-active)] text-foreground"
                      : "text-foreground/90 hover:bg-[var(--row-hover)]"
                  }`}
                >
                  <span
                    className={`w-6 shrink-0 font-mono text-[10px] tabular-nums ${
                      isCurrent ? "text-foreground" : "text-muted"
                    }`}
                  >
                    {index + 1}/{stack.layers.length}
                  </span>
                  <PrStateIcon
                    state={layer.state}
                    isDraft={layer.isDraft}
                    isInMergeQueue={layer.isInMergeQueue}
                    size={13}
                  />
                  <span className="shrink-0 font-mono text-[11px] text-muted">#{layer.number}</span>
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {layer.title || layer.headBranch}
                  </span>
                  <span className="hidden max-w-56 shrink-0 truncate rounded-2xl bg-foreground/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-muted sm:inline">
                    {layer.baseBranch ?? stack.base} ← {layer.headBranch}
                  </span>
                </button>
              </li>
            );
          })}
        </ol>

        {mergeBlockerText ? (
          <p className="px-2.5 pb-1 pt-1.5 text-[11px] text-muted">{mergeBlockerText}</p>
        ) : null}
      </div>

      <Modal.Backdrop isOpen={confirmRestackOpen} onOpenChange={setConfirmRestackOpen}>
        <Modal.Container>
          <Modal.Dialog className="sm:max-w-[420px]">
            <Modal.CloseTrigger />
            <Modal.Header>
              <Modal.Heading>
                <Trans>Restack {restackPins.length} pull requests?</Trans>
              </Modal.Heading>
            </Modal.Header>
            <Modal.Body>
              <p className="text-xs text-muted">
                <Trans>
                  This rebases each open layer onto its updated parent in an isolated workspace and
                  pushes with lease.
                </Trans>
              </p>
            </Modal.Body>
            <Modal.Footer>
              <Button slot="close" variant="ghost" className="text-muted">
                <Trans>Cancel</Trans>
              </Button>
              <Button
                variant="tertiary"
                onPress={() => {
                  setConfirmRestackOpen(false);
                  void onRestack?.(restackPins);
                }}
              >
                <Trans>Restack</Trans>
              </Button>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </section>
  );
}
