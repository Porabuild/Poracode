import { startTransition } from "react";
import { NumberField } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { HostResourceAdmissionSettings } from "@/shared/hostResourceAdmission";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { SettingRow } from "./SettingsForm";

type ResourceLimitKey = keyof HostResourceAdmissionSettings;

export interface ResourceAdmissionSettingsProps {
  /** Override values when editing a paired/remote host's policy. */
  value?: HostResourceAdmissionSettings;
  /** Override setter when editing a paired/remote host's policy. */
  onChange?: (key: ResourceLimitKey, value: number) => void;
}

/**
 * Host execution-slot bounds enforced by the target host's supervisor runtime.
 * `0` stays explicitly unlimited.
 */
export function ResourceAdmissionSettings(props: ResourceAdmissionSettingsProps = {}) {
  const { t } = useLingui();
  const localValue = useSharedSettings((state) => state.hostResourceAdmission);
  const setHostResourceAdmissionSetting = useSharedSettings(
    (state) => state.setHostResourceAdmissionSetting,
  );
  const activeValue = props.value ?? localValue;

  const commitLimit = (key: ResourceLimitKey, value: number | undefined) => {
    if (value === undefined || !Number.isSafeInteger(value) || value < 0) return;
    startTransition(() => {
      if (props.onChange) props.onChange(key, value);
      else setHostResourceAdmissionSetting(key, value);
    });
  };

  return (
    <>
      <SettingRow
        anchorId="threads.maxActiveAgentSessions"
        title={t`Max active agent sessions`}
        description={<Trans>Concurrent agent sessions on this host (0 = unlimited).</Trans>}
      >
        <NumberField
          aria-label={t`Max active agent sessions, 0 for unlimited`}
          className="w-[140px] shrink-0"
          minValue={0}
          maxValue={Number.MAX_SAFE_INTEGER}
          step={1}
          value={activeValue.maxActiveAgentSessions}
          onChange={(value) => commitLimit("maxActiveAgentSessions", value)}
        >
          <NumberField.Group>
            <NumberField.DecrementButton />
            <NumberField.Input />
            <NumberField.IncrementButton />
          </NumberField.Group>
        </NumberField>
      </SettingRow>

      <SettingRow
        anchorId="threads.maxActiveTerminalShells"
        title={t`Max active terminal shells`}
        description={<Trans>Concurrent terminal shells on this host (0 = unlimited).</Trans>}
      >
        <NumberField
          aria-label={t`Max active terminal shells, 0 for unlimited`}
          className="w-[140px] shrink-0"
          minValue={0}
          maxValue={Number.MAX_SAFE_INTEGER}
          step={1}
          value={activeValue.maxActiveTerminalShells}
          onChange={(value) => commitLimit("maxActiveTerminalShells", value)}
        >
          <NumberField.Group>
            <NumberField.DecrementButton />
            <NumberField.Input />
            <NumberField.IncrementButton />
          </NumberField.Group>
        </NumberField>
      </SettingRow>

      <SettingRow
        anchorId="threads.maxActiveGenerationHelpers"
        title={t`Max active generation helpers`}
        description={<Trans>Concurrent title, commit, and conflict helpers (0 = unlimited).</Trans>}
      >
        <NumberField
          aria-label={t`Max active generation helpers, 0 for unlimited`}
          className="w-[140px] shrink-0"
          minValue={0}
          maxValue={Number.MAX_SAFE_INTEGER}
          step={1}
          value={activeValue.maxActiveGenerationHelpers}
          onChange={(value) => commitLimit("maxActiveGenerationHelpers", value)}
        >
          <NumberField.Group>
            <NumberField.DecrementButton />
            <NumberField.Input />
            <NumberField.IncrementButton />
          </NumberField.Group>
        </NumberField>
      </SettingRow>
    </>
  );
}
