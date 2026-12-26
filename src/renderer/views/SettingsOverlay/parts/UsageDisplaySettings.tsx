import { useLocalUsageAccountInventory } from "@/renderer/components/providers/useLocalUsageAccountInventory";
import { startTransition } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { UsageDisplayMode } from "@/shared/settings";
import { Select, ToggleSwitch } from "@/renderer/components/common";
import { usageProvidersForAgentInstances } from "@/renderer/components/providers/usageProviders";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { SettingRow, SettingsGroup, SettingsSection } from "./SettingsForm";
import { SidebarUsageVisibilityPopover } from "./SidebarUsageVisibilityPopover";
import { usageDisplayModeOptions, useLocalizedOptions } from "./settingsOptions";

/**
 * Client-owned display preferences ("This device") for provider usage.
 * Persisted on this device/app independently of the selected usage host and
 * never synced back to a remote host's collection policy.
 */
export function UsageDisplaySettings(props: { showHostNote?: boolean }) {
  const { t } = useLingui();
  const agentInstances = useSharedSettings((s) => s.agentInstances);
  const usageInventory = useLocalUsageAccountInventory();
  const providers = usageProvidersForAgentInstances(agentInstances, usageInventory);
  const usageDisplayMode = useSharedSettings((s) => s.usageDisplayMode);
  const setUsageDisplayMode = useSharedSettings((s) => s.setUsageDisplayMode);
  const showInSidebar = useSharedSettings((s) => s.usage.showInSidebar);
  const sidebarHiddenProviders = useSharedSettings((s) => s.usage.sidebarHiddenProviders);
  const showEstimatedCost = useSharedSettings((s) => s.usage.showEstimatedCost);
  const setUsageSetting = useSharedSettings((s) => s.setUsageSetting);
  const displayModeOptions = useLocalizedOptions(usageDisplayModeOptions);

  return (
    <SettingsSection
      title={t`Display`}
      {...(props.showHostNote
        ? { description: <Trans>Display preferences apply only to this device.</Trans> }
        : {})}
    >
      <SettingsGroup>
        <SettingRow
          anchorId="usage.displayMode"
          title={t`Quota display`}
          description={<Trans>Display quotas as amount used or remaining.</Trans>}
        >
          <Select
            aria-label={t`Quota display`}
            className="w-[180px] shrink-0"
            options={displayModeOptions}
            value={usageDisplayMode}
            onChange={(value) => {
              startTransition(() => {
                setUsageDisplayMode(value as UsageDisplayMode);
              });
            }}
          />
        </SettingRow>

        <SettingRow
          anchorId="usage.showInSidebar"
          title={t`Show circles in sidebar`}
          description={<Trans>Show compact per-provider usage rings in the sidebar.</Trans>}
        >
          <ToggleSwitch
            aria-label={t`Show circles in sidebar`}
            isSelected={showInSidebar}
            onChange={(selected) => {
              startTransition(() => {
                setUsageSetting("showInSidebar", selected);
              });
            }}
          />
        </SettingRow>

        <SettingRow
          anchorId="usage.sidebarVisibility"
          className={`transition-opacity ${showInSidebar ? "" : "opacity-60"}`}
          title={t`Visible in sidebar`}
          description={<Trans>Choose which providers show usage rings in the sidebar.</Trans>}
        >
          <SidebarUsageVisibilityPopover
            providers={providers}
            hiddenIds={sidebarHiddenProviders}
            showInSidebar={showInSidebar}
            onChange={(next) => {
              startTransition(() => {
                setUsageSetting("sidebarHiddenProviders", next);
              });
            }}
          />
        </SettingRow>

        <SettingRow
          anchorId="usage.showEstimatedCost"
          title={t`Show estimated cost`}
          description={<Trans>Estimate cost from local logs at public API rates.</Trans>}
        >
          <ToggleSwitch
            aria-label={t`Show estimated cost`}
            isSelected={showEstimatedCost}
            onChange={(selected) => {
              startTransition(() => {
                setUsageSetting("showEstimatedCost", selected);
              });
            }}
          />
        </SettingRow>
      </SettingsGroup>
    </SettingsSection>
  );
}
