import { useState } from "react";
import { Tabs } from "@heroui/react";
import { Pencil, Share2 } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { ProfileBreakdownEntry, ProfileTokenProvider } from "@/shared/contracts";
import { isRemoteSession } from "@/renderer/bridge";
import { Button } from "@/renderer/components/common";
import { useProfileData } from "@/renderer/views/ProfileOverlay/useProfileData";
import {
  ProfileHeader,
  ProfileIdentityHeading,
} from "@/renderer/views/ProfileOverlay/parts/ProfileHeader";
import { StatStrip } from "@/renderer/views/ProfileOverlay/parts/StatStrip";
import {
  ActivitySection,
  type ActivityMetric,
} from "@/renderer/views/ProfileOverlay/parts/ActivitySection";
import { ActivityInsights } from "@/renderer/views/ProfileOverlay/parts/ActivityInsights";
import { PluginUsage } from "@/renderer/views/ProfileOverlay/parts/PluginUsage";
import { ModelUsage } from "@/renderer/views/ProfileOverlay/parts/ModelUsage";
import {
  BreakdownBars,
  ProfileEntryLabel,
} from "@/renderer/views/ProfileOverlay/parts/BreakdownBars";
import { AccountFilter } from "@/renderer/views/ProfileOverlay/parts/AccountFilter";
import { AiActions } from "@/renderer/views/ProfileOverlay/parts/AiActions";
import { EditProfileDialog } from "@/renderer/views/ProfileOverlay/parts/EditProfileDialog";
import { ShareDialog } from "@/renderer/views/ProfileOverlay/parts/ShareDialog";
import { formatCompact } from "@/renderer/views/ProfileOverlay/format";
import { CostHistory } from "@/renderer/views/ProfileOverlay/parts/CostHistory";
import { SETTINGS_PAGE_MAX_WIDTH_CLASS } from "./SettingsForm";

/** Token-weighted bars show compact counts (e.g. "2.8M"); spread when by-tokens. */
const tokenFormat = { formatValue: formatCompact };

/** Reshape a token-weighted provider/account into the generic breakdown entry. */
function toEntry(p: ProfileTokenProvider): ProfileBreakdownEntry {
  return { key: p.provider, label: p.label, count: p.tokens, percent: p.percent };
}

/** Profile + usage statistics, rendered as a Settings section. */
export function ProfileSettings() {
  const { t, i18n } = useLingui();
  const data = useProfileData();
  // Sharing takes a native clipboard screenshot of the page (copyShareImage),
  // which has no remote equivalent; hide the affordance rather than surface a
  // dead button. Editing identity still works remotely via setProfileIdentity.
  const remote = isRemoteSession();
  const [editOpen, setEditOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [tab, setTab] = useState<"activity" | "costs">("activity");
  const [tabMotion, setTabMotion] = useState<"none" | "from-right" | "from-left">("none");
  const [pickedMetric, setPickedMetric] = useState<ActivityMetric | null>(null);
  const { core, coreLoading, tokens, tokensLoading } = data;
  const identity = data.identity ?? null;
  const corePending = coreLoading && !core;
  const tokensPending = tokensLoading && !tokens;
  const modelsPending = corePending || tokensPending;
  const hasError =
    (tab === "activity" && !core && !coreLoading) || (tab === "costs" && !tokens && !tokensLoading);

  const handleTabChange = (next: "activity" | "costs") => {
    if (next === tab) return;
    setTabMotion(next === "costs" ? "from-right" : "from-left");
    setTab(next);
  };

  // Resolve the active metric at render time (not via a post-paint effect) so the
  // breakdown sections never paint the prompt mix for a frame before flipping to
  // tokens. Default to Tokens once token data exists; a user pick wins, but a
  // "tokens" pick downgrades to prompts when the selected scope has no tokens.
  const tokensAvailable = Boolean(tokens?.available);
  const metric: ActivityMetric =
    pickedMetric === "tokens" && !tokensAvailable
      ? "prompts"
      : (pickedMetric ?? (tokensAvailable ? "tokens" : "prompts"));
  const handleMetricChange = (next: ActivityMetric) => setPickedMetric(next);

  // Follow the Prompts/Tokens toggle for the breakdown sections: token-weighted
  // when "tokens" is active and token data exists, else prompt-weighted activity
  // (which also covers every provider incl. all ACP agents).
  const metricIsTokens = metric === "tokens" && Boolean(tokens?.available);

  const providersByTokens = metricIsTokens && tokens!.providers.length > 0;
  const providerEntries = providersByTokens
    ? tokens!.providers.map(toEntry)
    : (core?.providers ?? []);

  // Per-account (per-profile) usage - only worth showing when the user actually
  // has multiple accounts/profiles (an account key carries an instance suffix).
  const accountsByTokens = metricIsTokens && tokens!.accounts.length > 0;
  const accountEntries = accountsByTokens ? tokens!.accounts.map(toEntry) : (core?.accounts ?? []);
  // With a single account selected or only one account present in the range,
  // the breakdown collapses to one 100% bar duplicating Providers, so only show
  // it when unfiltered with multiple accounts.
  const hasMultipleAccounts =
    !data.selection.provider &&
    accountEntries.length > 1 &&
    accountEntries.some((a) => a.key.includes(":"));

  // Per-account filter (whole page) - only when more than one account exists.
  const accountFilter =
    (core?.availableAccounts.length ?? 0) > 1 ? (
      <AccountFilter
        value={data.selection.provider}
        options={core!.availableAccounts}
        onChange={(provider) =>
          data.setSelection({
            scope: data.selection.scope,
            window: data.selection.window,
            ...(data.selection.deviceId ? { deviceId: data.selection.deviceId } : {}),
            ...(provider ? { provider } : {}),
          })
        }
      />
    ) : null;

  const editAction = (
    <Button
      isIconOnly
      size="sm"
      variant="ghost"
      aria-label={t`Edit`}
      isDisabled={!identity}
      onPress={() => setEditOpen(true)}
    >
      <Pencil className="size-4" />
    </Button>
  );

  const shareAction = !remote ? (
    <Button
      size="sm"
      variant="secondary"
      isDisabled={
        !core || Boolean(core.incompleteDetails?.streaks) || Boolean(tokens?.incompletePeak)
      }
      onPress={() => setShareOpen(true)}
      className="gap-1.5"
    >
      <Share2 className="size-3.5" />
      <Trans>Share</Trans>
    </Button>
  ) : null;

  const tabMotionClass =
    tabMotion === "from-right"
      ? "poracode-tab-panel-from-right"
      : tabMotion === "from-left"
        ? "poracode-tab-panel-from-left"
        : "";

  const showSkills = corePending || (core?.skills.length ?? 0) > 0;
  const showMcps = corePending || (core?.mcps.length ?? 0) > 0;
  const showModels =
    modelsPending ||
    (metricIsTokens && (tokens?.models.length ?? 0) > 0) ||
    (core?.models.length ?? 0) > 0;
  const showModes = corePending || (core?.modes.length ?? 0) > 0;
  const showAiActions = corePending || (core?.aiActions.length ?? 0) > 0;
  const renderProviderBarLabel = (entry: ProfileBreakdownEntry) => (
    <ProfileEntryLabel providerKey={entry.key} fallbackLabel={entry.label} label={entry.label} />
  );

  return (
    <div className={`mx-auto w-full ${SETTINGS_PAGE_MAX_WIDTH_CLASS} pb-8`}>
      <div className="flex flex-col gap-6">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--hairline)] pb-3">
          <div className="flex flex-wrap items-center gap-2">
            <Tabs
              selectedKey={tab}
              onSelectionChange={(key) => {
                if (key === "activity" || key === "costs") handleTabChange(key);
              }}
            >
              <Tabs.ListContainer className="form-tablist form-tablist-inline w-fit max-w-full shrink-0">
                <Tabs.List aria-label={t`Profile tabs`}>
                  <Tabs.Tab id="activity" className="whitespace-nowrap">
                    <Trans>Activity</Trans>
                    <Tabs.Indicator />
                  </Tabs.Tab>
                  <Tabs.Tab id="costs" className="whitespace-nowrap">
                    <Trans>Costs</Trans>
                    <Tabs.Indicator />
                  </Tabs.Tab>
                </Tabs.List>
              </Tabs.ListContainer>
            </Tabs>
            <Tabs
              selectedKey={data.selection.window}
              onSelectionChange={(key) => {
                if (key === "7d" || key === "30d" || key === "all") {
                  data.setSelection({ ...data.selection, window: key });
                }
              }}
            >
              <Tabs.ListContainer className="form-tablist form-tablist-inline w-fit max-w-full shrink-0">
                <Tabs.List aria-label={t`Profile stats range`}>
                  <Tabs.Tab id="7d" className="whitespace-nowrap">
                    <Trans>7d</Trans>
                    <Tabs.Indicator />
                  </Tabs.Tab>
                  <Tabs.Tab id="30d" className="whitespace-nowrap">
                    <Trans>30d</Trans>
                    <Tabs.Indicator />
                  </Tabs.Tab>
                  <Tabs.Tab id="all" className="whitespace-nowrap">
                    <Trans>All</Trans>
                    <Tabs.Indicator />
                  </Tabs.Tab>
                </Tabs.List>
              </Tabs.ListContainer>
            </Tabs>
          </div>
          <ProfileHeader
            devices={data.devices}
            currentDeviceId={data.currentDeviceId}
            {...(data.remoteStatusByDeviceId
              ? { remoteStatusByDeviceId: data.remoteStatusByDeviceId }
              : {})}
            selection={data.selection}
            onSelect={data.setSelection}
            filter={accountFilter}
            actions={editAction}
          />
        </div>
        {hasError ? (
          <div className="flex h-48 flex-col items-center justify-center gap-3 px-6 text-center text-sm text-muted">
            <p>{data.error ?? t`Couldn't load your profile stats.`}</p>
            {data.retry ? (
              <Button size="sm" variant="secondary" onPress={data.retry}>
                <Trans>Retry</Trans>
              </Button>
            ) : null}
          </div>
        ) : (
          <div className="overflow-x-clip">
            {tab === "activity" && (
              <div
                key="activity"
                role="tabpanel"
                aria-label={t`Activity`}
                aria-busy={corePending || tokensLoading}
                className={`@container flex min-w-0 flex-col gap-6 ${tabMotionClass}`}
              >
                {(corePending || tokensLoading) && (
                  <span role="status" className="sr-only">
                    <Trans>Loading</Trans>
                  </span>
                )}
                <ProfileIdentityHeading identity={identity} actions={shareAction} />
                <ActivitySection
                  core={core}
                  coreLoading={corePending}
                  tokens={tokens}
                  tokensLoading={tokensLoading}
                  window={data.selection.window}
                  metric={metric}
                  defaultToTokensWhileLoading={pickedMetric === null}
                  onMetricChange={handleMetricChange}
                  peakAvailable={!tokens?.incompletePeak}
                />
                <StatStrip
                  core={core}
                  coreLoading={corePending}
                  tokens={tokens}
                  tokensLoading={tokensLoading}
                  streaksAvailable={!core?.incompleteDetails?.streaks}
                  peakAvailable={!tokens?.incompletePeak}
                />
                <ActivityInsights
                  core={core}
                  tokens={tokens}
                  envs={data.envSummaries ?? []}
                  window={data.selection.window}
                  loading={corePending}
                />
                {showSkills || showMcps ? (
                  <div
                    className={`grid grid-cols-1 gap-6 ${showSkills && showMcps ? "@min-[640px]:grid-cols-2" : ""}`}
                  >
                    {showSkills ? (
                      <PluginUsage
                        items={core?.skills ?? []}
                        title={t`Skills`}
                        emptyText={t`No skills used yet.`}
                        loading={corePending}
                      />
                    ) : null}
                    {showMcps ? (
                      <PluginUsage
                        items={core?.mcps ?? []}
                        title={t`MCP servers`}
                        emptyText={t`No MCP tools used yet.`}
                        loading={corePending}
                      />
                    ) : null}
                  </div>
                ) : null}
                <div
                  className={`grid grid-cols-1 gap-6 ${showModels ? "@min-[640px]:grid-cols-2" : ""}`}
                >
                  <BreakdownBars
                    title={t`Providers`}
                    caption={providersByTokens ? t`by tokens` : t`by prompts`}
                    entries={providerEntries}
                    loading={modelsPending}
                    loadingRows={Math.min(4, Math.max(1, (core?.providers.length ?? 0) || 4))}
                    emptyText={t`No activity yet.`}
                    renderLabel={renderProviderBarLabel}
                    {...(providersByTokens ? tokenFormat : {})}
                  />
                  {showModels ? (
                    <ModelUsage
                      tokens={tokens}
                      coreModels={core?.models ?? []}
                      loading={modelsPending}
                      metric={metric}
                    />
                  ) : null}
                </div>
                {hasMultipleAccounts ? (
                  <BreakdownBars
                    title={t`Accounts`}
                    caption={accountsByTokens ? t`by tokens` : t`by prompts`}
                    entries={accountEntries}
                    limit={12}
                    renderLabel={renderProviderBarLabel}
                    {...(accountsByTokens ? tokenFormat : {})}
                  />
                ) : null}
                {showModes || showAiActions ? (
                  <div
                    className={`grid grid-cols-1 gap-6 ${showModes && showAiActions ? "@min-[640px]:grid-cols-2" : ""}`}
                  >
                    {showModes ? (
                      <BreakdownBars
                        title={t`Modes`}
                        entries={core?.modes ?? []}
                        loading={corePending}
                        loadingRows={2}
                        emptyText={t`No threads yet.`}
                      />
                    ) : null}
                    {showAiActions ? (
                      <AiActions actions={core?.aiActions ?? []} loading={corePending} />
                    ) : null}
                  </div>
                ) : null}
              </div>
            )}
            {tab === "costs" && (
              <div
                key="costs"
                role="tabpanel"
                aria-label={t`Costs`}
                className={`@container flex min-w-0 flex-col gap-6 ${tabMotionClass}`}
              >
                <CostHistory
                  stats={tokens?.costs}
                  loading={tokensLoading && !tokens?.costs}
                  locale={i18n.locale}
                  allDevices={data.selection.scope === "all" && data.devices.length > 1}
                />
              </div>
            )}
          </div>
        )}
      </div>

      {identity ? (
        <EditProfileDialog
          open={editOpen}
          identity={identity}
          onClose={() => setEditOpen(false)}
          onSave={data.saveIdentity}
        />
      ) : null}
      {core ? (
        <ShareDialog
          open={shareOpen}
          core={core}
          tokens={tokens}
          metric={metric}
          window={data.selection.window}
          onClose={() => setShareOpen(false)}
        />
      ) : null}
    </div>
  );
}
