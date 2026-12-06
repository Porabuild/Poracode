import { normalizeProviderRuntimeSelection } from "@/shared/providerRuntimeSelection";
import { normalizeCrossagentTags } from "@/shared/crossagentRanking";
import { MAX_CONCURRENT_CHILDREN_PER_PARENT } from "./SubagentRunManager";
import { errorResult, runToolResult, parseOutputMode, parseWaitTimeoutMs } from "./toolResult";
import {
  parseSpawnRequest,
  parseSpawnRequests,
  parseResultMode,
  readRuntimeVariant,
} from "./toolRequests";
import { resolveCrewRoleSpawn } from "./crewRoles";
import type {
  McpToolResult,
  SpawnAgentRequest,
  SpawnableAgent,
  ExplicitSpawnAgentSelection,
  SpawnAgentSelection,
} from "./types";
import { spawnableRuntime } from "./types";
import type { SubagentToolContext } from "./toolRegistry";
import type { DispatchSelectionProvenance } from "./dispatchTrace";

interface ResolvedSelectionArgs {
  provenance?: DispatchSelectionProvenance;
  args: Record<string, unknown>;
  tags: string[];
  explicitFields: ExplicitSpawnAgentSelection["explicitFields"];
  inheritedFallbacks?: SpawnAgentSelection[];
  inheritedRetryMode?: "startup" | "any-failure";
}

export function resolveSelectionArgs(
  args: Record<string, unknown>,
  agents: readonly SpawnableAgent[],
): ResolvedSelectionArgs {
  const rawProvider =
    typeof args.provider === "string" && args.provider.length > 0 ? args.provider : undefined;
  const rawVariant = readRuntimeVariant(args.runtimeVariant);
  const normalized = normalizeProviderRuntimeSelection({
    agentKind: rawProvider ?? "",
    config: { runtimeVariant: rawVariant },
  });
  const requestedProvider = normalized.agentKind || undefined;
  const requestedVariant = normalized.config.runtimeVariant;
  const requestedModel =
    typeof args.model === "string" && args.model.length > 0 ? args.model : undefined;
  const requestedReasoning =
    typeof args.reasoning === "string" && args.reasoning.length > 0 ? args.reasoning : undefined;
  const requestedFast = typeof args.fast === "boolean" ? args.fast : undefined;
  const tags = normalizeCrossagentTags(args.tags);
  const explicitFields = {
    provider: requestedProvider !== undefined,
    model: requestedModel !== undefined,
    effort: requestedReasoning !== undefined,
    fast: requestedFast !== undefined,
  };
  const eligibleAgents = agents.flatMap((candidate) => {
    if (requestedProvider && candidate.provider.value !== requestedProvider) return [];
    const preference = candidate.preference;
    const runtimeVariant =
      requestedVariant ?? preference?.override?.runtimeVariant ?? candidate.defaultRuntimeVariant;
    const surface = spawnableRuntime(candidate, runtimeVariant);
    if (!surface) return [];
    const usePreference =
      runtimeVariant === (preference?.override?.runtimeVariant ?? candidate.defaultRuntimeVariant);
    const modelIds = requestedModel
      ? [requestedModel]
      : [
          ...new Set([
            ...(usePreference && preference?.model ? [preference.model] : []),
            surface.defaultModel,
            ...surface.models.map((model) => model.value),
          ]),
        ];
    const model = modelIds
      .map((modelId) => surface.models.find((option) => option.value === modelId))
      .find(
        (option) =>
          option !== undefined &&
          (!requestedReasoning || option.reasoning.values.includes(requestedReasoning)) &&
          (requestedFast !== true || option.fast?.available === true),
      );
    return model ? [{ agent: candidate, model, runtimeVariant, usePreference }] : [];
  });
  const selected = eligibleAgents[0];
  if (!selected) {
    if (requestedProvider) {
      throw new Error(
        `Provider or requested selection is not currently available: ${requestedProvider}`,
      );
    }
    throw new Error("No available Crossagents provider supports the requested selection");
  }
  const { agent, model: modelOption, runtimeVariant, usePreference } = selected;
  const provider = agent.provider.value;

  const preferred = agent.preference ?? {
    rank: 1,
    source: "built-in" as const,
    usageCount: 0,
    model: agent.defaultModel,
    fast: false,
    matchedTags: [],
    learnedTags: [],
  };
  const model = modelOption.value;
  const usePreferredDetails = usePreference && preferred.model === model;
  const reasoning =
    requestedReasoning ??
    (usePreferredDetails ? preferred.reasoning : undefined) ??
    modelOption.reasoning.default;
  const fast =
    requestedFast !== undefined ? requestedFast : usePreferredDetails ? preferred.fast : false;

  const override = agent.preference?.override;
  const primaryFromOverride =
    override !== undefined &&
    override.agentKind === provider &&
    (override.runtimeVariant ?? agent.defaultRuntimeVariant) === runtimeVariant &&
    (override.modelId === undefined || override.modelId === model) &&
    (override.effort === undefined || override.effort === reasoning) &&
    (override.fast === undefined || override.fast === fast);
  const inheritedFallbacks = primaryFromOverride
    ? override.fallbacks?.map((fallback) => ({
        agent: fallback.agentKind,
        ...(fallback.runtimeVariant ? { runtimeVariant: fallback.runtimeVariant } : {}),
        ...(fallback.modelId ? { model: fallback.modelId } : {}),
        ...(fallback.effort ? { effort: fallback.effort } : {}),
        ...(typeof fallback.fast === "boolean" ? { fast: fallback.fast } : {}),
      }))
    : undefined;
  const inheritedRetryMode = primaryFromOverride ? override.retryMode : undefined;

  return {
    provenance: {
      source:
        requestedVariant || Object.values(explicitFields).some(Boolean)
          ? "explicit"
          : preferred.source,
      rankSource: preferred.source,
      explicitFields,
      matchedTags: [...(preferred.matchedTags ?? [])],
      ...(primaryFromOverride ? { routeTags: [...override.tags] } : {}),
    },
    explicitFields,
    tags,
    args: {
      ...args,
      provider,
      ...(runtimeVariant ? { runtimeVariant } : {}),
      model,
      ...(reasoning ? { reasoning } : {}),
      fast,
    },
    ...(inheritedFallbacks ? { inheritedFallbacks } : {}),
    ...(inheritedRetryMode ? { inheritedRetryMode } : {}),
  };
}

export async function spawnAgent(
  args: Record<string, unknown>,
  ctx: SubagentToolContext,
  signal?: AbortSignal,
): Promise<McpToolResult> {
  parseResultMode(args);
  const outputOptions = { outputMode: parseOutputMode(args) };
  const startedAt = Date.now();
  const timeoutMs = parseWaitTimeoutMs(args, ctx.maxWaitTimeoutMs);
  const remainingWaitMs = () => Math.max(0, timeoutMs - (Date.now() - startedAt));
  const background = args.background === true;
  const crew = ctx.getCrew?.();
  if (args.role !== undefined && (typeof args.role !== "string" || args.role.length === 0)) {
    return errorResult("role must be a non-empty crew role id");
  }
  const rosterCache = new Map<string, Promise<SpawnableAgent[]>>();
  const agentsFor = (selectionArgs: Record<string, unknown>) => {
    const selectionTags = normalizeCrossagentTags(selectionArgs.tags);
    const key = selectionTags.join("\0");
    const cached = rosterCache.get(key);
    if (cached) return cached;
    const pending = ctx.listSpawnableAgents(selectionTags);
    rosterCache.set(key, pending);
    return pending;
  };

  // The published schema is union-free for Cursor compatibility, so the
  // either/or contract is enforced here: a call carrying both shapes is
  // ambiguous and must fail instead of silently picking one branch.
  if (args.tasks !== undefined && args.prompt !== undefined) {
    return errorResult("Pass either prompt or tasks, not both.");
  }
  if (Array.isArray(args.tasks)) {
    const tasks = args.tasks;
    if (tasks.length > MAX_CONCURRENT_CHILDREN_PER_PARENT) {
      return errorResult(`tasks supports at most ${MAX_CONCURRENT_CHILDREN_PER_PARENT} entries`);
    }
    const batchSelection = {
      ...(args.result_mode !== undefined ? { result_mode: args.result_mode } : {}),
      ...(typeof args.provider === "string" ? { provider: args.provider } : {}),
      ...(typeof args.model === "string" ? { model: args.model } : {}),
      ...(args.runtimeVariant !== undefined ? { runtimeVariant: args.runtimeVariant } : {}),
      ...(typeof args.reasoning === "string" ? { reasoning: args.reasoning } : {}),
      ...(typeof args.fast === "boolean" ? { fast: args.fast } : {}),
      ...(typeof args.role === "string" ? { role: args.role } : {}),
      ...(args.user_requested !== undefined ? { user_requested: args.user_requested } : {}),
      ...(args.role !== undefined && args.fallbacks !== undefined
        ? { fallbacks: args.fallbacks }
        : {}),
      ...(typeof args.permissions === "string" ? { permissions: args.permissions } : {}),
    };
    const resolvedTasks: Array<
      (ResolvedSelectionArgs & { crewRole?: SpawnAgentRequest["crewRole"] }) | null
    > = await Promise.all(
      tasks.map(async (task) => {
        if (!task || typeof task !== "object" || Array.isArray(task)) {
          return null;
        }
        const { provider, model, reasoning, fast, permissions, ...taskProperties } = task as Record<
          string,
          unknown
        >;
        const taskArgs: Record<string, unknown> = {
          ...batchSelection,
          ...taskProperties,
          ...(typeof provider === "string" && provider.length > 0 ? { provider } : {}),
          ...(typeof model === "string" && model.length > 0 ? { model } : {}),
          ...(typeof reasoning === "string" && reasoning.length > 0 ? { reasoning } : {}),
          ...(typeof fast === "boolean" ? { fast } : {}),
          ...(typeof permissions === "string" ? { permissions } : {}),
        };
        const agents = await agentsFor(taskArgs);
        const roleSpawn = resolveCrewRoleSpawn(taskArgs, crew, agents);
        if (roleSpawn) {
          return {
            args: roleSpawn.args,
            tags: normalizeCrossagentTags(taskArgs.tags),
            explicitFields: {
              provider: false,
              model: false,
              effort: false,
              fast: false,
            },
            crewRole: roleSpawn.crewRole,
          };
        }
        return resolveSelectionArgs(taskArgs, agents);
      }),
    );
    signal?.throwIfAborted();
    const requests = parseSpawnRequests(
      {
        ...args,
        tasks: resolvedTasks.map((entry, index) => entry?.args ?? tasks[index]),
      },
      resolvedTasks.map((entry) => ({
        fallbacks: entry?.inheritedFallbacks,
        retryMode: entry?.inheritedRetryMode,
        ...(entry?.provenance ? { selectionProvenance: entry.provenance } : {}),
        ...(entry?.crewRole ? { crewRole: entry.crewRole } : {}),
      })),
    ).map((request) => {
      const { background: _taskBackground, ...rest } = request;
      return background ? { ...rest, background: true as const } : rest;
    });
    const runs = ctx.runManager.spawnMany(ctx.parentThreadId, requests);
    const explicitSelections = requests.flatMap((request, index) => {
      const explicitFields = resolvedTasks[index]?.explicitFields;
      const tags = resolvedTasks[index]?.tags ?? [];
      return explicitFields && Object.values(explicitFields).some(Boolean)
        ? [{ selection: request, explicitFields, tags }]
        : [];
    });
    if (explicitSelections.length > 0) ctx.recordExplicitSelections?.(explicitSelections);
    if (background) {
      return runToolResult({
        runs: runs.map(({ runId }) => ({
          run_id: runId,
          status: "running",
          output: "",
        })),
      });
    }
    return runToolResult({
      runs: await ctx.runManager.waitForMany(
        runs.map(({ runId }) => runId),
        remainingWaitMs(),
        ctx.parentThreadId,
        { ...outputOptions, fullOutput: args.full_output === true, currentAttemptOnly: true },
      ),
    });
  }

  if (args.role !== undefined || crew?.policy === "crew-only") {
    const roster = args.role !== undefined && crew ? await agentsFor(args) : [];
    const roleSpawn = resolveCrewRoleSpawn(args, crew, roster);
    if (roleSpawn) {
      const request = parseSpawnRequest(
        roleSpawn.args,
        undefined,
        undefined,
        undefined,
        roleSpawn.crewRole,
      );
      // A role reuses its helper's session unless the lead asks for a fresh one.
      signal?.throwIfAborted();
      const continued =
        args.fresh_session === true
          ? undefined
          : await ctx.runManager.continueRole(ctx.parentThreadId, request, background);
      // Stop during the follow-up join leaves no live attempt; never open a
      // fresh one for the stopped turn.
      signal?.throwIfAborted();
      const { runId } = continued ?? ctx.runManager.spawn(ctx.parentThreadId, request);
      const continuedFrom = continued ? { continued_from: continued.continuedFrom } : {};
      if (background) {
        return runToolResult({ run_id: runId, status: "running", output: "", ...continuedFrom });
      }
      const result = await ctx.runManager.waitFor(runId, remainingWaitMs(), ctx.parentThreadId, {
        ...outputOptions,
        fullOutput: args.full_output === true,
        currentAttemptOnly: true,
      });
      return runToolResult({ run_id: runId, ...continuedFrom, ...result });
    }
  }

  const resolved = resolveSelectionArgs(args, await agentsFor(args));
  signal?.throwIfAborted();
  const request = parseSpawnRequest(
    resolved.args,
    resolved.inheritedFallbacks,
    resolved.inheritedRetryMode,
    resolved.provenance,
  );
  const { runId } = ctx.runManager.spawn(ctx.parentThreadId, request);
  if (Object.values(resolved.explicitFields).some(Boolean)) {
    ctx.recordExplicitSelections?.([
      { selection: request, explicitFields: resolved.explicitFields, tags: resolved.tags },
    ]);
  }
  if (background) {
    return runToolResult({ run_id: runId, status: "running", output: "" });
  }
  const result = await ctx.runManager.waitFor(runId, remainingWaitMs(), ctx.parentThreadId, {
    ...outputOptions,
    fullOutput: args.full_output === true,
    currentAttemptOnly: true,
  });
  return runToolResult({ run_id: runId, ...result });
}
