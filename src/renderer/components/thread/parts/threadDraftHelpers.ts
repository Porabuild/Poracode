import type {
  AgentCapability,
  AgentStatus,
  ProjectDraftConfig,
  ProviderDraftConfig,
  ThreadConfig,
  ThreadPresentationMode,
} from "@/shared/contracts";
import type { GitStatusResult, GitSwitchBranchResult } from "@/shared/contracts/git";
import type { BuiltInMcpServerId } from "@/shared/contracts/mcpServer";
import type { ThreadCrewBinding } from "@/shared/crew";
import type { ProviderModelPreference } from "@/shared/settings";
import { isRetiredPickerKind } from "@/renderer/components/providers/providerManifest";
import { launchSelectionFields, resolveApprovalPolicyValue } from "../threadDraftViewHelpers";

/**
 * The providers a new-thread draft may offer: installed, not retired from the
 * picker, able to present somewhere, enabled in settings, and GUI-capable when
 * the surface is a chat-only composer.
 */
export function installedDraftAgents(
  agentStatuses: readonly AgentStatus[],
  input: { disabledAgents: readonly string[]; chatOnly: boolean | undefined },
): AgentStatus[] {
  return agentStatuses.filter(
    (status) =>
      status.installed &&
      !isRetiredPickerKind(status.kind) &&
      status.capabilities.presentationModes?.length !== 0 &&
      !input.disabledAgents.includes(status.kind) &&
      (!input.chatOnly ||
        (status.capabilities.presentationModes ?? [status.capabilities.presentationMode]).includes(
          "gui",
        )),
  );
}

export function agentSupportsPresentation(
  agent: AgentStatus,
  presentationMode: ThreadPresentationMode,
): boolean {
  return (agent.capabilities.presentationModes ?? [agent.capabilities.presentationMode]).includes(
    presentationMode,
  );
}

/**
 * The exact initial config for an isolated selection (e.g. Side Chat): its own
 * empty/false carriers and selection binding survive, while the crew binding
 * belongs to the draft record rather than the provider config.
 */
export function isolatedSelectionDraftConfig(config: ThreadConfig): ProviderDraftConfig {
  const { crew: _crew, ...initialConfig } = config;
  return {
    model: initialConfig.model ?? "",
    effort: initialConfig.effort ?? "",
    ...(initialConfig.contextSize !== undefined ? { contextSize: initialConfig.contextSize } : {}),
    ...(initialConfig.fast !== undefined ? { fast: initialConfig.fast } : {}),
    ...(initialConfig.thinking !== undefined ? { thinking: initialConfig.thinking } : {}),
    mode: initialConfig.mode ?? "agent",
    approvalPolicy: initialConfig.approvalPolicy ?? "",
    approvalsReviewer: initialConfig.approvalsReviewer ?? "",
    sandboxMode: initialConfig.sandboxMode ?? "",
    ...(initialConfig.runtimeVariant ? { runtimeVariant: initialConfig.runtimeVariant } : {}),
    ...(initialConfig.selectionBinding ? { selectionBinding: initialConfig.selectionBinding } : {}),
  };
}

/**
 * The empty draft a project opens with: last-used runtime/context for the
 * resolved provider, never a model — the catalog effect resolves that once
 * capabilities are known.
 */
export function initialDraftConfig(input: {
  lastDraftConfig: ProjectDraftConfig | undefined;
  preferredAgentKind: AgentStatus["kind"] | undefined;
  isHomeScope: boolean;
  providerConfigs: Record<string, ProviderDraftConfig>;
}): ProviderDraftConfig {
  const { lastDraftConfig, preferredAgentKind, isHomeScope, providerConfigs } = input;
  const initialContext =
    lastDraftConfig &&
    lastDraftConfig.agentKind === preferredAgentKind &&
    lastDraftConfig.contextSize
      ? lastDraftConfig.contextSize
      : !preferredAgentKind || isHomeScope
        ? undefined
        : providerConfigs[preferredAgentKind]?.contextSize;
  const initialRuntime =
    lastDraftConfig?.agentKind === preferredAgentKind
      ? lastDraftConfig?.runtimeVariant
      : preferredAgentKind && !isHomeScope
        ? providerConfigs[preferredAgentKind]?.runtimeVariant
        : undefined;
  return {
    model: "",
    effort: "",
    ...(initialRuntime ? { runtimeVariant: initialRuntime } : {}),
    ...(initialContext !== undefined ? { contextSize: initialContext } : {}),
    mode: "agent",
    approvalPolicy: "",
    approvalsReviewer: "",
    sandboxMode: "",
  };
}

/** Plan is a per-thread choice, so a remembered project draft stores `agent`. */
export function rememberedProjectDraftConfig(config: ProjectDraftConfig): ProjectDraftConfig {
  return config.mode === "plan" ? { ...config, mode: "agent" } : config;
}

/** The app-wide per-model memory for one provider config. */
export function providerModelPreferenceFromConfig(
  config: ProviderDraftConfig,
): ProviderModelPreference {
  return {
    ...(config.effort ? { effort: config.effort } : {}),
    ...(config.fast !== undefined ? { fast: config.fast } : {}),
  };
}

/** A home scope and the chat-only composer never launch into a worktree. */
export function draftWorktreeMode(input: {
  isHomeScope: boolean;
  chatOnly: boolean | undefined;
  worktreeMode: boolean;
}): boolean {
  return input.isHomeScope || input.chatOnly ? false : input.worktreeMode;
}

/** Paint a completed branch switch immediately instead of awaiting the watcher. */
export function branchSwitchStatusPatch(
  result: GitSwitchBranchResult,
): Pick<GitStatusResult, "branch" | "tracking" | "ahead" | "behind"> {
  return {
    branch: result.branch,
    tracking: result.tracking,
    ahead: result.ahead,
    behind: result.behind,
  };
}

/** Approval ids only resolve once the provider advertises a catalog. */
export function draftLaunchApprovalPolicy(
  agent: AgentStatus | undefined,
  preferred: string,
): string {
  return agent?.capabilities.approvalPolicies.length
    ? resolveApprovalPolicyValue(agent, preferred)
    : preferred;
}

/** One-off `@`-mentions for this draft, keyed by built-in MCP server id. */
export function draftMcpMentions(input: {
  browser: boolean;
  crossagents: boolean;
  chrome: boolean;
  computerUse: boolean;
}): Partial<Record<BuiltInMcpServerId, boolean>> {
  return {
    browser: input.browser,
    crossagents: input.crossagents,
    chrome: input.chrome,
    "computer-use": input.computerUse,
  };
}

/**
 * The complete config a draft hands to launch: selection carriers resolved
 * against the active surface, per-draft choices, MCP mentions, and the crew
 * binding (including an explicit clear).
 */
export function draftLaunchConfig(input: {
  draftConfig: ProviderDraftConfig;
  capabilities: AgentCapability | undefined;
  runtimeVariant: ThreadConfig["runtimeVariant"];
  workflows: boolean;
  supportsWorkflows: boolean | undefined;
  mode: ThreadConfig["mode"];
  approvalPolicy: string;
  approvalsReviewer: string;
  sandboxMode: string;
  mcpConfig: Partial<
    Pick<ThreadConfig, "browserMcp" | "crossagentMcp" | "chromeMcp" | "computerUse">
  >;
  crew: ThreadCrewBinding | undefined;
  crewExplicitlyCleared: boolean;
}): ThreadConfig {
  return {
    ...launchSelectionFields(input.draftConfig, input.capabilities),
    ...(input.runtimeVariant ? { runtimeVariant: input.runtimeVariant } : {}),
    ...(input.workflows && input.supportsWorkflows ? { workflows: true } : {}),
    ...(input.mode ? { mode: input.mode } : {}),
    ...(input.approvalPolicy ? { approvalPolicy: input.approvalPolicy } : {}),
    ...(input.approvalsReviewer ? { approvalsReviewer: input.approvalsReviewer } : {}),
    ...(input.sandboxMode ? { sandboxMode: input.sandboxMode } : {}),
    ...input.mcpConfig,
    ...(input.crew ? { crew: input.crew } : input.crewExplicitlyCleared ? { crew: null } : {}),
  };
}
