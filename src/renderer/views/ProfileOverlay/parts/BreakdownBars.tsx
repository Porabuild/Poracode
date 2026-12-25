import type { ReactNode } from "react";
import { Skeleton } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import type { ProfileBreakdownEntry } from "@/shared/contracts";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";

function SkeletonRow() {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-4">
        <Skeleton className="h-3.5 w-28 rounded bg-foreground/10" />
        <Skeleton className="h-3.5 w-10 rounded bg-foreground/10" />
      </div>
      <Skeleton className="h-1.5 w-full rounded-full bg-foreground/10" />
    </div>
  );
}

/** Shared provider-icon + truncated name (+ optional muted account suffix) row label. */
export function ProfileEntryLabel({
  providerKey,
  fallbackLabel,
  label,
  suffix,
}: {
  providerKey?: string | undefined;
  fallbackLabel?: string | undefined;
  label: string;
  suffix?: string | undefined;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      {providerKey ? (
        <ProviderIcon
          kind={providerKey}
          {...(fallbackLabel ? { fallbackLabel } : {})}
          className="size-3.5 shrink-0"
        />
      ) : null}
      <span className="min-w-0 truncate font-medium text-foreground">{label}</span>
      {suffix ? (
        <span className="shrink-0 text-[11px] font-normal text-muted">· {suffix}</span>
      ) : null}
    </span>
  );
}

/** A titled list of proportional bars (providers, models, skills, MCPs, ...). */
export function BreakdownBars(props: {
  title: string;
  caption?: string;
  entries: ProfileBreakdownEntry[];
  limit?: number;
  loading?: boolean;
  loadingRows?: number;
  emptyText?: string;
  showPercent?: boolean;
  /** Optional custom label renderer (e.g. provider icon prefix + nice model name). */
  renderLabel?: (entry: ProfileBreakdownEntry) => ReactNode;
  /** Formats the raw count shown next to the percent (default `toLocaleString`). */
  formatValue?: (count: number) => string;
}) {
  const { t } = useLingui();
  const {
    title,
    caption,
    entries,
    limit = 6,
    loading = false,
    loadingRows = 4,
    emptyText,
    showPercent = true,
    renderLabel,
    formatValue = (n) => n.toLocaleString(),
  } = props;
  const rows = entries.slice(0, limit);

  return (
    <section className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">{title}</h2>
        {caption ? <span className="text-xs text-muted">{caption}</span> : null}
      </div>
      <ContentSurface className="flex flex-1 flex-col gap-3 p-4">
        {loading ? (
          <div className="flex flex-col gap-3">
            {Array.from({ length: loadingRows }).map((_, i) => (
              <SkeletonRow key={i} />
            ))}
          </div>
        ) : rows.length === 0 ? (
          <p className="text-xs text-muted">{emptyText ?? t`No data yet.`}</p>
        ) : (
          <div className="flex flex-col gap-3">
            {rows.map((entry) => {
              const barWidth = entry.percent > 0 ? Math.min(100, Math.max(2, entry.percent)) : 0;
              return (
                <div key={entry.key} className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-4 text-xs">
                    {renderLabel ? (
                      <span className="min-w-0 flex-1">{renderLabel(entry)}</span>
                    ) : (
                      <span className="truncate font-medium text-foreground">{entry.label}</span>
                    )}
                    <span className="flex shrink-0 items-baseline gap-1.5 tabular-nums">
                      <span className="text-muted">{formatValue(entry.count)}</span>
                      {showPercent ? <span className="text-muted/60">{entry.percent}%</span> : null}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/10">
                    <div
                      className="h-full rounded-full bg-foreground"
                      style={{ width: `${barWidth}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </ContentSurface>
    </section>
  );
}
