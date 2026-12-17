import {
  claudeDefaultHiddenModels,
  formatClaudeModelLabel,
  isClaudeAutoCapable,
  isLegacyClaudeModel,
  parseClaudeModel,
  sortClaudeModels,
  CLAUDE_FABLE_51_MODEL_ID,
  CLAUDE_FABLE_5_MODEL_ID,
  CLAUDE_OPUS_5_MODEL_ID,
  CLAUDE_OPUS_48_MODEL_ID,
  CLAUDE_OPUS_47_MODEL_ID,
  CLAUDE_OPUS_46_MODEL_ID,
  CLAUDE_SONNET_5_MODEL_ID,
  CLAUDE_HAIKU_MODEL_ID,
} from "@/shared/agents/claudeModels";
import { CLAUDE_EFFORT_TIERS } from "@/shared/agents/claudeEfforts";
import type { AgentCapability } from "@/shared/contracts";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import {
  claudeContextManagedModelId,
  CLAUDE_LONG_CONTEXT_SIZES,
  isClaudeExternalLongContextModel,
} from "./contextWindow";

export {
  claudeDefaultHiddenModels,
  formatClaudeModelLabel,
  isClaudeAutoCapable,
  isLegacyClaudeModel,
  parseClaudeModel,
  sortClaudeModels,
  CLAUDE_FABLE_51_MODEL_ID,
  CLAUDE_FABLE_5_MODEL_ID,
  CLAUDE_OPUS_5_MODEL_ID,
  CLAUDE_OPUS_48_MODEL_ID,
  CLAUDE_OPUS_47_MODEL_ID,
  CLAUDE_OPUS_46_MODEL_ID,
  CLAUDE_SONNET_5_MODEL_ID,
  CLAUDE_HAIKU_MODEL_ID,
};

/** Effort choices Poracode exposes for Claude's current frontier models. */
export const CLAUDE_PREMIUM_EFFORT_TIERS: string[] = [...CLAUDE_EFFORT_TIERS];

/**
 * Built-in catalog of explicit Claude Code model ids.
 *
 * Order is significant: the first model is Poracode's default for new Claude
 * threads and delegated runs.
 */
export const CLAUDE_BUILTIN_MODELS: AgentCapability["models"] = [
  { id: CLAUDE_FABLE_51_MODEL_ID, label: "Fable 5.1" },
  { id: CLAUDE_FABLE_5_MODEL_ID, label: "Fable 5" },
  { id: CLAUDE_OPUS_5_MODEL_ID, label: "Opus 5" },
  { id: CLAUDE_OPUS_48_MODEL_ID, label: "Opus 4.8" },
  { id: CLAUDE_OPUS_47_MODEL_ID, label: "Opus 4.7" },
  { id: CLAUDE_OPUS_46_MODEL_ID, label: "Opus 4.6" },
  { id: CLAUDE_SONNET_5_MODEL_ID, label: "Sonnet 5" },
  { id: CLAUDE_HAIKU_MODEL_ID, label: "Haiku" },
];

export const CLAUDE_BUILTIN_MODEL_EFFORTS: AgentCapability["modelEfforts"] = {
  [CLAUDE_FABLE_51_MODEL_ID]: CLAUDE_PREMIUM_EFFORT_TIERS,
  [CLAUDE_FABLE_5_MODEL_ID]: CLAUDE_PREMIUM_EFFORT_TIERS,
  [CLAUDE_OPUS_5_MODEL_ID]: CLAUDE_PREMIUM_EFFORT_TIERS,
  [CLAUDE_OPUS_48_MODEL_ID]: CLAUDE_PREMIUM_EFFORT_TIERS,
  [CLAUDE_OPUS_47_MODEL_ID]: CLAUDE_PREMIUM_EFFORT_TIERS,
  [CLAUDE_OPUS_46_MODEL_ID]: ["low", "medium", "high", "max"],
  [CLAUDE_SONNET_5_MODEL_ID]: CLAUDE_PREMIUM_EFFORT_TIERS,
  haiku: [],
};

export const CLAUDE_BUILTIN_MODEL_CONTEXT_SIZES: NonNullable<AgentCapability["modelContextSizes"]> =
  {
    [CLAUDE_FABLE_51_MODEL_ID]: CLAUDE_LONG_CONTEXT_SIZES,
    [CLAUDE_FABLE_5_MODEL_ID]: CLAUDE_LONG_CONTEXT_SIZES,
    [CLAUDE_OPUS_5_MODEL_ID]: CLAUDE_LONG_CONTEXT_SIZES,
    [CLAUDE_OPUS_48_MODEL_ID]: CLAUDE_LONG_CONTEXT_SIZES,
    [CLAUDE_OPUS_47_MODEL_ID]: CLAUDE_LONG_CONTEXT_SIZES,
    [CLAUDE_OPUS_46_MODEL_ID]: CLAUDE_LONG_CONTEXT_SIZES,
    [CLAUDE_SONNET_5_MODEL_ID]: CLAUDE_LONG_CONTEXT_SIZES,
    // Legacy `sonnet` alias retained for backward compatibility.
    sonnet: CLAUDE_LONG_CONTEXT_SIZES,
  };

export const CLAUDE_BUILTIN_FAST_MODELS: NonNullable<AgentCapability["fastModels"]> = [
  CLAUDE_OPUS_5_MODEL_ID,
  CLAUDE_OPUS_48_MODEL_ID,
  CLAUDE_OPUS_47_MODEL_ID,
  CLAUDE_OPUS_46_MODEL_ID,
];

/** Claude Code's ultracode workflow mode needs a model with xhigh effort. */
export function claudeWorkflowModels(
  modelEfforts: AgentCapability["modelEfforts"],
): NonNullable<AgentCapability["workflowModels"]> {
  return Object.entries(modelEfforts)
    .filter(([, efforts]) => efforts.includes("xHigh"))
    .map(([modelId]) => modelId);
}

export const CLAUDE_BUILTIN_WORKFLOW_MODELS = claudeWorkflowModels(CLAUDE_BUILTIN_MODEL_EFFORTS);

function poracodeEffortId(effort: string): string {
  return effort === "xhigh" ? "xHigh" : effort;
}

/**
 * Dynamic model discovery and capability overlay reported by Claude Code SDK.
 *
 * Preserves built-in prior model versions while dynamically discovering new
 * model releases (e.g. Fable 5.2, Opus 5.1), assigning clean labels, placing them
 * in the proper family/version order, and updating effort and fast metadata.
 */
export function claudeCapabilitiesFromSdkModels(
  sdkModels: readonly ModelInfo[] | undefined,
):
  | Pick<
      AgentCapability,
      | "models"
      | "defaultHiddenModels"
      | "modelEfforts"
      | "modelContextSizes"
      | "fastModels"
      | "workflowModels"
    >
  | undefined {
  if (!sdkModels?.length) return undefined;

  const modelsMap = new Map<string, { id: string; label: string }>();
  for (const model of CLAUDE_BUILTIN_MODELS) {
    modelsMap.set(model.id, { ...model });
  }

  const modelEfforts: Record<string, string[]> = { ...CLAUDE_BUILTIN_MODEL_EFFORTS };
  const modelContextSizes: Record<string, string[]> = { ...CLAUDE_BUILTIN_MODEL_CONTEXT_SIZES };
  const fastModels = new Set(CLAUDE_BUILTIN_FAST_MODELS);
  let matched = false;

  // Keep the built-in selectable alias when the SDK resolves it to a native
  // Haiku release. External profile targets must retain their own identities.
  const aliasTargets = new Map<string, string>();
  for (const model of sdkModels) {
    const rawResolved = model.resolvedModel?.trim();
    const resolved = rawResolved
      ? (claudeContextManagedModelId(rawResolved) ?? rawResolved)
      : undefined;
    if (model.value === CLAUDE_HAIKU_MODEL_ID && resolved && resolved.startsWith("claude-haiku-")) {
      aliasTargets.set(resolved, CLAUDE_HAIKU_MODEL_ID);
    }
  }

  for (const sdkModel of sdkModels) {
    const rawId = sdkModel.resolvedModel || sdkModel.value;
    if (!rawId) continue;
    const resolvedId = claudeContextManagedModelId(rawId.trim()) ?? rawId.trim();
    const modelId = aliasTargets.get(resolvedId) ?? resolvedId;
    if (!modelId || modelId === "default" || modelId === "auto") continue;
    matched = true;

    if (!modelsMap.has(modelId)) {
      const label = formatClaudeModelLabel(
        modelId,
        sdkModel.value === "default" ? undefined : sdkModel.displayName,
      );
      modelsMap.set(modelId, { id: modelId, label });
    }

    if (sdkModel.supportsEffort === false) {
      modelEfforts[modelId] = [];
    } else if (sdkModel.supportedEffortLevels?.length) {
      modelEfforts[modelId] = sdkModel.supportedEffortLevels.map(poracodeEffortId);
    } else if (!modelEfforts[modelId]) {
      modelEfforts[modelId] = [...CLAUDE_PREMIUM_EFFORT_TIERS];
    }

    if (!modelContextSizes[modelId]) {
      const nativeId = /^claude-/i.test(resolvedId) ? resolvedId : undefined;
      const parsed = nativeId ? parseClaudeModel(nativeId) : undefined;
      const supportsLongContext =
        parsed &&
        // Preserve the SDK catalog's 1M fallback for newly released families.
        (parsed.family === "other" ||
          (parsed.family === "fable" && parsed.version >= 5) ||
          (parsed.family === "opus" && parsed.version >= 4.6) ||
          (parsed.family === "sonnet" && parsed.version >= 4.6) ||
          (parsed.family === "haiku" && parsed.version >= 5.5) ||
          /\[1m\]$/i.test(rawId));
      // An external `[1m]` id is the provider's 1M variant: a selectable
      // working window, not a fixed one.
      modelContextSizes[modelId] =
        supportsLongContext || isClaudeExternalLongContextModel(resolvedId)
          ? CLAUDE_LONG_CONTEXT_SIZES
          : nativeId
            ? ["200k"]
            : ["1m"];
    }

    if (sdkModel.supportsFastMode === true) {
      fastModels.add(modelId);
    } else if (sdkModel.supportsFastMode === false) {
      fastModels.delete(modelId);
    }
  }

  if (!matched) return undefined;

  const sortedModels = sortClaudeModels([...modelsMap.values()]);
  const defaultHiddenModels = claudeDefaultHiddenModels(sortedModels);

  return {
    models: sortedModels,
    defaultHiddenModels,
    modelEfforts,
    modelContextSizes,
    fastModels: [...fastModels],
    workflowModels: claudeWorkflowModels(modelEfforts),
  };
}
