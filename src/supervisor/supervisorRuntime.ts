import { joinRuntimeShutdown } from "@/shared/joinRuntimeShutdown";
import { McpAuthenticationService } from "./mcp/McpAuthenticationService";
import { HexVoiceService } from "./speech/HexVoiceService";
import { retireMacKeychainCommands } from "./runtime/macKeychainProcess";
import { NativeMcpSetupCoordinator } from "./runtime/nativeMcpSetupCoordinator";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  AgentKind,
  AgentStatus,
  CaptureExperimentSnapshotPayload,
  CaptureExperimentSnapshotResult,
  CloneRepoPayload,
  CloneRepoResult,
  DetectSetupScriptPayload,
  DetectSetupScriptResult,
  GitProjectSnapshotPayload,
  GitProjectSnapshotResult,
  GitPruneWorktreesPayload,
  GitRemoveWorktreePayload,
  GitSyncPayload,
  GitSyncResult,
  JudgeExperimentSnapshotPayload,
  JudgeExperimentSnapshotResult,
  ProjectLocation,
  RemoveExperimentWorktreesPayload,
  RemoveExperimentWorktreesResult,
  RelocateProjectPayload,
  RelocateProjectResult,
} from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import { crossagentRankingPreferences } from "@/shared/crossagentRanking";
import { threadCrewBinding } from "@/shared/crew";
import type { CrossagentRoutingState } from "@/shared/crossagentRanking";
import type { ConfirmCrossagentRoutingOverridePayload } from "@/shared/ipc/procedures/mcp";
import type { ConfirmSupervisorSettingsEditsPayload } from "@/shared/ipc/procedures/settings";
import { msg } from "@/shared/messages";
import { poracodeBaseDirFromEnv, resolvePoracodePaths } from "@/shared/poracodePaths";
import { getProjectFsPath, getWslLocationHostFsPath, joinProjectPosixPath } from "@/shared/wsl";
import {
  setSessionFsBridgeClient,
  setWslProcessBridgeClient,
  resolveLaunchSpec,
  type AgentAdapter,
  type AgentNativePlugin,
} from "./agents/base";
import { setWslAttachmentBridgeClient } from "./runtime/threadAttachments";
import { FileIndexService } from "./fileIndex";
import { GitService, resolveBuiltInWorktreeRoot, type CapturedExperimentSnapshot } from "./git";
import { normalizeWorktreePathForComparison, resolveWorktreePlacement } from "@/shared/worktree";
import { GitCheckpointService } from "./git/checkpointService";
import { readDirtySetSnapshot } from "./git/dirtySetSnapshot";
import { GitHubService } from "./github";
import { ForgeReviewService } from "./forges/service";
import { ProjectWatcher } from "./projectWatcher";
import { LanguageServerManager } from "./lsp";
import { ProjectTreeService } from "./projectTree";
import { WINDOWS_SHELL_AUTO, type AvailableWindowsShell } from "@/shared/settings";
import {
  availableWindowsShellsSchema,
  wslHostAccessSchema,
  type NativeSkillFile,
  type NativeSkillRootPage,
} from "@/shared/supervisorNativeHostProtocol";
import type { WorkflowDagValidationStage } from "./crossagentMcp/SubagentWorkflowManager";
import {
  createWindowsPowerShellLaunchResolver,
  inferWindowsShellKind,
  selectWindowsShell,
  setWindowsPowerShellPreferenceResolver,
  type WindowsShellPreference,
} from "./shellPreference";
import { getWindowsSystemCommand } from "./agents/base/shellBasics";
import { resolveExecutablePath } from "./agents/base/processRuntime";
import { AgentStatusService, detectWslAgentStatuses } from "./runtime/agentStatusService";
import { createLocalUsageCollectors } from "./runtime/localUsageCollectors";
import { UsageService } from "./runtime/usageService";
import { isUsageCollectionEnabled } from "./runtime/usageCollectionPolicy";
import { setWslCredentialProjectScope } from "./runtime/wslCredentials";
import { AgentRegistryService } from "./runtime/agentRegistryService";
import { GenerationService } from "./runtime/generationService";
import {
  HostResourceAdmissionOwner,
  type HostResourceAdmission,
  type HostResourceAdmissionPolicy,
  type ResolvedHostResourceAdmission,
} from "./runtime/hostResourceAdmission";
import type { HostResourceAdmissionStatus } from "@/shared/hostResourceAdmission";
import { disposeGitExecWorker, disposeNativeGitHelper } from "./git/exec";
import { gitProcessAdmissionUsage } from "./git/gitProcessAdmission";
import { type SessionRuntime, type ShellSessionRuntime } from "./runtime/sessionTypes";
import { ThreadSessionManager, writeSubmittedPrompt } from "./runtime/threadSessionManager";
import type { ThreadOutputPipeline } from "./runtime/threadOutputPipeline";
import {
  bindExecutorTerminalOsc,
  createSupervisorPtyFactory,
  resolveSupervisorExecdPath,
  type ExecutorTerminalCallbacks,
} from "./pty/ptyFactory";
import { ExecdExecutorService } from "./pty/execdExecutorService";
import { EXECD_CONTROL_VERSION, execdControlRequestSchema } from "@/shared/execdControl";
import { CliHookPluginCoordinator } from "./runtime/cliHookPluginCoordinator";
import { CrossagentMcpIngress } from "./crossagentMcp/CrossagentMcpIngress";
import { SubagentRunManager } from "./crossagentMcp/SubagentRunManager";
import { RoutingOverridePersistence } from "./crossagentMcp/RoutingOverridePersistence";
import { SupervisorSettingsEditsChannel } from "./runtime/supervisorSettingsWriter";
import { OwnerConfirmations } from "./runtime/ownerConfirmations";
import { parseCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import {
  defaultCrossagentRuntime,
  visibleCrossagentCapabilitiesForAdapter,
  type CrossagentVisibilitySettings,
} from "./crossagentMcp/availability";
import { buildSpawnableAgents } from "./crossagentMcp/toolRegistry";
import {
  crossagentRoutingSnapshot,
  listCrossagentEligibleProviders,
} from "./crossagentMcp/routingSnapshot";
import { dispatchAgentEvent } from "./runtime/agentEventDispatcher";
import { hookDebugEnvelope, isPoracodeHookDebug } from "./runtime/hookDebug";
import { SupervisorSharedSettingsCache } from "./runtime/supervisorSharedSettings";
import { WslBridgeServer } from "./wsl/bridge";
import { WslBridgeClient } from "./wsl/bridge/client";
import { WslfsClient } from "./wsl/wslfs";
import { WslexecV2Client } from "./wsl/wslexec";
import { WslCommandClient } from "./wsl/wslexec/commandClient";
import { WslWatchClient } from "./wsl/wslexec/watchClient";
import {
  WSL_RECOVERY_PROTOCOL_VERSION,
  readWslProcessStartTime,
  readWslProcessStartTimes,
  wslExecutionAuthorityRequestSchema,
  wslRecoveryFailure,
  type WslExecutionAuthorityReply,
  type WslExecutionAuthorityRequest,
  type WslRecoveryInventoryItem,
} from "./wsl/wslexec/recovery";
import {
  createAdoptedWslexecPty,
  type WslexecPty,
  type WslexecPtyAdoption,
} from "./wsl/wslexec/pty";
import type { ControlledPtyExecution } from "./pty/managedPty";
import type { WslexecReadoptResult } from "./wsl/wslexec/protocol";
import { resolveWslHelpersDir } from "./wsl/wslDeploy";
import {
  resolveWslHostAccess,
  type WslHostAccess,
  type WslHostAccessProbe,
} from "./wsl/hostAccess";
import { disposeWslStagingService } from "./wsl/staging";
import { McpOAuthService } from "./mcp/McpOAuthService";
import { McpOAuthRelay } from "./mcp/McpOAuthRelay";
import { McpAppsService } from "./mcp/McpAppsService";
import { McpProbeService } from "./mcp/McpProbeService";
import { prepareMcpToolFilters } from "./mcp/McpToolFilterService";
import { ExternalMcpDiscoveryService } from "./mcp/ExternalMcpDiscoveryService";
import { SkillsService } from "./skills/SkillsService";
import { SessionImportService } from "./sessionImport/service";
import { dropSkillSegmentsOnPolicyFailure } from "./skills/pluginSkillPolicy";
import { PluginRegistry, resolvePluginMcpServers } from "./plugins";
import { PluginCatalogService } from "./plugins/PluginCatalogService";
import { PluginAccountService } from "./plugins/PluginAccountService";
import { captureExperimentResponseSnapshot } from "./experimentResponseSnapshot";
import { resolveLinkMetadata as resolveChatLinkMetadata } from "./linkMetadata";

export { detectWslAgentStatuses, writeSubmittedPrompt };

/**
 * One readopted WSL execution waiting for its recovered pty/session attach.
 * Replay is already buffered inside the wslexec client; this holds the durable
 * readopt verdict and the late-bound continuity provider used if the launcher
 * is lost again before the attach completes.
 */
interface WslPendingAdoption {
  distro: string;
  executionId: string;
  highWater: number;
  pid: number;
  processStart?: string;
  readopted: WslexecReadoptResult;
  executorInstanceId: string;
  holder: { pty?: WslexecPty | undefined };
  /**
   * The daemon served the readopt from a final record: the execution retired
   * after the inventory snapshot. The adoption probe already collected the
   * terminal tail into the client buffer, so the attach path must not request
   * the final record a second time and the live `attach` action is refused.
   */
  finalRecord?: boolean;
}

function toPublicExperimentSnapshot(
  snapshot: CapturedExperimentSnapshot,
): CaptureExperimentSnapshotResult {
  return {
    hash: snapshot.hash,
    candidates: snapshot.candidates.map(({ diff: _diff, ...candidate }) => candidate),
  };
}

type RecoveredTerminalPipeline = Pick<
  ThreadOutputPipeline,
  "handlePreExtractedOscEvents" | "handleExecutorTerminalStatus" | "handleExecutorAutoResponse"
>;

/**
 * The manager owns the one `ThreadOutputPipeline` shared by fresh spawns.
 * Recovered executor adoption happens outside the spawn pipeline, so keep the
 * single private read here and route its executor callbacks into that same
 * pipeline instead of creating a second one.
 */
function recoveredTerminalPipeline(manager: ThreadSessionManager): RecoveredTerminalPipeline {
  return (manager as unknown as { outputPipeline: RecoveredTerminalPipeline }).outputPipeline;
}

export interface SupervisorRuntimeOptions {
  /**
   * Remaining canonical bytes the host will credit right now (B1 sender
   * ledger). Wired into the canonical event buffer so a negotiated credit
   * window bounds bytes already handed to IPC, not just the local queue.
   */
  canonicalCapacity?(): number;
  /**
   * Host execution-slot policy for the one shared admission owner. Defaults to
   * the settings-backed policy resolved by the shared settings cache (which
   * falls back to the explicit unlimited pre-measurement default only when no
   * valid policy was ever observed). Tests may inject a fixed getter.
   */
  hostResourceAdmissionPolicy?(): HostResourceAdmissionPolicy;
  onExecutorConnectionLost?(): void;
  listWslDistros?(): Promise<string[]>;
  listAvailableWindowsShells?(): Promise<AvailableWindowsShell[]>;
  probeWslHostAccess?(distro: string): Promise<WslHostAccess | null>;
  scanSkillRootPage?(root: string, offset: number): Promise<NativeSkillRootPage>;
  readSkillFile?(root: string, folderName: string): Promise<NativeSkillFile>;
  validateWorkflowDag?(stages: WorkflowDagValidationStage[]): Promise<void>;
}

/**
 * Broadcast one supervisor event with an optional exact byte estimate (B1
 * credit accounting: the sender charges the same value the buffer gated on).
 */
export type SupervisorRuntimeEmit = (
  event: SupervisorEvent,
  meta?: { estimatedBytes?: number },
) => void;

export class SupervisorRuntime {
  private executorService: ExecdExecutorService;
  private readonly onExecutorConnectionLost: (() => void) | undefined;
  private readonly validateWorkflowDag: SupervisorRuntimeOptions["validateWorkflowDag"];
  private readonly listAvailableWindowsShells: (() => Promise<AvailableWindowsShell[]>) | undefined;
  private readonly probeWslHostAccess: WslHostAccessProbe | undefined;
  private readonly isDev = Boolean(process.env.VITE_DEV_SERVER_URL);
  private readonly baseDir: string;
  private readonly logsDir: string;
  private readonly settingsPath: string;
  private readonly acpIconsDir: string;
  private readonly sharedSettingsCache: SupervisorSharedSettingsCache;
  /**
   * The one host execution-slot owner: threads, shells, subagent children and
   * generation helpers all acquire through this instance. Explicitly unlimited
   * until the measurement phase supplies numbers.
   */
  readonly hostResourceAdmission: HostResourceAdmission;
  // The service cluster is public on purpose: `createSupervisorIpcHandlers`
  // maps IPC procedures straight onto these services — this class only wires
  // them together and hosts the few cross-service orchestrations below.
  readonly gitService = new GitService();
  readonly gitCheckpointService = new GitCheckpointService();
  private _projectWatcher: ProjectWatcher | undefined;
  readonly githubService = new GitHubService();
  readonly forgeReviewService = new ForgeReviewService(this.githubService, {
    onPollingProblem: (projectLocation, problem) =>
      this.emit({ type: "github-polling-status", projectLocation, problem }),
  });
  readonly fileIndexService = new FileIndexService();

  cancelCrossagentRun(runId: string, parentThreadId?: string): Promise<void> {
    return this.subagentRunManager.cancel(runId, parentThreadId);
  }
  readonly projectTreeService = new ProjectTreeService();
  private readonly adapters = new Map<AgentKind, AgentAdapter>();
  private availableWindowsShellsCache: { shells: AvailableWindowsShell[]; ts: number } | undefined;
  private availableWindowsShellsInFlight: Promise<AvailableWindowsShell[]> | undefined;
  private resolveLaunchWindowsPowerShell = createWindowsPowerShellLaunchResolver(
    resolveExecutablePath,
    undefined,
    () => this.availableWindowsShellsCache?.shells ?? [],
  );
  readonly agentStatusService: AgentStatusService;
  readonly usageService: UsageService;
  readonly agentRegistryService: AgentRegistryService;
  readonly generationService: GenerationService;
  readonly threadSessionManager: ThreadSessionManager;
  readonly lspManager: LanguageServerManager;
  readonly nativeMcpSetupCoordinator: NativeMcpSetupCoordinator;
  readonly cliHookPluginCoordinator: CliHookPluginCoordinator;
  readonly externalMcpDiscoveryService = new ExternalMcpDiscoveryService();
  readonly mcpOAuthService: McpOAuthService;
  readonly mcpAuthenticationService: McpAuthenticationService;
  private readonly mcpOAuthRelay: McpOAuthRelay;
  readonly mcpAppsService: McpAppsService;
  readonly mcpProbeService: McpProbeService;
  readonly skillsService: SkillsService;
  readonly sessionImportService: SessionImportService;
  readonly pluginRegistry: PluginRegistry;
  readonly pluginCatalogService: PluginCatalogService;
  readonly pluginAccountService: PluginAccountService;
  readonly hexVoiceService: HexVoiceService;
  private readonly pluginDataDir: string;
  private readonly crossagentMcpIngress: CrossagentMcpIngress;
  private readonly subagentRunManager: SubagentRunManager;
  private readonly routingOverridePersistence: RoutingOverridePersistence;
  private readonly settingsWriter: SupervisorSettingsEditsChannel;
  private readonly crossHostGrantConfirmations = new OwnerConfirmations({
    timeout: "Timed out while recording thread access",
    refused: "The host refused thread access",
    disposed: "Supervisor exited before recording thread access",
  });
  private readonly disposeWslCredentialProjectScope: () => void;
  private readonly disposeWindowsPowerShellPreference: () => void;
  private wslHookBridge: WslBridgeServer | undefined;

  readonly sessions: Map<string, SessionRuntime>;
  readonly shellSessions: Map<string, ShellSessionRuntime>;

  get projectWatcher(): ProjectWatcher {
    if (!this._projectWatcher) {
      const watcher = new ProjectWatcher({
        onGitChanged: (projectId, worktreePath) => {
          this.gitService.invalidateStatus();
          this.emit({
            type: "git-changed",
            projectId,
            ...(worktreePath ? { worktreePath } : {}),
          });
        },
        onTreeChanged: (projectId, worktreePath, location, gitChanged) => {
          this.projectTreeService.invalidateCaches(location);
          if (gitChanged !== false) this.gitService.invalidateStatus();
          this.emit({
            type: "project-tree-changed",
            projectId,
            ...(worktreePath ? { worktreePath } : {}),
            ...(gitChanged === false ? { gitChanged: false } : {}),
          });
        },
      });
      if (this.wslBridgeClient) watcher.setWslClient(this.wslBridgeClient);
      this._projectWatcher = watcher;
    }
    return this._projectWatcher;
  }

  private wslBridgeClient: WslBridgeClient | undefined;
  private wslfsClient: WslfsClient | undefined;
  private wslexecClient: WslexecV2Client | undefined;
  private wslCommandClient: WslCommandClient | undefined;
  private wslWatchClient: WslWatchClient | undefined;
  private readonly wslPendingAdoptions = new Map<string, WslPendingAdoption>();

  constructor(
    private readonly emit: SupervisorRuntimeEmit,
    options: SupervisorRuntimeOptions = {},
  ) {
    this.onExecutorConnectionLost = options.onExecutorConnectionLost;
    this.validateWorkflowDag = options.validateWorkflowDag;
    this.listAvailableWindowsShells = options.listAvailableWindowsShells;
    this.probeWslHostAccess = options.probeWslHostAccess;
    this.executorService = new ExecdExecutorService(
      () => resolveSupervisorExecdPath(),
      this.onExecutorConnectionLost,
    );
    // Defensive: the env parse (in `poracodeBaseDirFromEnv`) rejects the
    // literal "undefined" string and bare relative paths — we've been bitten
    // by that path creating `./undefined/settings.json` in cwd, and the
    // supervisor must always operate out of an absolute baseDir so writes
    // land somewhere predictable regardless of cwd at spawn time.
    const baseDir = poracodeBaseDirFromEnv() ?? join(homedir(), ".poracode");
    this.baseDir = baseDir;
    this.mcpOAuthService = new McpOAuthService({ baseDir });
    this.mcpOAuthRelay = new McpOAuthRelay(this.mcpOAuthService, {
      resolveHostAccess: (distro) => this.resolveWslHostAccess(distro),
    });
    this.mcpAppsService = new McpAppsService({
      resolveHostAccess: (distro) => this.resolveWslHostAccess(distro),
    });
    this.mcpProbeService = new McpProbeService({
      applyAuthorization: (server) => this.pluginAccountService.applyAuthorizationToServer(server),
    });
    const paths = resolvePoracodePaths(baseDir);
    this.logsDir = paths.terminalLogsDir;
    this.settingsPath = paths.settingsPath;
    this.acpIconsDir = paths.acpIconsDir;
    this.sharedSettingsCache = new SupervisorSharedSettingsCache(this.settingsPath);
    this.hostResourceAdmission = new HostResourceAdmissionOwner(
      options.hostResourceAdmissionPolicy ?? (() => this.resolveHostResourceAdmissionPolicy()),
    );
    this.disposeWindowsPowerShellPreference = setWindowsPowerShellPreferenceResolver(() => {
      const preference = this.resolveWindowsPowerShell();
      return preference.kind === "cmd"
        ? undefined
        : { path: preference.shell, kind: preference.kind };
    });
    this.routingOverridePersistence = new RoutingOverridePersistence({
      emit,
      invalidateSettings: () => this.sharedSettingsCache.invalidate(),
    });
    this.settingsWriter = new SupervisorSettingsEditsChannel({
      emit,
      invalidateSettings: () => this.sharedSettingsCache.invalidate(),
    });
    // The agent/ACP registry cluster. Constructed up front so the initial
    // adapter build below can run before the later-created services exist; those
    // dependencies (status/usage/hook-plugin/sessions) resolve lazily at call
    // time via the getter closures.
    this.agentRegistryService = new AgentRegistryService({
      adapters: this.adapters,
      settingsPath: this.settingsPath,
      settingsWriter: this.settingsWriter,
      baseDir,
      acpIconsDir: this.acpIconsDir,
      sharedSettingsCache: this.sharedSettingsCache,
      getAgentStatusService: () => this.agentStatusService,
      getActiveWslProjectDistros: () => this._projectWatcher?.getWslDistros() ?? [],
      closeThreadsForAgentKind: (agentKind) => this.closeThreadsForAgentKind(agentKind),
    });
    this.agentRegistryService.refreshAgentRegistryAdapters();
    mkdirSync(paths.cacheDir, { recursive: true });
    mkdirSync(this.logsDir, { recursive: true });
    this.hexVoiceService = new HexVoiceService({
      managedDirectory: join(paths.cacheDir, "hex-engine"),
    });

    this.lspManager = new LanguageServerManager(emit);
    this.agentStatusService = new AgentStatusService({
      adapters: this.adapters,
      ...(options.listWslDistros ? { listWslDistros: options.listWslDistros } : {}),
      settingsPath: this.settingsPath,
      statusCachePath: paths.statusCachePath,
      emit,
      onStartupDetectionComplete: (statuses) =>
        this.agentRegistryService.scheduleFirstClassAcpAutoInstall(statuses),
      prepareWslEnvironment: (distro) =>
        this.agentRegistryService.prepareWslRegistryInstallations(distro),
    });
    this.pluginRegistry = new PluginRegistry({
      bundledPluginsDir: () => process.env.PORACODE_BUNDLED_PLUGINS_DIR?.trim() || undefined,
      userPluginsDir: () => paths.pluginsDir,
    });
    this.pluginAccountService = new PluginAccountService({
      baseDir,
      registry: this.pluginRegistry,
      oauth: this.mcpOAuthService,
    });
    this.mcpAuthenticationService = new McpAuthenticationService({
      oauth: this.mcpOAuthService,
      plugins: this.pluginAccountService,
    });
    this.pluginCatalogService = new PluginCatalogService({
      baseDir,
      registry: this.pluginRegistry,
      removeAccounts: (name) => this.pluginAccountService.removePluginAccounts(name),
    });
    this.pluginDataDir = paths.pluginDataDir;
    this.sessionImportService = new SessionImportService(this.adapters, emit);
    this.skillsService = new SkillsService({
      adapters: this.adapters,
      ...(options.scanSkillRootPage ? { scanSkillRootPage: options.scanSkillRootPage } : {}),
      ...(options.readSkillFile ? { readNativeSkillFile: options.readSkillFile } : {}),
      resolveAgentVersion: (kind, wslDistro) =>
        this.agentStatusService.getCachedVersion(kind, wslDistro),
      readInstalledPlugins: () => this.sharedSettingsCache.readFresh().installedPlugins,
      readPlugins: (projectFsPath) => this.pluginRegistry.listPlugins(projectFsPath),
    });

    // Boot the CLI hook plugin coordinator BEFORE the thread session manager so
    // the manager can pull `resolvePluginEnvForSpawn` off it. The coordinator
    // owns the singleton hook ingress; `startIngress()` is non-blocking — the
    // Electron window opens regardless of how long `listen()` takes.
    const runHookDispatch = (
      delivery: import("@/shared/contracts/agentEvent").AgentEventDelivery,
      source: "hook-ingress" | "wsl-bridge",
    ): void => {
      const { envelope, change } = delivery;
      // Dev-only toggle: drop hook envelopes on the supervisor side so the UI
      // falls back to L2 (OSC 9;4 progress) without uninstalling the plugin
      // or touching the agent's settings. Install + `--settings <path>` +
      // `preferredNotifChannel: "iterm2"` all stay in place so L2 keeps
      // flowing; we just ignore the L1 signal here.
      if (this.sharedSettingsCache.read().disableCliHookPlugin) {
        if (isPoracodeHookDebug()) {
          console.log(`[supervisor] hook-debug: L1 envelope dropped (dev toggle) ← ${source}`, {
            threadId: envelope.threadId,
            sessionId: envelope.sessionId,
            intent: envelope.intent,
            agentKind: envelope.agentKind,
          });
        }
        return;
      }
      hookDebugEnvelope(source, envelope);
      dispatchAgentEvent(envelope, change, {
        lookupSession: (input) => this.threadSessionManager.findSessionForCliHookPlugin(input),
        applyCliHookPluginState: (session, stateChange) =>
          this.threadSessionManager.applyCliHookPluginState(session, stateChange),
        onRoutedEvent: (session, env) =>
          this.threadSessionManager.noteCliHookPluginActivity(session, env),
        onUnroutable: (env) => {
          if (isPoracodeHookDebug()) {
            console.warn(
              `[supervisor] hook-debug: envelope NOT ROUTED (no live thread) ← ${source}`,
              {
                threadId: env.threadId,
                sessionId: env.sessionId,
                intent: env.intent,
                agentKind: env.agentKind,
              },
            );
          }
        },
      });
    };
    const dispatchEnvelope = (
      delivery: import("@/shared/contracts/agentEvent").AgentEventDelivery,
    ): void => runHookDispatch(delivery, "hook-ingress");

    this.nativeMcpSetupCoordinator = new NativeMcpSetupCoordinator(
      this.adapters,
      baseDir,
      () => this.sharedSettingsCache.read().mcpServers,
    );
    this.cliHookPluginCoordinator = new CliHookPluginCoordinator(
      {
        adapters: this.adapters,
        settingsPath: this.settingsPath,
        settingsWriter: this.settingsWriter,
        baseDir,
        ...(process.env.PORACODE_HOOK_PORT
          ? { preferredPort: Number(process.env.PORACODE_HOOK_PORT) }
          : {}),
      },
      dispatchEnvelope,
    );

    // Construct the WSL hook bridge manager only when bundled helpers are
    // available. Plugins inside a WSL distro can't reach the host
    // `HookIngress` over WSL2 NAT loopback; the bridge stages and runs
    // native hook bridge inside the distro instead, sharing the supervisor's
    // bearer secret + protocol version. Native (Windows / macOS / Linux)
    // spawns continue to use the HookIngress directly.
    if (process.platform === "win32" && resolveWslHelpersDir()) {
      const bridge = new WslBridgeServer({
        onEvent: (delivery) => runHookDispatch(delivery, "wsl-bridge"),
        hasLiveSession: (distro) => this.hasLiveWslSession(distro),
        onError: (message, error) => {
          if (isPoracodeHookDebug()) {
            console.warn(`[supervisor] hook-debug: ${message}`, error);
          }
        },
        secret: this.cliHookPluginCoordinator.getHookSecret(),
        protocolVersion: this.cliHookPluginCoordinator.getProtocolVersion(),
      });
      this.wslHookBridge = bridge;
      this.cliHookPluginCoordinator.setWslHookBridge(bridge);
      const wslfsClient = new WslfsClient({
        onError: (message, error) => {
          console.warn(`[supervisor] wslfs: ${message}`, error);
        },
      });
      this.wslfsClient = wslfsClient;
      // Controlled WSL terminal execution stays gated on a staged helper for
      // each distro; the client itself is harmless when nothing is staged and
      // pins a distro unsupported on protocol skew.
      const wslexecClient = new WslexecV2Client({
        onError: (message, error) => {
          console.warn(`[supervisor] wslexec: ${message}`, error);
        },
      });
      this.wslexecClient = wslexecClient;
      const wslCommandClient = new WslCommandClient();
      this.wslCommandClient = wslCommandClient;
      const wslWatchClient = new WslWatchClient({
        onError: (message, error) => console.warn(`[supervisor] WSL watch: ${message}`, error),
      });
      this.wslWatchClient = wslWatchClient;
      const client = new WslBridgeClient(wslWatchClient, wslfsClient, wslCommandClient);
      this.wslBridgeClient = client;
      this.gitService.setWslClient(client);
      this.gitCheckpointService.setWslClient(client);
      this.projectTreeService.setWslClient(client);
      this.githubService.setWslClient(client);
      this.forgeReviewService.setWslClient(client);
      this._projectWatcher?.setWslClient(client);
      setSessionFsBridgeClient(client);
      setWslProcessBridgeClient(client);
      setWslAttachmentBridgeClient(client);
    }

    this.cliHookPluginCoordinator.startIngress();

    // Crossagents: an in-process MCP server (CrossagentMcpIngress)
    // lets any agent spawn the other connected agents as subagents. The run
    // manager owns child structured sessions; the ingress mints per-thread
    // tokens and routes tools/call to the caller's parent thread. The run
    // manager's host is the thread session manager (assigned just below — the
    // closures resolve it lazily at call time).
    this.subagentRunManager = new SubagentRunManager({
      getDefaultRuntimeVariant: (kind) => {
        const status = this.agentStatusService.getCachedNativeStatus(kind);
        return status?.runtimeVariants
          ? (defaultCrossagentRuntime(status, "structured") ?? null)
          : undefined;
      },
      adapters: this.adapters,
      admission: this.hostResourceAdmission,
      // Validate spawn selections against the persisted status pipeline — the
      // same source list_agents/get_agent (and the composer) are served from —
      // so the executor never disagrees with the roster it advertised.
      getStatusCapabilities: (kind, runtimeVariant) => {
        const adapter = this.adapters.get(kind);
        if (!adapter) return null;
        const settings = this.sharedSettingsCache.read();
        const status = this.agentStatusService.getCachedNativeStatus(kind);
        if (runtimeVariant) {
          const variant = status?.runtimeVariants?.[runtimeVariant];
          return variant?.presentationMode === "gui" &&
            variant.installed &&
            variant.authState === "authenticated"
            ? visibleCrossagentCapabilitiesForAdapter(adapter, variant.capabilities, settings)
            : null;
        }
        const cachedCapabilities = this.agentStatusService.getCachedCapabilities(kind);
        if (cachedCapabilities === null) return null;
        return visibleCrossagentCapabilitiesForAdapter(adapter, cachedCapabilities, settings);
      },
      host: {
        readHostDiagnostics: async (location, signal) => {
          signal.throwIfAborted();
          return this.lspManager.readDiagnostics(location);
        },
        getParentContext: (threadId) =>
          this.threadSessionManager.getSubagentParentContext(threadId),
        resolveParentMcpAccess: (threadId, identity, targetAgentKind, projectLocation) =>
          this.threadSessionManager.resolveSubagentParentMcpAccess(
            threadId,
            identity,
            targetAgentKind,
            projectLocation,
          ),
        resolveAgentSettings: (adapter, location) =>
          this.threadSessionManager.resolveAgentSettings(adapter, location),
        appendRuntimeEvent: (parentThreadId, event) =>
          this.threadSessionManager.appendSubagentRuntimeEvent(parentThreadId, event),
      },
    });
    this.crossagentMcpIngress = new CrossagentMcpIngress({
      runManager: this.subagentRunManager,
      getSpawnableAgents: (tags) => this.getCrossagentSpawnableAgents(tags),
      getThreadCrew: (threadId) =>
        threadCrewBinding(this.threadSessionManager.getThreadConfig(threadId)),
      resolveProviderSessionThreadId: (sessionId) =>
        this.threadSessionManager.getThreadIdByProviderSessionId(sessionId),
      resolveProviderMcpThreadId: (metadata) =>
        this.threadSessionManager.getThreadIdByProviderMcpMetadata(metadata),
      // User-configured routing guidance, read live from shared settings (the
      // cache invalidates on file change) so edits take effect on the next turn
      // without a supervisor restart. Empty/whitespace-only = no guidance.
      getRoutingGuide: () => {
        const guide = this.sharedSettingsCache.read().crossagentRoutingGuide.trim();
        return guide.length > 0 ? guide : undefined;
      },
      recordExplicitSelections: (selections) => {
        const validSelections = selections.flatMap(({ selection, explicitFields, tags }) =>
          selection.model
            ? [
                {
                  agentKind: selection.agent,
                  modelId: selection.model,
                  ...(selection.effort ? { effort: selection.effort } : {}),
                  fast: selection.fast === true,
                  ...(tags.length > 0 ? { tags } : {}),
                  explicitFields,
                },
              ]
            : [],
        );
        if (validSelections.length === 0) return;
        emit({
          type: "crossagent-selection-used",
          selections: validSelections,
        });
      },
      listRoutingOverrides: () => this.sharedSettingsCache.read().crossagentRoutingOverrides,
      setRoutingOverride: (override) => {
        return this.routingOverridePersistence.persist({
          action: "set",
          override,
        });
      },
      removeRoutingOverride: (tags) => {
        return this.routingOverridePersistence.persist({
          action: "remove",
          tags: [...tags],
        });
      },
      validateWorkflowDag: (stages) => {
        if (!this.validateWorkflowDag) {
          throw new Error("Native workflow validation is unavailable");
        }
        return this.validateWorkflowDag(stages);
      },
    });
    void this.crossagentMcpIngress.start().catch((error) => {
      console.warn("[supervisor] Crossagents MCP ingress failed to start:", error);
    });

    this.threadSessionManager = new ThreadSessionManager({
      emit,
      grantCrossHostThreadReads: (threadId, segments, sourceItemId, grantId) => {
        const references = [
          ...new Set(
            segments.flatMap((segment) =>
              segment.kind === "thread" && parseCrossHostThreadReference(segment.threadId)
                ? [segment.threadId]
                : [],
            ),
          ),
        ];
        if (references.length === 0) return Promise.resolve();
        return this.crossHostGrantConfirmations.request((requestId) =>
          emit({
            type: "cross-host-thread-grants-requested",
            requestId,
            threadId,
            sourceItemId,
            grantId,
            references,
          }),
        );
      },
      activateCrossHostThreadReads: (threadId, grantId) =>
        emit({ type: "cross-host-thread-grants-activated", threadId, grantId }),
      revokeCrossHostThreadReads: (threadId, grantId) =>
        this.crossHostGrantConfirmations.request((requestId) =>
          emit({ type: "cross-host-thread-grants-revoked", requestId, threadId, grantId }),
        ),
      createPty: (...args) =>
        createSupervisorPtyFactory({}, this.executorService, this.wslexecClient)(...args),
      isDev: this.isDev,
      logsDir: this.logsDir,
      settingsPath: this.settingsPath,
      readDisableCliHookPlugin: () => this.sharedSettingsCache.read().disableCliHookPlugin,
      adapters: this.adapters,
      admission: this.hostResourceAdmission,
      resolveWindowsShell: (runtime) => this.resolveWindowsShell(runtime),
      prepareWindowsShellResolution: () => this.prepareWindowsShellCatalog(),
      readHostDiagnostics: async (location, signal) => {
        signal.throwIfAborted();
        return this.lspManager.readDiagnostics(location);
      },
      ...(options.canonicalCapacity ? { canonicalCapacity: options.canonicalCapacity } : {}),
      ...(this.wslHookBridge ? { wslBridge: this.wslHookBridge } : {}),
      resolvePluginEnvForSpawn: (input) =>
        this.cliHookPluginCoordinator.resolvePluginEnvForSpawn(input),
      crossagentMcp: {
        register: (threadId, disabledTools, registerOptions) =>
          this.crossagentMcpIngress.registerThread(threadId, disabledTools, registerOptions),
        registerProviderSession: (threadId, disabledTools, registerOptions) =>
          this.crossagentMcpIngress.registerProviderSessionThread(
            threadId,
            disabledTools,
            registerOptions,
          ),
        unregister: (threadId) => this.crossagentMcpIngress.unregisterThread(threadId),
        interrupt: (threadId) => this.subagentRunManager.interruptForThread(threadId),
        cancelAll: (threadId) => this.subagentRunManager.cancelAllForThread(threadId),
        resolveChildRequest: (requestId, response, parentThreadId, requirePending) =>
          this.subagentRunManager.resolveChildServerRequest(
            requestId,
            response,
            parentThreadId,
            requirePending,
          ),
        memberRunActivity: (threadId) => this.subagentRunManager.memberRunActivity(threadId),
      },
      readDirtySetSnapshot: (location) => readDirtySetSnapshot(location, this.wslBridgeClient),
      wslHostAccess: {
        resolveHostAccess: (distro) => this.resolveWslHostAccess(distro),
      },
      applyMcpServerAuthorization: async (servers, location, { defer }) => {
        if (!defer) return this.pluginAccountService.applyAuthorization(servers);
        // Plugin account credentials are opaque per-account slots. Keep plugin
        // servers out of the URL-keyed relay entirely so a shared/legacy URL
        // token can never authenticate a plugin the account model did not.
        const pluginServers = servers.filter((server) => server.id.startsWith("plugin:"));
        const sharedServers = servers.filter((server) => !server.id.startsWith("plugin:"));
        const authorizedPlugins = await this.pluginAccountService.applyAuthorization(pluginServers);
        const relayedShared = await this.mcpOAuthRelay.prepare(sharedServers, location);
        const authorized = new Map(
          [...authorizedPlugins, ...relayedShared].map((server) => [server.id, server]),
        );
        return servers.flatMap((server) => {
          const next = authorized.get(server.id);
          return next ? [next] : [];
        });
      },
      prepareMcpToolFilters,
      mcpApps: this.mcpAppsService,
      resolvePluginLaunchContributions: async (projectLocation, agentKind, selection) => {
        const envContext =
          projectLocation.kind === "wsl"
            ? {
                envKind: "wsl" as const,
                wslDistro: projectLocation.distro,
                baseDir: this.baseDir,
              }
            : {
                envKind: projectLocation.kind,
                baseDir: this.baseDir,
              };
        let nativePlugins: readonly AgentNativePlugin[] = [];
        if (selection?.nativePluginAdapter) {
          try {
            nativePlugins =
              (await selection.nativePluginAdapter.listNativePlugins?.(envContext)) ?? [];
          } catch (error) {
            console.warn(`[plugins] failed to inspect native ${agentKind} plugins:`, error);
          }
        }
        const result = resolvePluginMcpServers(
          this.pluginRegistry.listPlugins(getProjectFsPath(projectLocation)),
          this.sharedSettingsCache.readFresh().installedPlugins,
          {
            pluginDataRoot: this.pluginDataDir,
            hostPlatform: process.platform,
            projectLocation,
            includeExternalServers: selection?.includeExternalServers ?? true,
            ...(selection?.pluginOverrides ? { pluginOverrides: selection.pluginOverrides } : {}),
          },
        );
        return {
          mcpServers: result.servers,
          builtInMcpServerIds: result.builtInMcpServerIds,
          nativePlugins: [...nativePlugins],
        };
      },
      prepareSkillsForLaunch: async (projectLocation, agentKind) => {
        try {
          await this.skillsService.prepareForLaunch(projectLocation, agentKind);
        } catch (error) {
          console.warn("[skills] failed to prepare provider skill projections:", error);
        }
      },
      filterPluginSkillSegments: async (input) => {
        try {
          return await this.skillsService.filterPluginSkillSegments(input.segments, input);
        } catch (error) {
          console.warn("[skills] failed to apply plugin skill policy:", error);
          return dropSkillSegmentsOnPolicyFailure(input.segments);
        }
      },
      buildSkillTurnInjection: async (input) => {
        try {
          return await this.skillsService.buildTurnSkillInjection(input);
        } catch (error) {
          // Skill delivery is best-effort; a failed inline must never block a turn.
          console.warn("[skills] failed to build inline skill instructions:", error);
          return undefined;
        }
      },
      rewriteTerminalSkillSegments: async (input) => {
        try {
          return await this.skillsService.rewriteTerminalSkillSegments(input);
        } catch (error) {
          // Best-effort: fall back to the original segments (plain invocation).
          console.warn("[skills] failed to rewrite terminal skill segments:", error);
          return [...input.segments];
        }
      },
    });
    this.sessions = this.threadSessionManager.sessions;
    this.shellSessions = this.threadSessionManager.shellSessions;

    // The usage credential WSL fallback boots every installed distro (and
    // keeps its VM alive via the resident bridge) just to look for tokens.
    // Restrict it to live WSL sessions so idle projects can release their bridge.
    this.disposeWslCredentialProjectScope = setWslCredentialProjectScope(
      () => this.hasLiveWslSession(),
      options.listWslDistros,
    );
    this.usageService = new UsageService({
      collectionEnabled: isUsageCollectionEnabled(),
      emit,
      cachePath: join(paths.cacheDir, "provider-usage.json"),
      cacheDir: paths.cacheDir,
      settingsPath: this.settingsPath,
      // Provider-owned sources (e.g. a CLI quota read) may fall back to WSL, but
      // only for distros this machine is actively using.
      activeWslDistros: () => this.getLiveWslDistros(),
      localCollectors: createLocalUsageCollectors({
        getUsageRuntime: (agentKind) => this.getUsageRuntime(agentKind),
      }),
    });
    this.usageService.startAutoRefresh();

    this.generationService = new GenerationService({
      adapters: this.adapters,
      hostResourceAdmission: this.hostResourceAdmission,
      readTerminalScrollback: (threadId) =>
        this.threadSessionManager.readTerminalScrollback(threadId),
      wslBridgeClient: this.wslBridgeClient,
    });

    // One-time-per-machine icon repair: localize any acp-generic icon still on
    // a remote CDN URL so sidebar rows paint from disk instead of flickering
    // through a network round-trip on every start. No-op (no network) once all
    // icons are local. Fire-and-forget — never blocks the window from opening.
    void this.agentRegistryService.cacheLocalAcpIconsOnLaunch();
    void this.agentRegistryService.pruneAcpRegistryLeftoversOnLaunch();
    void this.agentRegistryService.repairAcpRegistryInstallLayoutsOnLaunch();
  }

  /**
   * Stop every live thread running `agentKind`. Deleting an ACP registry agent
   * goes through here first: the thread's process is the agent, so leaving it
   * running would keep an uninstalled agent alive (and on Windows keep a lock on
   * the install directory being removed). Per-thread failures are logged, never
   * fatal — one stuck session must not block the removal.
   */
  private async closeThreadsForAgentKind(agentKind: AgentKind): Promise<void> {
    const threadIds = [...this.sessions.values()]
      .filter((session) => session.agentKind === agentKind)
      .map((session) => session.threadId);
    await Promise.all(
      threadIds.map((threadId) =>
        this.threadSessionManager.closeThread({ threadId }).catch((error) => {
          console.warn(
            `[supervisor] failed to close thread ${threadId} while removing ${agentKind}:`,
            error,
          );
        }),
      ),
    );
  }

  whenReady(): Promise<void> {
    return this.agentStatusService.ready;
  }

  getAvailableWindowsShells() {
    return process.platform === "win32" ? this.getCachedAvailableWindowsShells() : [];
  }

  private resolveWslHostAccess(distro: string): Promise<WslHostAccess | undefined> {
    return resolveWslHostAccess(distro, async (name) => {
      if (!this.probeWslHostAccess) return undefined;
      return wslHostAccessSchema.nullable().parse(await this.probeWslHostAccess(name)) ?? undefined;
    });
  }

  /**
   * Additive on-demand diagnostic: effective admission policy, how it was
   * resolved, and live usage. Read from the same settings cache as every
   * other consumer; this never starts work and never forces a file read when
   * the cache is warm.
   */
  resolveLinkMetadata(url: string) {
    const settings = this.sharedSettingsCache.readFresh();
    const pluginServers = resolvePluginMcpServers(
      this.pluginRegistry.listPlugins(),
      settings.installedPlugins,
      { pluginDataRoot: this.pluginDataDir, hostPlatform: process.platform },
    ).servers;
    return resolveChatLinkMetadata(url, {
      mcpServers: settings.mcpServers,
      pluginServers,
    });
  }

  getResourceAdmissionStatus(): HostResourceAdmissionStatus {
    const resolved = this.sharedSettingsCache.readHostResourceAdmission();
    this.logHostResourceAdmissionResolution(resolved);
    return {
      resolution: resolved.resolution,
      policy: resolved.policy,
      usage: this.hostResourceAdmission.usage(),
      gitProcesses: gitProcessAdmissionUsage(),
    };
  }

  private admissionResolutionLogKey: string | undefined;

  /**
   * The one admission getter: the owner reads it per acquire, the cache owns
   * the document, and `lastGood` inside the cache keeps a previously valid
   * finite policy in force across transient read/parse failures.
   */
  private resolveHostResourceAdmissionPolicy(): HostResourceAdmissionPolicy {
    const resolved = this.sharedSettingsCache.readHostResourceAdmission();
    this.logHostResourceAdmissionResolution(resolved);
    return resolved.policy;
  }

  private logHostResourceAdmissionResolution(resolved: ResolvedHostResourceAdmission): void {
    const { resolution, policy } = resolved;
    const logKey = [
      resolution.kind,
      resolution.problem ?? "",
      policy.maxActiveAgentSessions,
      policy.maxActiveTerminalShells,
      policy.maxActiveGenerationHelpers,
      policy.refuseNewStarts ?? "",
    ].join(":");
    if (logKey === this.admissionResolutionLogKey) return;
    this.admissionResolutionLogKey = logKey;
    const limits =
      `agent sessions ${policy.maxActiveAgentSessions || "unlimited"}, ` +
      `terminal shells ${policy.maxActiveTerminalShells || "unlimited"}, ` +
      `generation helpers ${policy.maxActiveGenerationHelpers || "unlimited"}`;
    if (resolution.kind === "unavailable") {
      console.error(
        `[supervisor] host resource admission settings are ${resolution.problem ?? "invalid"}; ` +
          `refusing new counted starts until a valid policy is readable (limits ${limits}).`,
      );
      return;
    }
    if (resolution.kind === "retained") {
      console.warn(
        `[supervisor] host resource admission settings are ${resolution.problem ?? "invalid"}; ` +
          `keeping the last known valid policy (${limits}).`,
      );
      return;
    }
    console.log(`[supervisor] host resource admission policy (${resolution.kind}): ${limits}.`);
  }

  queueThreadFollowUp(
    payload: Parameters<ThreadSessionManager["queueThreadFollowUp"]>[0],
  ): ReturnType<ThreadSessionManager["queueThreadFollowUp"]> {
    return this.threadSessionManager.queueThreadFollowUp(payload);
  }

  reorderQueuedThreadFollowUp(
    input: Parameters<ThreadSessionManager["reorderQueuedThreadFollowUp"]>[0],
  ) {
    return this.threadSessionManager.reorderQueuedThreadFollowUp(input);
  }

  editQueuedThreadFollowUp(
    payload: Parameters<ThreadSessionManager["editQueuedThreadFollowUp"]>[0],
  ) {
    return this.threadSessionManager.editQueuedThreadFollowUp(payload);
  }

  steerQueuedThreadFollowUp(
    payload: Parameters<ThreadSessionManager["steerQueuedThreadFollowUp"]>[0],
  ) {
    return this.threadSessionManager.steerQueuedThreadFollowUp(payload);
  }

  removeQueuedThreadFollowUp(
    payload: Parameters<ThreadSessionManager["removeQueuedThreadFollowUp"]>[0],
  ): ReturnType<ThreadSessionManager["removeQueuedThreadFollowUp"]> {
    return this.threadSessionManager.removeQueuedThreadFollowUp(payload);
  }

  pauseThreadFollowUps(input: { threadId: string; id: string }) {
    return this.threadSessionManager.pauseThreadFollowUps(input);
  }

  resumeThreadFollowUps(
    threadId: Parameters<ThreadSessionManager["resumeThreadFollowUps"]>[0],
  ): ReturnType<ThreadSessionManager["resumeThreadFollowUps"]> {
    return this.threadSessionManager.resumeThreadFollowUps(threadId);
  }

  getThreadFollowUpQueue(
    threadId: Parameters<ThreadSessionManager["getThreadFollowUpQueue"]>[0],
  ): ReturnType<ThreadSessionManager["getThreadFollowUpQueue"]> {
    return this.threadSessionManager.getThreadFollowUpQueue(threadId);
  }

  private async getCachedAvailableWindowsShells() {
    const now = Date.now();
    if (this.availableWindowsShellsCache && now - this.availableWindowsShellsCache.ts < 60_000) {
      return this.availableWindowsShellsCache.shells;
    }
    if (this.availableWindowsShellsInFlight) return this.availableWindowsShellsInFlight;
    const pending = (async () => {
      const shells = availableWindowsShellsSchema.parse(await this.listAvailableWindowsShells?.());
      this.availableWindowsShellsCache = { shells, ts: Date.now() };
      this.resolveLaunchWindowsPowerShell = createWindowsPowerShellLaunchResolver(
        resolveExecutablePath,
        undefined,
        () => this.availableWindowsShellsCache?.shells ?? [],
      );
      return shells;
    })();
    this.availableWindowsShellsInFlight = pending;
    try {
      return await pending;
    } finally {
      this.availableWindowsShellsInFlight = undefined;
    }
  }

  private async prepareWindowsShellCatalog(): Promise<void> {
    if (process.platform !== "win32" || !this.listAvailableWindowsShells) return;
    try {
      await this.getCachedAvailableWindowsShells();
    } catch (error) {
      // Launch resolution remains synchronous. If native discovery is
      // unavailable, retain the PATH/filesystem fallbacks and continue.
      console.warn("[supervisor] native Windows shell discovery failed:", error);
    }
  }

  private resolveWindowsPowerShell(): WindowsShellPreference {
    const settings = this.sharedSettingsCache.readFresh();
    const detected = this.resolveLaunchWindowsPowerShell(settings.windowsInternalShellPath);
    if (detected) {
      return { shell: detected.path, kind: detected.kind, args: ["-NoLogo"] };
    }
    const legacy = getWindowsSystemCommand("WindowsPowerShell\\v1.0\\powershell.exe");
    if (existsSync(legacy)) {
      return { shell: legacy, kind: "powershell", args: ["-NoLogo"] };
    }
    return { shell: getWindowsSystemCommand("cmd.exe"), kind: "cmd", args: [] };
  }

  private resolveWindowsShell(
    runtime: "preferred" | "powershell" = "preferred",
  ): WindowsShellPreference {
    if (process.platform !== "win32") {
      return { shell: process.env.SHELL || "/bin/bash", kind: "cmd", args: [] };
    }
    if (runtime === "powershell") {
      return this.resolveWindowsPowerShell();
    }
    const settings = this.sharedSettingsCache.readFresh();
    if (settings.windowsShellPath !== WINDOWS_SHELL_AUTO && existsSync(settings.windowsShellPath)) {
      return selectWindowsShell(settings, [
        {
          path: settings.windowsShellPath,
          kind: inferWindowsShellKind(settings.windowsShellPath),
        },
      ]);
    }
    const detected = this.resolveLaunchWindowsPowerShell(WINDOWS_SHELL_AUTO);
    return selectWindowsShell(settings, detected ? [detected] : []);
  }

  async getCrossagentSpawnableAgents(contextTags: readonly string[] = []) {
    const { windows } = await this.agentStatusService.getAgentStatuses({
      wslDistros: [],
    });
    const settings: CrossagentVisibilitySettings = this.sharedSettingsCache.read();
    return buildSpawnableAgents(this.adapters, windows, settings, contextTags);
  }

  async getCrossagentRoutingSnapshot(): Promise<CrossagentRoutingState> {
    const { windows } = await this.agentStatusService.getAgentStatuses({
      wslDistros: [],
    });
    const settings = this.sharedSettingsCache.read();
    return {
      ranked: crossagentRoutingSnapshot(
        buildSpawnableAgents(this.adapters, windows, settings),
        crossagentRankingPreferences(settings),
      ),
      providers: listCrossagentEligibleProviders(this.adapters, windows, settings),
    };
  }

  confirmCrossagentRoutingOverride(payload: ConfirmCrossagentRoutingOverridePayload): void {
    this.routingOverridePersistence.confirm(payload);
  }

  confirmSupervisorSettingsEdits(payload: ConfirmSupervisorSettingsEditsPayload): void {
    this.settingsWriter.confirm(payload);
  }

  confirmCrossHostThreadGrants(payload: { requestId: string; ok: boolean }): void {
    this.crossHostGrantConfirmations.confirm(payload);
  }

  /** Distinct WSL distros hosting a live session for `agentKind`. */
  private getActiveWslDistros(agentKind: AgentKind): string[] {
    const distros = new Set<string>();
    for (const session of this.sessions.values()) {
      if (session.agentKind !== agentKind || session.ptyExited) continue;
      if (session.projectLocation.kind === "wsl") distros.add(session.projectLocation.distro);
    }
    return [...distros];
  }

  /** Actual detected runtime for supervisor-local quota collectors. */
  private async getUsageRuntime(
    agentKind: AgentKind,
  ): Promise<{ status: AgentStatus } | undefined> {
    if (!this.adapters.has(agentKind)) return undefined;
    const { windows, wsl } = await this.agentStatusService.getAgentStatuses({
      wslDistros: this.getActiveWslDistros(agentKind),
    });
    const statuses = [...windows, ...wsl].filter((entry) => entry.kind === agentKind);
    const usable = statuses.find((status) => {
      const variants = Object.values(status.runtimeVariants ?? {});
      if (variants.length > 0) {
        return variants.some(
          (variant) =>
            variant.installed &&
            (variant.authState === "authenticated" || status.acpSessionEstablished === true),
        );
      }
      return status.installed && status.authState === "authenticated";
    });
    return usable ? { status: usable } : undefined;
  }

  async gitRemoveWorktree(payload: GitRemoveWorktreePayload): Promise<void> {
    await this.prepareWorktreeRemovals([payload.path]);
    return this.gitService.removeWorktree(
      payload.projectLocation,
      payload.path,
      payload.force,
      payload.deleteBranch,
      payload.expectedBranch,
      payload.expectedOwnerToken,
    );
  }

  async removeExperimentWorktrees(
    payload: RemoveExperimentWorktreesPayload,
  ): Promise<RemoveExperimentWorktreesResult> {
    return this.gitService.removeExperimentWorktrees(payload, async (worktrees) => {
      await this.prepareWorktreeRemovals(worktrees.map((worktree) => worktree.path));
    });
  }

  async captureExperimentSnapshot(
    payload: CaptureExperimentSnapshotPayload,
  ): Promise<CaptureExperimentSnapshotResult> {
    const snapshot = await this.gitService.captureExperimentSnapshot(payload);
    return toPublicExperimentSnapshot(snapshot);
  }

  async judgeExperimentSnapshot(
    payload: JudgeExperimentSnapshotPayload,
  ): Promise<JudgeExperimentSnapshotResult> {
    if (payload.mode === "responses") {
      const snapshot = captureExperimentResponseSnapshot(
        payload,
        (threadId) => this.threadSessionManager.readTerminalScrollback(threadId),
        (candidate) => {
          this.emit({
            type: "experiment-judge-progress",
            experimentId: payload.experimentId,
            progress: {
              kind: "captured-response",
              threadId: candidate.threadId,
              characters: candidate.characters,
            },
          });
        },
      );
      this.emit({
        type: "experiment-judge-progress",
        experimentId: payload.experimentId,
        progress: { kind: "judging" },
      });
      const judgement = await this.generationService.judgeExperiment({
        experimentId: payload.experimentId,
        projectLocation: payload.projectLocation,
        agentKind: payload.agentKind,
        ...(payload.selection ? { selection: payload.selection } : {}),
        mode: "responses",
        prompt: payload.prompt,
        candidates: snapshot.candidates,
      });
      return { hash: snapshot.hash, ...judgement };
    }

    const snapshot = await this.gitService.captureExperimentSnapshot(payload, (candidate) => {
      this.emit({
        type: "experiment-judge-progress",
        experimentId: payload.experimentId,
        progress: {
          kind: "captured",
          threadId: candidate.threadId,
          files: candidate.files,
          insertions: candidate.insertions,
          deletions: candidate.deletions,
          ...(candidate.omittedFiles ? { omittedFiles: candidate.omittedFiles } : {}),
        },
      });
    });
    if (snapshot.candidates.every((candidate) => !candidate.diff.trim())) {
      throw new Error(msg("experiment.judge.noChanges"));
    }
    this.emit({
      type: "experiment-judge-progress",
      experimentId: payload.experimentId,
      progress: { kind: "judging" },
    });
    const judgement = await this.generationService.judgeExperiment({
      experimentId: payload.experimentId,
      projectLocation: payload.projectLocation,
      agentKind: payload.agentKind,
      ...(payload.selection ? { selection: payload.selection } : {}),
      mode: "changes",
      prompt: payload.prompt,
      candidates: snapshot.candidates.map((candidate) => ({
        threadId: candidate.threadId,
        diff: candidate.diff,
        ...(candidate.omittedFiles ? { omittedFiles: candidate.omittedFiles } : {}),
      })),
    });
    return { ...toPublicExperimentSnapshot(snapshot), ...judgement };
  }

  private async prepareWorktreeRemovals(paths: readonly string[]): Promise<void> {
    const normalizePath = (path: string) => normalizeWorktreePathForComparison(path, true);
    const normalizedTargets = new Set(paths.map(normalizePath));
    const threadIds = new Set<string>();

    for (const [threadId, session] of this.sessions) {
      const projectLocation = session.logicalProjectLocation ?? session.projectLocation;
      // A WSL location is matched by its host fs path (native drive path for
      // DrvFs) and its UNC path, since worktree paths may carry either form.
      const sessionPaths =
        projectLocation.kind === "wsl"
          ? [getWslLocationHostFsPath(projectLocation), projectLocation.uncPath]
          : [projectLocation.path];
      if (sessionPaths.some((sessionPath) => normalizedTargets.has(normalizePath(sessionPath)))) {
        threadIds.add(threadId);
      }
    }

    for (const [threadId, shell] of this.shellSessions) {
      const shellPath = shell.worktreePath ? normalizePath(shell.worktreePath) : undefined;
      if (shellPath && normalizedTargets.has(shellPath)) {
        threadIds.add(threadId);
      }
    }

    await Promise.all(
      [...threadIds].map((threadId) =>
        this.threadSessionManager.closeThread({ threadId }).catch((error) => {
          console.warn(
            `[supervisor] failed to close thread ${threadId} during worktree removal:`,
            error,
          );
        }),
      ),
    );
    await Promise.all(paths.map((path) => this.projectWatcher.unwatchWorktree(path)));
  }

  async gitPruneWorktrees(payload: GitPruneWorktreesPayload): Promise<void> {
    const managedRoots = await this.collectManagedWorktreeRoots(payload.projectLocation);
    return this.gitService.pruneWorktrees(
      payload.projectLocation,
      payload.activeWorktreePaths,
      managedRoots,
    );
  }

  /**
   * The worktree roots Poracode considers "managed" for prune: the built-in
   * default, the resolved global root (custom base or project-relative), and the
   * project-relative root. Per-project custom bases are excluded on purpose so we
   * never auto-delete a user-chosen directory.
   */
  private async collectManagedWorktreeRoots(location: ProjectLocation): Promise<string[]> {
    const settings = this.sharedSettingsCache.read();
    const builtIn = await resolveBuiltInWorktreeRoot(location);
    const global = resolveWorktreePlacement(settings, undefined, location);
    const projectRelative = resolveWorktreePlacement(
      settings,
      { mode: "project-relative" },
      location,
    );
    const roots = [builtIn, global.root, projectRelative.root].filter((root): root is string =>
      Boolean(root),
    );
    return [...new Set(roots)];
  }

  async relocateProject(payload: RelocateProjectPayload): Promise<RelocateProjectResult> {
    const { newLocation } = payload;

    // The moved repo's linked worktrees still point their `.git` files at the old
    // main-repo path; `worktree repair` rewrites those back-pointers. This also
    // implicitly validates that `newLocation` is a real git repository (it errors
    // otherwise), which we surface to the caller.
    const repairedWorktrees = await this.gitService.repairWorktrees(newLocation);

    // Path-keyed caches were built under the old location identity; drop them so
    // the next read recomputes against the new path.
    this.projectTreeService.invalidateAllCaches();
    this.fileIndexService.invalidateCacheForLocation(newLocation);

    // Re-point the file watcher at the new path (idempotent: replaces the old entry).
    await this.projectWatcher.watch(payload.projectId, newLocation);

    return { repairedWorktrees };
  }

  /** Fetch, then pull (merge or rebase) when behind, then push when ahead. */
  async gitSync(payload: GitSyncPayload, rebase: boolean): Promise<GitSyncResult> {
    const location = payload.projectLocation;
    const remote = payload.remote ?? "origin";
    await this.gitService.fetch(location, remote, false);

    const status = await this.gitService.getStatus(location);
    let pulled = false;
    let pushed = false;

    if (status.behind > 0) {
      if (rebase) {
        await this.gitService.pullRebase(location, remote);
      } else {
        await this.gitService.pull(location, remote);
      }
      pulled = true;
    }

    const afterPull = pulled ? await this.gitService.getStatus(location) : status;
    if (afterPull.ahead > 0) {
      await this.gitService.push(location, remote);
      pushed = true;
    }

    return { pulled, pushed };
  }

  async gitProjectSnapshot(payload: GitProjectSnapshotPayload): Promise<GitProjectSnapshotResult> {
    const { projectLocation, includeGhCheck } = payload;
    if (projectLocation.kind === "wsl") {
      const [snapshot, ghAvailable] = await Promise.all([
        this.gitService.batchedWslProjectSnapshot(projectLocation, false),
        includeGhCheck
          ? this.forgeReviewService.checkAvailable(projectLocation).then((r) => r.available)
          : Promise.resolve<boolean | null>(null),
      ]);
      return { ...snapshot, ghAvailable };
    }
    const [statusResult, branchesResult, worktreesResult, ghResult] = await Promise.allSettled([
      this.gitService.getStatus(projectLocation),
      this.gitService.listBranches(projectLocation, true),
      this.gitService.listWorktrees(projectLocation),
      includeGhCheck
        ? this.forgeReviewService.checkAvailable(projectLocation).then((r) => r.available)
        : Promise.resolve<boolean | null>(null),
    ]);
    return {
      status: statusResult.status === "fulfilled" ? statusResult.value : null,
      branches: branchesResult.status === "fulfilled" ? branchesResult.value : null,
      worktrees: worktreesResult.status === "fulfilled" ? worktreesResult.value.worktrees : null,
      ghAvailable: ghResult.status === "fulfilled" ? ghResult.value : null,
    };
  }

  async cloneRepo(payload: CloneRepoPayload): Promise<CloneRepoResult> {
    const { parentLocation, name, source } = payload;
    if (source.kind === "github") {
      return this.githubService.cloneRepo(
        parentLocation,
        name,
        source.nameWithOwner,
        source.account,
      );
    }
    return this.gitService.cloneFromUrl(parentLocation, name, source.url);
  }

  async detectSetupScript(payload: DetectSetupScriptPayload): Promise<DetectSetupScriptResult> {
    const candidates: { file: string; command: string }[] = [
      { file: "pnpm-lock.yaml", command: "pnpm install" },
      { file: "bun.lockb", command: "bun install" },
      { file: "bun.lock", command: "bun install" },
      { file: "yarn.lock", command: "yarn install" },
      { file: "package-lock.json", command: "npm install" },
      { file: "poetry.lock", command: "poetry install" },
      { file: "Pipfile.lock", command: "pipenv install" },
      { file: "requirements.txt", command: "pip install -r requirements.txt" },
      { file: "Cargo.lock", command: "cargo fetch" },
      { file: "go.sum", command: "go mod download" },
      { file: "Gemfile.lock", command: "bundle install" },
      { file: "composer.lock", command: "composer install" },
    ];

    const location = payload.projectLocation;
    if (location.kind === "wsl") {
      if (!this.wslBridgeClient) return {};
      const paths = candidates.map((candidate) => joinProjectPosixPath(location, candidate.file));
      const { stats } = await this.wslBridgeClient.stat(location, paths);
      for (let index = 0; index < candidates.length; index += 1) {
        if (stats[index]?.isFile) {
          return { setupScript: candidates[index]!.command };
        }
      }
      return {};
    }

    const dir = location.path;
    for (const candidate of candidates) {
      if (existsSync(join(dir, candidate.file))) {
        return { setupScript: candidate.command };
      }
    }
    return {};
  }

  releaseWslBridgeIfUnused(distro: string): void {
    if (!this.hasLiveWslSession(distro)) {
      this.wslHookBridge?.releaseBridge(distro);
    }
  }

  private hasLiveWslSession(distro?: string): boolean {
    return [...this.sessions.values()].some(
      (session) =>
        session.status !== "inactive" &&
        !session.ignoreExit &&
        !session.ptyExited &&
        session.projectLocation.kind === "wsl" &&
        (distro === undefined || session.projectLocation.distro === distro),
    );
  }

  /** Distinct distros with a live session, for provider-owned cross-environment reads. */
  private getLiveWslDistros(): string[] {
    const distros = new Set<string>();
    for (const session of this.sessions.values()) {
      if (session.status === "inactive" || session.ignoreExit || session.ptyExited) continue;
      if (session.projectLocation.kind === "wsl") distros.add(session.projectLocation.distro);
    }
    return [...distros];
  }

  dispose(): void {
    void this.disposeAsync();
  }

  /**
   * Forward one durable write-back acknowledgement toward the executor.
   * Loss-tolerant by contract — see execd-r5-protocol.md decision 3.
   */
  acknowledgeExecutionOutput(executionGenerationId: string, committedHighWaterByte: number): void {
    try {
      // One byte-level acknowledgement path for every executor kind: a WSL v2
      // execution routes to its daemon (executionId is the host generation id),
      // everything else keeps the Windows executor path unchanged.
      if (this.wslexecClient?.acknowledgeOutput(executionGenerationId, committedHighWaterByte))
        return;
      this.executorService.sendOutputAck(executionGenerationId, committedHighWaterByte);
    } catch {
      // A dropped acknowledgement permits retransmission, never release.
    }
  }

  /**
   * Recovered-execution authority is capability-based: the native execd path
   * (Windows or POSIX) and the WSL wslexec-v2 path both own durable executions across a host
   * restart. The returned kind is the routing decision; the capability witness
   * for WSL is the staged helper plus a v2 continuity client.
   */
  private hasRecoveredExecutionAuthority(
    location: ProjectLocation,
  ): "windows" | "posix" | "wsl" | undefined {
    if (location.kind === "windows") return "windows";
    if (location.kind === "posix") return "posix";
    if (
      location.kind === "wsl" &&
      this.wslexecClient?.isContinuityAvailable(location.distro) === true
    )
      return "wsl";
    return undefined;
  }

  /** WSL v2 continuity exists but is daemon-owned, not host-driven. */
  private refusedWslRecovery(location: ProjectLocation): boolean {
    return (
      location.kind === "wsl" && this.wslexecClient?.isContinuityAvailable(location.distro) === true
    );
  }

  /**
   * Host-restart recovery for wslexec-v2 executions. This mirrors the Windows
   * executionAuthority actions but replaces the transport and identity steps:
   * attach inventory -> per-claim readopt at the ledger high-water -> adopted
   * pty -> recovered-session attach. Finals are readopt-then-collect-final.
   * Replay is buffered by the client until the recovered pty is attached, so no
   * byte is decoded into a pty with no listener.
   */
  async wslExecutionAuthority(input: unknown): Promise<WslExecutionAuthorityReply> {
    const parsed = wslExecutionAuthorityRequestSchema.safeParse(input);
    if (!parsed.success)
      throw new Error("Invalid WSL execution authority request version or shape.");
    const request = parsed.data;
    const client = this.wslexecClient;
    if (!client || !client.isContinuityAvailable(request.distro))
      return wslRecoveryFailure(
        "EUNAVAIL",
        `wslexec-v2 continuity is unavailable for distro "${request.distro}"`,
      );
    switch (request.action) {
      case "inventory":
        return this.wslInventory(client, request.distro);
      case "readopt":
        return this.wslReadopt(client, request);
      case "attach": {
        const pending = this.wslPendingAdoptions.get(request.executionId);
        if (!pending)
          return wslRecoveryFailure(
            "ERECOVERY",
            `execution "${request.executionId}" has no pending re-adoption`,
          );
        if (pending.finalRecord)
          return wslRecoveryFailure(
            "ERECOVERY",
            `execution "${request.executionId}" retired since inventory; collect its final record`,
          );
        const attached = this.attachWslAdoption(client, pending, request);
        if (!attached.ok) return attached.reply;
        return {
          version: WSL_RECOVERY_PROTOCOL_VERSION,
          ok: true,
          action: "attach",
          executorInstanceId: pending.executorInstanceId,
        };
      }
      case "collect-final":
        return this.wslCollectFinal(client, request);
    }
  }

  private async wslInventory(
    client: WslexecV2Client,
    distro: string,
  ): Promise<WslExecutionAuthorityReply> {
    const attached = await client.ensureAttached(distro);
    if (!attached)
      return wslRecoveryFailure(
        "EUNAVAIL",
        `wslexec-v2 attach inventory is unavailable for "${distro}"`,
      );
    for (const item of attached.inventory) {
      if (
        !Number.isSafeInteger(item.pid) ||
        item.pid <= 0 ||
        !["running", "exited", "retired", "unresolved"].includes(item.state)
      )
        return wslRecoveryFailure(
          "EPROTOCOL",
          `wslexec-v2 inventory item "${item.executionId}" is malformed`,
        );
    }
    // Only a live candidate needs `/proc` identity evidence, and all probes
    // share one fixed budget. Serial probing let a slow distro spend the
    // daemon's lease one pid at a time; this reply must stay bounded no matter
    // how many orphans the distro reports.
    const livePids = attached.inventory
      .filter(
        (item) => item.retired !== true && (item.state === "running" || item.state === "exited"),
      )
      .map((item) => item.pid);
    const processStarts = await readWslProcessStartTimes(distro, livePids);
    const items: Extract<WslExecutionAuthorityReply, { ok: true; action: "inventory" }>["items"] =
      attached.inventory.map((item) => {
        const processStart = processStarts.get(item.pid);
        return {
          executionId: item.executionId,
          state: item.state as "running" | "exited" | "retired" | "unresolved",
          pid: item.pid,
          streamGenerationId: item.streamGenerationId,
          retainedFrom: item.retainedFrom,
          retainedTo: item.retainedTo,
          ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
          ...(item.signal !== undefined ? { signal: item.signal } : {}),
          ...(item.retired === true ? { retired: true } : {}),
          ...(processStart ? { processStart } : {}),
        };
      });
    return {
      version: WSL_RECOVERY_PROTOCOL_VERSION,
      ok: true,
      action: "inventory",
      executorInstanceId: attached.executorInstanceId,
      items,
    };
  }

  private async wslReadopt(
    client: WslexecV2Client,
    request: Extract<WslExecutionAuthorityRequest, { action: "readopt" }>,
  ): Promise<WslExecutionAuthorityReply> {
    if (this.wslPendingAdoptions.has(request.executionId))
      return wslRecoveryFailure(
        "ERECOVERY",
        `execution "${request.executionId}" already has a pending re-adoption`,
      );
    const attached = await client.ensureAttached(request.distro);
    if (!attached)
      return wslRecoveryFailure(
        "EUNAVAIL",
        `wslexec-v2 attach inventory is unavailable for "${request.distro}"`,
      );
    const item = attached.inventory.find((entry) => entry.executionId === request.executionId);
    if (!item)
      return wslRecoveryFailure(
        "ENOEXECUTION",
        `execution "${request.executionId}" is absent from the daemon inventory`,
      );
    const holder: { pty?: WslexecPty | undefined } = {};
    const continuity = {
      readoptHighWater: () => holder.pty?.streamCommit()?.highWaterByte ?? request.highWater,
    };
    const result = await client.adoptExecution(
      request.distro,
      request.executionId,
      {
        highWater: request.highWater,
        streamGenerationId: request.streamGenerationId,
      },
      continuity,
    );
    if (!result.ok)
      return wslRecoveryFailure(
        result.response.error?.code === "ENOEXECUTION" ? "ENOEXECUTION" : "ERECOVERY",
        result.response.error?.detail ?? "wslexec-v2 re-adoption was refused",
      );
    const readopted = result.adoption.readopted;
    const final = result.adoption.final;
    // A final record needs no live pid identity; probing a retired pid would
    // only spend recovery budget on a /proc read that can never succeed.
    const processStart = final
      ? undefined
      : await readWslProcessStartTime(request.distro, item.pid);
    let finalItem: WslRecoveryInventoryItem | undefined;
    if (final) {
      // The daemon served this readopt from a final record: the execution
      // retired after the inventory snapshot. Report the daemon's own final
      // evidence so the host reconciles the claim through its existing
      // retirement rules instead of completing a live re-adoption.
      finalItem = {
        executionId: request.executionId,
        state: final.retired ? "retired" : "unresolved",
        pid: item.pid,
        streamGenerationId: readopted.streamGenerationId,
        retainedFrom: readopted.retainedFrom,
        retainedTo: readopted.retainedTo,
        ...(final.exitCode !== undefined ? { exitCode: final.exitCode } : {}),
        ...(final.signal !== undefined ? { signal: final.signal } : {}),
        ...(final.retired ? { retired: true } : {}),
      };
    }
    const pending: WslPendingAdoption = {
      distro: request.distro,
      executionId: request.executionId,
      highWater: request.highWater,
      pid: item.pid,
      ...(processStart ? { processStart } : {}),
      readopted,
      executorInstanceId: result.adoption.executorInstanceId ?? attached.executorInstanceId,
      holder,
      ...(final ? { finalRecord: true } : {}),
    };
    this.wslPendingAdoptions.set(request.executionId, pending);
    return {
      version: WSL_RECOVERY_PROTOCOL_VERSION,
      ok: true,
      action: "readopt",
      executorInstanceId: pending.executorInstanceId,
      pid: pending.pid,
      ...(pending.processStart ? { processStart: pending.processStart } : {}),
      verdict: pending.readopted.verdict,
      streamGenerationId: pending.readopted.streamGenerationId,
      retainedFrom: pending.readopted.retainedFrom,
      retainedTo: pending.readopted.retainedTo,
      state: final ? "final" : "live",
      ...(finalItem ? { finalItem } : {}),
    };
  }

  private attachWslAdoption(
    client: WslexecV2Client,
    pending: WslPendingAdoption,
    request: Extract<WslExecutionAuthorityRequest, { action: "attach" }>,
  ):
    | { ok: true; pty: WslexecPty }
    | { ok: false; reply: Extract<WslExecutionAuthorityReply, { ok: false }> } {
    if (
      request.distro !== pending.distro ||
      request.session.threadId !== request.scopeKey ||
      request.streamGenerationId !== pending.readopted.streamGenerationId ||
      request.pid !== pending.pid ||
      request.highWater !== pending.highWater
    ) {
      this.wslPendingAdoptions.delete(request.executionId);
      client.forgetExecution(request.executionId);
      return {
        ok: false,
        reply: wslRecoveryFailure(
          "EIDENTITY",
          "WSL recovered execution identity does not match its re-adoption",
        ),
      };
    }
    const execution: ControlledPtyExecution = {
      operationId: request.executionId,
      operationSeq: request.operationSeq,
      executionGenerationId: request.executionId,
      leaseId: request.leaseId,
      scopeKey: request.scopeKey,
    };
    const adoption: WslexecPtyAdoption = {
      pid: pending.pid,
      highWater: pending.highWater,
      streamGenerationId: pending.readopted.streamGenerationId,
    };
    let pty: WslexecPty | undefined;
    try {
      pty = createAdoptedWslexecPty(
        client,
        {
          distro: request.distro,
          executionId: request.executionId,
          scopeKey: request.scopeKey,
          cols: request.cols,
          rows: request.rows,
        },
        adoption,
      );
      pending.holder.pty = pty;
      this.threadSessionManager.attachRecoveredExecution(
        request.session,
        pty,
        execution,
        pending.readopted.streamGenerationId,
      );
      if (!client.releaseAdoptedExecution(request.executionId, (event) => pty!.dispatch(event)))
        throw new Error("wslexec adopted execution was lost before its replay was released.");
    } catch (error) {
      this.wslPendingAdoptions.delete(request.executionId);
      client.forgetExecution(request.executionId);
      void pty?.close().catch(() => {});
      return {
        ok: false,
        reply: wslRecoveryFailure(
          "EATTACH",
          error instanceof Error ? error.message : "recovered WSL session could not be attached",
        ),
      };
    }
    this.wslPendingAdoptions.delete(request.executionId);
    return { ok: true, pty };
  }

  private async wslCollectFinal(
    client: WslexecV2Client,
    request: Extract<WslExecutionAuthorityRequest, { action: "collect-final" }>,
  ): Promise<WslExecutionAuthorityReply> {
    let pending = this.wslPendingAdoptions.get(request.executionId);
    if (!pending) {
      const readopted = await this.wslReadopt(client, {
        version: WSL_RECOVERY_PROTOCOL_VERSION,
        action: "readopt",
        distro: request.distro,
        executionId: request.executionId,
        highWater: request.highWater,
        streamGenerationId: request.streamGenerationId,
      });
      if (!readopted.ok) return readopted;
      pending = this.wslPendingAdoptions.get(request.executionId);
      if (!pending)
        return wslRecoveryFailure(
          "ERECOVERY",
          `execution "${request.executionId}" has no pending final re-adoption`,
        );
    }
    const executorInstanceId = pending.executorInstanceId;
    const attached = this.attachWslAdoption(client, pending, {
      version: WSL_RECOVERY_PROTOCOL_VERSION,
      action: "attach",
      distro: request.distro,
      executionId: request.executionId,
      highWater: request.highWater,
      streamGenerationId: pending.readopted.streamGenerationId,
      operationSeq: request.operationSeq,
      leaseId: request.leaseId,
      scopeKey: request.scopeKey,
      pid: pending.pid,
      ...(pending.processStart ? { processStart: pending.processStart } : {}),
      cols: request.cols,
      rows: request.rows,
      session: request.session,
    });
    if (!attached.ok) return attached.reply;
    // A readopt that was served from a final record already collected the
    // terminal tail into the adoption buffer; requesting collect-final again
    // would replay the same terminal events.
    const collected = pending.finalRecord
      ? { ok: true as const }
      : await client.requestCollectFinal(request.executionId);
    if (!collected.ok) {
      // A final record that is already released cannot be reproduced. Close
      // the adopted pty honestly instead of leaving a session that can never
      // receive its recorded exit.
      void attached.pty.close().catch(() => {});
      return wslRecoveryFailure(
        collected.error?.code === "ENOEXECUTION" ? "ENOEXECUTION" : "ERECOVERY",
        collected.error?.detail ?? "wslexec-v2 final record collection was refused",
      );
    }
    // A fully durable final range replays nothing, so the normal write-back
    // acknowledgement never fires. Release the daemon's final record with the
    // durable ledger high-water now that the terminal events were delivered.
    if (request.highWater >= pending.readopted.retainedTo)
      await client.acknowledgeFinalRange(request.distro, request.executionId, request.highWater);
    return {
      version: WSL_RECOVERY_PROTOCOL_VERSION,
      ok: true,
      action: "collect-final",
      executorInstanceId,
    };
  }

  /**
   * Executor terminal rules for a recovered PTY. The holder mirrors the
   * fresh-spawn path: the re-adopted session is captured once, so a frame that
   * arrives after a later replacement is dropped rather than applied to it.
   */
  private recoveredExecutorTerminalCallbacks(terminalSession: {
    current?: SessionRuntime;
  }): ExecutorTerminalCallbacks {
    const pipeline = recoveredTerminalPipeline(this.threadSessionManager);
    return {
      onOscEvent: (frame) => {
        const session = terminalSession.current;
        if (session) pipeline.handlePreExtractedOscEvents(session, [frame]);
      },
      onTerminalStatus: (frame) => {
        const session = terminalSession.current;
        if (session) pipeline.handleExecutorTerminalStatus(session, frame);
      },
      onTerminalAutoResponse: (frame) => {
        const session = terminalSession.current;
        if (session) pipeline.handleExecutorAutoResponse(session, frame);
      },
    };
  }

  async executionAuthority(input: unknown): Promise<unknown> {
    const parsed = execdControlRequestSchema.safeParse(input);
    if (!parsed.success) throw new Error("Invalid executor authority request version or shape.");
    const request = parsed.data;
    switch (request.action) {
      case "prepare": {
        if (this.executorService.disconnected)
          this.executorService = new ExecdExecutorService(
            () => resolveSupervisorExecdPath(),
            this.onExecutorConnectionLost,
          );
        const ready = await this.executorService.prepare(
          request.authority,
          request.provisioning.storeMode,
          {
            provisioning: request.provisioning,
            incarnation: request.incarnation,
            reconnect: request.reconnect,
            ...(request.expected ? { expected: request.expected } : {}),
          },
        );
        return ready
          ? { version: EXECD_CONTROL_VERSION, ready }
          : { version: EXECD_CONTROL_VERSION, unavailable: true };
      }
      case "offer":
        return {
          version: EXECD_CONTROL_VERSION,
          barrier: await this.executorService.offer(request.authority),
        };
      case "open":
        return {
          version: EXECD_CONTROL_VERSION,
          opened: await this.executorService.open(request.authority),
        };
      case "inventory":
        return {
          version: EXECD_CONTROL_VERSION,
          inventory: await this.executorService.inventory(request.authority),
        };
      case "readopt":
        if (request.request.type !== "readopt")
          throw new Error("Invalid executor re-adoption request.");
        return {
          version: EXECD_CONTROL_VERSION,
          readopted: await this.executorService.readopt(request.request),
        };
      case "attach": {
        const attachAuthority = this.hasRecoveredExecutionAuthority(
          request.session.projectLocation,
        );
        if (attachAuthority !== "windows" && attachAuthority !== "posix")
          throw new Error(
            this.refusedWslRecovery(request.session.projectLocation)
              ? "WSL execution continuity uses the wslexec recovery transport."
              : "Recovered terminal metadata is unavailable.",
          );
        const windowsLocation = request.session.projectLocation;
        if (windowsLocation.kind !== "windows" && windowsLocation.kind !== "posix")
          throw new Error("Recovered terminal metadata is unavailable.");
        const {
          request: adoption,
          result,
          execution,
        } = this.executorService.adoption(request.executionGenerationId);
        const adapter = this.adapters.get(request.session.agentKind);
        if (!adapter || request.session.threadId !== execution.scopeKey)
          throw new Error("Recovered terminal metadata is unavailable.");
        try {
          const argv = request.session.sessionRef
            ? await adapter.buildResumeArgv(
                request.session.projectLocation,
                request.session.config,
                "",
                request.session.sessionRef,
              )
            : await adapter.buildLaunchArgv(
                request.session.projectLocation,
                request.session.config,
                "",
              );
          let command: Awaited<ReturnType<typeof resolveLaunchSpec>>;
          try {
            command = await resolveLaunchSpec(request.session.projectLocation, argv);
          } finally {
            await argv.cleanup?.();
          }
          const terminalSession: { current?: SessionRuntime } = {};
          const terminalRules = this.recoveredExecutorTerminalCallbacks(terminalSession);
          const pty = this.executorService.attachPty(
            command.command,
            {
              name: "xterm-color",
              cols: result.cols,
              rows: result.rows,
              cwd: command.cwd ?? windowsLocation.path,
              env: {},
            },
            execution,
            result,
            adoption.pid,
            adoption.creationTicks,
            terminalRules,
          );
          this.threadSessionManager.attachRecoveredExecution(
            request.session,
            pty,
            execution,
            result.streamGenerationId,
          );
          const recoveredSession = this.threadSessionManager.sessions.get(request.session.threadId);
          if (recoveredSession) terminalSession.current = recoveredSession;
          // Re-adopted PTYs bypass the spawn pipeline's factory wiring, so bind
          // the handle's pre-extracted OSC batches before replay is released.
          if (terminalRules.onOscEvent) bindExecutorTerminalOsc(pty, terminalRules.onOscEvent);
          this.executorService.releaseAdoption(request.executionGenerationId);
          return { version: EXECD_CONTROL_VERSION, attached: true };
        } catch {
          this.executorService.fail(new Error("Recovered terminal session could not be attached."));
          throw new Error("Recovered terminal session could not be attached.");
        }
      }
      case "collect-final": {
        const collectFinalAuthority = this.hasRecoveredExecutionAuthority(
          request.session.projectLocation,
        );
        if (collectFinalAuthority !== "windows" && collectFinalAuthority !== "posix")
          throw new Error(
            this.refusedWslRecovery(request.session.projectLocation)
              ? "WSL final-output collection uses the wslexec recovery transport."
              : "Recovered final output could not be collected.",
          );
        const execution = {
          operationId: request.operationId,
          operationSeq: request.operationSeq,
          executionGenerationId: request.executionGenerationId,
          leaseId: request.leaseId,
          scopeKey: request.session.threadId,
        };
        try {
          const collector = this.executorService.collectFinal({
            execution,
            streamGenerationId: request.streamGenerationId,
            startByte: request.committedHighWaterByte,
            finalToByte: request.finalToByte,
            exitCode: request.exitCode,
          });
          this.threadSessionManager.attachRecoveredExecution(
            request.session,
            collector,
            execution,
            request.streamGenerationId,
          );
          this.executorService.beginCollectFinal(collector);
          return { version: EXECD_CONTROL_VERSION, collected: true };
        } catch {
          this.executorService.fail(new Error("Recovered final output could not be collected."));
          throw new Error("Recovered final output could not be collected.");
        }
      }
    }
  }

  async disposeAsync(): Promise<void> {
    await joinRuntimeShutdown([
      () => retireMacKeychainCommands(),
      () => this.agentRegistryService.disposeAcpAuthentications(),
      () => this.mcpOAuthRelay.dispose(),
      () => this.mcpAppsService.dispose(),
      () => this.mcpOAuthService.dispose(),
      () => this.mcpAuthenticationService.dispose(),
      () => this.hexVoiceService.dispose(),
      async () => {
        // Every disposal below is attempted even when a sibling fails; the
        // failures are rethrown only after the whole teardown ran, so a bad
        // step can no longer skip the wslexec/staging/git client retirement.
        const failures: Error[] = [];
        const recordFailure = (description: string, error: unknown): void => {
          console.warn(`[supervisor] ${description}:`, error);
          failures.push(error instanceof Error ? error : new Error(String(error)));
        };
        const attemptSync = (description: string, step: () => void): void => {
          try {
            step();
          } catch (error) {
            recordFailure(description, error);
          }
        };
        const attempt = async (
          description: string,
          step: () => void | Promise<void>,
        ): Promise<void> => {
          try {
            await step();
          } catch (error) {
            recordFailure(description, error);
          }
        };

        attemptSync("supervisor preference disposal failed", () =>
          this.disposeWindowsPowerShellPreference(),
        );
        attemptSync("WSL credential scope disposal failed", () =>
          this.disposeWslCredentialProjectScope(),
        );
        attemptSync("routing override persistence dispose failed", () =>
          this.routingOverridePersistence.dispose(),
        );
        attemptSync("settings writer dispose failed", () => this.settingsWriter.dispose());
        attemptSync("cross-host grant confirmations dispose failed", () =>
          this.crossHostGrantConfirmations.dispose(),
        );
        attemptSync("usage service stop failed", () => this.usageService.stop());
        attemptSync("MCP probe service dispose failed", () => this.mcpProbeService.dispose());
        attemptSync("LSP manager dispose failed", () => this.lspManager.dispose());
        try {
          await this._projectWatcher?.dispose();
        } catch (error) {
          recordFailure("project watcher dispose failed", error);
        }
        let ptysExited = false;
        try {
          ptysExited = await this.threadSessionManager.dispose();
        } catch (error) {
          recordFailure("thread session manager dispose failed", error);
        }
        // Subagent custody is owned by the run manager, not the thread session
        // manager: join/retry every child retirement still holding capacity
        // (bounded per child) before reporting shutdown.
        await this.subagentRunManager.retryRetirements().catch((error) => {
          console.warn("[supervisor] subagent retirement retry failed:", error);
        });
        if (!ptysExited) {
          failures.push(
            new Error("Supervisor PTY shutdown was not confirmed before the deadline."),
          );
        }
        await attempt("executor service shutdown failed", () => this.executorService.shutdown());
        await attempt("crossagent MCP ingress dispose failed", () =>
          this.crossagentMcpIngress.dispose(),
        );
        await attempt("shared settings cache dispose failed", () =>
          this.sharedSettingsCache.dispose(),
        );
        await attempt("CLI hook plugin coordinator dispose failed", () =>
          this.cliHookPluginCoordinator.dispose(),
        );
        // Join per-distro staging workers so no isolated filesystem handle
        // outlives the runtime that owned it.
        await attempt("WSL staging worker dispose failed", () => disposeWslStagingService());
        // wslfs daemons would exit on stdin EOF anyway; killing them here
        // just makes teardown prompt instead of pipe-latency-dependent.
        await attempt("WSL filesystem client dispose failed", () => this.wslfsClient?.dispose());
        // wslexec v2 detachment: end the launcher channel and leave the
        // long-lived daemon (and its executions) to a future attach.
        await attempt("WSL execution client dispose failed", () => this.wslexecClient?.dispose());
        await attempt("WSL command client dispose failed", () => this.wslCommandClient?.dispose());
        await attempt("WSL watch client dispose failed", () => this.wslWatchClient?.dispose());
        await attempt("Git execution worker dispose failed", () => disposeGitExecWorker());
        await attempt("native Git helper dispose failed", () => disposeNativeGitHelper());
        await attempt("provider shutdown failed", async () => {
          await Promise.all(
            [...this.adapters.values()].map(async (adapter) => {
              try {
                await adapter.shutdown?.();
              } catch (error) {
                console.warn("[supervisor] provider shutdown failed:", adapter.kind, error);
              }
            }),
          );
        });
        const [firstFailure] = failures;
        if (firstFailure && failures.length === 1) throw firstFailure;
        if (firstFailure) {
          throw new AggregateError(failures, "Supervisor disposal did not complete cleanly.");
        }
      },
    ]);
  }

  private handlePtyData(session: SessionRuntime, data: string): void {
    this.threadSessionManager.handlePtyDataForTests(session, data);
  }

  private spawnThread(input: unknown): unknown {
    return this.threadSessionManager.spawnThreadForTests(
      input as Parameters<typeof this.threadSessionManager.spawnThreadForTests>[0],
    );
  }
}
