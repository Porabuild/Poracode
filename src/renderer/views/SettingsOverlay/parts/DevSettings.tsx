import { startTransition } from "react";
import { useLingui } from "@lingui/react/macro";
import { ToggleSwitch } from "@/renderer/components/common";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { SettingRow, SettingsGroup, SettingsPage } from "./SettingsForm";

export function DevSettings() {
  const { t } = useLingui();
  const disableCliHookPlugin = useSharedSettings((state) => state.disableCliHookPlugin);
  const setDisableCliHookPlugin = useSharedSettings((state) => state.setDisableCliHookPlugin);

  return (
    <SettingsPage title={t`Dev`} description={t`Development-only overrides.`}>
      <SettingsGroup>
        <SettingRow
          anchorId="dev.disableCliHookPlugin"
          title={t`Disable CLI hook plugin (L1)`}
          description={t`Drop L1 hook envelopes so agents fall back to L2 (OSC 9;4) without restarting.`}
        >
          <ToggleSwitch
            aria-label={t`Disable CLI hook plugin (L1)`}
            isSelected={disableCliHookPlugin}
            onChange={(selected) => {
              startTransition(() => {
                setDisableCliHookPlugin(selected);
              });
            }}
          />
        </SettingRow>
      </SettingsGroup>
    </SettingsPage>
  );
}
