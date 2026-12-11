import { useEffect, useState } from "react";
import { toast } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { extractAcpGenericInstanceId } from "@/shared/contracts";
import type {
  AgentProviderMetadata,
  AgentStatus,
  AgentTerminalAuthMethod,
  Project,
  UsageSnapshot,
} from "@/shared/contracts";
import { friendlyError, localizeCatalogMessage } from "@/shared/messages";
import { runAgentInstallCommand, runAgentLoginCommand } from "@/renderer/actions/agentLoginActions";
import { useProviderUsage } from "@/renderer/state/providerUsageStore";
import type { MachineDescriptor } from "@/renderer/state/machines";
import type { AgentManagementHost } from "@/renderer/components/providers/settings/agentManagementHost";
import type { useCombinedProviderRuntimeUpdates } from "@/renderer/components/providers/useCombinedProviderRuntimeUpdates";
import {
  agentAuthTarget,
  envLabelForStatus,
  findAgentAuthMethodInStatuses,
  findStatusForTarget,
  findTerminalAuthMethodForStatus,
  findTerminalAuthMethodInStatuses,
  isAgentAuthMethod,
  scopeEnvForStatus,
  shouldPreferTerminalLogin,
  statusUpdateScope,
} from "@/renderer/utils/acpRegistryAuth";
import type { NativeAgentRegistryEntry } from "../../agentRegistryNative";
import {
  availableRuntimeInstallOptions,
  detectAgentRuntime,
  runtimeStateSummaryText,
  type NativeAgentRuntimeInstallOption,
  type NativeAgentRuntimeSlot,
  type NativeAgentRuntimeSlots,
} from "../../nativeAgentRuntimes";
import {
  MachineAttentionHint,
  NoMachineStatusRow,
  RemoteMachineNotice,
} from "../../machineScope/MachineScopeRows";
import {
  AgentEnvironmentRow,
  AgentInstallEnvironmentRow,
  type AgentEnvironmentRuntimes,
} from "./AgentEnvironmentRow";
import {
  authRowKey,
  findAgentAuthMethod,
  findEnvVarAuthMethod,
  findTerminalLoginStatus,
  formatStatusList,
  hasInteractiveAuthMethods,
  statusEnvKey,
  statusForRuntimeVariant,
  statusHasAuthenticatedLogout,
  statusNeedsInteractiveLogin,
  supportsAcpLogoutStatus,
  resolveLivePlanLabel,
} from "./authHelpers";

export interface AgentAuthControllerInput {
  agentKind: string;
  agentLabel: string;
  agentHost: AgentManagementHost;
  installedStatuses: readonly AgentStatus[];
  installedAnywhere: readonly AgentStatus[];
  machineProject: Project | undefined;
  isMachineOnline: boolean;
  distrosForMachine: string[];
  distrosForHost: (envKind: AgentStatus["envKind"], envDistro?: string) => string[];
  acpInstanceId: string | undefined;
  settingsRuntimeSlots: NativeAgentRuntimeSlots | undefined;
}

/**
 * Shared per-agent authentication state: the env-var credential editor, the
 * legacy single sign-in row, and the per-environment row actions all read and
 * write the same pending state, so it lives in one controller for the page.
 */
export function useAgentAuthController(input: AgentAuthControllerInput) {
  const { t } = useLingui();
  const [authValues, setAuthValues] = useState<Record<string, string>>({});
  const [authPending, setAuthPending] = useState(false);
  const [authPendingMessage, setAuthPendingMessage] = useState<string | undefined>();
  const [authPendingEnvKey, setAuthPendingEnvKey] = useState<string | undefined>();
  const {
    agentKind,
    agentLabel,
    agentHost,
    installedStatuses,
    installedAnywhere,
    machineProject,
    isMachineOnline,
    distrosForMachine,
    distrosForHost,
    acpInstanceId,
    settingsRuntimeSlots,
  } = input;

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
        return targetHost.rediscoverAgents(distrosForMachine, {
          agentKinds: [agentKind],
        });
      })
      .then(() => {
        setAuthValues({});
        toast.success(t`${agentLabel} credentials saved.`);
      })
      .catch((error) =>
        toast.danger(
          error instanceof Error ? error.message : t`Unable to save ${agentLabel} credentials.`,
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
        agentKind,
        methodId: auth.method.id,
        ...agentAuthTarget(auth.status),
      })
      .then(() => targetHost.focusAfterAuth())
      .then(() =>
        targetHost.rediscoverAgents(distrosForHost(auth.status.envKind, auth.status.envDistro), {
          agentKinds: [agentKind],
          envs: [scopeEnvForStatus(auth.status)],
        }),
      )
      .then(() => toast.success(t`${agentLabel} authenticated.`))
      .catch((error: unknown) =>
        toast.danger(
          error instanceof Error ? friendlyError(error) : t`Unable to authenticate ${agentLabel}.`,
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
            agentKinds: [agentKind],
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
        agentKind,
        ...agentAuthTarget(status),
      })
      .then(() =>
        targetHost.rediscoverAgents(distrosForHost(status.envKind, status.envDistro), {
          agentKinds: [agentKind],
          envs: [scopeEnvForStatus(status)],
        }),
      )
      .then(() => toast.success(t`${agentLabel} logged out.`))
      .catch((error: unknown) =>
        toast.danger(error instanceof Error ? error.message : t`Unable to log out ${agentLabel}.`),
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
    settingsRuntimeSlots?.separateEnvironmentRows === true &&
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
        return targetHost.rediscoverAgents(distrosForMachine, {
          agentKinds: [agentKind],
        });
      })
      .then(() => {
        setAuthValues({});
        toast.success(t`${agentLabel} credentials removed.`);
      })
      .catch((error) =>
        toast.danger(
          error instanceof Error ? error.message : t`Unable to remove ${agentLabel} credentials.`,
        ),
      )
      .finally(() => setAuthPending(false));
  };

  const authMethodsForRow = (rowStatus: AgentStatus) => {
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

  return {
    installedStatuses,
    missingAuthStatuses,
    isMachineOnline,
    acpInstanceId,
    envVarAuthMethod,
    agentAuth,
    agentAuthEntries,
    loginStatus,
    loginCommand,
    loginCommandDisplay,
    terminalLoginMethod,
    supportsAcpAgentAuth,
    logoutStatuses,
    canSaveEnvAuth,
    authValues,
    setAuthValues,
    authPending,
    authPendingMessage,
    authPendingEnvKey,
    authMissing,
    missingAuthLabel,
    showEnvVarOnly,
    hasAuthSettings,
    includeAuthFallbackMetadata,
    usePerEnvAuthRows,
    saveEnvAuth,
    clearEnvVarCredentials,
    authenticateAgent,
    runTerminalLogin,
    logoutAgent,
    authMethodsForRow,
  };
}

export type AgentAuthController = ReturnType<typeof useAgentAuthController>;

export interface AgentRowActionsInput {
  agentKind: string;
  agentLabel: string;
  agentHost: AgentManagementHost;
  isMachineOnline: boolean;
  isRemoteMachine: boolean;
  machineProject: Project | undefined;
  wslDistros: string[];
  nativeRegistryEntry: NativeAgentRegistryEntry | undefined;
  distrosForHost: (envKind: AgentStatus["envKind"], envDistro?: string) => string[];
}

/**
 * Install, update, and re-detect actions for one agent's environment rows,
 * plus the per-row pending sets those rows render.
 */
export function useAgentRowActions(input: AgentRowActionsInput) {
  const { t } = useLingui();
  const [installPendingEnvKey, setInstallPendingEnvKey] = useState<string | undefined>();
  const [runtimeInstallPendingEnvKeys, setRuntimeInstallPendingEnvKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [binaryUpdatePendingEnvKeys, setBinaryUpdatePendingEnvKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [redetectingEnvKeys, setRedetectingEnvKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const {
    agentKind,
    agentLabel,
    agentHost,
    isMachineOnline,
    isRemoteMachine,
    machineProject,
    wslDistros,
    nativeRegistryEntry,
    distrosForHost,
  } = input;

  const performBinaryUpdate = (status: AgentStatus) => {
    if (!isMachineOnline) return;
    const scope = statusUpdateScope(status);
    const envKey = statusEnvKey(status);
    const envName = isRemoteMachine ? "" : envLabelForStatus(status);
    const previousVersion = status.version;
    setBinaryUpdatePendingEnvKeys((current) => new Set(current).add(envKey));
    agentHost
      .updateAgentBinary({
        agentKind,
        envKind: scope.envKind,
        ...(scope.wslDistro ? { wslDistro: scope.wslDistro } : {}),
      })
      .then(async (result) => {
        if (result.ok) {
          setRedetectingEnvKeys((current) => new Set(current).add(envKey));
          try {
            const pools = await agentHost.refreshAgentStatuses(wslDistros, {
              agentKinds: [agentKind],
              envs: [scopeEnvForStatus(status)],
            });
            const newVersion = findStatusForTarget(
              pools,
              agentKind,
              scopeEnvForStatus(status),
            )?.version;
            if (newVersion && newVersion === previousVersion) {
              toast.success(
                envName
                  ? t`${agentLabel} (${envName}) is already up to date.`
                  : t`${agentLabel} is already up to date.`,
              );
            } else if (newVersion) {
              toast.success(
                envName
                  ? t`${agentLabel} (${envName}) updated to v${newVersion}.`
                  : t`${agentLabel} updated to v${newVersion}.`,
              );
            } else {
              toast.success(
                envName ? t`${agentLabel} (${envName}) updated.` : t`${agentLabel} updated.`,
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
              ? t`Unable to update ${agentLabel} (${envName}): ${detailText}`
              : t`Unable to update ${agentLabel}: ${detailText}`
            : envName
              ? t`Unable to update ${agentLabel} (${envName}).`
              : t`Unable to update ${agentLabel}.`,
        );
      })
      .catch((error) =>
        toast.danger(
          error instanceof Error
            ? error.message
            : envName
              ? t`Unable to update ${agentLabel} (${envName}).`
              : t`Unable to update ${agentLabel}.`,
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
      label: agentLabel,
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
            agentKinds: [agentKind],
            envs: [scopeEnvForStatus(status)],
          })
          .catch(() => undefined)
          .finally(clearPending);
      },
    });
    if (!opened) setInstallPendingEnvKey(undefined);
  };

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
      const scope = { agentKinds: [agentKind], envs: [target] };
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
            error instanceof Error ? error.message : t`Unable to install ${agentLabel}.`,
          ),
        )
        .finally(() => markPending(false));
    };

    if (!option.installCommand) {
      finish();
      return;
    }
    const opened = runAgentInstallCommand({
      label: agentLabel,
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

  return {
    installPendingEnvKey,
    runtimeInstallPendingEnvKeys,
    binaryUpdatePendingEnvKeys,
    redetectingEnvKeys,
    performBinaryUpdate,
    installAgentInEnvironment,
    installRuntimeInEnvironment,
  };
}

export type AgentRowActions = ReturnType<typeof useAgentRowActions>;

export function AgentEnvironmentRows(props: {
  agentKind: string;
  agentLabel: string;
  agentHost: AgentManagementHost;
  installedStatuses: readonly AgentStatus[];
  installableStatuses: readonly AgentStatus[];
  selectedMachine: MachineDescriptor;
  machines: readonly MachineDescriptor[];
  othersNeedingAttention: readonly string[];
  wslDistros: readonly string[];
  isMachineOnline: boolean;
  isRemoteMachine: boolean;
  acpInstanceId: string | undefined;
  nativeRegistryEntry: NativeAgentRegistryEntry | undefined;
  providerEntry: NativeAgentRegistryEntry | undefined;
  runtimeSlots: NativeAgentRuntimeSlots | undefined;
  combinedRuntimeUpdates: ReturnType<typeof useCombinedProviderRuntimeUpdates>;
  distrosForMachine: string[];
  wslProjectDistrosKey: string;
  auth: AgentAuthController;
  actions: AgentRowActions;
}) {
  const { t } = useLingui();
  const {
    agentKind,
    agentLabel,
    agentHost,
    installedStatuses,
    installableStatuses,
    selectedMachine,
    machines,
    othersNeedingAttention,
    wslDistros,
    isMachineOnline,
    isRemoteMachine,
    acpInstanceId,
    runtimeSlots,
    combinedRuntimeUpdates,
    distrosForMachine,
    wslProjectDistrosKey,
    providerEntry,
    auth,
    actions,
  } = props;
  const [providerAccount, setProviderAccount] = useState<AgentProviderMetadata | undefined>();
  const [latestBinaryEntry, setLatestBinaryEntry] = useState<{
    agentKind: string;
    hostKey: string;
    wslDistro: string | undefined;
    version: string | undefined;
  }>();
  const registryAgentId = extractAcpGenericInstanceId(agentKind);
  const selectedWslDistro =
    selectedMachine.ref.env.kind === "wsl" ? selectedMachine.ref.env.distro : undefined;
  const hasCombinedRuntimeUpdates = installedStatuses.some(
    (status) => combinedRuntimeUpdates.entryFor(status).supported,
  );
  const latestBinaryVersion =
    latestBinaryEntry &&
    latestBinaryEntry.agentKind === agentKind &&
    latestBinaryEntry.hostKey === agentHost.key &&
    latestBinaryEntry.wslDistro === selectedWslDistro
      ? latestBinaryEntry.version
      : undefined;
  // Probe the selected installation's release channel so we can
  // gate the per-env Update button on "actually outdated" rather than just
  // "installed". Skipped for ACP-registry agents since they have their own
  // version-comparison path above.
  useEffect(() => {
    if (registryAgentId || hasCombinedRuntimeUpdates) return;
    let cancelled = false;
    const kind = agentKind;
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
  }, [agentHost, agentKind, hasCombinedRuntimeUpdates, registryAgentId, selectedWslDistro]);
  // Some providers' signed-in accounts aren't part of the detected status.
  // Resolved lazily via the registry entry's `accountResolver` when this page
  // opens; undefined for agents without a resolver.
  const providerUsage: UsageSnapshot | undefined = useProviderUsage(agentKind);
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
              isPending: actions.runtimeInstallPendingEnvKeys.has(statusEnvKey(status)),
              onInstall: () => actions.installRuntimeInEnvironment(status, installOption),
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
              isPending: actions.runtimeInstallPendingEnvKeys.has(statusEnvKey(status)),
              onInstall: () => actions.installRuntimeInEnvironment(status, installOption),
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
    const methods = auth.authMethodsForRow(rowStatus);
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
        agentLabel={agentLabel}
        authMethods={methods}
        authPending={auth.authPendingEnvKey === rowKey}
        binaryUpdatePending={actions.binaryUpdatePendingEnvKeys.has(envKey)}
        canLogout={statusHasAuthenticatedLogout(rowStatus, acpInstanceId)}
        isDisabled={!isMachineOnline}
        includeAuthFallback={auth.includeAuthFallbackMetadata}
        isRedetecting={actions.redetectingEnvKeys.has(envKey)}
        latestBinaryVersion={hasCombinedRuntimeUpdates ? undefined : latestBinaryVersion}
        livePlan={resolveLivePlanLabel(rowMetadata, providerUsage)}
        pendingMessage={auth.authPendingEnvKey === rowKey ? auth.authPendingMessage : undefined}
        status={rowStatus}
        onLogin={(method) => {
          if (isAgentAuthMethod(method)) {
            auth.authenticateAgent({ status: rowStatus, method });
            return;
          }
          auth.runTerminalLogin(rowStatus, method);
        }}
        onLogout={() => auth.logoutAgent(rowStatus)}
        onUpdate={() => actions.performBinaryUpdate(rowStatus)}
      />
    );
  };

  const renderInstallableEnvironmentRow = (status: AgentStatus) => {
    const envKey = statusEnvKey(status);
    return (
      <AgentInstallEnvironmentRow
        key={`${status.kind}-${envKey}-install`}
        agentLabel={agentLabel}
        installPending={actions.installPendingEnvKey === envKey}
        isDisabled={!isMachineOnline}
        status={status}
        onInstall={actions.installAgentInEnvironment}
      />
    );
  };

  return (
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
          agentKind={agentKind}
          wslDistros={wslDistros}
          agentHost={agentHost}
        />
      ) : null}
      {isRemoteMachine ? <RemoteMachineNotice machine={selectedMachine} /> : null}
      <MachineAttentionHint machineIds={othersNeedingAttention} machines={machines} />
    </>
  );
}
