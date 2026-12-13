import type { UsageSnapshot } from "@poracode/agents-usage/types";
import { baseAgentKind, type ProjectLocation, type Thread } from "@/shared/contracts";
import { useProviderUsage } from "@/renderer/state/providerUsageStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useHostUsageView } from "./HostUsageView";
import { describeUsageAccount } from "./usageProfileRegistry";
import {
  legacyUsageProviderIdForAgent,
  resolveDisplayedProviders,
  resolveHostUsageProviders,
  usageProviderIdForAgent,
  USAGE_PROVIDERS,
} from "./usageProviders";

import type { UsageAccountTarget } from "./usageProfileTypes";
import { useLocalUsageAccountInventory } from "./useLocalUsageAccountInventory";

export function threadUsageAgent(
  thread: Pick<Thread, "agentKind" | "agentInstanceId" | "config" | "sessionRef">,
  location?: ProjectLocation,
) {
  return {
    kind: thread.agentKind,
    instanceId: thread.agentInstanceId,
    runtimeVariant: thread.config.runtimeVariant,
    providerSessionId: thread.sessionRef?.providerSessionId,
    environment: thread.config.executionEnvironment ?? location,
  };
}

/**
 * One agent's usage snapshot on its owning host, whichever host that is.
 *
 * Both hosts answer the same `getProviderUsage` procedure, but they deliver it
 * differently, so the delivery stays keyed on the host: the managed host's
 * supervisor pushes live snapshots into `useProviderUsageStore` (hydrated once
 * per activation), while a paired host is read on demand through its own
 * connection into the connection-scoped host usage store, which also carries
 * the read permission, freshness and failure state its status line shows.
 * Agent instance ids are configured per host, so only the managed host's
 * configured instances resolve a provider id here.
 */
export function useHostProviderUsage(
  connectionKey: string | undefined,
  agent:
    | {
        readonly kind: string;
        readonly instanceId: string | undefined;
        readonly runtimeVariant?: string | undefined;
        readonly environment?: UsageAccountTarget["environment"];
        readonly providerSessionId?: string | undefined;
      }
    | undefined,
) {
  const configuredInstances = useSharedSettings((state) => state.agentInstances);
  const agentInstances = connectionKey === undefined ? configuredInstances : undefined;
  const canonicalProviderId = agent
    ? usageProviderIdForAgent(
        agent.kind,
        agent.instanceId,
        agentInstances,
        agent.runtimeVariant,
        agent.environment,
        agent.providerSessionId,
      )
    : "";
  const legacyCandidateId = agent
    ? legacyUsageProviderIdForAgent(
        agent.kind,
        agent.instanceId,
        agent.runtimeVariant,
        agent.environment,
        agent.providerSessionId,
      )
    : undefined;
  const legacyFallbackId =
    legacyCandidateId && legacyCandidateId !== canonicalProviderId ? legacyCandidateId : "";
  const managedSnapshot = useProviderUsage(connectionKey === undefined ? canonicalProviderId : "");
  const managedLegacySnapshot = useProviderUsage(
    connectionKey === undefined ? legacyFallbackId : "",
  );
  const view = useHostUsageView(connectionKey ?? "");
  const resolveSnapshot = (id: string, managed: UsageSnapshot | undefined) =>
    id === ""
      ? undefined
      : connectionKey === undefined
        ? managed
        : view.canRead
          ? view.usage.snapshots.find((entry) => entry.providerId === id)
          : undefined;
  const canonicalSnapshot = resolveSnapshot(canonicalProviderId, managedSnapshot);
  const legacySnapshot = resolveSnapshot(legacyFallbackId, managedLegacySnapshot);
  const useLegacySnapshot =
    legacyFallbackId !== "" &&
    legacySnapshot !== undefined &&
    legacySnapshot.status !== "unsupported" &&
    (canonicalSnapshot === undefined ||
      canonicalSnapshot.status === "unsupported" ||
      canonicalSnapshot.status === "auth-missing");
  const providerId = useLegacySnapshot ? legacyFallbackId : canonicalProviderId;
  const snapshot = useLegacySnapshot ? legacySnapshot : canonicalSnapshot;
  const inventory = useLocalUsageAccountInventory();
  const providers =
    connectionKey === undefined
      ? resolveDisplayedProviders([], [], agentInstances, inventory)
      : resolveHostUsageProviders(view.canRead ? view.usage.snapshots : [], [], view.agents);
  const driver = baseAgentKind(providerId);
  const account = describeUsageAccount(providerId);
  const accountOwnerLabel = account
    ? (account.profileScope?.fallbackLabel ??
      USAGE_PROVIDERS.find((provider) => provider.id === baseAgentKind(account.groupId))?.label)
    : undefined;
  const label =
    providers.find((provider) => provider.id === (account?.groupId ?? providerId))?.label ??
    account?.accountLabel?.(accountOwnerLabel) ??
    USAGE_PROVIDERS.find((provider) => provider.id === driver)?.label ??
    driver;
  return {
    providerId,
    snapshot: snapshot?.status === "unsupported" ? undefined : snapshot,
    label,
    view,
  };
}
