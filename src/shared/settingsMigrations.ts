import { z } from "zod";
import { normalizeAgentProfileInstance } from "./contracts/agentProfiles";
import { normalizeProviderRuntimeSelection } from "./providerRuntimeSelection";
import { migrateGrokProfileSettings } from "./agents/grok/settingsMigration";
import { RETIRED_MODEL_REPLACEMENTS, retiredModelReplacement } from "./agents/retiredModels";
import {
  ANTIGRAVITY_ACP_REGISTRY_ID,
  LEGACY_ANTIGRAVITY_ACP_KIND,
  normalizePersistedAntigravityModelSelection,
} from "./agents/antigravity";
import { LEGACY_OPENCODE2_KIND, OPENCODE_PROVIDER_KIND } from "./agents/opencode";
import {
  normalizeBuiltInMcpDisabledTools,
  normalizeBuiltInMcpServerDisabled,
  prAutomationModeSchema,
} from "./contracts";
import {
  settingsStringListSchema,
  settingsUnknownRecordSchema,
} from "./settingsNormalizationSchemas";
import type { CrewMemberSelection, SavedCrew } from "./crew";
import {
  ANTIGRAVITY_AGENT_KIND,
  defaultSharedSettings,
  modelPickerEntryIdentity,
  normalizeSidebarShortcutOrder,
  migrateThreadDocksOrder,
  sharedSettingsSchema,
  type CrossagentRoutingSelection,
  type KeepAwakeCondition,
  type ProviderModelPreference,
  type SharedSettings,
} from "./settings";

/**
 * The pre-multiselect `preventSleep` enum. It is no longer a schema field, but
 * files written by older releases still carry it, so it seeds
 * `preventSleepWhen` once (its scopes were cumulative).
 */
const legacyPreventSleepSchema = z.enum(["while-working", "while-remote-access", "always"]);
const LEGACY_PREVENT_SLEEP_CONDITIONS: Record<
  z.infer<typeof legacyPreventSleepSchema>,
  readonly KeepAwakeCondition[]
> = {
  "while-working": ["working"],
  "while-remote-access": ["working", "remote-access"],
  always: ["always"],
};

function normalizeCrossagentRoutingSelection<T extends CrossagentRoutingSelection>(
  selection: T,
): T {
  const resolved = normalizeProviderRuntimeSelection({
    agentKind: selection.agentKind,
    config: selection,
  });
  return { ...resolved.config, agentKind: resolved.agentKind };
}

/**
 * Moves persisted selections of provider-retired models
 * (`RETIRED_MODEL_REPLACEMENTS`) to their replacements. Recents and learned
 * usage are derived, so their retired entries are discarded instead.
 */
function migrateRetiredModels(settings: SharedSettings): SharedSettings {
  const replacementFor = (agentKind: string | undefined, modelId: string | undefined) =>
    agentKind === undefined || modelId === undefined
      ? undefined
      : retiredModelReplacement(agentKind, modelId);
  const isRetired = (agentKind: string | undefined, modelId: string | undefined) =>
    replacementFor(agentKind, modelId) !== undefined;
  const migrateModel = (agentKind: string, modelId: string) =>
    replacementFor(agentKind, modelId) ?? modelId;

  let providerConfigs = settings.providerConfigs;
  let providerModelPreferences = settings.providerModelPreferences;
  const hiddenModels = { ...settings.hiddenModels };
  for (const agentKind of Object.keys(RETIRED_MODEL_REPLACEMENTS)) {
    const config = Object.hasOwn(providerConfigs, agentKind)
      ? providerConfigs[agentKind]
      : undefined;
    const configReplacement =
      config?.model === undefined ? undefined : replacementFor(agentKind, config.model);
    if (config && configReplacement) {
      providerConfigs = {
        ...providerConfigs,
        [agentKind]: { ...config, model: configReplacement },
      };
    }

    const preferences = Object.hasOwn(providerModelPreferences, agentKind)
      ? providerModelPreferences[agentKind]
      : undefined;
    let migratedPreferences: typeof preferences;
    for (const [retiredId, replacementId] of Object.entries(
      RETIRED_MODEL_REPLACEMENTS[agentKind]!,
    )) {
      const current = migratedPreferences ?? preferences;
      const retiredPreference = current?.[retiredId];
      if (!current || !retiredPreference) continue;
      const next = { ...current };
      delete next[retiredId];
      next[replacementId] = next[replacementId] ?? retiredPreference;
      migratedPreferences = next;
    }
    if (migratedPreferences) {
      providerModelPreferences = { ...providerModelPreferences, [agentKind]: migratedPreferences };
    }

    const hidden = Object.hasOwn(hiddenModels, agentKind) ? hiddenModels[agentKind] : undefined;
    if (hidden?.some((modelId) => isRetired(agentKind, modelId))) {
      hiddenModels[agentKind] = [
        ...new Set(hidden.map((modelId) => migrateModel(agentKind, modelId))),
      ];
    }
  }

  const seenFavorites = new Set<string>();
  const favoriteModels = settings.favoriteModels
    .map((entry) =>
      isRetired(entry.agentKind, entry.modelId)
        ? { ...entry, modelId: migrateModel(entry.agentKind, entry.modelId) }
        : entry,
    )
    .filter((entry) => {
      const key = modelPickerEntryIdentity(entry);
      if (seenFavorites.has(key)) return false;
      seenFavorites.add(key);
      return true;
    });

  return {
    ...settings,
    providerConfigs,
    providerModelPreferences,
    hiddenModels,
    commitGenModel: migrateModel(settings.commitGenProvider, settings.commitGenModel),
    titleGenModel: migrateModel(settings.titleGenProvider, settings.titleGenModel),
    conflictResolverModel: migrateModel(
      settings.conflictResolverProvider,
      settings.conflictResolverModel,
    ),
    experimentJudgeModel: migrateModel(
      settings.experimentJudgeProvider,
      settings.experimentJudgeModel,
    ),
    wslCommitGenModel: migrateModel(settings.wslCommitGenProvider, settings.wslCommitGenModel),
    wslTitleGenModel: migrateModel(settings.wslTitleGenProvider, settings.wslTitleGenModel),
    wslConflictResolverModel: migrateModel(
      settings.wslConflictResolverProvider,
      settings.wslConflictResolverModel,
    ),
    favoriteModels,
    // Recents and learned usage are derived; discard retired entries instead of
    // letting them continue to influence the picker or Crossagents routing.
    recentModels: settings.recentModels.filter(
      (entry) => !isRetired(entry.agentKind, entry.modelId),
    ),
    agentSelectionUsage: settings.agentSelectionUsage.filter(
      (entry) => !isRetired(entry.agentKind, entry.modelId),
    ),
    crossagentSelectionUsage: settings.crossagentSelectionUsage.filter(
      (entry) => !isRetired(entry.agentKind, entry.modelId),
    ),
    crossagentRoutingOverrides: settings.crossagentRoutingOverrides.map((entry) => {
      const migratedFallbacks = entry.fallbacks?.map((fallback) => {
        const replacement = replacementFor(fallback.agentKind, fallback.modelId);
        return replacement === undefined ? fallback : { ...fallback, modelId: replacement };
      });
      const primaryReplacement = replacementFor(entry.agentKind, entry.modelId);
      const primary =
        primaryReplacement === undefined ? entry : { ...entry, modelId: primaryReplacement };
      return migratedFallbacks !== undefined
        ? { ...primary, fallbacks: migratedFallbacks }
        : primary;
    }),
    crews: mapSavedCrewSelections(settings.crews, migrateRetiredCrewSelection),
  };
}

function migrateRetiredCrewSelection(selection: CrewMemberSelection): CrewMemberSelection {
  const replacement = retiredModelReplacement(selection.agentKind, selection.model);
  return replacement === undefined ? selection : { ...selection, model: replacement };
}

function mapSavedCrewSelections(
  crews: readonly SavedCrew[],
  mapSelection: (selection: CrewMemberSelection) => CrewMemberSelection,
): SavedCrew[] {
  return crews.map((crew) => ({
    ...crew,
    lead: mapSelection(crew.lead),
    roles: crew.roles.map((role) => ({
      ...role,
      selection: mapSelection(role.selection),
      ...(role.fallbacks ? { fallbacks: role.fallbacks.map(mapSelection) } : {}),
    })),
  }));
}

function moveRecordKey<T>(
  record: Record<string, T>,
  from: string,
  to: string,
  merge: (legacy: T, current: T) => T = (_legacy, current) => current,
): Record<string, T> {
  if (!(from in record)) return record;
  const next = { ...record };
  next[to] = to in next ? merge(next[from]!, next[to]!) : next[from]!;
  delete next[from];
  return next;
}

/** Hook-support cache keys can carry an environment suffix (`<kind>:…`); those move with the kind. */
function hasLegacyHookSupportKey(record: SharedSettings["agentHookSupport"]): boolean {
  return Object.keys(record).some(
    (key) =>
      key === LEGACY_ANTIGRAVITY_ACP_KIND || key.startsWith(`${LEGACY_ANTIGRAVITY_ACP_KIND}:`),
  );
}

function migrateHookSupportKeys(
  record: SharedSettings["agentHookSupport"],
): SharedSettings["agentHookSupport"] {
  if (!hasLegacyHookSupportKey(record)) return record;
  const next = { ...record };
  for (const key of Object.keys(next)) {
    if (key === LEGACY_ANTIGRAVITY_ACP_KIND) {
      if (!(ANTIGRAVITY_AGENT_KIND in next)) next.antigravity = next[key]!;
      delete next[key];
    } else if (key.startsWith(`${LEGACY_ANTIGRAVITY_ACP_KIND}:`)) {
      const target = `antigravity${key.slice(LEGACY_ANTIGRAVITY_ACP_KIND.length)}`;
      if (!(target in next)) next[target] = next[key]!;
      delete next[key];
    }
  }
  return next;
}

function migrateAntigravityAcpAliasState(settings: SharedSettings): {
  settings: SharedSettings;
  acpAliasMigrated: boolean;
} {
  const record = settings.acpRegistryInstalledAgents[ANTIGRAVITY_ACP_REGISTRY_ID];
  const legacyProviderConfigOnly =
    LEGACY_ANTIGRAVITY_ACP_KIND in settings.providerConfigs &&
    !(ANTIGRAVITY_AGENT_KIND in settings.providerConfigs);
  const legacyProviderPreferencesOnly =
    LEGACY_ANTIGRAVITY_ACP_KIND in settings.providerModelPreferences &&
    !(ANTIGRAVITY_AGENT_KIND in settings.providerModelPreferences);
  const legacyHiddenModelsOnly =
    LEGACY_ANTIGRAVITY_ACP_KIND in settings.hiddenModels &&
    !(ANTIGRAVITY_AGENT_KIND in settings.hiddenModels);
  const legacyCrossagentHiddenModelsOnly =
    LEGACY_ANTIGRAVITY_ACP_KIND in settings.crossagentHiddenModels &&
    !(ANTIGRAVITY_AGENT_KIND in settings.crossagentHiddenModels);
  const legacyMachineHiddenModelsOnly = new Set(
    Object.entries(settings.machineSettings)
      .filter(
        ([, entry]) =>
          LEGACY_ANTIGRAVITY_ACP_KIND in (entry.hiddenModels ?? {}) &&
          !(ANTIGRAVITY_AGENT_KIND in (entry.hiddenModels ?? {})),
      )
      .map(([key]) => key),
  );
  // Every field this function rewrites has to be able to trigger it, otherwise a
  // profile whose only remnant is e.g. `providerOrder` keeps the dead kind.
  const hasLegacySettings =
    record !== undefined ||
    settings.agentInstances[ANTIGRAVITY_ACP_REGISTRY_ID] !== undefined ||
    settings.acpRegistryAutoInstallOptOuts.includes(ANTIGRAVITY_ACP_REGISTRY_ID) ||
    [
      settings.providerConfigs,
      settings.providerModelPreferences,
      settings.lastPresentationModeByAgent,
      settings.agentSettings,
      settings.hiddenModels,
      settings.crossagentHiddenModels,
    ].some((byKind) => LEGACY_ANTIGRAVITY_ACP_KIND in byKind) ||
    [settings.disabledAgents, settings.providerOrder, settings.crossagentPausedProviders].some(
      (list) => list.includes(LEGACY_ANTIGRAVITY_ACP_KIND),
    ) ||
    [
      settings.favoriteModels,
      settings.recentModels,
      settings.agentSelectionUsage,
      settings.crossagentSelectionUsage,
    ].some((entries) => entries.some((entry) => entry.agentKind === LEGACY_ANTIGRAVITY_ACP_KIND)) ||
    [settings.crews, ...Object.values(settings.wslCrews)].some((crews) =>
      crews.some(
        (crew) =>
          crew.lead.agentKind === LEGACY_ANTIGRAVITY_ACP_KIND ||
          crew.roles.some(
            (role) =>
              role.selection.agentKind === LEGACY_ANTIGRAVITY_ACP_KIND ||
              role.fallbacks?.some(
                (fallback) => fallback.agentKind === LEGACY_ANTIGRAVITY_ACP_KIND,
              ) === true,
          ),
      ),
    ) ||
    settings.crossagentRoutingOverrides.some(
      (entry) =>
        entry.agentKind === LEGACY_ANTIGRAVITY_ACP_KIND ||
        entry.fallbacks?.some((fallback) => fallback.agentKind === LEGACY_ANTIGRAVITY_ACP_KIND) ===
          true,
    ) ||
    [
      settings.commitGenProvider,
      settings.titleGenProvider,
      settings.conflictResolverProvider,
      settings.experimentJudgeProvider,
      settings.wslCommitGenProvider,
      settings.wslTitleGenProvider,
      settings.wslConflictResolverProvider,
    ].includes(LEGACY_ANTIGRAVITY_ACP_KIND) ||
    [
      settings.commitGenSelection,
      settings.titleGenSelection,
      settings.conflictResolverSelection,
      settings.experimentJudgeSelection,
      settings.wslCommitGenSelection,
      settings.wslTitleGenSelection,
      settings.wslConflictResolverSelection,
    ].some(
      (selection) => selection?.selectionBinding?.owner.agentKind === LEGACY_ANTIGRAVITY_ACP_KIND,
    ) ||
    hasLegacyHookSupportKey(settings.agentHookSupport) ||
    Object.values(settings.machineSettings).some(
      (entry) =>
        entry.providerOrder?.includes(LEGACY_ANTIGRAVITY_ACP_KIND) ||
        entry.disabledAgents?.includes(LEGACY_ANTIGRAVITY_ACP_KIND) ||
        LEGACY_ANTIGRAVITY_ACP_KIND in (entry.hiddenModels ?? {}) ||
        LEGACY_ANTIGRAVITY_ACP_KIND in (entry.agentSettings ?? {}),
    );
  const migrateEntry = <T extends { agentKind: string }>(entry: T): T => {
    if (entry.agentKind !== LEGACY_ANTIGRAVITY_ACP_KIND) return entry;
    const modelId =
      "modelId" in entry && typeof entry.modelId === "string" ? entry.modelId : undefined;
    const effort = "effort" in entry && typeof entry.effort === "string" ? entry.effort : undefined;
    const normalized = modelId
      ? normalizePersistedAntigravityModelSelection(modelId, effort, true)
      : undefined;
    return {
      ...entry,
      agentKind: ANTIGRAVITY_AGENT_KIND,
      ...(normalized
        ? {
            modelId: normalized.model,
            ...(normalized.effort ? { effort: normalized.effort } : {}),
          }
        : {}),
    } as T;
  };
  const migrateProvider = (provider: string) =>
    provider === LEGACY_ANTIGRAVITY_ACP_KIND ? ANTIGRAVITY_AGENT_KIND : provider;
  const migrateCrewSelection = (selection: CrewMemberSelection): CrewMemberSelection => {
    if (selection.agentKind !== LEGACY_ANTIGRAVITY_ACP_KIND) return selection;
    const normalized = normalizePersistedAntigravityModelSelection(
      selection.model,
      selection.effort,
      true,
    );
    return {
      ...selection,
      agentKind: ANTIGRAVITY_AGENT_KIND,
      model: normalized.model,
      ...(normalized.effort ? { effort: normalized.effort } : {}),
    };
  };
  const uniqueStrings = (values: string[]) => [...new Set(values.map(migrateProvider))];
  // The legacy kind was the ACP chat provider on its own. Rewriting a disable
  // or crossagents pause onto the first-class kind would hide the provider's
  // whole surface — the `agy` CLI included — so those entries are dropped.
  const withoutLegacy = (values: string[]) =>
    values.filter((k) => k !== LEGACY_ANTIGRAVITY_ACP_KIND);
  const mergeObjects = <T extends object>(legacy: T, current: T): T => ({
    ...legacy,
    ...current,
  });
  const mergeStringArrays = (legacy: string[], current: string[]) => [
    ...new Set([...legacy, ...current]),
  ];
  const machineSettings = Object.fromEntries(
    Object.entries(settings.machineSettings).map(([key, entry]) => [
      key,
      {
        ...entry,
        ...(entry.providerOrder ? { providerOrder: uniqueStrings(entry.providerOrder) } : {}),
        ...(entry.disabledAgents ? { disabledAgents: withoutLegacy(entry.disabledAgents) } : {}),
        ...(entry.hiddenModels
          ? {
              hiddenModels: moveRecordKey(
                entry.hiddenModels,
                LEGACY_ANTIGRAVITY_ACP_KIND,
                ANTIGRAVITY_AGENT_KIND,
                mergeStringArrays,
              ),
            }
          : {}),
        ...(entry.agentSettings
          ? {
              agentSettings: moveRecordKey(
                entry.agentSettings,
                LEGACY_ANTIGRAVITY_ACP_KIND,
                ANTIGRAVITY_AGENT_KIND,
                mergeObjects,
              ),
            }
          : {}),
      },
    ]),
  );

  const migrated: SharedSettings = hasLegacySettings
    ? {
        ...settings,
        // The separate artifact is retired: its install record never survives
        // the migration, regardless of whether it is still generic-keyed or
        // was already rewritten first-class by the intermediate adoption
        // migration. Chat is the built-in agy acp lane now.
        acpRegistryInstalledAgents: Object.fromEntries(
          Object.entries(settings.acpRegistryInstalledAgents).filter(
            ([key]) => key !== ANTIGRAVITY_ACP_REGISTRY_ID,
          ),
        ),
        providerConfigs: moveRecordKey(
          settings.providerConfigs,
          LEGACY_ANTIGRAVITY_ACP_KIND,
          ANTIGRAVITY_AGENT_KIND,
          mergeObjects,
        ),
        providerModelPreferences: moveRecordKey(
          settings.providerModelPreferences,
          LEGACY_ANTIGRAVITY_ACP_KIND,
          ANTIGRAVITY_AGENT_KIND,
          mergeObjects,
        ),
        lastPresentationModeByAgent: moveRecordKey(
          settings.lastPresentationModeByAgent,
          LEGACY_ANTIGRAVITY_ACP_KIND,
          ANTIGRAVITY_AGENT_KIND,
        ),
        agentSettings: moveRecordKey(
          settings.agentSettings,
          LEGACY_ANTIGRAVITY_ACP_KIND,
          ANTIGRAVITY_AGENT_KIND,
          mergeObjects,
        ),
        hiddenModels: moveRecordKey(
          settings.hiddenModels,
          LEGACY_ANTIGRAVITY_ACP_KIND,
          ANTIGRAVITY_AGENT_KIND,
          mergeStringArrays,
        ),
        crossagentHiddenModels: moveRecordKey(
          settings.crossagentHiddenModels,
          LEGACY_ANTIGRAVITY_ACP_KIND,
          ANTIGRAVITY_AGENT_KIND,
          mergeStringArrays,
        ),
        machineSettings,
        // Disabling the chat provider must not disable the CLI it was adopted
        // into; the chat runtime itself is what the user opted out of.
        disabledAgents: withoutLegacy(settings.disabledAgents),
        providerOrder: uniqueStrings(settings.providerOrder),
        crossagentPausedProviders: withoutLegacy(settings.crossagentPausedProviders),
        // The registration dies with the artifact: nothing may instantiate
        // the retired server again, and Chat availability is agy detection.
        agentInstances: Object.fromEntries(
          Object.entries(settings.agentInstances).filter(
            ([key]) => key !== ANTIGRAVITY_ACP_REGISTRY_ID,
          ),
        ),
        // Opt-outs only mattered while the artifact could be auto-installed;
        // with installation blocked outright the entry is dead weight.
        acpRegistryAutoInstallOptOuts: settings.acpRegistryAutoInstallOptOuts.filter(
          (key) => key !== ANTIGRAVITY_ACP_REGISTRY_ID,
        ),
        agentHookSupport: migrateHookSupportKeys(settings.agentHookSupport),
        favoriteModels: settings.favoriteModels.map(migrateEntry),
        recentModels: settings.recentModels.map(migrateEntry),
        agentSelectionUsage: settings.agentSelectionUsage.map(migrateEntry),
        crossagentSelectionUsage: settings.crossagentSelectionUsage.map(migrateEntry),
        crossagentRoutingOverrides: settings.crossagentRoutingOverrides.map((entry) => ({
          ...migrateEntry(entry),
          ...(entry.fallbacks
            ? { fallbacks: entry.fallbacks.map((fallback) => migrateEntry(fallback)) }
            : {}),
        })),
        crews: mapSavedCrewSelections(settings.crews, migrateCrewSelection),
        wslCrews: Object.fromEntries(
          Object.entries(settings.wslCrews).map(([distro, crews]) => [
            distro,
            mapSavedCrewSelections(crews, migrateCrewSelection),
          ]),
        ),
        commitGenProvider: migrateProvider(settings.commitGenProvider),
        titleGenProvider: migrateProvider(settings.titleGenProvider),
        conflictResolverProvider: migrateProvider(settings.conflictResolverProvider),
        experimentJudgeProvider: migrateProvider(settings.experimentJudgeProvider),
        wslCommitGenProvider: migrateProvider(settings.wslCommitGenProvider),
        wslTitleGenProvider: migrateProvider(settings.wslTitleGenProvider),
        wslConflictResolverProvider: migrateProvider(settings.wslConflictResolverProvider),
      }
    : settings;
  if (hasLegacySettings) {
    for (const key of [
      "commitGenSelection",
      "titleGenSelection",
      "conflictResolverSelection",
      "experimentJudgeSelection",
      "wslCommitGenSelection",
      "wslTitleGenSelection",
      "wslConflictResolverSelection",
    ] as const) {
      const selection = migrated[key];
      const binding = selection?.selectionBinding;
      if (selection && binding && binding.owner.agentKind === LEGACY_ANTIGRAVITY_ACP_KIND) {
        migrated[key] = {
          ...selection,
          selectionBinding: {
            ...binding,
            owner: {
              ...binding.owner,
              agentKind: ANTIGRAVITY_AGENT_KIND,
            },
          },
        };
      }
    }
  }

  const normalizeConfig = <T extends { model: string; effort?: string | undefined }>(
    config: T,
    acpOrigin = false,
  ): T => {
    const normalized = normalizePersistedAntigravityModelSelection(
      config.model,
      config.effort,
      acpOrigin,
    );
    return normalized.model === config.model ? config : ({ ...config, ...normalized } as T);
  };
  const normalizeModelIds = (models: string[], acpOrigin = false) => [
    ...new Set(
      models.map(
        (model) => normalizePersistedAntigravityModelSelection(model, undefined, acpOrigin).model,
      ),
    ),
  ];
  const normalizePreferences = (
    preferences: Record<string, ProviderModelPreference>,
    currentConfig: { model: string; effort?: string | undefined } | undefined,
    acpOrigin = false,
  ): Record<string, ProviderModelPreference> => {
    const normalized: Record<string, ProviderModelPreference> = {};
    const unchanged: [string, ProviderModelPreference][] = [];
    for (const [model, preference] of Object.entries(preferences)) {
      const selection = normalizePersistedAntigravityModelSelection(
        model,
        preference.effort,
        acpOrigin,
      );
      if (selection.model === model) {
        unchanged.push([model, preference]);
        continue;
      }
      normalized[selection.model] = {
        ...normalized[selection.model],
        ...preference,
        ...(selection.effort ? { effort: selection.effort } : {}),
      };
    }
    for (const [model, preference] of unchanged) {
      normalized[model] = { ...normalized[model], ...preference };
    }
    if (currentConfig) {
      const current = normalizePersistedAntigravityModelSelection(
        currentConfig.model,
        currentConfig.effort,
        acpOrigin,
      );
      if (current.model !== currentConfig.model) {
        const currentPreference = preferences[currentConfig.model];
        normalized[current.model] = {
          ...normalized[current.model],
          ...currentPreference,
          ...(current.effort ? { effort: current.effort } : {}),
        };
      }
    }
    return normalized;
  };
  const normalizeSelectionEntry = <
    T extends { agentKind: string; modelId: string; effort?: string | undefined },
  >(
    entry: T,
  ): T => {
    if (entry.agentKind !== ANTIGRAVITY_AGENT_KIND) return entry;
    const normalized = normalizePersistedAntigravityModelSelection(
      entry.modelId,
      entry.effort,
      "presentationMode" in entry && entry.presentationMode === "gui",
    );
    return normalized.model === entry.modelId
      ? entry
      : ({
          ...entry,
          modelId: normalized.model,
          ...(normalized.effort ? { effort: normalized.effort } : {}),
        } as T);
  };
  const normalizeCrewSelection = (selection: CrewMemberSelection): CrewMemberSelection => {
    if (selection.agentKind !== ANTIGRAVITY_AGENT_KIND) return selection;
    const normalized = normalizePersistedAntigravityModelSelection(
      selection.model,
      selection.effort,
    );
    return normalized.model === selection.model
      ? selection
      : {
          ...selection,
          model: normalized.model,
          ...(normalized.effort ? { effort: normalized.effort } : {}),
        };
  };
  const normalizeUtilityModel = (
    provider: string,
    model: string,
    effort: string,
    acpOrigin = false,
  ) => {
    if (provider !== ANTIGRAVITY_AGENT_KIND) return { model, effort };
    const normalized = normalizePersistedAntigravityModelSelection(model, effort, acpOrigin);
    return { model: normalized.model, effort: normalized.effort ?? effort };
  };
  const commitGen = normalizeUtilityModel(
    migrated.commitGenProvider,
    migrated.commitGenModel,
    migrated.commitGenEffort,
    settings.commitGenProvider === LEGACY_ANTIGRAVITY_ACP_KIND,
  );
  const titleGen = normalizeUtilityModel(
    migrated.titleGenProvider,
    migrated.titleGenModel,
    migrated.titleGenEffort,
    settings.titleGenProvider === LEGACY_ANTIGRAVITY_ACP_KIND,
  );
  const conflictResolver = normalizeUtilityModel(
    migrated.conflictResolverProvider,
    migrated.conflictResolverModel,
    migrated.conflictResolverEffort,
    settings.conflictResolverProvider === LEGACY_ANTIGRAVITY_ACP_KIND,
  );
  const experimentJudge = normalizeUtilityModel(
    migrated.experimentJudgeProvider,
    migrated.experimentJudgeModel,
    migrated.experimentJudgeEffort,
    settings.experimentJudgeProvider === LEGACY_ANTIGRAVITY_ACP_KIND,
  );
  const wslCommitGen = normalizeUtilityModel(
    migrated.wslCommitGenProvider,
    migrated.wslCommitGenModel,
    migrated.wslCommitGenEffort,
    settings.wslCommitGenProvider === LEGACY_ANTIGRAVITY_ACP_KIND,
  );
  const wslTitleGen = normalizeUtilityModel(
    migrated.wslTitleGenProvider,
    migrated.wslTitleGenModel,
    migrated.wslTitleGenEffort,
    settings.wslTitleGenProvider === LEGACY_ANTIGRAVITY_ACP_KIND,
  );
  const wslConflictResolver = normalizeUtilityModel(
    migrated.wslConflictResolverProvider,
    migrated.wslConflictResolverModel,
    migrated.wslConflictResolverEffort,
    settings.wslConflictResolverProvider === LEGACY_ANTIGRAVITY_ACP_KIND,
  );
  const antigravityConfig = migrated.providerConfigs.antigravity;

  const normalized: SharedSettings = {
    ...migrated,
    providerConfigs: antigravityConfig
      ? {
          ...migrated.providerConfigs,
          antigravity: normalizeConfig(antigravityConfig, legacyProviderConfigOnly),
        }
      : migrated.providerConfigs,
    providerModelPreferences: migrated.providerModelPreferences.antigravity
      ? {
          ...migrated.providerModelPreferences,
          antigravity: normalizePreferences(
            migrated.providerModelPreferences.antigravity,
            antigravityConfig,
            legacyProviderPreferencesOnly,
          ),
        }
      : migrated.providerModelPreferences,
    hiddenModels: migrated.hiddenModels.antigravity
      ? {
          ...migrated.hiddenModels,
          antigravity: normalizeModelIds(migrated.hiddenModels.antigravity, legacyHiddenModelsOnly),
        }
      : migrated.hiddenModels,
    crossagentHiddenModels: migrated.crossagentHiddenModels.antigravity
      ? {
          ...migrated.crossagentHiddenModels,
          antigravity: normalizeModelIds(
            migrated.crossagentHiddenModels.antigravity,
            legacyCrossagentHiddenModelsOnly,
          ),
        }
      : migrated.crossagentHiddenModels,
    machineSettings: Object.fromEntries(
      Object.entries(migrated.machineSettings).map(([key, entry]) => [
        key,
        entry.hiddenModels?.antigravity
          ? {
              ...entry,
              hiddenModels: {
                ...entry.hiddenModels,
                antigravity: normalizeModelIds(
                  entry.hiddenModels.antigravity,
                  legacyMachineHiddenModelsOnly.has(key),
                ),
              },
            }
          : entry,
      ]),
    ),
    favoriteModels: migrated.favoriteModels.map(normalizeSelectionEntry),
    recentModels: migrated.recentModels.map(normalizeSelectionEntry),
    agentSelectionUsage: migrated.agentSelectionUsage.map(normalizeSelectionEntry),
    crossagentSelectionUsage: migrated.crossagentSelectionUsage.map(normalizeSelectionEntry),
    crossagentRoutingOverrides: migrated.crossagentRoutingOverrides.map((entry) => {
      const normalizeFallback = (fallback: CrossagentRoutingSelection) => {
        if (fallback.agentKind !== ANTIGRAVITY_AGENT_KIND || !fallback.modelId) return fallback;
        const selection = normalizePersistedAntigravityModelSelection(
          fallback.modelId,
          fallback.effort,
        );
        return selection.model === fallback.modelId
          ? fallback
          : {
              ...fallback,
              modelId: selection.model,
              ...(selection.effort ? { effort: selection.effort } : {}),
            };
      };
      if (!entry.modelId || entry.agentKind !== ANTIGRAVITY_AGENT_KIND) {
        return entry.fallbacks
          ? { ...entry, fallbacks: entry.fallbacks.map(normalizeFallback) }
          : entry;
      }
      const selection = normalizePersistedAntigravityModelSelection(entry.modelId, entry.effort);
      const primary =
        selection.model === entry.modelId
          ? entry
          : {
              ...entry,
              modelId: selection.model,
              ...(selection.effort ? { effort: selection.effort } : {}),
            };
      return primary.fallbacks
        ? { ...primary, fallbacks: primary.fallbacks.map(normalizeFallback) }
        : primary;
    }),
    crews: mapSavedCrewSelections(migrated.crews, normalizeCrewSelection),
    wslCrews: Object.fromEntries(
      Object.entries(migrated.wslCrews).map(([distro, crews]) => [
        distro,
        mapSavedCrewSelections(crews, normalizeCrewSelection),
      ]),
    ),
    commitGenModel: commitGen.model,
    commitGenEffort: commitGen.effort,
    titleGenModel: titleGen.model,
    titleGenEffort: titleGen.effort,
    conflictResolverModel: conflictResolver.model,
    conflictResolverEffort: conflictResolver.effort,
    experimentJudgeModel: experimentJudge.model,
    experimentJudgeEffort: experimentJudge.effort,
    wslCommitGenModel: wslCommitGen.model,
    wslCommitGenEffort: wslCommitGen.effort,
    wslTitleGenModel: wslTitleGen.model,
    wslTitleGenEffort: wslTitleGen.effort,
    wslConflictResolverModel: wslConflictResolver.model,
    wslConflictResolverEffort: wslConflictResolver.effort,
  };
  return { settings: normalized, acpAliasMigrated: hasLegacySettings };
}

function migrateLegacyOpenCode2Kind(settings: SharedSettings): SharedSettings {
  const migrateProvider = (provider: string) =>
    provider === LEGACY_OPENCODE2_KIND ? OPENCODE_PROVIDER_KIND : provider;
  const migrateSelectionBinding = <
    T extends {
      selectionBinding?: SharedSettings["commitGenSelection"] extends infer S
        ? S extends { selectionBinding?: infer B }
          ? B
          : never
        : never;
    },
  >(
    entry: T,
  ): T => {
    const binding = entry.selectionBinding;
    if (!binding || binding.owner.agentKind !== LEGACY_OPENCODE2_KIND) return entry;
    return {
      ...entry,
      selectionBinding: {
        ...binding,
        owner: {
          ...binding.owner,
          agentKind: OPENCODE_PROVIDER_KIND,
        },
      },
    };
  };
  const migrateOptionalSelection = (
    selection: SharedSettings["commitGenSelection"],
  ): SharedSettings["commitGenSelection"] =>
    selection ? migrateSelectionBinding(selection) : undefined;
  const migrateCrewSelection = (selection: CrewMemberSelection): CrewMemberSelection =>
    selection.agentKind === LEGACY_OPENCODE2_KIND
      ? { ...selection, agentKind: OPENCODE_PROVIDER_KIND }
      : selection;
  const migrateCrewList = (crews: readonly SavedCrew[]): SavedCrew[] =>
    mapSavedCrewSelections(crews, migrateCrewSelection);
  const migrateOrder = (values: readonly string[]): string[] => {
    const hasLegacy = values.includes(LEGACY_OPENCODE2_KIND);
    const filtered = hasLegacy ? values.filter((kind) => kind !== OPENCODE_PROVIDER_KIND) : values;
    return [...new Set(filtered.map(migrateProvider))];
  };
  const hasCrewOpenCode2 = (crews: readonly SavedCrew[]): boolean =>
    crews.some(
      (crew) =>
        crew.lead.agentKind === LEGACY_OPENCODE2_KIND ||
        crew.roles.some(
          (role) =>
            role.selection.agentKind === LEGACY_OPENCODE2_KIND ||
            role.fallbacks?.some((fallback) => fallback.agentKind === LEGACY_OPENCODE2_KIND) ===
              true,
        ),
    );
  const hasOpenCode2Activity =
    [
      settings.providerConfigs,
      settings.providerModelPreferences,
      settings.lastPresentationModeByAgent,
      settings.agentSettings,
      settings.hiddenModels,
      settings.crossagentHiddenModels,
    ].some((byKind) => LEGACY_OPENCODE2_KIND in byKind) ||
    settings.providerOrder.includes(LEGACY_OPENCODE2_KIND) ||
    [
      settings.favoriteModels,
      settings.recentModels,
      settings.agentSelectionUsage,
      settings.crossagentSelectionUsage,
    ].some((entries) => entries.some((entry) => entry.agentKind === LEGACY_OPENCODE2_KIND)) ||
    hasCrewOpenCode2(settings.crews) ||
    Object.values(settings.wslCrews).some(hasCrewOpenCode2) ||
    settings.crossagentRoutingOverrides.some(
      (entry) =>
        entry.agentKind === LEGACY_OPENCODE2_KIND ||
        entry.fallbacks?.some((fallback) => fallback.agentKind === LEGACY_OPENCODE2_KIND) === true,
    ) ||
    [
      settings.commitGenProvider,
      settings.titleGenProvider,
      settings.conflictResolverProvider,
      settings.experimentJudgeProvider,
      settings.wslCommitGenProvider,
      settings.wslTitleGenProvider,
      settings.wslConflictResolverProvider,
    ].includes(LEGACY_OPENCODE2_KIND) ||
    Object.values(settings.machineSettings).some(
      (entry) =>
        entry.providerOrder?.includes(LEGACY_OPENCODE2_KIND) ||
        LEGACY_OPENCODE2_KIND in (entry.hiddenModels ?? {}) ||
        LEGACY_OPENCODE2_KIND in (entry.agentSettings ?? {}),
    );
  const migrateDisabled = (values: readonly string[]): string[] => {
    const hasLegacyDisable = values.includes(LEGACY_OPENCODE2_KIND);
    const filtered =
      !hasLegacyDisable && hasOpenCode2Activity
        ? values.filter((kind) => kind !== OPENCODE_PROVIDER_KIND)
        : values;
    return [...new Set(filtered.map(migrateProvider))];
  };
  const preferLegacy = <T>(legacy: T, _current: T): T => legacy;
  const mergePrefs = (
    legacy: Record<string, ProviderModelPreference>,
    current: Record<string, ProviderModelPreference>,
  ): Record<string, ProviderModelPreference> => ({ ...current, ...legacy });
  const mergeModelIds = (legacy: string[], current: string[]): string[] => [
    ...new Set([...current, ...legacy]),
  ];
  const migrateHookSupport = (
    record: SharedSettings["agentHookSupport"],
  ): SharedSettings["agentHookSupport"] => {
    const keys = Object.keys(record);
    if (
      !keys.some(
        (key) => key === LEGACY_OPENCODE2_KIND || key.startsWith(`${LEGACY_OPENCODE2_KIND}:`),
      )
    ) {
      return record;
    }
    const next = { ...record };
    for (const key of keys) {
      if (key === LEGACY_OPENCODE2_KIND) {
        next[OPENCODE_PROVIDER_KIND] = next[key]!;
        delete next[key];
      } else if (key.startsWith(`${LEGACY_OPENCODE2_KIND}:`)) {
        const target = `${OPENCODE_PROVIDER_KIND}${key.slice(LEGACY_OPENCODE2_KIND.length)}`;
        next[target] = next[key]!;
        delete next[key];
      }
    }
    return next;
  };
  const dedupeModelPickerEntries = <
    T extends {
      agentKind: string;
      modelId: string;
      presentationMode: string;
      runtimeVariant?: string | undefined;
      lastUsedAt?: number | undefined;
    },
  >(
    entries: readonly T[],
  ): T[] => {
    const seen = new Map<string, number>();
    const result: T[] = [];
    for (const rawEntry of entries) {
      const entry =
        rawEntry.agentKind === LEGACY_OPENCODE2_KIND
          ? { ...rawEntry, agentKind: OPENCODE_PROVIDER_KIND }
          : rawEntry;
      const key = JSON.stringify([
        entry.agentKind,
        entry.modelId,
        entry.presentationMode,
        entry.runtimeVariant ?? "",
      ]);
      const existingIndex = seen.get(key);
      if (existingIndex === undefined) {
        seen.set(key, result.length);
        result.push(entry);
      } else if ((entry.lastUsedAt ?? -1) > (result[existingIndex]!.lastUsedAt ?? -1)) {
        result[existingIndex] = entry;
      }
    }
    return result;
  };
  const migrateAgentKindEntry = <T extends { agentKind: string }>(entry: T): T =>
    entry.agentKind === LEGACY_OPENCODE2_KIND
      ? { ...entry, agentKind: OPENCODE_PROVIDER_KIND }
      : entry;

  const movedProviderConfigs = moveRecordKey(
    settings.providerConfigs,
    LEGACY_OPENCODE2_KIND,
    OPENCODE_PROVIDER_KIND,
    preferLegacy,
  );
  const migratedProviderConfigs = Object.fromEntries(
    Object.entries(movedProviderConfigs).map(([kind, config]) => [
      kind,
      migrateSelectionBinding(config),
    ]),
  );

  const migratedMachineSettings = Object.fromEntries(
    Object.entries(settings.machineSettings).map(([key, entry]) => [
      key,
      {
        ...entry,
        ...(entry.providerOrder ? { providerOrder: migrateOrder(entry.providerOrder) } : {}),
        ...(entry.disabledAgents ? { disabledAgents: migrateDisabled(entry.disabledAgents) } : {}),
        ...(entry.hiddenModels
          ? {
              hiddenModels: moveRecordKey(
                entry.hiddenModels,
                LEGACY_OPENCODE2_KIND,
                OPENCODE_PROVIDER_KIND,
                mergeModelIds,
              ),
            }
          : {}),
        ...(entry.agentSettings
          ? {
              agentSettings: moveRecordKey(
                entry.agentSettings,
                LEGACY_OPENCODE2_KIND,
                OPENCODE_PROVIDER_KIND,
                preferLegacy,
              ),
            }
          : {}),
      },
    ]),
  );

  const migratedWslCrews = Object.fromEntries(
    Object.entries(settings.wslCrews).map(([distro, crews]) => [distro, migrateCrewList(crews)]),
  );

  const result: SharedSettings = {
    ...settings,
    acpRegistryInstalledAgents: Object.fromEntries(
      Object.entries(settings.acpRegistryInstalledAgents).map(([id, record]) => [
        id,
        record.adapterKind === LEGACY_OPENCODE2_KIND
          ? { ...record, adapterKind: OPENCODE_PROVIDER_KIND }
          : record,
      ]),
    ),
    providerConfigs: migratedProviderConfigs,
    providerModelPreferences: moveRecordKey(
      settings.providerModelPreferences,
      LEGACY_OPENCODE2_KIND,
      OPENCODE_PROVIDER_KIND,
      mergePrefs,
    ),
    lastPresentationModeByAgent: moveRecordKey(
      settings.lastPresentationModeByAgent,
      LEGACY_OPENCODE2_KIND,
      OPENCODE_PROVIDER_KIND,
      preferLegacy,
    ),
    agentSettings: moveRecordKey(
      settings.agentSettings,
      LEGACY_OPENCODE2_KIND,
      OPENCODE_PROVIDER_KIND,
      preferLegacy,
    ),
    hiddenModels: moveRecordKey(
      settings.hiddenModels,
      LEGACY_OPENCODE2_KIND,
      OPENCODE_PROVIDER_KIND,
      mergeModelIds,
    ),
    crossagentHiddenModels: moveRecordKey(
      settings.crossagentHiddenModels,
      LEGACY_OPENCODE2_KIND,
      OPENCODE_PROVIDER_KIND,
      mergeModelIds,
    ),
    machineSettings: migratedMachineSettings,
    disabledAgents: migrateDisabled(settings.disabledAgents),
    providerOrder: migrateOrder(settings.providerOrder),
    crossagentPausedProviders: migrateDisabled(settings.crossagentPausedProviders),
    agentHookSupport: migrateHookSupport(settings.agentHookSupport),
    favoriteModels: dedupeModelPickerEntries(settings.favoriteModels),
    recentModels: dedupeModelPickerEntries(settings.recentModels),
    agentSelectionUsage: settings.agentSelectionUsage.map(migrateAgentKindEntry),
    crossagentSelectionUsage: settings.crossagentSelectionUsage.map(migrateAgentKindEntry),
    crossagentRoutingOverrides: settings.crossagentRoutingOverrides.map((entry) => ({
      ...migrateAgentKindEntry(entry),
      ...(entry.fallbacks
        ? { fallbacks: entry.fallbacks.map((fallback) => migrateAgentKindEntry(fallback)) }
        : {}),
    })),
    crews: migrateCrewList(settings.crews),
    wslCrews: migratedWslCrews,
    commitGenProvider: migrateProvider(settings.commitGenProvider),
    titleGenProvider: migrateProvider(settings.titleGenProvider),
    conflictResolverProvider: migrateProvider(settings.conflictResolverProvider),
    experimentJudgeProvider: migrateProvider(settings.experimentJudgeProvider),
    wslCommitGenProvider: migrateProvider(settings.wslCommitGenProvider),
    wslTitleGenProvider: migrateProvider(settings.wslTitleGenProvider),
    wslConflictResolverProvider: migrateProvider(settings.wslConflictResolverProvider),
  };
  for (const key of [
    "commitGenSelection",
    "titleGenSelection",
    "conflictResolverSelection",
    "experimentJudgeSelection",
    "wslCommitGenSelection",
    "wslTitleGenSelection",
    "wslConflictResolverSelection",
  ] as const) {
    if (Object.hasOwn(result, key)) {
      const migratedSelection = migrateOptionalSelection(result[key]);
      if (migratedSelection) result[key] = migratedSelection;
    }
  }
  return result;
}

/**
 * Settings keys `migrateAntigravityAcpAliasState` can rewrite. The
 * supervisor's `persistAcpRegistrySettingsMigrations` overlays exactly these
 * onto the raw file, so the migration and the persist path cannot drift.
 */
export const ANTIGRAVITY_ACP_ALIAS_MIGRATED_KEYS = [
  "acpRegistryInstalledAgents",
  "providerConfigs",
  "providerModelPreferences",
  "lastPresentationModeByAgent",
  "agentSettings",
  "hiddenModels",
  "crossagentHiddenModels",
  "machineSettings",
  "disabledAgents",
  "providerOrder",
  "crossagentPausedProviders",
  "favoriteModels",
  "recentModels",
  "agentSelectionUsage",
  "crossagentSelectionUsage",
  "crossagentRoutingOverrides",
  "crews",
  "wslCrews",
  "commitGenProvider",
  "commitGenModel",
  "commitGenEffort",
  "commitGenSelection",
  "titleGenProvider",
  "titleGenModel",
  "titleGenEffort",
  "titleGenSelection",
  "conflictResolverProvider",
  "conflictResolverModel",
  "conflictResolverEffort",
  "conflictResolverSelection",
  "experimentJudgeProvider",
  "experimentJudgeModel",
  "experimentJudgeEffort",
  "experimentJudgeSelection",
  "wslCommitGenProvider",
  "wslCommitGenModel",
  "wslCommitGenEffort",
  "wslCommitGenSelection",
  "wslTitleGenProvider",
  "wslTitleGenModel",
  "wslTitleGenEffort",
  "wslTitleGenSelection",
  "wslConflictResolverProvider",
  "wslConflictResolverModel",
  "wslConflictResolverEffort",
  "wslConflictResolverSelection",
  "agentInstances",
  "acpRegistryAutoInstallOptOuts",
  "agentHookSupport",
] as const satisfies readonly (keyof SharedSettings)[];

export function pickAntigravityAcpAliasMigratedFields(
  settings: SharedSettings,
): Partial<Pick<SharedSettings, (typeof ANTIGRAVITY_ACP_ALIAS_MIGRATED_KEYS)[number]>> {
  return Object.fromEntries(
    ANTIGRAVITY_ACP_ALIAS_MIGRATED_KEYS.flatMap((key) =>
      settings[key] !== undefined ? [[key, settings[key]]] : [],
    ),
  ) as Partial<Pick<SharedSettings, (typeof ANTIGRAVITY_ACP_ALIAS_MIGRATED_KEYS)[number]>>;
}

/**
 * No SETTINGS_DOCUMENT_VERSION bump: `preventSleepWhen` and
 * `preventScreenLockWhen` are additive, and older readers ignore and preserve
 * them as unknown fields. A valid stored value
 * always wins. Otherwise it is seeded from the legacy `preventSleep` enum,
 * then from the older two sleep booleans. The legacy `preventSleep` key is
 * neither rewritten nor removed: an older app that reads a newer file keeps
 * the user's last pre-upgrade choice, which stays valid in its schema
 * (an array in that field would make the older document reader refuse it).
 */
function migratePreventSleepWhen(
  normalized: SharedSettings,
  source: Record<string, unknown>,
): KeepAwakeCondition[] {
  // Stored lists round-trip as written (the settings CAS compares written and
  // parsed list lengths); clients normalize before writing.
  if (sharedSettingsSchema.shape.preventSleepWhen.safeParse(source.preventSleepWhen).success)
    return normalized.preventSleepWhen;
  const legacy = legacyPreventSleepSchema.safeParse(source.preventSleep);
  if (legacy.success) return [...LEGACY_PREVENT_SLEEP_CONDITIONS[legacy.data]];
  if ("preventSleepWhileWorking" in source || "remoteAccessPreventSleep" in source)
    return [
      ...LEGACY_PREVENT_SLEEP_CONDITIONS[
        source.remoteAccessPreventSleep === true ? "while-remote-access" : "while-working"
      ],
    ];
  return normalized.preventSleepWhen;
}

/** Applies existing migrations to validated values; object spreads retain private future fields. */
export function migrateSharedSettingsValues(
  normalized: SharedSettings,
  source: Record<string, unknown>,
): { settings: SharedSettings; acpAliasMigrated: boolean } {
  const hasAutomationMode = prAutomationModeSchema.safeParse(source.prAutomationDefault).success;
  const legacyAutomationMode =
    source.prAutoMergeDefault === true ? "merge" : source.prWatchDefault === true ? "fix" : "off";
  // The removed computerUseKeepAwake field is ignored by schema normalization;
  // older files remain valid and computer use follows the shared sleep policy.
  const preventSleepWhen = migratePreventSleepWhen(normalized, source);
  const usage = settingsUnknownRecordSchema.safeParse(source.usage);
  const disabledProviders = usage.success
    ? settingsStringListSchema.safeParse(usage.data.disabledProviders)
    : undefined;
  const antigravityMigrated = migrateAntigravityAcpAliasState(
    migrateRetiredModels({
      ...normalized,
      agentInstances: Object.fromEntries(
        Object.entries(normalized.agentInstances).map(([id, instance]) => [
          id,
          normalizeAgentProfileInstance(instance),
        ]),
      ),
      // Raw memory dumps cannot outlive the ordinary crash-report stream they
      // extend: a stale `true` from a hand-edited or newer document never
      // grants raw consent while crash reports are off.
      privacy: {
        ...normalized.privacy,
        nativeCrashDumps: normalized.privacy.crashReports && normalized.privacy.nativeCrashDumps,
      },
      sidebarShortcutOrder: normalizeSidebarShortcutOrder(normalized.sidebarShortcutOrder),
      // Older orders remain valid; an untouched retired default follows the current one.
      threadDocksOrder: migrateThreadDocksOrder(
        normalized.threadDocksOrder,
        normalized.threadDocksOrderCustomized,
      ),
      // Keep the wire schema compatible with saved settings from before the
      // always-on Poracode policy; normalize at both host and client loads.
      disabledBuiltInMcpServers: normalizeBuiltInMcpServerDisabled(
        normalized.disabledBuiltInMcpServers,
      ),
      // Legacy `chrome_`-prefixed tool names are normalized once here at the
      // load boundary so the Zod schema (and the remote-v3 wire derived from
      // it) can stay transform-free.
      disabledBuiltInMcpTools: normalizeBuiltInMcpDisabledTools(normalized.disabledBuiltInMcpTools),
      prAutomationDefault: hasAutomationMode
        ? normalized.prAutomationDefault
        : legacyAutomationMode,
      preventSleepWhen,
      usage: {
        ...normalized.usage,
        disabledProviders: disabledProviders?.success ? disabledProviders.data : [],
      },
      enabledMcpServers: {
        ...defaultSharedSettings.enabledMcpServers,
        ...normalized.enabledMcpServers,
      },
    }),
  );
  return {
    ...antigravityMigrated,
    settings: migrateGrokProfileSettings(
      migrateLegacyOpenCode2Kind({
        ...antigravityMigrated.settings,
        crossagentRoutingOverrides: antigravityMigrated.settings.crossagentRoutingOverrides.map(
          (entry) => ({
            ...normalizeCrossagentRoutingSelection(entry),
            ...(entry.fallbacks
              ? { fallbacks: entry.fallbacks.map(normalizeCrossagentRoutingSelection) }
              : {}),
          }),
        ),
      }),
    ),
  };
}
