import { useState } from "react";
import { Button, Tooltip, toast } from "@heroui/react";
import { RefreshCw } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { PixelLoader } from "@/renderer/components/common";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { resetAcpRegistryListingCache } from "@/renderer/components/providers/useCombinedProviderRuntimeUpdates";
import {
  agentManagementHostForMachine,
  hostScopedKey,
} from "@/renderer/components/providers/settings/agentManagementHost";
import { useHostAgentStatusPools } from "@/renderer/hooks/useHostAgentStatuses";
import { useSelectedMachine } from "@/renderer/state/machines";
import { useAgentStatusesStore } from "@/renderer/state/agentStatusesStore";
import {
  refreshAgentDiscovery,
  refreshRemoteAgentDiscovery,
  useRemoteAgentRefreshes,
} from "@/renderer/actions/agentDiscoveryActions";
import { AgentsHeader } from "./AgentsHeader";
import { getMachineInstalledAgents } from "./machineScope/useMachineProviders";
import { RemoteMachineNotice } from "./machineScope/MachineScopeRows";
import { ModelOrderSection, ProviderOrderLockRow } from "./ModelOrderSection";
import { ModelVisibilitySection } from "./ModelVisibilitySection";
import { AgentProfileAddButton } from "./AgentProfileAddButton";

export function AgentsGeneralSettings(props: {
  onOpenAgentSettings: (kind: string) => void;
  onOpenRegistry?: () => void;
}) {
  const { t } = useLingui();
  const machine = useSelectedMachine();
  const host = agentManagementHostForMachine(machine);
  const pools = useHostAgentStatusPools(host.connectionKey);
  const installedCount = getMachineInstalledAgents(pools, machine).length;
  const discoveryScanning = useAgentStatusesStore((s) => s.discoveryScanning);
  const refreshKey = hostScopedKey(host.key, machine.id);
  const remoteRefreshing = useRemoteAgentRefreshes((s) => s.has(refreshKey));
  const isRefreshing = host.isRemote ? remoteRefreshing : discoveryScanning;
  const [refreshToken, setRefreshToken] = useState(0);

  const refreshAgents = async () => {
    if (isRefreshing || machine.status !== "online") return;
    resetAcpRegistryListingCache();
    setRefreshToken((current) => current + 1);
    try {
      const wslDistros = machine.ref.env.kind === "wsl" ? [machine.ref.env.distro] : [];
      if (host.isRemote) {
        await refreshRemoteAgentDiscovery(refreshKey, machine.label, () =>
          host.rediscoverAgents(wslDistros),
        );
      } else await refreshAgentDiscovery(wslDistros, { background: true });
    } catch (error) {
      toast.danger(error instanceof Error ? error.message : t`Unable to refresh ${machine.label}.`);
    }
  };

  return (
    <div className="settings-page mx-auto min-h-full max-w-[720px]">
      <AgentsHeader
        activeTab="installed"
        installedCount={installedCount}
        onSelectTab={(tab) => {
          if (tab === "registry") props.onOpenRegistry?.();
        }}
        {...(host.isRemote ? { description: <RemoteMachineNotice machine={machine} /> } : {})}
        actions={
          <>
            <AgentProfileAddButton
              machine={machine}
              onOpenAgentSettings={props.onOpenAgentSettings}
            />
            <Tooltip>
              <Tooltip.Trigger role="none" tabIndex={-1}>
                <Button
                  isIconOnly
                  size="sm"
                  variant="ghost"
                  aria-label={t`Refresh detected agents`}
                  isPending={isRefreshing}
                  isDisabled={isRefreshing || machine.status !== "online"}
                  onPress={() => void refreshAgents()}
                >
                  {isRefreshing ? <PixelLoader size="xs" /> : <RefreshCw className="size-4" />}
                </Button>
              </Tooltip.Trigger>
              <Tooltip.Content>
                <Trans>Refresh detected agents</Trans>
              </Tooltip.Content>
            </Tooltip>
          </>
        }
      />

      <div className="settings-page__content space-y-5">
        {installedCount === 0 ? (
          <ContentSurface className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {isRefreshing ? (
                  <Trans>Detecting agents…</Trans>
                ) : (
                  <Trans>No agents installed on this machine.</Trans>
                )}
              </p>
              {!isRefreshing && machine.status === "online" ? (
                <p className="text-xs text-muted">
                  <Trans>Install a native provider or ACP agent from the registry.</Trans>
                </p>
              ) : null}
            </div>
            {!isRefreshing && machine.status === "online" && props.onOpenRegistry ? (
              <Button size="sm" variant="tertiary" onPress={props.onOpenRegistry}>
                <Trans>Browse Registry</Trans>
              </Button>
            ) : null}
          </ContentSurface>
        ) : (
          <>
            <ContentSurface variant="group" className="overflow-hidden empty:hidden">
              <ModelVisibilitySection />
              <ProviderOrderLockRow />
            </ContentSurface>

            <ModelOrderSection
              onOpenAgentSettings={props.onOpenAgentSettings}
              refreshToken={refreshToken}
            />
          </>
        )}
      </div>
    </div>
  );
}
