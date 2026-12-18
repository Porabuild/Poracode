import { parseMachineKey } from "@/shared/machines";
import { useHostAgentStatusPools } from "@/renderer/hooks/useHostAgentStatuses";
import { useEffect, useState } from "react";
import {
  filterCrossagentCapabilities,
  isCrossagentProviderEnabled,
  presentedCrossagentCapabilities,
} from "@/shared/crossagentVisibility";
import { withModelVisible } from "@/shared/agentSelection";
import type { AgentCapability, AgentStatus } from "@/shared/contracts";
import { pickCheaperHelperModel, type HelperModelLead } from "@/shared/modelTier";
import type {
  CrossagentExecution,
  CrossagentRoutingSnapshotEntry,
  CrossagentRoutingState,
} from "@/shared/crossagentRanking";
import type { SharedSettings } from "@/shared/settings";
import { readBridge, isRemoteSession } from "@/renderer/bridge";
import { useAgentStatusesStore } from "@/renderer/state/agentStatusesStore";
import { useHostSetting } from "@/renderer/state/pairedHostSettings";
import { crewModelLabelOf } from "./crewComposerModel";
import { initialCrewMemberSelection } from "./crewMemberSelection";
import { projectProviderComposerCapabilities } from "@/renderer/components/providers/modelConfig";
import {
  statusToMenuProvider,
  type ProviderModelMenuProvider,
} from "@/renderer/components/common/ProviderModelMenu/parts/buildItems";
import type { CrewMemberSelection } from "@/shared/crew";
import type { ProviderModelSelectionIntent } from "@/renderer/components/common/ProviderModelMenu/parts/types";

function crewRuntimeProviders(
  status: AgentStatus,
  settings: HelperVisibilitySettings,
  unfiltered = false,
): ProviderModelMenuProvider[] {
  return Object.entries(status.runtimeVariants ?? {}).flatMap(([runtimeVariant, variant]) => {
    if (
      variant.presentationMode !== "gui" ||
      !variant.installed ||
      variant.authState !== "authenticated"
    )
      return [];
    const projected = projectProviderComposerCapabilities(status.kind, variant.capabilities);
    const capabilities = unfiltered
      ? projected
      : filterCrossagentCapabilities(status.kind, "structured", projected, settings);
    return capabilities.models.length
      ? [
          {
            ...statusToMenuProvider(status),
            presentationMode: "gui" as const,
            runtimeVariant,
            groupedRuntimeLabel: runtimeVariant.toUpperCase(),
            capabilities,
          },
        ]
      : [];
  });
}

type HelperVisibilitySettings = Pick<
  SharedSettings,
  "disabledAgents" | "hiddenModels" | "crossagentPausedProviders" | "crossagentHiddenModels"
>;

const EMPTY_CROSSAGENT_ROUTING: CrossagentRoutingState = { ranked: [], providers: [] };

/** Helpers are spawned through structured runtimes when the provider exposes one. */
function helperExecutionForCapabilities(capabilities: AgentCapability): CrossagentExecution {
  return (capabilities.presentationModes ?? [capabilities.presentationMode]).includes("gui")
    ? "structured"
    : "one-shot";
}

export interface CrewHelperOptions {
  providers: ProviderModelMenuProvider[];
  ranked: readonly CrossagentRoutingSnapshotEntry[];
  modelLabelOf: (selection: CrewMemberSelection) => string;
  providersFor?: (selection: CrewMemberSelection) => ProviderModelMenuProvider[];
  selectionFor: (
    agentKind: string,
    model: string,
    selectionIntent?: ProviderModelSelectionIntent,
    runtimeVariant?: string,
  ) => CrewMemberSelection | undefined;
  /**
   * A new helper's model: the cheapest tier available, never the lead's exact
   * model, preferring the lead's own provider within a tier.
   */
  defaultSelectionFor: (lead: HelperModelLead) => CrewMemberSelection | undefined;
}

export function buildCrewHelperOptions(input: {
  statuses: readonly AgentStatus[];
  labelStatuses?: readonly AgentStatus[];
  settings: HelperVisibilitySettings;
  routing?: CrossagentRoutingState;
}): CrewHelperOptions {
  const statusByKind = new Map(input.statuses.map((status) => [status.kind, status]));
  const localRouting = input.routing;
  const providers: ProviderModelMenuProvider[] = [];
  const unfilteredSources = new Map<string, ProviderModelMenuProvider>();
  const sourceKey = (kind: string, runtimeVariant?: string) => `${kind}\0${runtimeVariant ?? ""}`;
  const rememberUnfiltered = (provider: ProviderModelMenuProvider) => {
    unfilteredSources.set(sourceKey(provider.kind, provider.runtimeVariant), provider);
  };

  if (localRouting) {
    const rankedModelsByKind = new Map<string, Set<string>>();
    for (const entry of localRouting.ranked) {
      const models = rankedModelsByKind.get(entry.provider) ?? new Set<string>();
      models.add(entry.model.id);
      rankedModelsByKind.set(entry.provider, models);
    }
    for (const entry of localRouting.providers) {
      const status = statusByKind.get(entry.kind);
      if (
        !status ||
        !status.installed ||
        (!status.runtimeVariants && status.authState !== "authenticated") ||
        !isCrossagentProviderEnabled(entry.kind, input.settings)
      ) {
        continue;
      }
      const execution: CrossagentExecution = entry.execution;
      if (execution === "structured" && status.runtimeVariants) {
        for (const candidate of crewRuntimeProviders(status, input.settings, true)) {
          rememberUnfiltered(candidate);
        }
        providers.push(...crewRuntimeProviders(status, input.settings));
        continue;
      }
      const presented = presentedCrossagentCapabilities(execution, status.capabilities);
      const projected = projectProviderComposerCapabilities(entry.kind, presented);
      const rankedModelIds = rankedModelsByKind.get(entry.kind);
      const unfilteredModels = projected.models.filter((model) => rankedModelIds?.has(model.id));
      const baseProvider = statusToMenuProvider(status);
      if (unfilteredModels.length > 0) {
        rememberUnfiltered({
          ...baseProvider,
          capabilities: { ...projected, models: unfilteredModels },
          ...(execution === "structured" ? { presentationMode: "gui" as const } : {}),
        });
      }
      const filtered = filterCrossagentCapabilities(
        entry.kind,
        execution,
        projected,
        input.settings,
      );
      const models = filtered.models.filter((model) => rankedModelIds?.has(model.id));
      if (models.length === 0) continue;
      providers.push({
        ...baseProvider,
        capabilities: { ...filtered, models },
        ...(execution === "structured" ? { presentationMode: "gui" as const } : {}),
      });
    }
  } else {
    for (const status of input.statuses) {
      if (
        !status.installed ||
        (!status.runtimeVariants && status.authState !== "authenticated") ||
        !isCrossagentProviderEnabled(status.kind, input.settings)
      ) {
        continue;
      }
      // Without routing metadata the roster still has to show the lane helpers
      // actually spawn in. In particular dual-presentation providers expose a
      // different model catalog on their structured runtime than on the CLI
      // surface (`Nemotron` versus encoded `Ultrafast` ids for Devin).
      const execution = helperExecutionForCapabilities(status.capabilities);
      if (execution === "structured" && status.runtimeVariants) {
        for (const candidate of crewRuntimeProviders(status, input.settings, true)) {
          rememberUnfiltered(candidate);
        }
        providers.push(...crewRuntimeProviders(status, input.settings));
        continue;
      }
      const presented = presentedCrossagentCapabilities(execution, status.capabilities);
      const projected = projectProviderComposerCapabilities(status.kind, presented);
      const baseProvider = statusToMenuProvider(status);
      if (projected.models.length > 0) {
        rememberUnfiltered({
          ...baseProvider,
          capabilities: projected,
          ...(execution === "structured" ? { presentationMode: "gui" as const } : {}),
        });
      }
      const filtered = filterCrossagentCapabilities(
        status.kind,
        execution,
        projected,
        input.settings,
      );
      if (filtered.models.length === 0) continue;
      providers.push({
        ...baseProvider,
        capabilities: filtered,
        ...(execution === "structured" ? { presentationMode: "gui" as const } : {}),
      });
    }
  }

  const providersFor = (selection: CrewMemberSelection): ProviderModelMenuProvider[] => {
    const source = unfilteredSources.get(sourceKey(selection.agentKind, selection.runtimeVariant));
    if (!source) return providers;
    const matched = providers.some(
      (provider) =>
        provider.kind === selection.agentKind &&
        (!selection.runtimeVariant || provider.runtimeVariant === selection.runtimeVariant),
    );
    if (!matched) {
      const restored = withModelVisible(
        { ...source.capabilities, models: [] },
        source.capabilities,
        selection.model,
      );
      return restored.models.length > 0
        ? [...providers, { ...source, capabilities: restored }]
        : providers;
    }
    return providers.map((provider) =>
      provider.kind === selection.agentKind &&
      (!selection.runtimeVariant || provider.runtimeVariant === selection.runtimeVariant)
        ? {
            ...provider,
            capabilities: withModelVisible(
              provider.capabilities,
              source.capabilities,
              selection.model,
            ),
          }
        : provider,
    );
  };

  const ranked = (localRouting?.ranked ?? []).filter((entry) =>
    providers.some(
      (provider) =>
        provider.kind === entry.provider &&
        provider.capabilities.models.some((model) => model.id === entry.model.id),
    ),
  );

  const selectionFor = (
    agentKind: string,
    model: string,
    selectionIntent: ProviderModelSelectionIntent = "exact",
    runtimeVariant?: string,
  ): CrewMemberSelection | undefined => {
    const provider = providers.find(
      (candidate) =>
        candidate.kind === agentKind &&
        (!runtimeVariant || candidate.runtimeVariant === runtimeVariant),
    );
    if (!provider) return undefined;
    const selection = initialCrewMemberSelection(
      provider.capabilities,
      agentKind,
      model,
      selectionIntent,
    );
    return (
      selection && {
        ...selection,
        ...(provider.runtimeVariant ? { runtimeVariant: provider.runtimeVariant } : {}),
      }
    );
  };
  const modelLabelOf = (selection: CrewMemberSelection) =>
    crewModelLabelOf(input.labelStatuses ?? input.statuses, selection);
  const defaultSelectionFor = (lead: HelperModelLead): CrewMemberSelection | undefined => {
    const preferRanked = localRouting !== undefined;
    const candidates: Array<{
      agentKind: string;
      model: string;
      label: string;
      runtimeVariant?: string | undefined;
    }> =
      preferRanked && ranked.length > 0
        ? ranked.map((entry) => ({
            agentKind: entry.provider,
            model: entry.model.id,
            label: entry.model.label,
          }))
        : providers.flatMap((provider) =>
            provider.capabilities.models.map((model) => ({
              agentKind: provider.kind,
              model: model.id,
              label: model.label,
              runtimeVariant: provider.runtimeVariant,
            })),
          );
    const pick = pickCheaperHelperModel(candidates, lead);
    return pick
      ? selectionFor(pick.agentKind, pick.model, undefined, pick.runtimeVariant)
      : undefined;
  };

  return { providers, providersFor, ranked, modelLabelOf, selectionFor, defaultSelectionFor };
}

// Keep temporary serialized comparisons outside React Compiler's memo cache.
function sameRoutingInputs(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.every(
    (value, index) =>
      value === right[index] || JSON.stringify(value) === JSON.stringify(right[index]),
  );
}

export function useCrewHelperOptions(machineKey?: string): CrewHelperOptions {
  const nativeStatuses = useAgentStatusesStore((state) => state.agentStatuses);
  const wslStatuses = useAgentStatusesStore((state) => state.wslAgentStatuses);
  const machine = machineKey ? parseMachineKey(machineKey) : undefined;
  const host = machine?.host === "remote" ? machine.desktopId : undefined;
  const distro = machine?.env.kind === "wsl" ? machine.env.distro : undefined;
  const pools = useHostAgentStatusPools(host);
  const statuses = distro
    ? pools.wsl.filter((status) => status.envDistro === distro)
    : host
      ? pools.windows
      : nativeStatuses;
  const disabledAgents = useHostSetting(host, "disabledAgents");
  const hiddenModels = useHostSetting(host, "hiddenModels");
  const crossagentPausedProviders = useHostSetting(host, "crossagentPausedProviders");
  const crossagentHiddenModels = useHostSetting(host, "crossagentHiddenModels");
  const remote = isRemoteSession() || host !== undefined || distro !== undefined;
  const routingInputs = [
    nativeStatuses,
    wslStatuses,
    disabledAgents,
    hiddenModels,
    crossagentPausedProviders,
    crossagentHiddenModels,
  ];
  const [routingSnapshot, setRoutingSnapshot] = useState({ inputs: routingInputs, key: 0 });
  let routingRefreshKey = routingSnapshot.key;
  if (routingInputs.some((value, index) => value !== routingSnapshot.inputs[index])) {
    if (!sameRoutingInputs(routingInputs, routingSnapshot.inputs)) routingRefreshKey += 1;
    setRoutingSnapshot({ inputs: routingInputs, key: routingRefreshKey });
  }
  const [routingResult, setRoutingResult] = useState<{
    key: number;
    routing: CrossagentRoutingState | null;
  }>();
  useEffect(() => {
    if (remote) return;
    let active = true;
    const requestKey = routingRefreshKey;
    void Promise.resolve()
      .then(() => readBridge().getCrossagentRouting())
      .then((result) => {
        if (active) setRoutingResult({ key: requestKey, routing: result });
      })
      .catch(() => {
        if (active) setRoutingResult({ key: requestKey, routing: null });
      });
    return () => {
      active = false;
    };
  }, [remote, routingRefreshKey]);
  const routing = remote
    ? undefined
    : routingResult?.key === routingRefreshKey
      ? (routingResult.routing ?? EMPTY_CROSSAGENT_ROUTING)
      : EMPTY_CROSSAGENT_ROUTING;
  return buildCrewHelperOptions({
    statuses,
    labelStatuses: machine ? statuses : [...statuses, ...wslStatuses],
    settings: { disabledAgents, hiddenModels, crossagentPausedProviders, crossagentHiddenModels },
    ...(!remote && routing ? { routing } : {}),
  });
}
