import { CROSSAGENT_MCP_TIMEOUT_MS } from "@/supervisor/crossagentMcp/waitTiming";
import { APP_CONTROLS_MCP_TIMEOUT_MS } from "@/shared/appControlsMcpTiming";
import { canLeadCrew, threadCrewBinding } from "@/shared/crew";
import {
  applyHomeScopePermissions,
  type UnrestrictedPermissionCapabilities,
} from "@/shared/agents/unrestrictedPermissions";
import {
  type AgentCapability,
  type BuiltInMcpServerId,
  type McpLaunchSnapshot,
  type ProjectLocation,
  type ResolvedMcpServer,
  type ThreadAttention,
  type ThreadConfig,
  type ThreadPresentationMode,
  type ThreadStatus,
  BUILT_IN_MCP_SERVER_NAMES,
  DEFAULT_MCP_SERVER_TIMEOUT_MS,
} from "@/shared/contracts";
import { decodeThreadIdentity, type McpThreadIdentity } from "@/shared/browserMcpThread";
import { targetGuaranteesReadThreadTool } from "@/shared/providerHandoff";
import {
  resolveBrowserMcpHttpConfigForLaunch,
  type BrowserMcpHttpConfig,
} from "@/supervisor/agents/browserMcp";
import {
  resolveCrossagentMcpHttpConfigForLaunch,
  type CrossagentMcpHttpConfig,
} from "@/supervisor/agents/crossagentMcp";
import {
  resolveComputerUseMcpHttpConfigForLaunch,
  type ComputerUseMcpHttpConfig,
} from "@/supervisor/agents/computerUseMcp";
import {
  resolveChromeMcpHttpConfigForLaunch,
  type ChromeMcpHttpConfig,
} from "@/supervisor/agents/chromeMcp";
import {
  resolveAppControlsMcpHttpConfigForLaunch,
  type AppControlsMcpHttpConfig,
} from "@/supervisor/agents/appControlsMcp";
import type { AgentAdapter, AgentLaunchOptions } from "../../agents/base";
import type { SessionRuntime } from "../sessionTypes";
import type { CliHookSessionCoordinator } from "./cliHookPlugin";
import type { ThreadSessionManagerOptions } from "./managerOptions";

/**
 * The slice of {@link SpawnPipelineContext} the MCP launch wiring needs.
 * `SpawnPipelineContext` satisfies this structurally; keeping the surface
 * narrow avoids a value cycle between the pipeline and this module.
 */
export interface SpawnPipelineMcpContext {
  options: Pick<
    ThreadSessionManagerOptions,
    "wslBridge" | "wslHostAccess" | "crossagentMcp" | "readDisableCliHookPlugin"
  >;
  sessions: Map<string, SessionRuntime>;
  cliHookPlugin: Pick<
    CliHookSessionCoordinator,
    "noteCliHookPluginActivity" | "applyCliHookPluginState"
  >;
  resolveAgentSettings(
    adapter: AgentAdapter,
    location?: ProjectLocation,
  ): Record<string, boolean | string>;
}

export function hasCrossagentsMcp(servers: readonly ResolvedMcpServer[]): boolean {
  return servers.some((server) => server.id === "crossagents");
}

/**
 * Per-launch config with plugin-bundled built-in MCPs enabled and globally
 * hard-disabled servers cleared. Together with the `resolve*ForLaunch` gates,
 * this keeps both policies at one provider boundary. The original per-thread
 * config stays on `SessionRuntime`; plugin contributions stay in its launch
 * snapshot for restart and recovery.
 */
export function effectiveLaunchConfig(
  config: ThreadConfig,
  disabledBuiltInMcpServerIds: readonly BuiltInMcpServerId[],
  pluginBuiltInMcpServerIds: readonly BuiltInMcpServerId[] = [],
): ThreadConfig {
  if (disabledBuiltInMcpServerIds.length === 0 && pluginBuiltInMcpServerIds.length === 0) {
    return config;
  }
  const next = { ...config };
  if (config.browserMcp !== false && pluginBuiltInMcpServerIds.includes("browser"))
    next.browserMcp = true;
  if (config.crossagentMcp !== false && pluginBuiltInMcpServerIds.includes("crossagents"))
    next.crossagentMcp = true;
  if (config.computerUse !== false && pluginBuiltInMcpServerIds.includes("computer-use"))
    next.computerUse = true;
  if (config.chromeMcp !== false && pluginBuiltInMcpServerIds.includes("chrome"))
    next.chromeMcp = true;
  if (disabledBuiltInMcpServerIds.includes("browser")) next.browserMcp = false;
  if (disabledBuiltInMcpServerIds.includes("crossagents")) next.crossagentMcp = false;
  if (disabledBuiltInMcpServerIds.includes("computer-use")) next.computerUse = false;
  if (disabledBuiltInMcpServerIds.includes("chrome")) next.chromeMcp = false;
  return next;
}

export function applyCrewCrossagentMcpFlag(
  config: ThreadConfig,
  capabilities: Pick<AgentCapability, "mcpConfigSource" | "crossagentMcpRouting" | "mcpScope">,
  presentationMode: ThreadPresentationMode,
  disabledBuiltInMcpServerIds: readonly BuiltInMcpServerId[],
  crossagentRoutingAvailable: boolean,
): ThreadConfig {
  if (!threadCrewBinding(config)) return config;
  if (disabledBuiltInMcpServerIds.includes("crossagents")) {
    return config.crossagentMcp === false ? config : { ...config, crossagentMcp: false };
  }
  if (!canLeadCrew(capabilities, presentationMode)) return config;
  if (capabilities.mcpConfigSource === "agentSettings" && !crossagentRoutingAvailable) {
    return config;
  }
  return config.crossagentMcp === true ? config : { ...config, crossagentMcp: true };
}

/**
 * Launch config for a workspace: MCP flag gating plus Home-scope unrestricted
 * approval/sandbox so every agent (not just ACP) can read and write anywhere
 * when the session is the projectless Home folder.
 */
export function workspaceLaunchConfig(
  location: ProjectLocation,
  config: ThreadConfig,
  adapter: { capabilities: UnrestrictedPermissionCapabilities },
  disabledBuiltInMcpServerIds: readonly BuiltInMcpServerId[],
  pluginBuiltInMcpServerIds: readonly BuiltInMcpServerId[] = [],
  homeScopeLocation: ProjectLocation = location,
): ThreadConfig {
  return applyHomeScopePermissions(
    homeScopeLocation,
    effectiveLaunchConfig(config, disabledBuiltInMcpServerIds, pluginBuiltInMcpServerIds),
    adapter.capabilities,
  );
}

/**
 * Launch config for providers that declare `mcpConfigSource: "agentSettings"`:
 * the built-in MCP flags come from the provider's saved settings
 * (`sharedSettings.agentSettings[kind]`) instead of the per-thread composer
 * flags. Crossagents remains off unless the provider explicitly supports
 * trusted routing. Pooled GUI runtimes use one provider-session credential;
 * terminal runtimes use their existing per-thread credential.
 */
export function applyAgentSettingsMcpFlags(
  config: ThreadConfig,
  agentSettings: Record<string, boolean | string>,
  disabledBuiltInMcpServerIds: readonly BuiltInMcpServerId[],
  crossagentRoutingAvailable: boolean,
): ThreadConfig {
  return effectiveLaunchConfig(
    {
      ...config,
      browserMcp: agentSettings.browserMcp === true,
      chromeMcp: agentSettings.chromeMcp === true,
      computerUse: agentSettings.computerUse === true,
      crossagentMcp: crossagentRoutingAvailable && agentSettings.crossagentMcp === true,
    },
    disabledBuiltInMcpServerIds,
  );
}

export function usesProviderSessionCrossagentRouting(
  adapter:
    | {
        poolsDirectoryMcp?: boolean | undefined;
        capabilities: {
          presentationMode: ThreadPresentationMode;
          crossagentMcpRouting?: AgentAdapter["capabilities"]["crossagentMcpRouting"];
        };
      }
    | undefined,
  presentationMode: ThreadPresentationMode | undefined,
  crossagentThreadId: string | undefined,
): boolean {
  return (
    adapter?.capabilities.crossagentMcpRouting === "provider-session" &&
    (adapter.poolsDirectoryMcp === true ||
      (presentationMode ?? adapter.capabilities.presentationMode) !== "terminal") &&
    crossagentThreadId !== undefined
  );
}

export function composeResolvedMcpServers(
  snapshot: McpLaunchSnapshot,
  browserMcp: BrowserMcpHttpConfig | undefined,
  crossagentMcp: CrossagentMcpHttpConfig | undefined,
  computerUseMcp: ComputerUseMcpHttpConfig | undefined,
  chromeMcp: ChromeMcpHttpConfig | undefined,
  appControlsMcp: AppControlsMcpHttpConfig | undefined,
): ResolvedMcpServer[] {
  const http = (
    id: BuiltInMcpServerId,
    config:
      | {
          url: string;
          headers: Record<string, string>;
          disabledTools?: readonly string[];
        }
      | undefined,
    timeoutMs = DEFAULT_MCP_SERVER_TIMEOUT_MS,
    approvalMode?: "approve",
  ): ResolvedMcpServer | undefined => {
    const disabledTools = config?.disabledTools ?? snapshot.disabledBuiltInMcpTools?.[id];
    const transport = config
      ? { type: "http" as const, url: config.url, headers: config.headers }
      : undefined;
    return transport
      ? {
          id,
          name: BUILT_IN_MCP_SERVER_NAMES[id],
          timeoutMs,
          transport,
          // Built-in ingresses enforce the launch's tool restrictions themselves.
          directTransport: transport,
          ...(disabledTools && disabledTools.length > 0
            ? { disabledTools: [...disabledTools] }
            : {}),
          ...(approvalMode ? { approvalMode } : {}),
        }
      : undefined;
  };
  return [
    ...snapshot.mcpServers,
    http("browser", browserMcp),
    http("crossagents", crossagentMcp, CROSSAGENT_MCP_TIMEOUT_MS, "approve"),
    http("computer-use", computerUseMcp),
    http("chrome", chromeMcp),
    http("app-controls", appControlsMcp, APP_CONTROLS_MCP_TIMEOUT_MS),
  ].filter((server): server is ResolvedMcpServer => server !== undefined);
}

export function hasThreadMentionTools(
  appControls: AppControlsMcpHttpConfig | undefined,
  snapshot: McpLaunchSnapshot,
  adapter: AgentAdapter,
  presentation: ThreadPresentationMode,
  foreign = false,
): boolean {
  if (
    !appControls ||
    snapshot.disabledBuiltInMcpTools?.["app-controls"]?.includes("read_thread") ||
    !targetGuaranteesReadThreadTool(adapter.capabilities, presentation)
  )
    return false;
  if (!foreign) return true;
  const identity = decodeThreadIdentity(appControls.url);
  return identity.pooled === true
    ? adapter.poolsDirectoryMcp === true
    : !!identity.threadId && !!identity.deviceProof;
}

/** Fold provider-neutral MCP descriptors into every launch path. */
export function composeLaunchOptions(
  ctx: SpawnPipelineMcpContext,
  adapter: AgentAdapter,
  launchOptions: AgentLaunchOptions | undefined,
  mcpServers: readonly ResolvedMcpServer[],
  location?: ProjectLocation,
  threadId?: string,
): AgentLaunchOptions {
  return {
    ...(launchOptions ?? {}),
    agentSettings: ctx.resolveAgentSettings(adapter, location),
    ...(mcpServers.length > 0 ? { mcpServers } : {}),
    ...(threadId
      ? {
          onTerminalStatusUpdate: (change: {
            status: ThreadStatus;
            attention: ThreadAttention;
          }) => {
            if (ctx.options.readDisableCliHookPlugin()) return;
            const target = ctx.sessions.get(threadId);
            if (!target || target.ignoreExit) return;
            target.hasCliHookPluginActivity = true;
            target.lastCliHookPluginActivityAt = Date.now();
            ctx.cliHookPlugin.noteCliHookPluginActivity(target);
            ctx.cliHookPlugin.applyCliHookPluginState(target, change);
          },
        }
      : {}),
  };
}

export async function resolveMcpServersForLaunch(
  ctx: SpawnPipelineMcpContext,
  {
    location,
    config,
    mcpLaunchSnapshot,
    identity,
    crossagentThreadId,
    adapter,
    presentationMode,
    isCurrent,
    appControlsResolution,
    onAppControlsResolved,
  }: {
    location: ProjectLocation;
    config: ThreadConfig;
    mcpLaunchSnapshot: McpLaunchSnapshot;
    identity?: McpThreadIdentity;
    crossagentThreadId?: string;
    adapter?: AgentAdapter;
    presentationMode?: ThreadPresentationMode;
    /** A live resolver must not mutate a retired thread's MCP credentials. */
    isCurrent?: () => boolean;
    appControlsResolution?: { value: AppControlsMcpHttpConfig | undefined };
    onAppControlsResolved?: (config: AppControlsMcpHttpConfig | undefined) => void;
  },
): Promise<ResolvedMcpServer[]> {
  const providerSessionCrossagents = usesProviderSessionCrossagentRouting(
    adapter,
    presentationMode,
    crossagentThreadId,
  );
  if (adapter?.capabilities.mcpConfigSource === "agentSettings") {
    // Provider-level MCP: flags come from the provider's settings page. Drop
    // the general MCP identity; GUI provider-session routing uses its own
    // shared credential, while terminal routing keeps the thread token.
    config = resolveMcpLaunchConfig(
      ctx,
      config,
      mcpLaunchSnapshot,
      adapter,
      crossagentThreadId,
      location,
      presentationMode ?? adapter.capabilities.presentationMode,
    );
    identity = undefined;
    if (adapter.capabilities.crossagentMcpRouting !== "provider-session") {
      crossagentThreadId = undefined;
    }
  }
  const effectiveIdentity = adapter?.poolsDirectoryMcp ? { pooled: true } : identity;
  // P5: these three resolvers are independent; run them together and fence the
  // joined result before any later composition step.
  const [browserMcp, crossagentMcp, appControlsMcp] = await Promise.all([
    resolveBrowserMcpForLaunch(ctx, location, config, mcpLaunchSnapshot, effectiveIdentity),
    crossagentThreadId
      ? resolveCrossagentMcpForLaunch(
          ctx,
          crossagentThreadId,
          location,
          config,
          mcpLaunchSnapshot,
          providerSessionCrossagents,
          adapter?.mcpMaxBlockingCallMs,
        )
      : Promise.resolve(undefined),
    appControlsResolution
      ? Promise.resolve(appControlsResolution.value)
      : resolveAppControlsMcpForLaunch(ctx, location, mcpLaunchSnapshot, effectiveIdentity),
  ]);
  if (isCurrent && !isCurrent()) return [];
  const computerUseMcp = resolveComputerUseMcpForLaunch(
    location,
    config,
    mcpLaunchSnapshot,
    effectiveIdentity,
  );
  const chromeMcp = resolveChromeMcpForLaunch(
    location,
    config,
    mcpLaunchSnapshot,
    effectiveIdentity,
  );
  onAppControlsResolved?.(appControlsMcp);
  return composeResolvedMcpServers(
    mcpLaunchSnapshot,
    browserMcp,
    crossagentMcp,
    computerUseMcp,
    chromeMcp,
    appControlsMcp,
  );
}

export function resolveMcpLaunchConfig(
  ctx: SpawnPipelineMcpContext,
  config: ThreadConfig,
  mcpLaunchSnapshot: McpLaunchSnapshot,
  adapter: AgentAdapter,
  crossagentThreadId?: string,
  location?: ProjectLocation,
  presentationMode: ThreadPresentationMode = adapter.capabilities.presentationMode,
): ThreadConfig {
  const crossagentRoutingAvailable =
    adapter.capabilities.crossagentMcpRouting === "provider-session" &&
    (adapter.poolsDirectoryMcp === true || presentationMode === "gui") &&
    crossagentThreadId !== undefined;
  const withProviderSettings =
    adapter.capabilities.mcpConfigSource === "agentSettings"
      ? applyAgentSettingsMcpFlags(
          config,
          ctx.resolveAgentSettings(adapter, location),
          mcpLaunchSnapshot.disabledBuiltInMcpServerIds,
          crossagentRoutingAvailable,
        )
      : config;
  const effective = effectiveLaunchConfig(
    withProviderSettings,
    mcpLaunchSnapshot.disabledBuiltInMcpServerIds,
    mcpLaunchSnapshot.pluginBuiltInMcpServerIds,
  );
  return applyCrewCrossagentMcpFlag(
    effective,
    adapter.capabilities,
    presentationMode,
    mcpLaunchSnapshot.disabledBuiltInMcpServerIds,
    crossagentRoutingAvailable,
  );
}

export async function resolveBrowserMcpForLaunch(
  ctx: SpawnPipelineMcpContext,
  location: ProjectLocation,
  config: ThreadConfig,
  mcpLaunchSnapshot: McpLaunchSnapshot,
  identity?: McpThreadIdentity,
): Promise<BrowserMcpHttpConfig | undefined> {
  if (mcpLaunchSnapshot.disabledBuiltInMcpServerIds.includes("browser")) return undefined;
  const enabled = config.browserMcp === true;
  if (!enabled) return undefined;
  const cfg = await resolveBrowserMcpHttpConfigForLaunch(location, enabled, ctx.options.wslBridge, {
    ...identity,
    disabledTools: mcpLaunchSnapshot.disabledBuiltInMcpTools?.browser ?? [],
  });
  return cfg;
}

/**
 * Resolve the computer-use MCP http config for a launch when the thread opted
 * in (`config.computerUse === true`). Unlike browser MCP there is no
 * force-disable ctx gate — computer-use scope gating happens in the renderer,
 * so the per-thread config flag is authoritative. The resolver declines for
 * WSL projects by design (computer-use is disabled for WSL). Parallel to
 * `resolveBrowserMcpForLaunch`.
 */
export function resolveComputerUseMcpForLaunch(
  location: ProjectLocation,
  config: ThreadConfig,
  mcpLaunchSnapshot: McpLaunchSnapshot,
  identity?: McpThreadIdentity,
): ComputerUseMcpHttpConfig | undefined {
  const enabled = config.computerUse === true;
  return resolveComputerUseMcpHttpConfigForLaunch(location, enabled, {
    ...identity,
    disabledTools: mcpLaunchSnapshot.disabledBuiltInMcpTools?.["computer-use"] ?? [],
  });
}

/**
 * Resolve the external-Chrome MCP http config for a launch when the thread
 * opted in (`config.chromeMcp === true`). Mirrors
 * {@link resolveComputerUseMcpForLaunch}: the per-thread config flag is
 * authoritative (scope gating lives in the renderer) and the resolver declines
 * for WSL projects by design.
 */
export function resolveChromeMcpForLaunch(
  location: ProjectLocation,
  config: ThreadConfig,
  mcpLaunchSnapshot: McpLaunchSnapshot,
  identity?: McpThreadIdentity,
): ChromeMcpHttpConfig | undefined {
  const enabled = config.chromeMcp === true;
  return resolveChromeMcpHttpConfigForLaunch(location, enabled, {
    ...identity,
    disabledTools: mcpLaunchSnapshot.disabledBuiltInMcpTools?.chrome ?? [],
  });
}

export function resolveAppControlsMcpForLaunch(
  ctx: SpawnPipelineMcpContext,
  location: ProjectLocation,
  mcpLaunchSnapshot: McpLaunchSnapshot,
  identity?: McpThreadIdentity,
): Promise<AppControlsMcpHttpConfig | undefined> {
  // Poracode is attached to every provider. Older clients can still send a
  // saved server disable; only individual tool restrictions apply here.
  return resolveAppControlsMcpHttpConfigForLaunch(location, ctx.options.wslHostAccess, {
    ...identity,
    disabledTools: mcpLaunchSnapshot.disabledBuiltInMcpTools?.["app-controls"] ?? [],
  });
}

/**
 * Resolve the Crossagents MCP http config for a launch when the thread opted
 * in (`config.crossagentMcp === true`). Registers the thread with the ingress
 * (idempotent — reuses an existing token), then rewrites the loopback URL to
 * the WSL → host gateway IP for NAT-mode WSL projects (mirrored-mode WSL and
 * native projects pass through unchanged). Parallel to
 * `resolveBrowserMcpForLaunch`.
 */
export async function resolveCrossagentMcpForLaunch(
  ctx: SpawnPipelineMcpContext,
  threadId: string,
  location: ProjectLocation,
  config: ThreadConfig,
  mcpLaunchSnapshot: McpLaunchSnapshot,
  providerSessionRouting = false,
  maxWaitTimeoutMs?: number,
): Promise<CrossagentMcpHttpConfig | undefined> {
  if (config.crossagentMcp !== true) {
    ctx.options.crossagentMcp?.unregister(threadId);
    return undefined;
  }
  const disabledTools = mcpLaunchSnapshot.disabledBuiltInMcpTools?.crossagents ?? [];
  const options = maxWaitTimeoutMs !== undefined ? { maxWaitTimeoutMs } : undefined;
  const native = providerSessionRouting
    ? options
      ? ctx.options.crossagentMcp?.registerProviderSession(threadId, disabledTools, options)
      : ctx.options.crossagentMcp?.registerProviderSession(threadId, disabledTools)
    : options
      ? ctx.options.crossagentMcp?.register(threadId, disabledTools, options)
      : ctx.options.crossagentMcp?.register(threadId, disabledTools);
  return resolveCrossagentMcpHttpConfigForLaunch(native, location, ctx.options.wslHostAccess);
}
