import { Zap } from "lucide-react";
import { msg } from "@lingui/core/macro";
import { toast } from "@heroui/react";
import type {
  AgentCapability,
  AgentStatus,
  Thread,
  ThreadConfig,
  ThreadPresentationMode,
} from "@/shared/contracts";
import type { ThreadConfigCrew } from "@/shared/crew";
import { baseAgentKind, isThreadConfigEqual } from "@/shared/contracts";
import { migrateCursorBaseId, parseCursorModelId } from "@/shared/cursorModelId";
import type { ModelFamilyConfig, ModelSelectionEdit } from "@/shared/modelFamilySelection";
import {
  applyModelSelectionEdit,
  modelFamilyDisplayConfig,
  modelFamilyEfforts,
  modelFamilyFastAvailable,
  modelFamilyForModel,
} from "@/shared/modelFamilySelection";
import { i18n } from "@/renderer/i18n/i18n";
import {
  composerCapabilitiesForSession,
  defaultFastEnabled,
  normalizeProviderModelConfig,
  type NormalizableModelConfig,
} from "@/renderer/components/providers/modelConfig";
import type { SelectionBindingOwner } from "@/shared/selectionBinding.schemas";
import {
  applyComposerSelectionMutation,
  type ComposerSelectionOrigin,
} from "./composerSelectionMutation";
import {
  statusToMenuProvider,
  type ProviderModelMenuProvider,
} from "@/renderer/components/common/ProviderModelMenu/parts/buildItems";
import type { ProviderModelSelection } from "@/renderer/components/common/ProviderModelMenu/parts/types";
import {
  modelVisibilityKey,
  providerLabelForPresentation,
  providerMenuKey,
  providerVisibilityKey,
} from "@/renderer/components/common/ProviderModelMenu/parts/providerIdentity";
import {
  getProviderManifest,
  isRetiredPickerKind,
} from "@/renderer/components/providers/providerManifest";
import {
  getComposerControls,
  getConfigNormalizer,
} from "@/renderer/components/providers/providerComposer";
import { EffortIcon } from "@/renderer/components/providers/EffortIcon";
import {
  capabilitiesForPresentation,
  filterHiddenModels,
  modelSelectionFor,
  resolveReasoningSelection,
  supportsWorkflowMode,
  withModelVisible,
} from "@/shared/agentSelection";
import type { ComposerControl } from "./ThreadComposer";
import {
  agentWithCapabilities,
  formatEffortLabel,
  normalizePickedProviderModel,
  supportsUsableFastMode,
} from "./threadDraftViewHelpers";
import type { ProviderModelPreference } from "@/shared/settings";
import { threadCrewBinding } from "@/shared/crew";

export type ModelPickerConfigPatch = {
  model?: string;
  effort?: string;
  contextSize?: string;
  fast?: boolean;
  thinking?: boolean;
  workflows?: boolean;
  approvalPolicy?: string;
};

export type BuildModelPickerControlsInput = {
  providers: ProviderModelMenuProvider[];
  selectedAgentKind: string;
  model: string;
  effort?: string;
  contextSize?: string;
  fast?: boolean;
  thinking?: boolean;
  workflows?: boolean;
  capabilities: AgentCapability;
  presentationMode?: ThreadPresentationMode;
  currentRuntimeVariant?: string;
  lockedAgentKind?: string;
  /** Machine whose provider-order preference applies to the picker. */
  machineKey?: string;
  isDisabled?: boolean;
  hideLabelOnWrap?: boolean;
  includeFastToggle?: boolean;
  /** Offer the workflow-mode toggle; only thread launches and live threads carry it. */
  includeWorkflowsToggle?: boolean;
  /** Ask before applying a context-size change (see `AgentCapability`). */
  confirmContextChange?: boolean;
  /** Include the declared subagent interruption consequence in the confirmation. */
  contextSizeReloadStopsSubagents?: boolean;
  onProviderModelChange: (next: ProviderModelSelection) => void;
  /**
   * One resolved config edit. `origin` is the optional ephemeral
   * selection-event metadata (see `ComposerSelectionOrigin`): a patch the
   * shared relation helper resolved carries `family-resolved`, the ordinary
   * model-menu path carries `raw-pick`, and an absent origin lets the
   * composition point classify from the patch's touched keys alone.
   */
  onConfigPatch: (patch: ModelPickerConfigPatch, origin?: ComposerSelectionOrigin) => void;
};

/**
 * Build the menu provider for a single agent surface, applying the
 * presentation-specific identity (key, visibility key, label) and capabilities.
 */
function makeMenuProvider(
  agent: AgentStatus,
  presentationMode: ThreadPresentationMode,
  runtimeVariant?: string,
): ProviderModelMenuProvider {
  const presentationCapabilities = capabilitiesForPresentation(
    agent.capabilities,
    presentationMode,
  );
  // A surface is runtime-scoped when the adapter declares a runtime badge that
  // names one of its runtime variants for this presentation mode.
  const declaredRuntimeVariant = presentationCapabilities.runtimeLabel?.toLowerCase();
  const groupRuntimes = getProviderManifest(agent.kind)?.groupPickerRuntimes === true;
  const resolvedRuntimeVariant =
    runtimeVariant ??
    (groupRuntimes && presentationMode === "terminal" ? "cli" : undefined) ??
    (declaredRuntimeVariant &&
    agent.runtimeVariants?.[declaredRuntimeVariant]?.presentationMode === presentationMode
      ? declaredRuntimeVariant
      : undefined);
  const runtime = resolvedRuntimeVariant
    ? agent.runtimeVariants?.[resolvedRuntimeVariant]
    : undefined;
  const capabilities = runtime?.capabilities ?? presentationCapabilities;
  const runtimeLabel = capabilities.runtimeLabel ?? resolvedRuntimeVariant?.toUpperCase();
  const provider: ProviderModelMenuProvider = {
    kind: agent.kind,
    label: agent.label,
    presentationMode,
    ...(resolvedRuntimeVariant ? { runtimeVariant: resolvedRuntimeVariant } : {}),
    ...(agent.icon ? { icon: agent.icon } : {}),
    modelPickerKey: providerMenuKey({
      kind: agent.kind,
      presentationMode,
      ...(resolvedRuntimeVariant ? { runtimeVariant: resolvedRuntimeVariant } : {}),
    }),
    hiddenModelsKey: modelVisibilityKey(agent.kind, presentationMode, resolvedRuntimeVariant),
    capabilities,
    ...(groupRuntimes && runtimeLabel ? { groupedRuntimeLabel: runtimeLabel } : {}),
  };
  return groupRuntimes ? provider : { ...provider, label: providerLabelForPresentation(provider) };
}

export function buildProviderModelMenuProviders(
  agents: readonly AgentStatus[],
  options?: {
    presentationMode?: ThreadPresentationMode;
    resolvePresentationMode?: (agent: AgentStatus) => ThreadPresentationMode;
    hiddenModelsByAgent?: Readonly<Record<string, readonly string[] | undefined>>;
    visibleModelSelection?: {
      agentKind: string;
      model: string;
      presentationMode?: ThreadPresentationMode;
      runtimeVariant?: string;
    };
    filterAgent?: (agent: AgentStatus) => boolean;
    includeAlternatePresentations?: boolean;
    includeRuntimeVariants?: boolean;
    /** Skip hidden-model filtering when callers apply `filterHiddenModels` + `withModelVisible` themselves. */
    includeHiddenModels?: boolean;
    /** Restrict the picker to the requested presentation, even for grouped providers. */
    lockPresentation?: boolean;
  },
): ProviderModelMenuProvider[] {
  const {
    presentationMode,
    resolvePresentationMode,
    hiddenModelsByAgent,
    visibleModelSelection,
    filterAgent,
    includeAlternatePresentations,
    includeRuntimeVariants = includeAlternatePresentations,
    includeHiddenModels = false,
    lockPresentation,
  } = options ?? {};

  return agents
    .filter((agent) => !isRetiredPickerKind(agent.kind) && (filterAgent?.(agent) ?? true))
    .flatMap((agent) => {
      const agentPresentationMode =
        resolvePresentationMode?.(agent) ?? presentationMode ?? agent.capabilities.presentationMode;
      const supported = agent.capabilities.presentationModes ?? [
        agent.capabilities.presentationMode,
      ];
      const presentations =
        !lockPresentation &&
        includeAlternatePresentations &&
        getProviderManifest(agent.kind)?.offerAllPresentationModesInPicker
          ? supported
          : [agentPresentationMode];
      return presentations
        .filter((mode) => supported.includes(mode))
        .flatMap((mode) => {
          if (!includeRuntimeVariants || !getProviderManifest(agent.kind)?.groupPickerRuntimes)
            return [makeMenuProvider(agent, mode)];
          const variants = Object.entries(agent.runtimeVariants ?? {}).filter(
            ([, runtime]) => runtime.presentationMode === mode,
          );
          if (variants.length === 0) return [makeMenuProvider(agent, mode)];
          return variants
            .filter(
              ([, runtime]) =>
                runtime.installed &&
                (runtime.authUsesProviderLogin || runtime.authState === "authenticated"),
            )
            .map(([variant]) => makeMenuProvider(agent, mode, variant));
        })
        .map((menuProvider) => {
          const filteredCapabilities = includeHiddenModels
            ? menuProvider.capabilities
            : filterHiddenModels(
                menuProvider.capabilities,
                hiddenModelsByAgent?.[providerVisibilityKey(menuProvider)],
              );
          const matchesVisibleSelection =
            visibleModelSelection !== undefined &&
            visibleModelSelection.agentKind === menuProvider.kind &&
            (visibleModelSelection.presentationMode === undefined ||
              visibleModelSelection.presentationMode === menuProvider.presentationMode) &&
            (visibleModelSelection.runtimeVariant === undefined ||
              visibleModelSelection.runtimeVariant === menuProvider.runtimeVariant);
          return {
            ...menuProvider,
            capabilities: matchesVisibleSelection
              ? withModelVisible(
                  filteredCapabilities,
                  menuProvider.capabilities,
                  visibleModelSelection.model,
                )
              : filteredCapabilities,
          };
        });
    });
}

/**
 * Whether a presentation override publishes a model catalog different from the
 * root capability object — the condition for an unnamed surface to earn its
 * own visibility row. An override redeclares the full catalog for its surface,
 * so one that repeats the root models (or declares none) keeps the ordinary
 * single row: the surfaces are indistinguishable for model visibility.
 */
function hasDistinctPresentationCatalog(
  capabilities: AgentCapability,
  presentationMode: ThreadPresentationMode,
): boolean {
  const overrideModels = capabilities.presentationCapabilities?.[presentationMode]?.models;
  if (!overrideModels) return false;
  if (overrideModels.length !== capabilities.models.length) return true;
  const rootIds = new Set(capabilities.models.map((model) => model.id));
  return overrideModels.some((model) => !rootIds.has(model.id));
}

/**
 * A visibility surface earns a row only when it lists at least one real model —
 * an empty catalog, or one whose only entry is the synthetic "auto", leaves the
 * section with nothing to toggle.
 */
function hasRealModel(provider: ProviderModelMenuProvider): boolean {
  return provider.capabilities.models.some((model) => model.id !== "auto");
}

/**
 * Expand an agent into one menu provider per model-visibility surface. Surfaces
 * come from named runtime variants (a CLI terminal surface plus independently
 * detected structured runtimes, each with its own hidden-model persistence key)
 * or, when no runtime is named, from presentation overrides that publish a
 * different model catalog than the root capability object — one unnamed surface
 * per supported presentation mode. Every branch — the ordinary single row
 * included — drops surfaces without a real model, so a provider with no
 * selectable model earns no visibility section at all.
 */
export function expandAgentToVisibilityProviders(agent: AgentStatus): ProviderModelMenuProvider[] {
  if (isRetiredPickerKind(agent.kind)) return [];
  const supported = agent.capabilities.presentationModes ?? [agent.capabilities.presentationMode];
  const runtimeVariants = agent.runtimeVariants;
  if (!runtimeVariants || Object.keys(runtimeVariants).length === 0) {
    if (!supported.some((mode) => hasDistinctPresentationCatalog(agent.capabilities, mode))) {
      const ordinary = statusToMenuProvider(agent);
      return hasRealModel(ordinary) ? [ordinary] : [];
    }
    // Unnamed surfaces keep the per-kind visibility-key defaults
    // (`modelVisibilityKey`), so one persisted hidden set serves every catalog
    // and a toggle retains the ids only the sibling catalog lists.
    return supported
      .map((presentationMode) => makeMenuProvider(agent, presentationMode))
      .filter(hasRealModel);
  }

  const providers = supported.flatMap((presentationMode) => {
    const runtimeProviders = Object.entries(runtimeVariants)
      .filter(
        ([, runtime]) =>
          runtime.installed &&
          runtime.authState === "authenticated" &&
          runtime.presentationMode === presentationMode,
      )
      .map(([runtimeVariant]) => makeMenuProvider(agent, presentationMode, runtimeVariant));
    return runtimeProviders.length > 0
      ? runtimeProviders
      : [makeMenuProvider(agent, presentationMode)];
  });
  return providers.filter(hasRealModel);
}

export function patchConfigForModelChange(
  capabilities: AgentCapability,
  model: string,
  current: {
    effort?: string;
    contextSize?: string;
    fast?: boolean;
    approvalPolicy?: string;
  },
  agentKind = "",
): ModelPickerConfigPatch {
  const nextContextIds = capabilities.modelContextSizes?.[model];
  const inheritedContext =
    current.contextSize && nextContextIds?.includes(current.contextSize)
      ? current.contextSize
      : undefined;
  // Always write contextSize so a model with no window does not keep the
  // previous model's size through `{ ...thread.config, ...patch }`.
  const nextContextSize =
    inheritedContext ??
    nextContextIds?.[0] ??
    (nextContextIds ? "" : (capabilities.defaultContextSize ?? ""));
  const normalizedApproval =
    current.approvalPolicy !== undefined && agentKind
      ? getConfigNormalizer(agentKind)?.({
          capabilities,
          config: { model, approvalPolicy: current.approvalPolicy },
          presentationMode: capabilities.presentationMode,
        }).approvalPolicy
      : undefined;
  return {
    model,
    effort: resolveReasoningSelection(capabilities, model, current.effort),
    contextSize: nextContextSize,
    fast: supportsUsableFastMode(capabilities, model)
      ? (current.fast ?? defaultFastEnabled(agentKind))
      : false,
    thinking: capabilities.thinkingModels?.includes(model) ?? false,
    ...(normalizedApproval !== undefined && normalizedApproval !== current.approvalPolicy
      ? { approvalPolicy: normalizedApproval }
      : {}),
  };
}

/** Resolve a non-family picked model patch, applying bracketed hints and saved preferences. */
export function patchConfigForPickedModel(input: {
  capabilities: AgentCapability;
  agentKind: string;
  picked: NormalizableModelConfig & { model: string };
  preference?: ProviderModelPreference;
  fallback?: {
    effort?: string;
    contextSize?: string;
    fast?: boolean;
    workflows?: boolean;
    approvalPolicy?: string;
  };
  overrides?: {
    effort?: string;
    contextSize?: string;
    fast?: boolean;
  };
}): ModelPickerConfigPatch {
  const { capabilities, agentKind, picked, preference, fallback, overrides } = input;
  const effort =
    overrides?.effort !== undefined
      ? overrides.effort
      : preference?.effort !== undefined
        ? preference.effort
        : picked.effort !== undefined
          ? picked.effort
          : fallback?.effort;
  const contextSize = overrides?.contextSize || picked.contextSize || fallback?.contextSize;
  const fast = overrides?.fast ?? preference?.fast ?? picked.fast ?? fallback?.fast;
  const basePatch = patchConfigForModelChange(
    capabilities,
    picked.model,
    {
      ...(effort !== undefined ? { effort } : {}),
      ...(contextSize ? { contextSize } : {}),
      ...(fast !== undefined ? { fast } : {}),
      ...(fallback?.approvalPolicy !== undefined
        ? { approvalPolicy: fallback.approvalPolicy }
        : {}),
    },
    agentKind,
  );
  return {
    ...basePatch,
    ...(picked.thinking !== undefined
      ? {
          thinking:
            (capabilities.thinkingModels?.includes(picked.model) ?? false) && picked.thinking,
        }
      : {}),
    // A model without the workflow mode must not inherit a stale request.
    ...(fallback?.workflows && !supportsWorkflowMode(capabilities, picked.model)
      ? { workflows: false }
      : {}),
  };
}

export interface ActiveComposerCrewHandlers {
  changeLead: (
    selection: ProviderModelSelection,
    overrides: { crew: ThreadConfigCrew; effort?: string; fast?: boolean; contextSize?: string },
  ) => void;
  patch: (patch: Partial<ThreadConfig>, crew: ThreadConfigCrew) => void;
}

export function applyDefaultControlTiers(control: ComposerControl): ComposerControl {
  if (control.tier !== undefined) return control;
  if (control.kind === "toggle" && (control.label === "Plan" || control.label === "Work")) {
    return { ...control, tier: 2 };
  }
  if (
    (control.kind === undefined || control.kind === "toggle" || control.kind === "menu") &&
    control.iconKind === "permission"
  ) {
    return { ...control, tier: 1 };
  }
  return control;
}

/**
 * Resolve one explicit model-selection edit at the event boundary and surface a
 * rejection when the complete tuple has no member (a raced edit, or a hole in
 * the relation). The common composer controls and the provider-registered
 * family selectors both dispatch through this so an unavailable edit never
 * silently saves nothing and never invents a substitute. An automatic restore
 * passes `showFailureToast: false`: no one edited, so a remembered draft that
 * cannot hold the saved tuple stays a visible difference instead of a
 * user-facing rejection.
 */
export function resolveModelSelectionEdit(
  capabilities: AgentCapability,
  config: ModelFamilyConfig | undefined,
  edit: ModelSelectionEdit,
  options?: { showFailureToast?: boolean },
): ModelPickerConfigPatch | null {
  const patch = applyModelSelectionEdit(capabilities, config, edit);
  if (patch === null) {
    if (options?.showFailureToast !== false) {
      toast.danger(i18n._(msg`That combination isn’t available`));
    }
    return null;
  }
  // Mirrors `patchConfigForModelChange`: a member change that leaves Fast
  // config-bound must not carry a stale `fast: true` onto a member without a
  // usable Fast select — the toggle disappears while the launch would still
  // request it and fail. Model-bound members already carry their inert `fast: false`
  // seed in the patch, so only an untouched config-bound carrier reaches this.
  if (
    patch.model !== undefined &&
    patch.fast === undefined &&
    config?.fast === true &&
    !supportsUsableFastMode(capabilities, patch.model)
  ) {
    return { ...patch, fast: false } as ModelPickerConfigPatch;
  }
  // The shared helper only ever produces concrete model/effort/fast fields —
  // never an explicit `undefined` — so its `Partial<ThreadConfig>` narrows to
  // the picker patch shape.
  return patch as ModelPickerConfigPatch;
}

export function buildModelPickerControls(input: BuildModelPickerControlsInput): ComposerControl[] {
  const {
    providers,
    selectedAgentKind,
    model,
    effort,
    contextSize,
    fast,
    thinking,
    workflows,
    capabilities: filteredCaps,
    presentationMode,
    lockedAgentKind,
    machineKey,
    isDisabled,
    hideLabelOnWrap = true,
    includeFastToggle = true,
    includeWorkflowsToggle = false,
    confirmContextChange,
    onProviderModelChange,
    onConfigPatch,
  } = input;

  const modelSelection = modelSelectionFor(filteredCaps, model);
  // Inside a family relation the Effort/Fast controls derive from the member
  // tuple for model-bound axes (display only — the saved config keeps its
  // carriers) and stay on the ordinary ladders for config-bound ones. A
  // meaningful stored override keeps the raw saved view and its rejection path.
  const hasFamilyRelation = (filteredCaps.modelFamilies?.length ?? 0) > 0;
  const familyConfig: ModelFamilyConfig | undefined = hasFamilyRelation
    ? {
        model,
        effort,
        ...(fast !== undefined ? { fast } : {}),
        ...(thinking ? { thinking: true } : {}),
        ...(contextSize ? { contextSize } : {}),
      }
    : undefined;
  const family = hasFamilyRelation ? modelFamilyForModel(filteredCaps, model) : undefined;
  const displayConfig = familyConfig
    ? modelFamilyDisplayConfig(filteredCaps, familyConfig)
    : undefined;
  const shownEffort = displayConfig?.effort ?? effort;
  const shownFast = displayConfig?.fast ?? fast;
  const fastBound = family?.bindings.fast === "model";
  const currentEfforts = (
    familyConfig ? modelFamilyEfforts(filteredCaps, familyConfig) : modelSelection.reasoning.values
  ).map((id) => ({
    id,
    label: formatEffortLabel(id),
  }));
  const selectableEfforts = currentEfforts.length > 1 ? currentEfforts : [];
  const currentContextIds = filteredCaps.modelContextSizes?.[model];
  const currentContextSizes = currentContextIds
    ? (filteredCaps.contextSizes?.filter((c) => currentContextIds.includes(c.id)) ?? [])
    : [];
  const selectableContextSizes = currentContextSizes.length > 1 ? currentContextSizes : [];
  const fastAvailable = familyConfig
    ? modelFamilyFastAvailable(filteredCaps, familyConfig)
    : modelSelection.fast.available;
  const supportsFast = includeFastToggle && (fastBound || modelSelection.fast.supported);
  const supportsThinking = filteredCaps.thinkingModels?.includes(model) ?? false;
  const workflowsToggle =
    includeWorkflowsToggle && supportsWorkflowMode(filteredCaps, model)
      ? {
          label: filteredCaps.workflowLabel ?? i18n._(msg`Workflows`),
          value: workflows === true,
          onChange: (value: boolean) => onConfigPatch({ workflows: value }),
        }
      : undefined;

  // Explicit Effort/Fast edits resolve through the shared relation helper; a
  // model-bound axis produces the atomic member patch, and `null` (a raced
  // edit or a hole) is rejected visibly instead of saved. Resolved patches
  // keep their family origin — and an empty retain-no-op still reaches the
  // composition point, where the event reduction alone decides whether a
  // stale record is dropped (a binding-only change) or nothing changes.
  const editConfigPatch = (
    edit: { kind: "effort"; value: string } | { kind: "fast"; value: boolean },
  ): void => {
    if (!familyConfig) {
      onConfigPatch(edit.kind === "effort" ? { effort: edit.value } : { fast: edit.value });
      return;
    }
    const patch = resolveModelSelectionEdit(filteredCaps, familyConfig, edit);
    if (!patch) return;
    onConfigPatch(patch, { kind: "family-resolved" });
  };

  const controls: ComposerControl[] = [
    {
      kind: "provider-model",
      providers,
      currentAgentKind: selectedAgentKind,
      currentModel: model,
      ...(input.currentRuntimeVariant
        ? { currentRuntimeVariant: input.currentRuntimeVariant }
        : {}),
      ...(lockedAgentKind ? { lockedAgentKind } : {}),
      ...(machineKey ? { machineKey } : {}),
      ...(presentationMode ? { presentationMode } : {}),
      ...(isDisabled !== undefined ? { isDisabled } : {}),
      hideLabelOnWrap,
      tier: 5,
      onChange: onProviderModelChange,
    },
  ];

  if (
    selectableEfforts.length > 0 ||
    selectableContextSizes.length > 0 ||
    supportsThinking ||
    workflowsToggle
  ) {
    controls.push({
      kind: "effort-context",
      efforts: selectableEfforts,
      ...(selectableEfforts.length > 0 && shownEffort ? { effortValue: shownEffort } : {}),
      onEffortChange: (value) => editConfigPatch({ kind: "effort", value }),
      contextSizes: selectableContextSizes,
      ...(selectableContextSizes.length > 0 && contextSize ? { contextValue: contextSize } : {}),
      onContextChange: (value) => onConfigPatch({ contextSize: value }),
      ...(confirmContextChange ? { confirmContextChange } : {}),
      ...(input.contextSizeReloadStopsSubagents ? { contextSizeReloadStopsSubagents: true } : {}),
      thinkingSupported: supportsThinking,
      thinkingValue: thinking === true,
      onThinkingChange: (value) => onConfigPatch({ thinking: value }),
      ...(workflowsToggle ? { workflows: workflowsToggle } : {}),
      ...(isDisabled !== undefined ? { isDisabled } : {}),
      hideLabelOnWrap,
      tier: 4,
      icon:
        selectableEfforts.length > 0 ? (
          <EffortIcon
            className="size-4 text-foreground"
            effort={shownEffort ?? ""}
            efforts={selectableEfforts.map((entry) => entry.id)}
          />
        ) : undefined,
    });
  }

  if (supportsFast) {
    const fastDisabledReason = fastBound
      ? fastAvailable
        ? undefined
        : i18n._(msg`Fast is unavailable for this pairing`)
      : modelSelection.fast.disabledReason;
    controls.push({
      kind: "toggle",
      label: "Fast",
      displayLabel: msg`Fast`,
      icon: <Zap className="size-3.5" />,
      iconKind: "fast",
      iconOnly: true,
      fillIconOnSelect: true,
      tier: 3,
      isSelected: shownFast === true,
      ...(isDisabled !== undefined ? { isDisabled } : {}),
      ...(fastDisabledReason ? { disabledReason: fastDisabledReason } : {}),
      onChange: (selected) => editConfigPatch({ kind: "fast", value: selected }),
    });
  }

  return controls;
}

export function appendProviderComposerControls(
  controls: ComposerControl[],
  options: {
    agentKind: string;
    capabilities: AgentCapability;
    config: ThreadConfig;
    presentationMode?: ThreadPresentationMode;
    isDisabled?: boolean;
    /** The global "Show all permission modes" setting; absent means off. */
    showAllPermissionModes?: boolean;
    onConfigChange: (patch: Partial<ThreadConfig>, origin?: ComposerSelectionOrigin) => void;
  },
): ComposerControl[] {
  const factory = getComposerControls(options.agentKind);
  if (!factory) return controls;

  const providerControls = factory({
    capabilities: options.capabilities,
    config: options.config,
    isDisabled: options.isDisabled ?? false,
    onConfigChange: options.onConfigChange,
    ...(options.presentationMode ? { presentationMode: options.presentationMode } : {}),
    ...(options.showAllPermissionModes !== undefined
      ? { showAllPermissionModes: options.showAllPermissionModes }
      : {}),
  }).map(applyDefaultControlTiers);

  // A provider-owned paired control takes the ordinary effort carrier into its
  // one menu. Fast stays a separate composer control — its family-aware
  // resolver, availability, and shortcut are the ordinary toggle's own, so
  // pairing never duplicates it inside the panel. Context/thinking and their
  // confirmation callbacks remain intact; providers without a paired control
  // keep their existing toolbar.
  const paired = providerControls.find(
    (control) => control.kind === "effort-context" && control.familySelection,
  );
  if (paired?.kind !== "effort-context" || !paired.familySelection)
    return [...controls, ...providerControls];
  const commonEffort = controls.find((control) => control.kind === "effort-context");
  const combined: ComposerControl = {
    ...commonEffort,
    ...paired,
    ...(commonEffort?.kind === "effort-context"
      ? {
          contextSizes: commonEffort.contextSizes,
          ...(commonEffort.contextValue !== undefined
            ? { contextValue: commonEffort.contextValue }
            : {}),
          ...(commonEffort.onContextChange
            ? { onContextChange: commonEffort.onContextChange }
            : {}),
          ...(commonEffort.confirmContextChange ? { confirmContextChange: true } : {}),
          ...(commonEffort.contextSizeReloadStopsSubagents
            ? { contextSizeReloadStopsSubagents: true }
            : {}),
          ...(commonEffort.thinkingSupported
            ? { thinkingSupported: true, thinkingValue: commonEffort.thinkingValue ?? false }
            : {}),
          ...(commonEffort.onThinkingChange
            ? { onThinkingChange: commonEffort.onThinkingChange }
            : {}),
          ...(commonEffort.workflows ? { workflows: commonEffort.workflows } : {}),
        }
      : {}),
  };
  const remainingControls = controls.filter((control) => control !== commonEffort);
  const modelIndex = remainingControls.findIndex((control) => control.kind === "provider-model");
  if (modelIndex < 0) {
    return [
      ...remainingControls,
      ...providerControls.map((control) => (control === paired ? combined : control)),
    ];
  }
  return [
    ...remainingControls.slice(0, modelIndex + 1),
    combined,
    ...remainingControls.slice(modelIndex + 1),
    ...providerControls.filter((control) => control !== paired),
  ];
}

function normalizeCursorComposerConfig(
  agentKind: string,
  config: ThreadConfig | undefined,
  capabilities: AgentStatus["capabilities"],
): ThreadConfig {
  if (!config) return { model: capabilities.models[0]?.id ?? "auto" };
  if (
    (baseAgentKind(agentKind) !== "cursor" && capabilities.runtimeLabel !== "SDK") ||
    capabilities.models.some((model) => model.id === config.model)
  ) {
    return config;
  }

  const parsed = parseCursorModelId(config.model);
  const baseModel = migrateCursorBaseId(parsed.baseId);
  if (!capabilities.models.some((model) => model.id === baseModel)) {
    const fallback = capabilities.models[0]?.id;
    return fallback
      ? {
          ...config,
          model: fallback,
          effort: undefined,
          contextSize: undefined,
          fast: false,
          thinking: false,
        }
      : config;
  }

  return {
    ...config,
    model: baseModel,
    ...(parsed.effort && !config.effort ? { effort: parsed.effort } : {}),
    ...(parsed.contextSize && !config.contextSize ? { contextSize: parsed.contextSize } : {}),
    fast: config.fast ?? parsed.fast,
    thinking: config.thinking ?? parsed.thinking,
  };
}

export function buildControls(
  thread: Thread,
  agentStatus: AgentStatus | undefined,
  hiddenModelIds: readonly string[] | undefined,
  onConfigChange: (config: ThreadConfig) => void,
  modelPreferences?: Record<string, ProviderModelPreference>,
  onModelPreferenceChange?: (model: string, preference: ProviderModelPreference) => void,
  machineKey?: string,
  onCrewHandlers?: (handlers: ActiveComposerCrewHandlers) => void,
  showAllPermissionModes?: boolean,
): ComposerControl[] {
  const presentationMode =
    thread.presentationMode ?? agentStatus?.capabilities.presentationMode ?? "terminal";
  if (presentationMode === "terminal") return [];
  if (!agentStatus) return [];

  // Resolve the surface before the live overlay: retained detection overrides
  // must not replace the current session's negotiated ladder. The provider
  // projection runs after that overlay so a variant the session lists as its
  // own model folds back into the control detection already uses.
  const presentationCapabilities = composerCapabilitiesForSession(
    thread.agentKind,
    agentWithCapabilities(
      agentStatus,
      presentationMode,
      thread.config.runtimeVariant,
      thread.sessionRef,
    ).capabilities,
    thread.sessionConfigOptions,
  );
  const normalizedConfig = normalizeProviderModelConfig(
    thread.agentKind,
    normalizeCursorComposerConfig(thread.agentKind, thread.config, presentationCapabilities),
    presentationCapabilities.models,
  );
  // The model a thread already runs with stays selectable in its own composer
  // even if it is hidden for this surface — otherwise the picker has no entry
  // to label it from and shows the raw model id.
  const filteredCaps = withModelVisible(
    filterHiddenModels(presentationCapabilities, hiddenModelIds),
    presentationCapabilities,
    normalizedConfig.model,
  );
  const effectiveConfig = normalizedConfig;
  const isDisabled = !thread.canResumeWithConfig && thread.status !== "launching";
  // The actual owner of this thread's selection evidence: the full adapter
  // kind, the concrete active presentation, and the actual instance id only
  // when the thread has one — never derived from a stored binding.
  const owner: SelectionBindingOwner = {
    agentKind: thread.agentKind,
    presentationMode,
    ...(thread.agentInstanceId ? { agentInstanceId: thread.agentInstanceId } : {}),
  };
  // The complete-config replacement seam: every resolved composer edit is
  // reduced to its neutral selection event over the stored config, and the
  // result is persisted only when it truly differs — a harmless no-op (a
  // retained family-row click, a same-value touch with nothing to revoke)
  // never becomes a native setter acknowledgement or a preference write.
  const onPatch = (
    patch: Partial<ThreadConfig>,
    origin?: ComposerSelectionOrigin,
    crewOverride?: ThreadConfigCrew | null,
  ) => {
    const resolvedConfig = applyComposerSelectionMutation({
      previous: thread.config,
      effective: effectiveConfig,
      patch,
      origin,
      capabilities: filteredCaps,
      owner,
    });
    const config =
      crewOverride !== undefined
        ? crewOverride === null && !threadCrewBinding(thread.config)
          ? resolvedConfig
          : { ...resolvedConfig, crew: crewOverride }
        : resolvedConfig;
    if (isThreadConfigEqual(config, thread.config)) return;
    onConfigChange(config);
    onModelPreferenceChange?.(config.model, {
      ...(config.effort ? { effort: config.effort } : {}),
      ...(config.fast !== undefined ? { fast: config.fast } : {}),
    });
  };
  const provider: ProviderModelMenuProvider = {
    kind: thread.agentKind,
    label: agentStatus.label,
    ...(agentStatus.icon ? { icon: agentStatus.icon } : {}),
    capabilities: filteredCaps,
  };

  const handleProviderModelChange = (
    selection: ProviderModelSelection,
    overrides?: { crew: ThreadConfigCrew; effort?: string; fast?: boolean; contextSize?: string },
  ) => {
    const { model: selectedModel, selectionIntent } = selection;
    const current = normalizeProviderModelConfig(
      thread.agentKind,
      thread.config,
      presentationCapabilities.models,
    );
    const picked = normalizePickedProviderModel(
      { ...agentStatus, capabilities: filteredCaps },
      selectedModel,
    );
    const model = picked.model;
    const crewOverride = overrides?.crew ?? null;
    if (
      (filteredCaps.modelFamilies?.length ?? 0) > 0 &&
      (modelFamilyForModel(filteredCaps, model) || modelFamilyForModel(filteredCaps, current.model))
    ) {
      const patch = resolveModelSelectionEdit(
        filteredCaps,
        thread.config,
        selectionIntent === "family" ? { kind: "family", model } : { kind: "model", model },
      );
      if (!patch) return;
      onPatch(
        {
          ...patch,
          ...(overrides?.effort !== undefined ? { effort: overrides.effort } : {}),
          ...(overrides?.fast !== undefined ? { fast: overrides.fast } : {}),
          ...(overrides?.contextSize ? { contextSize: overrides.contextSize } : {}),
        },
        selectionIntent === "family" ? { kind: "family-resolved" } : { kind: "raw-pick" },
        crewOverride,
      );
      return;
    }
    if (
      current.model &&
      current.model !== model &&
      current.fast === true &&
      thread.config.fast !== true
    ) {
      onModelPreferenceChange?.(current.model, {
        ...(thread.config.effort ? { effort: thread.config.effort } : {}),
        fast: true,
      });
    }
    const preference = modelPreferences?.[model];
    const fallbackFast = current.model === model ? current.fast : undefined;
    const currentApproval = effectiveConfig.approvalPolicy ?? filteredCaps.defaultApprovalPolicy;
    onPatch(
      patchConfigForPickedModel({
        capabilities: filteredCaps,
        agentKind: thread.agentKind,
        picked,
        ...(preference ? { preference } : {}),
        fallback: {
          ...(effectiveConfig.contextSize ? { contextSize: effectiveConfig.contextSize } : {}),
          ...(fallbackFast !== undefined ? { fast: fallbackFast } : {}),
          ...(effectiveConfig.workflows !== undefined
            ? { workflows: effectiveConfig.workflows }
            : {}),
          ...(currentApproval ? { approvalPolicy: currentApproval } : {}),
        },
        ...(overrides ? { overrides } : {}),
      }),
      { kind: "raw-pick" },
      crewOverride,
    );
  };
  onCrewHandlers?.({
    changeLead: handleProviderModelChange,
    patch: (patch, crew) => onPatch(patch, undefined, crew),
  });

  return appendProviderComposerControls(
    buildModelPickerControls({
      providers: [provider],
      selectedAgentKind: thread.agentKind,
      model: effectiveConfig.model,
      // Own-present carriers are never normalized to absence: an empty
      // effort/context or a false Fast/thinking is an actual stored value the
      // controls must see, not a license to display the model's defaults.
      ...(effectiveConfig.effort !== undefined ? { effort: effectiveConfig.effort } : {}),
      ...(effectiveConfig.contextSize !== undefined
        ? { contextSize: effectiveConfig.contextSize }
        : {}),
      ...(effectiveConfig.fast !== undefined ? { fast: effectiveConfig.fast } : {}),
      ...(effectiveConfig.thinking !== undefined ? { thinking: effectiveConfig.thinking } : {}),
      ...(effectiveConfig.workflows !== undefined ? { workflows: effectiveConfig.workflows } : {}),
      capabilities: filteredCaps,
      includeWorkflowsToggle: true,
      lockedAgentKind: thread.agentKind,
      ...(machineKey ? { machineKey } : {}),
      presentationMode,
      isDisabled,
      // A started session is reloaded to apply a new size; drafts apply it at launch.
      ...(thread.sessionRef && filteredCaps.contextSizeChangeReloadsSession
        ? {
            confirmContextChange: true,
            ...(filteredCaps.contextSizeReloadStopsSubagents
              ? { contextSizeReloadStopsSubagents: true }
              : {}),
          }
        : {}),
      onProviderModelChange: handleProviderModelChange,
      onConfigPatch: onPatch,
    }),
    {
      agentKind: thread.agentKind,
      capabilities: filteredCaps,
      config: thread.config,
      presentationMode,
      isDisabled,
      ...(showAllPermissionModes !== undefined ? { showAllPermissionModes } : {}),
      onConfigChange: onPatch,
    },
  );
}
