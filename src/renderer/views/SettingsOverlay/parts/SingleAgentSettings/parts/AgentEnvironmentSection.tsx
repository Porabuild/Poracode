import { useEffect, useEffectEvent, useState } from "react";
import { useLingui } from "@lingui/react/macro";
import { extractAcpGenericInstanceId } from "@/shared/contracts";
import type { AgentProviderMetadata, AgentStatus, UsageSnapshot } from "@/shared/contracts";
import { useProviderUsage } from "@/renderer/state/providerUsageStore";
import type { MachineDescriptor } from "@/renderer/state/machines";
import type { AgentManagementHost } from "@/renderer/components/providers/settings/agentManagementHost";
import type { useCombinedProviderRuntimeUpdates } from "@/renderer/components/providers/useCombinedProviderRuntimeUpdates";
import { isAgentAuthMethod } from "@/renderer/utils/acpRegistryAuth";
import type { NativeAgentRegistryEntry } from "../../agentRegistryNative";
import {
  availableRuntimeInstallOptions,
  detectAgentRuntime,
  runtimeStateSummaryText,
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
  hasSignedInIndependentRuntime,
  resolveLivePlanLabel,
  statusEnvKey,
  statusForRuntimeVariant,
  statusHasAuthenticatedLogout,
} from "./authHelpers";
import type { AgentAuthController, AgentRowActions } from "./useAgentEnvironmentControllers";

export {
  useAgentAuthController,
  useAgentRowActions,
  type AgentAuthController,
  type AgentAuthControllerInput,
  type AgentRowActions,
  type AgentRowActionsInput,
} from "./useAgentEnvironmentControllers";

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
  const resolveProviderAccount = useEffectEvent(
    (
      resolver: typeof accountResolver,
      host: typeof agentHost,
      online: boolean,
      _distrosKey: string,
    ) => {
      let cancelled = false;
      void Promise.resolve().then(() => {
        if (cancelled) return;
        setProviderAccount(undefined);
        if (!resolver || !online) return;
        resolver(distrosForMachine, host)
          .then((account) => {
            if (!cancelled) setProviderAccount(account);
          })
          .catch(() => {
            if (!cancelled) setProviderAccount(undefined);
          });
      });
      return () => {
        cancelled = true;
      };
    },
  );
  useEffect(
    () => resolveProviderAccount(accountResolver, agentHost, isMachineOnline, wslProjectDistrosKey),
    [accountResolver, agentHost, isMachineOnline, wslProjectDistrosKey],
  );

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
        loginOptional={hasSignedInIndependentRuntime(status)}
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
