import { getProviderManifest } from "@/renderer/components/providers/providerManifest";
import { msg } from "@lingui/core/macro";
import type {
  AgentCapability,
  AgentStatus,
  ProjectDraftConfig,
  ProviderDraftConfig,
  SessionRef,
  ThreadConfig,
  ThreadPresentationMode,
} from "@/shared/contracts";
import { baseAgentKind } from "@/shared/contracts";
import { migrateCursorBaseId, parseCursorModelId } from "@/shared/cursorModelId";
import {
  defaultFastEnabled,
  normalizeProviderModelConfig,
} from "@/renderer/components/providers/modelConfig";
import {
  agentStatusForPresentation,
  modelSelectionFor,
  resolveModelSelection,
  resolveReasoningSelection,
} from "@/shared/agentSelection";
import { modelFamilyForModel } from "@/shared/modelFamilySelection";
import { i18n } from "@/renderer/i18n/i18n";
import type { ProviderModelPreference } from "@/shared/settings";
import { getConfigNormalizer } from "@/renderer/components/providers/providerComposer";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import {
  composerPermissionCapabilities,
  resolveComposerDefaultApprovalPolicy,
} from "@/shared/agents/permissionModes";

export function resolveProviderModelPreference(
  agentKind: AgentStatus["kind"],
  model: string,
  providerConfigs: Record<string, ProviderDraftConfig>,
  providerModelPreferences: Record<string, Record<string, ProviderModelPreference>>,
): ProviderModelPreference | undefined {
  const saved = providerModelPreferences[agentKind]?.[model];
  if (saved) return saved;

  const legacy = providerConfigs[agentKind];
  if (legacy?.model !== model) return undefined;
  return {
    ...(legacy.effort ? { effort: legacy.effort } : {}),
    ...(legacy.fast !== undefined ? { fast: legacy.fast } : {}),
  };
}

export function resolvePreferredAgentKind(
  installedAgents: AgentStatus[],
  lastDraftConfig?: ProjectDraftConfig,
): AgentStatus["kind"] | undefined {
  if (lastDraftConfig) {
    const savedAgent = installedAgents.find((agent) => agent.kind === lastDraftConfig.agentKind);
    if (savedAgent) {
      return savedAgent.kind;
    }
  }

  return installedAgents[0]?.kind;
}

/**
 * Resolve the saved draft posture for one provider, overlaying the app-wide
 * per-model preferences the way every non-family model expects.
 *
 * When `capabilities` is given and the saved model is a member of that
 * surface's projected family relation, the saved family's own carriers are
 * authoritative instead: the project/provider-saved `effort`/`fast` are kept
 * verbatim — inert seeds stay inert and independent choices stay as chosen —
 * and the preference overlay is skipped. Preferences are keyed by model UID
 * only, and the same UID accepts both carrier semantics across presentation
 * surfaces, so replaying them onto a family member would overwrite a valid
 * Terminal draft with GUI carriers (or the reverse).
 */
export function resolveSavedProviderDraftConfig(
  agentKind: AgentStatus["kind"],
  savedProjectDraftConfig: ProjectDraftConfig | undefined,
  providerConfigs: Record<string, ProviderDraftConfig>,
  providerModelPreferences: Record<string, Record<string, ProviderModelPreference>> = {},
  capabilities?: AgentCapability,
): Partial<ProviderDraftConfig> | undefined {
  // Existing records stay readable; Plan is a per-thread choice rather than a saved default.
  const lastDraftConfig: ProjectDraftConfig | undefined =
    savedProjectDraftConfig?.mode === "plan"
      ? { ...savedProjectDraftConfig, mode: "agent" }
      : savedProjectDraftConfig;
  const savedProviderConfig = providerConfigs[agentKind];
  const providerConfig: ProviderDraftConfig | undefined =
    savedProviderConfig?.mode === "plan"
      ? { ...savedProviderConfig, mode: "agent" }
      : savedProviderConfig;
  if (lastDraftConfig?.agentKind === agentKind && lastDraftConfig.model.trim()) {
    if (capabilities && modelFamilyForModel(capabilities, lastDraftConfig.model)) {
      // An own empty `contextSize` is an exact carrier; only an absent one
      // (a draft that predates context persistence) inherits the preset.
      return {
        ...lastDraftConfig,
        ...(lastDraftConfig.contextSize === undefined && providerConfig?.contextSize
          ? { contextSize: providerConfig.contextSize }
          : {}),
      };
    }
    const projectConfig = { ...lastDraftConfig };
    delete projectConfig.effort;
    delete projectConfig.fast;
    const modelPreference = resolveProviderModelPreference(
      agentKind,
      lastDraftConfig.model,
      providerConfigs,
      providerModelPreferences,
    );
    // Older project drafts predate context-window persistence. Preserve their
    // other choices while filling only that missing field from the provider preset.
    // Effort and Fast are app-wide model preferences rather than project state.
    return {
      ...projectConfig,
      ...(!lastDraftConfig.contextSize && providerConfig?.contextSize
        ? { contextSize: providerConfig.contextSize }
        : {}),
      ...(modelPreference?.effort !== undefined ? { effort: modelPreference.effort } : {}),
      ...(modelPreference?.fast !== undefined ? { fast: modelPreference.fast } : {}),
    };
  }

  if (!providerConfig) return undefined;
  if (capabilities && modelFamilyForModel(capabilities, providerConfig.model)) {
    return { ...providerConfig };
  }
  const modelPreference = resolveProviderModelPreference(
    agentKind,
    providerConfig.model,
    providerConfigs,
    providerModelPreferences,
  );
  return {
    ...providerConfig,
    ...(modelPreference?.effort !== undefined ? { effort: modelPreference.effort } : {}),
    ...(modelPreference?.fast !== undefined ? { fast: modelPreference.fast } : {}),
  };
}

export function resolveModelValue(agent: AgentStatus, preferred?: string): string {
  const normalized = normalizeProviderModelConfig(
    agent.kind,
    normalizeCursorPreferredDraft(
      agent,
      preferred !== undefined ? { model: preferred } : undefined,
    ) ?? {},
    agent.capabilities.models,
  );
  return resolveModelSelection(agent.capabilities, normalized.model);
}

export function resolveEffortValue(agent: AgentStatus, model: string, preferred?: string): string {
  return resolveReasoningSelection(agent.capabilities, model, preferred);
}

export function resolveContextSizeValue(
  agent: AgentStatus,
  model: string,
  preferred?: string,
): string | undefined {
  const allowed = agent.capabilities.modelContextSizes?.[model];
  if (!allowed?.length) return agent.capabilities.defaultContextSize;
  if (preferred && allowed.includes(preferred)) return preferred;
  return allowed[0];
}

export function resolveFastValue(agent: AgentStatus, model: string, preferred?: boolean): boolean {
  if (!supportsUsableFastMode(agent.capabilities, model)) return false;
  return preferred === true;
}

/**
 * The model supports fast mode AND the account can actually use it. Returns
 * false when fast mode is gated (e.g. org-disabled, `fastDisabledReason` set) so
 * the `/fast` command and provider hand-off don't enable an unusable mode. The
 * Fast *toggle* still renders (disabled) — that path keys off `fastModels` +
 * `fastDisabledReason` directly so it can show the explanatory tooltip.
 */
export function supportsUsableFastMode(capabilities: AgentCapability, model: string): boolean {
  return modelSelectionFor(capabilities, model).fast.available;
}

export function resolveThinkingValue(
  agent: AgentStatus,
  model: string,
  preferred?: boolean,
): boolean {
  if (!agent.capabilities.thinkingModels?.includes(model)) return false;
  return preferred === true;
}

export function resolveModeValue(agent: AgentStatus, preferred?: string): string {
  const modes = agent.capabilities.modes;
  return preferred && modes.includes(preferred as "agent" | "plan" | "autopilot")
    ? preferred
    : (modes[0] ?? "agent");
}

export { formatEffortLabel } from "@/renderer/components/common/effortLabel";

/**
 * Keep a provider-declared default or bypass policy while its catalog is empty;
 * once advertised, only supported ids win. Carrying an unsupported id through
 * as "" left the draft with no permission selected —
 * and dual-runtime providers hit that on every draft, because one id space
 * (Antigravity's `agy` says `yolo`) is not the other's (Chat says `never`).
 * Falling back to the provider's declared default keeps a valid posture
 * selected instead.
 */
export function resolveApprovalPolicyValue(
  agent: AgentStatus,
  preferred?: string,
  showAllPermissionModes: boolean = useSharedSettings.getState().showAllPermissionModes,
): string {
  const policies = agent.capabilities.approvalPolicies;
  // A restrictive read-only selection must fail closed when a probe or provider
  // update stops advertising it. Substituting the provider default could turn a
  // deliberate no-write launch into an unrestricted one.
  if (preferred === "read-only") return preferred;
  if (policies.length === 0) {
    return preferred &&
      (preferred === agent.capabilities.defaultApprovalPolicy ||
        preferred === agent.capabilities.bypassPermissions?.approvalPolicy)
      ? preferred
      : "";
  }
  if (preferred !== undefined && policies.some((p) => p.id === preferred)) {
    return preferred;
  }
  // A provider default the picker would hide moves to Auto, else Trusted,
  // unless the user shows all permission modes.
  const explicit = resolveComposerDefaultApprovalPolicy(agent.capabilities, showAllPermissionModes);
  if (explicit && policies.some((p) => p.id === explicit)) {
    return explicit;
  }
  return policies[0]?.id ?? "";
}

export function resolveSandboxModeValue(agent: AgentStatus, preferred?: string): string {
  const modes = agent.capabilities.sandboxModes;
  if (modes.length === 0) {
    return preferred &&
      (preferred === agent.capabilities.defaultSandboxMode ||
        preferred === agent.capabilities.bypassPermissions?.sandboxMode)
      ? preferred
      : "";
  }
  if (preferred !== undefined) {
    return modes.some((m) => m.id === preferred) ? preferred : "";
  }
  const explicit = agent.capabilities.defaultSandboxMode;
  if (explicit && modes.some((m) => m.id === explicit)) {
    return explicit;
  }
  return modes[0]?.id ?? "";
}

function normalizeCursorPreferredDraft(
  agent: AgentStatus,
  preferred?: Partial<ProviderDraftConfig>,
): Partial<ProviderDraftConfig> | undefined {
  if (
    (baseAgentKind(agent.kind) !== "cursor" && agent.capabilities.runtimeLabel !== "SDK") ||
    !preferred?.model
  ) {
    return preferred;
  }
  if (agent.capabilities.models.some((model) => model.id === preferred.model)) {
    return preferred;
  }

  const parsed = parseCursorModelId(preferred.model);
  const baseModel = migrateCursorBaseId(parsed.baseId);
  if (!agent.capabilities.models.some((model) => model.id === baseModel)) {
    return preferred;
  }

  return {
    ...preferred,
    model: baseModel,
    ...(parsed.effort && !preferred.effort ? { effort: parsed.effort } : {}),
    ...(parsed.contextSize && !preferred.contextSize ? { contextSize: parsed.contextSize } : {}),
    fast: preferred.fast ?? parsed.fast,
    thinking: preferred.thinking ?? parsed.thinking,
  };
}

export function normalizePickedProviderModel(
  agent: AgentStatus,
  modelId: string,
): {
  model: string;
  effort?: string;
  contextSize?: string;
  fast?: boolean;
  thinking?: boolean;
} {
  const normalized = normalizeProviderModelConfig(
    agent.kind,
    normalizeCursorPreferredDraft(agent, { model: modelId }) ?? { model: modelId },
    agent.capabilities.models,
  );
  return {
    model: normalized.model ?? modelId,
    ...(normalized.effort !== undefined ? { effort: normalized.effort } : {}),
    ...(normalized.contextSize !== undefined ? { contextSize: normalized.contextSize } : {}),
    ...(normalized.fast !== undefined ? { fast: normalized.fast } : {}),
    ...(normalized.thinking !== undefined ? { thinking: normalized.thinking } : {}),
  };
}

export function resolveProviderDraftConfig(
  agent: AgentStatus,
  preferred?: Partial<ProviderDraftConfig>,
): ProviderDraftConfig {
  const preferredModelConfig = normalizeProviderModelConfig(
    agent.kind,
    normalizeCursorPreferredDraft(agent, preferred) ?? {},
    agent.capabilities.models,
  );
  // Normalize surface-specific intent before unsupported values fall back to
  // defaults, so a restored permission alias keeps its original posture.
  const normalizer = getConfigNormalizer(agent.kind);
  const normalizedApprovalPolicy = normalizer?.({
    capabilities: agent.capabilities,
    config: { ...preferredModelConfig, model: preferredModelConfig.model ?? "" },
    presentationMode: agent.capabilities.presentationMode,
  }).approvalPolicy;
  const normalizedPreferred = {
    ...preferredModelConfig,
    ...(normalizedApprovalPolicy !== undefined ? { approvalPolicy: normalizedApprovalPolicy } : {}),
  };
  const nextModel = resolveModelValue(agent, normalizedPreferred.model);
  // Family members own their display coordinates: a model-bound axis carries
  // them in the exact UID (restore keeps the stored seeds — an empty effort and
  // a false Fast stay inert and are never ladder-filled), and a config-bound
  // axis keeps whatever the user saved for the accepted pair even when the
  // detection ladder disagrees. A meaningful legacy override is preserved as-is
  // so the strict resolver keeps rejecting it until an explicit edit replaces
  // the selection.
  const family = modelFamilyForModel(agent.capabilities, normalizedPreferred.model);
  const effortBound = family?.bindings.effort === "model";
  const nextEffort = family
    ? effortBound
      ? (normalizedPreferred.effort ?? "")
      : (normalizedPreferred.effort ??
        resolveEffortValue(agent, nextModel, normalizedPreferred.effort))
    : resolveEffortValue(agent, nextModel, normalizedPreferred.effort);
  const nextContext = family
    ? (normalizedPreferred.contextSize ??
      resolveContextSizeValue(agent, nextModel, normalizedPreferred.contextSize))
    : resolveContextSizeValue(agent, nextModel, normalizedPreferred.contextSize);
  const supportsFast = supportsUsableFastMode(agent.capabilities, nextModel);
  // A declared fastModels list is authoritative: a model it does not name
  // cannot carry Fast, so a saved `true` must not survive the selection. An
  // undeclared list stays unknown and keeps the legacy saved value (providers
  // that have not published per-model Fast support yet).
  const fastKnown =
    agent.capabilities.fastModels !== undefined ||
    agent.capabilities.fastDisabledReason !== undefined;
  // Fast mode is the composer's default for every model that can actually use
  // it unless the provider declares an opt-in default. AI helpers call
  // `resolveFastValue` directly and keep their opt-in default, so background
  // work doesn't silently spend fast requests.
  const fastBound = family?.bindings.fast === "model";
  const nextFast = family
    ? fastBound
      ? (normalizedPreferred.fast ?? false)
      : fastKnown && !supportsFast
        ? false
        : (normalizedPreferred.fast ??
          resolveFastValue(
            agent,
            nextModel,
            normalizedPreferred.fast ?? defaultFastEnabled(agent.kind),
          ))
    : resolveFastValue(
        agent,
        nextModel,
        normalizedPreferred.fast ?? defaultFastEnabled(agent.kind),
      );
  // Thinking starts enabled for every model that offers the toggle. An
  // explicitly saved `false` remains authoritative.
  const nextThinking = family
    ? (normalizedPreferred.thinking ??
      resolveThinkingValue(agent, nextModel, normalizedPreferred?.thinking ?? true))
    : resolveThinkingValue(agent, nextModel, normalizedPreferred?.thinking ?? true);
  const supportsThinking = agent.capabilities.thinkingModels?.includes(nextModel) === true;
  const nextMode = resolveModeValue(agent, normalizedPreferred?.mode) as
    | "agent"
    | "plan"
    | "autopilot";
  // Permission defaults follow the composer rule (a hidden provider default
  // becomes Auto or Trusted together with its declared reviewer/sandbox).
  const permissionAgent = {
    ...agent,
    capabilities: composerPermissionCapabilities(
      agent.capabilities,
      useSharedSettings.getState().showAllPermissionModes,
    ),
  };
  const nextApproval = resolveApprovalPolicyValue(
    permissionAgent,
    normalizedPreferred?.approvalPolicy,
  );
  const nextSandbox = resolveSandboxModeValue(permissionAgent, normalizedPreferred?.sandboxMode);
  const nextReviewer =
    normalizedPreferred?.approvalsReviewer ?? permissionAgent.capabilities.defaultApprovalsReviewer;

  return {
    model: nextModel,
    ...(preferred?.runtimeVariant ? { runtimeVariant: preferred.runtimeVariant } : {}),
    effort: nextEffort,
    // A family member's own empty context is an exact carrier, not "unset".
    ...(nextContext !== undefined &&
    (nextContext !== "" || (family && normalizedPreferred.contextSize !== undefined))
      ? { contextSize: nextContext }
      : {}),
    ...(supportsFast ||
    (family && (family.bindings.fast === "model" || normalizedPreferred.fast !== undefined))
      ? { fast: nextFast }
      : {}),
    ...(supportsThinking || (family && normalizedPreferred.thinking !== undefined)
      ? { thinking: nextThinking }
      : {}),
    mode: nextMode,
    approvalPolicy: nextApproval,
    ...(nextReviewer !== undefined ? { approvalsReviewer: nextReviewer } : {}),
    sandboxMode: nextSandbox,
    // Restoration copies a recorded binding intact — never minted or repaired
    // here; deliberate edits re-derive it through the shared mutation.
    ...(preferred?.selectionBinding ? { selectionBinding: preferred.selectionBinding } : {}),
  };
}

/**
 * The selection fields a launch carries (draft start, provider handoff). A
 * family member's own carriers
 * — empty strings, `false`, and absence alike — and its selection binding are
 * exact and forwarded verbatim; other models keep the projection that omits
 * empty and unsupported values.
 */
export function launchSelectionFields(
  config: ProviderDraftConfig,
  capabilities: AgentCapability | undefined,
): Pick<
  ThreadConfig,
  "model" | "effort" | "contextSize" | "fast" | "thinking" | "selectionBinding"
> {
  const { model, effort, contextSize, fast, thinking, selectionBinding } = config;
  if (capabilities && modelFamilyForModel(capabilities, model)) {
    return {
      model,
      ...(effort !== undefined ? { effort } : {}),
      ...(contextSize !== undefined ? { contextSize } : {}),
      ...(fast !== undefined ? { fast } : {}),
      ...(thinking !== undefined ? { thinking } : {}),
      ...(selectionBinding ? { selectionBinding } : {}),
    };
  }
  return {
    model,
    ...(effort ? { effort } : {}),
    ...(contextSize ? { contextSize } : {}),
    ...(capabilities && supportsUsableFastMode(capabilities, model) ? { fast: fast ?? false } : {}),
    ...(thinking ? { thinking } : {}),
  };
}

export function runtimeVariantForDraft(agent: AgentStatus, saved: string | undefined) {
  const manifest = getProviderManifest(agent.kind);
  if (!manifest?.groupPickerRuntimes) return undefined;
  if (saved) return saved;
  const preferred = manifest.legacyGuiRuntimeVariant;
  const runtimes = agent.runtimeVariants;
  if (preferred && runtimes?.[preferred]?.authState === "authenticated") return preferred;
  return (
    Object.entries(runtimes ?? {}).find(
      ([, variant]) =>
        variant.presentationMode === "gui" &&
        variant.installed &&
        variant.authState === "authenticated",
    )?.[0] ?? preferred
  );
}

export function agentWithCapabilities(
  agent: AgentStatus,
  presentationMode: ThreadPresentationMode,
  runtimeVariant?: ThreadConfig["runtimeVariant"],
  sessionRef?: SessionRef,
): AgentStatus {
  const preferred =
    presentationMode === "gui" && runtimeVariant
      ? agent.runtimeVariants?.[runtimeVariant]
      : undefined;
  if (preferred?.presentationMode === presentationMode && runtimeVariant) {
    return agentStatusForPresentation(
      { ...agent, runtimeVariants: { [runtimeVariant]: preferred } },
      presentationMode,
    );
  }
  return agentStatusForPresentation(agent, presentationMode, sessionRef);
}

export function formatAgentList(names: string[]): string {
  if (names.length === 0) return i18n._(msg`a supported coding agent`);
  if (names.length === 1) return names[0]!;
  const head = names.slice(0, -1).join(", ");
  const tail = names.at(-1)!;
  return i18n._(msg`${head}, or ${tail}`);
}
