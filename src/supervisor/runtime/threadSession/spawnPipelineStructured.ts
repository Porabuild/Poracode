import {
  assertProviderRuntimeSelection,
  normalizeProviderRuntimeSelection,
} from "@/shared/providerRuntimeSelection";
import {
  type AgentKind,
  type McpLaunchSnapshot,
  type ProjectLocation,
  type ResolvedMcpServer,
  type SessionRef,
  type ThreadConfig,
  type ThreadPresentationMode,
  resolveLaunchPluginOverrides,
} from "@/shared/contracts";
import type { McpThreadIdentity } from "@/shared/browserMcpThread";
import {
  assertAgentLaunchAllowed,
  MockAgentLaunchBlockedError,
} from "@/supervisor/agentLaunchGuard";
import {
  type AgentAdapter,
  type StructuredSessionHandle,
  StructuredSessionUnavailableError,
} from "../../agents/base";
import { captureSupervisorException } from "../../diagnostics/sentry";
import { bindHostDiagnosticsReader } from "../../lsp/hostDiagnosticsReader";
import { launchMayReceiveContextSteers } from "../crewLeadEditNudge";
import type { ApprovedThreadWorkspaceScope } from "../sessionTypes";
import { assertWorkspaceLaunchSupported } from "../workspaceScope";
import type { ThreadSessionManagerOptions } from "./managerOptions";
import {
  hasCrossagentsMcp,
  resolveMcpLaunchConfig,
  resolveMcpServersForLaunch,
  type SpawnPipelineMcpContext,
} from "./spawnPipelineMcp";
import {
  StructuredRuntimeDiagnosticError,
  structuredRuntimeFeatureArea,
} from "./structuredRuntimeDiagnosticError";

/**
 * The slice of `SpawnPipelineContext` the structured-runtime launch wiring
 * needs. `SpawnPipelineContext` satisfies it structurally.
 */
export interface SpawnPipelineStructuredContext extends SpawnPipelineMcpContext {
  options: SpawnPipelineMcpContext["options"] &
    Pick<ThreadSessionManagerOptions, "resolvePluginLaunchContributions" | "readHostDiagnostics">;
}

export interface CreateStructuredRuntimeSessionInput {
  adapter: AgentAdapter;
  threadId: string;
  agentKind: AgentKind;
  projectLocation: ProjectLocation;
  config: ThreadConfig;
  mcpServers: readonly ResolvedMcpServer[];
  mcpIdentity: McpThreadIdentity | undefined;
  mcpLaunchSnapshot: McpLaunchSnapshot;
  sessionRef?: SessionRef;
  presentationMode?: ThreadPresentationMode;
  workspaceScope?: ApprovedThreadWorkspaceScope;
}

/**
 * Create the provider's structured runtime handle for a launch, with the
 * provider boundary normalized and asserted before any process starts. A
 * refused optional helper returns `undefined` so terminal presentation can
 * fall back to its PTY path.
 */
export async function createStructuredRuntimeSession(
  ctx: SpawnPipelineStructuredContext,
  input: CreateStructuredRuntimeSessionInput,
): Promise<StructuredSessionHandle | undefined> {
  const { adapter, threadId, agentKind, projectLocation, mcpIdentity, mcpLaunchSnapshot } = input;
  const { presentationMode, sessionRef, workspaceScope } = input;
  const selection = normalizeProviderRuntimeSelection({
    agentKind,
    config: input.config,
    ...(sessionRef ? { sessionRef } : {}),
    ...(presentationMode ? { presentationMode } : {}),
  });
  assertProviderRuntimeSelection(selection);
  const config = selection.config;
  assertWorkspaceLaunchSupported(workspaceScope, adapter, presentationMode);
  if (!adapter.createStructuredSession) {
    return undefined;
  }
  // Mock-QA enforcement: refuse every structured provider session (ACP,
  // vendor SDKs, app-servers alike) before the adapter can spawn its process.
  assertAgentLaunchAllowed("thread-structured");
  try {
    const handle = await adapter.createStructuredSession({
      threadId,
      projectLocation,
      ...(workspaceScope ? { additionalDirectories: workspaceScope.additionalDirectories } : {}),
      config,
      agentSettings: ctx.resolveAgentSettings(adapter, projectLocation),
      ...(adapter.baseSpawnEnv ? { baseSpawnEnv: adapter.baseSpawnEnv } : {}),
      ...(mcpIdentity ? { mcpIdentity } : {}),
      ...(input.mcpServers.length > 0 ||
      adapter.capabilities.mcpConfigSource === "agentSettings" ||
      adapter.poolsDirectoryMcp === true
        ? { mcpServers: input.mcpServers }
        : {}),
      resolveMcpServersForTurn: async (turnConfig, isCurrent) => {
        if (!isCurrent()) return [];
        const turnPluginOverrides = resolveLaunchPluginOverrides(
          mcpLaunchSnapshot.projectPluginOverrides,
          turnConfig.pluginOverrides,
        );
        const contributions = await ctx.options.resolvePluginLaunchContributions?.(
          projectLocation,
          agentKind,
          {
            includeExternalServers: false,
            ...(turnPluginOverrides ? { pluginOverrides: turnPluginOverrides } : {}),
          },
        );
        if (!isCurrent()) return [];
        const snapshot = {
          ...mcpLaunchSnapshot,
          pluginBuiltInMcpServerIds:
            contributions?.builtInMcpServerIds ?? mcpLaunchSnapshot.pluginBuiltInMcpServerIds ?? [],
        };
        const servers = await resolveMcpServersForLaunch(ctx, {
          location: projectLocation,
          config: resolveMcpLaunchConfig(
            ctx,
            turnConfig,
            snapshot,
            adapter,
            threadId,
            projectLocation,
            presentationMode ?? adapter.capabilities.presentationMode,
          ),
          mcpLaunchSnapshot: snapshot,
          ...(mcpIdentity ? { identity: mcpIdentity } : {}),
          crossagentThreadId: threadId,
          adapter,
          isCurrent,
          ...(presentationMode ? { presentationMode } : {}),
        });
        const session = ctx.sessions.get(threadId);
        if (session && isCurrent()) {
          session.crossagentsMcpAttached = hasCrossagentsMcp(servers);
        }
        return servers;
      },
      ...(sessionRef ? { sessionRef } : {}),
      ...(presentationMode ? { presentationMode } : {}),
      ...(launchMayReceiveContextSteers(
        presentationMode ?? adapter.capabilities.presentationMode,
        hasCrossagentsMcp(input.mcpServers),
      )
        ? { mayReceiveContextSteers: true }
        : {}),
      ...(ctx.options.readHostDiagnostics
        ? {
            readHostDiagnostics: bindHostDiagnosticsReader(
              projectLocation,
              ctx.options.readHostDiagnostics,
            ),
          }
        : {}),
    });
    if (workspaceScope?.additionalDirectories.length && !handle)
      throw new Error("Qualified workspace factory returned no structured session.");
    return handle;
  } catch (error) {
    // These refusals carry an actionable message authored for the caller.
    if (
      error instanceof MockAgentLaunchBlockedError ||
      error instanceof StructuredSessionUnavailableError
    ) {
      throw error;
    }
    console.error("[supervisor] structured session creation failed:", error);
    const diagnosticError = new StructuredRuntimeDiagnosticError(
      "session-creation",
      agentKind,
      error,
    );
    if (workspaceScope?.additionalDirectories.length || presentationMode === "gui") {
      // The startThread IPC boundary owns GUI startup failures. Throw one
      // privacy-safe classified error instead of capturing here and then
      // manufacturing a second "does not support GUI" failure below.
      throw diagnosticError;
    }
    // Terminal presentation can safely fall back to its PTY path when the
    // optional structured helper cannot be created, so report once here.
    captureSupervisorException(diagnosticError, {
      "poracode.feature_area": structuredRuntimeFeatureArea("session-creation"),
      ...(presentationMode ? { "poracode.presentation": presentationMode } : {}),
      "poracode.provider": agentKind,
      "poracode.runtime_kind": "structured",
    });
    return undefined;
  }
}
