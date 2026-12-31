import { Button, toast } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { isRemoteSession, readBridge } from "@/renderer/bridge";
import { readElectronHostBridge } from "@/renderer/clientRuntime";
import { ToggleSwitch } from "@/renderer/components/common";
import { InlineAlert } from "@/renderer/components/common/InlineAlert";
import { useExperimentalRuntime } from "@/renderer/state/experimentalRuntime";
import { editPairedHostSettings } from "@/renderer/state/pairedHostSettings";
import {
  applyExternalSharedSettings,
  useSharedSettings,
  waitForPendingSharedSettings,
} from "@/renderer/state/sharedSettingsStore";
import {
  pendingFrontendRestart,
  pendingHelperRestart,
  type ExperimentalRuntime,
  type FrontendFallbackReason,
} from "@/shared/experimentalRuntime";
import {
  SETTINGS_MISSING_REVISION,
  SETTINGS_TRANSACTION_VERSION,
  settingsSubjectId,
} from "@/shared/settingsTransactions";
import type { SharedSettings } from "@/shared/settings";
import { SettingRow, SettingsGroup, SettingsPage, SettingsSection } from "./SettingsForm";
import { useScopedHostSettings, type SettingsHostTarget } from "./useScopedHostSettings";

type Choice = Pick<SharedSettings, "bloodHelpersBackend" | "bloodFrontend">;

async function saveLocal<Field extends keyof Choice>(field: Field, value: Choice[Field]) {
  await waitForPendingSharedSettings();
  const bridge = readBridge();
  const snapshot = await bridge.settingsTransactionSnapshot();
  const subject = { kind: "field", field } as const;
  const result = await bridge.settingsTransactionMutate({
    version: SETTINGS_TRANSACTION_VERSION,
    authorityId: snapshot.authorityId,
    edits: [
      {
        operation: "set",
        subject,
        expectedRevision:
          snapshot.revisions[settingsSubjectId(subject)] ?? SETTINGS_MISSING_REVISION,
        value,
      },
    ],
  });
  if (result.status !== "committed") throw new Error("Runtime preference was not committed");
  applyExternalSharedSettings({ [field]: value });
}

function FallbackAlert({ reason }: { reason: NonNullable<ExperimentalRuntime["fallbackReason"]> }) {
  const { t } = useLingui();
  const explanations = {
    unavailable: t`Blood is unavailable on this system.`,
    missing: t`A Blood helper is missing.`,
    timeout: t`A Blood helper took too long to respond.`,
    invalid: t`A Blood helper failed verification.`,
    credentials: t`The Blood credential store is unavailable.`,
    initialization: t`The host could not start with Blood.`,
  };
  return <InlineAlert tone="warning">{explanations[reason]}</InlineAlert>;
}

function FrontendFallbackAlert({ reason }: { reason: FrontendFallbackReason }) {
  const { t } = useLingui();
  const explanations: Record<FrontendFallbackReason, string> = {
    missing: t`The Blood frontend binary is missing.`,
    invalid: t`The Blood frontend failed verification.`,
    timeout: t`The Blood frontend took too long to start.`,
    unavailable: t`The Blood frontend is unavailable on this system.`,
    handshake: t`The Blood frontend failed its startup handshake.`,
    crashed: t`The Blood frontend exited unexpectedly.`,
  };
  return <InlineAlert tone="warning">{explanations[reason]}</InlineAlert>;
}

export function ExperimentalSettings(props: SettingsHostTarget = {}) {
  const { t } = useLingui();
  const host = useScopedHostSettings(props);
  const local = !host.remote && !isRemoteSession();
  const localStatus = useExperimentalRuntime((s) => s.local);
  const localBackend = useSharedSettings((s) => s.bloodHelpersBackend);
  const localFrontend = useSharedSettings((s) => s.bloodFrontend);
  const runtime = local ? localStatus : host.settings?.experimentalRuntime;
  const choice = local ? localBackend : host.settings?.bloodHelpersBackend;
  const frontend = local ? localFrontend : host.settings?.bloodFrontend;
  const [saving, setSaving] = useState(false);
  const [restarting, setRestarting] = useState(false);

  useEffect(() => {
    if (!local) return;
    let generation = 0;
    const refresh = () => {
      const read = ++generation;
      void readBridge()
        .getSharedSettings()
        .then((settings) => {
          if (read === generation)
            useExperimentalRuntime.setState({ local: settings.experimentalRuntime });
        })
        .catch(() => {
          if (read === generation) useExperimentalRuntime.setState({ local: undefined });
        });
    };
    refresh();
    const unsubscribe = readElectronHostBridge()?.onBackendSupervisorReset(refresh);
    return () => {
      generation++;
      unsubscribe?.();
    };
  }, [local]);

  async function save<Field extends keyof Choice>(field: Field, value: Choice[Field]) {
    if (field === "bloodFrontend" && !local) return;
    setSaving(true);
    try {
      if (local) await saveLocal(field, value);
      else if (props.connectionKey)
        await editPairedHostSettings(props.connectionKey, (current) => {
          if (!current.experimentalRuntime || current[field] === undefined)
            throw new Error("Unsupported host");
          return { [field]: value };
        });
    } catch {
      toast.danger(t`Could not save the runtime preference.`);
    } finally {
      setSaving(false);
    }
  }
  async function restart() {
    if (!local || saving || restarting) return;
    setRestarting(true);
    try {
      await waitForPendingSharedSettings();
      await readBridge().relaunchApp();
    } catch {
      setRestarting(false);
      toast.danger(t`Could not restart Poracode.`);
    }
  }

  const pendingBackend = Boolean(runtime && choice && pendingHelperRestart(choice, runtime));
  const pendingFrontend = Boolean(
    local && runtime && frontend !== undefined && pendingFrontendRestart(frontend, runtime),
  );
  const disabled = !runtime || !host.canWrite || saving || restarting;
  const unavailable = t`Unavailable in this build`;
  const status = runtime?.fallbackReason
    ? t`Fallback to Rust`
    : runtime?.activeBackend === "blood"
      ? t`Active: Blood`
      : t`Active: Rust`;
  const frontendStatus = !local
    ? t`Desktop app only`
    : runtime?.frontendFallbackReason
      ? t`Fallback to Electron`
      : runtime?.activeFrontend === "blood"
        ? t`Active: Blood`
        : runtime?.frontendAvailable
          ? t`Active: Electron`
          : unavailable;
  const frontendEnabled = Boolean(
    local &&
    !disabled &&
    frontend !== undefined &&
    !runtime?.frontendEnvironmentOverride &&
    (runtime?.frontendAvailable || Boolean(frontend)),
  );
  return (
    <SettingsPage title={t`Experimental`}>
      <SettingsSection title={t`Runtimes`}>
        <SettingsGroup>
          <SettingRow
            anchorId="experimental.backend"
            title={t`Blood Backend`}
            description={
              <span role="status">
                {runtime?.available || runtime?.fallbackReason ? status : unavailable}
              </span>
            }
          >
            <ToggleSwitch
              aria-label={t`Blood Backend`}
              isSelected={choice === "blood"}
              isDisabled={
                disabled ||
                choice === undefined ||
                Boolean(runtime?.environmentOverride) ||
                (!runtime?.available && choice !== "blood")
              }
              onChange={(enabled) => void save("bloodHelpersBackend", enabled ? "blood" : "rust")}
            />
          </SettingRow>
          <SettingRow
            anchorId="experimental.frontend"
            title={t`Blood Frontend`}
            description={<span role="status">{frontendStatus}</span>}
          >
            <ToggleSwitch
              aria-label={t`Blood Frontend`}
              isSelected={local && Boolean(frontend)}
              isDisabled={!frontendEnabled}
              onChange={(enabled) => void save("bloodFrontend", enabled)}
            />
          </SettingRow>
        </SettingsGroup>
        {runtime?.fallbackReason && <FallbackAlert reason={runtime.fallbackReason} />}
        {runtime?.environmentOverride && (
          <InlineAlert tone="info">{t`An environment variable selects the backend.`}</InlineAlert>
        )}
        {local && runtime?.frontendFallbackReason && (
          <FrontendFallbackAlert reason={runtime.frontendFallbackReason} />
        )}
        {local && runtime?.frontendEnvironmentOverride && (
          <InlineAlert tone="info">{t`An environment variable selects the frontend.`}</InlineAlert>
        )}
        {!saving &&
          (local
            ? (pendingBackend || pendingFrontend) && (
                <Button
                  size="sm"
                  variant="primary"
                  isDisabled={restarting}
                  onPress={() => void restart()}
                >{t`Restart to apply`}</Button>
              )
            : pendingBackend && (
                <InlineAlert tone="info">{t`Restart the host to apply this change.`}</InlineAlert>
              ))}
      </SettingsSection>
    </SettingsPage>
  );
}
