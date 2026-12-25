import { decodeAgentStatusCache } from "@/shared/agentStatusCache";
import type { AgentStatus } from "@/shared/contracts";

export type PersistedAgentStatusCache = {
  agentStatuses?: AgentStatus[];
  wslAgentStatuses?: AgentStatus[];
  windowsLoaded?: boolean;
  wslLoaded?: boolean;
  hasCompletedDiscovery?: boolean;
};

export function hasCompletedDiscovery(state: PersistedAgentStatusCache): boolean {
  return (
    state.hasCompletedDiscovery === true ||
    state.windowsLoaded === true ||
    (state.agentStatuses?.length ?? 0) > 0
  );
}

// hasCompletedDiscovery is additive: old readers ignore it. Keep v67
// inventories valid; infer the flag from older snapshots before clearing
// outdated capabilities, independently of supervisor STATUS_CACHE_VERSION.
// Discovery interaction flags are excluded by partialize and do not
// change the persisted format.
// Renderer v88 covered both host v92 and v93. Decode it as v92
// so old v92 observations cannot masquerade as refreshed catalogs.
export function migrateAgentStatusCache(
  persisted: unknown,
  version: number,
): PersistedAgentStatusCache {
  const prev = (persisted ?? {}) as PersistedAgentStatusCache;
  const hostVersions: Record<number, number> = {
    63: 67,
    64: 68,
    65: 69,
    66: 70,
    67: 71,
    68: 72,
    69: 73,
    70: 74,
    71: 75,
    72: 76,
    73: 77,
    74: 78,
    75: 79,
    76: 80,
    77: 81,
    78: 82,
    79: 83,
    80: 84,
    81: 85,
    82: 86,
    83: 87,
    84: 88,
    85: 89,
    86: 90,
    87: 91,
    88: 92,
    89: 94,
    90: 95,
    91: 96,
    92: 97,
    93: 98,
    94: 99,
    95: 100,
  };
  const cached = decodeAgentStatusCache({
    version: hostVersions[version] ?? 1,
    windows: prev.agentStatuses ?? [],
    wsl: prev.wslAgentStatuses ?? [],
  }).statuses;
  return {
    ...prev,
    hasCompletedDiscovery: hasCompletedDiscovery(prev),
    agentStatuses: cached.windows,
    wslAgentStatuses: cached.wsl,
    windowsLoaded: false,
    wslLoaded: false,
  };
}
