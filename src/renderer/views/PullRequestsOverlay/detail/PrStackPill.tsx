import { Layers } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";

export interface PrStackPillProps {
  position: number;
  size: number;
  className?: string | undefined;
}

export function PrStackPill({ position, size, className = "" }: PrStackPillProps) {
  const { t } = useLingui();
  if (size < 2) return null;
  return (
    <span
      className={`inline-flex h-4 shrink-0 items-center gap-1 rounded-2xl border border-[var(--hairline-soft)] bg-foreground/[0.04] px-1.5 font-mono text-[10px] font-medium leading-none text-muted tabular-nums ${className}`.trim()}
      title={t`Stack layer ${position} of ${size}`}
    >
      <Layers className="size-2.5 shrink-0" aria-hidden="true" />
      <Trans>
        Stack {position}/{size}
      </Trans>
    </span>
  );
}
