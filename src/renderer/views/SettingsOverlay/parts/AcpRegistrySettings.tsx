import { useEffect, useRef, useState } from "react";
import { Button, Tooltip, toast } from "@heroui/react";
import { Input } from "@/renderer/components/common/Input";
import { Trans, useLingui } from "@lingui/react/macro";
import { RefreshCw, Search } from "lucide-react";
import {
  acpGenericKind,
  type AcpRegistryAgent,
  type AgentStatus,
  type AgentStatusesResponse,
  type Project,
  type RefreshAgentScope,
  type RefreshAgentScopeEnv,
} from "@/shared/contracts";
import { localMachineKey } from "@/shared/machines";
import { friendlyError } from "@/shared/messages";
import { isWindows, readBridge } from "@/renderer/bridge";
import { PixelLoader } from "@/renderer/components/common";
import { EmptyState } from "@/renderer/components/common/EmptyState";
import { InlineAlert } from "@/renderer/components/common/InlineAlert";
import { SettingsSection } from "./SettingsForm";
import { getProviderManifest } from "@/renderer/components/providers/providerManifest";
import {
  distrosForAgentHost,
  hostScopedKey,
  useHostRegistryInstalledAgents,
  type AgentManagementHost,
} from "@/renderer/components/providers/settings/agentManagementHost";
import {
  resetAcpRegistryListingCache,
  useCombinedProviderRuntimeUpdates,
} from "@/renderer/components/providers/useCombinedProviderRuntimeUpdates";
import { runAgentLoginCommand } from "@/renderer/actions/agentLoginActions";
import { useHostAgentStatusPools } from "@/renderer/hooks/useHostAgentStatuses";
import { useAgentStatusesStore } from "@/renderer/state/agentStatusesStore";
import { useAppStore } from "@/renderer/state/appStore";
import { machineIdForStatus, type MachineDescriptor } from "@/renderer/state/machines";
import { buildWslProjectDistrosKey, parseWslProjectDistrosKey } from "@/renderer/state/projectKeys";
import {
  agentAuthTarget,
  findProjectForMachine,
  scopeEnvForStatus,
} from "@/renderer/utils/acpRegistryAuth";
import { AcpNativeProviderCard } from "./AcpNativeProviderCard";
import {
  AcpRegistryAgentCard,
  detectedStatusForKinds,
  installedRecordForMachine,
} from "./AcpRegistryAgentCard";
import {
  APP_SUPPORTED_ACP_AGENT_IDS,
  KNOWN_NATIVE_FAMILY_ACP_AGENT_IDS,
  NATIVE_AGENT_REGISTRY_ENTRIES,
  REGISTRY_AGENT_FAMILY_KIND,
  RETIRED_NATIVE_FAMILY_ACP_AGENT_IDS,
} from "./agentRegistryNative";
import type { AcpRegistryListing } from "./useAcpRegistryListing";

const EMPTY_SCOPED_STATUSES: readonly AgentStatus[] = [];

function registrySearchText(agent: AcpRegistryAgent): string {
  return [
    agent.id,
    agent.name,
    agent.description,
    agent.repository,
    agent.website,
    ...(agent.authors ?? []),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function findStatusInResponse(
  response: Pick<AgentStatusesResponse, "windows" | "wsl"> | undefined,
  env: RefreshAgentScopeEnv,
  ...kinds: Array<string | undefined>
): AgentStatus | undefined {
  if (!response) return undefined;
  const kindSet = new Set(kinds.filter((kind): kind is string => typeof kind === "string"));
  const pool =
    env.kind === "wsl"
      ? response.wsl.filter((status) => status.envDistro === env.distro)
      : response.windows;
  return pool.find((status) => kindSet.has(status.kind));
}

export function AcpRegistryRefreshButton(props: {
  isLoading: boolean;
  isMachineOnline: boolean;
  onRefresh: () => void;
}) {
  const { t } = useLingui();
  const { isLoading, isMachineOnline, onRefresh } = props;
  return (
    <Tooltip>
      <Tooltip.Trigger role="none" tabIndex={-1}>
        <Button
          isIconOnly
          size="sm"
          variant="ghost"
          aria-label={t`Refresh registry`}
          isPending={isLoading}
          isDisabled={isLoading || !isMachineOnline}
          onPress={onRefresh}
        >
          {({ isPending }) =>
            isPending ? <PixelLoader size="xs" /> : <RefreshCw className="size-4" />
          }
        </Button>
      </Tooltip.Trigger>
      <Tooltip.Content>
        <Trans>Refresh registry</Trans>
      </Tooltip.Content>
    </Tooltip>
  );
}

export function AcpRegistryPanel(props: {
  machine: MachineDescriptor;
  host: AgentManagementHost;
  listing: AcpRegistryListing;
  active: boolean;
  onOpenAgentSettings?: (kind: string) => void;
}) {
  const { t } = useLingui();
  const { machine: selectedMachine, host: agentHost, listing, active, onOpenAgentSettings } = props;
  const { agents, isLoading, hostError, refreshToken, clearHostError } = listing;

  const isRemoteHost = agentHost.isRemote;
  const isMachineOnline = selectedMachine.status === "online";
  const machinePools = useHostAgentStatusPools(agentHost.connectionKey);
  const machineEnvId = localMachineKey(selectedMachine.ref.env);
  const scopedStatuses =
    selectedMachine.ref.env.kind === "native"
      ? machinePools.windows
      : machinePools.wsl.filter((status) => machineIdForStatus(status) === machineEnvId);

  const settingsInstalled = useHostRegistryInstalledAgents(agentHost);
  const [query, setQuery] = useState("");
  const [errorsByMachine, setErrorsByMachine] = useState<Readonly<Record<string, string>>>({});
  const [pendingAgentKeys, setPendingAgentKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingAuthKeys, setPendingAuthKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [nativeLatestVersions, setNativeLatestVersions] = useState<Record<string, string>>({});
  // Native kinds we've already probed for a latest version, so the fetch effect
  // never re-requests the same kind across re-renders. A failed probe is removed
  // again so a later pass can retry.
  const requestedLatestVersionsRef = useRef<Set<string>>(new Set());

  const [prevRefreshToken, setPrevRefreshToken] = useState(refreshToken);
  if (prevRefreshToken !== refreshToken) {
    setPrevRefreshToken(refreshToken);
    if (Object.keys(errorsByMachine).length > 0) {
      setErrorsByMachine({});
    }
  }

  const combinedRuntimeUpdates = useCombinedProviderRuntimeUpdates(
    active && isMachineOnline ? scopedStatuses : EMPTY_SCOPED_STATUSES,
    Object.fromEntries(agents.map((agent) => [agent.id, agent.version])),
    agentHost,
  );
  const projects = useAppStore((state) => state.projects);
  const wslProjectDistrosKey = buildWslProjectDistrosKey(projects);
  const projectWslDistros = parseWslProjectDistrosKey(wslProjectDistrosKey);
  const wslDistros =
    selectedMachine.ref.host === "local" &&
    selectedMachine.wslDistro !== undefined &&
    !projectWslDistros.includes(selectedMachine.wslDistro)
      ? [...projectWslDistros, selectedMachine.wslDistro]
      : projectWslDistros;
  const wslDistrosKey = wslDistros.join("\0");
  const isWindowsPlatform = isWindows();

  const error = errorsByMachine[selectedMachine.id] ?? hostError;

  const clearMachineError = (machineId = selectedMachine.id, hostKey = agentHost.key) => {
    setErrorsByMachine((prev) => {
      if (!(machineId in prev)) return prev;
      const next = { ...prev };
      delete next[machineId];
      return next;
    });
    clearHostError(hostKey);
  };

  const setMachineError = (message: string, machineId = selectedMachine.id) => {
    setErrorsByMachine((prev) => ({ ...prev, [machineId]: message }));
  };

  const markPendingAgent = (key: string, pending: boolean) => {
    setPendingAgentKeys((current) => {
      const next = new Set(current);
      if (pending) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const markPendingAuth = (key: string, pending: boolean) => {
    setPendingAuthKeys((current) => {
      const next = new Set(current);
      if (pending) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const distrosForHost = (targetHost: typeof agentHost, env: RefreshAgentScopeEnv) =>
    distrosForAgentHost(targetHost, env, wslDistros);

  const requestStatusRefresh = (requestOptions?: {
    reset?: boolean;
    scope?: RefreshAgentScope;
    host?: typeof agentHost;
    distros?: string[];
    rediscover?: boolean;
  }) => {
    const targetHost = requestOptions?.host ?? agentHost;
    const targetDistros = requestOptions?.distros ?? wslDistros;
    if (
      !targetHost.isRemote &&
      requestOptions?.reset !== false &&
      !useAgentStatusesStore.getState().inFirstLaunchDiscovery
    ) {
      useAgentStatusesStore.getState().resetDiscoveredAgents();
    }
    return requestOptions?.rediscover
      ? targetHost.rediscoverAgents(targetDistros, requestOptions?.scope)
      : targetHost.refreshAgentStatuses(targetDistros, requestOptions?.scope);
  };

  const refreshStatuses = (refreshOptions?: {
    reset?: boolean;
    scope?: RefreshAgentScope;
    host?: typeof agentHost;
    distros?: string[];
    rediscover?: boolean;
  }) => requestStatusRefresh(refreshOptions).catch(() => undefined);

  useEffect(() => {
    if (!active || isRemoteHost) return;
    const distros = parseWslProjectDistrosKey(wslDistrosKey);
    void readBridge()
      .getAgentStatuses(distros)
      .catch(() => undefined);
  }, [active, isRemoteHost, wslDistrosKey]);

  const installedById = new Map(Object.entries(settingsInstalled));
  const detectedInstalledByKind = new Map<string, AgentStatus[]>();
  for (const status of scopedStatuses) {
    if (!status.installed) continue;
    const existing = detectedInstalledByKind.get(status.kind);
    if (existing) {
      existing.push(status);
    } else {
      detectedInstalledByKind.set(status.kind, [status]);
    }
  }

  // Native agents not detected on the selected machine. Only these cards fall
  // back to the npm "latest" label (installed agents show their detected
  // version), so they are the only kinds worth a registry version probe.
  const statusesLoaded = machinePools.windows.length > 0 || machinePools.wsl.length > 0;
  const selectedEnv = selectedMachine.ref.env;
  const wslDistro = selectedEnv.kind === "wsl" ? selectedEnv.distro : undefined;
  // Joined into a stable primitive so it can key the effect below without a
  // useMemo (React Compiler) and without re-running every render on a fresh
  // array identity.
  const notInstalledNativeKey = NATIVE_AGENT_REGISTRY_ENTRIES.map((entry) => entry.id)
    .filter((id) => !detectedInstalledByKind.has(id))
    .join(",");

  // Probe npm for the latest version of each not-installed native agent so its
  // card can show the version an Install would fetch. Held until the registry
  // list and agent statuses have loaded (so the not-installed set is accurate
  // and the probes don't compete with the initial load), then fired
  // concurrently — the small not-installed set resolves without one slow probe
  // blocking the rest. Results are cached supervisor-side.
  useEffect(() => {
    if (!active || isLoading || !statusesLoaded || !isMachineOnline) return;
    const host = agentHost;
    const requested = requestedLatestVersionsRef.current;
    for (const id of notInstalledNativeKey ? notInstalledNativeKey.split(",") : []) {
      const scopedKey = hostScopedKey(host.key, JSON.stringify([id, wslDistro]));
      if (requested.has(scopedKey)) continue;
      requested.add(scopedKey);
      host
        .getLatestAgentVersion({
          agentKind: id,
          ...(wslDistro ? { wslDistro } : {}),
        })
        .then((result) => {
          if (!result.version) return;
          const version = result.version;
          setNativeLatestVersions((prev) => ({
            ...prev,
            [scopedKey]: version,
          }));
        })
        .catch((fetchError) => {
          requested.delete(scopedKey);
          console.warn(
            `[AcpRegistrySettings] getLatestAgentVersion(${id}) failed:`,
            fetchError instanceof Error ? fetchError.message : fetchError,
          );
        });
    }
  }, [
    active,
    agentHost,
    isLoading,
    isMachineOnline,
    statusesLoaded,
    notInstalledNativeKey,
    wslDistro,
  ]);

  const normalizedQuery = query.trim().toLowerCase();
  const machineProject = findProjectForMachine(
    selectedMachine,
    projects,
    isWindowsPlatform,
    scopedStatuses,
  );
  const visibleNativeAgents = NATIVE_AGENT_REGISTRY_ENTRIES.filter((agent) => {
    if (!normalizedQuery) return true;
    const manifestLabel = getProviderManifest(agent.id)?.label;
    return [agent.id, manifestLabel ? t(manifestLabel) : agent.id, t(agent.description)]
      .join(" ")
      .toLowerCase()
      .includes(normalizedQuery);
  });
  const installedAgents: AcpRegistryAgent[] = [];
  const availableAgents: AcpRegistryAgent[] = [];

  function hasDetectedInstalledKind(kind: string): boolean {
    return (detectedInstalledByKind.get(kind)?.length ?? 0) > 0;
  }

  for (const agent of agents) {
    if (RETIRED_NATIVE_FAMILY_ACP_AGENT_IDS.has(agent.id)) continue;
    if (normalizedQuery && !registrySearchText(agent).includes(normalizedQuery)) continue;
    const scopedRegistryStatus = detectedStatusForKinds(
      detectedInstalledByKind,
      acpGenericKind(agent.id),
    );
    const installedRecord = installedRecordForMachine(
      installedById.get(agent.id),
      selectedMachine,
      scopedRegistryStatus,
    );
    const registryInstalled =
      installedRecord !== undefined || (isRemoteHost && scopedRegistryStatus !== undefined);
    // A registry artifact a built-in provider adopted as one of its runtimes is
    // owned by that provider card. Generic installs of the same id predate the
    // adoption and must stay listed so they remain updatable and removable.
    if (
      APP_SUPPORTED_ACP_AGENT_IDS.has(agent.id) &&
      (!registryInstalled || installedRecord?.installKind === "first-class")
    ) {
      continue;
    }
    const familyKind = REGISTRY_AGENT_FAMILY_KIND[agent.id];
    const localInstalled = familyKind ? hasDetectedInstalledKind(familyKind) : false;
    if (KNOWN_NATIVE_FAMILY_ACP_AGENT_IDS.has(agent.id) && !registryInstalled) {
      continue;
    }
    if (registryInstalled || localInstalled) {
      installedAgents.push(agent);
    } else {
      availableAgents.push(agent);
    }
  }

  const installAgent = (agent: AcpRegistryAgent) => {
    if (!isMachineOnline) return;
    const agentId = agent.id;
    const targetMachine = selectedMachine;
    const targetHost = agentHost;
    const actionKey = `${targetMachine.id}\0${agentId}`;
    const targetEnv = targetMachine.ref.env;
    markPendingAgent(actionKey, true);
    clearMachineError(targetMachine.id);
    targetHost
      .installAcpRegistryAgent({
        agentId,
        ...(targetEnv.kind === "wsl" ? { target: targetEnv } : {}),
      })
      .then(async (result) => {
        const adapterKind = acpGenericKind(agentId);
        const response = await refreshStatuses({
          reset: false,
          host: targetHost,
          distros: distrosForHost(targetHost, targetEnv),
          scope: { agentKinds: [adapterKind], envs: [targetEnv] },
        });
        targetHost.recordRegistryInstalls(result.installed);
        const status = findStatusInResponse(
          response,
          targetEnv,
          adapterKind,
          REGISTRY_AGENT_FAMILY_KIND[agentId],
        );
        if (status?.authState === "missing") {
          toast.warning(t`${agent.name} needs authentication.`, {
            actionProps: {
              children: t`Open settings`,
              onPress: () => onOpenAgentSettings?.(adapterKind),
            },
          });
        }
      })
      .catch((err: unknown) => {
        setMachineError(err instanceof Error ? err.message : String(err), targetMachine.id);
      })
      .finally(() => markPendingAgent(actionKey, false));
  };

  const removeAgent = (agentId: string) => {
    if (!isMachineOnline) return;
    const targetMachine = selectedMachine;
    const targetHost = agentHost;
    const targetEnv = targetMachine.ref.env;
    const actionKey = `${targetMachine.id}\0${agentId}`;
    markPendingAgent(actionKey, true);
    clearMachineError(targetMachine.id);
    targetHost
      .removeAcpRegistryAgent({ agentId })
      .then((result) => {
        targetHost.recordRegistryInstalls(result.installed);
        void refreshStatuses({
          host: targetHost,
          distros: distrosForHost(targetHost, targetEnv),
        });
      })
      .catch((err: unknown) => {
        setMachineError(err instanceof Error ? err.message : String(err), targetMachine.id);
      })
      .finally(() => markPendingAgent(actionKey, false));
  };

  const updateAgent = (agent: AcpRegistryAgent) => {
    if (!isMachineOnline) return;
    const agentId = agent.id;
    const targetMachine = selectedMachine;
    const targetHost = agentHost;
    const actionKey = `${targetMachine.id}\0${agentId}`;
    const targetEnv = targetMachine.ref.env;
    markPendingAgent(actionKey, true);
    clearMachineError(targetMachine.id);
    targetHost
      .updateAcpRegistryAgent({
        agentId,
        ...(targetEnv.kind === "wsl" ? { target: targetEnv } : {}),
      })
      .then(async (result) => {
        const adapterKind = acpGenericKind(agentId);
        await refreshStatuses({
          reset: false,
          host: targetHost,
          distros: distrosForHost(targetHost, targetEnv),
          scope: { agentKinds: [adapterKind], envs: [targetEnv] },
        });
        targetHost.recordRegistryInstalls(result.installed);
        resetAcpRegistryListingCache();
        toast.success(t`${agent.name} updated to v${agent.version}.`);
      })
      .catch((err: unknown) => {
        setMachineError(err instanceof Error ? err.message : String(err), targetMachine.id);
      })
      .finally(() => markPendingAgent(actionKey, false));
  };

  const authenticateAgent = (
    agentId: string,
    methodId: string,
    status: AgentStatus,
    agentKind = acpGenericKind(agentId),
  ) => {
    if (!isMachineOnline) return;
    const targetMachine = selectedMachine;
    const targetHost = agentHost;
    const targetEnv = scopeEnvForStatus(status);
    const actionKey = `${targetMachine.id}\0${agentId}`;
    markPendingAuth(actionKey, true);
    clearMachineError(targetMachine.id);
    targetHost
      .authenticateAcpAgent({
        agentKind,
        methodId,
        ...agentAuthTarget(status),
      })
      .then(() => targetHost.focusAfterAuth())
      .then(() =>
        refreshStatuses({
          reset: false,
          host: targetHost,
          distros: distrosForHost(targetHost, targetEnv),
          rediscover: true,
          scope: {
            agentKinds: [agentKind],
            envs: [targetEnv],
          },
        }),
      )
      .catch((err: unknown) => {
        setMachineError(err instanceof Error ? friendlyError(err) : String(err), targetMachine.id);
      })
      .finally(() => markPendingAuth(actionKey, false));
  };

  // Terminal-based login (CLI `login` command run in the overlay). Unlike the
  // ACP method auth above, the CLI exit doesn't update detection on its own, so
  // we re-probe the scoped agent on success — matching the Agent Settings login
  // flow — and keep the button pending through the probe.
  const runTerminalLogin = (input: {
    agentKind: string;
    agentId: string;
    status: AgentStatus;
    loginCommand: string;
    env?: Record<string, string>;
    project?: Project;
  }) => {
    if (!isMachineOnline) return;
    const targetMachine = selectedMachine;
    const targetHost = agentHost;
    const targetEnv = scopeEnvForStatus(input.status);
    const actionKey = `${targetMachine.id}\0${input.agentId}`;
    clearMachineError(targetMachine.id);
    markPendingAuth(actionKey, true);
    const clearPending = () => markPendingAuth(actionKey, false);
    const opened = runAgentLoginCommand({
      label: input.status.label ?? input.agentId,
      command: input.loginCommand,
      ...(input.env ? { env: input.env } : {}),
      ...(input.project ? { project: input.project } : {}),
      onCommandComplete: (exitCode) => {
        if (exitCode !== 0) {
          clearPending();
          return;
        }
        void refreshStatuses({
          reset: false,
          host: targetHost,
          distros: distrosForHost(targetHost, targetEnv),
          rediscover: true,
          scope: { agentKinds: [input.agentKind], envs: [targetEnv] },
        }).finally(clearPending);
      },
    });
    if (!opened) clearPending();
  };

  const renderRegistryAgentCard = (agent: AcpRegistryAgent) => {
    const actionKey = `${selectedMachine.id}\0${agent.id}`;
    return (
      <AcpRegistryAgentCard
        key={agent.id}
        agent={agent}
        machine={selectedMachine}
        installedRecord={installedById.get(agent.id)}
        detectedInstalledByKind={detectedInstalledByKind}
        isRemoteHost={isRemoteHost}
        isMachineOnline={isMachineOnline}
        isAgentPending={pendingAgentKeys.has(actionKey)}
        isAuthPending={pendingAuthKeys.has(actionKey)}
        loginProject={machineProject}
        onInstall={installAgent}
        onUpdate={updateAgent}
        onRemove={removeAgent}
        onAuthenticate={authenticateAgent}
        onTerminalLogin={runTerminalLogin}
        {...(onOpenAgentSettings ? { onOpenAgentSettings } : {})}
      />
    );
  };

  const renderAgentList = () => {
    if (isLoading) {
      return (
        <div
          className="flex items-center justify-center gap-2 py-10 text-sm text-muted"
          role="status"
        >
          <PixelLoader size="xs" aria-hidden="true" />
          <Trans>Loading registry...</Trans>
        </div>
      );
    }

    if (
      visibleNativeAgents.length === 0 &&
      installedAgents.length === 0 &&
      availableAgents.length === 0
    ) {
      return (
        <EmptyState density="compact" framed>
          <Trans>No matching agents.</Trans>
        </EmptyState>
      );
    }

    return (
      <div className="flex flex-col gap-5">
        {visibleNativeAgents.length > 0 && (
          <SettingsSection title={t`Native Providers`}>
            <div className="flex flex-col gap-2">
              {visibleNativeAgents.map((agent) => (
                <AcpNativeProviderCard
                  key={`native-${agent.id}`}
                  agent={agent}
                  agentHost={agentHost}
                  agents={agents}
                  authenticateAgent={authenticateAgent}
                  clearMachineError={clearMachineError}
                  combinedRuntimeUpdates={combinedRuntimeUpdates}
                  distrosForHost={distrosForHost}
                  isMachineOnline={isMachineOnline}
                  machineProject={machineProject}
                  markPendingAgent={markPendingAgent}
                  nativeLatestVersions={nativeLatestVersions}
                  pendingAgentKeys={pendingAgentKeys}
                  pendingAuthKeys={pendingAuthKeys}
                  requestStatusRefresh={requestStatusRefresh}
                  runTerminalLogin={runTerminalLogin}
                  scopedStatuses={scopedStatuses}
                  selectedMachine={selectedMachine}
                  setMachineError={setMachineError}
                  wslDistro={wslDistro}
                  {...(onOpenAgentSettings ? { onOpenAgentSettings } : {})}
                />
              ))}
            </div>
          </SettingsSection>
        )}

        {installedAgents.length > 0 && (
          <SettingsSection title={t`ACP Agents`}>
            <div className="flex flex-col gap-2">
              {installedAgents.map(renderRegistryAgentCard)}
            </div>
          </SettingsSection>
        )}

        {availableAgents.length > 0 && (
          <SettingsSection title={t`Available ACP Agents`}>
            <div className="flex flex-col gap-2">
              {availableAgents.map(renderRegistryAgentCard)}
            </div>
          </SettingsSection>
        )}
      </div>
    );
  };

  return (
    <>
      <div className="relative w-full">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" />
        <Input
          aria-label={t`Search agents`}
          className="w-full pl-9"
          placeholder={t`Search agents...`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>

      {error ? (
        <InlineAlert tone="danger" className="text-sm">
          {error}
        </InlineAlert>
      ) : null}

      {renderAgentList()}
    </>
  );
}
