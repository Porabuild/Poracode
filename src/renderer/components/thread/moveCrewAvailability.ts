import type { AgentStatus } from "@/shared/contracts";
import type { CrewMemberSelection, ThreadCrewBinding } from "@/shared/crew";
import {
  buildCrewHelperOptions,
  type CrewHelperOptions,
} from "@/renderer/components/crew/crewHelperOptions";

// The target's own provider and model visibility settings are not read for a
// move preview, so nothing is hidden: the warning stays conservative.
const NO_VISIBILITY_SETTINGS = {
  disabledAgents: [],
  hiddenModels: {},
  crossagentPausedProviders: [],
  crossagentHiddenModels: {},
};

function selectionRunsOn(
  selection: CrewMemberSelection,
  providers: CrewHelperOptions["providers"],
): boolean {
  return providers.some(
    (provider) =>
      provider.kind === selection.agentKind &&
      (!selection.runtimeVariant || provider.runtimeVariant === selection.runtimeVariant) &&
      provider.capabilities.models.some((model) => model.id === selection.model),
  );
}

/**
 * Labels of the crew roles that cannot run on a move target: neither the role's
 * own selection nor any of its fallbacks names a provider the target offers
 * crew helpers on, with the selected model. The providers come from the same
 * roster the crew pickers build, so a helper on a provider that is not a chat
 * agent still counts. `agents` is every status the target reports. The roles
 * stay in the carried crew; the dialog only warns, and the move is never blocked.
 */
export function unavailableCrewRoles(
  binding: ThreadCrewBinding,
  agents: readonly AgentStatus[],
): string[] {
  const { providers } = buildCrewHelperOptions({
    statuses: agents,
    settings: NO_VISIBILITY_SETTINGS,
  });
  return binding.roles
    .filter(
      (role) =>
        ![role.selection, ...(role.fallbacks ?? [])].some((selection) =>
          selectionRunsOn(selection, providers),
        ),
    )
    .map((role) => role.label);
}
