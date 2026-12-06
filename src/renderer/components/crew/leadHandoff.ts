import type {
  AgentStatus,
  ProjectLocation,
  Thread,
  ThreadConfig,
  ThreadPresentationMode,
} from "@/shared/contracts";
import { capabilitiesForPresentation } from "@/shared/agentSelection";
import { continuesInPlace } from "@/shared/continueProviderRanking";
import { canLeadCrew, type CrewMemberSelection, type ThreadCrewBinding } from "@/shared/crew";
import {
  resolveProviderHandoffStrategy,
  targetGuaranteesReadThreadTool,
} from "@/shared/providerHandoff";
import {
  buildTranscriptContext,
  handoffTranscriptBudget,
} from "@/renderer/actions/handoffTranscript";
import type { ProviderHandoffContext } from "@/renderer/actions/providerHandoff";
import type { ProviderModelMenuProvider } from "@/renderer/components/common/ProviderModelMenu/parts/buildItems";
import { composerMcpConfig } from "@/renderer/components/composer/carryOverMcpConfig";
import { buildProviderModelMenuProviders } from "@/renderer/components/thread/buildModelPickerControls";
import {
  resolveDefaultConfig,
  visibleCapabilities,
  withoutLaunchSelection,
} from "@/renderer/components/thread/continueTargetConfig";
import {
  savedProviderTargetConfig,
  type ProviderTargetSelectionDeps,
} from "@/renderer/components/thread/providerTargetSelection";

/**
 * The providers a running thread's crew lead can be handed to: its own entry
 * first (built by the caller so the current model stays listed), then every
 * other installed agent that can lead a crew in chat. Built like the
 * continue-in-provider dialog's crew lead list.
 */
export function buildLeadHandoffProviders(input: {
  agents: readonly AgentStatus[];
  hiddenModelsByAgent: Readonly<Record<string, readonly string[] | undefined>>;
  current: ProviderModelMenuProvider;
}): ProviderModelMenuProvider[] {
  const others = buildProviderModelMenuProviders(
    input.agents.filter((agent) => agent.kind !== input.current.kind),
    {
      presentationMode: "gui",
      hiddenModelsByAgent: input.hiddenModelsByAgent,
      filterAgent: (agent) =>
        canLeadCrew(capabilitiesForPresentation(agent.capabilities, "gui"), "gui"),
    },
  );
  return [input.current, ...others];
}

/**
 * The thread config the crew lands on after its lead is handed to `selection`'s
 * provider: the target's saved defaults (permissions and the rest of the saved
 * posture) and the source thread's MCP servers, resolved against the surface
 * the pickers show (like the continue dialog's opening config), with the picked
 * model tuple on top and the crew binding carried over unchanged.
 */
export function buildLeadHandoffConfig(input: {
  agent: AgentStatus;
  selection: CrewMemberSelection;
  binding: ThreadCrewBinding;
  sourceConfig: ThreadConfig;
  deps: ProviderTargetSelectionDeps;
  projectLocation?: ProjectLocation | undefined;
}): ThreadConfig {
  const { agent, selection, binding, sourceConfig, deps } = input;
  const saved = savedProviderTargetConfig(agent, "gui", deps);
  const capabilities = visibleCapabilities(agent, "gui", deps.hiddenModelsByAgent);
  const picked = {
    model: selection.model,
    ...(selection.effort !== undefined ? { effort: selection.effort } : {}),
    ...(selection.fast !== undefined ? { fast: selection.fast } : {}),
    ...(selection.contextSize ? { contextSize: selection.contextSize } : {}),
  };
  const resolved = resolveDefaultConfig(
    capabilities,
    "gui",
    {
      // The picked tuple replaces the saved launch selection; the rest of the
      // saved posture still carries over.
      ...withoutLaunchSelection(saved),
      ...picked,
      ...composerMcpConfig(sourceConfig),
    },
    input.projectLocation,
  );
  return {
    ...resolved,
    ...picked,
    ...(selection.runtimeVariant ? { runtimeVariant: selection.runtimeVariant } : {}),
    crew: binding,
  };
}

/**
 * The context a lead handoff carries to the incoming provider, mirroring the
 * continue dialog's chat → chat path: the source thread to read when the target
 * can, otherwise the stored transcript as a context file. `undefined` when a
 * provider extraction run is needed (a stored session but no stored rows) or
 * the source is not a chat; the caller then has the outgoing provider extract
 * the history before it switches.
 */
export function resolveLeadHandoffContext(input: {
  thread: Thread;
  sourceLabel: string;
  sourcePresentationMode: ThreadPresentationMode;
  targetAgent: AgentStatus;
  targetConfig: ThreadConfig;
  /** Settings (or, for a paired host, its snapshot) leave `read_thread` callable. */
  readThreadToolEnabled: boolean;
  /** The source thread's last launch resolved `read_thread`. */
  threadMentionToolsAvailable: boolean;
}): ProviderHandoffContext | undefined {
  const { thread, sourcePresentationMode, targetConfig } = input;
  if (!continuesInPlace(sourcePresentationMode, "gui")) return undefined;
  const strategy = resolveProviderHandoffStrategy({
    sourcePresentationMode,
    targetPresentationMode: "gui",
    readThreadToolEnabled: input.readThreadToolEnabled,
    threadResolvedReadThreadTool: input.threadMentionToolsAvailable,
    targetReadThreadToolGuaranteed: targetGuaranteesReadThreadTool(
      capabilitiesForPresentation(input.targetAgent.capabilities, "gui"),
      "gui",
    ),
  });
  if (strategy === "thread-transcript") return { strategy: "thread-transcript" };
  const history = buildTranscriptContext(
    thread,
    input.sourceLabel,
    handoffTranscriptBudget(targetConfig.contextSize),
  );
  if (history) return { strategy: "context-file", extracted: history };
  if (!thread.sessionRef) return { strategy: "context-file", extracted: null };
  return undefined;
}
