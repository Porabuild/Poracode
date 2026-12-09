/**
 * Lightweight ACP capability probe.
 *
 * Spawns an ACP-mode agent process, performs the protocol handshake +
 * `newSession()` to discover available models and modes, then kills
 * the process. Falls back gracefully on any failure.
 *
 * Provider-agnostic — any agent that supports `--acp` can use this.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { Readable, Writable } from "node:stream";
import {
  ndJsonStream,
  PROTOCOL_VERSION,
  type AuthMethod,
  type AuthMethodAgent,
  type InitializeResponse,
  type PromptResponse,
  type SessionNotification,
  type SessionMode,
} from "@agentclientprotocol/sdk/unstable";
import { connectAcpClient, type AcpClientConnection } from "./clientConnection";
import type {
  AgentEnvVarAuthMethod,
  AgentSlashCommand,
  AuthState,
  ThreadMode,
} from "@/shared/contracts";
import { canonicalizeEffortId, sortEffortsByCanonicalOrder } from "@/shared/effortOrder";
import { terminateChildProcessTree } from "@/shared/processTree";
import { ChildProcessLifetime } from "@/shared/childProcessLifetime";
import { assertAgentLaunchAllowed } from "@/supervisor/agentLaunchGuard";
import { projectModelConfigGroups } from "./modelConfigGroups";
import {
  findContextConfigOption,
  findFastConfigOption,
  flattenSelectOptionValues,
} from "./modelConfigOptions";
import {
  findThinkingToggleConfigOption,
  findThoughtLevelConfigOption,
  isThinkingToggleConfig,
  resolveThoughtLevelToggleValues,
} from "./thoughtLevel";
import { isAcpAuthRequiredError } from "./sessionErrors";
import { filterAcpStdoutNonJsonLines } from "./sessionStreamFilter";
import {
  readUnstableInitializeModels,
  readUnstableSessionModels,
  type UnstableModelInfo,
  type UnstableSessionModelState,
} from "./unstableModelCompat";

const authenticationOwnership = new AsyncLocalStorage<{
  signal: AbortSignal;
  onProcess: (process: ChildProcessLifetime) => void;
  active: boolean;
}>();

/** Include post-login ACP verification probes in the same process custody. */
export function withAcpAuthenticationOwnership<T>(
  control: { signal: AbortSignal; onProcess: (process: ChildProcessLifetime) => void },
  operation: () => Promise<T>,
): Promise<T> {
  const scope = { ...control, active: true };
  return authenticationOwnership.run(scope, async () => {
    try {
      return await operation();
    } finally {
      // Detached status refreshes after this operation use ordinary probe ownership.
      scope.active = false;
    }
  });
}

// ── Types ────────────────────────────────────────────────────────

export interface AcpProbeResult {
  // SDK 1.4 removed env_var from the spec; installed agents still use the
  // credential flow represented by Poracode's existing auth-method contract.
  authMethods?: Array<AuthMethod | (AgentEnvVarAuthMethod & AuthMethodAgent)>;
  authLogoutSupported?: boolean;
  sessionEstablished?: boolean;
  supportsResume?: boolean;
  /**
   * Operational auth signal derived from the ACP handshake — `"authenticated"`
   * when `newSession` succeeded, `"missing"` when the agent returned the
   * `auth_required` JSON-RPC error (code -32000). ACP does not guarantee that
   * session setup validates credentials, so callers with advertised auth
   * methods must not treat the success value as proof of authentication. Left
   * undefined when the probe couldn't decide (spawn / transport / non-auth
   * errors), so callers fall back to their own heuristics.
   */
  authState?: AuthState;
  models?: Array<{ id: string; label: string; description?: string; tooltipDescription?: string }>;
  modelMetadata?: Record<string, Record<string, unknown>>;
  /**
   * Section order + labels when the negotiated `model` menu arrives grouped
   * (standard `SessionConfigSelectGroup` shapes; see `modelConfigGroups.ts`).
   * Flat menus — everything an agent sends while grouped config options are
   * not negotiated — omit this and `modelSubProvider`.
   */
  subProviders?: Array<{ id: string; label: string }>;
  /** Advertised model id → its sub-provider section id (see `subProviders`). */
  modelSubProvider?: Record<string, string>;
  /**
   * Raw `_meta` collected during the probe handshake, merged across the
   * `initialize`, `authenticate`, and `newSession` responses (later sources
   * win on key conflicts). Provider-specific — Grok returns identity fields
   * (`email`, `auth_mode`, `subscription_tier`) on its `authenticate`
   * response. Adapters translate this into `AgentProviderMetadata`.
   */
  acpMeta?: Record<string, unknown>;
  efforts?: string[];
  defaultEffort?: string;
  modelEfforts?: Record<string, string[]>;
  /** Per-model default thought level, read while the sweep has that model active. */
  modelDefaultEfforts?: Record<string, string>;
  /** Models whose ACP thought-level selector is a thinking on/off toggle. */
  thinkingModels?: string[];
  /** Models that advertise a boolean fast / speed-quality model_config option. */
  fastModels?: string[];
  contextSizes?: Array<{ id: string; label: string }>;
  modelContextSizes?: Record<string, string[]>;
  modes?: ThreadMode[];
  approvalPolicies?: Array<{ id: string; label: string }>;
  slashCommands?: AgentSlashCommand[];
  /** Provider-owned result from an optional utility session (never inferred). */
  utilityResult?: unknown;
}

/** Thought levels a provider extractor reads from one model's advertised metadata. */
export interface AcpExtractedModelThoughtLevels {
  efforts: readonly string[];
  defaultEffort?: string;
}

/**
 * Provider-owned extraction of per-model thought levels from the metadata an
 * agent already advertises for a model (its select-option `_meta`, or the
 * unstable model-info `_meta` collected into `modelMetadata`). Returning
 * `undefined` leaves the model to the shared `setSessionConfigOption` sweep.
 * Returned effort ids are canonicalized, deduplicated, and sorted by the
 * shared ladder before recording; a default is kept only when it canonicalizes
 * to a member of that ladder.
 */
export type AcpModelThoughtLevelExtractor = (
  modelId: string,
  modelMeta: Record<string, unknown> | undefined,
) => AcpExtractedModelThoughtLevels | undefined;

/** The native command that owns the utility session, for cleanup after exit. */
export interface AcpUtilityCommand {
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}

/** One provider-neutral read-only session on the same ACP process. */
export interface AcpUtilitySessionContext {
  connection: AcpClientConnection;
  initialize: InitializeResponse;
  sessionId: string;
  slashCommands?: readonly AgentSlashCommand[];
  command: AcpUtilityCommand;
  /** Send one prompt on this exact session, bounded by the probe deadline. */
  prompt(text: string, timeoutMs?: number): Promise<PromptResponse>;
}

export interface AcpUtilityCleanupContext {
  sessionId: string;
  command: AcpUtilityCommand;
}

export interface AcpUtilitySession {
  /** Decided from InitializeResponse before session/new. */
  qualifies?(initialize: InitializeResponse): boolean;
  /** Observe same-session notifications while this utility runs. */
  onSessionUpdate?(notification: SessionNotification): void;
  /** Runs after newSession; probe returns without capability/model sweeps. */
  run(context: AcpUtilitySessionContext): Promise<unknown | undefined>;
  /** Runs after the provider process is retired, for provider-owned artifacts. */
  cleanupAfterProcess?(context: AcpUtilityCleanupContext): Promise<void>;
}

type AcpConfigOptionLike = {
  id?: string;
  category?: string | null;
  type?: string;
  currentValue?: string;
  options?: unknown;
};

type AcpConfigSelectOptionLike = {
  value?: string;
  name?: string;
  _meta?: unknown;
};

type AcpConfigSelectGroupLike = {
  options?: unknown;
};

type AcpAvailableCommandLike = {
  name?: string;
  description?: string | null;
  input?: {
    hint?: string | null;
  } | null;
};

const MODEL_THOUGHT_LEVEL_PROBE_TIMEOUT_MS = 300;
const MAX_MODEL_THOUGHT_LEVEL_PROBES = 40;
/**
 * Grace period for the agent to push `available_commands_update` after
 * `newSession` resolves. Some agents (qoder) deliver the initial command list
 * a few hundred ms after the response instead of before it.
 */
const INITIAL_SLASH_COMMANDS_TIMEOUT_MS = 2_000;

// ── Mode mapping ─────────────────────────────────────────────────

/**
 * Known ACP mode ID → Poracode mode + optional approval policy.
 *
 * This is the reverse of `resolveAcpMode()` in session.ts.
 */
/**
 * ACP mode ID → Poracode mode + optional approval policy ID.
 *
 * Labels come from the ACP `SessionMode.name` field, not hardcoded here.
 * They are normalized for display by `humanizeAcpModeName`.
 */
const MODE_MAP: Record<string, { mode: ThreadMode; approvalPolicyId?: string }> = {
  default: { mode: "agent", approvalPolicyId: "default" },
  autoEdit: { mode: "agent", approvalPolicyId: "auto_edit" },
  // Kimi's `auto` mode (auto-approve safe operations) and Qwen's `auto`
  // approval policy share the canonical `auto` policy id.
  auto: { mode: "agent", approvalPolicyId: "auto" },
  yolo: { mode: "agent", approvalPolicyId: "never" },
  plan: { mode: "plan" },
  agent: { mode: "agent" },
  autopilot: { mode: "agent", approvalPolicyId: "autopilot" },
};

export function normalizeAcpModeId(modeId: string): string {
  const base = modeId.includes("#") ? modeId.split("#").at(-1) : modeId.split("/").at(-1);
  return (base ?? modeId).trim();
}

/**
 * Normalize an ACP-provided mode label for display. Some agents (goose) return
 * the raw mode id as `SessionMode.name` (`smart_approve`), so swap underscores
 * for spaces and capitalize the first letter. Labels that already read as prose
 * pass through unchanged.
 */
export function humanizeAcpModeName(name: string): string {
  const spaced = name.replace(/_/g, " ").replace(/\s+/g, " ").trim();
  if (!spaced) return name.trim();
  return spaced[0]!.toUpperCase() + spaced.slice(1);
}

/**
 * Map ACP `SessionMode[]` to Poracode modes and approval policies.
 * Labels are taken from ACP's `SessionMode.name`, normalized for display.
 */
export function mapAcpModes(availableModes: SessionMode[]): {
  modes: ThreadMode[];
  approvalPolicies: Array<{ id: string; label: string }>;
} {
  const modes = new Set<ThreadMode>();
  const approvalPolicies: Array<{ id: string; label: string }> = [];

  for (const acpMode of availableModes) {
    const normalizedModeId = normalizeAcpModeId(acpMode.id);
    const mapped = MODE_MAP[normalizedModeId];
    if (!mapped) {
      modes.add("agent");
      approvalPolicies.push({ id: normalizedModeId, label: humanizeAcpModeName(acpMode.name) });
      continue;
    }
    modes.add(mapped.mode);
    if (mapped.approvalPolicyId) {
      approvalPolicies.push({
        id: mapped.approvalPolicyId,
        label: humanizeAcpModeName(acpMode.name),
      });
    }
  }

  return { modes: [...modes], approvalPolicies };
}

/**
 * Build a human-friendly label from a model ID when the ACP agent
 * returns `name` identical to `modelId`. Title-cases dash-separated segments.
 */
export function humanizeModelId(id: string): string {
  return id
    .split("-")
    .map((seg) => (seg.length <= 1 ? seg : seg[0]!.toUpperCase() + seg.slice(1)))
    .join(" ");
}

/**
 * Map the unstable ACP model list (pre-1.0 `ModelInfo[]`, see
 * `unstableModelCompat.ts`) to Poracode model options.
 *
 * If the agent returns `name` equal to `modelId`, we generate a
 * friendlier label from the ID.
 */
export function mapAcpModels(
  availableModels: UnstableModelInfo[],
  modelLabel: (id: string) => string = humanizeModelId,
): Array<{ id: string; label: string; description?: string }> {
  return availableModels.map((m) => {
    const description = m.description?.trim();
    return {
      id: m.modelId,
      label: m.name === m.modelId ? modelLabel(m.modelId) : m.name,
      ...(description ? { description } : {}),
    };
  });
}

/** Map the standard ACP model config option to Poracode model options. */
export function mapAcpConfigModels(
  configOptions: unknown,
  modelLabel: (id: string) => string = humanizeModelId,
): Array<{ id: string; label: string }> {
  const option = findSelectConfigOption(configOptions, "model");
  if (!option) return [];

  return flattenSelectOptions(option.options).flatMap((entry) => {
    const id = typeof entry.value === "string" ? entry.value.trim() : "";
    if (!id) return [];
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    return [{ id, label: name && name !== id ? name : modelLabel(id) }];
  });
}

function mapAcpModelMetadata(
  availableModels: UnstableModelInfo[],
): Record<string, Record<string, unknown>> {
  const metadata: Record<string, Record<string, unknown>> = {};
  for (const model of availableModels) {
    if (typeof model._meta === "object" && model._meta !== null) {
      metadata[model.modelId] = model._meta;
    }
  }
  return metadata;
}

export function mapAcpSlashCommands(commands: AcpAvailableCommandLike[]): AgentSlashCommand[] {
  return commands.flatMap((command) => {
    const name = command.name?.trim();
    if (!name) {
      return [];
    }
    const skillName = name.toLowerCase().startsWith("skill:")
      ? name.slice("skill:".length).trim()
      : undefined;
    return [
      {
        id: name,
        label: command.description?.trim() ? `${name} — ${command.description}` : name,
        ...(command.description?.trim() ? { description: command.description } : {}),
        ...(command.input?.hint?.trim() ? { argumentHint: command.input.hint } : {}),
        ...(skillName ? { section: "skills" as const, skillName } : {}),
      },
    ];
  });
}

function isSelectOption(value: unknown): value is AcpConfigSelectOptionLike {
  return typeof value === "object" && value !== null && "value" in value;
}

function flattenSelectOptions(options: unknown): AcpConfigSelectOptionLike[] {
  if (!Array.isArray(options)) {
    return [];
  }

  return options.flatMap((entry) => {
    if (isSelectOption(entry)) {
      return [entry];
    }
    if (typeof entry === "object" && entry !== null && "options" in entry) {
      return flattenSelectOptions((entry as AcpConfigSelectGroupLike).options);
    }
    return [];
  });
}

function findSelectConfigOption(
  configOptions: unknown,
  category: string,
): AcpConfigOptionLike | undefined {
  if (!Array.isArray(configOptions)) {
    return undefined;
  }

  return configOptions.find((candidate) => {
    if (typeof candidate !== "object" || candidate === null) {
      return false;
    }
    const configOption = candidate as AcpConfigOptionLike;
    return configOption.category === category && configOption.type === "select";
  }) as AcpConfigOptionLike | undefined;
}

export function mapAcpThoughtLevels(configOptions: unknown): {
  efforts: string[];
  defaultEffort?: string;
  toggleOnly?: boolean;
} {
  const option = findThoughtLevelConfigOption(configOptions);

  if (!option) {
    return { efforts: [] };
  }

  // Agents advertise the levels in their own order (qodercli reports
  // `xhigh, low, medium, none`); present them weakest → strongest instead.
  const efforts = sortEffortsByCanonicalOrder([
    ...new Set(
      flattenSelectOptions(option.options)
        .map((entry) => entry.value)
        .filter((value): value is string => typeof value === "string" && value.length > 0)
        .map(canonicalizeEffortId),
    ),
  ]);

  const defaultEffort =
    typeof option.currentValue === "string" && option.currentValue.length > 0
      ? canonicalizeEffortId(option.currentValue)
      : undefined;

  return {
    efforts,
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(isThinkingToggleConfig(option) ? { toggleOnly: true } : {}),
  };
}

function rememberModelConfigControls(
  modelId: string,
  configOptions: unknown,
  fastModels: string[],
  modelContextSizes: Record<string, string[]>,
): void {
  if (findFastConfigOption(configOptions) && !fastModels.includes(modelId)) {
    fastModels.push(modelId);
  }
  const context = findContextConfigOption(configOptions);
  if (!context) return;
  const values = flattenSelectOptionValues(context.options);
  if (values.length === 0) return;
  modelContextSizes[modelId] = values;
}

function rememberModelThoughtLevels(
  modelId: string,
  configOptions: unknown,
  modelEfforts: Record<string, string[]>,
  modelDefaultEfforts: Record<string, string>,
  thinkingModels: string[],
  preserveEmptyModelEfforts = false,
): void {
  const thinkingToggle = findThinkingToggleConfigOption(configOptions);
  if (
    thinkingToggle &&
    resolveThoughtLevelToggleValues(thinkingToggle) &&
    !thinkingModels.includes(modelId)
  ) {
    thinkingModels.push(modelId);
  }

  const thoughtLevels = mapAcpThoughtLevels(configOptions);
  if (thoughtLevels.toggleOnly) {
    const thoughtLevelConfig = findThoughtLevelConfigOption(configOptions);
    if (!resolveThoughtLevelToggleValues(thoughtLevelConfig)) {
      return;
    }
    modelEfforts[modelId] = [];
    if (!thinkingModels.includes(modelId)) {
      thinkingModels.push(modelId);
    }
    return;
  }
  // Always record the ladder, even when it matches the provider baseline.
  // Callers that prefill `modelEfforts[id] = []` (so "no selector" stays
  // distinct from "use the shared list") otherwise keep that empty array
  // and hide the Effort picker for the first discovered model.
  if (thoughtLevels.defaultEffort) {
    modelDefaultEfforts[modelId] = thoughtLevels.defaultEffort;
  }
  if (thoughtLevels.efforts.length === 0) {
    if (preserveEmptyModelEfforts) modelEfforts[modelId] = [];
    return;
  }
  modelEfforts[modelId] = thoughtLevels.efforts;
}

function readModelMetaRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Per-model advertised metadata by model id: the model select option's `_meta`
 * (which `flattenSelectOptions` already preserves on each entry), falling back
 * to the unstable model-info metadata collected during the probe. Select-option
 * metadata wins when both exist.
 */
function collectModelMetaById(
  modelConfig: AcpConfigOptionLike | undefined,
  modelMetadata: Record<string, Record<string, unknown>> | undefined,
): Map<string, Record<string, unknown>> {
  const byId = new Map<string, Record<string, unknown>>();
  for (const [modelId, meta] of Object.entries(modelMetadata ?? {})) {
    const record = readModelMetaRecord(meta);
    if (record) byId.set(modelId, record);
  }
  for (const entry of flattenSelectOptions(modelConfig?.options)) {
    const modelId = typeof entry.value === "string" ? entry.value.trim() : "";
    if (!modelId) continue;
    const record = readModelMetaRecord(entry._meta);
    if (record) byId.set(modelId, record);
  }
  return byId;
}

/**
 * Canonicalize an extractor result exactly like `mapAcpThoughtLevels`: dedupe
 * after canonicalization, drop empties, sort weakest → strongest. The default
 * is kept only when it canonicalizes into the resulting ladder. An extractor
 * result with no usable efforts resolves nothing.
 */
function normalizeExtractedModelThoughtLevels(
  extracted: AcpExtractedModelThoughtLevels,
): { efforts: string[]; defaultEffort?: string } | undefined {
  const efforts = sortEffortsByCanonicalOrder([
    ...new Set(
      extracted.efforts
        .map((effort) => (typeof effort === "string" ? canonicalizeEffortId(effort) : ""))
        .filter((effort) => effort.length > 0),
    ),
  ]);
  if (efforts.length === 0) return undefined;
  const defaultEffort =
    typeof extracted.defaultEffort === "string"
      ? canonicalizeEffortId(extracted.defaultEffort)
      : "";
  return {
    efforts,
    ...(defaultEffort && efforts.includes(defaultEffort) ? { defaultEffort } : {}),
  };
}

function readConfigOptions(value: unknown): unknown[] | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const configOptions = (value as { configOptions?: unknown }).configOptions;
  return Array.isArray(configOptions) ? configOptions : undefined;
}

/** True when a config-option snapshot is for `modelId`, not a stale prior model. */
export function configOptionsDescribeModel(
  configOptions: unknown[] | undefined,
  modelId: string,
): boolean {
  if (!configOptions) return false;
  const modelConfig = findSelectConfigOption(configOptions, "model");
  return typeof modelConfig?.currentValue === "string" && modelConfig.currentValue === modelId;
}

type ConfigOptionsWaiter = (configOptions: unknown[]) => boolean;

function nextConfigOptionsUpdate(
  waiters: ConfigOptionsWaiter[],
  timeoutMs: number,
  match: (configOptions: unknown[]) => boolean,
): { promise: Promise<unknown[] | undefined>; cancel: () => void } {
  let waiter: ConfigOptionsWaiter | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<unknown[] | undefined>((resolve) => {
    waiter = (configOptions: unknown[]) => {
      if (!match(configOptions)) return false;
      if (timer) clearTimeout(timer);
      resolve(configOptions);
      return true;
    };
    timer = setTimeout(() => {
      const index = waiter ? waiters.indexOf(waiter) : -1;
      if (index >= 0) waiters.splice(index, 1);
      resolve(undefined);
    }, timeoutMs);
    waiters.push(waiter);
  });
  return {
    promise,
    cancel: () => {
      if (timer) clearTimeout(timer);
      const index = waiter ? waiters.indexOf(waiter) : -1;
      if (index >= 0) waiters.splice(index, 1);
    },
  };
}

// ── Probe ────────────────────────────────────────────────────────

/**
 * Spawn an ACP agent, discover its capabilities, clean up the probe session,
 * then stop the process.
 *
 * Returns `undefined` on any failure (timeout, missing --acp support,
 * protocol error, etc.).
 */
export async function probeAcpCapabilities(
  command: string,
  args: string[],
  sessionCwd: string,
  options?: {
    processCwd?: string;
    timeoutMs?: number;
    label?: string;
    env?: Record<string, string>;
    signal?: AbortSignal;
    /** Provider-owned fallback label when a model has no distinct display name. */
    modelLabel?: (id: string) => string;
    /**
     * Auth method IDs to call `authenticate` with (in order) after `initialize`
     * but before `newSession`. Stops at the first one advertised by the agent.
     * Used to retrieve identity metadata from agents that return it via the
     * authenticate response (e.g. Grok returns email/plan in `_meta` there).
     * Only safe for non-interactive flows like `cached_token` — never pass IDs
     * that trigger browser OAuth.
     */
    authenticateMethodIds?: readonly string[];
    /**
     * Extra keys merged into `initialize.clientCapabilities._meta`. Agents that
     * gate Session Config Options on an undocumented client capability
     * advertise them here.
     */
    clientCapabilitiesMeta?: Record<string, unknown>;
    /**
     * Record an empty effort ladder when a verified per-model config snapshot
     * exposes no effort choices. Missing entries then mean unprobed models,
     * rather than models allowed to inherit the provider-wide effort list.
     * Undeclared probes retain their existing global-list fallback behavior.
     */
    preserveEmptyModelEfforts?: boolean;
    /**
     * Advertise the boolean session config-option client capability for this
     * probe, matching what the live session would negotiate. Default off, so
     * the probe observes the option set a non-boolean-capable client sees.
     */
    booleanConfigOptions?: boolean;
    /**
     * Initialization-only discovery never allocates a provider session. Use
     * this for runtimes whose sessions persist independently of this process.
     * Model and mode options then come from the actual user-owned session.
     */
    sessionProbe?: "initialize-only";
    /** Match the execution boundary of a runtime without host filesystem access. */
    fsTextCapability?: boolean;
    /** Match the execution boundary of a runtime without host terminal access. */
    terminalCapability?: boolean;
    /**
     * Provider-neutral read-only utility session. Qualifies from initialize,
     * runs after newSession, and returns before capability/model sweeps.
     */
    utilitySession?: AcpUtilitySession;
    /**
     * Per-model thought-level / model_config sweep budget. Defaults to the
     * shared 300ms cap so a wedged `set_config_option` cannot stall detection.
     */
    modelThoughtLevelProbeTimeoutMs?: number;
    /**
     * Provider-owned extraction of per-model thought levels from advertised
     * model metadata. When it resolves a model, that model records its ladder
     * directly and is excluded from the `setSessionConfigOption` sweep — with
     * no cap on how many models resolve this way. Models it does not resolve
     * keep the existing sweep behavior (including its probe budget).
     */
    extractModelThoughtLevels?: AcpModelThoughtLevelExtractor;
    /**
     * Receives why the probe produced no usable result (spawn failure,
     * timeout, protocol error, agent exit). Diagnostics only: a probe with a
     * partial result still returns that result and never fires this. Lets
     * callers that must explain an install failure surface the cause without
     * making routine detection probes noisy.
     */
    onFailureDetail?: (reason: string) => void;
  },
): Promise<AcpProbeResult | undefined> {
  const scope = authenticationOwnership.getStore();
  const ownership = scope?.active ? scope : undefined;
  const signal =
    ownership && options?.signal
      ? AbortSignal.any([ownership.signal, options.signal])
      : (ownership?.signal ?? options?.signal);
  const timeoutMs = options?.timeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;
  const tag = options?.label ? `[acp-probe:${options.label}]` : "[acp-probe]";
  let child: ReturnType<typeof spawn> | undefined;
  let lifetime: ChildProcessLifetime | undefined;
  let abortProbe: (() => void) | undefined;
  let connection: AcpClientConnection | undefined;
  let probeSessionId: string | undefined;
  let probeSessionCleanup: "delete" | "close" | undefined;
  let utilityCleanupContext: AcpUtilityCleanupContext | undefined;
  let processRetired = true;
  let cleanupReserveMs = 0;
  const ownedProcessGroup = process.platform !== "win32";
  const probeResult: AcpProbeResult = {};
  const utilityCommand: AcpUtilityCommand = {
    command,
    args,
    ...(options?.env ? { env: options.env } : {}),
    ...(options?.processCwd ? { cwd: options.processCwd } : {}),
  };

  if (signal?.aborted) return undefined;

  try {
    const configOptionsWaiters: ConfigOptionsWaiter[] = [];
    let latestSlashCommands: AgentSlashCommand[] | undefined;
    let initializeModels: UnstableSessionModelState | undefined;
    const rememberSlashCommands = (commands: AgentSlashCommand[] | undefined) => {
      latestSlashCommands = commands;
    };

    // Mock-QA enforcement: the capability probe executes the real provider CLI
    // (initialize + authenticate handshake), so mock sessions refuse it; the
    // probe fails like any other spawn error.
    assertAgentLaunchAllowed("session-probe");
    child = spawn(command, args, {
      cwd: options?.processCwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: options?.env ? { ...process.env, ...options.env } : process.env,
      shell: false,
      windowsHide: true,
      detached: ownedProcessGroup,
    });
    if (ownership) {
      lifetime = new ChildProcessLifetime(child);
      ownership.onProcess(lifetime);
    }

    let childExited = false;
    const childClosed = new Promise<void>((resolve) => {
      const markClosed = () => {
        childExited = true;
        resolve();
      };
      child!.once("error", markClosed);
      child!.once("exit", markClosed);
    });
    let resolveProbeAborted: (() => void) | undefined;
    let probeWasAborted = false;
    const probeAborted = new Promise<void>((resolve) => {
      resolveProbeAborted = resolve;
    });
    abortProbe = () => {
      probeWasAborted = true;
      resolveProbeAborted?.();
    };
    signal?.addEventListener("abort", abortProbe, { once: true });
    if (signal?.aborted) abortProbe();
    const remainingBudgetMs = () => Math.max(0, deadline - Date.now() - cleanupReserveMs);
    const waitForProbeWindow = async (maxMs: number): Promise<void> => {
      const waitMs = Math.min(maxMs, remainingBudgetMs());
      if (waitMs <= 0 || childExited) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitMs);
          }),
          childClosed,
          probeAborted.then<never>(() => {
            throw new Error("ACP probe aborted");
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    const runWithinProbeBudget = async <T>(operation: Promise<T>, maxMs?: number): Promise<T> => {
      const budgetMs = Math.min(maxMs ?? Number.POSITIVE_INFINITY, remainingBudgetMs());
      if (budgetMs <= 0) throw new Error("ACP probe timed out");
      if (probeWasAborted) throw new Error("ACP probe aborted");
      if (childExited) throw new Error("ACP agent exited during capability probe");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          operation,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("ACP probe timed out")), budgetMs);
          }),
          childClosed.then<never>(() => {
            throw new Error("ACP agent exited during capability probe");
          }),
          probeAborted.then<never>(() => {
            throw new Error("ACP probe aborted");
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    // Bail early if the process fails to start
    const spawnError = await new Promise<Error | undefined>((resolve) => {
      child!.once("error", (err) => resolve(err));
      // If no error fires in the next tick, the process started fine
      setImmediate(() => resolve(undefined));
    });
    if (spawnError) {
      console.log("%s failed to spawn: %s", tag, spawnError.message);
      options?.onFailureDetail?.(`failed to spawn: ${spawnError.message}`);
      return undefined;
    }

    const toAgent = Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>;
    const fromAgent = Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>;
    const stream = ndJsonStream(toAgent, filterAcpStdoutNonJsonLines(fromAgent));

    connection = connectAcpClient(stream, {
      requestPermission: () => Promise.resolve({ outcome: { outcome: "cancelled" as const } }),
      sessionUpdate: (params: SessionNotification) => {
        if (params.update.sessionUpdate === "available_commands_update") {
          rememberSlashCommands(mapAcpSlashCommands(params.update.availableCommands));
        }
        if (
          params.update.sessionUpdate === "config_option_update" &&
          Array.isArray(params.update.configOptions)
        ) {
          const remaining: ConfigOptionsWaiter[] = [];
          for (const waiter of configOptionsWaiters.splice(0)) {
            if (!waiter(params.update.configOptions)) remaining.push(waiter);
          }
          configOptionsWaiters.push(...remaining);
        }
        try {
          options?.utilitySession?.onSessionUpdate?.(params);
        } catch {
          // A provider-owned utility observer must not break the probe.
        }
        return Promise.resolve();
      },
      extNotification: () => Promise.resolve(),
    });

    const initResult = await runWithinProbeBudget(
      connection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "poracode-probe", version: "0.1.0" },
        clientCapabilities: {
          auth: { terminal: true },
          ...(options?.fsTextCapability !== undefined
            ? {
                fs: {
                  readTextFile: options.fsTextCapability,
                  writeTextFile: options.fsTextCapability,
                },
              }
            : {}),
          ...(options?.terminalCapability !== undefined
            ? { terminal: options.terminalCapability }
            : {}),
          ...(options?.booleanConfigOptions ? { session: { configOptions: { boolean: {} } } } : {}),
          ...(options?.clientCapabilitiesMeta ? { _meta: options.clientCapabilitiesMeta } : {}),
        },
      }),
    );
    if (initResult.authMethods?.length) {
      probeResult.authMethods = initResult.authMethods;
    }
    if (initResult.agentCapabilities?.auth?.logout !== undefined) {
      probeResult.authLogoutSupported = true;
    }
    const sessionCapabilities = initResult.agentCapabilities?.sessionCapabilities;
    probeResult.supportsResume =
      initResult.agentCapabilities?.loadSession === true || sessionCapabilities?.resume != null;
    probeSessionCleanup =
      sessionCapabilities?.delete != null
        ? "delete"
        : sessionCapabilities?.close != null
          ? "close"
          : undefined;
    if (probeSessionCleanup) {
      cleanupReserveMs = Math.min(1_000, Math.floor(timeoutMs / 4));
    }
    if (initResult._meta && typeof initResult._meta === "object") {
      probeResult.acpMeta = initResult._meta as Record<string, unknown>;
      initializeModels = readUnstableInitializeModels(initResult._meta);
    }

    if (options?.utilitySession?.qualifies?.(initResult) === false) {
      return probeResult;
    }

    // Non-spec compatibility fallback for agents that still expose
    // commands during initialize instead of session/update.
    const rawCommands = (initResult as { commands?: AcpAvailableCommandLike[] }).commands;
    if (Array.isArray(rawCommands) && rawCommands.length > 0) {
      latestSlashCommands = mapAcpSlashCommands(rawCommands);
    }

    const preferredAuthMethodId = options?.utilitySession
      ? undefined
      : options?.authenticateMethodIds?.find((id) =>
          initResult.authMethods?.some((method) => method.id === id),
        );
    if (options?.sessionProbe === "initialize-only") return probeResult;
    if (preferredAuthMethodId) {
      try {
        const authResult = (await runWithinProbeBudget(
          connection.authenticate({ methodId: preferredAuthMethodId }),
        )) as { _meta?: unknown } | undefined;
        const authMeta = authResult?._meta;
        if (authMeta && typeof authMeta === "object") {
          probeResult.acpMeta = {
            ...(probeResult.acpMeta ?? {}),
            ...(authMeta as Record<string, unknown>),
          };
        }
      } catch (err) {
        console.log(
          "%s authenticate(%s) failed: %s",
          tag,
          preferredAuthMethodId,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    let result;
    try {
      result = await runWithinProbeBudget(
        connection.newSession({ cwd: sessionCwd, mcpServers: [] }),
      );
    } catch (err) {
      // ACP's spec-compliant signal that the agent is not signed in.
      // Propagate it as a distinct authState so the detection layer can
      // surface "missing" without falling back to env-var / file probes
      // that don't reflect post-logout state.
      if (isAcpAuthRequiredError(err)) {
        probeResult.authState = "missing";
      }
      throw err;
    }
    probeSessionId = result.sessionId;
    if (options?.utilitySession) {
      // Set custody immediately: an abort during command advertisement must
      // still reach provider cleanup once the process is retired.
      utilityCleanupContext = {
        sessionId: probeSessionId,
        command: utilityCommand,
      };
    }
    // An available-commands update is a full snapshot. Keep the latest one
    // throughout the grace window because agents may publish built-ins first
    // and append skills after their async discovery completes.
    await waitForProbeWindow(INITIAL_SLASH_COMMANDS_TIMEOUT_MS);
    if (latestSlashCommands !== undefined) {
      probeResult.slashCommands = latestSlashCommands;
    }

    probeResult.sessionEstablished = true;
    probeResult.authState = "authenticated";
    const newSessionMeta = (result as { _meta?: unknown })._meta;
    if (newSessionMeta && typeof newSessionMeta === "object") {
      probeResult.acpMeta = {
        ...(probeResult.acpMeta ?? {}),
        ...(newSessionMeta as Record<string, unknown>),
      };
    }

    if (options?.utilitySession) {
      if (!connection) return probeResult;
      const utilityConnection = connection;
      const utilitySession = options.utilitySession;
      const utilitySessionId = probeSessionId;
      try {
        const utilityResult = await utilitySession.run({
          connection: utilityConnection,
          initialize: initResult,
          sessionId: utilitySessionId,
          ...(latestSlashCommands !== undefined ? { slashCommands: latestSlashCommands } : {}),
          command: utilityCommand,
          prompt: (text, maxMs) =>
            runWithinProbeBudget(
              utilityConnection.prompt({
                sessionId: utilitySessionId,
                prompt: [{ type: "text", text }],
              }),
              maxMs,
            ),
        });
        if (utilityResult !== undefined) probeResult.utilityResult = utilityResult;
      } catch {
        // A utility source fails closed: no model fallback or auth prompt.
      }
      return probeResult;
    }

    // Unstable pre-1.0 model list (see unstableModelCompat.ts). Cursor exposes
    // it on session/new while Grok 0.2.x exposes it on initialize._meta. Read
    // only after newSession succeeds so a cached initialize list cannot make a
    // signed-out agent appear usable. `configOptions` "model" stays primary.
    const unstableModels = readUnstableSessionModels(result) ?? initializeModels;
    if (unstableModels?.availableModels.length) {
      probeResult.models = mapAcpModels(unstableModels.availableModels, options?.modelLabel);
      const modelMetadata = mapAcpModelMetadata(unstableModels.availableModels);
      if (Object.keys(modelMetadata).length > 0) {
        probeResult.modelMetadata = modelMetadata;
      }
    }
    if (result.configOptions?.length) {
      const modelConfig = findSelectConfigOption(result.configOptions, "model");
      const configModels = mapAcpConfigModels(result.configOptions, options?.modelLabel);
      if (configModels.length > 0) {
        probeResult.models = configModels;
      }
      // Retain group structure when the negotiated model menu arrives
      // grouped. Flat menus project to nothing, so an unadvertised flag
      // leaves the probe result exactly as before.
      const modelGroups = projectModelConfigGroups(modelConfig?.options);
      if (modelGroups) {
        probeResult.subProviders = modelGroups.subProviders;
        probeResult.modelSubProvider = modelGroups.modelSubProvider;
      }
      const thoughtLevels = mapAcpThoughtLevels(result.configOptions);
      if (!thoughtLevels.toggleOnly && thoughtLevels.efforts.length > 0) {
        probeResult.efforts = thoughtLevels.efforts;
      }
      if (!thoughtLevels.toggleOnly && thoughtLevels.defaultEffort) {
        probeResult.defaultEffort = thoughtLevels.defaultEffort;
      }
      const perModelTimeoutMs =
        options?.modelThoughtLevelProbeTimeoutMs ?? MODEL_THOUGHT_LEVEL_PROBE_TIMEOUT_MS;
      // Probe per-model thought levels even when the default model exposes
      // none — some agents (qoder) only advertise a reasoning-effort selector
      // after switching to a reasoning-capable model.
      if (probeResult.models?.length && result.sessionId && modelConfig?.id) {
        const currentModel =
          typeof modelConfig?.currentValue === "string" ? modelConfig.currentValue : undefined;
        const modelEfforts: Record<string, string[]> = {};
        const modelDefaultEfforts: Record<string, string> = {};
        const thinkingModels: string[] = [];
        const fastModels: string[] = [];
        const modelContextSizes: Record<string, string[]> = {};
        // Metadata extraction runs across every advertised model with no
        // probe budget: agents that inline per-model thought levels in the
        // model menu resolve their whole catalog without a single
        // `setSessionConfigOption` RPC. A throwing or empty extractor result
        // leaves that model to the sweep below.
        const extractedByModel = new Map<string, { efforts: string[]; defaultEffort?: string }>();
        if (options?.extractModelThoughtLevels) {
          const extract = options.extractModelThoughtLevels;
          const metaByModelId = collectModelMetaById(modelConfig, probeResult.modelMetadata);
          for (const model of probeResult.models) {
            let normalized: ReturnType<typeof normalizeExtractedModelThoughtLevels>;
            try {
              const extracted = extract(model.id, metaByModelId.get(model.id));
              normalized = extracted ? normalizeExtractedModelThoughtLevels(extracted) : undefined;
            } catch {
              normalized = undefined;
            }
            if (!normalized) continue;
            extractedByModel.set(model.id, normalized);
            modelEfforts[model.id] = normalized.efforts;
            if (normalized.defaultEffort) {
              modelDefaultEfforts[model.id] = normalized.defaultEffort;
            }
          }
          if (!probeResult.efforts?.length && extractedByModel.size > 0) {
            const baseline =
              (currentModel ? extractedByModel.get(currentModel) : undefined) ??
              probeResult.models
                .map((model) => extractedByModel.get(model.id))
                .find((entry) => entry !== undefined);
            if (baseline) {
              probeResult.efforts = baseline.efforts;
              if (baseline.defaultEffort && !probeResult.defaultEffort) {
                probeResult.defaultEffort = baseline.defaultEffort;
              }
            }
          }
        }
        if (currentModel) {
          // Extracted metadata wins for the current model; the live selector
          // snapshot only fills in models the extractor did not resolve.
          if (!extractedByModel.has(currentModel)) {
            rememberModelThoughtLevels(
              currentModel,
              result.configOptions,
              modelEfforts,
              modelDefaultEfforts,
              thinkingModels,
              options?.preserveEmptyModelEfforts,
            );
          }
          rememberModelConfigControls(
            currentModel,
            result.configOptions,
            fastModels,
            modelContextSizes,
          );
        }
        const modelIds = probeResult.models
          .map((model) => model.id)
          .filter((modelId) => modelId !== currentModel && !extractedByModel.has(modelId))
          .slice(0, MAX_MODEL_THOUGHT_LEVEL_PROBES);
        for (const modelId of modelIds) {
          if (remainingBudgetMs() <= 0 || childExited) break;
          const configOptionsUpdate = nextConfigOptionsUpdate(
            configOptionsWaiters,
            Math.min(perModelTimeoutMs, remainingBudgetMs()),
            (configOptions) => configOptionsDescribeModel(configOptions, modelId),
          );
          let returnedConfigOptions: unknown[] | undefined;
          try {
            const setResult = await runWithinProbeBudget(
              connection.setSessionConfigOption({
                sessionId: result.sessionId,
                configId: modelConfig.id,
                value: modelId,
              }),
              perModelTimeoutMs,
            );
            returnedConfigOptions = readConfigOptions(setResult);
          } catch {
            if (remainingBudgetMs() <= 0 || childExited) {
              configOptionsUpdate.cancel();
              break;
            }
            const notifiedConfigOptions = await configOptionsUpdate.promise;
            if (notifiedConfigOptions) {
              returnedConfigOptions = notifiedConfigOptions;
            }
            // No baseline yet means the method is likely unsupported — retrying
            // per model would just stall the probe.
            if (!returnedConfigOptions && !probeResult.efforts?.length) {
              break;
            }
            if (!returnedConfigOptions) continue;
          }
          let configOptions = returnedConfigOptions;
          if (!configOptionsDescribeModel(configOptions, modelId)) {
            const notifiedConfigOptions = await configOptionsUpdate.promise;
            if (configOptionsDescribeModel(notifiedConfigOptions, modelId)) {
              configOptions = notifiedConfigOptions;
            } else {
              configOptionsUpdate.cancel();
              if (!configOptions && !probeResult.efforts?.length) {
                break;
              }
              continue;
            }
          } else {
            configOptionsUpdate.cancel();
          }
          if (!configOptions) {
            break;
          }
          // Adopt the first discovered thought-level selector as the baseline.
          if (!probeResult.efforts?.length) {
            const discovered = mapAcpThoughtLevels(configOptions);
            if (!discovered.toggleOnly && discovered.efforts.length > 0) {
              probeResult.efforts = discovered.efforts;
              if (discovered.defaultEffort) {
                probeResult.defaultEffort = discovered.defaultEffort;
              }
            }
          }
          rememberModelThoughtLevels(
            modelId,
            configOptions,
            modelEfforts,
            modelDefaultEfforts,
            thinkingModels,
            options?.preserveEmptyModelEfforts,
          );
          rememberModelConfigControls(modelId, configOptions, fastModels, modelContextSizes);
        }
        if (Object.keys(modelEfforts).length > 0) {
          probeResult.modelEfforts = modelEfforts;
        }
        if (Object.keys(modelDefaultEfforts).length > 0) {
          probeResult.modelDefaultEfforts = modelDefaultEfforts;
        }
        if (thinkingModels.length > 0) {
          probeResult.thinkingModels = thinkingModels;
        }
        if (fastModels.length > 0) {
          probeResult.fastModels = fastModels;
        }
        if (Object.keys(modelContextSizes).length > 0) {
          probeResult.modelContextSizes = modelContextSizes;
          const contextIds = [...new Set(Object.values(modelContextSizes).flat())].filter(
            (id) => id.toLowerCase() !== "default",
          );
          if (contextIds.length > 0) {
            probeResult.contextSizes = contextIds.map((id) => ({
              id,
              label: id.toUpperCase(),
            }));
          }
        }
      }
    }
    if (result.modes?.availableModes?.length) {
      const mapped = mapAcpModes(result.modes.availableModes);
      if (mapped.modes.length) probeResult.modes = mapped.modes;
      if (mapped.approvalPolicies.length) probeResult.approvalPolicies = mapped.approvalPolicies;
    }

    return probeResult;
  } catch (error) {
    if (Object.keys(probeResult).length > 0) {
      return probeResult;
    }
    options?.onFailureDetail?.(error instanceof Error ? error.message : String(error));
    return undefined;
  } finally {
    if (abortProbe) signal?.removeEventListener("abort", abortProbe);
    const cleanupBudgetMs = ownership && signal?.aborted ? 0 : Math.max(0, deadline - Date.now());
    if (
      connection &&
      probeSessionId &&
      probeSessionCleanup &&
      child &&
      !child.killed &&
      cleanupBudgetMs > 0
    ) {
      let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const cleanup =
          probeSessionCleanup === "delete"
            ? connection.deleteSession({ sessionId: probeSessionId })
            : connection.closeSession({ sessionId: probeSessionId });
        await Promise.race([
          cleanup,
          new Promise<never>((_, reject) => {
            cleanupTimer = setTimeout(
              () => reject(new Error("ACP probe session cleanup timed out")),
              cleanupBudgetMs,
            );
          }),
        ]);
      } catch (error) {
        console.log(
          "%s session/%s cleanup failed: %s",
          tag,
          probeSessionCleanup,
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        if (cleanupTimer) clearTimeout(cleanupTimer);
      }
    }
    if (child && !child.killed) {
      // Destroy stdin before killing to prevent the ACP SDK from writing
      // to a dead pipe (which causes noisy "ACP write error" logs).
      try {
        child.stdin?.destroy();
      } catch {
        /* ignore */
      }
      terminateChildProcessTree(child, { ownedProcessGroup });
    }
    const cleanupAfterProcess = options?.utilitySession?.cleanupAfterProcess;
    if (
      cleanupAfterProcess &&
      utilityCleanupContext &&
      child &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      // Provider cleanup must only run after the process that owned the
      // session files is retired. Bound the wait so a wedged child cannot
      // hold the probe slot forever; an unretired process leaves cleanup to
      // its owner rather than deleting files under a live writer.
      const exitedChild = child;
      processRetired = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 1_000);
        exitedChild.once("exit", () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
    }
    if (lifetime) await lifetime.stop();
    if (processRetired && utilityCleanupContext && cleanupAfterProcess) {
      try {
        await cleanupAfterProcess(utilityCleanupContext);
      } catch {
        // Provider-owned cleanup is best-effort after the process is retired.
      }
    }
  }
}

export async function authenticateAcpAgent(
  command: string,
  args: string[],
  methodId: string,
  options?: {
    processCwd?: string;
    env?: Record<string, string>;
    label?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    onProcess?: (process: ChildProcessLifetime) => void;
  },
): Promise<void> {
  const tag = `[acp-auth:${options?.label ?? command}]`;
  const timeoutMs = options?.timeoutMs ?? 10 * 60_000;
  let child: ChildProcessWithoutNullStreams | undefined;
  let lifetime: ChildProcessLifetime | undefined;
  let authentication: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  const ownedProcessGroup = process.platform !== "win32";

  try {
    options?.signal?.throwIfAborted();
    // Mock-QA enforcement: sign-in executes the real provider CLI's auth flow
    // and mutates real credentials — mock sessions refuse it outright.
    assertAgentLaunchAllowed("session-auth");
    child = spawn(command, args, {
      ...(options?.processCwd ? { cwd: options.processCwd } : {}),
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, TERM: "xterm-256color", ...(options?.env ?? {}) },
      shell: false,
      windowsHide: true,
      detached: ownedProcessGroup,
    });
    lifetime = new ChildProcessLifetime(child);
    options?.onProcess?.(lifetime);

    const spawnReady = new Promise<void>((resolve, reject) => {
      child?.on("error", (err) => reject(new Error(`ACP agent failed to start: ${err.message}`)));
      child?.on("spawn", resolve);
    });

    child.stderr.on("data", (chunk) => {
      console.log("%s stderr: %s", tag, String(chunk).trimEnd());
    });

    authentication = (async () => {
      await spawnReady;
      const toAgent = Writable.toWeb(child!.stdin) as WritableStream<Uint8Array>;
      const fromAgent = Readable.toWeb(child!.stdout) as ReadableStream<Uint8Array>;
      const connection = connectAcpClient(
        ndJsonStream(toAgent, filterAcpStdoutNonJsonLines(fromAgent)),
        {
          requestPermission() {
            throw new Error("ACP auth did not request permission support.");
          },
          sessionUpdate() {
            return Promise.resolve();
          },
          extNotification() {
            return Promise.resolve();
          },
        },
      );
      const initResult = await connection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "poracode-auth", version: "0.1.0" },
      });
      if (!initResult.authMethods?.some((method) => method.id === methodId)) {
        throw new Error(`ACP auth method not found: ${methodId}`);
      }
      console.log("%s authenticating with method: %s", tag, methodId);
      await connection.authenticate({ methodId });
    })();
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(options?.signal?.reason ?? new Error("Provider login cancelled."));
      options?.signal?.addEventListener("abort", abort, { once: true });
      if (options?.signal?.aborted) abort();
    });
    await Promise.race([
      authentication,
      cancelled,
      new Promise<never>(
        (_, reject) =>
          (timer = setTimeout(() => reject(new Error("ACP auth timed out")), timeoutMs)),
      ),
    ]);
    options?.signal?.throwIfAborted();
  } finally {
    clearTimeout(timer);
    if (abort) options?.signal?.removeEventListener("abort", abort);
    if (child && lifetime) {
      try {
        child.stdin?.destroy();
      } catch {
        /* ignore */
      }
      if (child.exitCode === null && child.signalCode === null)
        terminateChildProcessTree(child, { ownedProcessGroup });
      await lifetime.stop();
      await authentication?.catch(() => undefined);
    }
  }
}

export async function logoutAcpAgent(
  command: string,
  args: string[],
  options?: {
    processCwd?: string;
    env?: Record<string, string>;
    label?: string;
    timeoutMs?: number;
  },
): Promise<void> {
  const tag = `[acp-logout:${options?.label ?? command}]`;
  const timeoutMs = options?.timeoutMs ?? 2 * 60_000;
  let child: ChildProcessWithoutNullStreams | undefined;

  try {
    // Mock-QA enforcement: logout destroys real provider credentials — mock
    // sessions refuse it so QA cannot tear down the user's real sign-ins.
    assertAgentLaunchAllowed("session-auth");
    child = spawn(command, args, {
      ...(options?.processCwd ? { cwd: options.processCwd } : {}),
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, TERM: "xterm-256color", ...(options?.env ?? {}) },
      shell: false,
      windowsHide: true,
    });

    const spawnReady = new Promise<void>((resolve, reject) => {
      child?.on("error", (err) => reject(new Error(`ACP agent failed to start: ${err.message}`)));
      child?.on("spawn", resolve);
    });

    child.stderr.on("data", (chunk) => {
      console.log("%s stderr: %s", tag, String(chunk).trimEnd());
    });

    await Promise.race([
      (async () => {
        await spawnReady;
        const toAgent = Writable.toWeb(child!.stdin) as WritableStream<Uint8Array>;
        const fromAgent = Readable.toWeb(child!.stdout) as ReadableStream<Uint8Array>;
        const connection = connectAcpClient(
          ndJsonStream(toAgent, filterAcpStdoutNonJsonLines(fromAgent)),
          {
            requestPermission() {
              throw new Error("ACP logout did not request permission support.");
            },
            sessionUpdate() {
              return Promise.resolve();
            },
            extNotification() {
              return Promise.resolve();
            },
          },
        );
        const initResult = await connection.initialize({
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "poracode-auth", version: "0.1.0" },
        });
        if (initResult.agentCapabilities?.auth?.logout === undefined) {
          throw new Error("ACP logout is not supported by this agent.");
        }
        console.log("%s logging out", tag);
        await connection.logout({});
      })(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("ACP logout timed out")), timeoutMs),
      ),
    ]);
  } finally {
    if (child && !child.killed) {
      try {
        child.stdin?.destroy();
      } catch {
        /* ignore */
      }
      terminateChildProcessTree(child);
    }
  }
}
