import { toast } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { useHostAgentStatusPools } from "@/renderer/hooks/useHostAgentStatuses";
import { agentManagementHostForMachine } from "@/renderer/components/providers/settings/agentManagementHost";
import { updateHostHiddenModels } from "@/renderer/components/providers/settings/AgentSettingsHostContext";
import {
  usePairedHostSettings,
  usePairedHostSettingsSelector,
} from "@/renderer/state/pairedHostSettings";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useSelectedMachine } from "@/renderer/state/machines";
import { effectiveProviderOrder } from "@/shared/machineSettings";
import { friendlyError } from "@/shared/messages";
import { getMachineInstalledAgents } from "./machineScope/useMachineProviders";
import { NATIVE_AGENT_REGISTRY_ENTRIES } from "./agentRegistryNative";
import type { NativeAgentRuntimeSlots } from "./nativeAgentRuntimes";
import type { ProviderModelMenuProvider } from "@/renderer/components/common/ProviderModelMenu";
import {
  buildProviderVisibilityCatalog,
  resolveEffectiveHiddenIdsByKey,
  type ProviderVisibilityGroup,
} from "./modelVisibilityCatalog";
import { ProviderModelVisibilityPopover } from "./ProviderModelVisibilityPopover";

const EMPTY_HIDDEN_MODELS: Record<string, string[]> = Object.freeze({});
const EMPTY_PROVIDER_ORDER: readonly string[] = Object.freeze([]);

const RUNTIME_SLOTS_BY_BASE_KIND: ReadonlyMap<string, NativeAgentRuntimeSlots> = new Map(
  NATIVE_AGENT_REGISTRY_ENTRIES.flatMap((entry) =>
    entry.runtimeSlots ? [[entry.id, entry.runtimeSlots] as const] : [],
  ),
);

function ModelVisibilitySectionControl(props: {
  connectionKey: string | undefined;
  isRemote: boolean;
  isOnline: boolean;
  groups: readonly ProviderVisibilityGroup[];
  surfaceProviders: readonly ProviderModelMenuProvider[];
}) {
  const { connectionKey, isRemote, isOnline, groups, surfaceProviders } = props;
  const { t } = useLingui();
  const localHiddenModels = useSharedSettings((s) =>
    isRemote ? EMPTY_HIDDEN_MODELS : s.hiddenModels,
  );
  const remoteEntry = usePairedHostSettings(connectionKey);
  const hiddenModels = isRemote
    ? (remoteEntry?.settings?.hiddenModels ?? EMPTY_HIDDEN_MODELS)
    : localHiddenModels;
  const isReady = isRemote ? isOnline && remoteEntry?.settings !== undefined : isOnline;
  const hiddenIdsByKey = resolveEffectiveHiddenIdsByKey(surfaceProviders, hiddenModels);

  return (
    <ProviderModelVisibilityPopover
      groups={groups}
      hiddenIdsByKey={hiddenIdsByKey}
      isDisabled={!isReady}
      onHiddenIdsChange={(updates) => {
        const pending = updateHostHiddenModels(connectionKey, updates);
        if (pending) {
          void pending.catch((error) => toast.danger(friendlyError(error)));
        }
      }}
      listAriaLabel={t`Visible models`}
      triggerClassName="min-w-[5rem] tabular-nums"
    />
  );
}

export function ModelVisibilitySection() {
  const selectedMachine = useSelectedMachine();
  const agentHost = agentManagementHostForMachine(selectedMachine);
  const connectionKey = agentHost.isRemote ? agentHost.connectionKey : undefined;
  const isRemote = connectionKey !== undefined;
  const pools = useHostAgentStatusPools(agentHost.connectionKey);
  const localOrder = useSharedSettings((s) =>
    isRemote ? EMPTY_PROVIDER_ORDER : effectiveProviderOrder(s, selectedMachine.id),
  );
  const remoteOrder = usePairedHostSettingsSelector(
    connectionKey,
    (entry) => entry?.settings?.providerOrder ?? EMPTY_PROVIDER_ORDER,
  );
  const activeOrder = isRemote ? remoteOrder : localOrder;
  const isOnline = selectedMachine.status === "online";

  const installedAgents = getMachineInstalledAgents(pools, selectedMachine);

  const { groups, surfaceProviders } = buildProviderVisibilityCatalog({
    agents: installedAgents,
    providerOrder: activeOrder,
    runtimeSlotsByBaseKind: RUNTIME_SLOTS_BY_BASE_KIND,
  });

  if (groups.length === 0) return null;

  return (
    <div
      id="agentsGeneral.visibleModels"
      data-settings-anchor="agentsGeneral.visibleModels"
      className="flex scroll-mt-4 items-center justify-between gap-4 px-3.5 py-2.5"
    >
      <div className="min-w-0">
        <p className="text-sm font-medium text-foreground">
          <Trans>Visible models</Trans>
        </p>
        <p className="text-xs text-muted">
          <Trans>Hide models you don&apos;t use from the model picker across every provider.</Trans>
        </p>
      </div>
      <ModelVisibilitySectionControl
        connectionKey={connectionKey}
        isRemote={isRemote}
        isOnline={isOnline}
        groups={groups}
        surfaceProviders={surfaceProviders}
      />
    </div>
  );
}
