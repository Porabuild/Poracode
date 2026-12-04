import type { AgentInstanceConfig } from "./contracts/agentInstance";
import { agentProfileDriver, agentProfileOwnedKinds } from "./contracts/agentProfiles";
import type { SharedSettings } from "./settings";

export const AGENT_INSTANCE_REMOVAL_FIELDS = [
  "agentInstances",
  "providerConfigs",
  "providerModelPreferences",
  "hiddenModels",
  "machineSettings",
  "agentSettings",
  "lastPresentationModeByAgent",
  "disabledAgents",
  "favoriteModels",
  "recentModels",
  "providerOrder",
] as const satisfies readonly (keyof SharedSettings)[];

export function agentProfileVisibilityKeys(instance: AgentInstanceConfig): string[] {
  const variants = agentProfileDriver(instance.driver)?.modelVisibilityRuntimeVariants ?? [];
  return agentProfileOwnedKinds(instance).flatMap((kind) => [
    kind,
    ...variants.map((variant) => `${kind}-${variant}`),
  ]);
}

export function removeAgentInstanceSettings(
  current: SharedSettings,
  instance: AgentInstanceConfig,
): Pick<SharedSettings, (typeof AGENT_INSTANCE_REMOVAL_FIELDS)[number]> {
  const agentInstances = { ...current.agentInstances };
  delete agentInstances[instance.id];
  const kinds = new Set(agentProfileOwnedKinds(instance));
  const hiddenModelsKeys = new Set(agentProfileVisibilityKeys(instance));
  // The persisted picker key uses "<kind>-<variant>". A profile id can end
  // in the same suffix, so retain a key if any surviving profile still uses it.
  for (const survivor of Object.values(agentInstances))
    for (const key of agentProfileVisibilityKeys(survivor)) hiddenModelsKeys.delete(key);
  const removeProfileVisibility = (values: SharedSettings["hiddenModels"]) =>
    Object.fromEntries(Object.entries(values).filter(([key]) => !hiddenModelsKeys.has(key)));
  const removeProfileKey = <T>(values: Record<string, T>) =>
    Object.fromEntries(Object.entries(values).filter(([key]) => !kinds.has(key)));
  return {
    agentInstances,
    providerConfigs: removeProfileKey(current.providerConfigs),
    providerModelPreferences: removeProfileKey(current.providerModelPreferences),
    hiddenModels: removeProfileVisibility(current.hiddenModels),
    machineSettings: Object.fromEntries(
      Object.entries(current.machineSettings).map(([machine, entry]) => [
        machine,
        entry.hiddenModels
          ? { ...entry, hiddenModels: removeProfileVisibility(entry.hiddenModels) }
          : entry,
      ]),
    ),
    agentSettings: removeProfileKey(current.agentSettings),
    lastPresentationModeByAgent: removeProfileKey(current.lastPresentationModeByAgent),
    disabledAgents: current.disabledAgents.filter((kind) => !kinds.has(kind)),
    favoriteModels: current.favoriteModels.filter((entry) => !kinds.has(entry.agentKind)),
    recentModels: current.recentModels.filter((entry) => !kinds.has(entry.agentKind)),
    providerOrder: current.providerOrder.filter((kind) => !kinds.has(kind)),
  };
}
