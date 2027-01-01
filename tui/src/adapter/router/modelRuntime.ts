import { agentStatusForPresentation, runtimeVariantForSession } from "@/shared/agentSelection";
import type { AgentStatus, Thread } from "@/shared/contracts";
import { normalizeProviderRuntimeSelection } from "@/shared/providerRuntimeSelection";

// OpenCode keys its model picker by (providerID, id). Keep that adapter-only
// key distinct for each runtime and decode it before sending the real model ID.
const RUNTIME_MODEL_PREFIX = "poracode-runtime:";

export function tuiModelKey(model: string, runtimeVariant?: string): string {
  return runtimeVariant
    ? `${RUNTIME_MODEL_PREFIX}${encodeURIComponent(runtimeVariant)}:${model}`
    : model;
}

export function parseTuiModel(providerID: string, modelKey: string, runtimeVariant?: string) {
  const match = /^poracode-runtime:([^:]+):(.*)$/u.exec(modelKey);
  const model = match ? match[2]! : modelKey;
  const normalized = normalizeProviderRuntimeSelection({
    agentKind: providerID,
    config: { runtimeVariant: match ? decodeURIComponent(match[1]!) : runtimeVariant },
    presentationMode: "gui" as const,
  });
  return {
    providerID: normalized.agentKind,
    model,
    runtimeVariant: normalized.config.runtimeVariant,
  };
}

export function tuiThreadModel(thread: Thread) {
  const normalized = normalizeProviderRuntimeSelection(thread);
  return {
    providerID: normalized.agentKind,
    id: tuiModelKey(normalized.config.model, normalized.config.runtimeVariant),
    ...(normalized.config.effort ? { variant: normalized.config.effort } : {}),
  };
}

export function tuiGuiRuntimeId(status: AgentStatus, runtimeVariant?: string): string | undefined {
  const variants = Object.entries(status.runtimeVariants ?? {}).filter(
    ([, variant]) => variant.presentationMode === "gui",
  );
  if (variants.length < 2 && !runtimeVariant) return undefined;
  const runtime = runtimeVariantForSession(status, "gui", undefined, runtimeVariant);
  return variants.find(([, candidate]) => candidate === runtime)?.[0];
}

export function tuiGuiStatus(status: AgentStatus, runtimeVariant?: string) {
  if (!status.runtimeVariants && !runtimeVariant) return status;
  const runtime = runtimeVariantForSession(status, "gui", undefined, runtimeVariant);
  if (!runtime?.installed || runtime.authState !== "authenticated") return undefined;
  return agentStatusForPresentation(status, "gui", undefined, runtimeVariant);
}

export function tuiGuiChoices(
  status: AgentStatus,
): Array<{ status: AgentStatus; runtimeVariant: string | undefined }> {
  if (!status.runtimeVariants) return [{ status, runtimeVariant: undefined }];
  const variants = Object.entries(status.runtimeVariants).filter(
    ([, variant]) => variant.presentationMode === "gui",
  );
  return variants.flatMap(([runtimeVariant]) => {
    const projected = tuiGuiStatus(status, runtimeVariant);
    return projected
      ? [{ status: projected, runtimeVariant: variants.length > 1 ? runtimeVariant : undefined }]
      : [];
  });
}
