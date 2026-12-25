import { useLingui } from "@lingui/react/macro";
import type { ProfileBreakdownEntry, ProfileTokenStats } from "@/shared/contracts";
import { formatCompact } from "../format";
import type { ActivityMetric } from "./ActivitySection";
import { BreakdownBars, ProfileEntryLabel } from "./BreakdownBars";
import { formatProfileModelEntry, useProfileAgentStatuses } from "./profileModelLabel";

export function ModelUsage(props: {
  tokens: ProfileTokenStats | null;
  coreModels: ProfileBreakdownEntry[];
  loading: boolean;
  metric: ActivityMetric;
}) {
  const { t } = useLingui();
  const { tokens, coreModels, loading, metric } = props;
  const agentStatuses = useProfileAgentStatuses();

  // Follow the Prompts/Tokens toggle: token-weighted when "tokens" is active and
  // token data exists, otherwise the prompt-weighted core mix.
  const byTokens = metric === "tokens" && Boolean(tokens?.available) && tokens!.models.length > 0;
  const models = byTokens ? tokens!.models : coreModels;

  if (!loading && models.length === 0) return null;

  return (
    <BreakdownBars
      title={t`Model usage`}
      caption={byTokens ? t`by tokens` : t`by prompts`}
      entries={models}
      loading={loading}
      loadingRows={Math.min(4, Math.max(1, coreModels.length || 4))}
      renderLabel={(entry) => {
        const display = formatProfileModelEntry(entry, agentStatuses);
        return (
          <ProfileEntryLabel
            providerKey={display.providerKey}
            fallbackLabel={entry.label}
            label={display.modelLabel}
            suffix={display.accountSuffix}
          />
        );
      }}
      {...(byTokens ? { formatValue: formatCompact } : {})}
    />
  );
}
