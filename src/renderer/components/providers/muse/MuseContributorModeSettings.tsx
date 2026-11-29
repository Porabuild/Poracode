import { useState } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { toast } from "@heroui/react";
import { ToggleSwitch } from "@/renderer/components/common";
import {
  useAgentSettingsHost,
  useHostAgentSettingValues,
  useHostSettingsReady,
} from "@/renderer/components/providers/settings/AgentSettingsHostContext";
import { SettingRow } from "@/renderer/views/SettingsOverlay/parts/SettingsForm";
import { friendlyError } from "@/shared/messages";
import { MODEL_TRAINING_AGENT_SETTING_KEY } from "@/shared/agents/modelTrainingSetting";

/**
 * Muse Code contributor mode, off by default. This is an explicit user
 * consent: opting in lets Meta train on Muse Code and Crew prompts, code,
 * files and responses in exchange for more usage. Unsupported models use
 * Standard mode regardless of this switch.
 */
export function MuseContributorModeSettings({ agentKind }: { agentKind: string }) {
  const { t } = useLingui();
  const settingsHost = useAgentSettingsHost();
  const stored = useHostAgentSettingValues(agentKind)?.[MODEL_TRAINING_AGENT_SETTING_KEY];
  const ready = useHostSettingsReady();
  const [isSaving, setIsSaving] = useState(false);
  const value = stored === true;

  async function save(next: boolean) {
    if (next === value || !ready) return;
    setIsSaving(true);
    try {
      await settingsHost.saveAgentSettings(
        agentKind,
        { [MODEL_TRAINING_AGENT_SETTING_KEY]: next },
        { requireSuccess: true },
      );
    } catch (error) {
      toast.danger(friendlyError(error));
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <SettingRow
      className="border-t border-border/10 pt-3"
      title={t`Contributor mode`}
      description={
        <Trans>
          Get more usage by allowing Meta to train its models on your prompts, code, files, and
          responses.
        </Trans>
      }
    >
      <ToggleSwitch
        aria-label={t`Contributor mode`}
        isSelected={value}
        size="sm"
        isDisabled={isSaving || !ready}
        onChange={(next) => void save(next)}
      />
    </SettingRow>
  );
}
