import { RequestError, type SessionNotification } from "@agentclientprotocol/sdk/unstable";
import type { AgentCapability, AgentInstanceConfig, AgentStatus } from "@/shared/contracts";
import { capabilitiesForPresentation } from "@/shared/agentSelection";
import {
  isFullBypassApprovalPolicy,
  resolveUnrestrictedPermissionConfig,
} from "@/shared/agents/unrestrictedPermissions";
import { createAcpGenericAdapter } from "../acp-generic";
import type { AcpProbeResult } from "../acp/probe";
import type { AcpPromptSteering } from "../acp/promptSteering";
import type { AgentAdapter } from "../base";
import { ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV, defaultAntigravityCapabilities } from "./detection";
import { buildAntigravityAcpModelCapabilities } from "./models";
import { createAntigravityAcpExtension } from "./acpExtension";
import { ANTIGRAVITY_GOAL_THREAD_TITLE_COMMAND, mapAntigravityGoalSlashCommand } from "./acpGoals";
import { transformAntigravityPlanToolCall } from "./acpPlanSteps";
import {
  attachAntigravitySubagentBridge,
  transformAntigravitySubagentSessionUpdate,
} from "./acpSubagents";
import { transformAntigravityBackgroundToolCall } from "./acpTaskNotifications";
import { transformAntigravityToolCall } from "./acpToolNormalization";
import { attachAntigravityTurnHold, parseAntigravityAcpTurnSignal } from "./acpTurnHold";

const ANTIGRAVITY_ACP_PROBE_TIMEOUT_MS = 60_000;
/** Personal Google OAuth is the default Chat sign-in; keep it first in the picker. */
export const ANTIGRAVITY_DEFAULT_ACP_AUTH_METHOD_ID = "oauth-personal";
export const ANTIGRAVITY_ACP_SESSION_BEHAVIOR = {
  promptUsageCounterKind: "per-call",
  // `agy acp` emits `usage_update` reporting the true current context-window
  // occupancy, whereas `session/prompt` `result.usage` sums tokens across every
  // LLM step in the turn (multi-step turns easily exceed 1M). Keep
  // `usage_update` as context truth while `usage.spent` records turn spend.
  promptUsageReportsContext: false,
  suppressOutputAfterInterrupt: true,
  suppressStderrLogging: true,
} as const;

export function preferDefaultAntigravityAcpAuthMethod<T extends { id: string }>(
  methods: readonly T[] | undefined,
): T[] | undefined {
  if (!methods) return undefined;
  const preferred = methods.filter(
    (method) => method.id === ANTIGRAVITY_DEFAULT_ACP_AUTH_METHOD_ID,
  );
  if (preferred.length === 0) return [...methods];
  return [
    ...preferred,
    ...methods.filter((method) => method.id !== ANTIGRAVITY_DEFAULT_ACP_AUTH_METHOD_ID),
  ];
}

export function transformAntigravitySessionUpdate(
  notification: SessionNotification,
): SessionNotification {
  return transformAntigravityToolCall(
    transformAntigravityPlanToolCall(
      transformAntigravitySubagentSessionUpdate(
        transformAntigravityBackgroundToolCall(notification),
      ),
    ),
  );
}

const ANTIGRAVITY_REBUILD_FAILURE_RE = /\bfailed to rebuild agent\b/i;
const ANTIGRAVITY_LIVE_SESSION_NOT_FOUND_RE = /\bsession not found\b/i;
const ANTIGRAVITY_MISSING_PERSISTED_SESSION_RE = /\bgemini_home\b|no session with this id exists/i;

function collectAntigravityErrorEvidence(error: unknown): { code?: number; text: string } {
  if (typeof error === "object" && error !== null) {
    const candidate = error as {
      code?: unknown;
      message?: unknown;
      data?: Record<string, unknown> | null;
    };
    const code = typeof candidate.code === "number" ? candidate.code : undefined;
    if (error instanceof RequestError || code !== undefined || candidate.data !== undefined) {
      const data =
        candidate.data && typeof candidate.data === "object" ? candidate.data : undefined;
      const parts = [
        candidate.message,
        data?.details,
        data?.detail,
        data?.message,
        data?.uri,
        data?.reason,
      ].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
      return { ...(code !== undefined ? { code } : {}), text: parts.join(" ") };
    }
  }
  return { text: error instanceof Error ? error.message : String(error) };
}

/**
 * `agy_acp_server` defers model-switch harness rebuilds until the next
 * `session/prompt`, and on any teardown/startup exception (for example a stale
 * WebSocket raising `received 1000 (OK); then sent 1000 (OK)`) calls
 * `cleanup(session_id)` before raising `RuntimeError("Failed to rebuild agent: …")`.
 * That deletes the in-memory session while keeping the process alive and the
 * trajectory `.db` intact on disk, so later calls hit `Session not found` or
 * `-32002` (`resource_not_found("session …")`). Missing-on-disk trajectories
 * (`Session not found in the current GEMINI_HOME`) are excluded.
 */
export function isAntigravityDroppedSessionError(error: unknown): boolean {
  const { code, text } = collectAntigravityErrorEvidence(error);
  if (!text || ANTIGRAVITY_MISSING_PERSISTED_SESSION_RE.test(text)) return false;
  if (ANTIGRAVITY_REBUILD_FAILURE_RE.test(text)) return true;
  if (ANTIGRAVITY_LIVE_SESSION_NOT_FOUND_RE.test(text)) return true;
  return code === -32002 && /\bsession\b/i.test(text);
}

/**
 * agy 1.5+ accepts a concurrent `session/prompt` (text or non-text) while a
 * turn runs or while an earlier prompt is held open waiting for background
 * tasks, immediately resolving any held prompt (`end_turn`) and folding the new
 * prompt into the live session. No marker is needed; the concurrent prompt
 * itself is the steering wire shape. The shared runtime retries a rejected
 * steer as the next ordinary prompt, so older/broken servers degrade to queuing.
 */
export const ANTIGRAVITY_ACP_PROMPT_STEERING: AcpPromptSteering = {
  isSupported: (initialize) => initialize.agentInfo?.name === "Antigravity ACP Server",
  requestMeta: {},
  supersedesHeldPrompt: true,
  supportsNonTextPrompt: true,
};

/** Synthetic in-memory instance for the built-in `agy acp` runtime. */
export function createAntigravityCliAcpInstance(): AgentInstanceConfig {
  return {
    id: "antigravity-cli-acp",
    driver: "acp-generic",
    displayName: "Antigravity",
    config: {
      binary: "agy",
      // Keep Chat conversations in the established antigravity-acp data root
      // instead of polluting the user's interactive agy CLI history. Auth is
      // still shared through agy's OS credential store.
      args: ["acp", "--app-data-dir", "antigravity-acp"],
      cwd: "project",
      authMode: "none",
      env: { ...ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV },
    },
  };
}

/** Translate `_meta.antigravity.tier` from the official ACP runtime into account metadata. */
export function antigravityProviderMetadataFromProbe(
  result: AcpProbeResult,
): AgentStatus["providerMetadata"] | undefined {
  const antigravityMeta = result.acpMeta?.antigravity;
  if (!antigravityMeta || typeof antigravityMeta !== "object" || Array.isArray(antigravityMeta)) {
    return undefined;
  }
  const tier = (antigravityMeta as Record<string, unknown>).tier;
  if (!tier || typeof tier !== "object" || Array.isArray(tier)) return undefined;
  const name = (tier as Record<string, unknown>).name;
  if (typeof name !== "string" || !name.trim()) return undefined;
  return { plan: name };
}

export function createAntigravityAcpRuntime(instance: AgentInstanceConfig): AgentAdapter {
  return createAcpGenericAdapter(instance, {
    kind: "antigravity",
    label: "Antigravity",
    probeTimeoutMs: ANTIGRAVITY_ACP_PROBE_TIMEOUT_MS,
    // Effort-less models (e.g. Orchestrator) must record `modelEfforts[id] = []`
    // so they don't inherit the top-level effort ladder in the composer.
    preserveEmptyModelEfforts: true,
    normalizeProbeResult: (result) => {
      const authMethods = preferDefaultAntigravityAcpAuthMethod(result.authMethods);
      const approvalPolicies = withAntigravityAcpBypassPolicy(result.approvalPolicies);
      const withPreferred = {
        ...result,
        ...(authMethods ? { authMethods } : {}),
        ...(approvalPolicies ? { approvalPolicies } : {}),
      };
      if (!withPreferred.models?.length) return withPreferred;
      // Native config options own both model IDs and their effort values whenever
      // at least one model advertises native thought-level options.
      const hasNativeEfforts =
        Boolean(withPreferred.efforts?.length) ||
        Object.values(withPreferred.modelEfforts ?? {}).some((efforts) => efforts.length > 0);
      if (hasNativeEfforts) {
        return withPreferred;
      }
      const normalized = buildAntigravityAcpModelCapabilities(withPreferred.models);
      return {
        ...withPreferred,
        models: normalized.models.map((model) => ({
          id: model.id,
          label: model.label,
          ...(model.description ? { description: model.description } : {}),
          ...(model.tooltipDescription ? { tooltipDescription: model.tooltipDescription } : {}),
        })),
        efforts: normalized.efforts,
        modelEfforts: normalized.modelEfforts,
        ...(normalized.defaultEffort ? { defaultEffort: normalized.defaultEffort } : {}),
      };
    },
    // `acp-generic` falls back to synthetic Supervised / Auto Approve when an
    // adapter omits bypass, whereas `normalizeProbeResult` appends synthetic
    // Bypass Permissions (`never`) whenever Google's server omits it.
    synthesizeApprovalPolicies: false,
    // Bypass Permissions runs on Antigravity's own Turbo posture: the server
    // auto-approves tool calls (still blocking its command denylist and
    // honoring admin review) instead of Poracode answering each request.
    // `agy acp` exposes it only as a launch flag, never as a session mode.
    nativeFullBypassLaunchArgs: ["--dangerously-skip-permissions"],
    // `agy acp` omits MCP capabilities from initialize even though it
    // successfully connects to and invokes HTTP MCP servers.
    assumedMcpCapabilities: { http: true },
    providerMetadataFromProbe: antigravityProviderMetadataFromProbe,
    // `agy acp` rejects unauthenticated `session/new`; a successful probe is
    // positive proof of the shared agy sign-in.
    sessionProbeProvesAuthentication: true,
    promptSteering: ANTIGRAVITY_ACP_PROMPT_STEERING,
    goalCommandMapper: mapAntigravityGoalSlashCommand,
    sessionBehavior: ANTIGRAVITY_ACP_SESSION_BEHAVIOR,
    // Antigravity multiplexes background-task reports through assistant text,
    // emits hidden `/goal` completion markers, and reports file reads as
    // finished only at end of turn; all three live here so the shared mapper
    // stays provider-agnostic.
    textStreamExtension: createAntigravityAcpExtension(),
    sessionUpdateTransform: transformAntigravitySessionUpdate,
    attachSession: (session, input) => {
      const bridge = attachAntigravitySubagentBridge(session, input.projectLocation);
      attachAntigravityTurnHold(session, { readSteps: () => bridge.readParentTranscriptSteps() });
    },
    // agy_acp_server holds session/prompt open until every background task
    // exits. The transcript detector attached above is the primary
    // end-of-reply boundary; this stderr diagnostic is the second, exact when
    // the server emits it. See ./acpTurnHold.ts.
    stderrTurnSignalParser: parseAntigravityAcpTurnSignal,
    isDroppedSessionError: isAntigravityDroppedSessionError,
  });
}

function terminalRuntimeCapabilities(capabilities: AgentCapability): AgentCapability {
  const { presentationCapabilities: _presentationCapabilities, ...base } = capabilities;
  return {
    ...base,
    runtimeLabel: "CLI",
    liveInputMode: "terminal",
    presentationMode: "terminal",
    presentationModes: ["terminal"],
    mcpScope: { terminal: capabilities.mcpScope?.terminal ?? "none" },
  };
}

const ANTIGRAVITY_ACP_BYPASS_POLICY = { id: "never", label: "Trusted" } as const;

/**
 * Built-in `agy acp` advertises `default`, `accept-edits`, `auto`, and `plan`,
 * without a native `yolo`/`never` mode. Append Poracode's synthetic `never`
 * policy whenever the server advertises modes without a full-bypass option so
 * the picker exposes Trusted, new chats default to it instead of
 * `default`, and unattended runs (Crews, schedules, Home scope) auto-approve
 * `session/request_permission` through `AcpSessionRequests`.
 */
function withAntigravityAcpBypassPolicy(
  policies: AgentCapability["approvalPolicies"] | undefined,
): AgentCapability["approvalPolicies"] | undefined {
  if (!policies || policies.length === 0) return policies;
  if (policies.some((policy) => isFullBypassApprovalPolicy(policy.id))) return policies;
  return [...policies, ANTIGRAVITY_ACP_BYPASS_POLICY];
}

/**
 * Chat's permission modes come from `agy acp` (`Default` / `Accept edits` /
 * `Auto`, plus Poracode's synthetic `Trusted` -> `never`), and
 * their ids are not the CLI's — ACP uses `never` where `agy` CLI names the
 * same posture `yolo`. The root status keeps the CLI's capabilities, and
 * `capabilitiesForPresentation` only overwrites the keys the GUI override
 * actually declares, so without declaring these two the CLI's `yolo` default
 * leaks onto a surface that never advertised it — the composer then renders
 * the raw id and drafts open with no valid selection.
 *
 * The Auto posture is declared here too. The Chat runtime variant is built
 * from the `agy acp` probe alone and inherits nothing from the CLI status, so
 * without it pickers classify `auto` as a restricted mode and hide it.
 */
function acpApprovalDefaults(
  policies: AgentCapability["approvalPolicies"],
): Pick<AgentCapability, "defaultApprovalPolicy" | "bypassPermissions" | "autoApproval"> {
  // Empty means the GUI inherits the root's policy list, so its default and
  // bypass posture must be inherited with it.
  if (policies.length === 0) return {};
  const bypass = resolveUnrestrictedPermissionConfig({
    approvalPolicies: policies,
    sandboxModes: [],
  }).approvalPolicy;
  const auto = defaultAntigravityCapabilities.autoApproval;
  return {
    defaultApprovalPolicy: bypass ?? policies[0]!.id,
    ...(bypass ? { bypassPermissions: { approvalPolicy: bypass } } : {}),
    ...(auto && policies.some((policy) => policy.id === auto.approvalPolicy)
      ? { autoApproval: auto }
      : {}),
  };
}

function acpRuntimeCapabilities(capabilities: AgentCapability): AgentCapability {
  const { presentationCapabilities: _presentationCapabilities, ...base } =
    capabilitiesForPresentation(capabilities, "gui");
  const approvalPolicies =
    withAntigravityAcpBypassPolicy(base.approvalPolicies) ?? base.approvalPolicies;
  return {
    ...base,
    approvalPolicies,
    ...acpApprovalDefaults(approvalPolicies),
    // Antigravity has one Chat runtime. Keep its picker identity canonical
    // ("Antigravity") instead of exposing the transport detail as a suffix.
    runtimeLabel: "ACP",
    showRuntimeLabelInPicker: false,
    supportsOneShot: false,
    liveInputMode: "server",
    presentationMode: "gui",
    presentationModes: ["gui"],
    threadTitleCommands: [ANTIGRAVITY_GOAL_THREAD_TITLE_COMMAND],
    mcpScope: { ...base.mcpScope, gui: "launch" },
  };
}

export function applyAntigravityAcpStatus(
  cliStatus: AgentStatus,
  acpStatus: AgentStatus | undefined,
): AgentStatus {
  const cliInstalled = cliStatus.installed;
  const acpInstalled = acpStatus?.installed === true;
  const terminalCapabilities = terminalRuntimeCapabilities(cliStatus.capabilities);
  const guiCapabilities = acpRuntimeCapabilities(
    acpStatus?.capabilities ?? {
      ...cliStatus.capabilities,
      models: [],
      efforts: [],
      modelEfforts: {},
      modes: ["agent"],
      approvalPolicies: [],
      sandboxModes: [],
      supportsResume: false,
      supportsOneShot: false,
      supportsDirectInput: true,
      liveInputMode: "server",
      presentationMode: "gui",
      presentationModes: ["gui"],
      settingDefs: [],
    },
  );
  const {
    loginCommand: _cliLoginCommand,
    preferTerminalLogin: _cliPreferTerminalLogin,
    authMethods: _cliAuthMethods,
    authLogoutSupported: _cliAuthLogoutSupported,
    acpSessionEstablished: _cliSessionEstablished,
    providerMetadata: _cliProviderMetadata,
    ...cliBaseStatus
  } = cliStatus;
  const rootCapabilities: AgentCapability = cliInstalled
    ? {
        ...cliStatus.capabilities,
        presentationModes: acpInstalled ? ["terminal", "gui"] : ["terminal"],
        mcpScope: {
          ...cliStatus.capabilities.mcpScope,
          ...(acpInstalled ? { gui: "launch" as const } : {}),
        },
        ...(acpInstalled ? { presentationCapabilities: { gui: guiCapabilities } } : {}),
      }
    : {
        ...guiCapabilities,
        presentationModes: acpInstalled ? ["gui"] : [],
        ...(acpInstalled ? { presentationCapabilities: { gui: guiCapabilities } } : {}),
      };
  // Supervisor consumers gate on the root `authState`, and the supervisor's
  // child lane runs through the CLI one-shot — so while the CLI is installed
  // the root state is the CLI's, and an installed-but-not-signed-in chat
  // server cannot demote a signed-in CLI to "missing". Per-surface truth
  // lives in `presentationAuthStates`/`runtimeVariants`; the root login fields
  // below keep preferring the chat runtime.
  const rootAuthState = cliInstalled ? cliStatus.authState : (acpStatus?.authState ?? "missing");
  const preferredStatus = acpInstalled ? acpStatus : cliStatus;
  const merged: AgentStatus = {
    ...cliBaseStatus,
    installed: cliInstalled || acpInstalled,
    authState: rootAuthState,
    capabilities: rootCapabilities,
    presentationAuthStates: {
      ...(cliInstalled ? { terminal: cliStatus.authState } : {}),
      ...(acpInstalled && acpStatus ? { gui: acpStatus.authState } : {}),
    },
    presentationAuthUsesProviderLogin: {
      ...(cliInstalled ? { terminal: true } : {}),
      ...(acpInstalled ? { gui: true } : {}),
    },
    runtimeVariants: {
      cli: {
        presentationMode: "terminal",
        installed: cliInstalled,
        ...(cliStatus.version ? { version: cliStatus.version } : {}),
        authState: cliStatus.authState,
        authUsesProviderLogin: true,
        ...(cliStatus.loginCommand ? { loginCommand: cliStatus.loginCommand } : {}),
        ...(cliStatus.preferTerminalLogin !== undefined
          ? { preferTerminalLogin: cliStatus.preferTerminalLogin }
          : {}),
        ...(cliStatus.authMethods ? { authMethods: cliStatus.authMethods } : {}),
        ...(cliStatus.authLogoutSupported ? { authLogoutSupported: true } : {}),
        ...(cliStatus.providerMetadata ? { providerMetadata: cliStatus.providerMetadata } : {}),
        capabilities: terminalCapabilities,
      },
      acp: {
        presentationMode: "gui",
        installed: acpInstalled,
        ...(acpStatus?.version ? { version: acpStatus.version } : {}),
        authState: acpStatus?.authState ?? "missing",
        authUsesProviderLogin: true,
        ...(acpStatus?.loginCommand ? { loginCommand: acpStatus.loginCommand } : {}),
        ...(acpStatus?.preferTerminalLogin !== undefined
          ? { preferTerminalLogin: acpStatus.preferTerminalLogin }
          : {}),
        ...(acpStatus?.authMethods ? { authMethods: acpStatus.authMethods } : {}),
        ...(acpStatus?.authLogoutSupported ? { authLogoutSupported: true } : {}),
        ...(acpStatus?.providerMetadata ? { providerMetadata: acpStatus.providerMetadata } : {}),
        capabilities: guiCapabilities,
      },
    },
    ...(preferredStatus?.loginCommand ? { loginCommand: preferredStatus.loginCommand } : {}),
    ...(preferredStatus?.preferTerminalLogin !== undefined
      ? { preferTerminalLogin: preferredStatus.preferTerminalLogin }
      : {}),
    ...(preferredStatus?.authMethods ? { authMethods: preferredStatus.authMethods } : {}),
    ...(preferredStatus?.authLogoutSupported ? { authLogoutSupported: true } : {}),
    ...(preferredStatus?.acpSessionEstablished ? { acpSessionEstablished: true } : {}),
    ...(preferredStatus?.providerMetadata
      ? { providerMetadata: preferredStatus.providerMetadata }
      : {}),
  };

  if (cliInstalled) return merged;
  const {
    executablePath: _executablePath,
    update: _update,
    loginCommand: _loginCommand,
    preferTerminalLogin: _preferTerminalLogin,
    ...acpOnly
  } = merged;
  return {
    ...acpOnly,
    ...(acpStatus?.executablePath ? { executablePath: acpStatus.executablePath } : {}),
    ...(acpStatus?.version ? { version: acpStatus.version } : {}),
    ...(acpStatus?.loginCommand ? { loginCommand: acpStatus.loginCommand } : {}),
  };
}
