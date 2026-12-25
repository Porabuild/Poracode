import { useShallow } from "zustand/shallow";
import { baseAgentKind, type AgentStatus } from "@/shared/contracts";
import { formatHumanModelLabel } from "@/shared/modelLabels";
import { resolveModelLabel } from "@/renderer/components/providers/modelDisplay";
import { providerProfileDisplayName } from "@/renderer/components/providers/providerManifest";
import { useAgentStatusesStore } from "@/renderer/state/agentStatusesStore";

const MODEL_KEY_SEPARATOR = String.fromCharCode(0x1f);

export interface ProfileModelDisplay {
  providerKey: string | undefined;
  modelLabel: string;
  accountSuffix: string | undefined;
}

export function useProfileAgentStatuses(): AgentStatus[] {
  return useAgentStatusesStore(
    useShallow((state) => [...state.agentStatuses, ...state.wslAgentStatuses]),
  );
}

/** Extract the host-formatted account suffix from `"model (Provider - Suffix)"`. */
function extractHostAccountSuffix(label: string | undefined): string | undefined {
  if (!label) return undefined;
  const match = /\([^()]+ - ([^()]+)\)$/.exec(label.trim());
  const suffix = match?.[1]?.trim();
  return suffix && suffix !== "default" ? suffix : undefined;
}

/**
 * Formats a profile model entry (`"<account>\x1f<modelId>"`) into a provider
 * icon key, Poracode human-readable model name (preferring installed provider
 * capability labels, falling back to `formatHumanModelLabel`), and optional
 * non-default account suffix instead of raw `"id (Provider)"` strings.
 */
export function formatProfileModelEntry(
  entry: { key: string; label?: string },
  statuses: readonly AgentStatus[] = [],
): ProfileModelDisplay {
  const sep = entry.key.indexOf(MODEL_KEY_SEPARATOR);
  if (sep < 0) {
    return {
      providerKey: undefined,
      modelLabel: entry.label || entry.key,
      accountSuffix: undefined,
    };
  }

  const accountKey = entry.key.slice(0, sep);
  const rawModelId = entry.key.slice(sep + 1);
  const providerKey = accountKey ? baseAgentKind(accountKey) : undefined;
  const colonIdx = accountKey.indexOf(":");
  const rawInstance = colonIdx > 0 ? accountKey.slice(colonIdx + 1) : "";

  const exactStatus = accountKey
    ? statuses.find((candidate) => candidate.kind === accountKey)
    : undefined;
  const status =
    exactStatus ??
    (providerKey
      ? statuses.find((candidate) => baseAgentKind(candidate.kind) === providerKey)
      : undefined);

  const accountSuffix =
    rawInstance && rawInstance !== "default"
      ? (exactStatus && providerProfileDisplayName(exactStatus.label, exactStatus.kind)) ||
        extractHostAccountSuffix(entry.label) ||
        rawInstance
      : undefined;

  const resolved = resolveModelLabel(status, rawModelId);
  const modelLabel =
    resolved && resolved !== rawModelId
      ? resolved
      : formatHumanModelLabel(rawModelId) || entry.label || rawModelId;

  return {
    providerKey,
    modelLabel,
    accountSuffix,
  };
}
