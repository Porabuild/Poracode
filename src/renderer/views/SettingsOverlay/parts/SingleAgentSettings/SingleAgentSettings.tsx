import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { NativeMcpSettings } from "./parts/NativeMcpSettings";
import { useEffect, useMemo, useState } from "react";
import { Button, toast } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { AlertTriangle, LogIn, LogOut, RefreshCw, Save } from "lucide-react";
import { isNewerVersion } from "@/shared/agents/updateResolver";
import type {
  AgentProviderMetadata,
  AgentStatus,
  AgentTerminalAuthMethod,
} from "@/shared/contracts";
import {
  baseAgentKind,
  extractAcpGenericInstanceId,
  parseAgentProfileKind,
} from "@/shared/contracts";
import { friendlyError, localizeCatalogMessage } from "@/shared/messages";
import { runAgentInstallCommand, runAgentLoginCommand } from "@/renderer/actions/agentLoginActions";
import { useAppStore } from "@/renderer/state/appStore";
import { useHostAgentStatusPools } from "@/renderer/hooks/useHostAgentStatuses";
import { useAgentStatusesStore } from "@/renderer/state/agentStatusesStore";
import { useMachines, useSelectedMachine } from "@/renderer/state/machines";
import { buildWslProjectDistrosKey } from "@/renderer/state/projectKeys";
import { useProviderUsage } from "@/renderer/state/providerUsageStore";
import { isRemoteSession, isWindows } from "@/renderer/bridge";
import { usePairedHostProfiles } from "@/renderer/state/pairedHostProfiles";
import { usePairedHostSettings } from "@/renderer/state/pairedHostSettings";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import {
  agentAuthTarget,
  envLabelForStatus,
  findAgentAuthMethodInStatuses,
  findProjectForMachine,
  findStatusForTarget,
  findTerminalAuthMethodForStatus,
  findTerminalAuthMethodInStatuses,
  isAgentAuthMethod,
  scopeEnvForStatus,
  statusUpdateScope,
  shouldPreferTerminalLogin,
} from "@/renderer/utils/acpRegistryAuth";
import { Input, PixelLoader } from "@/renderer/components/common";
import {
  loadAcpRegistryListing,
  useCombinedProviderRuntimeUpdates,
} from "@/renderer/components/providers/useCombinedProviderRuntimeUpdates";
import {
  agentManagementHostForMachine,
  distrosForAgentHost,
  useHostRegistryInstalledAgents,
} from "@/renderer/components/providers/settings/agentManagementHost";
import {
  AgentSettingsHostProvider,
  createAgentSettingsHost,
  useRemoteHostCanWrite,
  useRemoteHostTerminalAccess,
} from "@/renderer/components/providers/settings/AgentSettingsHostContext";
import {
  canonicalSettingsAgentKind,
  getProviderManifest,
} from "@/renderer/components/providers/providerManifest";
import { SettingsPage } from "../SettingsForm";
import { NATIVE_AGENT_REGISTRY_ENTRIES } from "../agentRegistryNative";
import {
  availableRuntimeInstallOptions,
  detectAgentRuntime,
  runtimeStateSummaryText,
  type NativeAgentRuntimeInstallOption,
  type NativeAgentRuntimeSlot,
} from "../nativeAgentRuntimes";
import { SAVED_CREDENTIAL_MASK } from "../secretMask";
import { AgentHeader } from "./parts/AgentHeader";
import { AgentSettingRow } from "./parts/AgentSettingRow";
import { ModelVisibilityDropdown } from "./parts/ModelVisibilityDropdown";
import {
  AgentEnvironmentRow,
  AgentInstallEnvironmentRow,
  type AgentEnvironmentRuntimes,
} from "./parts/AgentEnvironmentRow";
import { HookPluginSettings } from "./parts/HookPluginSettings";
import {
  MachineAttentionHint,
  NoMachineStatusRow,
  RemoteMachineNotice,
} from "../machineScope/MachineScopeRows";
import { useMachineScopedStatuses } from "../machineScope/useMachineScopedStatuses";
import {
  authRowKey,
  findAgentAuthMethod,
  findEnvVarAuthMethod,
  findTerminalLoginStatus,
  formatStatusList,
  hasInteractiveAuthMethods,
  resolveLivePlanLabel,
  statusEnvKey,
  statusForRuntimeVariant,
  statusHasAuthenticatedLogout,
  statusNeedsInteractiveLogin,
  supportsAcpLogoutStatus,
} from "./parts/authHelpers";

export function SingleAgentSettings(props: {
  agentKind: string;
  onOpenProfile?: (profileKind: string) => void;
}) {
  const agentKind = canonicalSettingsAgentKind(props.agentKind);
  return <SingleAgentSettingsBody {...props} agentKind={agentKind} />;
}

function SingleAgentSettingsBody(props: Parameters<typeof SingleAgentSettings>[0]) {
  const { t } = useLingui();
  const [authValues, setAuthValues] = useState<Record<string, string>>({});
  const [authPending, setAuthPending] = useState(false);
  const [authPendingMessage, setAuthPendingMessage] = useState<string | undefined>();
  const [authPendingEnvKey, setAuthPendingEnvKey] = useState<string | undefined>();
  // Tag each cached "latest version" with the agent identity it belongs to.
  // On agent switch, the new render derives `undefined` immediately because
  // the stored owner no longer matches — without this, useEffect cleanup runs
  // after paint and the button flashes the previous provider's target version
  // for ~100ms before settling.
  const [latestRegistryEntry, setLatestRegistryEntry] = useState<{
    agentId: string;
    hostKey: string;
    version: string | undefined;
  }>();
  const [latestBinaryEntry, setLatestBinaryEntry] = useState<{
    agentKind: string;
    hostKey: string;
    wslDistro: string | undefined;
    version: string | undefined;
  }>();
  const [installPendingEnvKey, setInstallPendingEnvKey] = useState<string | undefined>();
  const [runtimeInstallPendingEnvKeys, setRuntimeInstallPendingEnvKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [updatePending, setUpdatePending] = useState(false);
  const [refreshingAgents, setRefreshingAgents] = useState<string[]>([]);
  // Some providers' signed-in accounts aren't part of the detected status.
  // Resolved lazily via the registry entry's `accountResolver` when this page
  // opens; undefined for agents without a resolver.
  const [providerAccount, setProviderAccount] = useState<AgentProviderMetadata | undefined>();
  const [binaryUpdatePendingEnvKeys, setBinaryUpdatePendingEnvKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // After a successful update we hide the stale version and show a loader on
  // that row until `refreshAgentStatuses` returns with the freshly-detected
  // version. Without this the user sees "vOld" alongside the success toast and
  // assumes the update silently failed.
  const [redetectingEnvKeys, setRedetectingEnvKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const agentStatuses = useAgentStatusesStore((s) => s.agentStatuses);
  const wslAgentStatuses = useAgentStatusesStore((s) => s.wslAgentStatuses);
  // Live quota read for this provider. Its plan supersedes the detected one,
  // which is frozen into provider credentials at sign-in time.
  const providerUsage = useProviderUsage(props.agentKind);
  const projects = useAppStore((state) => state.projects);
  const wslProjectDistrosKey = buildWslProjectDistrosKey(projects);
  const localIsWindows = isWindows();
  // Instance-scoped kind of any multi-profile provider (`claude:work`).
  const profileKindParts = parseAgentProfileKind(props.agentKind);
  const selectedMachine = useSelectedMachine();
  const machines = useMachines();
  const isRemoteMachine = selectedMachine.ref.host === "remote";
  const isMachineOnline = selectedMachine.status === "online";
  const agentHost = agentManagementHostForMachine(selectedMachine);
  const isRemoteHost = agentHost.isRemote;
  const remoteHostProfiles = usePairedHostProfiles(agentHost.connectionKey);
  const localProfileInstance = useSharedSettings((s) =>
    isRemoteHost
      ? undefined
      : Object.values(s.agentInstances).find(
          (instance) => `${instance.driver}:${instance.id}` === props.agentKind,
        ),
  );
  const profileInstance = isRemoteHost
    ? Object.values(remoteHostProfiles?.profiles ?? {}).find(
        (instance) => `${instance.driver}:${instance.id}` === props.agentKind,
      )
    : localProfileInstance;
  const { scoped: machineStatuses, othersNeedingAttention } = useMachineScopedStatuses(
    props.agentKind,
    selectedMachine,
  );
  const hostPools = useHostAgentStatusPools(
    selectedMachine.ref.host === "remote" ? selectedMachine.ref.desktopId : undefined,
  );
  const installedAnywhere = [
    ...agentStatuses,
    ...wslAgentStatuses,
    ...hostPools.windows,
    ...hostPools.wsl,
  ].filter((a) => a.kind === props.agentKind && a.installed);
  // Everything actionable on this page — env rows, auth, versions, provider
  // panel — is scoped to the selected machine.
  const installedStatuses = machineStatuses.filter((a) => a.installed);
  const workspaceIsClientDevice = selectedMachine.kind === "local" && !isRemoteSession();
  const selectedEnv = selectedMachine.ref.env;
  const selectedWslDistro = selectedEnv.kind === "wsl" ? selectedEnv.distro : undefined;
  const hostEnvStatuses =
    selectedEnv.kind === "wsl"
      ? hostPools.wsl.filter(
          (status) => status.envDistro === undefined || status.envDistro === selectedEnv.distro,
        )
      : hostPools.windows;
  const nativeRegistryEntry = NATIVE_AGENT_REGISTRY_ENTRIES.find(
    (entry) => entry.id === props.agentKind,
  );
  const installableStatuses = nativeRegistryEntry
    ? machineStatuses.filter((a) => !a.installed)
    : [];
  // Header and capabilities fall back to any machine's install so the page
  // stays usable while the selected machine has nothing detected yet.
  const agent = installedStatuses[0] ?? installedAnywhere[0] ?? machineStatuses[0];
  const remoteHostSettings = usePairedHostSettings(agentHost.connectionKey);
  const localDisabled = useSharedSettings((s) =>
    isRemoteHost ? false : s.disabledAgents.includes(props.agentKind),
  );
  const isHostSettingsReady = isRemoteHost
    ? isMachineOnline && remoteHostSettings?.settings !== undefined
    : isMachineOnline;
  const isDisabled =
    (isRemoteHost
      ? (remoteHostSettings?.settings?.disabledAgents?.includes(props.agentKind) ?? false)
      : localDisabled) || profileInstance?.enabled === false;
  const installedRegistryRecord =
    useHostRegistryInstalledAgents(agentHost)[extractAcpGenericInstanceId(props.agentKind) ?? ""];
  const projectWslDistros = wslProjectDistrosKey ? wslProjectDistrosKey.split("\0") : [];
  // Include the selected machine's distro even when no project lives in it, so
  // scoped refreshes keep its statuses inside the supervisor's cache filter.
  const wslDistros =
    selectedMachine.ref.host === "local" &&
    selectedMachine.wslDistro !== undefined &&
    !projectWslDistros.includes(selectedMachine.wslDistro)
      ? [...projectWslDistros, selectedMachine.wslDistro]
      : projectWslDistros;
  const distrosForHost = (envKind: AgentStatus["envKind"], envDistro?: string) =>
    distrosForAgentHost(
      agentHost,
      envKind === "wsl" && envDistro ? { kind: "wsl", distro: envDistro } : { kind: "native" },
      wslDistros,
    );
  const distrosForMachine = distrosForAgentHost(agentHost, selectedMachine.ref.env, wslDistros);
  const hostPlatform: "win32" | "posix" =
    selectedMachine.ref.env.kind === "wsl"
      ? "posix"
      : selectedMachine.platform === "win32"
        ? "win32"
        : selectedMachine.platform
          ? "posix"
          : localIsWindows
            ? "win32"
            : "posix";
  // Login and install actions keep the original project target: a synthetic
  // home-only project would change their arguments on machines without one.
  const machineProject = findProjectForMachine(
    selectedMachine,
    projects,
    localIsWindows,
    machineStatuses,
  );
  // Provider-specific settings UI resolves by base kind so instance-scoped
  // kinds (Claude profiles "claude:<id>") render their provider's panel.
  const providerEntry = NATIVE_AGENT_REGISTRY_ENTRIES.find(
    (entry) => entry.id === baseAgentKind(props.agentKind),
  );
  const combinedRuntimeUpdates = useCombinedProviderRuntimeUpdates(
    installedStatuses,
    {},
    agentHost,
    {
      resolveProject: () => machineProject,
      ...(providerEntry?.settingsRuntimeSlots
        ? { runtimeIds: providerEntry.settingsRuntimeSlots.runtimes.map((slot) => slot.id) }
        : {}),
    },
  );
  const combinedRuntimeEntries = installedStatuses.map((status) => ({
    status,
    entry: combinedRuntimeUpdates.entryFor(status),
  }));
  const hasCombinedRuntimeUpdates = combinedRuntimeEntries.some(({ entry }) => entry.supported);
  // The model profile editor additionally needs a host location to prepare an
  // Ollama context alias, so give its settings host the home-only fallback.
  const modelSettingsProject =
    machineProject ??
    findProjectForMachine(selectedMachine, projects, localIsWindows, machineStatuses, {
      allowHomeWithoutProject: true,
    });
  const distrosForMachineKey = distrosForMachine.join("\0");
  const canWrite = useRemoteHostCanWrite(agentHost.connectionKey);
  const { canOperateTerminal, canReadTerminal } = useRemoteHostTerminalAccess(
    agentHost.connectionKey,
  );
  const settingsHost = useMemo(
    () =>
      createAgentSettingsHost({
        host: agentHost,
        isOnline: isMachineOnline,
        canWrite,
        canOperateTerminal,
        canReadTerminal,
        ...(modelSettingsProject ? { machineProject: modelSettingsProject } : {}),
        machineLabel: selectedMachine.label,
        wslDistros: distrosForMachineKey ? distrosForMachineKey.split("\0") : [],
      }),
    [
      agentHost,
      canWrite,
      canOperateTerminal,
      canReadTerminal,
      isMachineOnline,
      modelSettingsProject,
      selectedMachine.label,
      distrosForMachineKey,
    ],
  );
  const handleSetAgentDisabled = (agentKind: string, disabled: boolean) => {
    void (async () => {
      try {
        await settingsHost.setAgentDisabled(agentKind, disabled);
        if (!disabled && settingsHost.isOnline) {
          await settingsHost
            .rediscoverAgents(undefined, { agentKinds: [agentKind] })
            .catch(() => undefined);
        }
      } catch (error) {
        toast.danger(friendlyError(error));
      }
    })();
  };

  const registryAgentId = extractAcpGenericInstanceId(props.agentKind);
  // Read-side guards: any stored "latest version" only counts when its owner
  // matches the currently-rendered agent. A stale value carried over from the
  // previous panel renders as `undefined` on the very first frame after the
  // switch — no flash.
  const latestRegistryVersion =
    latestRegistryEntry &&
    latestRegistryEntry.agentId === registryAgentId &&
    latestRegistryEntry.hostKey === agentHost.key
      ? latestRegistryEntry.version
      : undefined;
  const latestBinaryVersion =
    latestBinaryEntry &&
    latestBinaryEntry.agentKind === props.agentKind &&
    latestBinaryEntry.hostKey === agentHost.key &&
    latestBinaryEntry.wslDistro === selectedWslDistro
      ? latestBinaryEntry.version
      : undefined;
  useEffect(() => {
    if (!registryAgentId) return;
    let cancelled = false;
    loadAcpRegistryListing(agentHost)
      .then((result) => {
        if (cancelled) return;
        const match = result.agents.find((entry) => entry.id === registryAgentId);
        setLatestRegistryEntry({
          agentId: registryAgentId,
          hostKey: agentHost.key,
          version: match?.version,
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [agentHost, registryAgentId]);

  // Probe the selected installation's release channel so we can
  // gate the per-env Update button on "actually outdated" rather than just
  // "installed". Skipped for ACP-registry agents since they have their own
  // version-comparison path above.
  useEffect(() => {
    if (registryAgentId || hasCombinedRuntimeUpdates) return;
    let cancelled = false;
    const kind = props.agentKind;
    agentHost
      .getLatestAgentVersion({
        agentKind: kind,
        ...(selectedWslDistro ? { wslDistro: selectedWslDistro } : {}),
      })
      .then((result) => {
        if (cancelled) return;
        setLatestBinaryEntry({
          agentKind: kind,
          hostKey: agentHost.key,
          wslDistro: selectedWslDistro,
          version: result.version,
        });
      })
      .catch((error) => {
        // Surface IPC / network failures so users can diagnose missing update
        // buttons via DevTools instead of seeing a silently empty UI.
        console.warn(
          `[SingleAgentSettings] getLatestAgentVersion(${kind}) failed:`,
          error instanceof Error ? error.message : error,
        );
      });
    return () => {
      cancelled = true;
    };
  }, [agentHost, hasCombinedRuntimeUpdates, props.agentKind, registryAgentId, selectedWslDistro]);

  // Resolve the provider account on open through its supported local metadata
  // source; the account stays undefined (no account line) when unavailable.
  const accountResolver = providerEntry?.accountResolver;
  useEffect(() => {
    setProviderAccount(undefined);
    if (!accountResolver || !isMachineOnline) {
      return;
    }
    let cancelled = false;
    accountResolver(distrosForMachine, agentHost)
      .then((account) => {
        if (!cancelled) setProviderAccount(account);
      })
      .catch(() => {
        if (!cancelled) setProviderAccount(undefined);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountResolver, agentHost, isMachineOnline, wslProjectDistrosKey]);

  const refreshKey = `${selectedMachine.id}\0${props.agentKind}`;
  const isRefreshing = refreshingAgents.includes(refreshKey);
  const refreshAgent = async () => {
    if (isRefreshing || selectedMachine.status !== "online") return;
    setRefreshingAgents((current) => [...current, refreshKey]);
    try {
      await agentHost.rediscoverAgents(distrosForMachine, {
        agentKinds: [props.agentKind],
        envs: [selectedMachine.ref.env],
      });
    } catch (error) {
      toast.danger(friendlyError(error));
    } finally {
      setRefreshingAgents((current) => current.filter((key) => key !== refreshKey));
    }
  };
  const refreshButton = (
    <Button
      isIconOnly
      size="sm"
      variant="ghost"
      aria-label={t`Refresh agent`}
      isPending={isRefreshing}
      isDisabled={isRefreshing || selectedMachine.status !== "online"}
      onPress={() => void refreshAgent()}
    >
      {isRefreshing ? <PixelLoader size="xs" /> : <RefreshCw className="size-4" />}
    </Button>
  );

  if (!agent) {
    // A profile whose base provider is not installed here — or whose detection
    // has not landed yet — still needs its settings page: it is the only place
    // to fix the credential or config that made detection fail. Driven by the
    // provider registry, so this holds for every multi-profile provider.
    const ProfilePanel = providerEntry?.settingsPanel;
    if (
      profileKindParts &&
      profileInstance?.driver === profileKindParts.driver &&
      providerEntry?.profiles &&
      ProfilePanel
    ) {
      // Profile kinds can lack an *installed* root status while a runtime
      // variant (e.g. @cursor/sdk) is usable; hand over whatever detection
      // produced on the active host so the panel shows truthful install/auth states.
      const profileStatuses = [...hostPools.windows, ...hostPools.wsl].filter(
        (candidate) => candidate.kind === props.agentKind,
      );
      const manifest = getProviderManifest(profileKindParts.driver);
      const providerLabel = manifest
        ? t(manifest.label)
        : profileKindParts.driver.charAt(0).toUpperCase() + profileKindParts.driver.slice(1);
      return (
        <AgentSettingsHostProvider host={settingsHost}>
          <SettingsPage
            title={`${providerLabel} ${profileInstance.displayName ?? profileInstance.id}`}
            bodyClassName=""
            actions={refreshButton}
          >
            <ProfilePanel
              key={settingsHost.key}
              agentKind={props.agentKind}
              statuses={profileStatuses}
              hostStatuses={hostEnvStatuses}
              wslDistros={wslDistros}
              onOpenProfile={props.onOpenProfile}
            />
          </SettingsPage>
        </AgentSettingsHostProvider>
      );
    }
    if (profileInstance)
      return (
        <SettingsPage
          title={profileInstance.displayName ?? profileInstance.id}
          bodyClassName=""
          actions={refreshButton}
        >
          <p className="text-sm text-muted">
            {profileInstance.enabled === false ? (
              <Trans>Agent is currently disabled</Trans>
            ) : (
              <Trans>
                This provider configuration has no detected runtime on the selected machine.
              </Trans>
            )}
          </p>
        </SettingsPage>
      );
    return (
      <SettingsPage title={t`Agent not found`} bodyClassName="" actions={refreshButton}>
        <p className="text-sm text-muted">
          <Trans>This agent is not installed.</Trans>
        </p>
      </SettingsPage>
    );
  }

  const defs = (agent.capabilities.settingDefs ?? []).filter(
    (def) => !def.platforms || def.platforms.includes(hostPlatform),
  );

  const missingAuthStatuses = installedStatuses.filter((status) => status.authState === "missing");
  const envVarAuthMethod =
    findEnvVarAuthMethod(installedStatuses) ?? findEnvVarAuthMethod(missingAuthStatuses);
  const agentAuthStatuses =
    missingAuthStatuses.length > 0 ? missingAuthStatuses : installedStatuses;
  const agentAuthEntries = agentAuthStatuses.flatMap((status) => {
    const method = status.authMethods?.find(isAgentAuthMethod);
    return method ? [{ status, method }] : [];
  });
  // Auth-method borrowing spans machines: an env that omitted its methods can
  // still offer the sign-in another machine's status advertised.
  const sharedAgentAuthMethod = findAgentAuthMethodInStatuses(installedAnywhere);
  const sharedTerminalAuthMethod = findTerminalAuthMethodInStatuses(installedAnywhere);
  const agentAuth =
    findAgentAuthMethod(agentAuthStatuses) ??
    (sharedAgentAuthMethod && installedStatuses.length > 0
      ? {
          status:
            agentAuthStatuses.find((status) => status.authMethods?.some(isAgentAuthMethod)) ??
            installedStatuses[0]!,
          method: sharedAgentAuthMethod,
        }
      : undefined);
  const loginStatus =
    findTerminalLoginStatus(installedStatuses) ??
    missingAuthStatuses.find((status) => status.loginCommand);
  const loginCommand = loginStatus?.loginCommand;
  const loginCommandDisplay = loginStatus?.loginCommandDisplay ?? loginCommand;
  const terminalLoginMethod = findTerminalAuthMethodForStatus(loginStatus);
  const acpInstanceId = extractAcpGenericInstanceId(agent.kind);
  // Native ACP adapters (copilot/gemini/cursor) and generic ACP instances all
  // speak the same `authenticate()` / `logout()` over the supervisor's
  // unified dispatcher. The settings UI lets the user drive a sign-in or
  // sign-out whenever the agent exposes a non-env-var auth method (the env-var
  // case is handled separately by the credential-save block).
  const supportsAcpAgentAuth =
    acpInstanceId !== undefined ||
    installedStatuses.some((status) => status.authMethods?.some(isAgentAuthMethod));
  const logoutStatuses = installedStatuses.filter((status) =>
    statusHasAuthenticatedLogout(status, acpInstanceId),
  );
  const requiredAuthVars = envVarAuthMethod?.vars.filter((variable) => variable.optional !== true);
  const canSaveEnvAuth =
    acpInstanceId !== undefined &&
    requiredAuthVars?.every((variable) => authValues[variable.name]?.trim()) === true;
  const saveEnvAuth = () => {
    if (!envVarAuthMethod || !acpInstanceId || !canSaveEnvAuth || !isMachineOnline) return;
    const environment = Object.fromEntries(
      envVarAuthMethod.vars.flatMap((variable) => {
        const value = authValues[variable.name]?.trim();
        return value ? [[variable.name, value]] : [];
      }),
    );
    const targetHost = agentHost;
    setAuthPending(true);
    targetHost
      .setAcpRegistryAgentAuth({ agentId: acpInstanceId, environment })
      .then((result) => {
        targetHost.recordRegistryInstalls(result.installed);
        return targetHost.rediscoverAgents(distrosForMachine, { agentKinds: [props.agentKind] });
      })
      .then(() => {
        setAuthValues({});
        toast.success(t`${agent.label} credentials saved.`);
      })
      .catch((error) =>
        toast.danger(
          error instanceof Error ? error.message : t`Unable to save ${agent.label} credentials.`,
        ),
      )
      .finally(() => setAuthPending(false));
  };
  const authenticateAgent = (auth = agentAuth) => {
    if (!auth || !supportsAcpAgentAuth || !isMachineOnline) return;
    const targetHost = agentHost;
    setAuthPending(true);
    setAuthPendingEnvKey(authRowKey(auth.status));
    const authEnv = envLabelForStatus(auth.status);
    const authMethodName = auth.method.name;
    setAuthPendingMessage(
      authEnv
        ? t`Waiting for ${authEnv} ${authMethodName} authentication. Detected agents will refresh when it finishes.`
        : t`Waiting for ${authMethodName} authentication. Detected agents will refresh when it finishes.`,
    );
    targetHost
      .authenticateAcpAgent({
        agentKind: props.agentKind,
        methodId: auth.method.id,
        ...agentAuthTarget(auth.status),
      })
      .then(() => targetHost.focusAfterAuth())
      .then(() =>
        targetHost.rediscoverAgents(distrosForHost(auth.status.envKind, auth.status.envDistro), {
          agentKinds: [props.agentKind],
          envs: [scopeEnvForStatus(auth.status)],
        }),
      )
      .then(() => toast.success(t`${agent.label} authenticated.`))
      .catch((error: unknown) =>
        toast.danger(
          error instanceof Error ? friendlyError(error) : t`Unable to authenticate ${agent.label}.`,
        ),
      )
      .finally(() => {
        setAuthPending(false);
        setAuthPendingMessage(undefined);
        setAuthPendingEnvKey(undefined);
      });
  };
  const runTerminalLogin = (status: AgentStatus, method: AgentTerminalAuthMethod | undefined) => {
    if (!status.loginCommand || !isMachineOnline) return;
    const targetHost = agentHost;
    const project = machineProject;
    const env = envLabelForStatus(status);
    setAuthPending(true);
    setAuthPendingEnvKey(authRowKey(status));
    const methodName = method?.name ?? t`login`;
    setAuthPendingMessage(
      env
        ? t`Waiting for ${env} ${methodName} authentication. Detected agents will refresh when it finishes.`
        : t`Waiting for ${methodName} authentication. Detected agents will refresh when it finishes.`,
    );
    const opened = runAgentLoginCommand({
      label: status.label,
      status,
      command: status.loginCommand,
      ...(method?.env ? { env: method.env } : {}),
      ...(project ? { project } : {}),
      onCommandComplete: () => {
        setAuthPendingMessage(
          env
            ? t`Refreshing ${env} ${status.label} authentication status.`
            : t`Refreshing ${status.label} authentication status.`,
        );
        void targetHost
          .rediscoverAgents(distrosForHost(status.envKind, status.envDistro), {
            agentKinds: [props.agentKind],
            envs: [scopeEnvForStatus(status)],
          })
          .catch((error) =>
            toast.danger(
              error instanceof Error ? error.message : t`Unable to refresh ${status.label} status.`,
            ),
          )
          .finally(() => {
            setAuthPending(false);
            setAuthPendingMessage(undefined);
            setAuthPendingEnvKey(undefined);
          });
      },
    });
    if (!opened) {
      setAuthPending(false);
      setAuthPendingMessage(undefined);
      setAuthPendingEnvKey(undefined);
    }
  };
  const logoutAgent = (status: AgentStatus) => {
    // Native ACP adapters only support sign-out when the agent itself
    // advertised logout support in its capability bag. acp-generic instances
    // always allow it because the local ack clear is what drives the UI state.
    if (!supportsAcpLogoutStatus(status, acpInstanceId) || !isMachineOnline) return;
    const targetHost = agentHost;
    const env = envLabelForStatus(status);
    setAuthPending(true);
    setAuthPendingEnvKey(authRowKey(status));
    setAuthPendingMessage(
      env
        ? t`Signing out ${env}. Detected agents will refresh when it finishes.`
        : t`Signing out. Detected agents will refresh when it finishes.`,
    );
    targetHost
      .logoutAcpAgent({
        agentKind: props.agentKind,
        ...agentAuthTarget(status),
      })
      .then(() =>
        targetHost.rediscoverAgents(distrosForHost(status.envKind, status.envDistro), {
          agentKinds: [props.agentKind],
          envs: [scopeEnvForStatus(status)],
        }),
      )
      .then(() => toast.success(t`${agent.label} logged out.`))
      .catch((error: unknown) =>
        toast.danger(error instanceof Error ? error.message : t`Unable to log out ${agent.label}.`),
      )
      .finally(() => {
        setAuthPending(false);
        setAuthPendingMessage(undefined);
        setAuthPendingEnvKey(undefined);
      });
  };
  const hasAdvertisedAuthMethods = installedStatuses.some(
    (status) => (status.authMethods?.length ?? 0) > 0,
  );
  const hasAuthSettings =
    envVarAuthMethod !== undefined ||
    agentAuth !== undefined ||
    loginCommand !== undefined ||
    missingAuthStatuses.length > 0 ||
    logoutStatuses.length > 0 ||
    hasAdvertisedAuthMethods;
  const includeAuthFallbackMetadata = !hasAuthSettings;
  const authMissing = installedStatuses.some(statusNeedsInteractiveLogin);
  const missingAuthLabel = formatStatusList(missingAuthStatuses);
  const showEnvVarOnly = envVarAuthMethod !== undefined && !authMissing;
  // Interactive auth (browser/CLI sign-in) is per-env — Windows and each WSL
  // distro hold their own sessions. We split the auth panel into one row per
  // env so each shows its own state independently. Env-var credentials stay
  // shared (single block above the per-env rows).
  // Provider-level: whether *any* machine advertises an interactive sign-in,
  // so an env whose status omitted methods still renders its login row.
  const hasInteractiveAuth = installedAnywhere.some(hasInteractiveAuthMethods);
  // When env-var credentials already satisfy every env, the user is signed in
  // via the shared key — per-env Logout rows are misleading because there is
  // no per-env session to revoke. Show just the env-var block in that case.
  const envVarFullySatisfied =
    envVarAuthMethod !== undefined &&
    installedStatuses.length > 0 &&
    installedStatuses.every((status) => status.authState === "authenticated");
  // Explicit Settings runtime rows own their sign-in even when detection
  // returns a terminal command or logout support without auth methods.
  const runtimeRowsOwnAuth =
    providerEntry?.settingsRuntimeSlots?.separateEnvironmentRows === true &&
    installedStatuses.some(
      (status) =>
        status.runtimeVariants !== undefined || statusHasAuthenticatedLogout(status, acpInstanceId),
    );
  const usePerEnvAuthRows = (hasInteractiveAuth || runtimeRowsOwnAuth) && !envVarFullySatisfied;
  const clearEnvVarCredentials = () => {
    if (!envVarAuthMethod || !acpInstanceId || !isMachineOnline) return;
    const environment = Object.fromEntries(
      envVarAuthMethod.vars.map((variable) => [variable.name, ""]),
    );
    const targetHost = agentHost;
    setAuthPending(true);
    targetHost
      .setAcpRegistryAgentAuth({ agentId: acpInstanceId, environment })
      .then((result) => {
        targetHost.recordRegistryInstalls(result.installed);
        return targetHost.rediscoverAgents(distrosForMachine, { agentKinds: [props.agentKind] });
      })
      .then(() => {
        setAuthValues({});
        toast.success(t`${agent.label} credentials removed.`);
      })
      .catch((error) =>
        toast.danger(
          error instanceof Error ? error.message : t`Unable to remove ${agent.label} credentials.`,
        ),
      )
      .finally(() => setAuthPending(false));
  };

  const installedVersion = installedRegistryRecord?.version ?? agent.version;
  const updateAvailable =
    isMachineOnline &&
    acpInstanceId !== undefined &&
    latestRegistryVersion !== undefined &&
    installedVersion !== undefined &&
    isNewerVersion(latestRegistryVersion, installedVersion);
  const performUpdate = () => {
    if (!acpInstanceId || !updateAvailable || !isMachineOnline) return;
    setUpdatePending(true);
    agentHost
      .updateAcpRegistryAgent({ agentId: acpInstanceId })
      .then((result) => {
        agentHost.recordRegistryInstalls(result.installed);
      })
      .then(() =>
        agentHost.refreshAgentStatuses(distrosForMachine, { agentKinds: [props.agentKind] }),
      )
      .then(() => toast.success(t`${agent.label} updated to v${latestRegistryVersion}.`))
      .catch((error) =>
        toast.danger(error instanceof Error ? error.message : t`Unable to update ${agent.label}.`),
      )
      .finally(() => setUpdatePending(false));
  };

  const performBinaryUpdate = (status: AgentStatus) => {
    if (!isMachineOnline) return;
    const scope = statusUpdateScope(status);
    const envKey = statusEnvKey(status);
    const envName = isRemoteMachine ? "" : envLabelForStatus(status);
    const previousVersion = status.version;
    setBinaryUpdatePendingEnvKeys((current) => new Set(current).add(envKey));
    agentHost
      .updateAgentBinary({
        agentKind: props.agentKind,
        envKind: scope.envKind,
        ...(scope.wslDistro ? { wslDistro: scope.wslDistro } : {}),
      })
      .then(async (result) => {
        if (result.ok) {
          setRedetectingEnvKeys((current) => new Set(current).add(envKey));
          try {
            const pools = await agentHost.refreshAgentStatuses(wslDistros, {
              agentKinds: [props.agentKind],
              envs: [scopeEnvForStatus(status)],
            });
            const newVersion = findStatusForTarget(
              pools,
              props.agentKind,
              scopeEnvForStatus(status),
            )?.version;
            if (newVersion && newVersion === previousVersion) {
              toast.success(
                envName
                  ? t`${agent.label} (${envName}) is already up to date.`
                  : t`${agent.label} is already up to date.`,
              );
            } else if (newVersion) {
              toast.success(
                envName
                  ? t`${agent.label} (${envName}) updated to v${newVersion}.`
                  : t`${agent.label} updated to v${newVersion}.`,
              );
            } else {
              toast.success(
                envName ? t`${agent.label} (${envName}) updated.` : t`${agent.label} updated.`,
              );
            }
          } finally {
            setRedetectingEnvKeys((current) => {
              const next = new Set(current);
              next.delete(envKey);
              return next;
            });
          }
          return;
        }
        const detail = localizeCatalogMessage(result.output?.trim() ?? "");
        const detailText = detail ? detail.slice(0, 240) : "";
        toast.danger(
          detail
            ? envName
              ? t`Unable to update ${agent.label} (${envName}): ${detailText}`
              : t`Unable to update ${agent.label}: ${detailText}`
            : envName
              ? t`Unable to update ${agent.label} (${envName}).`
              : t`Unable to update ${agent.label}.`,
        );
      })
      .catch((error) =>
        toast.danger(
          error instanceof Error
            ? error.message
            : envName
              ? t`Unable to update ${agent.label} (${envName}).`
              : t`Unable to update ${agent.label}.`,
        ),
      )
      .finally(() =>
        setBinaryUpdatePendingEnvKeys((current) => {
          const next = new Set(current);
          next.delete(envKey);
          return next;
        }),
      );
  };

  const installAgentInEnvironment = (status: AgentStatus) => {
    if (!nativeRegistryEntry || !isMachineOnline) return;
    const envKey = statusEnvKey(status);
    const project = machineProject;
    const targetHost = agentHost;
    setInstallPendingEnvKey(envKey);
    const opened = runAgentInstallCommand({
      label: agent.label,
      command: nativeRegistryEntry.installCommand,
      ...(project ? { project } : {}),
      onCommandComplete: (exitCode) => {
        const clearPending = () =>
          setInstallPendingEnvKey((current) => (current === envKey ? undefined : current));
        if (exitCode !== 0) {
          clearPending();
          return;
        }
        void targetHost
          .rediscoverAgents(distrosForHost(status.envKind, status.envDistro), {
            agentKinds: [props.agentKind],
            envs: [scopeEnvForStatus(status)],
          })
          .catch(() => undefined)
          .finally(clearPending);
      },
    });
    if (!opened) setInstallPendingEnvKey(undefined);
  };

  // Providers whose tile hosts several independently installed runtimes
  // (e.g. a provider's CLI alongside a separate chat runtime) declare them as
  // runtime slots. Completing a half-installed one is the same action the
  // Agent Registry card offers, surfaced on the row that already owns this
  // environment rather than in a panel only this provider would render.
  const panelOwnsInstallRows =
    providerEntry?.settingsPanel !== undefined && providerEntry.ownsInstallRows === true;
  const runtimeSlots = panelOwnsInstallRows
    ? undefined
    : (providerEntry?.settingsRuntimeSlots ?? providerEntry?.runtimeSlots);

  const installRuntimeInEnvironment = (
    status: AgentStatus,
    option: NativeAgentRuntimeInstallOption,
  ) => {
    if (!isMachineOnline) return;
    const envKey = statusEnvKey(status);
    const target = scopeEnvForStatus(status);
    const targetHost = agentHost;
    const targetProject = machineProject;
    const targetDistros = distrosForHost(status.envKind, status.envDistro);
    const markPending = (pending: boolean) =>
      setRuntimeInstallPendingEnvKeys((current) => {
        const next = new Set(current);
        if (pending) next.add(envKey);
        else next.delete(envKey);
        return next;
      });
    const refresh = () => {
      const scope = { agentKinds: [props.agentKind], envs: [target] };
      return option.installCommand
        ? targetHost.rediscoverAgents(targetDistros, scope)
        : targetHost.refreshAgentStatuses(targetDistros, scope);
    };

    markPending(true);
    const finish = () => {
      void (async () => {
        const runtimeRegistryAgentId = option.registryAgentId;
        if (runtimeRegistryAgentId) {
          const result = await targetHost.installAcpRegistryAgent({
            agentId: runtimeRegistryAgentId,
            target,
          });
          targetHost.recordRegistryInstalls(result.installed);
        }
        await refresh();
      })()
        .catch((error: unknown) =>
          toast.danger(
            error instanceof Error ? error.message : t`Unable to install ${agent.label}.`,
          ),
        )
        .finally(() => markPending(false));
    };

    if (!option.installCommand) {
      finish();
      return;
    }
    const opened = runAgentInstallCommand({
      label: agent.label,
      command: option.installCommand,
      ...(targetProject ? { project: targetProject } : {}),
      // Keep the loader on through detection so the row does not flash back to
      // "Install" before the freshly-written binary is confirmed.
      onCommandComplete: (exitCode) => {
        if (exitCode !== 0) {
          markPending(false);
          return;
        }
        finish();
      },
    });
    if (!opened) markPending(false);
  };

  const runtimesForStatus = (status: AgentStatus): AgentEnvironmentRuntimes | undefined => {
    if (!runtimeSlots) return undefined;
    const entry = combinedRuntimeUpdates.entryFor(status);
    const [installOption] = availableRuntimeInstallOptions(runtimeSlots, status);
    const badge = runtimeSlots.runtimes.find((slot) => slot.id === installOption?.id)?.badge;
    // A stale runtime is only worth an update action once nothing is missing —
    // otherwise the install reconciles both in one step. One action covers
    // every stale runtime, so it only claims a version when exactly one is
    // behind.
    const stale = installOption ? [] : entry.runtimes.filter((runtime) => runtime.updateAvailable);
    const staleVersion = stale.length === 1 ? stale[0]!.latestVersion : undefined;
    return {
      summary: runtimeStateSummaryText(runtimeSlots, status, (descriptor) => t(descriptor)),
      ...(installOption
        ? {
            install: {
              label: badge ? t`Install ${badge}` : t(installOption.installLabel(undefined)),
              isPending: runtimeInstallPendingEnvKeys.has(statusEnvKey(status)),
              onInstall: () => installRuntimeInEnvironment(status, installOption),
            },
          }
        : {}),
      ...(stale.length > 0
        ? {
            update: {
              ...(staleVersion ? { label: `v${staleVersion}` } : {}),
              isPending: entry.pending,
              onUpdate: () => void combinedRuntimeUpdates.updateStatus(status),
            },
          }
        : {}),
    };
  };

  const collectRowAuthMethods = (rowStatus: AgentStatus) => {
    if (!usePerEnvAuthRows) return [];
    const agentMethods =
      rowStatus.authMethods?.filter(isAgentAuthMethod) ??
      (sharedAgentAuthMethod ? [sharedAgentAuthMethod] : []);
    const terminalMethod = rowStatus.loginCommand
      ? (findTerminalAuthMethodForStatus(rowStatus) ??
        sharedTerminalAuthMethod ?? {
          id: "terminal-login",
          name: t`Login`,
          type: "terminal" as const,
        })
      : undefined;
    if (shouldPreferTerminalLogin(rowStatus) && terminalMethod) return [terminalMethod];
    if (agentMethods.length > 0) return agentMethods;
    return terminalMethod ? [terminalMethod] : [];
  };

  const runtimesForSlot = (
    status: AgentStatus,
    slot: NativeAgentRuntimeSlot,
  ): AgentEnvironmentRuntimes => {
    const detection = detectAgentRuntime(slot, status);
    const entry = combinedRuntimeUpdates.entryFor(status);
    const runtimeUpdate = entry.runtimes.find((runtime) => runtime.id === slot.id);
    const installOption = runtimeSlots
      ? availableRuntimeInstallOptions(runtimeSlots, status).find((option) => option.id === slot.id)
      : undefined;
    const badge = slot.badge;
    return {
      summary: detection.installed
        ? detection.version
          ? `v${detection.version}`
          : badge
        : t`not installed`,
      ...(installOption
        ? {
            install: {
              label: t`Install ${badge}`,
              isPending: runtimeInstallPendingEnvKeys.has(statusEnvKey(status)),
              onInstall: () => installRuntimeInEnvironment(status, installOption),
            },
          }
        : {}),
      ...(runtimeUpdate?.updateAvailable && detection.installed
        ? {
            update: {
              ...(runtimeUpdate.latestVersion ? { label: `v${runtimeUpdate.latestVersion}` } : {}),
              isPending: entry.pending,
              onUpdate: () => void combinedRuntimeUpdates.updateStatus(status),
            },
          }
        : {}),
    };
  };

  const renderEnvironmentRow = (
    status: AgentStatus,
    options?: { slot?: NativeAgentRuntimeSlot },
  ) => {
    const envKey = statusEnvKey(status);
    const slot = options?.slot;
    const rowStatus = slot ? statusForRuntimeVariant(status, slot.id) : status;
    const rowKey = authRowKey(rowStatus);
    const methods = collectRowAuthMethods(rowStatus);
    const rowMetadata =
      providerAccount && rowStatus.authState === "authenticated"
        ? providerAccount
        : rowStatus.providerMetadata;
    const accountRuntimeId = runtimeSlots?.accountRuntimeId ?? runtimeSlots?.runtimes[0]?.id;
    const showAccountProbe = !slot || slot.id === accountRuntimeId;
    return (
      <AgentEnvironmentRow
        key={`${status.kind}-${envKey}${slot ? `:${slot.id}` : ""}`}
        {...(slot ? { title: slot.badge } : {})}
        {...(showAccountProbe ? { accountMetadata: providerAccount } : {})}
        runtimes={slot ? runtimesForSlot(status, slot) : runtimesForStatus(status)}
        acpInstanceId={acpInstanceId}
        agentLabel={agent.label}
        authMethods={methods}
        authPending={authPendingEnvKey === rowKey}
        binaryUpdatePending={binaryUpdatePendingEnvKeys.has(envKey)}
        canLogout={statusHasAuthenticatedLogout(rowStatus, acpInstanceId)}
        isDisabled={!isMachineOnline}
        includeAuthFallback={includeAuthFallbackMetadata}
        isRedetecting={redetectingEnvKeys.has(envKey)}
        latestBinaryVersion={hasCombinedRuntimeUpdates ? undefined : latestBinaryVersion}
        livePlan={resolveLivePlanLabel(rowMetadata, providerUsage)}
        pendingMessage={authPendingEnvKey === rowKey ? authPendingMessage : undefined}
        status={rowStatus}
        onLogin={(method) => {
          if (isAgentAuthMethod(method)) {
            authenticateAgent({ status: rowStatus, method });
            return;
          }
          runTerminalLogin(rowStatus, method);
        }}
        onLogout={() => logoutAgent(rowStatus)}
        onUpdate={() => performBinaryUpdate(status)}
      />
    );
  };

  const renderInstallableEnvironmentRow = (status: AgentStatus) => {
    const envKey = statusEnvKey(status);
    return (
      <AgentInstallEnvironmentRow
        key={`${status.kind}-${envKey}-install`}
        agentLabel={agent.label}
        installPending={installPendingEnvKey === envKey}
        isDisabled={!isMachineOnline}
        status={status}
        onInstall={installAgentInEnvironment}
      />
    );
  };

  const environmentRows = (
    <>
      {installedStatuses.flatMap((status) =>
        runtimeSlots?.separateEnvironmentRows && status.runtimeVariants
          ? runtimeSlots.runtimes.map((slot) => renderEnvironmentRow(status, { slot }))
          : [renderEnvironmentRow(status)],
      )}
      {installableStatuses.map(renderInstallableEnvironmentRow)}
      {installedStatuses.length === 0 && installableStatuses.length === 0 ? (
        <NoMachineStatusRow
          machine={selectedMachine}
          agentKind={props.agentKind}
          wslDistros={wslDistros}
          agentHost={agentHost}
        />
      ) : null}
      {isRemoteMachine ? <RemoteMachineNotice machine={selectedMachine} /> : null}
      <MachineAttentionHint machineIds={othersNeedingAttention} machines={machines} />
    </>
  );

  return (
    <AgentSettingsHostProvider host={settingsHost}>
      <div className="mx-auto max-w-[720px]">
        <div className={panelOwnsInstallRows ? "mb-2" : "mb-6"}>
          <AgentHeader
            agent={agent}
            isDisabled={isDisabled}
            updateAvailable={updateAvailable}
            updatePending={updatePending}
            latestRegistryVersion={latestRegistryVersion}
            toggleDisabled={
              !isHostSettingsReady ||
              binaryUpdatePendingEnvKeys.size > 0 ||
              combinedRuntimeEntries.some(({ entry }) => entry.pending)
            }
            onPerformUpdate={performUpdate}
            onSetAgentDisabled={handleSetAgentDisabled}
            refreshButton={refreshButton}
          />

          {panelOwnsInstallRows ? null : (
            <div className="space-y-0.5 border-t border-border/10 pt-3">{environmentRows}</div>
          )}
        </div>

        <div className="space-y-4">
          {providerEntry?.settingsPanel ? (
            <providerEntry.settingsPanel
              key={settingsHost.key}
              agentKind={props.agentKind}
              statuses={installedStatuses}
              hostStatuses={hostEnvStatuses}
              workspaceIsClientDevice={workspaceIsClientDevice}
              wslDistros={distrosForMachine}
              onOpenProfile={props.onOpenProfile}
            />
          ) : null}

          {/* Panels that own auth UI (e.g. OpenCode's per-AI-provider sign-in)
            make the generic single sign-in row redundant. */}
          {hasAuthSettings && providerEntry?.ownsAuthUi !== true && (
            <div className="space-y-2">
              {envVarAuthMethod && acpInstanceId ? (
                <ContentSurface
                  variant="row"
                  className="flex items-start justify-between gap-4 px-3 py-2 text-foreground"
                >
                  <div className="flex min-w-0 items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium">{envVarAuthMethod.name}</p>
                      <p className="text-xs text-muted">
                        <Trans>Saved credentials are shared across all machines.</Trans>
                      </p>
                      <div className="mt-3 flex flex-col gap-2">
                        {envVarAuthMethod.vars.map((variable) => {
                          const hasAuthValue = Object.prototype.hasOwnProperty.call(
                            authValues,
                            variable.name,
                          );
                          const allEnvVarSaved =
                            missingAuthStatuses.length === 0 && installedStatuses.length > 0;
                          return (
                            <Input
                              key={variable.name}
                              aria-label={variable.label ?? variable.name}
                              className="w-full"
                              placeholder={variable.label ?? variable.name}
                              type={
                                variable.secret === false || (!hasAuthValue && allEnvVarSaved)
                                  ? "text"
                                  : "password"
                              }
                              value={
                                hasAuthValue
                                  ? (authValues[variable.name] ?? "")
                                  : allEnvVarSaved
                                    ? SAVED_CREDENTIAL_MASK
                                    : ""
                              }
                              onFocus={() => {
                                if (allEnvVarSaved && !hasAuthValue) {
                                  setAuthValues((current) => ({
                                    ...current,
                                    [variable.name]: "",
                                  }));
                                }
                              }}
                              onBlur={(event) => {
                                if (!allEnvVarSaved) return;
                                if (
                                  event.relatedTarget instanceof HTMLElement &&
                                  event.relatedTarget.closest("[data-acp-auth-save]")
                                ) {
                                  return;
                                }
                                setAuthValues((current) => {
                                  if (
                                    !Object.prototype.hasOwnProperty.call(current, variable.name)
                                  ) {
                                    return current;
                                  }
                                  const next = { ...current };
                                  delete next[variable.name];
                                  return next;
                                });
                              }}
                              onChange={(event) =>
                                setAuthValues((current) => ({
                                  ...current,
                                  [variable.name]: event.target.value,
                                }))
                              }
                            />
                          );
                        })}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-row items-center gap-2">
                    <Button
                      size="sm"
                      variant="tertiary"
                      isIconOnly
                      aria-label={t`Save`}
                      isDisabled={!canSaveEnvAuth || !isMachineOnline}
                      isPending={authPending}
                      data-acp-auth-save=""
                      onPress={saveEnvAuth}
                    >
                      <Save className="size-4" />
                    </Button>
                    {!usePerEnvAuthRows && (
                      <Button
                        size="sm"
                        variant="tertiary"
                        isIconOnly
                        aria-label={t`Logout`}
                        isDisabled={!isMachineOnline}
                        isPending={authPending}
                        onPress={clearEnvVarCredentials}
                      >
                        <LogOut className="size-4 text-danger" />
                      </Button>
                    )}
                  </div>
                </ContentSurface>
              ) : null}

              {!usePerEnvAuthRows &&
              !showEnvVarOnly &&
              (agentAuth || loginStatus || logoutStatuses.length > 0) ? (
                <div className="flex items-start justify-between gap-4 py-1">
                  <div className="flex min-w-0 items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <p className={`text-sm font-medium ${authMissing ? "text-warning" : ""}`}>
                        {authMissing ? (
                          <AlertTriangle className="mr-1.5 inline size-4 -translate-y-px text-warning" />
                        ) : null}
                        {authMissing ? t`Login required` : t`Authentication`}
                      </p>
                      <p className="text-xs text-muted truncate">
                        {authPendingMessage ??
                          (authMissing
                            ? `${missingAuthLabel ? `${t`${missingAuthLabel} needs authentication.`} ` : ""}${
                                envVarAuthMethod
                                  ? agentAuth
                                    ? t`Complete ${agentAuth.method.name} sign-in or save ${envVarAuthMethod.name} credentials.`
                                    : t`Save ${envVarAuthMethod.name} credentials.`
                                  : agentAuth
                                    ? t`Complete ${agentAuth.method.name} sign-in.`
                                    : loginCommandDisplay
                                      ? t`Run ${loginCommandDisplay} to sign in.`
                                      : t`Sign in with the agent CLI.`
                              }`
                            : t`Credentials are configured.`)}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-2">
                    {agentAuth && supportsAcpAgentAuth ? (
                      (agentAuthEntries.length > 0 ? agentAuthEntries : [agentAuth]).map(
                        (entry, index) => (
                          <Button
                            key={`${entry.status.kind}-${entry.status.envKind ?? "native"}-${entry.status.envDistro ?? index}`}
                            size="sm"
                            variant="tertiary"
                            className="h-7 min-h-7 gap-1 px-2 text-[11px]"
                            isDisabled={!isMachineOnline}
                            isPending={authPending}
                            onPress={() => authenticateAgent(entry)}
                          >
                            <LogIn className="size-3" />
                            {authMissing ? t`Login` : t`Re-login`}
                          </Button>
                        ),
                      )
                    ) : loginStatus && loginCommand ? (
                      <Button
                        size="sm"
                        variant="tertiary"
                        className="h-7 min-h-7 gap-1 px-2 text-[11px]"
                        isDisabled={!isMachineOnline}
                        onPress={() => runTerminalLogin(loginStatus, terminalLoginMethod)}
                      >
                        <LogIn className="size-3" />
                        {authMissing ? t`Login` : t`Re-login`}
                      </Button>
                    ) : null}
                    {logoutStatuses.map((status, index) => (
                      <Button
                        key={`${status.kind}-${status.envKind ?? "native"}-${status.envDistro ?? index}-logout`}
                        size="sm"
                        variant="tertiary"
                        className="h-7 min-h-7 gap-1 px-2 text-[11px]"
                        isDisabled={!isMachineOnline}
                        isPending={authPending}
                        onPress={() => logoutAgent(status)}
                      >
                        <LogOut className="size-3 text-danger" />
                        <Trans>Logout</Trans>
                      </Button>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </div>

        <div className={`transition-opacity ${isDisabled ? "pointer-events-none opacity-40" : ""}`}>
          {defs.length > 0 && (
            <div className="mt-6">
              {defs.map((def) => (
                <AgentSettingRow key={def.key} agentKind={agent.kind} def={def} />
              ))}
            </div>
          )}

          <ModelVisibilityDropdown
            agent={agent}
            {...(providerEntry?.runtimeSlots ? { runtimeSlots: providerEntry.runtimeSlots } : {})}
          />
        </div>

        <NativeMcpSettings agentKind={agent.kind} statuses={installedStatuses} />

        <HookPluginSettings
          key={settingsHost.key}
          agentKind={agent.kind}
          agentLabel={agent.label}
          statuses={installedStatuses}
        />
      </div>
    </AgentSettingsHostProvider>
  );
}

export function AgentSettingsEmpty() {
  const { t } = useLingui();
  return (
    <SettingsPage title={t`Agents`} bodyClassName="">
      <p className="text-sm text-muted">
        <Trans>No agents installed.</Trans>
      </p>
    </SettingsPage>
  );
}
