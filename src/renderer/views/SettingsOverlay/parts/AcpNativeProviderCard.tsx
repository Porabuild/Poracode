import { Button, Card, toast } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { AlertTriangle, ArrowUpCircle, CheckCircle2, Download, Link, LogIn } from "lucide-react";
import {
  type AcpRegistryAgent,
  type AcpRegistryInstallTarget,
  type AgentStatus,
  type AgentStatusesResponse,
  type Project,
  type RefreshAgentScope,
  type RefreshAgentScopeEnv,
} from "@/shared/contracts";
import { isNewerVersion } from "@/shared/agents/updateResolver";
import { readBridge } from "@/renderer/bridge";
import { runAgentInstallCommand } from "@/renderer/actions/agentLoginActions";
import type { HostAgentStatusPools } from "@/renderer/hooks/useHostAgentStatuses";
import type { MachineDescriptor } from "@/renderer/state/machines";
import {
  findAgentAuthMethodForStatus,
  findStatusForTarget,
  findTerminalAuthMethodForStatus,
  scopeEnvForStatus,
  shouldPreferTerminalLogin,
} from "@/renderer/utils/acpRegistryAuth";
import { PixelLoader } from "@/renderer/components/common";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import { CombinedRuntimeVersionList } from "@/renderer/components/providers/CombinedRuntimeVersionList";
import {
  type AgentManagementHost,
  hostScopedKey,
} from "@/renderer/components/providers/settings/agentManagementHost";
import type { useCombinedProviderRuntimeUpdates } from "@/renderer/components/providers/useCombinedProviderRuntimeUpdates";
import { getProviderManifest } from "@/renderer/components/providers/providerManifest";
import type { NativeAgentRegistryEntry } from "./agentRegistryNative";
import {
  availableRuntimeInstallOptions,
  detectAgentRuntime,
  installedRuntimeIds,
  runtimeSummaryText,
  type NativeAgentRuntimeSlot,
} from "./nativeAgentRuntimes";
import { NativeAgentActionControl } from "./NativeAgentActionControl";
import { RegistryCardTitle, RegistryTag } from "./AcpRegistryAgentCard";

interface AcpNativeProviderCardProps {
  agent: NativeAgentRegistryEntry;
  agentHost: AgentManagementHost;
  agents: readonly AcpRegistryAgent[];
  authenticateAgent: (
    agentId: string,
    methodId: string,
    status: AgentStatus,
    agentKind?: string,
  ) => void;
  clearMachineError: (machineId?: string, hostKey?: string) => void;
  combinedRuntimeUpdates: ReturnType<typeof useCombinedProviderRuntimeUpdates>;
  distrosForHost: (targetHost: AgentManagementHost, env: RefreshAgentScopeEnv) => string[];
  isMachineOnline: boolean;
  machineProject: Project | undefined;
  markPendingAgent: (key: string, pending: boolean) => void;
  nativeLatestVersions: Readonly<Record<string, string>>;
  pendingAgentKeys: ReadonlySet<string>;
  pendingAuthKeys: ReadonlySet<string>;
  requestStatusRefresh: (options?: {
    reset?: boolean;
    scope?: RefreshAgentScope;
    host?: AgentManagementHost;
    distros?: string[];
    rediscover?: boolean;
  }) => Promise<HostAgentStatusPools>;
  runTerminalLogin: (input: {
    agentKind: string;
    agentId: string;
    status: AgentStatus;
    loginCommand: string;
    env?: Record<string, string>;
    project?: Project;
  }) => void;
  scopedStatuses: readonly AgentStatus[];
  selectedMachine: MachineDescriptor;
  setMachineError: (message: string, machineId?: string) => void;
  wslDistro: string | undefined;
  onOpenAgentSettings?: ((kind: string) => void) | undefined;
}

/**
 * Pure version label for a native agent card. Shows the installed version when
 * the agent is detected locally; otherwise the latest version published on npm
 * (fetched lazily in the background by the parent — see `nativeLatestVersions`).
 * Renders nothing when neither exists (e.g. installer-only agents with no npm
 * package, like Antigravity).
 */
function NativeAgentVersionLabel(props: {
  installedVersion: string | undefined;
  latestNpmVersion: string | undefined;
}) {
  if (props.installedVersion) return <span>v{props.installedVersion}</span>;
  if (props.latestNpmVersion) {
    return (
      <span>
        v{props.latestNpmVersion}{" "}
        <span className="text-muted/60">
          <Trans>available</Trans>
        </span>
      </span>
    );
  }
  return null;
}

interface InstallTarget {
  id: string;
  label: string;
  project?: Project;
  registryTarget: AcpRegistryInstallTarget;
}

interface NativeInstallAction extends InstallTarget {
  command?: string | ((project: Project, targetVersion?: string) => string);
  registryAgentId?: string;
  verifyRuntimeId?: string;
}

interface CombinedRuntimeUpdateAction {
  id: string;
  label: string;
  status: AgentStatus;
}

interface NativeRuntimeUpdateAction extends NativeInstallAction {
  status: AgentStatus;
  slot: NativeAgentRuntimeSlot;
  expectedRegistryVersion?: string;
}

export function AcpNativeProviderCard(props: AcpNativeProviderCardProps) {
  const {
    agent,
    agentHost,
    agents,
    authenticateAgent,
    clearMachineError,
    combinedRuntimeUpdates,
    distrosForHost,
    isMachineOnline,
    machineProject,
    markPendingAgent,
    nativeLatestVersions,
    pendingAgentKeys,
    pendingAuthKeys,
    requestStatusRefresh,
    runTerminalLogin,
    scopedStatuses,
    selectedMachine,
    setMachineError,
    wslDistro,
  } = props;
  const { t } = useLingui();
  const manifestLabel = getProviderManifest(agent.id)?.label;
  const agentLabel = manifestLabel ? t(manifestLabel) : agent.id;
  const status = scopedStatuses.find(
    (candidate) => candidate.kind === agent.id && candidate.installed,
  );
  const isInstalled = status !== undefined;
  const authStatuses = status ? [status] : [];
  const runtimeSlots = agent.runtimeSlots;
  const installedRuntimes = runtimeSlots
    ? installedRuntimeIds(runtimeSlots, authStatuses)
    : undefined;
  const missingAuthStatus = status?.authState === "missing" ? status : undefined;
  const agentAuthMethod =
    missingAuthStatus && !shouldPreferTerminalLogin(missingAuthStatus)
      ? findAgentAuthMethodForStatus(missingAuthStatus)
      : undefined;
  const loginCommand = missingAuthStatus?.loginCommand;
  const terminalAuthMethod = findTerminalAuthMethodForStatus(missingAuthStatus);
  const loginProject = machineProject;
  const nativeAuthKey = `${selectedMachine.id}\0${agent.id}`;
  const isAuthPending = pendingAuthKeys.has(nativeAuthKey);
  const runLogin =
    agentAuthMethod && missingAuthStatus
      ? () => authenticateAgent(agent.id, agentAuthMethod.id, missingAuthStatus, agent.id)
      : loginCommand && missingAuthStatus
        ? () =>
            runTerminalLogin({
              agentKind: agent.id,
              agentId: agent.id,
              status: missingAuthStatus,
              loginCommand,
              ...(terminalAuthMethod?.env ? { env: terminalAuthMethod.env } : {}),
              ...(loginProject ? { project: loginProject } : {}),
            })
        : undefined;
  const registryTarget: AcpRegistryInstallTarget = selectedMachine.ref.env;
  const installTargets: InstallTarget[] =
    runtimeSlots !== undefined || !isInstalled
      ? [
          {
            id: selectedMachine.id,
            label: selectedMachine.label,
            ...(machineProject ? { project: machineProject } : {}),
            registryTarget,
          },
        ]
      : [];

  const installActions: NativeInstallAction[] = runtimeSlots
    ? installTargets.flatMap((target) => {
        return availableRuntimeInstallOptions(runtimeSlots, status).map((option) => {
          return {
            ...target,
            id: `${target.id}:${option.id}`,
            label: t(option.installLabel(undefined)),
            ...(option.installCommand ? { command: option.installCommand } : {}),
            ...(option.installCommand && runtimeSlots.unifiedAgent
              ? { verifyRuntimeId: option.commandRuntimeId ?? option.id }
              : {}),
            ...(option.registryAgentId ? { registryAgentId: option.registryAgentId } : {}),
          };
        });
      })
    : installTargets.map((target) => ({
        ...target,
        command: agent.installCommand,
        label: t`Install`,
      }));
  // One update control per updatable runtime, so each keeps its own labels.
  const runtimeUpdateGroups = (runtimeSlots?.runtimes ?? []).flatMap((slot) => {
    const update = slot.update;
    if (!update || !status) return [];
    const registryAgent = update.registryAgentId
      ? agents.find((candidate) => candidate.id === update.registryAgentId)
      : undefined;
    if (
      runtimeSlots?.unifiedAgent &&
      runtimeSlots.runtimes.some((runtime) => !detectAgentRuntime(runtime, status).installed)
    ) {
      return [];
    }
    if (!update.canUpdate(status, registryAgent)) return [];
    const action: NativeRuntimeUpdateAction = {
      id: `${slot.id}-update:${status.envKind ?? "native"}:${status.envDistro ?? ""}`,
      label: t(update.actionLabel(undefined)),
      status,
      slot,
      ...(machineProject ? { project: machineProject } : {}),
      registryTarget,
      ...(update.command
        ? {
            command: (targetProject: Project, targetVersion?: string) =>
              update.command?.(status, targetProject, targetVersion) ?? "",
          }
        : {}),
      ...(update.registryAgentId ? { registryAgentId: update.registryAgentId } : {}),
      ...(registryAgent ? { expectedRegistryVersion: registryAgent.version } : {}),
    };
    return [{ slot, update, actions: [action] }];
  });
  const combinedEntry = status ? combinedRuntimeUpdates.entryFor(status) : undefined;
  const combinedUpdateActions: CombinedRuntimeUpdateAction[] =
    status &&
    combinedEntry?.updateAvailable &&
    (!runtimeSlots || availableRuntimeInstallOptions(runtimeSlots, status).length === 0)
      ? [
          {
            id: `combined-update:${status.envKind ?? "native"}:${status.envDistro ?? ""}`,
            label: t`Update`,
            status,
          },
        ]
      : [];
  const combinedUpdatePending = combinedEntry?.pending ?? false;

  const runInstallTarget = (target: NativeInstallAction | undefined) => {
    if (!target || !isMachineOnline) return;
    const targetMachine = selectedMachine;
    const targetHost = agentHost;
    const actionKey = `${targetMachine.id}\0${agent.id}`;
    clearMachineError(targetMachine.id);
    markPendingAgent(actionKey, true);
    const clearPending = () => markPendingAgent(actionKey, false);
    const finishInstall = () => {
      void (async () => {
        let installError: Error | undefined;
        let response: Pick<AgentStatusesResponse, "windows" | "wsl"> | undefined;
        let statusBeforeRegistry: AgentStatus | undefined;
        const targetEnv = target.registryTarget;
        const targetDistros = distrosForHost(targetHost, targetEnv);
        if (target.verifyRuntimeId) {
          const detected = await requestStatusRefresh({
            reset: false,
            host: targetHost,
            distros: targetDistros,
            rediscover: true,
            scope: { agentKinds: [agent.id] },
          });
          const detectedStatus = findStatusForTarget(detected, agent.id, targetEnv);
          if (!detectedStatus?.runtimeVariants?.[target.verifyRuntimeId]?.installed) {
            throw new Error(t`Unable to refresh ${agentLabel} status.`);
          }
          statusBeforeRegistry = detectedStatus;
        }
        try {
          const registrySlot = runtimeSlots?.runtimes.find(
            (slot) => slot.registryAgentId === target.registryAgentId,
          );
          const registryAgentId = target.registryAgentId;
          if (registryAgentId) {
            const payload = {
              agentId: registryAgentId,
              target: targetEnv,
            };
            const registryInstalled = registrySlot
              ? detectAgentRuntime(registrySlot, statusBeforeRegistry).installed
              : false;
            const result = registryInstalled
              ? await targetHost.updateAcpRegistryAgent(payload)
              : await targetHost.installAcpRegistryAgent(payload);
            targetHost.recordRegistryInstalls(result.installed);
          }
        } catch (installFailure) {
          installError =
            installFailure instanceof Error ? installFailure : new Error(String(installFailure));
        }
        try {
          response = await requestStatusRefresh({
            reset: false,
            host: targetHost,
            distros: targetDistros,
            rediscover: target.command !== undefined,
            scope: { agentKinds: [agent.id] },
          });
        } catch (refreshFailure) {
          if (installError === undefined) throw refreshFailure;
        }
        if (installError !== undefined) throw installError;
        const refreshed = response ? findStatusForTarget(response, agent.id, targetEnv) : undefined;
        // One unified action reconciles the whole agent: with the missing
        // runtime installed, the combined updater brings any stale runtime
        // current (toast stays silent — this is an install action).
        if (refreshed && combinedRuntimeUpdates.entryFor(refreshed).supported) {
          await combinedRuntimeUpdates.updateStatus(refreshed, {
            toast: false,
          });
        } else if (runtimeSlots?.unifiedAgent && !refreshed) {
          throw new Error(t`Unable to refresh ${agentLabel} status.`);
        }
      })()
        .catch((err: unknown) =>
          setMachineError(err instanceof Error ? err.message : String(err), targetMachine.id),
        )
        .finally(clearPending);
    };
    if (!target.command) {
      finishInstall();
      return;
    }
    const opened = runAgentInstallCommand({
      label: agentLabel,
      command: target.command,
      ...(target.project ? { project: target.project } : {}),
      // Re-detect once the installer exits so the card flips to "Detected"
      // without the user manually refreshing, mirroring the ACP install flow.
      // Keep the loader on through the probe so it doesn't flicker back to
      // "Install" before detection confirms the binary.
      onCommandComplete: (exitCode) => {
        if (exitCode === 0) {
          finishInstall();
        } else {
          clearPending();
        }
      },
    });
    if (!opened) clearPending();
  };

  const nativePendingKey = `${selectedMachine.id}\0${agent.id}`;
  const isNativePending = pendingAgentKeys.has(nativePendingKey);

  const runRuntimeUpdate = (action: NativeRuntimeUpdateAction | undefined) => {
    if (!action || !isMachineOnline) return;
    const update = action.slot.update;
    if (!update) return;
    const targetMachine = selectedMachine;
    const targetHost = agentHost;
    const npmPackage = update.npmPackage;
    const command = action.command;
    if (npmPackage && typeof command === "function") {
      void targetHost
        .getLatestAgentVersion({ agentKind: action.status.kind, npmPackage })
        .then((result) => {
          const targetVersion = result.version;
          const installedVersion = detectAgentRuntime(action.slot, action.status).version;
          if (!targetVersion) {
            setMachineError(t`Unable to update ${agentLabel}.`, targetMachine.id);
            return;
          }
          if (installedVersion && !isNewerVersion(targetVersion, installedVersion)) {
            toast.success(t(update.upToDateToast));
            return;
          }
          startRuntimeUpdate(
            {
              ...action,
              command: (project: Project) => command(project, targetVersion),
            },
            targetVersion,
          );
        })
        .catch((probeError: unknown) => {
          setMachineError(
            probeError instanceof Error ? probeError.message : t`Unable to update ${agentLabel}.`,
            targetMachine.id,
          );
        });
      return;
    }
    startRuntimeUpdate(action);
  };

  const startRuntimeUpdate = (action: NativeRuntimeUpdateAction, expectedVersion?: string) => {
    const update = action.slot.update;
    if (!update || !isMachineOnline) return;
    const targetMachine = selectedMachine;
    const targetHost = agentHost;
    const actionKey = `${targetMachine.id}\0${agent.id}`;
    const previousVersion = detectAgentRuntime(action.slot, action.status).version;
    clearMachineError(targetMachine.id);
    markPendingAgent(actionKey, true);
    const clearPending = () => markPendingAgent(actionKey, false);
    const updateFailure = update.failureToast
      ? t(update.failureToast)
      : t`Unable to update ${agentLabel}.`;
    const finishUpdate = () => {
      void (async () => {
        let updateError: Error | undefined;
        try {
          if (action.registryAgentId) {
            const result = await targetHost.updateAcpRegistryAgent({
              agentId: action.registryAgentId,
              target: action.registryTarget,
            });
            targetHost.recordRegistryInstalls(result.installed);
          }
        } catch (registryUpdateError) {
          updateError =
            registryUpdateError instanceof Error
              ? registryUpdateError
              : new Error(String(registryUpdateError));
        }
        let response: Pick<AgentStatusesResponse, "windows" | "wsl"> | undefined;
        try {
          const targetEnv = scopeEnvForStatus(action.status);
          response = await requestStatusRefresh({
            reset: false,
            host: targetHost,
            distros: distrosForHost(targetHost, targetEnv),
            rediscover: action.command !== undefined,
            scope: {
              agentKinds: [agent.id],
              envs: [targetEnv],
            },
          });
        } catch (refreshFailure) {
          if (updateError === undefined) throw refreshFailure;
        }
        if (updateError !== undefined) throw updateError;
        const refreshed = response
          ? findStatusForTarget(response, agent.id, action.registryTarget)
          : undefined;
        const refreshedRuntime = detectAgentRuntime(action.slot, refreshed);
        const nextVersion = refreshedRuntime.version;
        if (
          action.expectedRegistryVersion &&
          (!refreshedRuntime.installed || nextVersion !== action.expectedRegistryVersion)
        ) {
          throw new Error(t`Unable to refresh ${agentLabel} status.`);
        }
        if (expectedVersion && (!nextVersion || isNewerVersion(expectedVersion, nextVersion))) {
          throw new Error(updateFailure);
        }
        if (nextVersion && nextVersion !== previousVersion) {
          toast.success(t(update.updatedToast(nextVersion)));
        } else {
          toast.success(t(update.upToDateToast));
        }
      })()
        .catch((err: unknown) =>
          setMachineError(err instanceof Error ? err.message : String(err), targetMachine.id),
        )
        .finally(clearPending);
    };
    if (!action.command) {
      finishUpdate();
      return;
    }
    const opened = runAgentInstallCommand({
      label: t(update.actionLabel(undefined)),
      command: action.command,
      purpose: "update",
      ...(action.project ? { project: action.project } : {}),
      onCommandComplete: (exitCode) => {
        if (exitCode !== 0) {
          setMachineError(updateFailure, targetMachine.id);
          clearPending();
          return;
        }
        finishUpdate();
      },
    });
    if (!opened) clearPending();
  };

  return (
    <Card key={`native-${agent.id}`} className="w-full p-3.5">
      <div className="flex items-start gap-3">
        <ProviderIcon
          kind={agent.id}
          fallbackLabel={agentLabel}
          className={`size-6 shrink-0 rounded-md ${isInstalled ? "!text-foreground !opacity-100" : ""}`}
        />

        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex items-start justify-between gap-4">
            <Card.Header className="flex min-w-0 flex-1 flex-col items-start gap-1 p-0">
              <div className="flex flex-wrap items-center gap-2">
                <RegistryCardTitle
                  label={agentLabel}
                  {...(isInstalled && props.onOpenAgentSettings
                    ? { onOpen: () => props.onOpenAgentSettings?.(agent.id) }
                    : {})}
                />
                {!runtimeSlots || !status ? (
                  <span className="text-xs font-normal tabular-nums text-muted">
                    <NativeAgentVersionLabel
                      installedVersion={status?.version}
                      latestNpmVersion={
                        nativeLatestVersions[
                          hostScopedKey(agentHost.key, JSON.stringify([agent.id, wslDistro]))
                        ]
                      }
                    />
                  </span>
                ) : null}
                <RegistryTag label={t`Native`} />
                {!runtimeSlots?.unifiedAgent &&
                  runtimeSlots?.runtimes.map((slot) => (
                    <RegistryTag
                      key={`${agent.id}-runtime-tag-${slot.id}`}
                      label={t(
                        installedRuntimes?.has(slot.id) ? slot.installedTag : slot.notInstalledTag,
                      )}
                    />
                  ))}
              </div>
              <Card.Description className="line-clamp-2 text-xs text-muted">
                {t(agent.description)}
              </Card.Description>
            </Card.Header>

            <div className="flex shrink-0 flex-col items-end gap-2">
              {isInstalled ? (
                <span className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs text-muted">
                  <CheckCircle2 className="size-3.5 text-success" />
                  <Trans>Detected</Trans>
                </span>
              ) : null}
              <NativeAgentActionControl
                actions={installActions}
                icon={Download}
                label={t`Install`}
                soloLabel={installActions[0]?.label ?? t`Install`}
                pendingLabel={t`Installing`}
                menuLabel={t`${agentLabel} install targets`}
                isPending={isNativePending}
                isDisabled={!isMachineOnline}
                onRun={runInstallTarget}
              />
              {runtimeUpdateGroups.map((group) => (
                <NativeAgentActionControl
                  key={`${agent.id}-runtime-update-${group.slot.id}`}
                  actions={group.actions}
                  icon={ArrowUpCircle}
                  label={t(group.update.buttonLabel)}
                  soloLabel={t(group.update.buttonLabel)}
                  pendingLabel={t`Updating`}
                  menuLabel={t(group.update.menuLabel)}
                  isPending={isNativePending}
                  isDisabled={!isMachineOnline}
                  onRun={runRuntimeUpdate}
                />
              ))}
              <NativeAgentActionControl
                actions={combinedUpdateActions}
                icon={ArrowUpCircle}
                label={t`Update`}
                soloLabel={t`Update`}
                pendingLabel={t`Updating`}
                menuLabel={t`Update`}
                isPending={combinedUpdatePending}
                isDisabled={!isMachineOnline}
                onRun={(action) => {
                  if (!action || !isMachineOnline) return;
                  const targetMachine = selectedMachine;
                  clearMachineError(targetMachine.id);
                  void combinedRuntimeUpdates
                    .updateStatus(action.status, { toast: false })
                    .catch((updateError: unknown) => {
                      setMachineError(
                        updateError instanceof Error ? updateError.message : String(updateError),
                        targetMachine.id,
                      );
                    });
                }}
              />
              {isInstalled && missingAuthStatus ? (
                <div className="flex items-center gap-2 text-xs text-warning">
                  <span className="inline-flex items-center gap-1 whitespace-nowrap">
                    <AlertTriangle className="size-3.5" />
                    <Trans>Sign in required</Trans>
                  </span>
                  {runLogin ? (
                    <Button
                      size="sm"
                      variant="tertiary"
                      isPending={isAuthPending}
                      isDisabled={!isMachineOnline}
                      onPress={runLogin}
                    >
                      {({ isPending }) => (
                        <>
                          {isPending ? <PixelLoader size="xs" /> : <LogIn className="size-3.5" />}
                          {isPending ? t`Signing in` : t`Login`}
                        </>
                      )}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          <Card.Footer className="flex flex-wrap items-start gap-x-4 gap-y-2 p-0 text-xs text-muted">
            <span className="font-medium">
              <Trans>ID: {agent.id}</Trans>
            </span>
            {runtimeSlots && status ? (
              <div className="min-w-0">
                {combinedEntry?.supported ? (
                  <CombinedRuntimeVersionList
                    entry={combinedEntry}
                    className="text-xs"
                    showInstallTarget
                  />
                ) : (
                  <span>
                    {runtimeSummaryText(runtimeSlots, status, (descriptor) => t(descriptor))}
                  </span>
                )}
              </div>
            ) : null}
            <button
              type="button"
              className="inline-flex items-center gap-1 text-muted transition-colors hover:text-foreground"
              onClick={() => void readBridge().openExternal(agent.docsUrl)}
            >
              <Link className="size-3.5" />
              <Trans>Docs</Trans>
            </button>
          </Card.Footer>
        </div>
      </div>
    </Card>
  );
}
