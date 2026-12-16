import { useEffect, useState } from "react";
import { toast } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import {
  extractAcpGenericInstanceId,
  isAgentProfileKind,
  type AgentStatus,
} from "@/shared/contracts";
import { isNewerVersion } from "@/shared/agents/updateResolver";
import { localMachineKey } from "@/shared/machines";
import { localizeCatalogMessage } from "@/shared/messages";
import { isWindows } from "@/renderer/bridge";
import {
  loadAcpRegistryListing,
  useCombinedProviderRuntimeUpdates,
  type CombinedProviderRuntimeUpdateEntry,
} from "@/renderer/components/providers/useCombinedProviderRuntimeUpdates";
import { getCombinedRuntimeUpdates } from "@/renderer/components/providers/providerComposer";
import { useHostAgentStatusPools } from "@/renderer/hooks/useHostAgentStatuses";
import { useAppStore } from "@/renderer/state/appStore";
import { machineIdForStatus, type MachineDescriptor } from "@/renderer/state/machines";
import {
  currentWslDistros,
  envLabelForStatus,
  findProjectForMachine,
  findStatusForTarget,
  scopeEnvForStatus,
  statusUpdateScope,
} from "@/renderer/utils/acpRegistryAuth";
import {
  agentManagementHostForMachine,
  hostScopedKey,
  useHostRegistryInstalledAgents,
} from "./agentManagementHost";
import {
  useProviderUpdateQueue,
  type ActiveProviderUpdatePhase,
  type ProviderUpdateAllProgress,
  type ProviderUpdatePhase,
  type ProviderUpdateTarget,
} from "./useProviderUpdateQueue";

export type { ProviderUpdateAllProgress, ProviderUpdatePhase } from "./useProviderUpdateQueue";

export interface ProviderEnvironmentVersion {
  /** Environment name, e.g. `Windows` or `WSL (Ubuntu)`. */
  label: string;
  version: string | undefined;
}

export interface ProviderUpdateEntry {
  /** Newest version detected across the provider's environments. */
  installedVersion: string | undefined;
  /**
   * Per-environment versions, native first — only populated when the provider
   * is installed in several environments that disagree on the version, so the
   * common single-environment case stays a bare version string.
   */
  environments: readonly ProviderEnvironmentVersion[];
  /** Binary/registry target, or a combined-runtime update's single target version. */
  targetVersion: string | undefined;
  /** Independently versioned runtimes, each compared with its own upstream. */
  runtimeUpdate?: CombinedProviderRuntimeUpdateEntry;
  /** Current bulk/manual update phase; `undefined` when no update is pending. */
  updatePhase: ProviderUpdatePhase | undefined;
}

export interface ProviderUpdatesModel {
  entryFor: (kind: string) => ProviderUpdateEntry;
  /** Kinds with an available update, in the order they were passed in. */
  outdatedKinds: readonly string[];
  /** True while upstream version checks for the selected environment are in flight. */
  isChecking: boolean;
  isUpdatingAll: boolean;
  updateAllProgress: ProviderUpdateAllProgress | undefined;
  updateKind: (kind: string) => void;
  updateAll: () => void;
}

const EMPTY_ENTRY: ProviderUpdateEntry = {
  installedVersion: undefined,
  environments: [],
  targetVersion: undefined,
  updatePhase: undefined,
};

function newerOf(left: string | undefined, right: string | undefined): string | undefined {
  if (!left) return right;
  if (!right) return left;
  return isNewerVersion(right, left) ? right : left;
}

function combinedRuntimeTargetVersion(
  entry: CombinedProviderRuntimeUpdateEntry,
): string | undefined {
  const targets = new Set(
    entry.runtimes.flatMap((runtime) =>
      runtime.updateAvailable && runtime.latestVersion ? [runtime.latestVersion] : [],
    ),
  );
  return targets.size === 1 ? [...targets][0] : undefined;
}

function splitKinds(kindsKey: string): string[] {
  return kindsKey ? kindsKey.split("\0") : [];
}

function hasCombinedRuntimes(kind: string): boolean {
  return getCombinedRuntimeUpdates(kind, "provider-list") !== undefined;
}

function isBinaryProbeKind(kind: string): boolean {
  return (
    !isAgentProfileKind(kind) &&
    extractAcpGenericInstanceId(kind) === undefined &&
    !hasCombinedRuntimes(kind)
  );
}

/**
 * Version and update state for a list of provider kinds, so the agents list can
 * offer per-provider and "update all" upgrades in one place instead of one
 * settings page per provider.
 *
 * Both update channels of the per-agent settings page are covered: ACP registry
 * instances update through the registry, combined runtimes use their registered
 * channels, and other providers update their binary in the selected environment.
 */
export function useProviderUpdates(
  agents: readonly AgentStatus[],
  /** The machine whose providers the list shows; updates run on that machine's host. */
  machine: MachineDescriptor,
  options?: {
    /** Incrementing triggers a fresh upstream check across all update channels. */
    refreshToken?: number;
  },
): ProviderUpdatesModel {
  const { t } = useLingui();
  const refreshToken = options?.refreshToken ?? 0;
  const host = agentManagementHostForMachine(machine);
  const pools = useHostAgentStatusPools(host.connectionKey);
  const machineEnvId = localMachineKey(machine.ref.env);
  const queueScopeKey = hostScopedKey(host.key, machineEnvId);
  const isMachineOnline = machine.status === "online";
  const registryInstalled = useHostRegistryInstalledAgents(host);
  const combinedUpdates = useCombinedProviderRuntimeUpdates(agents, {}, host, {
    probeRefreshToken: refreshToken,
    probeEnabled: isMachineOnline,
    trackChecking: true,
    resolveProject: (status) =>
      findProjectForMachine(
        host.connectionKey
          ? {
              ...machine,
              ref: { host: "remote", desktopId: host.connectionKey, env: machine.ref.env },
            }
          : machine,
        useAppStore.getState().projects,
        status.envKind === "windows" || (status.envKind === undefined && isWindows()),
        [status],
        { allowHomeWithoutProject: true },
      ),
  });
  const wslDistro = machine.ref.env.kind === "wsl" ? machine.ref.env.distro : undefined;
  const [latestByTarget, setLatestByTarget] = useState<
    Readonly<Record<string, string | undefined>>
  >({});
  const [registryLatestById, setRegistryLatestById] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const [settledProbes, setSettledProbes] = useState<{
    scope: string;
    ids: Readonly<Record<string, true>>;
  }>(() => ({ scope: "", ids: {} }));
  const queue = useProviderUpdateQueue(
    runUpdate,
    (error, { agent }) => {
      toast.danger(error instanceof Error ? error.message : t`Unable to update ${agent.label}.`);
    },
    queueScopeKey,
  );

  const kinds = agents.map((agent) => agent.kind);
  const probeKindsKey = kinds.filter(isBinaryProbeKind).toSorted().join("\0");
  const probeKinds = splitKinds(probeKindsKey);
  const hasRegistryKinds = kinds.some((kind) => extractAcpGenericInstanceId(kind) !== undefined);
  const probeScope = hostScopedKey(host.key, `${machineEnvId}\0${refreshToken}`);
  const isChecking =
    isMachineOnline &&
    (probeKinds.some(
      (kind) => settledProbes.scope !== probeScope || !settledProbes.ids[`b:${kind}`],
    ) ||
      (hasRegistryKinds && (settledProbes.scope !== probeScope || !settledProbes.ids.r)) ||
      combinedUpdates.isChecking);

  // One upstream probe per selected binary installation. The supervisor caches latest
  // versions for 30 minutes, so reopening the page does not re-hit registries.
  useEffect(() => {
    if (!isMachineOnline) return;
    const targetKinds = splitKinds(probeKindsKey);
    if (targetKinds.length === 0) return;
    let cancelled = false;
    const targetScope = hostScopedKey(host.key, `${machineEnvId}\0${refreshToken}`);
    for (const kind of targetKinds) {
      const cacheKey = hostScopedKey(host.key, JSON.stringify([kind, machineEnvId]));
      const probeId = `b:${kind}`;
      host
        .getLatestAgentVersion({ agentKind: kind, ...(wslDistro ? { wslDistro } : {}) })
        .then((result) => {
          const version = result.version;
          if (cancelled) return;
          setLatestByTarget((current) =>
            current[cacheKey] === version ? current : { ...current, [cacheKey]: version },
          );
        })
        .catch((error) => {
          console.warn(
            `[useProviderUpdates] getLatestAgentVersion(${kind}) failed:`,
            error instanceof Error ? error.message : error,
          );
        })
        .finally(() => {
          if (cancelled) return;
          setSettledProbes((current) => {
            const ids = current.scope === targetScope ? current.ids : {};
            if (ids[probeId]) return current;
            return { scope: targetScope, ids: { ...ids, [probeId]: true } };
          });
        });
    }
    return () => {
      cancelled = true;
    };
  }, [probeKindsKey, host, machineEnvId, wslDistro, refreshToken, isMachineOnline]);

  useEffect(() => {
    if (!isMachineOnline || !hasRegistryKinds) return;
    let cancelled = false;
    const targetScope = hostScopedKey(host.key, `${machineEnvId}\0${refreshToken}`);
    loadAcpRegistryListing(host)
      .then((result) => {
        if (cancelled) return;
        const hostPrefix = `${host.key}\0`;
        setRegistryLatestById((current) => {
          const next: Record<string, string> = {};
          for (const [key, version] of Object.entries(current)) {
            if (!key.startsWith(hostPrefix)) next[key] = version;
          }
          for (const entry of result.agents) {
            next[hostScopedKey(host.key, entry.id)] = entry.version;
          }
          return next;
        });
      })
      .catch((error) => {
        console.warn(
          "[useProviderUpdates] listAcpRegistry failed:",
          error instanceof Error ? error.message : error,
        );
      })
      .finally(() => {
        if (cancelled) return;
        setSettledProbes((current) => {
          const ids = current.scope === targetScope ? current.ids : {};
          if (ids.r) return current;
          return { scope: targetScope, ids: { ...ids, r: true } };
        });
      });
    return () => {
      cancelled = true;
    };
  }, [hasRegistryKinds, host, machineEnvId, refreshToken, isMachineOnline]);

  const installedStatusesByKind = new Map<string, AgentStatus[]>();
  for (const status of pools.windows) {
    if (status.installed && machineIdForStatus(status) === machineEnvId) {
      const list = installedStatusesByKind.get(status.kind) ?? [];
      list.push(status);
      installedStatusesByKind.set(status.kind, list);
    }
  }
  for (const status of pools.wsl) {
    if (status.installed && machineIdForStatus(status) === machineEnvId) {
      const list = installedStatusesByKind.get(status.kind) ?? [];
      list.push(status);
      installedStatusesByKind.set(status.kind, list);
    }
  }

  function installedStatusesFor(kind: string): AgentStatus[] {
    return installedStatusesByKind.get(kind) ?? [];
  }

  function newestVersionOf(statuses: readonly AgentStatus[]): string | undefined {
    return statuses.reduce<string | undefined>(
      (newest, status) => newerOf(newest, status.version),
      undefined,
    );
  }

  function latestFor(kind: string): string | undefined {
    return latestByTarget[hostScopedKey(host.key, JSON.stringify([kind, machineEnvId]))];
  }

  function outdatedStatusesFor(kind: string): AgentStatus[] {
    const statuses = installedStatusesFor(kind);
    const target = latestFor(kind);
    if (!target) return [];
    return statuses.filter(
      (status) => status.version !== undefined && isNewerVersion(target, status.version),
    );
  }

  /**
   * Per-environment breakdown, native first — empty unless the environments
   * disagree, so a provider that is consistent everywhere renders as one
   * version instead of repeating it per environment.
   */
  function environmentsOf(statuses: readonly AgentStatus[]): ProviderEnvironmentVersion[] {
    if (new Set(statuses.map((status) => status.version)).size < 2) return [];
    const ordered = [
      ...statuses.filter((status) => status.envKind !== "wsl"),
      ...statuses.filter((status) => status.envKind === "wsl"),
    ];
    return ordered.map((status) => ({
      label: envLabelForStatus(status),
      version: status.version,
    }));
  }

  function buildEntry(kind: string): ProviderUpdateEntry {
    const statuses = installedStatusesFor(kind);
    if (statuses.length === 0) return EMPTY_ENTRY;
    const pendingUpdate = queue.pendingUpdates.get(hostScopedKey(host.key, kind));
    const pendingTargetVersion = pendingUpdate?.targetVersion;
    if (hasCombinedRuntimes(kind)) {
      const runtimeUpdate = combinedUpdates.entryFor(statuses[0]!);
      return {
        installedVersion: newestVersionOf(statuses),
        environments: [],
        targetVersion: pendingUpdate
          ? pendingTargetVersion
          : combinedRuntimeTargetVersion(runtimeUpdate),
        runtimeUpdate,
        updatePhase: pendingUpdate?.phase,
      };
    }
    if (isAgentProfileKind(kind)) {
      return {
        installedVersion: newestVersionOf(statuses),
        environments: environmentsOf(statuses),
        targetVersion: undefined,
        updatePhase: undefined,
      };
    }
    const registryId = extractAcpGenericInstanceId(kind);
    if (registryId !== undefined) {
      const installedVersion = registryInstalled[registryId]?.version ?? newestVersionOf(statuses);
      const latest = registryLatestById[hostScopedKey(host.key, registryId)];
      const isOutdated =
        latest !== undefined &&
        installedVersion !== undefined &&
        isNewerVersion(latest, installedVersion);
      return {
        installedVersion,
        // A registry instance is installed once, under the app's own base dir.
        environments: [],
        targetVersion: pendingTargetVersion ?? (isOutdated ? latest : undefined),
        updatePhase: pendingUpdate?.phase,
      };
    }
    const installedVersion = newestVersionOf(statuses);
    const latest = latestFor(kind);
    const hasOutdatedEnv =
      latest !== undefined &&
      statuses.some(
        (status) => status.version !== undefined && isNewerVersion(latest, status.version),
      );
    return {
      installedVersion,
      environments: environmentsOf(statuses),
      targetVersion: pendingTargetVersion ?? (hasOutdatedEnv ? latest : undefined),
      updatePhase: pendingUpdate?.phase,
    };
  }

  function hasUpdate(entry: ProviderUpdateEntry): boolean {
    return entry.targetVersion !== undefined || entry.runtimeUpdate?.updateAvailable === true;
  }

  const entriesByKind = new Map<string, ProviderUpdateEntry>();
  for (const kind of kinds) {
    entriesByKind.set(kind, buildEntry(kind));
  }
  const outdatedKinds = kinds.filter((kind) => hasUpdate(entriesByKind.get(kind) ?? EMPTY_ENTRY));

  function entryFor(kind: string): ProviderUpdateEntry {
    return entriesByKind.get(kind) ?? buildEntry(kind);
  }

  function binaryUpdateError(agent: AgentStatus, output: string | undefined): Error {
    const detail = localizeCatalogMessage(output?.trim() ?? "");
    return new Error(
      detail
        ? t`Unable to update ${agent.label}: ${detail.slice(0, 240)}`
        : t`Unable to update ${agent.label}.`,
    );
  }

  async function runBinaryUpdate(
    agent: AgentStatus,
    targetVersion: string | undefined,
    onPhaseChange: (phase: ActiveProviderUpdatePhase) => void,
  ): Promise<void> {
    // Attempt every outdated environment even when one fails, so a flaky
    // Windows or WSL install never leaves the others silently stale; the
    // first failure is surfaced after the loop.
    let failure: Error | undefined;
    for (const status of outdatedStatusesFor(agent.kind)) {
      const scope = statusUpdateScope(status);
      const env = scopeEnvForStatus(status);
      try {
        onPhaseChange("updating");
        const result = await host.updateAgentBinary({
          agentKind: agent.kind,
          envKind: scope.envKind,
          ...(scope.wslDistro ? { wslDistro: scope.wslDistro } : {}),
        });
        if (!result.ok) {
          throw binaryUpdateError(agent, result.output);
        }
        onPhaseChange("probing");
        const wslDistros =
          env.kind === "wsl"
            ? [...new Set([...currentWslDistros(), env.distro])]
            : currentWslDistros();
        const refreshed = await host.refreshAgentStatuses(wslDistros, {
          agentKinds: [agent.kind],
          envs: [env],
        });
        const detected = findStatusForTarget(refreshed, agent.kind, env);
        // Exit 0 alone does not guarantee the version advanced (e.g. a package
        // manager cache lag or `already installed` warning). Surface the output
        // instead of claiming success when the re-probed binary is still behind.
        if (
          detected &&
          (!detected.installed ||
            (targetVersion !== undefined &&
              detected.version !== undefined &&
              isNewerVersion(targetVersion, detected.version)))
        ) {
          throw binaryUpdateError(agent, result.output);
        }
      } catch (error) {
        failure ??= error instanceof Error ? error : new Error(t`Unable to update ${agent.label}.`);
      }
    }
    if (failure) throw failure;
  }

  async function runUpdate(
    target: ProviderUpdateTarget,
    onPhaseChange: (phase: ActiveProviderUpdatePhase) => void,
  ): Promise<void> {
    const { agent } = target;
    const registryId = extractAcpGenericInstanceId(agent.kind);
    if (hasCombinedRuntimes(agent.kind)) {
      await combinedUpdates.updateStatus(agent, { toast: false });
      toast.success(t`${agent.label} updated.`);
      return;
    }
    if (registryId === undefined) {
      await runBinaryUpdate(agent, target.targetVersion, onPhaseChange);
    } else {
      onPhaseChange("updating");
      const result = await host.updateAcpRegistryAgent({ agentId: registryId });
      host.recordRegistryInstalls(result.installed, [registryId]);
      onPhaseChange("probing");
      await host.refreshAgentStatuses(currentWslDistros(), { agentKinds: [agent.kind] });
    }
    toast.success(t`${agent.label} updated to v${target.targetVersion}.`);
  }

  function updateKind(kind: string): void {
    const agent = agents.find((candidate) => candidate.kind === kind);
    const entry = entryFor(kind);
    if (!agent || !hasUpdate(entry)) return;
    queue.updateKind({ agent, targetVersion: entry.targetVersion, hostKey: host.key });
  }

  function updateAll(): void {
    queue.updateAll(
      agents.flatMap((agent) => {
        const entry = entryFor(agent.kind);
        return hasUpdate(entry)
          ? [{ agent, targetVersion: entry.targetVersion, hostKey: host.key }]
          : [];
      }),
    );
  }

  return {
    entryFor,
    outdatedKinds,
    isChecking,
    isUpdatingAll: queue.isUpdatingAll,
    updateAllProgress: queue.updateAllProgress,
    updateKind,
    updateAll,
  };
}
