import type { SupervisorEvent } from "@/shared/ipc";
import type {
  AgentKind,
  BuiltInMcpServerId,
  McpServer,
  ResolvedMcpServer,
  ProjectLocation,
  PromptSegment,
  ThreadServerRequestId,
  ThreadPresentationMode,
} from "@/shared/contracts";
import type { CrossagentMcpHttpConfig } from "@/supervisor/agents/crossagentMcp";
import type { RegisterCrossagentThreadOptions } from "@/supervisor/crossagentMcp/CrossagentMcpIngress";
import type { WslHostAccessResolver } from "@/supervisor/wsl/hostAccess";
import type { DirtySetSnapshot } from "../../git/dirtySetSnapshot";
import type { HostResourceAdmission } from "../hostResourceAdmission";
import type { MemberRunActivity } from "../shellEditTracker";
import type { AgentAdapter, AgentNativePlugin } from "../../agents/base";
import type { WindowsShellPreference } from "../../shellPreference";
import type { HostDiagnosticsSnapshot } from "@/shared/lsp";
import type { TerminalPtyFactory } from "../../pty/managedPty";

export interface ThreadSessionManagerOptions {
  /** Stage exact foreign mentions; they remain unreadable until admission. */
  grantCrossHostThreadReads?(
    threadId: string,
    segments: readonly PromptSegment[],
    sourceItemId: string,
    grantId: string,
  ): Promise<void>;
  activateCrossHostThreadReads?(threadId: string, grantId: string): void;
  revokeCrossHostThreadReads?(threadId: string, grantId: string): Promise<void>;
  /**
   * Broadcast one supervisor event. Canonical envelopes may carry the buffer's
   * exact byte estimate so the sender's credit ledger charges the same value
   * the buffer gated on (one estimate, no re-serialization drift).
   */
  emit(event: SupervisorEvent, meta?: { estimatedBytes?: number }): void;
  isDev: boolean;
  logsDir: string;
  settingsPath: string;
  readDisableCliHookPlugin(): boolean;
  adapters: Map<AgentKind, AgentAdapter>;
  /** Platform PTY owner; absent uses the execd PTY bridge route. */
  createPty?: TerminalPtyFactory;
  resolveWindowsShell(runtime?: "preferred" | "powershell"): WindowsShellPreference;
  /** Warm native shell discovery before the synchronous launch resolver runs. */
  prepareWindowsShellResolution?(): Promise<void>;
  /** Live host diagnostics for the exact execution location; unavailable is distinct from empty. */
  readHostDiagnostics?(
    location: ProjectLocation,
    signal: AbortSignal,
  ): Promise<HostDiagnosticsSnapshot | undefined>;
  /**
   * Optional: the supervisor's one host execution-slot owner. When absent (unit
   * harnesses), the manager creates its own explicit-unlimited owner so
   * counting/retirement semantics are still exercised.
   */
  admission?: HostResourceAdmission;
  /**
   * Optional: bounded structured-disposal join deadline used by retirement.
   * Production uses the shared lifecycle constant; focused harnesses tighten
   * it so a permanently hanging provider disposal is exercised without a
   * multi-second wait. The deadline never cancels the disposal.
   */
  structuredDisposalTimeoutMs?: number;
  /**
   * Optional: remaining canonical bytes the host will credit right now
   * (sender ledger window). When a negotiated credit window is active, the
   * canonical event buffer holds rather than emitting past it; absent (legacy
   * host), the static buffer bounds apply.
   */
  canonicalCapacity?(): number;
  /**
   * Optional: provides CLI hook plugin ingress env vars + extra CLI args injected
   * into every agent PTY spawn. The supervisor boots a single
   * `HookIngress` and exposes this hook so the manager doesn't depend on
   * `node:http` itself.
   */
  resolvePluginEnvForSpawn?(input: {
    threadId: string;
    agentKind: AgentKind;
    projectLocation: ProjectLocation;
    mcpServers?: readonly ResolvedMcpServer[];
  }): Promise<{ env: Record<string, string>; extraArgs: string[] } | undefined>;
  wslBridge?: {
    ensureBridge(distro: string): Promise<{ baseUrl: string; secret: string } | undefined>;
  };
  /**
   * Optional: Crossagents MCP hooks. When a thread launches with
   * `config.crossagentMcp === true`, the manager registers it with the ingress
   * and threads the resulting http config into the structured session / launch
   * options. An explicit parent interrupt cancels every live child run —
   * foreground, background, and in-flight continuations — and fences queued
   * workflow stages while retaining run receipts and the parent registration.
   * Its promise rejects when a child retirement cannot be confirmed, so the next
   * Stop can retry the same custody. Close cancels everything, evicts receipts,
   * and unregisters the thread. All heavy lifting lives in the crossagentMcp
   * module — these are thin hooks only.
   */
  crossagentMcp?: {
    register(
      threadId: string,
      disabledTools?: readonly string[],
      options?: RegisterCrossagentThreadOptions,
    ): CrossagentMcpHttpConfig | undefined;
    registerProviderSession(
      threadId: string,
      disabledTools?: readonly string[],
      options?: RegisterCrossagentThreadOptions,
    ): CrossagentMcpHttpConfig | undefined;
    unregister(threadId: string): void;
    interrupt(threadId: string): Promise<void>;
    cancelAll(threadId: string): void;
    /**
     * Try to route a server-request resolution to a subagent child run. Returns
     * `true` when the id belonged to a subagent (namespaced under a run) and was
     * handled; `false` to fall through to the normal session resolve path.
     */
    resolveChildRequest(
      requestId: ThreadServerRequestId,
      response: unknown,
      parentThreadId: string,
      requirePending?: boolean,
    ): Promise<boolean>;
    /**
     * Member runs of a lead thread: how many hold work now and how many ever
     * started. Lets crew lead edit tracking rule out worktree changes a member
     * could have made; absent, shell edits are not tracked.
     */
    memberRunActivity?(threadId: string): MemberRunActivity;
  };
  /**
   * Optional: fingerprints a worktree's dirty set (see `readDirtySetSnapshot`)
   * so a crew lead's shell-command edits can be noticed; absent, only
   * provider-reported file edits count.
   */
  readDirtySetSnapshot?(location: ProjectLocation): Promise<DirtySetSnapshot | undefined>;
  /**
   * Optional: resolves how a WSL distro reaches host-bound services (NAT
   * gateway IP vs. mirrored-mode loopback) so built-in MCP URLs can be
   * rewritten — or left as-is — for agents launched inside a WSL distro.
   * Windows-only in practice; absent/undefined on macOS/Linux, which makes the
   * WSL rewrite path inert.
   */
  wslHostAccess?: WslHostAccessResolver;
  /**
   * Optional: prepares shared OAuth for user-configured HTTP/SSE servers before
   * provider config is built. Only providers qualified for deferred authorization
   * receive a relay; otherwise credentials are ready before native connection.
   */
  applyMcpServerAuthorization?(
    servers: McpServer[],
    location: ProjectLocation,
    options: { defer: boolean },
  ): Promise<McpServer[]>;
  /** Skills and MCPs contributed by enabled Agent Plugins for one provider launch. */
  resolvePluginLaunchContributions?(
    projectLocation: ProjectLocation,
    agentKind: AgentKind,
    options?: {
      includeExternalServers: boolean;
      pluginOverrides?: Record<string, boolean>;
      /** Inspect explicit skill metadata through the adapter captured for this session's launch. */
      nativePluginAdapter?: Pick<AgentAdapter, "listNativePlugins">;
    },
  ): Promise<{
    mcpServers: McpServer[];
    builtInMcpServerIds: BuiltInMcpServerId[];
    nativePlugins: AgentNativePlugin[];
  }>;
  /** Keep provider and app requests on supervisor-owned MCP connections. */
  mcpApps?: {
    prepare(
      threadId: string,
      servers: McpServer[],
      location: ProjectLocation,
      options?: { pooled?: boolean },
    ): Promise<McpServer[]>;
    releaseThread(threadId: string): Promise<void>;
    modelContext(threadId: string): string | undefined;
  };
  /** Wrap disabled tools and unsupported stdio cwd in the same-environment MCP proxy. */
  prepareMcpToolFilters?(
    servers: McpServer[],
    projectLocation: ProjectLocation,
    options?: {
      proxyStdioCwd?: boolean;
      isolateConnectionFailures?: boolean;
      omitInvalidSchemaPatterns?: boolean;
      maxSchemaDepth?: number;
      remoteViaStdio?: boolean;
    },
  ): Promise<McpServer[]>;
  /** Synchronize Poracode-owned provider skill projections before a new agent process starts. */
  prepareSkillsForLaunch?(projectLocation: ProjectLocation, agentKind: AgentKind): Promise<void>;
  /** Enforce plugin skill policy before a segment reaches a provider. */
  filterPluginSkillSegments?(input: {
    pluginOverrides?: Record<string, boolean>;
    agentKind: AgentKind;
    projectLocation: ProjectLocation;
    presentationMode?: ThreadPresentationMode;
    nativePlugins?: readonly AgentNativePlugin[];
    segments: PromptSegment[];
  }): Promise<PromptSegment[]>;
  /**
   * Portable-skills fallback for structured turns: returns inline SKILL.md
   * instructions for skill segments the provider can't load natively, or
   * `undefined` when nothing needs inlining. Must never throw.
   */
  buildSkillTurnInjection?(input: {
    agentKind: AgentKind;
    projectLocation: ProjectLocation;
    segments: readonly PromptSegment[];
    nativePlugins?: readonly AgentNativePlugin[];
  }): Promise<string | undefined>;
  /**
   * Portable-skills fallback for terminal (PTY) turns: replaces skill segments
   * the agent's CLI can't resolve natively with a short path-hint sentence.
   * Must never throw; returns the segments to type.
   */
  rewriteTerminalSkillSegments?(input: {
    agentKind: AgentKind;
    projectLocation: ProjectLocation;
    segments: PromptSegment[];
    nativePlugins?: readonly AgentNativePlugin[];
  }): Promise<PromptSegment[]>;
}
