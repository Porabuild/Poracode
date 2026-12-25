import { Trans, useLingui } from "@lingui/react/macro";
import type { ProfileCostStats, ProfileCostTotals } from "@/shared/contracts/costHistory";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { Modal } from "@/renderer/components/common/Modal";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import { formatCompact, formatCost } from "../format";
import {
  cacheHitRate,
  costPerMillionTokens,
  costTypeSegments,
  formatPercentShare,
  providerKeyFromModelKey,
  tokenTypeSegments,
} from "./costBreakdown";
import { CostTypeShareSection } from "./CostShareBar";
import { CostTrend, type CostTrendPoint } from "./CostTrend";

export interface CostModelDialogProps {
  model: ProfileCostStats["models"][number] | null;
  days: ProfileCostStats["days"];
  dayModels?: ProfileCostStats["dayModels"];
  totalCostAmount: number | undefined;
  activeBasisIsEstimate: boolean;
  currency: string;
  locale: string;
  amount: (totals: ProfileCostTotals) => number | undefined;
  coverage: (totals: ProfileCostTotals) => number;
  costValue: (totals: ProfileCostTotals) => string;
  onClose: () => void;
}

/**
 * Per-model drill-down dialog (inspired by t3code's UsageModelDialog): shows
 * effective cost per 1M tokens, cache hit rate, daily trend, and cost/token
 * category share bars.
 */
export function CostModelDialog(props: CostModelDialogProps) {
  const { t } = useLingui();
  const {
    model,
    days,
    dayModels,
    totalCostAmount,
    activeBasisIsEstimate,
    currency,
    locale,
    amount,
    coverage,
    costValue,
    onClose,
  } = props;

  if (!model) return null;

  const providerKey = providerKeyFromModelKey(model.key);
  const modelAmount = amount(model.totals);
  const costUnknown = modelAmount === undefined;
  const pricedTokens = coverage(model.totals);
  const perMillion = costPerMillionTokens(modelAmount, pricedTokens);
  const hitRate = cacheHitRate(model.totals);
  const costShare =
    !costUnknown && totalCostAmount && totalCostAmount > 0 ? modelAmount / totalCostAmount : null;

  const byDay = new Map<string, ProfileCostTotals>();
  const attributedTokensByDay = new Map<string, number>();
  if (dayModels) {
    for (const entry of dayModels) {
      attributedTokensByDay.set(
        entry.day,
        (attributedTokensByDay.get(entry.day) ?? 0) + entry.totals.tokens,
      );
      if (entry.model === model.key) {
        byDay.set(entry.day, entry.totals);
      }
    }
  }

  const chartMetric: "cost" | "tokens" = costUnknown ? "tokens" : "cost";
  const points: CostTrendPoint[] = days.map(({ day, totals: dayTotals }) => {
    const modelDay = byDay.get(day);
    if (modelDay) {
      return {
        day,
        amount: chartMetric === "tokens" ? modelDay.tokens : amount(modelDay),
        label: `${day}: ${chartMetric === "tokens" ? formatCompact(modelDay.tokens) : costValue(modelDay)}`,
      };
    }
    // Days with no unattributed tokens for other models had genuine 0 usage for this model.
    const dayFullyAttributed =
      dayTotals.tokens === 0 || attributedTokensByDay.get(day) === dayTotals.tokens;
    const inactiveVal = dayFullyAttributed ? 0 : undefined;
    return {
      day,
      amount: inactiveVal,
      label: dayFullyAttributed
        ? `${day}: ${chartMetric === "tokens" ? "0" : formatCost(0, currency, locale)}`
        : `${day}: ${t`Unknown`}`,
    };
  });

  const costSegments = costTypeSegments(model.totals, modelAmount, activeBasisIsEstimate);
  const tokenSegments = tokenTypeSegments(model.totals);

  const stats: Array<{ label: string; value: string }> = [
    { label: t`Cost`, value: costUnknown ? t`Unpriced` : costValue(model.totals) },
    { label: t`Tokens`, value: formatCompact(model.totals.tokens) },
    ...(perMillion !== null
      ? [{ label: t`Per 1M tokens`, value: formatCost(perMillion, currency, locale) }]
      : []),
    ...(hitRate !== null ? [{ label: t`Cache hit`, value: formatPercentShare(hitRate) }] : []),
  ];

  return (
    <Modal
      isOpen
      onClose={onClose}
      size="lg"
      aria-label={model.label || t`Unknown`}
      icon={
        providerKey ? (
          <ProviderIcon
            kind={providerKey}
            fallbackLabel={model.label}
            className="size-5 shrink-0"
          />
        ) : undefined
      }
      title={model.label || t`Unknown`}
      description={costShare !== null ? t`${formatPercentShare(costShare)} of cost` : undefined}
      bodyClassName="@container gap-5"
    >
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {stats.map((stat) => (
          <ContentSurface key={stat.label} className="min-w-0 px-3 py-2.5">
            <dt className="text-[11px] text-muted">{stat.label}</dt>
            <dd className="mt-1 truncate text-lg font-semibold text-foreground tabular-nums">
              {stat.value}
            </dd>
          </ContentSurface>
        ))}
      </dl>

      {byDay.size > 0 ? (
        <ContentSurface className="flex flex-col gap-3 p-4">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-xs font-medium text-foreground">
              {chartMetric === "tokens" ? <Trans>Daily tokens</Trans> : <Trans>Daily cost</Trans>}
            </h3>
            {costUnknown ? (
              <span className="text-[11px] text-muted">
                <Trans>Showing tokens (model is unpriced)</Trans>
              </span>
            ) : null}
          </div>
          <CostTrend points={points} metric={chartMetric} currency={currency} locale={locale} />
        </ContentSurface>
      ) : null}

      <CostTypeShareSection
        costSegments={costSegments}
        tokenSegments={tokenSegments}
        currency={currency}
        locale={locale}
      />

      {model.totals.unpricedTokens > 0 ? (
        <p className="text-xs text-muted">
          <Trans>{formatCompact(model.totals.unpricedTokens)} tokens have no known price.</Trans>
        </p>
      ) : null}
    </Modal>
  );
}
