import { usageDisplayLabel } from "./usageDisplayLabel";
import { useState } from "react";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { MessageDescriptor } from "@lingui/core";
import { formatResetCountdown } from "@poracode/agents-usage/formatters";
import type { UsageSnapshot } from "@poracode/agents-usage/types";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { LocalActivityLine, UsageCostLine } from "./UsageCostLine";
import { UsageCreditsRow } from "./UsageProviderCardView";
import { PaceLine } from "./UsageWindowBars";
import {
  usageWindowDisplayLabel,
  formatWindowPace,
  formatWindowSecondaryValue,
  formatWindowValue,
} from "./usageFormat";
import { isClaudeUsageProvider, supportsBrowserBalance } from "./usageProviders";

function statusText(
  providerId: string,
  snapshot: UsageSnapshot | undefined,
): MessageDescriptor | null {
  if (!snapshot) return msg`No data yet`;
  switch (snapshot.status) {
    case "ok":
      return null;
    case "auth-missing":
      if (isClaudeUsageProvider(providerId)) return msg`No data yet`;
      return msg`Not signed in`;
    case "app-not-running":
      return msg`Not running`;
    case "rate-limited":
      return msg`Rate limited`;
    case "quota-hit":
      return msg`Quota reached`;
    case "unsupported":
      if (providerId && supportsBrowserBalance(providerId)) return msg`Not signed in`;
      return msg`Not supported`;
    default:
      return msg`Error`;
  }
}

export function UsageTooltipBody(props: {
  id: string;
  label: string;
  snapshot: UsageSnapshot | undefined;
  swappable?: boolean;
}) {
  const { id, snapshot, swappable } = props;
  const label = usageDisplayLabel(id, props.label, snapshot);
  const { t } = useLingui();
  const displayMode = useSharedSettings((s) => s.usageDisplayMode);
  // Snapshot once per mount: the reset/pace labels below are relative to this
  // render's clock rather than an impure render-time read. The tooltip content
  // remounts on every open, so the clock stays fresh per hover.
  const [now] = useState(() => Date.now());
  const message = statusText(id, snapshot);
  return (
    <div className="min-w-[140px] space-y-1">
      <div className="flex items-center justify-between gap-3">
        <span className="font-semibold text-foreground">{label}</span>
        {snapshot?.plan && snapshot.plan !== label ? (
          <span className="text-[10px] text-muted">{snapshot.plan}</span>
        ) : null}
      </div>
      {snapshot?.status === "ok" && snapshot.windows.length > 0 ? (
        <div className="space-y-0.5">
          {snapshot.windows.map((w) => {
            const reset =
              w.resetsAt !== undefined ? formatResetCountdown(w.resetsAt, now) : undefined;
            const secondary = formatWindowSecondaryValue(w, displayMode);
            const pace = formatWindowPace(w, now, displayMode);
            return (
              <div key={w.id}>
                <div className="flex items-center justify-between gap-3 whitespace-nowrap">
                  <span className="text-muted">{usageWindowDisplayLabel(w)}</span>
                  <span className="font-medium text-foreground">
                    {reset || secondary ? (
                      <span className="mr-1 text-[10px] font-normal text-muted">
                        {[reset, secondary].filter(Boolean).join(" · ")} ·
                      </span>
                    ) : null}
                    {formatWindowValue(w, displayMode)}
                  </span>
                </div>
                {pace ? <PaceLine pace={pace} className="text-[10px]" /> : null}
              </div>
            );
          })}
        </div>
      ) : snapshot?.status === "ok" && snapshot.credits?.additional?.length ? (
        <UsageCreditsRow credits={snapshot.credits} showSeparator={false} />
      ) : snapshot?.status === "ok" && snapshot.cost ? (
        // Providers that meter spend instead of quota windows (no `windowIds`)
        // would otherwise render an empty tooltip body.
        <UsageCostLine snapshot={snapshot} className="text-muted" />
      ) : (
        <div className="text-muted">{message ? t(message) : null}</div>
      )}
      {snapshot?.localActivity ? <LocalActivityLine snapshot={snapshot} /> : null}
      {swappable ? (
        <div className="pt-0.5 text-[10px] text-muted/70">
          <Trans>Right-click to switch ring</Trans>
        </div>
      ) : null}
    </div>
  );
}
