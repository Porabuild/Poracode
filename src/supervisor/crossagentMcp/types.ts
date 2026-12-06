import type {
  AgentKind,
  AgentCapability,
  McpToolAnnotations,
  ProjectLocation,
  RuntimeEvent,
  ThreadConfig,
  ResolvedMcpServer,
} from "@/shared/contracts";
import { resolveUnrestrictedPermissionConfig } from "@/shared/agents/unrestrictedPermissions";
import type {
  CrossagentExecution,
  CrossagentRankingCandidate,
  CrossagentRankSource,
} from "@/shared/crossagentRanking";
import type { McpThreadIdentity } from "@/shared/browserMcpThread";
import type { CompactResult } from "./compactResult";
import type { CrossagentRoutingOverride } from "@/shared/settings";
import type { HostDiagnosticsSnapshot } from "@/shared/lsp";
import type { DispatchProvenance, SubagentDispatchTrace } from "./dispatchTrace";
import type { ModelTier } from "@/shared/modelTier";

/** Terminal states a subagent run can settle into. */
export type SubagentRunStatus = "running" | "completed" | "failed" | "cancelled";

/** A model choice offered to the calling agent for a spawnable agent. */
export interface SpawnableAgentModel {
  value: string;
  label: string;
  tier?: ModelTier;
  reasoning: {
    values: string[];
    default?: string;
  };
  fast?: {
    available: boolean;
    disabledReason?: string;
  };
}

/**
 * How a spawnable agent executes as a child:
 * - `structured`: a full provider structured (GUI) runtime session — supports
 *   incremental tool calls, permission forwarding, live steering.
 * - `one-shot`: a single non-interactive CLI invocation (bypass-permissions);
 *   streams stdout as its output and settles when the process exits. No
 *   interactive approval channel.
 */
/**
 * Single source of truth for which lane an adapter runs as a subagent child:
 * `structured` if it has a GUI runtime, else `one-shot` if it can build a
 * bypass-permissions CLI invocation, else `undefined` (not spawnable). Uses a
 * structural param so it stays free of an `AgentAdapter` import (no cycles).
 */
export function resolveSubagentExecution(adapter: {
  createStructuredSession?: unknown;
  buildSubagentOneShotCommand?: unknown;
  subagentExecutionPreference?: CrossagentExecution;
}): CrossagentExecution | undefined {
  if (adapter.subagentExecutionPreference === "one-shot" && adapter.buildSubagentOneShotCommand) {
    return "one-shot";
  }
  if (adapter.subagentExecutionPreference === "structured" && adapter.createStructuredSession) {
    return "structured";
  }
  if (adapter.createStructuredSession) return "structured";
  if (adapter.buildSubagentOneShotCommand) return "one-shot";
  return undefined;
}

/**
 * Build an unrestricted child config using the target provider's strongest
 * advertised policy, falling back to its declared bypass posture when the
 * probe exposes no choices. Subagents must not inherit a potentially
 * incompatible or supervised parent policy. Browser, Computer Use, and Chrome
 * MCP choices are inherited; Crossagents MCP is deliberately excluded to prevent
 * recursive Crossagents runs. Native delegation tools may still be available.
 * One-shot-only providers already enforce the
 * permission rule in `buildSubagentOneShotCommand`.
 */
export function buildUnrestrictedChildConfig(
  child: {
    model: string;
    runtimeVariant?: string;
    effort?: string;
    fast?: boolean;
    contextSize?: string;
  },
  targetCapabilities: Pick<
    AgentCapability,
    "approvalPolicies" | "sandboxModes" | "bypassPermissions"
  >,
  parentConfig?: ThreadConfig,
): ThreadConfig {
  return {
    model: child.model,
    ...(child.runtimeVariant ? { runtimeVariant: child.runtimeVariant } : {}),
    ...(child.effort ? { effort: child.effort } : {}),
    ...(typeof child.fast === "boolean" ? { fast: child.fast } : {}),
    ...(child.contextSize ? { contextSize: child.contextSize } : {}),
    ...resolveUnrestrictedPermissionConfig(targetCapabilities),
    ...(parentConfig?.browserMcp === true ? { browserMcp: true } : {}),
    ...(parentConfig?.computerUse === true ? { computerUse: true } : {}),
    ...(parentConfig?.chromeMcp === true ? { chromeMcp: true } : {}),
    ...(parentConfig?.executionEnvironment
      ? { executionEnvironment: parentConfig.executionEnvironment }
      : {}),
  };
}

export function spawnableRuntime(agent: SpawnableAgent, variant: string | undefined) {
  if (!variant) return agent;
  return agent.runtimeVariants && Object.hasOwn(agent.runtimeVariants, variant)
    ? agent.runtimeVariants[variant]
    : undefined;
}

/** Composer-shaped choices for a connected provider the caller can spawn. */
export interface SpawnableAgent {
  provider: { value: string; label: string };
  models: SpawnableAgentModel[];
  reasoningOptions: Array<{ value: string; label: string }>;
  defaultModel: string;
  defaultRuntimeVariant?: string;
  runtimeVariants?: Record<
    string,
    Pick<SpawnableAgent, "models" | "defaultModel" | "reasoningOptions">
  >;
  permissions: {
    options: Array<{ value: "full-access"; label: string }>;
    default: "full-access";
  };
  execution: CrossagentExecution;
  preference?: {
    rank: number;
    source: CrossagentRankSource;
    usageCount: number;
    model: string;
    reasoning?: string;
    fast: boolean;
    matchedTags?: string[];
    learnedTags?: Array<{ tag: string; count: number }>;
    override?: CrossagentRoutingOverride;
  };
}

/** Adapt a spawnable agent to the ranking layer's candidate shape. */
export function rankingCandidateOf(
  agent: Omit<SpawnableAgent, "preference">,
): CrossagentRankingCandidate {
  const rankingModels = (models: SpawnableAgentModel[]) =>
    models.map((model) => ({
      id: model.value,
      efforts: model.reasoning.values,
      ...(model.reasoning.default ? { defaultEffort: model.reasoning.default } : {}),
      fastAvailable: model.fast?.available === true,
    }));
  return {
    provider: agent.provider.value,
    defaultModel: agent.defaultModel,
    models: rankingModels(agent.models),
    ...(agent.runtimeVariants
      ? {
          runtimeVariants: Object.fromEntries(
            Object.entries(agent.runtimeVariants).map(([id, choice]) => [
              id,
              { defaultModel: choice.defaultModel, models: rankingModels(choice.models) },
            ]),
          ),
        }
      : {}),
  };
}

/** Compact first-stage provider discovery returned by `list_agents`. */
export interface SpawnableAgentSummary {
  id: string;
  label: string;
  execution: CrossagentExecution;
  defaultModel: string;
  modelCount: number;
  defaultRuntimeVariant?: string;
  runtimeVariants?: string[];
  rank: number;
  preferenceSource: CrossagentRankSource;
  usageCount: number;
  preferredModel: string;
  preferredReasoning?: string;
  preferredFast: boolean;
  matchedTags: string[];
  learnedTags: Array<{ tag: string; count: number }>;
}

/** Provider/model selection for one subagent attempt. */
export interface SpawnAgentSelection {
  agent: string;
  runtimeVariant?: string;
  model?: string;
  effort?: string;
  fast?: boolean;
  /** Context length id; applied only when the provider offers it for the model. */
  contextSize?: string;
}

export interface ExplicitSpawnAgentSelection {
  selection: SpawnAgentSelection;
  tags: string[];
  explicitFields: {
    provider: boolean;
    model: boolean;
    effort: boolean;
    fast: boolean;
  };
}

/**
 * Immutable snapshot of one configured crew option, captured before
 * availability filtering. Internal and memory-only; never persisted or sent on
 * the wire. `contextSize` is the configured value, not the capability-filtered
 * effective value.
 */
export interface CrewRoleOptionSnapshot {
  provider: string;
  runtimeVariant?: string;
  model: string;
  contextSize?: string;
  effort?: string;
  fast?: boolean;
}

/** Arguments accepted by `spawn_agent` / `run_agent`. */
export interface SpawnAgentRequest extends SpawnAgentSelection {
  /** Internal selection provenance; never parsed from caller-supplied metadata. */
  dispatchProvenance?: DispatchProvenance;
  /** Trusted crew role metadata resolved from the parent thread binding. */
  crewRole?: {
    id: string;
    label: string;
    brief?: string;
    noEdits?: true;
    parallel: number;
    /**
     * The role's configured options at resolution time, before availability
     * filtering. Optional because internal callers and manually constructed
     * plans may omit metadata; these run plans are memory-only and do not
     * survive restart.
     */
    selection?: CrewRoleOptionSnapshot;
    fallbacks?: CrewRoleOptionSnapshot[];
    /**
     * Maps each `PreparedSubagentRun.attempts` entry to its index in the
     * configured selection/fallbacks snapshot. Captured before availability
     * filtering so duplicate identities keep their original occurrence.
     * Memory-only; the mapping is carried as `[winningIndex]` when planning a
     * continued single-attempt turn.
     */
    optionIndices?: number[];
  };
  prompt: string;
  /** Ask the worker to prepare a structured final report; reads omit narration by default. */
  resultMode?: "compact";
  name?: string;
  /**
   * Run without blocking the parent agent. Background runs remain tied to the
   * parent thread, survive ordinary turn completion, and are cancelled by an
   * explicit parent interrupt or when that thread closes.
   */
  background?: boolean;
  /** Ordered alternate selections tried after a failed attempt. */
  fallbacks?: SpawnAgentSelection[];
  /**
   * `startup` retries only before a turn was dispatched (safe default).
   * `any-failure` may repeat work that already changed files or external state.
   */
  retryMode?: "startup" | "any-failure";
}

/** One completed attempt in a retry/fallback chain. */
export interface SubagentAttemptResult {
  attempt: number;
  provider: string;
  model: string;
  status: Exclude<SubagentRunStatus, "running">;
  output: string;
  error?: string;
  may_have_side_effects?: boolean;
}

/** Options accepted by the wait/status read paths. */
export interface SubagentWaitOptions {
  /** Opt in to the sanitized dispatch-time plan and normalized attempt outcomes. */
  includeTrace?: boolean;
  /** Suppress running narration without consuming its cursor; fullOutput wins. */
  outputMode?: "quiet" | "progress";
  /** Return the entire accumulated transcript instead of the incremental tail. */
  fullOutput?: boolean;
  /** Return output produced after this caller-owned character offset. */
  afterOutputChars?: number;
  /** Internal foreground compatibility: return only the final attempt's complete output. */
  currentAttemptOnly?: boolean;
}

/** Result of `wait_for_agent` / `run_agent`. */
export interface SubagentWaitResult {
  /** Absent unless include_trace was requested. Retained with the run, not persisted. */
  trace?: SubagentDispatchTrace;
  status: SubagentRunStatus;
  /** Worker-authored claims, validated structurally but not independently verified. */
  result?: CompactResult;
  /** Missing/invalid reports remain explicit; callers can retrieve the transcript. */
  result_error?: string;
  /**
   * Assistant text after `afterOutputChars`, tail-clipped (tight while running,
   * generous once settled). `fullOutput` returns the entire accumulated
   * transcript instead.
   */
  output: string;
  /** Pending requests remain visible when running narration is suppressed. */
  pending_requests?: number;
  /** Next read cursor; quiet running reads preserve the requested offset. */
  total_output_chars?: number;
  error?: {
    message: string;
    may_have_side_effects: boolean;
  };
  /** Included only for runs configured with fallbacks. */
  attempts?: SubagentAttemptResult[];
}

/** Caller-scoped summary returned by `list_runs`. */
export interface SubagentRunSummary {
  run_id: string;
  name: string;
  status: SubagentRunStatus;
  background: boolean;
  attempt: number;
  attempt_count: number;
  can_steer: boolean;
  role?: string;
  /** Next turn receipt when a completed worker has already been resumed. */
  continued_by?: string;
}

/**
 * Host surface the run manager needs from the supervisor's thread session
 * manager. Kept minimal so the TSM only exposes thin hooks (no-god-files).
 */
export interface SubagentRunHost {
  /** Live diagnostics for the child's actual execution project, never inferred from its parent. */
  readHostDiagnostics?(
    location: ProjectLocation,
    signal: AbortSignal,
  ): Promise<HostDiagnosticsSnapshot | undefined>;
  /** Resolve a live parent thread's project and non-recursive MCP context. */
  getParentContext(
    threadId: string,
  ): { projectLocation: ProjectLocation; config: ThreadConfig } | undefined;
  /** Resolve the parent's non-recursive MCP access for a structured child. */
  resolveParentMcpAccess?(
    threadId: string,
    identity: McpThreadIdentity,
    targetAgentKind: AgentKind,
    projectLocation: ProjectLocation,
  ): Promise<{ mcpServers?: ResolvedMcpServer[] }>;
  /**
   * Live host agent settings for the target provider on the child's execution
   * location, so a provider that declares
   * {@link SubagentRunHost} keys launches with the user's current
   * configuration (never a launch-time snapshot). Structural param keeps this
   * module free of an `AgentAdapter` import.
   */
  resolveAgentSettings?(
    adapter: {
      kind: AgentKind;
      capabilities: {
        agentSettingsDefaults?: Record<string, boolean | string> | undefined;
      };
    },
    location?: ProjectLocation,
  ): Record<string, boolean | string>;
  /** Append a (re-tagged) runtime event into the parent thread's event stream. */
  appendRuntimeEvent(parentThreadId: string, event: RuntimeEvent): void;
}

/** MCP tool result content shape. */
export interface McpTextContent {
  type: "text";
  text: string;
}

export interface McpToolResult {
  content: McpTextContent[];
  isError?: boolean;
}

/** An MCP tool catalog entry (name + description + JSON input schema). */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}
