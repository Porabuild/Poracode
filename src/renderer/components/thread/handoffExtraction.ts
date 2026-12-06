import type { AgentStatus, Thread, ThreadPresentationMode } from "@/shared/contracts";
import { filterHiddenModels } from "@/shared/agentSelection";
import { modelVisibilityKey } from "@/renderer/components/common/ProviderModelMenu/parts/providerIdentity";
import { agentWithCapabilities } from "./threadDraftViewHelpers";

/** The model and effort the outgoing provider runs a context extraction with. */
export interface HandoffExtractSelection {
  model: string;
  effort: string;
}

/**
 * The model and effort for the extraction run a handoff may need: the source
 * thread's own model when it is still selectable, otherwise the first visible
 * one, with the thread's effort kept only when that model still offers it.
 * Shared by the continue dialog and the crew lead handoff confirm, so both ask
 * the outgoing provider the same way.
 */
export function resolveHandoffExtractSelection(input: {
  thread: Pick<Thread, "agentKind" | "config" | "sessionRef">;
  /** The outgoing provider's status; `undefined` once it is no longer installed. */
  sourceAgent: AgentStatus | undefined;
  sourcePresentationMode: ThreadPresentationMode;
  hiddenModelsByAgent: Readonly<Record<string, readonly string[] | undefined>>;
}): HandoffExtractSelection {
  const { thread, sourceAgent, sourcePresentationMode } = input;
  const sourceRuntimeStatus = sourceAgent
    ? agentWithCapabilities(
        sourceAgent,
        sourcePresentationMode,
        thread.config.runtimeVariant,
        thread.sessionRef,
      )
    : undefined;
  const hiddenModelIds =
    input.hiddenModelsByAgent[modelVisibilityKey(thread.agentKind, sourcePresentationMode)];
  const capabilities = sourceRuntimeStatus
    ? filterHiddenModels(sourceRuntimeStatus.capabilities, hiddenModelIds)
    : undefined;
  const model = thread.config.model || capabilities?.models[0]?.id || "";
  const requestedEffort = thread.config.effort ?? "";
  const efforts = capabilities?.modelEfforts?.[model] ?? capabilities?.efforts ?? [];
  const effort = efforts.includes(requestedEffort)
    ? requestedEffort
    : capabilities?.defaultEffort && efforts.includes(capabilities.defaultEffort)
      ? capabilities.defaultEffort
      : (efforts[0] ?? "");
  return { model, effort };
}
