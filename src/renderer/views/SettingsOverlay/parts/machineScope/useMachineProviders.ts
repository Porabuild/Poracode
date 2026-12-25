import { isAgentProfileKind, type AgentStatus } from "@/shared/contracts";
import { agentStatusNeedsAuthAttention } from "@/shared/agentSelection";
import { getSettingsInstalledAgents } from "@/shared/agentStatus";
import { localMachineKey } from "@/shared/machines";
import { effectiveProviderOrder } from "@/shared/machineSettings";
import {
  getProviderManifest,
  getProviderModelPickerRank,
  isRetiredPickerKind,
  providerProfileDisplayName,
} from "@/renderer/components/providers/providerManifest";
import { i18n } from "@/renderer/i18n/i18n";
import { agentManagementHostForMachine } from "@/renderer/components/providers/settings/agentManagementHost";
import { useRemoteHostCanWrite } from "@/renderer/components/providers/settings/AgentSettingsHostContext";
import {
  useHostAgentStatusPools,
  type HostAgentStatusPools,
} from "@/renderer/hooks/useHostAgentStatuses";
import {
  machineIdForStatus,
  useSelectedMachine,
  type MachineDescriptor,
} from "@/renderer/state/machines";
import { useHostSetting, usePairedHostSettings } from "@/renderer/state/pairedHostSettings";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";

/**
 * Installed settings-visible agents scoped to `machine`'s environment, shared by
 * the Agents header count, model visibility, Installed provider list, and switcher.
 */
export function getMachineInstalledAgents(
  pools: Pick<HostAgentStatusPools, "windows" | "wsl">,
  machine: MachineDescriptor,
): AgentStatus[] {
  const machineEnvId = localMachineKey(machine.ref.env);
  return getSettingsInstalledAgents(
    pools.windows.filter((status) => machineIdForStatus(status) === machineEnvId),
    pools.wsl.filter((status) => machineIdForStatus(status) === machineEnvId),
  ).filter((status) => !isRetiredPickerKind(status.kind));
}

/** Settings agent kinds needing auth attention scoped to `machine`'s environment. */
export function getMachineAttentionKinds(
  pools: Pick<HostAgentStatusPools, "windows" | "wsl">,
  machine: MachineDescriptor,
): Set<string> {
  const machineEnvId = localMachineKey(machine.ref.env);
  return new Set(
    [...pools.windows, ...pools.wsl]
      .filter(
        (status) =>
          machineIdForStatus(status) === machineEnvId && agentStatusNeedsAuthAttention(status),
      )
      .map((status) => status.kind),
  );
}

export function resolveDisplayedKinds(
  installed: readonly AgentStatus[],
  providerOrder: readonly string[],
): string[] {
  const installedKinds = installed.map((a) => a.kind);
  const installedSet = new Set(installedKinds);
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const kind of providerOrder) {
    if (installedSet.has(kind) && !seen.has(kind)) {
      ordered.push(kind);
      seen.add(kind);
    }
  }
  const missingKinds = installedKinds
    .filter((kind) => !seen.has(kind))
    .toSorted(
      (left, right) => getProviderModelPickerRank(left) - getProviderModelPickerRank(right),
    );
  for (const kind of missingKinds) {
    if (!seen.has(kind)) {
      ordered.push(kind);
      seen.add(kind);
    }
  }
  return ordered;
}

export function matchesProviderQuery(agent: AgentStatus, normalizedQuery: string): boolean {
  return (
    normalizedQuery === "" ||
    agent.label.toLowerCase().includes(normalizedQuery) ||
    agent.kind.toLowerCase().includes(normalizedQuery)
  );
}

export function useMachineOrderedProviders() {
  const selectedMachine = useSelectedMachine();
  const agentHost = agentManagementHostForMachine(selectedMachine);
  const pools = useHostAgentStatusPools(agentHost.connectionKey);
  const disabledAgents = useHostSetting(agentHost.connectionKey, "disabledAgents") ?? [];
  const disabledSet = new Set(disabledAgents);

  const providerOrder = useSharedSettings((s) => s.providerOrder);
  const machineScopeModes = useSharedSettings((s) => s.machineScopeModes);
  const machineSettings = useSharedSettings((s) => s.machineSettings);
  const setProviderOrder = useSharedSettings((s) => s.setProviderOrder);
  const setMachineProviderOrder = useSharedSettings((s) => s.setMachineProviderOrder);

  const canWrite = useRemoteHostCanWrite(agentHost.connectionKey);
  const remoteHostSettings = usePairedHostSettings(agentHost.connectionKey);
  const canToggleDisabled =
    selectedMachine.status === "online" &&
    canWrite &&
    (!agentHost.isRemote || remoteHostSettings?.settings !== undefined);

  const orderLocked = machineScopeModes.providerOrder === "synced";
  const activeOrder = effectiveProviderOrder(
    { machineScopeModes, machineSettings, providerOrder },
    selectedMachine.id,
  );
  const installedAgents = getMachineInstalledAgents(pools, selectedMachine).map((agent) => {
    if (!isAgentProfileKind(agent.kind)) return agent;
    const manifest = getProviderManifest(agent.kind);
    if (!manifest) return agent;
    const provider = i18n._(manifest.label);
    if (agent.label.startsWith(`${provider} `)) return agent;
    return {
      ...agent,
      label: `${provider} ${providerProfileDisplayName(agent.label, agent.kind)}`,
    };
  });
  const byKind = new Map(installedAgents.map((agent) => [agent.kind, agent]));
  const orderedAgents = resolveDisplayedKinds(installedAgents, activeOrder)
    .map((kind) => byKind.get(kind))
    .filter((agent): agent is AgentStatus => agent !== undefined);
  const activeAgents = orderedAgents.filter((agent) => !disabledSet.has(agent.kind));
  const disabledOrderedAgents = orderedAgents.filter((agent) => disabledSet.has(agent.kind));
  const attentionKinds = getMachineAttentionKinds(pools, selectedMachine);

  return {
    selectedMachine,
    agentHost,
    pools,
    installedAgents,
    byKind,
    orderedAgents,
    activeAgents,
    disabledAgents: disabledOrderedAgents,
    attentionKinds,
    orderLocked,
    providerOrder,
    machineSettings,
    setProviderOrder,
    setMachineProviderOrder,
    canToggleDisabled,
  };
}
