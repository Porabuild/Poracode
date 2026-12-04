import { runtimeVariantForSession } from "@/shared/agentSelection";
import type { AgentStatus, AgentCapability } from "@/shared/contracts";
import {
  filterCrossagentCapabilities,
  isCrossagentProviderEnabled,
  presentedCrossagentCapabilities,
  type CrossagentVisibilitySettings,
} from "@/shared/crossagentVisibility";
import type { AgentAdapter } from "@/supervisor/agents/base";
import { resolveSubagentExecution } from "./types";

export type { CrossagentVisibilitySettings } from "@/shared/crossagentVisibility";
export {
  crossagentVisibilityKey,
  filterCrossagentCapabilities,
  globalVisibleCrossagentCapabilities,
  isCrossagentProviderEnabled,
  presentedCrossagentCapabilities,
} from "@/shared/crossagentVisibility";

export function crossagentRuntimeSurfaces(status: AgentStatus, execution: string) {
  if (execution !== "structured" || !status.runtimeVariants) return [];
  return Object.entries(status.runtimeVariants).flatMap(([id, variant]) =>
    variant.presentationMode === "gui" && variant.installed && variant.authState === "authenticated"
      ? [{ id, capabilities: variant.capabilities }]
      : [],
  );
}

export function defaultCrossagentRuntime(
  status: AgentStatus,
  execution: string,
): string | undefined {
  const surfaces = crossagentRuntimeSurfaces(status, execution);
  const preferred = runtimeVariantForSession(status, "gui", undefined);
  return (
    surfaces.find(({ id }) => status.runtimeVariants?.[id] === preferred)?.id ??
    (surfaces.length === 1 ? surfaces[0]?.id : undefined)
  );
}

/** Resolve the exact settings-filtered capability surface accepted at spawn time. */
export function visibleCrossagentCapabilitiesForAdapter(
  adapter: AgentAdapter,
  cachedCapabilities: AgentCapability | undefined,
  settings: CrossagentVisibilitySettings,
): AgentCapability | null {
  if (!isCrossagentProviderEnabled(adapter.kind, settings)) return null;
  const execution = resolveSubagentExecution(adapter);
  if (!execution) return null;
  const base = cachedCapabilities ?? adapter.capabilities;
  const presented = presentedCrossagentCapabilities(execution, base);
  return filterCrossagentCapabilities(adapter.kind, execution, presented, settings);
}
