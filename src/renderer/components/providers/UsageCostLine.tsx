import { useLingui } from "@lingui/react/macro";
import type { UsageSnapshot } from "@poracode/agents-usage/types";
import { supportsBrowserBalance } from "./usageProviders";
import { formatMoney, formatTokens } from "./usageFormat";

/** Shared billed or estimated cost line for usage cards and rail tooltips. */
export function UsageCostLine(props: { snapshot: UsageSnapshot; className?: string }) {
  const { t } = useLingui();
  const { snapshot, className } = props;
  if (!snapshot.cost) return null;

  const tokens = snapshot.tokens?.total
    ? ` · ${t`${formatTokens(snapshot.tokens.total)} tokens`}`
    : "";
  const money = formatMoney(snapshot.cost.amount, snapshot.cost.currency);
  const line = snapshot.cost.estimated
    ? t`~${money}${tokens} · ${snapshot.cost.period} · est.`
    : `${money}${tokens} · ${snapshot.cost.period}`;

  return <p className={className ?? "truncate text-[11px] text-muted"}>{line}</p>;
}

/** Recorded local usage stays visible alongside the account's quota status. */
export function LocalActivityLine({ snapshot }: { snapshot: UsageSnapshot }) {
  const { t, i18n } = useLingui();
  const activity = snapshot.localActivity;
  // Older hosts can still send CLI journal totals alongside browser balances.
  if (!activity || supportsBrowserBalance(snapshot.providerId)) return null;
  const amount =
    "tokens" in activity
      ? t`${formatTokens(activity.tokens)} tokens`
      : `${t`Credits`} · ${t`${activity.creditsUsed.toLocaleString(i18n.locale, { maximumFractionDigits: 2 })} used`}`;
  return (
    <p className="text-xs text-muted">
      {t`Local`} · {amount}
    </p>
  );
}
