import type { SharedSettings } from "../../settings";
import {
  GROK_AGENT_KIND,
  GROK_SDK_RUNTIME_VARIANT,
  legacyGrokSdkTarget,
  migrateLegacyGrokSdkSelection,
} from "./runtimeSelection";

function moveLegacyKinds<T>(
  values: Record<string, T>,
  migrate: (kind: string, value: T, canonical: T | undefined) => T,
  resolveTarget: (kind: string) => string | undefined = legacyGrokSdkTarget,
): Record<string, T> {
  const next = { ...values };
  for (const [kind, value] of Object.entries(values)) {
    const target = resolveTarget(kind);
    if (!target) continue;
    next[target] = migrate(kind, value, next[target]);
    delete next[kind];
  }
  return next;
}

function legacyGrokUsageTarget(providerId: string): string | undefined {
  const sdk = legacyGrokSdkTarget(providerId);
  if (sdk) return sdk;
  if (providerId.startsWith(`${GROK_AGENT_KIND}:`)) {
    const separator = providerId.indexOf("@");
    if (separator > 0) return providerId.slice(0, separator);
  }
  return undefined;
}

function canonicalOrder(
  values: readonly string[],
  resolveTarget: (kind: string) => string | undefined = legacyGrokSdkTarget,
): string[] {
  const existing = new Set(values);
  return [
    ...new Set(
      values.flatMap((kind) => {
        const target = resolveTarget(kind);
        // Keep an explicitly authored canonical position when both names exist.
        return target ? (existing.has(target) ? [] : [target]) : [kind];
      }),
    ),
  ];
}

const keepCurrent = <T>(_: string, legacy: T, current: T | undefined): T => current ?? legacy;

function dropLegacyUsageIds(values: readonly string[]): string[] {
  return [...new Set(values.filter((id) => legacyGrokUsageTarget(id) === undefined))];
}

function migrateUsageSettings(usage: SharedSettings["usage"]): SharedSettings["usage"] {
  return {
    ...usage,
    providerOrder: canonicalOrder(usage.providerOrder, legacyGrokUsageTarget),
    collapsedProviders: canonicalOrder(usage.collapsedProviders, legacyGrokUsageTarget),
    // Dropping retired aliases preserves existing canonical opt-outs idempotently without
    // disabling a unified provider just because its retired alias was disabled.
    disabledProviders: dropLegacyUsageIds(usage.disabledProviders),
    sidebarHiddenProviders: dropLegacyUsageIds(usage.sidebarHiddenProviders),
    providerRefreshIntervals: moveLegacyKinds(
      usage.providerRefreshIntervals,
      keepCurrent,
      legacyGrokUsageTarget,
    ),
    selectedRingGroups: moveLegacyKinds(
      usage.selectedRingGroups,
      keepCurrent,
      legacyGrokUsageTarget,
    ),
  };
}

function migrateHiddenModels(
  values: SharedSettings["hiddenModels"],
  profileKinds: ReadonlySet<string>,
): SharedSettings["hiddenModels"] {
  const next = { ...values };
  const suffix = `-${GROK_SDK_RUNTIME_VARIANT}`;
  // An explicit canonical value wins, even an empty list. Former scoped SDK
  // choices win over the old provider-wide choice as a fallback for SDK.
  for (const [key, models] of Object.entries(values)) {
    const exact = legacyGrokSdkTarget(key);
    // A real profile id may end in "-sdk". Treat the historical key as an
    // exact profile key when that owner exists; explicit canonical data wins.
    if (exact && profileKinds.has(exact)) continue;
    const target = key.endsWith(suffix)
      ? legacyGrokSdkTarget(key.slice(0, -suffix.length))
      : undefined;
    if (!target) continue;
    next[`${target}${suffix}`] ??= models;
    delete next[key];
  }
  for (const [kind, models] of Object.entries(next)) {
    const target = legacyGrokSdkTarget(kind);
    if (!target) continue;
    next[target] ??= models;
    const sdkKey = `${target}${suffix}`;
    if (!profileKinds.has(sdkKey)) next[sdkKey] ??= models;
    delete next[kind];
  }
  return next;
}

export function migrateGrokProfileSettings(settings: SharedSettings): SharedSettings {
  const profileKinds = new Set(
    Object.values(settings.agentInstances)
      .filter(({ driver }) => driver === GROK_AGENT_KIND)
      .map(({ id }) => `${GROK_AGENT_KIND}:${id}`),
  );
  function migratePicker(
    entries: SharedSettings["favoriteModels"],
  ): SharedSettings["favoriteModels"] {
    const seen = new Set<string>();
    return entries.flatMap((entry) => {
      const target = legacyGrokSdkTarget(entry.agentKind);
      const isGrok =
        entry.agentKind === GROK_AGENT_KIND || entry.agentKind.startsWith(`${GROK_AGENT_KIND}:`);
      // Old terminal entries and explicit standalone ACP defaults have no SDK
      // identity. Keep their history position under an unavailable variant.
      const retired =
        entry.presentationMode === "terminal" ||
        settings.agentSettings[entry.agentKind]?.structuredRuntime === "acp";
      const migrated = target
        ? {
            ...entry,
            agentKind: target,
            runtimeVariant:
              entry.runtimeVariant ?? (retired ? "retired" : GROK_SDK_RUNTIME_VARIANT),
          }
        : isGrok
          ? {
              ...entry,
              runtimeVariant:
                entry.runtimeVariant ?? (entry.presentationMode === "gui" ? "acp" : "cli"),
            }
          : entry;
      const identity = JSON.stringify([
        migrated.agentKind,
        migrated.modelId,
        migrated.presentationMode,
        migrated.runtimeVariant ?? "",
      ]);
      if (seen.has(identity)) return [];
      seen.add(identity);
      return [migrated];
    });
  }

  const mergeEnvironmentSettings = (
    _: string,
    legacy: Record<string, string | boolean>,
    current: Record<string, string | boolean> | undefined,
  ) => {
    const { structuredRuntime: _retiredRuntime, ...sdkSettings } = legacy;
    return { ...sdkSettings, ...current };
  };
  return {
    ...settings,
    agentSettings: moveLegacyKinds(settings.agentSettings, mergeEnvironmentSettings),
    providerConfigs: moveLegacyKinds(
      settings.providerConfigs,
      (agentKind, config, canonical) =>
        canonical ?? migrateLegacyGrokSdkSelection({ agentKind, config }).config,
    ),
    providerModelPreferences: moveLegacyKinds(
      settings.providerModelPreferences,
      (_, legacy, current) => ({ ...legacy, ...current }),
    ),
    lastPresentationModeByAgent: moveLegacyKinds(settings.lastPresentationModeByAgent, keepCurrent),
    hiddenModels: migrateHiddenModels(settings.hiddenModels, profileKinds),
    crossagentHiddenModels: moveLegacyKinds(settings.crossagentHiddenModels, keepCurrent),
    disabledAgents: canonicalOrder(settings.disabledAgents),
    providerOrder: canonicalOrder(settings.providerOrder),
    usage: migrateUsageSettings(settings.usage),
    favoriteModels: migratePicker(settings.favoriteModels),
    recentModels: migratePicker(settings.recentModels),
    machineSettings: Object.fromEntries(
      Object.entries(settings.machineSettings).map(([key, entry]) => [
        key,
        {
          ...entry,
          ...(entry.providerOrder ? { providerOrder: canonicalOrder(entry.providerOrder) } : {}),
          ...(entry.disabledAgents ? { disabledAgents: canonicalOrder(entry.disabledAgents) } : {}),
          ...(entry.hiddenModels
            ? { hiddenModels: migrateHiddenModels(entry.hiddenModels, profileKinds) }
            : {}),
          ...(entry.agentSettings
            ? { agentSettings: moveLegacyKinds(entry.agentSettings, mergeEnvironmentSettings) }
            : {}),
        },
      ]),
    ),
  };
}
