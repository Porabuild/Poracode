// Explicit registration only. Provider-owned retired ACP registry declarations
// stay in provider folders; shared registry code queries this module generically.
import { cursorRetiredAcpRegistryEntry } from "./cursor/retiredAcpRegistry";
import { antigravityRetiredAcpRegistryEntry } from "./antigravity/retiredAcpRegistry";

export interface RetiredAcpRegistryEntry {
  readonly id: string;
  readonly reason: string;
}

const retiredEntries: readonly RetiredAcpRegistryEntry[] = [
  antigravityRetiredAcpRegistryEntry,
  cursorRetiredAcpRegistryEntry,
];

export const RETIRED_ACP_REGISTRY_IDS: ReadonlySet<string> = new Set(
  retiredEntries.map((entry) => entry.id),
);

const retiredReasonById = new Map<string, string>(
  retiredEntries.map((entry) => [entry.id, entry.reason]),
);

export function isRetiredAcpRegistryAgent(id: string): boolean {
  return RETIRED_ACP_REGISTRY_IDS.has(id);
}

export function retiredAcpRegistryReason(id: string): string | undefined {
  return retiredReasonById.get(id);
}
