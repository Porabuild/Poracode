import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { parseAgentProfileKind, type AgentInstanceConfig } from "@/shared/contracts";
import { AgentProfileList } from "@/renderer/views/SettingsOverlay/parts/AgentProfileList";
import type {
  NativeAgentProfileSupport,
  NativeAgentSettingsPanelProps,
} from "@/renderer/views/SettingsOverlay/parts/agentRegistryNative";
import { useAgentSettingsHost, useHostAgentInstance } from "../settings/AgentSettingsHostContext";
import { GrokProfileIdentity } from "./GrokProfileIdentity";
import { CursorProviderSettings, useRefreshSdkPackage } from "../settings/CursorProviderSettings";
import { cursorRuntimeInstallState } from "../cursor/runtimeInstall";

function GrokProfileRuntimeLabel({ instance }: { instance: AgentInstanceConfig }) {
  const { t } = useLingui();
  return instance.environment?.CURSOR_API_KEY?.value ? t`CLI, ACP and SDK` : t`CLI and ACP`;
}

export const grokProfileSupport: NativeAgentProfileSupport = {
  driver: "grok",
  description: (
    <Trans>Create a Grok Build profile with its own sign-in and an optional SDK API key.</Trans>
  ),
  field: {
    ariaLabel: msg`New profile SDK API key`,
    placeholder: msg`Optional SDK API key`,
    secret: true,
  },
  RowSubtitle: GrokProfileRuntimeLabel,
  removalBody: (profileName) => (
    <Trans>Threads that use {profileName} will no longer find their agent.</Trans>
  ),
  createPayload: ({ id, displayName, field }) => ({
    driver: "grok",
    id,
    displayName,
    ...(field ? { environment: { CURSOR_API_KEY: { value: field, sensitive: true } } } : {}),
  }),
};

export function GrokProviderSettings(props: NativeAgentSettingsPanelProps) {
  const { t } = useLingui();
  const settingsHost = useAgentSettingsHost();
  const refreshPackageStatus = useRefreshSdkPackage(props.agentKind, props.wslDistros);
  const instanceId = parseAgentProfileKind(props.agentKind)?.instanceId;
  const instance = useHostAgentInstance(instanceId);
  if (!instanceId) {
    return (
      <>
        <CursorProviderSettings
          agentKind={props.agentKind}
          statuses={props.statuses}
          wslDistros={props.wslDistros}
        />
        <AgentProfileList profiles={grokProfileSupport} onOpenProfile={props.onOpenProfile} />
      </>
    );
  }
  if (instance?.driver !== "grok") return null;
  const sdk = props.statuses?.[0]?.runtimeVariants?.sdk;
  const base = props.hostStatuses?.find((status) => status.kind === grokProfileSupport.driver);
  const packageStatus = cursorRuntimeInstallState(base).sdkInstalled
    ? base
    : (props.statuses[0] ?? base);
  const accountEmail = sdk?.providerMetadata?.authenticatedAs?.trim();
  const authDescription = !instance.environment?.CURSOR_API_KEY?.value
    ? t`Optional SDK API key`
    : sdk?.authState === "authenticated"
      ? accountEmail
        ? `${t`Authenticated`} · ${accountEmail}`
        : t`Authenticated`
      : sdk?.authState === "missing"
        ? t`API key required`
        : t`Authentication unavailable`;
  return (
    <GrokProfileIdentity
      key={instanceId}
      agentKind={props.agentKind}
      profileInstanceId={instanceId}
      sdkPackageStatus={packageStatus}
      refreshPackageStatus={refreshPackageStatus}
      authDescription={authDescription}
      refreshStatus={() =>
        settingsHost.rediscoverAgents(props.wslDistros, {
          agentKinds: [props.agentKind],
        })
      }
    />
  );
}
