import type { UsageSnapshot } from "@poracode/agents-usage/types";
import { baseAgentKind } from "@/shared/contracts";
import { getProviderManifest } from "./providerManifest";

export function usageDisplayLabel(
  id: string,
  label: string,
  snapshot: UsageSnapshot | undefined,
): string {
  if (!snapshot) return label;
  return getProviderManifest(baseAgentKind(id))?.usageLabel?.(snapshot) ?? label;
}
