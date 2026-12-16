import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { NativeMcpSettings } from "./parts/NativeMcpSettings";
import { useEffect, useEffectEvent, useMemo, useState, type ReactNode } from "react";
import { Button, toast } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { AlertTriangle, LogIn, LogOut, RefreshCw, Save } from "lucide-react";
import { isNewerVersion } from "@/shared/agents/updateResolver";
import type { AgentStatus } from "@/shared/contracts";
import {
  baseAgentKind,
  extractAcpGenericInstanceId,
  parseAgentProfileKind,
} from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { useAppStore } from "@/renderer/state/appStore";
import { useHostAgentStatusPools } from "@/renderer/hooks/useHostAgentStatuses";
import { useAgentStatusesStore } from "@/renderer/state/agentStatusesStore";
import { useMachines, useSelectedMachine } from "@/renderer/state/machines";
import { buildWslProjectDistrosKey } from "@/renderer/state/projectKeys";
import { isRemoteSession, isWindows } from "@/renderer/bridge";
import { usePairedHostProfiles } from "@/renderer/state/pairedHostProfiles";
import { usePairedHostSettings } from "@/renderer/state/pairedHostSettings";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { findProjectForMachine } from "@/renderer/utils/acpRegistryAuth";
import { Input, PixelLoader } from "@/renderer/components/common";
import { pushEscapeHandler } from "@/renderer/components/layout/overlayEscapeStack";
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
import { useMachineScopedStatuses } from "../machineScope/useMachineScopedStatuses";
import { SAVED_CREDENTIAL_MASK } from "../secretMask";
import { AgentBreadcrumbBar } from "./parts/AgentBreadcrumbBar";
import { AgentHeader } from "./parts/AgentHeader";
import { AgentSettingRow } from "./parts/AgentSettingRow";
import {
  AgentEnvironmentRows,
  useAgentAuthController,
  useAgentRowActions,
} from "./parts/AgentEnvironmentSection";
import { ModelVisibilityDropdown } from "./parts/ModelVisibilityDropdown";
import { HookPluginSettings } from "./parts/HookPluginSettings";

export function SingleAgentSettings(props: {
  agentKind: string;
  onOpenProfile?: (profileKind: string) => void;
  onBackToAgents?: () => void;
  onSelectAgent?: (kind: string) => void;
}) {
  const agentKind = canonicalSettingsAgentKind(props.agentKind);
  return <SingleAgentSettingsBody {...props} agentKind={agentKind} />;
}

function SingleAgentSettingsBody(props: Parameters<typeof SingleAgentSettings>[0]) {
  const { t } = useLingui();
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
  const [updatePending, setUpdatePending] = useState(false);
  const [refreshingAgents, setRefreshingAgents] = useState<string[]>([]);
  const agentStatuses = useAgentStatusesStore((s) => s.agentStatuses);
  const wslAgentStatuses = useAgentStatusesStore((s) => s.wslAgentStatuses);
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
        ? {
            runtimeIds: providerEntry.settingsRuntimeSlots.runtimes.map((slot) => slot.id),
          }
        : {}),
    },
  );
  const combinedRuntimeEntries = installedStatuses.map((status) => ({
    status,
    entry: combinedRuntimeUpdates.entryFor(status),
  }));
  const acpInstanceId = agent ? extractAcpGenericInstanceId(agent.kind) : undefined;
  const agentLabel = agent?.label ?? props.agentKind;
  const handleOpenProfile = props.onOpenProfile ?? props.onSelectAgent;
  const { onBackToAgents } = props;
  const handleEscapeBack = useEffectEvent(() => {
    const active = document.activeElement;
    if (
      active instanceof Element &&
      active.closest(
        'input, textarea, select, [contenteditable="true"], [role="listbox"], [role="menu"]',
      )
    ) {
      const isEmptySidebarSearch =
        Boolean(active.closest('[data-poracode-find-scope="settings"]')) &&
        active instanceof HTMLInputElement &&
        active.value === "";
      if (!isEmptySidebarSearch) return false;
    }
    onBackToAgents?.();
    return true;
  });
  const hasBackToAgents = onBackToAgents !== undefined;

  useEffect(() => {
    if (!hasBackToAgents) return;
    return pushEscapeHandler(() => handleEscapeBack());
  }, [hasBackToAgents]);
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

  const auth = useAgentAuthController({
    agentKind: props.agentKind,
    agentLabel,
    agentHost,
    installedStatuses,
    installedAnywhere,
    machineProject,
    isMachineOnline,
    distrosForMachine,
    distrosForHost,
    acpInstanceId,
    settingsRuntimeSlots: providerEntry?.settingsRuntimeSlots,
  });
  const rowActions = useAgentRowActions({
    agentKind: props.agentKind,
    agentLabel,
    agentHost,
    isMachineOnline,
    isRemoteMachine,
    machineProject,
    wslDistros,
    nativeRegistryEntry,
    distrosForHost,
  });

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

  const withBreadcrumb = (label: string, body: ReactNode) => (
    <div className="mx-auto max-w-[720px]">
      <AgentBreadcrumbBar
        agentKind={props.agentKind}
        agentLabel={label}
        onBackToAgents={props.onBackToAgents}
        onSelectAgent={props.onSelectAgent}
      />
      {body}
    </div>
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
      const profileTitle = `${providerLabel} ${profileInstance.displayName ?? profileInstance.id}`;
      return (
        <AgentSettingsHostProvider host={settingsHost}>
          {withBreadcrumb(
            profileTitle,
            <SettingsPage title={profileTitle} bodyClassName="" actions={refreshButton}>
              <ProfilePanel
                key={settingsHost.key}
                agentKind={props.agentKind}
                statuses={profileStatuses}
                hostStatuses={hostEnvStatuses}
                wslDistros={wslDistros}
                onOpenProfile={handleOpenProfile}
              />
            </SettingsPage>,
          )}
        </AgentSettingsHostProvider>
      );
    }
    if (profileInstance) {
      const profileTitle = profileInstance.displayName ?? profileInstance.id;
      return withBreadcrumb(
        profileTitle,
        <SettingsPage title={profileTitle} bodyClassName="" actions={refreshButton}>
          <p className="text-sm text-muted">
            {profileInstance.enabled === false ? (
              <Trans>Agent is currently disabled</Trans>
            ) : (
              <Trans>
                This provider configuration has no detected runtime on the selected machine.
              </Trans>
            )}
          </p>
        </SettingsPage>,
      );
    }
    return withBreadcrumb(
      props.agentKind,
      <SettingsPage title={t`Agent not found`} bodyClassName="" actions={refreshButton}>
        <p className="text-sm text-muted">
          <Trans>This agent is not installed.</Trans>
        </p>
      </SettingsPage>,
    );
  }

  const defs = (agent.capabilities.settingDefs ?? []).filter(
    (def) => !def.platforms || def.platforms.includes(hostPlatform),
  );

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
        agentHost.refreshAgentStatuses(distrosForMachine, {
          agentKinds: [props.agentKind],
        }),
      )
      .then(() => toast.success(t`${agent.label} updated to v${latestRegistryVersion}.`))
      .catch((error) =>
        toast.danger(error instanceof Error ? error.message : t`Unable to update ${agent.label}.`),
      )
      .finally(() => setUpdatePending(false));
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

  const {
    authValues,
    setAuthValues,
    missingAuthStatuses,
    envVarAuthMethod,
    canSaveEnvAuth,
    authPending,
    saveEnvAuth,
    usePerEnvAuthRows,
    clearEnvVarCredentials,
    agentAuth,
    loginStatus,
    loginCommand,
    logoutStatuses,
    authPendingMessage,
    authMissing,
    missingAuthLabel,
    loginCommandDisplay,
    supportsAcpAgentAuth,
    agentAuthEntries,
    authenticateAgent,
    terminalLoginMethod,
    runTerminalLogin,
    logoutAgent,
    showEnvVarOnly,
    hasAuthSettings,
  } = auth;

  return (
    <AgentSettingsHostProvider host={settingsHost}>
      {withBreadcrumb(
        agent.label,
        <>
          <div className={panelOwnsInstallRows ? "mb-2" : "mb-6"}>
            <AgentHeader
              agent={agent}
              isDisabled={isDisabled}
              updateAvailable={updateAvailable}
              updatePending={updatePending}
              latestRegistryVersion={latestRegistryVersion}
              toggleDisabled={
                !isHostSettingsReady ||
                rowActions.binaryUpdatePendingEnvKeys.size > 0 ||
                combinedRuntimeEntries.some(({ entry }) => entry.pending)
              }
              onPerformUpdate={performUpdate}
              onSetAgentDisabled={handleSetAgentDisabled}
              refreshButton={refreshButton}
            />

            {panelOwnsInstallRows ? null : (
              <div className="space-y-0.5 pt-1">
                <AgentEnvironmentRows
                  agentKind={props.agentKind}
                  agentLabel={agent.label}
                  agentHost={agentHost}
                  installedStatuses={installedStatuses}
                  installableStatuses={installableStatuses}
                  selectedMachine={selectedMachine}
                  machines={machines}
                  othersNeedingAttention={othersNeedingAttention}
                  wslDistros={wslDistros}
                  isMachineOnline={isMachineOnline}
                  isRemoteMachine={isRemoteMachine}
                  acpInstanceId={acpInstanceId}
                  nativeRegistryEntry={nativeRegistryEntry}
                  providerEntry={providerEntry}
                  runtimeSlots={runtimeSlots}
                  combinedRuntimeUpdates={combinedRuntimeUpdates}
                  distrosForMachine={distrosForMachine}
                  wslProjectDistrosKey={wslProjectDistrosKey}
                  auth={auth}
                  actions={rowActions}
                />
              </div>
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
                onOpenProfile={handleOpenProfile}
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

          <div
            className={`transition-opacity ${isDisabled ? "pointer-events-none opacity-40" : ""}`}
          >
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
        </>,
      )}
    </AgentSettingsHostProvider>
  );
}
