import { msg } from "@lingui/core/macro";
import { allUsageProviderDescriptors } from "@poracode/agents-usage/providers";
import type { UsageSnapshot, UsageWindow, UsageRingGroup } from "@poracode/agents-usage/types";
export type { UsageRingGroup } from "@poracode/agents-usage/types";
import { baseAgentKind, agentProfileKind, type AgentInstanceConfigMap } from "@/shared/contracts";
import type { RemoteAgentStatuses } from "@/shared/remote";
import { describeUsageAccount, usageProfileSupportForDriver } from "./usageProfileRegistry";
import type { UsageAccountTarget } from "./usageProfileTypes";
import { i18n } from "@/renderer/i18n/i18n";
import { getProviderManifest } from "./providerManifest";
export { isClaudeUsageProvider } from "./claude/usageProfileSupport";

/**
 * Providers the usage tracker shows in the renderer. The canonical id + label +
 * order come from the package catalog (`allUsageProviderDescriptors`), the single
 * source of truth shared with the supervisor. Renderer-only presentation (login
 * affordance, ring layout) is layered on per id via `RENDERER_META`, so adding a
 * provider means adding a package descriptor plus an optional entry here.
 */
/**
 * One selectable ring layout for a provider whose circle can show different
 * subsets of its windows (e.g. Antigravity's Gemini vs Claude+GPT groups). The
 * user swaps between groups by right-clicking the circle; `key` is the persisted
 * selection and `label` names it in the swap menu.
 */
export type UsageProvider = {
  id: string;
  label: string;
  /** Older hosts may use a different collector ID for reads and refreshes. */
  sourceId?: string;
  /** Offers an in-app browser login (web-session cookie or OAuth device flow). */
  supportsBrowserLogin?: boolean;
  /** A manual billing reading is available for sessions without an account API. */
  browserBalance?: boolean;
  /**
   * Window ids to render as concentric rings on the provider circle: `outer` is
   * the faster window (e.g. a 5h session), `inner` the slower one (weekly /
   * monthly). The first id present in the snapshot wins for each slot. When
   * unset, a single ring is drawn on the most-constrained window.
   */
  rings?: { outer: readonly string[]; inner: readonly string[] };
  /**
   * Multiple selectable ring layouts (e.g. Antigravity shows one quota group at
   * a time). When set, the circle renders the user-selected group (default: the
   * first) and offers a right-click swap. Takes precedence over `rings`.
   */
  ringGroups?:
    | readonly UsageRingGroup[]
    | ((windows?: readonly UsageWindow[]) => readonly UsageRingGroup[]);
};

const USAGE_PROVIDER_DESCRIPTORS = allUsageProviderDescriptors();
const USAGE_PROVIDER_BY_ID = new Map(
  USAGE_PROVIDER_DESCRIPTORS.map((descriptor) => [descriptor.id, descriptor]),
);

/** Renderer-only presentation, keyed by provider id; merged onto the catalog. */
const RENDERER_META: Record<string, Omit<UsageProvider, "id" | "label">> = {
  gemini: { supportsBrowserLogin: true, browserBalance: true },
  copilot: { supportsBrowserLogin: true },
  factory: { supportsBrowserLogin: true },
  opencode: { supportsBrowserLogin: true },
  muse: { supportsBrowserLogin: true },
  qwen: { supportsBrowserLogin: true },
  qoder: { supportsBrowserLogin: true },
};

const STATIC_USAGE_PROVIDERS: ReadonlyArray<UsageProvider> = USAGE_PROVIDER_DESCRIPTORS.map(
  (d) => ({
    id: d.id,
    label: d.label,
    ...rendererMeta(d.id),
  }),
);

export const USAGE_PROVIDERS: ReadonlyArray<UsageProvider> = STATIC_USAGE_PROVIDERS;

function rendererMeta(providerId: string): Omit<UsageProvider, "id" | "label"> | undefined {
  const base = baseAgentKind(providerId);
  const isBase = providerId === base;
  const descriptor = USAGE_PROVIDER_BY_ID.get(providerId) ?? USAGE_PROVIDER_BY_ID.get(base);
  const ui = RENDERER_META[providerId] ?? RENDERER_META[base];
  const supportsBrowser = isBase && usageProfileSupportForDriver(base)?.supportsBrowserLogin;
  return {
    ...(descriptor?.rings ? { rings: descriptor.rings } : {}),
    ...(descriptor?.ringGroups ? { ringGroups: descriptor.ringGroups } : {}),
    ...(isBase ? ui : undefined),
    ...(supportsBrowser ? { supportsBrowserLogin: true } : {}),
  };
}

export type UsageAccountInventory = Readonly<Record<string, boolean>>;

export function usageAccountInventory(snapshots: readonly UsageSnapshot[]): UsageAccountInventory {
  return Object.fromEntries(
    snapshots
      .filter((snapshot) => describeUsageAccount(snapshot.providerId)?.profileScope)
      .map((snapshot) => [snapshot.providerId, snapshot.status !== "unsupported"]),
  );
}

function profileUsageProviders(
  agentInstances: AgentInstanceConfigMap | undefined,
  inventory?: UsageAccountInventory,
): UsageProvider[] {
  const configured = agentInstances ?? {};
  const profiles: UsageProvider[] = [];
  const scopedProfiles = new Set<string>();
  for (const [id, supported] of Object.entries(inventory ?? {})) {
    if (!supported) continue;
    const account = describeUsageAccount(id);
    const scope = account?.profileScope;
    if (!account || !scope?.scoped) continue;
    const instance = configured[scope.instanceId];
    if (instance?.enabled === false) continue;
    const support = usageProfileSupportForDriver(baseAgentKind(account.groupId));
    const ownerLabel =
      (instance && instance.driver === support?.driver ? support.label?.(instance) : undefined) ??
      scope.fallbackLabel;
    scopedProfiles.add(account.groupId);
    profiles.push({
      id,
      label: account.accountLabel?.(ownerLabel) ?? ownerLabel,
      ...rendererMeta(id),
    });
  }
  for (const instance of Object.values(configured)) {
    if (instance.enabled === false) continue;
    const support = usageProfileSupportForDriver(instance.driver);
    const profileKind = agentProfileKind(instance.driver, instance.id);
    if (!support || !support.accepts(instance)) {
      try {
        const label = getProviderManifest(instance.driver)?.profileUsageLabel?.(instance);
        if (label) {
          profiles.push({
            id: profileKind,
            label,
            ...rendererMeta(instance.driver),
          });
        }
      } catch {
        // Invalid provider-owned profile configuration is not usage eligible.
      }
      continue;
    }
    const profile = instance.displayName ?? instance.id;
    const provider = support.labelPrefix;
    const id = support.providerId ? support.providerId(instance, configured) : profileKind;
    if (!id) continue;
    if (scopedProfiles.has(id) || inventory?.[id] === false) continue;
    profiles.push({
      id,
      label: support.label?.(instance) ?? i18n._(msg`${provider} ${profile}`),
      ...rendererMeta(id),
    });
  }
  profiles.sort((a, b) => a.label.localeCompare(b.label));
  return profiles;
}

export function usageProvidersForAgentInstances(
  agentInstances: AgentInstanceConfigMap | undefined,
  inventory?: UsageAccountInventory,
): UsageProvider[] {
  const profiles = profileUsageProviders(agentInstances, inventory);
  if (profiles.length === 0) {
    return [...STATIC_USAGE_PROVIDERS];
  }
  const out: UsageProvider[] = [];
  const seen = new Set<string>();
  for (const provider of STATIC_USAGE_PROVIDERS) {
    out.push(provider);
    seen.add(provider.id);
    for (const profile of profiles) {
      if (baseAgentKind(profile.id) !== provider.id || seen.has(profile.id)) continue;
      out.push(profile);
      seen.add(profile.id);
    }
  }
  return out;
}

/** Resolve quota ownership without falling back to a different profile account. */
export function usageProviderIdForAgent(
  agentKind: string,
  instanceId: string | undefined,
  instances: AgentInstanceConfigMap | undefined,
  runtimeVariant?: string,
  environment?: UsageAccountTarget["environment"],
  providerSessionId?: string,
): string {
  const driver = baseAgentKind(agentKind);
  const id = instanceId ?? (driver !== agentKind ? agentKind.slice(driver.length + 1) : undefined);
  const support = usageProfileSupportForDriver(driver);
  const target = support?.resolveThreadAccount?.({
    instanceId: id,
    runtimeVariant,
    providerSessionId,
    environment,
  });
  if (target !== undefined) return target;
  if (!id) return getProviderManifest(driver)?.usageProviderId ?? agentKind;
  const candidate = agentProfileKind(driver, id);
  const instance = instances?.[id];
  if (!instance || instance.driver !== driver || !support?.providerId) return candidate;
  return support.providerId(instance, instances!) ?? candidate;
}

export function legacyUsageProviderIdForAgent(
  agentKind: string,
  instanceId: string | undefined,
  runtimeVariant?: string,
  environment?: UsageAccountTarget["environment"],
  providerSessionId?: string,
): string | undefined {
  const driver = baseAgentKind(agentKind);
  const id = instanceId ?? (driver !== agentKind ? agentKind.slice(driver.length + 1) : undefined);
  return usageProfileSupportForDriver(driver)?.resolveLegacyThreadAccount?.({
    instanceId: id,
    runtimeVariant,
    providerSessionId,
    environment,
  });
}

/** Providers that expose the browser-overlay login (cookie or device flow). */
export function supportsBrowserBalance(providerId: string): boolean {
  return rendererMeta(providerId)?.browserBalance === true;
}

export function supportsBrowserLogin(providerId: string): boolean {
  return rendererMeta(providerId)?.supportsBrowserLogin === true;
}

/** Providers that accept a pasted API key, including hybrid browser providers. */
export function supportsApiKeyLogin(providerId: string): boolean {
  const descriptor = USAGE_PROVIDER_BY_ID.get(baseAgentKind(providerId));
  return (
    descriptor?.needsLogin === true &&
    (descriptor.mechanism === "api-key" || descriptor.apiKeyFallback === true)
  );
}

/** True when the provider's plan badge can be known locally but its meters need browser auth. */
export function needsBrowserSessionForUsage(providerId: string): boolean {
  return USAGE_PROVIDER_BY_ID.get(baseAgentKind(providerId))?.needsBrowserSessionForUsage === true;
}

/** Optional browser billing can be added even when primary usage already works. */
export function browserSessionAddsDetails(providerId: string): boolean {
  return USAGE_PROVIDER_BY_ID.get(baseAgentKind(providerId))?.browserSessionForDetails === true;
}

export { pickUsageRings, usageRingGroups } from "@poracode/agents-usage/providers";

/**
 * Whether a provider earns a circle in the sidebar rail. A signed-out provider
 * (`auth-missing`) with no retained usage or one with no usage API (`unsupported`)
 * has nothing a ring can show, so the rail leaves it out — Settings → Usage still lists it with its
 * status and login action. Everything else stays: snapshots that haven't arrived
 * yet (so a cold start isn't an empty rail) and signed-in-but-unreadable states
 * like `app-not-running` or `rate-limited`, which do recover on their own.
 */
export function hasRailUsage(snapshot: UsageSnapshot | undefined): boolean {
  if (!snapshot) return true;
  // Exhaustive on purpose: a status added upstream should fail the typecheck
  // here rather than silently defaulting into (or out of) the rail.
  switch (snapshot.status) {
    case "auth-missing":
      return (
        snapshot.windows.length > 0 ||
        snapshot.cost !== undefined ||
        snapshot.tokens !== undefined ||
        snapshot.credits !== undefined
      );
    case "unsupported":
      return false;
    case "ok":
    case "app-not-running":
    case "rate-limited":
    case "quota-hit":
    case "error":
      return true;
  }
}

/** Remote profile IDs and labels belong to that host, never the client's configured profiles. */
export function resolveHostUsageProviders(
  snapshots: readonly UsageSnapshot[],
  providerOrder: readonly string[],
  agents: RemoteAgentStatuses | undefined,
): UsageProvider[] {
  const labels = new Map(STATIC_USAGE_PROVIDERS.map((provider) => [provider.id, provider.label]));
  for (const agent of [...(agents?.windows ?? []), ...(agents?.wsl ?? [])]) {
    if (!labels.has(agent.kind)) labels.set(agent.kind, agent.label);
  }
  const rank = (id: string) => {
    const index = providerOrder.indexOf(id);
    return index < 0 ? providerOrder.length : index;
  };
  const selected = new Map<string, { provider: UsageProvider; priority: number }>();
  for (const snapshot of snapshots) {
    const sourceId = snapshot.providerId;
    const account = describeUsageAccount(sourceId);
    if (snapshot.status === "unsupported" && account?.profileScope) continue;
    const id = account?.groupId ?? sourceId;
    // Prefer a usable reading, then the canonical account, secondary account and scoped fallbacks.
    const priority =
      (snapshot.status === "ok" ? 0 : hasRailUsage(snapshot) ? 3 : 6) +
      (sourceId === id ? 0 : account?.secondary ? 1 : 2);
    const previous = selected.get(id);
    if (previous && previous.priority <= priority) continue;
    const label = labels.get(id) ?? account?.profileScope?.fallbackLabel ?? id;
    selected.set(id, {
      provider: { id, label, ...(sourceId !== id ? { sourceId } : {}) },
      priority,
    });
  }
  return [...selected.values()]
    .map(({ provider }) => provider)
    .sort((a, b) => rank(a.id) - rank(b.id));
}

export function usageProviderTrackingIds(providerId: string): readonly string[] {
  const account = describeUsageAccount(providerId);
  return account?.profileScope?.scoped ? [providerId, account.groupId] : [providerId];
}

export function usageProviderMatchesAccount(providerId: string, selectedId: string): boolean {
  return providerId === selectedId || describeUsageAccount(providerId)?.groupId === selectedId;
}

export function isScopedUsageProvider(providerId: string): boolean {
  return describeUsageAccount(providerId)?.profileScope?.scoped === true;
}

/**
 * Enabled providers ordered by the user's saved order, with the rest at the
 * tail. Shared by the usage panel and the sidebar rail so a reorder in either
 * place is reflected in both (both persist to `usage.providerOrder`).
 */
export function resolveDisplayedProviders(
  providerOrder: readonly string[],
  disabledProviders: readonly string[],
  agentInstances?: AgentInstanceConfigMap,
  inventory?: UsageAccountInventory,
): UsageProvider[] {
  const enabled = usageProvidersForAgentInstances(agentInstances, inventory).filter(
    (p) => !usageProviderTrackingIds(p.id).some((id) => disabledProviders.includes(id)),
  );
  const byId = new Map(enabled.map((p) => [p.id, p]));
  const ordered: UsageProvider[] = [];
  const seen = new Set<string>();
  for (const id of providerOrder) {
    const provider = byId.get(id);
    if (provider && !seen.has(id)) {
      ordered.push(provider);
      seen.add(id);
    }
  }
  for (const provider of enabled) {
    if (!seen.has(provider.id)) {
      ordered.push(provider);
      seen.add(provider.id);
    }
  }
  return ordered;
}

/** Join collector cards that represent independently authenticated runtimes of one agent. */
export function groupUsageProviders<T extends Pick<UsageProvider, "id" | "label">>(
  providers: readonly T[],
): { id: string; label: string; runtimes: T[] }[] {
  const groups = new Map<string, { id: string; label: string; runtimes: T[] }>();
  for (const provider of providers) {
    const account = describeUsageAccount(provider.id);
    const id = account?.groupId ?? provider.id;
    const label = account?.groupLabel?.(provider.label) ?? provider.label;
    const group = groups.get(id);
    if (group) {
      if (!account?.secondary) group.label = label;
      group.runtimes.push(provider);
    } else {
      groups.set(id, { id, label, runtimes: [provider] });
    }
  }
  return [...groups.values()];
}

/** Pull a contextually selected provider into a separate current-provider section. */
export function separateCurrentUsageProvider<T extends { readonly id: string }>(
  providers: readonly T[],
  providerId: string | null,
): { current: T | undefined; rest: readonly T[] } {
  if (!providerId) return { current: undefined, rest: providers };
  const index = providers.findIndex((provider) => provider.id === providerId);
  if (index < 0) return { current: undefined, rest: providers };
  return {
    current: providers[index],
    rest: [...providers.slice(0, index), ...providers.slice(index + 1)],
  };
}
