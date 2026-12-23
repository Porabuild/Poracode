import { GROK_AGENT_KIND } from "@/shared/agents/grok/runtimeSelection";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { useLingui } from "@lingui/react/macro";
import { agentProfileKind, type AgentStatus } from "@/shared/contracts";
import { CursorSdkRuntimeSetup } from "../../../views/SettingsOverlay/parts/CursorSdkRuntimeSetup";
import { cursorRuntimeInstallState } from "../../../views/SettingsOverlay/parts/cursorRuntimeInstall";
import { useAgentSettingsHost, useHostAgentInstances } from "./AgentSettingsHostContext";

export function useRefreshSdkPackage(agentKind: string, wslDistros: string[]) {
  const settingsHost = useAgentSettingsHost();
  const agentInstances = useHostAgentInstances();
  const profileKinds = Object.values(agentInstances)
    .filter(
      (instance) =>
        instance.driver === GROK_AGENT_KIND &&
        instance.enabled !== false &&
        !!instance.environment?.CURSOR_API_KEY?.value,
    )
    .map((instance) => agentProfileKind(instance.driver, instance.id));
  return () =>
    settingsHost.rediscoverAgents(wslDistros, {
      agentKinds: [...new Set([GROK_AGENT_KIND, ...profileKinds, agentKind])],
    });
}

export function CursorProviderSettings(props: {
  agentKind: string;
  statuses?: readonly AgentStatus[] | undefined;
  wslDistros: string[];
}) {
  const { t } = useLingui();
  const { agentKind, statuses, wslDistros } = props;
  const settingsHost = useAgentSettingsHost();
  const refreshPackageStatus = useRefreshSdkPackage(agentKind, wslDistros);
  const status =
    statuses?.find((candidate) => cursorRuntimeInstallState(candidate).sdkInstalled) ??
    statuses?.[0];
  const installed = cursorRuntimeInstallState(status).sdkInstalled;
  const sdk = status?.runtimeVariants?.sdk;
  const authState = sdk?.authState ?? (installed ? status?.authState : undefined);
  const accountEmail = (
    sdk ? sdk.providerMetadata : status?.providerMetadata
  )?.authenticatedAs?.trim();
  const authDescription =
    authState === "authenticated"
      ? accountEmail
        ? `${t`Authenticated`} · ${accountEmail}`
        : t`Authenticated`
      : authState === "missing"
        ? t`API key required`
        : t`Authentication unavailable`;
  const capabilities = sdk?.capabilities ?? (installed ? status?.capabilities : undefined);
  const modes = capabilities?.modes.map((mode) =>
    mode === "agent" ? t`Work` : mode === "plan" ? t`Plan` : t`Autopilot`,
  );
  const models = capabilities?.models.length;
  const refreshStatus = () =>
    settingsHost.rediscoverAgents(wslDistros, { agentKinds: [agentKind] });

  return (
    <div className="border-t border-border/10 pt-3">
      <ContentSurface>
        <div className="px-3 py-2">
          <p className="text-sm font-medium text-foreground">{t`SDK`}</p>
          <a
            href="https://docs.grok.com/build/agents-window/sdk/typescript"
            target="_blank"
            rel="noreferrer"
            className="text-xs text-accent"
          >{t`Documentation`}</a>
          <p className="mt-1 text-xs text-muted">
            {installed ? `${t`Installed`} · ${authDescription}` : t`Not installed`}
          </p>
          {models ? (
            <p className="mt-0.5 text-[11px] text-muted/80">
              {t`${models} models`}
              {modes?.length ? ` · ${t`Modes`}: ${modes.join(", ")}` : ""}
            </p>
          ) : null}
        </div>
        <div className="space-y-1.5 border-t border-border/10 px-3 py-2">
          <CursorSdkRuntimeSetup
            agentKind={agentKind}
            status={status}
            authDescription={authDescription}
            refreshStatus={refreshStatus}
            refreshPackageStatus={refreshPackageStatus}
          />
        </div>
      </ContentSurface>
    </div>
  );
}
