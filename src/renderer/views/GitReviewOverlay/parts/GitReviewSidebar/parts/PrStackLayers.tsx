import { GitBranch } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import type { PrStackInfo } from "@/shared/contracts";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";

/** The stack as it sits on its base branch: newest layer on top, base last. */
export function PrStackLayers(props: {
  stack: PrStackInfo;
  currentPrNumber: number;
  onSelect: (prNumber: number) => void;
}) {
  const { stack, currentPrNumber, onSelect } = props;
  const { t } = useLingui();
  return (
    <ContentSurface variant="panel" className="m-git-stack-layers max-h-52 overflow-y-auto p-1">
      <ol aria-label={t`Stacked pull requests`} className="flex flex-col gap-0.5">
        {stack.layers.toReversed().map((layer) => {
          const isCurrent = layer.number === currentPrNumber;
          return (
            <li key={layer.number}>
              <button
                type="button"
                aria-current={isCurrent ? "step" : undefined}
                onClick={() => onSelect(layer.number)}
                className={`flex w-full items-center gap-2 rounded-3xl px-2 py-1.5 text-left text-xs transition-colors ${
                  isCurrent
                    ? "bg-[var(--row-active)] text-foreground"
                    : "text-foreground/90 hover:bg-[var(--row-hover)]"
                }`}
              >
                <PrStateIcon
                  state={layer.state}
                  isDraft={layer.isDraft}
                  isInMergeQueue={layer.isInMergeQueue}
                  size={13}
                />
                <span className="shrink-0 font-mono text-[11px] text-muted">#{layer.number}</span>
                <span className="min-w-0 flex-1 truncate">{layer.title || layer.headBranch}</span>
              </button>
            </li>
          );
        })}
        <li className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted">
          <GitBranch className="size-3 shrink-0" aria-hidden />
          <span className="min-w-0 truncate font-mono text-[11px]">{stack.base}</span>
        </li>
      </ol>
    </ContentSurface>
  );
}
