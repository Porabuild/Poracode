import type { ActivityThread } from "@/host/db/activity";
import type { ThreadEditBatch } from "@/host/remote/server/threadMetadataCommands";
import type { Project, RemoteThreadCommand, Thread } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import type { RemoteProjectCommand, RemoteProjectCommandResult } from "@/shared/remote";
import {
  StreamableHttpMcpIngress,
  type PooledMcpIdentityResolver,
  type StreamableHttpMcpIngressInfo,
} from "../mcp/StreamableHttpMcpIngress";
import type { ScheduleService } from "../schedules/ScheduleService";
import type {
  CreateAppThreadLaunchOptions,
  CreateAppThreadRequest,
  CreateAppThreadResult,
} from "../threads/appThreadLauncher";
import { ThreadStateBroker } from "../threads/threadStateBroker";
import {
  APP_CONTROLS_MCP_INSTRUCTIONS,
  APP_CONTROLS_MCP_SERVER_INFO,
  TOOLS,
  dispatchTool,
  formatToolResult,
  isKnownToolName,
  type AppControlsAppInfo,
  type AppControlsNotifyResult,
  type AppControlsSettingsGateway,
  type AppControlsSupervisorCaller,
  type AppControlsToolContext,
  type AppControlsUpdateCheck,
} from "./mcp/toolRegistry";

export type AppControlsMcpIngressInfo = StreamableHttpMcpIngressInfo;

/** Main-side seams the app-controls MCP server acts through. */
export interface AppControlsMcpIngressDeps {
  readonly listenerScope: import("@/host/remote/managedListener").ShellListenerControl | string;
  scheduleService: ScheduleService;
  getThread(threadId: string): ActivityThread | null;
  getThreads(): ActivityThread[];
  readThread(threadId: string): Promise<Thread | null>;
  readThreads(): Promise<Thread[]>;
  getProjects(): Project[];
  getProject(projectId: string): Project | null;
  getProjectNotes: AppControlsToolContext["getProjectNotes"];
  compareAndSetProjectNotes?: NonNullable<AppControlsToolContext["compareAndSetProjectNotes"]>;
  directoryExists(path: string): boolean;
  applyProjectCommand(command: RemoteProjectCommand): Promise<RemoteProjectCommandResult>;
  updateProject(project: Project, previous: Project): Promise<void>;
  settings: AppControlsSettingsGateway;
  assertCanPersistSecrets(): void;
  getAppInfo(): AppControlsAppInfo;
  supervisor: AppControlsSupervisorCaller;
  runtime?: NonNullable<AppControlsToolContext["runtime"]>;
  projectActions?: NonNullable<AppControlsToolContext["projectActions"]>;
  prWatches?: NonNullable<AppControlsToolContext["prWatches"]>;
  reopenThread?: NonNullable<AppControlsToolContext["reopenThread"]>;
  revertCheckpoint?: NonNullable<AppControlsToolContext["revertCheckpoint"]>;
  gitState?: NonNullable<AppControlsToolContext["gitState"]>;
  deviceWorkspace?: NonNullable<AppControlsToolContext["deviceWorkspace"]>;
  applyThreadLifecycle?: NonNullable<AppControlsToolContext["applyThreadLifecycle"]>;
  importSession?: NonNullable<AppControlsToolContext["importSession"]>;
  editCatalog?: NonNullable<AppControlsToolContext["editCatalog"]>;
  experiments?: NonNullable<AppControlsToolContext["experiments"]>;
  moveThreadToWorktree?: NonNullable<AppControlsToolContext["moveThreadToWorktree"]>;
  handoffThread?: NonNullable<AppControlsToolContext["handoffThread"]>;
  transferThread?: NonNullable<AppControlsToolContext["transferThread"]>;
  syncMemory?: NonNullable<AppControlsToolContext["syncMemory"]>;
  readCrossHostThread?: NonNullable<AppControlsToolContext["readCrossHostThread"]>;
  hasCrossHostThreadReadGrant?: NonNullable<AppControlsToolContext["hasCrossHostThreadReadGrant"]>;
  waitForCrossHostThreadReadGrant?: NonNullable<
    AppControlsToolContext["waitForCrossHostThreadReadGrant"]
  >;
  localPorts?: NonNullable<AppControlsToolContext["localPorts"]>;
  openProviderLogin?: NonNullable<AppControlsToolContext["openProviderLogin"]>;
  /** Per-call launch admission options stay host-only and ephemeral. */
  createThread(
    request: CreateAppThreadRequest,
    options?: CreateAppThreadLaunchOptions,
  ): Promise<CreateAppThreadResult>;
  emitRemoteThreadCommand(command: RemoteThreadCommand): boolean | Promise<boolean>;
  /** Fails closed when durable experiment ownership cannot be read. */
  isExperimentGroup(groupId: string): boolean | Promise<boolean>;
  commitThreadEdits(batch: ThreadEditBatch): Promise<void>;
  /** Bounded thread invalidation for host-local writes (optional for legacy embedders). */
  publishThreadsChanged?(threadIds: readonly string[]): void;
  /** Diagnostics sink for consumed background failures (optional). */
  reportError?(error: unknown): void;
  openThreadInUi(threadId: string): boolean;
  notifyUser(input: {
    title: string;
    body: string;
    threadId: string;
  }): AppControlsNotifyResult | Promise<AppControlsNotifyResult>;
  checkForUpdate(): Promise<AppControlsUpdateCheck>;
  resolvePooledIdentity?: PooledMcpIdentityResolver;
}

export class AppControlsMcpIngress {
  private readonly ingress: StreamableHttpMcpIngress<AppControlsToolContext>;
  /** Persistent live-status cache + wait surface, fed by {@link observeSupervisorEvent}. */
  private readonly threadStates = new ThreadStateBroker();
  private readonly calls = new Set<Promise<unknown>>();
  private disposed = false;
  private starting: Promise<AppControlsMcpIngressInfo> | null = null;
  private disposal: Promise<void> | null = null;

  constructor(deps: AppControlsMcpIngressDeps) {
    this.ingress = new StreamableHttpMcpIngress<AppControlsToolContext>({
      serverId: "app-controls",
      listenerScope: deps.listenerScope,
      ...(deps.resolvePooledIdentity ? { resolvePooledIdentity: deps.resolvePooledIdentity } : {}),
      serverInfo: { ...APP_CONTROLS_MCP_SERVER_INFO },
      instructions: APP_CONTROLS_MCP_INSTRUCTIONS,
      tools: TOOLS,
      isKnownToolName,
      buildContext: (identity, requestSignal) =>
        this.disposed
          ? null
          : { ...deps, identity, requestSignal, threadStates: this.threadStates },
      dispatchTool: (name, args, context) => this.dispatch(() => dispatchTool(name, args, context)),
      formatToolResult,
    });
  }

  /** Wire into the supervisor event tap (main.ts / headless host `onEvent`). */
  observeSupervisorEvent(event: SupervisorEvent): void {
    this.threadStates.observe(event);
  }

  start(): Promise<AppControlsMcpIngressInfo> {
    if (this.disposed) return Promise.reject(new Error("App-controls ingress is shutting down."));
    this.starting ??= this.ingress
      .start()
      .then((info) => {
        if (this.disposed) throw new Error("App-controls ingress is shutting down.");
        return info;
      })
      .catch((error: unknown) => {
        this.starting = null;
        throw error;
      });
    return this.starting;
  }

  getInfo(): AppControlsMcpIngressInfo | null {
    return this.disposed ? null : this.ingress.getInfo();
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    this.threadStates.dispose();
    const ingressStop = this.ingress.dispose();
    this.disposal = Promise.allSettled([
      ingressStop,
      Promise.resolve(this.starting).catch(() => undefined),
      Promise.allSettled([...this.calls]),
    ]).then(([ingress]) => {
      if (ingress.status === "rejected") throw ingress.reason;
    });
    return this.disposal;
  }

  private dispatch(operation: () => Promise<unknown>): Promise<unknown> {
    if (this.disposed) return Promise.reject(new Error("App-controls ingress is shutting down."));
    const result = Promise.withResolvers<unknown>();
    this.calls.add(result.promise);
    void result.promise.then(
      () => this.calls.delete(result.promise),
      () => this.calls.delete(result.promise),
    );
    void Promise.resolve()
      .then(() => {
        if (this.disposed) throw new Error("App-controls ingress is shutting down.");
        return operation();
      })
      .then(result.resolve, result.reject);
    return result.promise;
  }
}
