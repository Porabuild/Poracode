import type { AgentCapability } from "@/shared/contracts";
import type { SessionConfigOptions } from "@/shared/contracts/sessionConfigOptions";
import { canonicalizeEffortId } from "@/shared/effortOrder";
import { parseBracketParams, stripBracketParams } from "@/shared/modelLabels";
import { capabilitiesForSessionConfig } from "@/shared/sessionConfigCapabilities";
import { getProviderManifest } from "./providerManifest";

export interface NormalizableModelConfig {
  model?: string | undefined;
  effort?: string | undefined;
  contextSize?: string | undefined;
  fast?: boolean | undefined;
  thinking?: boolean | undefined;
}

export function defaultFastEnabled(agentKind: string): boolean {
  return getProviderManifest(agentKind)?.defaultFastEnabled ?? true;
}

/**
 * Detection capabilities overlaid with the live session catalog, then the
 * provider's composer projection. The projection runs after the overlay so a
 * variant the session lists as its own model can fold back into its control.
 */
export function composerCapabilitiesForSession(
  agentKind: string,
  base: AgentCapability,
  options: SessionConfigOptions | null | undefined,
): AgentCapability {
  const overlaid = capabilitiesForSessionConfig(base, options);
  return getProviderManifest(agentKind)?.projectComposerCapabilities?.(overlaid) ?? overlaid;
}

/** Provider-owned composer projection without a live session overlay. */
export function projectProviderComposerCapabilities(
  agentKind: string,
  capabilities: AgentCapability,
): AgentCapability {
  return (
    getProviderManifest(agentKind)?.projectComposerCapabilities?.(capabilities) ?? capabilities
  );
}

export function normalizeProviderModelConfig<T extends NormalizableModelConfig>(
  agentKind: string,
  config: T,
  models: readonly { id: string }[],
): T & Omit<NormalizableModelConfig, "model"> {
  const manifestNormalizer = getProviderManifest(agentKind)?.normalizeModelConfig;
  const afterProvider = manifestNormalizer?.(config, models) ?? config;
  const currentModel = afterProvider.model;
  if (
    !currentModel ||
    !currentModel.includes("[") ||
    models.some((candidate) => candidate.id === currentModel)
  ) {
    return afterProvider;
  }
  const stripped = stripBracketParams(currentModel);
  if (!stripped) return afterProvider;
  const candidateConfig = { ...afterProvider, model: stripped };
  const normalizedStripped = manifestNormalizer?.(candidateConfig, models) ?? candidateConfig;
  if (
    !normalizedStripped.model ||
    !models.some((candidate) => candidate.id === normalizedStripped.model)
  ) {
    return afterProvider;
  }
  const params = parseBracketParams(currentModel);
  const rawEffort = params.reasoning ?? params.effort;
  const parsedEffort = rawEffort ? canonicalizeEffortId(rawEffort) : undefined;
  const parsedContextSize = params.context;
  const parsedFast = params.fast === "true" ? true : params.fast === "false" ? false : undefined;
  const parsedThinking =
    params.thinking === "true" ? true : params.thinking === "false" ? false : undefined;
  return {
    ...normalizedStripped,
    ...(parsedEffort && !normalizedStripped.effort ? { effort: parsedEffort } : {}),
    ...(parsedContextSize && !normalizedStripped.contextSize
      ? { contextSize: parsedContextSize }
      : {}),
    ...(parsedFast !== undefined && normalizedStripped.fast === undefined
      ? { fast: parsedFast }
      : {}),
    ...(parsedThinking !== undefined && normalizedStripped.thinking === undefined
      ? { thinking: parsedThinking }
      : {}),
  };
}

export function canonicalProviderModelId(
  agentKind: string,
  model: string,
  models: readonly { id: string }[],
): string {
  return normalizeProviderModelConfig(agentKind, { model }, models).model;
}
