import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  areAgentSlashCommandsEqual,
  areAgentPresentationRuntimeFieldsEqual,
  areAgentProviderMetadataEqual,
  type AgentStatus,
  type AgentStatusesResponse,
  type ProjectLocation,
} from "@/shared/contracts";
import type { AgentStatusSupervisorEvent } from "@/shared/ipc";
import { createBestEffortJsonStorage } from "@/renderer/utils/bestEffortJsonStorage";
import {
  hasCompletedDiscovery,
  migrateAgentStatusCache,
  type PersistedAgentStatusCache,
} from "./agentStatusCacheMigration";
import { isTestingOnboardingSkipped } from "./welcomeGateStore";

export type AgentDiscoveryScope =
  | { kind: "native" }
  | { kind: "wsl"; distro: string }
  | { kind: "all"; wslDistros: string[] };

interface AgentStatusesStore {
  agentStatuses: AgentStatus[];
  wslAgentStatuses: AgentStatus[];
  /**
   * True once a windows-agent-statuses event (or cache) has been applied.
   * Used by UI to distinguish "detecting…" from "detected nothing".
   */
  windowsLoaded: boolean;
  /** True once a wsl-agent-statuses event (or cache) has been applied. */
  wslLoaded: boolean;
  /** Session-only authority counters fence delayed partial RPC replies. */
  nativeRevision: number;
  wslRevision: number;
  /** Survives capability-cache invalidation so upgrades do not repeat onboarding. */
  hasCompletedDiscovery: boolean;
  /**
   * On first launch (no cache) we render a discovery screen that reveals
   * agent tiles as the supervisor streams `agent-detected` events. Once the
   * terminal `windows-agent-statuses` event arrives the discovery screen
   * fades out into the regular ThreadDraft. Stays false on subsequent
   * launches where the cache is loaded eagerly.
   */
  inFirstLaunchDiscovery: boolean;
  /**
   * True while the scan is streaming. The overlay keeps its results open when
   * the scan completes (rows stay refreshable) until Done or its countdown
   * dismisses it; cancel/hydrate still end the session outright.
   */
  discoveryScanning: boolean;
  /** A manual row refresh keeps results open for the rest of this discovery session. */
  discoveryAutoHideCancelled: boolean;
  /** Session-only visibility; hiding the artwork does not stop detection. */
  discoveryHidden: boolean;
  setDiscoveryHidden: (hidden: boolean) => void;
  discoveryScope: AgentDiscoveryScope | undefined;
  /** Statuses streamed from `agent-detected` events during first-launch scan. */
  discoveredAgents: AgentStatus[];
  setAgentStatuses: (statuses: AgentStatus[]) => void;
  setWslAgentStatuses: (statuses: AgentStatus[]) => void;
  applyRefreshAgentStatuses: (
    response: AgentStatusesResponse,
    wslDistros: readonly string[],
  ) => void;
  /**
   * Hydrate both scopes at once from an RPC cache read.  Called before the
   * main UI mounts so ThreadDraft renders with the cached agents instead of
   * the empty initial state.
   */
  hydrateFromCache: (cached: { windows: AgentStatus[]; wsl: AgentStatus[] }) => void;
  beginFirstLaunchDiscovery: (scope?: AgentDiscoveryScope) => void;
  beginStartupDiscovery: (scope?: AgentDiscoveryScope) => void;
  resetDiscoveredAgents: () => void;
  pushDiscoveredAgent: (status: AgentStatus) => void;
  /**
   * Upserts a single status into the store, matched by (kind, envKind,
   * envDistro). Used by scoped refreshes after install/login so we don't
   * overwrite the rest of the list. WSL statuses land in `wslAgentStatuses`;
   * everything else lands in `agentStatuses`.
   * Progressive observations pass markLoaded=false; only terminal events can
   * declare that the whole environment has finished loading.
   */
  mergeAgentStatus: (status: AgentStatus, markLoaded?: boolean) => void;
  removeAgentStatus: (kind: string) => void;
}

function sameAgentStatusTarget(a: AgentStatus, b: AgentStatus): boolean {
  if (a.kind !== b.kind) return false;
  // Older native rows omit envKind; WSL keeps exact distro identity, including
  // legacy rows without a distro, rather than falling back to native identity.
  return a.envKind === "wsl" || b.envKind === "wsl"
    ? a.envKind === b.envKind && a.envDistro === b.envDistro
    : true;
}

function upsertAgentStatus(statuses: AgentStatus[], status: AgentStatus): AgentStatus[] {
  const index = statuses.findIndex((entry) => sameAgentStatusTarget(entry, status));
  if (index === -1) return [...statuses, status];
  return statuses[index] === status
    ? statuses
    : statuses.map((entry, i) => (i === index ? status : entry));
}

function capabilitiesEqual(
  a: AgentStatus["capabilities"],
  b: AgentStatus["capabilities"],
): boolean {
  if (
    JSON.stringify(a.presentationCapabilities ?? {}) !==
    JSON.stringify(b.presentationCapabilities ?? {})
  ) {
    return false;
  }
  if (a.models.length !== b.models.length) return false;
  if (a.efforts.length !== b.efforts.length) return false;
  for (let i = 0; i < a.models.length; i++) {
    const previous = a.models[i]!;
    const next = b.models[i]!;
    if (
      previous.id !== next.id ||
      previous.label !== next.label ||
      previous.description !== next.description ||
      previous.tooltipDescription !== next.tooltipDescription
    )
      return false;
  }
  for (let i = 0; i < a.efforts.length; i++) {
    if (a.efforts[i] !== b.efforts[i]) return false;
  }
  if ((a.defaultEffort ?? "") !== (b.defaultEffort ?? "")) return false;
  if (JSON.stringify(a.modelEfforts) !== JSON.stringify(b.modelEfforts)) return false;
  if (JSON.stringify(a.modelDefaultEfforts ?? {}) !== JSON.stringify(b.modelDefaultEfforts ?? {})) {
    return false;
  }
  if (JSON.stringify(a.thinkingModels ?? []) !== JSON.stringify(b.thinkingModels ?? [])) {
    return false;
  }
  if (
    JSON.stringify(a.workflowModels ?? []) !== JSON.stringify(b.workflowModels ?? []) ||
    a.workflowLabel !== b.workflowLabel
  ) {
    return false;
  }
  if (!areAgentSlashCommandsEqual(a.slashCommands, b.slashCommands)) return false;
  // Compared so a status persisted before `supportsOneShot` existed (flag
  // absent) is treated as different from a freshly-detected one (flag set) and
  // gets replaced — otherwise the one-shot AI selectors would keep hiding
  // one-shot-capable providers for the whole first post-upgrade session.
  if ((a.supportsOneShot ?? false) !== (b.supportsOneShot ?? false)) return false;
  if (
    (a.supportsReadOnlyOneShotWorkspace ?? false) !== (b.supportsReadOnlyOneShotWorkspace ?? false)
  )
    return false;
  if (
    (a.contextSizeChangeReloadsSession ?? false) !== (b.contextSizeChangeReloadsSession ?? false) ||
    (a.contextSizeReloadStopsSubagents ?? false) !== (b.contextSizeReloadStopsSubagents ?? false)
  ) {
    return false;
  }
  // Codex context-window lists are user-editable. A detection that only
  // changes those fields must replace the cached status or the composer keeps
  // the previous picker after settings save / next launch.
  if (JSON.stringify(a.contextSizes ?? []) !== JSON.stringify(b.contextSizes ?? [])) return false;
  if (JSON.stringify(a.modelContextSizes ?? {}) !== JSON.stringify(b.modelContextSizes ?? {})) {
    return false;
  }
  if ((a.defaultContextSize ?? "") !== (b.defaultContextSize ?? "")) return false;
  return true;
}

function statusEqual(a: AgentStatus, b: AgentStatus): boolean {
  return (
    a === b ||
    (a.kind === b.kind &&
      a.label === b.label &&
      a.installed === b.installed &&
      a.icon === b.icon &&
      a.version === b.version &&
      a.authState === b.authState &&
      a.acpSessionEstablished === b.acpSessionEstablished &&
      areAgentPresentationRuntimeFieldsEqual(a, b) &&
      a.loginCommand === b.loginCommand &&
      a.loginCommandDisplay === b.loginCommandDisplay &&
      a.envKind === b.envKind &&
      a.envDistro === b.envDistro &&
      JSON.stringify(a.authMethods ?? []) === JSON.stringify(b.authMethods ?? []) &&
      areAgentProviderMetadataEqual(a.providerMetadata, b.providerMetadata) &&
      capabilitiesEqual(a.capabilities, b.capabilities))
  );
}

function statusesEqual(a: AgentStatus[], b: AgentStatus[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((x, i) => statusEqual(x, b[i]!));
}

function isStatusInDiscoveryScope(
  status: AgentStatus,
  scope: AgentDiscoveryScope | undefined,
): boolean {
  if (scope?.kind === "all") {
    return status.envKind !== "wsl" || scope.wslDistros.includes(status.envDistro ?? "");
  }
  if (scope?.kind === "wsl") {
    return status.envKind === "wsl" && status.envDistro === scope.distro;
  }
  return status.envKind !== "wsl";
}

export function mergeDiscoveredAgentBatch(
  current: AgentStatus[],
  incoming: readonly AgentStatus[],
  scope: AgentDiscoveryScope | undefined,
  options: { backfillOnly?: boolean } = {},
): AgentStatus[] {
  let next: AgentStatus[] | undefined;
  for (const status of incoming) {
    if (!isStatusInDiscoveryScope(status, scope)) continue;
    const target = next ?? current;
    const index = target.findIndex((entry) => sameAgentStatusTarget(entry, status));
    if (index === -1) {
      next ??= [...current];
      next.push(status);
    } else if (!options.backfillOnly && !statusEqual(target[index]!, status)) {
      next ??= [...current];
      next[index] = status;
    }
  }
  return next ?? current;
}

function buildStatusUpdatePatch(
  prev: AgentStatusesStore,
  incoming: AgentStatus[],
  scope: "native" | "wsl",
  options: { backfillDiscoveredOnly?: boolean } = {},
): Partial<AgentStatusesStore> {
  const isWsl = scope === "wsl";
  const currentList = isWsl ? prev.wslAgentStatuses : prev.agentStatuses;
  const currentLoaded = isWsl ? prev.wslLoaded : prev.windowsLoaded;
  const equal = statusesEqual(currentList, incoming);
  // The terminal bulk event completes the scan but no longer dismisses the
  // overlay: its rows stay open (and individually refreshable) until Done or
  // its countdown dismisses the session.
  const scanCompletes =
    prev.discoveryScanning &&
    (isWsl
      ? prev.discoveryScope?.kind === "wsl"
      : prev.discoveryScope?.kind === undefined || prev.discoveryScope.kind === "native");
  const discoveredAgents = prev.inFirstLaunchDiscovery
    ? mergeDiscoveredAgentBatch(prev.discoveredAgents, incoming, prev.discoveryScope, {
        backfillOnly: options.backfillDiscoveredOnly === true,
      })
    : prev.discoveredAgents;
  const discoveryPatch: Partial<AgentStatusesStore> = {
    ...(isWsl
      ? { wslRevision: prev.wslRevision + 1 }
      : { nativeRevision: prev.nativeRevision + 1 }),
    ...(scanCompletes ? { discoveryScanning: false } : {}),
    ...(!isWsl && !prev.hasCompletedDiscovery ? { hasCompletedDiscovery: true } : {}),
    ...(discoveredAgents !== prev.discoveredAgents ? { discoveredAgents } : {}),
  };
  if (equal && currentLoaded) {
    return discoveryPatch;
  }
  const listPatch: Partial<AgentStatusesStore> = equal
    ? {}
    : isWsl
      ? { wslAgentStatuses: incoming }
      : { agentStatuses: incoming };
  const loadedPatch: Partial<AgentStatusesStore> = isWsl
    ? { wslLoaded: true }
    : { windowsLoaded: true };
  return { ...listPatch, ...loadedPatch, ...discoveryPatch };
}

function omitSlashCommands(capabilities: AgentStatus["capabilities"]): AgentStatus["capabilities"] {
  const { slashCommands: _omitted, ...rest } = capabilities;
  return rest;
}

/**
 * Drop lazily fetched slash-command catalogs before a status is persisted.
 * They are the dominant status payload bulk (full skill descriptions per agent
 * kind) and this snapshot is not their source: the managed host's launch
 * `getAgentStatuses` RPC and the paired host's lazy `loadAgentSlashCommands`
 * refill them. Persisted, they crowd the localStorage quota that drafts share.
 */
function withoutSlashCommands(status: AgentStatus): AgentStatus {
  let runtimeVariants = status.runtimeVariants;
  for (const [name, variant] of Object.entries(status.runtimeVariants ?? {})) {
    if (variant.capabilities?.slashCommands === undefined) continue;
    runtimeVariants = {
      ...runtimeVariants,
      [name]: { ...variant, capabilities: omitSlashCommands(variant.capabilities) },
    };
  }
  const capabilities = status.capabilities;
  const stripsCatalog = capabilities?.slashCommands !== undefined;
  if (!stripsCatalog && runtimeVariants === status.runtimeVariants) return status;
  return {
    ...status,
    ...(stripsCatalog ? { capabilities: omitSlashCommands(capabilities!) } : {}),
    ...(runtimeVariants ? { runtimeVariants } : {}),
  };
}

export const useAgentStatusesStore = create<AgentStatusesStore>()(
  persist(
    (set, get) => ({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
      nativeRevision: 0,
      wslRevision: 0,
      hasCompletedDiscovery: false,
      inFirstLaunchDiscovery: false,
      discoveryScanning: false,
      discoveryAutoHideCancelled: false,
      discoveryHidden: false,
      setDiscoveryHidden: (discoveryHidden) => set({ discoveryHidden }),
      discoveryScope: undefined,
      discoveredAgents: [],
      setAgentStatuses: (incoming) => {
        clearDeferredBulkTimer("native");
        set((prev) => buildStatusUpdatePatch(prev, incoming, "native"));
      },
      setWslAgentStatuses: (incoming) => {
        clearDeferredBulkTimer("wsl");
        set((prev) => buildStatusUpdatePatch(prev, incoming, "wsl"));
      },
      applyRefreshAgentStatuses: (response, wslDistros) => {
        clearDeferredBulkTimer();
        set((prev) => {
          const nextWsl = [
            ...prev.wslAgentStatuses.filter(
              (status) => !wslDistros.includes(status.envDistro ?? ""),
            ),
            ...response.wsl,
          ];
          const nativePatch = buildStatusUpdatePatch(prev, response.windows, "native");
          const afterNative: AgentStatusesStore = { ...prev, ...nativePatch };
          const wslPatch = buildStatusUpdatePatch(afterNative, nextWsl, "wsl");
          return { ...nativePatch, ...wslPatch };
        });
      },
      hydrateFromCache: ({ windows, wsl }) => {
        clearDeferredBulkTimer();
        set((prev) => ({
          agentStatuses: windows,
          wslAgentStatuses: wsl,
          windowsLoaded: true,
          wslLoaded: true,
          nativeRevision: prev.nativeRevision + 1,
          wslRevision: prev.wslRevision + 1,
          hasCompletedDiscovery: true,
          inFirstLaunchDiscovery: false,
          discoveryScanning: false,
          discoveryAutoHideCancelled: false,
          discoveryScope: undefined,
        }));
      },
      beginStartupDiscovery: (scope) => {
        if (isTestingOnboardingSkipped()) {
          if (scope?.kind === "wsl") {
            set((prev) => (prev.wslLoaded ? { wslLoaded: false } : prev));
          }
          return;
        }
        if (!get().hasCompletedDiscovery) {
          get().beginFirstLaunchDiscovery(scope);
        } else if (scope?.kind === "wsl") {
          // A newly requested distro is still loading even when the returning
          // user's scan stays in the background.
          set((prev) => (prev.wslLoaded ? { wslLoaded: false } : prev));
        }
      },
      beginFirstLaunchDiscovery: (scope) => {
        clearDeferredBulkTimer();
        set((prev) => {
          const nextScope = scope ?? { kind: "native" };
          if (nextScope.kind === "native" && prev.windowsLoaded) {
            return prev;
          }
          return {
            inFirstLaunchDiscovery: true,
            discoveryScanning: true,
            discoveryAutoHideCancelled: false,
            discoveryHidden: false,
            discoveryScope: nextScope,
            discoveredAgents: [],
            ...(nextScope.kind === "wsl" ? { wslLoaded: false } : {}),
          };
        });
      },
      resetDiscoveredAgents: () => {
        clearDeferredBulkTimer();
        set((prev) =>
          prev.discoveredAgents.length === 0 &&
          !prev.inFirstLaunchDiscovery &&
          !prev.discoveryScanning &&
          !prev.discoveryAutoHideCancelled &&
          prev.discoveryScope === undefined
            ? prev
            : {
                discoveredAgents: [],
                inFirstLaunchDiscovery: false,
                discoveryScanning: false,
                discoveryAutoHideCancelled: false,
                discoveryScope: undefined,
                discoveryHidden: false,
              },
        );
      },
      pushDiscoveredAgent: (status) =>
        set((prev) => {
          if (
            !prev.inFirstLaunchDiscovery ||
            !isStatusInDiscoveryScope(status, prev.discoveryScope)
          ) {
            return prev;
          }
          // Upsert: a scoped per-row refresh (or a progressive probe result)
          // re-emits an already-listed agent with fresher data — replace its
          // row in place instead of dropping the update.
          const discoveredAgents = upsertAgentStatus(prev.discoveredAgents, status);
          return discoveredAgents === prev.discoveredAgents ? prev : { discoveredAgents };
        }),
      mergeAgentStatus: (status, markLoaded = true) =>
        set((prev) => {
          // Progressive observations update both surfaces in one persisted
          // write. Scoped refreshes only update already-listed discovery rows.
          const updateDiscovery =
            prev.discoveredAgents.some((entry) => sameAgentStatusTarget(entry, status)) ||
            (!markLoaded &&
              prev.inFirstLaunchDiscovery &&
              isStatusInDiscoveryScope(status, prev.discoveryScope));
          const isWsl = status.envKind === "wsl";
          const next = upsertAgentStatus(
            isWsl ? prev.wslAgentStatuses : prev.agentStatuses,
            status,
          );
          return {
            ...(isWsl
              ? { wslAgentStatuses: next, wslLoaded: prev.wslLoaded || markLoaded }
              : { agentStatuses: next, windowsLoaded: prev.windowsLoaded || markLoaded }),
            discoveredAgents: updateDiscovery
              ? upsertAgentStatus(prev.discoveredAgents, status)
              : prev.discoveredAgents,
          };
        }),
      removeAgentStatus: (kind) =>
        set((prev) => {
          const agentStatuses = prev.agentStatuses.filter((status) => status.kind !== kind);
          const wslAgentStatuses = prev.wslAgentStatuses.filter((status) => status.kind !== kind);
          const discoveredAgents = prev.discoveredAgents.filter((status) => status.kind !== kind);
          if (
            agentStatuses.length === prev.agentStatuses.length &&
            wslAgentStatuses.length === prev.wslAgentStatuses.length &&
            discoveredAgents.length === prev.discoveredAgents.length
          ) {
            return prev;
          }
          return { agentStatuses, wslAgentStatuses, discoveredAgents };
        }),
    }),
    {
      name: "poracode-agent-statuses-v1",
      version: 87,
      // hasCompletedDiscovery is additive: old readers ignore it. Keep v67
      // inventories valid; infer the flag from older snapshots before clearing
      // outdated capabilities, independently of supervisor STATUS_CACHE_VERSION.
      // Discovery interaction flags are excluded by partialize and do not
      // change the persisted format.
      // v63-v87 mirror host generations v67-v91. Reuse their unchanged rows
      // through the host codec; only affected providers need new observations.
      migrate: migrateAgentStatusCache,
      // Synchronous localStorage hydration (unlike the IndexedDB-backed app
      // store) so the last-known statuses — and their already-cached provider
      // icons — are in the store on the very first paint, before the async
      // getAgentStatuses RPC resolves. The RPC still runs on launch and
      // overwrites this with fresh results via hydrateFromCache.
      storage: createBestEffortJsonStorage(),
      merge: (persisted, current) => {
        const previous = (persisted ?? {}) as PersistedAgentStatusCache;
        return {
          ...current,
          ...previous,
          hasCompletedDiscovery: hasCompletedDiscovery(previous),
        };
      },
      // Persist resolved statuses, their loaded flags, and discovery history.
      // Discovery interaction fields are session-scoped and reset each launch.
      // Slash-command catalogs are stripped; the host refills them.
      partialize: (state) => ({
        agentStatuses: state.agentStatuses.map(withoutSlashCommands),
        wslAgentStatuses: state.wslAgentStatuses.map(withoutSlashCommands),
        windowsLoaded: state.windowsLoaded,
        wslLoaded: state.wslLoaded,
        hasCompletedDiscovery: state.hasCompletedDiscovery,
      }),
    },
  ),
);

/** Fill a partial RPC view without rolling back events received during its read. */
export function applyPartialAgentStatuses(
  response: AgentStatusesResponse,
  before: Pick<
    AgentStatusesStore,
    "agentStatuses" | "wslAgentStatuses" | "nativeRevision" | "wslRevision"
  >,
): void {
  for (const status of [...response.windows, ...response.wsl]) {
    const current = useAgentStatusesStore.getState();
    const isWsl = status.envKind === "wsl";
    if (
      isWsl
        ? current.wslRevision !== before.wslRevision
        : current.nativeRevision !== before.nativeRevision
    )
      continue;
    const matches = (entry: AgentStatus) => sameAgentStatusTarget(entry, status);
    const previous = (isWsl ? before.wslAgentStatuses : before.agentStatuses).find(matches);
    const existing = (isWsl ? current.wslAgentStatuses : current.agentStatuses).find(matches);
    if (existing === previous) current.mergeAgentStatus(status, false);
  }
}

const deferredBulkTimers: Partial<Record<"native" | "wsl", ReturnType<typeof setTimeout>>> = {};

function clearDeferredBulkTimer(scope?: "native" | "wsl"): void {
  const scopes: readonly ("native" | "wsl")[] = scope ? [scope] : ["native", "wsl"];
  for (const target of scopes) {
    const timer = deferredBulkTimers[target];
    if (timer !== undefined) {
      clearTimeout(timer);
      delete deferredBulkTimers[target];
    }
  }
}

/**
 * Fan a supervisor agent-status event into the store. Shared by every surface
 * that consumes the supervisor stream (main window, quick composer overlay) so
 * the event→action mapping lives in one place.
 *
 * `deferFirstLaunchBulk` delays the terminal bulk events by a second while the
 * first-launch discovery screen is animating, so the last streamed tiles get a
 * beat before the screen fades — only the main window's discovery UI wants it.
 */
export function applyAgentStatusSupervisorEvent(
  event: AgentStatusSupervisorEvent,
  options: { deferFirstLaunchBulk?: boolean } = {},
): void {
  const store = useAgentStatusesStore.getState();
  switch (event.type) {
    case "agent-detected":
      // Cold/invalidated caches also refresh in the background for returning
      // users. Publish each accepted row without waiting for the slowest probe
      // or falsely completing discovery before its terminal bulk event.
      store.mergeAgentStatus(event.status, false);
      break;
    case "agent-status-updated":
      store.mergeAgentStatus(event.status);
      break;
    case "windows-agent-statuses": {
      if (import.meta.env.DEV) performance.mark("poracode:native providers discovered");
      console.log(`[renderer] event: windows-agent-statuses (${event.statuses.length} agents)`);
      if (
        options.deferFirstLaunchBulk &&
        store.inFirstLaunchDiscovery &&
        store.discoveryScope?.kind !== "wsl"
      ) {
        const statuses = event.statuses;
        clearDeferredBulkTimer("native");
        deferredBulkTimers.native = setTimeout(() => {
          delete deferredBulkTimers.native;
          useAgentStatusesStore.setState((prev) =>
            buildStatusUpdatePatch(prev, statuses, "native", { backfillDiscoveredOnly: true }),
          );
        }, 1000);
      } else {
        store.setAgentStatuses(event.statuses);
      }
      break;
    }
    case "wsl-agent-statuses": {
      console.log(`[renderer] event: wsl-agent-statuses (${event.statuses.length} agents)`);
      if (
        options.deferFirstLaunchBulk &&
        store.inFirstLaunchDiscovery &&
        store.discoveryScope?.kind === "wsl"
      ) {
        const statuses = event.statuses;
        clearDeferredBulkTimer("wsl");
        deferredBulkTimers.wsl = setTimeout(() => {
          delete deferredBulkTimers.wsl;
          useAgentStatusesStore.setState((prev) =>
            buildStatusUpdatePatch(prev, statuses, "wsl", { backfillDiscoveredOnly: true }),
          );
        }, 1000);
      } else {
        store.setWslAgentStatuses(event.statuses);
      }
      break;
    }
  }
}

/**
 * Returns true when we haven't received agent statuses yet for the given
 * project's environment.  Callers use this to distinguish "detecting…" from
 * "detected, but nothing installed" — the former shows a spinner, the latter
 * shows the install-agents prompt.
 */
export function isDetectingAgentsForLocation(
  state: { windowsLoaded: boolean; wslLoaded: boolean },
  location: ProjectLocation,
): boolean {
  return location.kind === "wsl" ? !state.wslLoaded : !state.windowsLoaded;
}

export function isDiscoveryActiveForLocation(
  state: { inFirstLaunchDiscovery: boolean; discoveryScope: AgentDiscoveryScope | undefined },
  location: ProjectLocation,
): boolean {
  if (!state.inFirstLaunchDiscovery) return false;
  if (state.discoveryScope?.kind === "all") return true;
  if (location.kind === "wsl") {
    return state.discoveryScope?.kind === "wsl" && state.discoveryScope.distro === location.distro;
  }
  return state.discoveryScope?.kind !== "wsl";
}
