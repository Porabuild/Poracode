import { normalizeProviderRuntimeSelection } from "@/shared/providerRuntimeSelection";
import { makeThreadTitle } from "@/shared/threadTitle";
import type { AgentCapability, AgentKind, ProjectLocation, ThreadConfig } from "@/shared/contracts";
import { capabilitiesForPresentation, validateAgentModelSelection } from "@/shared/agentSelection";
import type { CrossagentExecution } from "@/shared/crossagentRanking";
import { formatReasoningLabel } from "@/shared/modelLabels";
import type { AgentAdapter } from "@/supervisor/agents/base";
import { SubagentSpawnError } from "./errors";
import { buildUnrestrictedChildConfig, resolveSubagentExecution } from "./types";
import type { SpawnAgentRequest, SpawnAgentSelection } from "./types";
import { classifyModelTier } from "@/shared/modelTier";
import { compactResultPrompt } from "./compactResult";
import { snapshotDispatchTrace, type DispatchTraceSnapshot } from "./dispatchTrace";

export interface ResolvedSpawnAttempt {
  adapter: AgentAdapter;
  config: ThreadConfig;
  provider: string;
  model: string;
  label: string;
  /**
   * Lane resolved once at plan time. Re-deriving it per attempt could flip the
   * lane between validation and execution when an adapter's preference depends
   * on detection state (e.g. Antigravity's CLI-gated one-shot lane), picking a
   * different process than the validated model was chosen for.
   */
  execution: CrossagentExecution;
  /** Whether this presentation can reopen its provider session after disposal. */
  supportsResume?: boolean;
}

export interface PreparedSubagentRun {
  dispatchTrace?: DispatchTraceSnapshot;
  prompt: string;
  title?: string;
  crewRole?: NonNullable<SpawnAgentRequest["crewRole"]>;
  resultMode?: "compact";
  projectLocation: ProjectLocation;
  background: boolean;
  retryMode: "startup" | "any-failure";
  attempts: ResolvedSpawnAttempt[];
}

interface SpawnPlanDeps {
  adapters: Map<AgentKind, AgentAdapter>;
  /** `null` means user-disabled; `undefined` means no cached status is available. */
  getDefaultRuntimeVariant?: (kind: AgentKind) => string | null | undefined;
  getStatusCapabilities?: (
    kind: AgentKind,
    runtimeVariant?: string,
  ) => AgentCapability | null | undefined;
}

function ensureTerminalPeriod(value: string): string {
  return /[.!?]$/.test(value) ? value : `${value}.`;
}

function buildWorkerPrompt(
  prompt: string,
  crewRole: SpawnAgentRequest["crewRole"],
  modelId?: string,
): string {
  if (!crewRole) {
    return (
      "You are a delegated worker. Complete only the assigned scope, do not spawn nested agents, verify once with the narrowest relevant check, and return concise evidence (changed files or file:line findings, exact check commands/results, and any blockers)." +
      `\n\n${prompt}`
    );
  }
  const brief = crewRole.brief?.trim().replace(/\s+/g, " ");
  const normalizedBrief = brief ? ensureTerminalPeriod(brief) : "";
  const frontier = classifyModelTier(modelId ?? "", "") === "max-capability";
  return (
    `Delegated role: ${crewRole.label}.` +
    (normalizedBrief ? ` ${normalizedBrief}` : "") +
    (crewRole.noEdits
      ? " Read-only: do not edit repository files (running checks is fine; write temp logs/screenshots outside the repo); report facts with file:line evidence."
      : "") +
    " Do not spawn nested agents." +
    (frontier
      ? " Flag flaws in the task before proceeding."
      : " Follow the task as written; report blockers instead of expanding scope.") +
    (crewRole.noEdits ? "" : " Verify once at the end with the narrowest relevant check.") +
    " Do not commit, push, open PRs, or revert changes you did not make. Return a concise report with exact paths/lines, check commands and pass/fail results, and any blockers." +
    `\n\n${prompt}`
  );
}

/**
 * Validate and resolve a complete primary + fallback chain before any child is
 * started. Batch spawns use this to stay atomic when one task has a bad model.
 */
export function prepareSubagentRun(
  deps: SpawnPlanDeps,
  parent: { projectLocation: ProjectLocation; config: ThreadConfig },
  request: SpawnAgentRequest,
): PreparedSubagentRun {
  const prompt = request.prompt?.trim();
  if (!prompt) throw new SubagentSpawnError("prompt is required");

  const selections: SpawnAgentSelection[] = [request, ...(request.fallbacks ?? [])];
  const runName = request.name?.trim();
  const attempts = selections.map((selection, index) => {
    try {
      return resolveAttempt(deps, parent.config, selection, runName);
    } catch (err) {
      if (index === 0) throw err;
      const role = `fallbacks[${index - 1}]`;
      const message = err instanceof SubagentSpawnError ? err.message : String(err);
      throw new SubagentSpawnError(`${role}: ${message}`);
    }
  });

  const workerPrompt = buildWorkerPrompt(prompt, request.crewRole, request.model);
  return {
    dispatchTrace: snapshotDispatchTrace(request, attempts, request.retryMode ?? "startup"),
    prompt: request.resultMode === "compact" ? compactResultPrompt(workerPrompt) : workerPrompt,
    ...(request.crewRole
      ? { crewRole: request.crewRole, title: makeThreadTitle(runName || prompt) }
      : {}),
    ...(request.resultMode ? { resultMode: request.resultMode } : {}),
    projectLocation: parent.projectLocation,
    background: request.background === true,
    retryMode: request.retryMode ?? "startup",
    attempts,
  };
}

function resolveAttempt(
  deps: SpawnPlanDeps,
  parentConfig: ThreadConfig,
  selection: SpawnAgentSelection,
  runName: string | undefined,
): ResolvedSpawnAttempt {
  const normalized = normalizeProviderRuntimeSelection({
    agentKind: selection.agent,
    config: { runtimeVariant: selection.runtimeVariant },
    presentationMode: "gui" as const,
  });
  const provider = normalized.agentKind;

  const adapter = deps.adapters.get(provider as AgentKind);
  if (!adapter) throw new SubagentSpawnError(`Unknown provider: ${selection.agent}`);

  const execution = resolveSubagentExecution(adapter);
  if (!execution) {
    throw new SubagentSpawnError(`Provider ${selection.agent} cannot be spawned as a subagent`);
  }

  const runtimeVariant =
    normalized.config.runtimeVariant ??
    (execution === "structured" ? deps.getDefaultRuntimeVariant?.(adapter.kind) : undefined);
  if (runtimeVariant === null || (runtimeVariant && execution !== "structured")) {
    throw new SubagentSpawnError(`Provider ${provider} cannot spawn the requested runtime`);
  }
  const configuredCapabilities = deps.getStatusCapabilities?.(adapter.kind, runtimeVariant);
  if (runtimeVariant && !configuredCapabilities) {
    throw new SubagentSpawnError(`Runtime ${runtimeVariant} is unavailable for ${provider}`);
  }
  if (configuredCapabilities === null) {
    throw new SubagentSpawnError(`Provider ${selection.agent} is disabled in settings`);
  }
  const baseCapabilities = configuredCapabilities ?? adapter.capabilities;
  const capabilities =
    execution === "structured"
      ? capabilitiesForPresentation(baseCapabilities, "gui")
      : baseCapabilities;
  const model = selection.model ?? capabilities.models[0]?.id;
  if (!model) {
    throw new SubagentSpawnError(`Provider ${selection.agent} has no available models`);
  }

  const selectionError = validateAgentModelSelection(capabilities, {
    model,
    ...(selection.effort ? { reasoning: selection.effort } : {}),
    ...(selection.fast === true ? { fast: true } : {}),
  });
  if (selectionError) throw new SubagentSpawnError(selectionError);

  const modelLabel =
    capabilities.models.find((candidate) => candidate.id === model)?.label ?? model;
  const subProviderLabel = capabilities.subProviders?.find((candidate) => {
    const mappedId = capabilities.modelSubProvider?.[model];
    return (
      candidate.id === mappedId ||
      model.startsWith(`${candidate.id}/`) ||
      model.startsWith(`${candidate.id}:`)
    );
  })?.label;
  const normalizedSubProviderLabel = subProviderLabel?.trim().toLowerCase();
  const selectionLabel = [
    adapter.label,
    ...(subProviderLabel &&
    normalizedSubProviderLabel !== adapter.label.trim().toLowerCase() &&
    normalizedSubProviderLabel !== modelLabel.trim().toLowerCase()
      ? [subProviderLabel]
      : []),
    modelLabel,
    ...(selection.effort ? [formatReasoningLabel(selection.effort)] : []),
    ...(selection.fast === true ? ["Fast"] : []),
  ].join(" · ");

  return {
    adapter,
    provider,
    model,
    execution,
    supportsResume: execution === "structured" && capabilities.supportsResume === true,
    label: runName ? `${runName} — ${selectionLabel}` : selectionLabel,
    config: buildUnrestrictedChildConfig(
      {
        model,
        ...(runtimeVariant ? { runtimeVariant } : {}),
        ...(selection.effort ? { effort: selection.effort } : {}),
        ...(typeof selection.fast === "boolean" ? { fast: selection.fast } : {}),
        // A crew member's context length applies only where the provider offers it.
        ...(selection.contextSize &&
        capabilities.modelContextSizes?.[model]?.includes(selection.contextSize)
          ? { contextSize: selection.contextSize }
          : {}),
      },
      capabilities,
      parentConfig,
    ),
  };
}
