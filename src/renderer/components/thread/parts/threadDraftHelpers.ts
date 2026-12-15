import type {
  AgentCapability,
  AgentStatus,
  ModelFamilySelection,
  ProjectDraftConfig,
  ProviderDraftConfig,
  ThreadConfig,
  ThreadPresentationMode,
} from "@/shared/contracts";
import type { GitStatusResult, GitSwitchBranchResult } from "@/shared/contracts/git";
import type { BuiltInMcpServerId } from "@/shared/contracts/mcpServer";
import type { ThreadCrewBinding } from "@/shared/crew";
import type { ProviderModelPreference } from "@/shared/settings";
import type { ProviderModelSelectionIntent } from "@/renderer/components/common/ProviderModelMenu/parts/types";
import { modelFamilyForModel } from "@/shared/modelFamilySelection";
import { stripBracketParams } from "@/shared/modelLabels";
import { isRetiredPickerKind } from "@/renderer/components/providers/providerManifest";
import { patchConfigForPickedModel, resolveModelSelectionEdit } from "../buildModelPickerControls";
import {
  launchSelectionFields,
  normalizePickedProviderModel,
  resolveApprovalPolicyValue,
  resolveProviderDraftConfig,
  resolveProviderModelPreference,
} from "../threadDraftViewHelpers";

/**
 * The providers a new-thread draft may offer: installed, not retired from the
 * picker, able to present somewhere, enabled in settings, and GUI-capable when
 * the surface is a chat-only composer.
 */
export function installedDraftAgents(
  agentStatuses: readonly AgentStatus[],
  input: { disabledAgents: readonly string[]; chatOnly: boolean | undefined },
): AgentStatus[] {
  return agentStatuses.filter(
    (status) =>
      status.installed &&
      !isRetiredPickerKind(status.kind) &&
      status.capabilities.presentationModes?.length !== 0 &&
      !input.disabledAgents.includes(status.kind) &&
      (!input.chatOnly ||
        (status.capabilities.presentationModes ?? [status.capabilities.presentationMode]).includes(
          "gui",
        )),
  );
}

export function agentSupportsPresentation(
  agent: AgentStatus,
  presentationMode: ThreadPresentationMode,
): boolean {
  return (agent.capabilities.presentationModes ?? [agent.capabilities.presentationMode]).includes(
    presentationMode,
  );
}

/**
 * The exact initial config for an isolated selection (e.g. Side Chat): its own
 * empty/false carriers and selection binding survive, while the crew binding
 * belongs to the draft record rather than the provider config.
 */
export function isolatedSelectionDraftConfig(config: ThreadConfig): ProviderDraftConfig {
  const { crew: _crew, ...initialConfig } = config;
  return {
    model: initialConfig.model ?? "",
    effort: initialConfig.effort ?? "",
    ...(initialConfig.contextSize !== undefined ? { contextSize: initialConfig.contextSize } : {}),
    ...(initialConfig.fast !== undefined ? { fast: initialConfig.fast } : {}),
    ...(initialConfig.thinking !== undefined ? { thinking: initialConfig.thinking } : {}),
    mode: initialConfig.mode ?? "agent",
    approvalPolicy: initialConfig.approvalPolicy ?? "",
    approvalsReviewer: initialConfig.approvalsReviewer ?? "",
    sandboxMode: initialConfig.sandboxMode ?? "",
    ...(initialConfig.runtimeVariant ? { runtimeVariant: initialConfig.runtimeVariant } : {}),
    ...(initialConfig.selectionBinding ? { selectionBinding: initialConfig.selectionBinding } : {}),
  };
}

/**
 * The empty draft a project opens with: last-used runtime/context for the
 * resolved provider, never a model — the catalog effect resolves that once
 * capabilities are known.
 */
export function initialDraftConfig(input: {
  lastDraftConfig: ProjectDraftConfig | undefined;
  preferredAgentKind: AgentStatus["kind"] | undefined;
  isHomeScope: boolean;
  providerConfigs: Record<string, ProviderDraftConfig>;
}): ProviderDraftConfig {
  const { lastDraftConfig, preferredAgentKind, isHomeScope, providerConfigs } = input;
  const initialContext =
    lastDraftConfig &&
    lastDraftConfig.agentKind === preferredAgentKind &&
    lastDraftConfig.contextSize
      ? lastDraftConfig.contextSize
      : !preferredAgentKind || isHomeScope
        ? undefined
        : providerConfigs[preferredAgentKind]?.contextSize;
  const initialRuntime =
    lastDraftConfig?.agentKind === preferredAgentKind
      ? lastDraftConfig?.runtimeVariant
      : preferredAgentKind && !isHomeScope
        ? providerConfigs[preferredAgentKind]?.runtimeVariant
        : undefined;
  return {
    model: "",
    effort: "",
    ...(initialRuntime ? { runtimeVariant: initialRuntime } : {}),
    ...(initialContext !== undefined ? { contextSize: initialContext } : {}),
    mode: "agent",
    approvalPolicy: "",
    approvalsReviewer: "",
    sandboxMode: "",
  };
}

/** Plan is a per-thread choice, so a remembered project draft stores `agent`. */
export function rememberedProjectDraftConfig(config: ProjectDraftConfig): ProjectDraftConfig {
  return config.mode === "plan" ? { ...config, mode: "agent" } : config;
}

/** The app-wide per-model memory for one provider config. */
export function providerModelPreferenceFromConfig(
  config: ProviderDraftConfig,
): ProviderModelPreference {
  return {
    ...(config.effort ? { effort: config.effort } : {}),
    ...(config.fast !== undefined ? { fast: config.fast } : {}),
  };
}

/** A home scope and the chat-only composer never launch into a worktree. */
export function draftWorktreeMode(input: {
  isHomeScope: boolean;
  chatOnly: boolean | undefined;
  worktreeMode: boolean;
}): boolean {
  return input.isHomeScope || input.chatOnly ? false : input.worktreeMode;
}

/** Paint a completed branch switch immediately instead of awaiting the watcher. */
export function branchSwitchStatusPatch(
  result: GitSwitchBranchResult,
): Pick<GitStatusResult, "branch" | "tracking" | "ahead" | "behind"> {
  return {
    branch: result.branch,
    tracking: result.tracking,
    ahead: result.ahead,
    behind: result.behind,
  };
}

/** Approval ids only resolve once the provider advertises a catalog. */
export function draftLaunchApprovalPolicy(
  agent: AgentStatus | undefined,
  preferred: string,
): string {
  return agent?.capabilities.approvalPolicies.length
    ? resolveApprovalPolicyValue(agent, preferred)
    : preferred;
}

/** One-off `@`-mentions for this draft, keyed by built-in MCP server id. */
export function draftMcpMentions(input: {
  browser: boolean;
  crossagents: boolean;
  chrome: boolean;
  computerUse: boolean;
}): Partial<Record<BuiltInMcpServerId, boolean>> {
  return {
    browser: input.browser,
    crossagents: input.crossagents,
    chrome: input.chrome,
    "computer-use": input.computerUse,
  };
}

/**
 * The complete config a draft hands to launch: selection carriers resolved
 * against the active surface, per-draft choices, MCP mentions, and the crew
 * binding (including an explicit clear).
 */
export function draftLaunchConfig(input: {
  draftConfig: ProviderDraftConfig;
  capabilities: AgentCapability | undefined;
  runtimeVariant: ThreadConfig["runtimeVariant"];
  workflows: boolean;
  supportsWorkflows: boolean | undefined;
  mode: ThreadConfig["mode"];
  approvalPolicy: string;
  approvalsReviewer: string;
  sandboxMode: string;
  mcpConfig: Partial<
    Pick<ThreadConfig, "browserMcp" | "crossagentMcp" | "chromeMcp" | "computerUse">
  >;
  crew: ThreadCrewBinding | undefined;
  crewExplicitlyCleared: boolean;
}): ThreadConfig {
  return {
    ...launchSelectionFields(input.draftConfig, input.capabilities),
    ...(input.runtimeVariant ? { runtimeVariant: input.runtimeVariant } : {}),
    ...(input.workflows && input.supportsWorkflows ? { workflows: true } : {}),
    ...(input.mode ? { mode: input.mode } : {}),
    ...(input.approvalPolicy ? { approvalPolicy: input.approvalPolicy } : {}),
    ...(input.approvalsReviewer ? { approvalsReviewer: input.approvalsReviewer } : {}),
    ...(input.sandboxMode ? { sandboxMode: input.sandboxMode } : {}),
    ...input.mcpConfig,
    ...(input.crew ? { crew: input.crew } : input.crewExplicitlyCleared ? { crew: null } : {}),
  };
}

export interface ModelPickOverrides {
  effort?: string;
  fast?: boolean;
  contextSize?: string;
  suppressFailureToast?: boolean;
}

/** Build a non-family model patch preserving bracketed hints and saved preferences. */
export function buildNonFamilyModelPickPatch(input: {
  agent: AgentStatus;
  picked: ReturnType<typeof normalizePickedProviderModel>;
  contextSize: string | undefined;
  approvalPolicy?: string;
  providerConfigs: Record<string, ProviderDraftConfig>;
  providerModelPreferences: Record<string, Record<string, ProviderModelPreference>>;
  overrides?: ModelPickOverrides;
}): Partial<ThreadConfig> {
  const {
    agent,
    picked,
    contextSize,
    approvalPolicy,
    providerConfigs,
    providerModelPreferences,
    overrides,
  } = input;
  const modelPreference = resolveProviderModelPreference(
    agent.kind,
    picked.model,
    providerConfigs,
    providerModelPreferences,
  );
  const effectiveApproval = approvalPolicy || agent.capabilities.defaultApprovalPolicy;
  const fallback =
    contextSize || effectiveApproval
      ? {
          ...(contextSize ? { contextSize } : {}),
          ...(effectiveApproval ? { approvalPolicy: effectiveApproval } : {}),
        }
      : undefined;
  const modelPatch = patchConfigForPickedModel({
    capabilities: agent.capabilities,
    agentKind: agent.kind,
    picked,
    ...(modelPreference ? { preference: modelPreference } : {}),
    ...(fallback ? { fallback } : {}),
    ...(overrides ? { overrides } : {}),
  });
  return {
    ...modelPatch,
    ...(overrides?.effort !== undefined ? { effort: overrides.effort } : {}),
    ...(overrides?.fast !== undefined ? { fast: overrides.fast } : {}),
    ...(overrides?.contextSize ? { contextSize: overrides.contextSize } : {}),
  };
}

function applyResolvedPickOverrides(
  resolved: ProviderDraftConfig,
  overrides?: ModelPickOverrides,
): ProviderDraftConfig {
  if (!overrides) return resolved;
  return {
    ...resolved,
    ...(overrides.effort !== undefined ? { effort: overrides.effort } : {}),
    ...(overrides.fast !== undefined ? { fast: overrides.fast } : {}),
    ...(overrides.contextSize ? { contextSize: overrides.contextSize } : {}),
  };
}

/**
 * Build a temporary draft config while the target surface's model catalog is
 * still probing, preserving saved per-model effort/fast preferences and base controls.
 */
export function buildPendingProbeDraftConfig(input: {
  agentKind: AgentStatus["kind"];
  nextModel: string;
  nextRuntimeVariant: string | undefined;
  baseConfig: Partial<ProviderDraftConfig>;
  providerConfigs: Record<string, ProviderDraftConfig>;
  providerModelPreferences: Record<string, Record<string, ProviderModelPreference>>;
  overrides?: ModelPickOverrides;
}): ProviderDraftConfig {
  const {
    agentKind,
    nextModel,
    nextRuntimeVariant,
    baseConfig,
    providerConfigs,
    providerModelPreferences,
    overrides,
  } = input;
  const modelKey = stripBracketParams(nextModel) || nextModel;
  const preference = resolveProviderModelPreference(
    agentKind,
    modelKey,
    providerConfigs,
    providerModelPreferences,
  );
  const contextSize = overrides?.contextSize || baseConfig.contextSize;
  const fast = overrides?.fast ?? preference?.fast;
  return {
    model: nextModel,
    effort: overrides?.effort ?? preference?.effort ?? "",
    ...(contextSize ? { contextSize } : {}),
    ...(fast !== undefined ? { fast } : {}),
    ...(baseConfig.thinking !== undefined ? { thinking: baseConfig.thinking } : {}),
    ...(nextRuntimeVariant ? { runtimeVariant: nextRuntimeVariant } : {}),
    mode: baseConfig.mode ?? "agent",
    approvalPolicy: baseConfig.approvalPolicy ?? "",
    approvalsReviewer: baseConfig.approvalsReviewer ?? "",
    sandboxMode: baseConfig.sandboxMode ?? "",
  };
}

/**
 * Resolve a model pick against a target provider or target presentation surface.
 * Returns `null` when a family-constrained selection is unavailable on that surface.
 */
export function resolveTargetSurfaceModelPick(input: {
  targetAgentForConfig: AgentStatus;
  nextModel: string;
  selectionIntent: ProviderModelSelectionIntent | undefined;
  baseConfig: Partial<ProviderDraftConfig>;
  providerConfigs: Record<string, ProviderDraftConfig>;
  providerModelPreferences: Record<string, Record<string, ProviderModelPreference>>;
  resetModelCarriers: boolean;
  overrides?: ModelPickOverrides;
}): { resolved: ProviderDraftConfig; relation: ModelFamilySelection | undefined } | null {
  const {
    targetAgentForConfig,
    nextModel,
    selectionIntent,
    baseConfig,
    providerConfigs,
    providerModelPreferences,
    resetModelCarriers,
    overrides,
  } = input;
  const picked = normalizePickedProviderModel(targetAgentForConfig, nextModel);
  const targetModel = picked.model;
  if (modelFamilyForModel(targetAgentForConfig.capabilities, targetModel)) {
    const patch = resolveModelSelectionEdit(
      targetAgentForConfig.capabilities,
      resetModelCarriers ? { ...baseConfig, model: "" } : baseConfig,
      selectionIntent === "family"
        ? { kind: "family", model: targetModel }
        : { kind: "model", model: targetModel },
      { showFailureToast: false },
    );
    if (patch === null) return null;
    const relation =
      selectionIntent === "family"
        ? modelFamilyForModel(targetAgentForConfig.capabilities, patch.model ?? targetModel)
        : undefined;
    const baseResolved = resolveProviderDraftConfig(targetAgentForConfig, {
      ...baseConfig,
      model: patch.model ?? targetModel,
      ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
      ...(patch.fast !== undefined ? { fast: patch.fast } : {}),
    });
    return { resolved: applyResolvedPickOverrides(baseResolved, overrides), relation };
  }

  const targetPreference = resolveProviderModelPreference(
    targetAgentForConfig.kind,
    targetModel,
    providerConfigs,
    providerModelPreferences,
  );
  const baseResolved = resolveProviderDraftConfig(targetAgentForConfig, {
    ...baseConfig,
    model: targetModel,
    ...(targetPreference?.effort !== undefined
      ? { effort: targetPreference.effort }
      : picked.effort !== undefined
        ? { effort: picked.effort }
        : {}),
    ...(picked.contextSize ? { contextSize: picked.contextSize } : {}),
    ...(targetPreference?.fast !== undefined
      ? { fast: targetPreference.fast }
      : picked.fast !== undefined
        ? { fast: picked.fast }
        : {}),
    ...(picked.thinking !== undefined ? { thinking: picked.thinking } : {}),
  });
  return { resolved: applyResolvedPickOverrides(baseResolved, overrides), relation: undefined };
}
