import "fake-indexeddb/auto";
import {
  forgetThreadRuntimeWindow,
  hydrateThreadRuntimeItems,
  invalidateThreadRuntimeHydration,
  seedOlderThreadRuntimeItemsCursor,
} from "@/renderer/state/chatRuntimePersister";
import { retainRendererEventInterest } from "@/renderer/state/rendererEventInterests";
import { forgetPendingCatalogEdit } from "@/renderer/state/pendingCatalogEdits";
import {
  captureThreadFollowUpQueueSnapshot,
  isThreadFollowUpQueueSnapshotCurrent,
  useThreadFollowUpQueueStore,
} from "./threadFollowUpQueueStore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentStatus, GitStatusResult, Project, Thread } from "@/shared/contracts";
import { agentStatusSchema } from "@/shared/contracts";
import type {
  IpcProcedureName,
  IpcProcedurePayload,
  IpcProcedureResult,
  PoracodeBridge,
} from "@/shared/ipc";
import type { GitStatePatch, GitStateSnapshot } from "@/shared/gitState";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import {
  PORACODE_REMOTE_PROTOCOL_VERSION,
  type RemoteGitSummaries,
  type RemoteWebSocketClientMessage,
} from "@/shared/remote";
import { REMOTE_HTTP_BRIDGE_VERSION } from "@/shared/remote/httpBridgeProtocol";
import { PORACODE_CLIENT_RUNTIME_VERSION } from "@/shared/clientRuntime";
import { RemoteClientError, RemoteDesktopClient } from "@/shared/remote/client";
import { entityHost } from "./entityHost";
import { readHostThreadExistence } from "./hostThreadLaunch";
import { hostServiceCapabilities } from "@/shared/hostControlProtocol";
import { __resetRemoteServersStoreForTest, useRemoteServersStore } from "./remoteServersStore";
import {
  noteProjectCommandResultsCapability,
  __resetProjectCommandResultsCapabilityForTest,
} from "./remote/projectCommandResultsCapability";
import {
  closeRemoteServerEventSocket,
  EnvironmentCascadeConfirmationRequiredError,
} from "./remoteServers/sessionReconnect";
import * as refreshTokens from "./remoteServers/refreshTokens";
import { environmentChildGrantSubject } from "./remoteServers/environmentSessions";
import {
  __forgetRefreshTokenForTest,
  __peekRefreshTokenForTest,
  connectionRefreshSubject,
  rememberRefreshToken,
  rememberRefreshTokenForSubject,
} from "./remoteServers/refreshTokens";
import { installRemoteProjectWorkspaceSync, syncRemoteAppRows } from "./remoteServers/appRows";
import { selectBrowserBridgeDesktop } from "./remoteServers/browserBridge";
import { filterRemoteThreadEvent } from "./remoteServers/eventRouting";
import { mainProcessFetch } from "./remoteServers/mainProcessFetch";
import { resetRemoteHttpBridgeClientForTest } from "./remoteServers/remoteHttpBridgeClient";
import type {
  RemoteClientFactory,
  RemoteEnvironmentTransport,
  RemoteServerRecord,
  RemoteSocketFactory,
  RemoteSocketLike,
} from "./remoteServers/types";
import { useAgentStatusesStore } from "./agentStatusesStore";
import { makeStatus } from "./agentStatusesStore.testFixtures";
import { useAppStore } from "./appStore";
import { useSharedSettings } from "./sharedSettingsStore";
import { useWorkspaceStore } from "./workspaceStore";
import { useGitStore } from "./gitStore";
import { normalizeRuntimeSnapshotLaunchConfig } from "./slices/threadSlice";
import {
  onRemoteTerminalExited,
  setRemoteTerminalSocketSender,
  watchRemoteTerminal,
} from "./remoteTerminalFeed";
import { remoteProjectId, remoteThreadId, projectRemoteProject } from "./remoteProjection";
import {
  __resetProjectSettingsLoaderForTest,
  ensureProjectMcpServersLoaded,
  isProjectMcpServersLoaded,
} from "@/renderer/state/projectSettings/projectSettingsLoader";
import {
  bumpRemoteServerGeneration,
  getRemoteServerEventSocketEntry,
  remoteServerResumeFence,
  remoteServerSnapshotEpoch,
  remoteServerSnapshotSeq,
} from "./remoteServers/eventSocketRegistry";
import { renameProject } from "../actions/projectActions";
import { routeRemoteProcedure } from "../remoteProcedureRouter";
import {
  installBrowserClientRuntime,
  installClientRuntime,
  resetClientRuntimeForTest,
} from "@/renderer/clientRuntime";
import {
  resetBrowserMirror,
  startBrowserWatch,
  stopBrowserWatch,
} from "@/renderer/browser/browserMirror";
import { useBrowserPanelStore } from "./browserPanelStore";
import { dynamicActivate } from "@/renderer/i18n/i18n";

// Keep IndexedDB's task scheduler real while controlling connection deadlines.
function useFakeConnectionTimers(): void {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
}

async function invokeRemoteRoute<Name extends IpcProcedureName>(
  procedure: Name,
  payload: IpcProcedurePayload<Name>,
): Promise<IpcProcedureResult<Name> | undefined> {
  const decision = routeRemoteProcedure(procedure, payload);
  return decision.kind === "remote" ? decision.result : undefined;
}

const bridge = vi.hoisted(() => ({
  sshConnect: vi.fn<() => Promise<unknown>>(),
  sshDisconnect: vi.fn<() => Promise<void>>(async () => {}),
  // Seeded literal because this hoisted mock runs before module imports; the
  // suite's beforeEach pins it to the real REMOTE_HTTP_BRIDGE_VERSION.
  remoteHttpBridgeVersion: 2,
  openRemoteHttpBridge: vi.fn<() => Promise<unknown>>(),
  cancelRemoteHttpBridge: vi.fn<() => Promise<void>>(async () => {}),
  appendUsageEvents: vi.fn<() => Promise<void>>(async () => {}),
}));
vi.mock("@/renderer/bridge", () => ({
  readBridge: () => bridge,
  isQuickComposerWindow: () => false,
  isConversationWindow: () => false,
}));

const browserBridge = vi.hoisted(() => ({
  setClient: vi.fn<(client: RemoteDesktopClient | null) => void>(),
}));
vi.mock("@/renderer/browser/remoteBridge", () => ({
  setRemoteBridgeClient: (client: RemoteDesktopClient | null) => browserBridge.setClient(client),
}));

// Hydration into the shared runtime store is covered by storeSync's own tests;
// here we only assert the remote store calls it.
const sync = vi.hoisted(() => ({
  applyThreadSnapshot: vi.fn<
    (snapshot: unknown) => { readonly installedAuthoritativeHistory: boolean }
  >(() => ({ installedAuthoritativeHistory: true })),
  dispatchRemoteSupervisorEvent: vi.fn<(value: unknown) => void>(),
}));
vi.mock("@/renderer/state/remote", async (importOriginal) => {
  // Keep collectRuntimeEventsFromSupervisoryMessage (used by filterRemoteThreadEvent)
  // and the other pure helpers real; only stub the two store mutators.
  const actual = await importOriginal<typeof import("@/renderer/state/remote")>();
  return {
    ...actual,
    applyThreadSnapshot: (snapshot: unknown) => sync.applyThreadSnapshot(snapshot),
    dispatchRemoteSupervisorEvent: (
      value: unknown,
      hooks?: {
        onGitSummaries?: (summaries: RemoteGitSummaries) => void;
        onGitState?: (patch: GitStatePatch) => void;
      },
    ) => {
      sync.dispatchRemoteSupervisorEvent(value);
      if (
        value &&
        typeof value === "object" &&
        (value as { type?: unknown }).type === "remote-git-summaries"
      ) {
        hooks?.onGitSummaries?.((value as { summaries: RemoteGitSummaries }).summaries);
      }
      if (
        value &&
        typeof value === "object" &&
        (value as { type?: unknown }).type === "remote-git-state"
      ) {
        hooks?.onGitState?.((value as { patch: GitStatePatch }).patch);
      }
    },
  };
});

// The store toasts on action failures (finding #6). Stub the toast surface so
// the tests don't need a live HeroUI toast provider mounted.
const toastDanger = vi.hoisted(() => vi.fn<(message: string) => void>());
vi.mock("@heroui/react", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, toast: { ...(actual.toast as object), danger: toastDanger } };
});

const proj: Project = {
  id: "p1",
  name: "Remote App",
  location: { kind: "posix", path: "/r/app" },
  createdAt: "2026-01-01T00:00:00.000Z",
};
const proj2: Project = {
  ...proj,
  id: "p2",
  name: "Second App",
  location: { kind: "posix", path: "/r/two" },
};

const remoteThread = {
  id: "rt-1",
  projectId: "p1",
  title: "Remote thread",
  agentKind: "claude",
  config: { foo: "bar" },
  status: "idle",
} as unknown as Thread; // shape-checked loosely; only fields the store reads matter

function seedRemoteThreadOwner(): void {
  const projectedId = remoteThreadId("d1", "rt-1");
  useAppStore.setState((state) => ({
    threads: [
      ...state.threads.filter((thread) => thread.id !== projectedId),
      {
        ...remoteThread,
        id: projectedId,
        remoteId: "rt-1",
        remoteServerId: "d1",
        projectId: remoteProjectId("d1", "p1"),
      } as Thread,
    ],
  }));
}

function gitStatus(behind: number): GitStatusResult {
  return {
    isRepo: true,
    branch: "main",
    tracking: "origin/main",
    hasRemote: true,
    remoteInfo: null,
    ahead: 0,
    behind,
    staged: [],
    unstaged: [],
    totalInsertions: 0,
    totalDeletions: 0,
  };
}

function gitState(behind: number, revision = 1): GitStateSnapshot {
  return {
    revision,
    projects: {
      p1: {
        ref: { hostId: "d1", projectId: "p1" },
        status: gitStatus(behind),
        refreshedAt: "now",
      },
    },
    targets: {},
    pullRequests: {},
    pullRequestKeyByBranch: {},
    projectPullRequestLists: {},
  };
}

type RemoteThreadHistorySnapshot = Awaited<ReturnType<RemoteDesktopClient["threadHistory"]>>;
type RemoteShellSnapshot = Awaited<ReturnType<RemoteDesktopClient["snapshot"]>>;

function remoteThreadSnapshot(threadId: string): RemoteThreadHistorySnapshot {
  return {
    snapshotSeq: 1,
    thread: { ...remoteThread, id: threadId, title: `Remote ${threadId}` },
    runtimeItems: [],
    completedTurns: [],
    contextUsage: null,
    updatedAt: "now",
  };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function makeSocket(overrides: Partial<RemoteSocketLike> = {}): RemoteSocketLike {
  return { close: vi.fn<() => void>(), onmessage: null, onclose: null, ...overrides };
}

/**
 * V5 plan 2.1: the event session treats a seq jump as a client-detected loss
 * and reconnects from the last applied seq. The real server delivers every
 * seq to a connected client contiguously, so fixtures raise the resume cursor
 * densely with silent filler frames before the frame under test.
 */
function deliverFillersThrough(socket: RemoteSocketLike, seq: number): void {
  for (let filler = 2; filler < seq; filler += 1) {
    socket.onmessage?.({
      data: JSON.stringify({ type: "event", seq: filler, event: { type: "noop" } }),
    });
  }
}

function makeClient(opts?: {
  snapshotProjects?: Project[];
  snapshotThrows?: boolean;
  snapshot?: RemoteDesktopClient["snapshot"];
  /** B4 negotiation verdict for the default bounded stubs. */
  boundedNegotiation?: "bounded" | "legacy";
  boundedShellSnapshot?: RemoteDesktopClient["boundedShellSnapshot"];
  boundedThreadListPage?: RemoteDesktopClient["boundedThreadListPage"];
  boundedProjectListPage?: RemoteDesktopClient["boundedProjectListPage"];
  boundedCatalogMembership?: RemoteDesktopClient["boundedCatalogMembership"];
  boundedThreadHistory?: RemoteDesktopClient["boundedThreadHistory"];
  boundedThreadHistoryItems?: RemoteDesktopClient["boundedThreadHistoryItems"];
  boundedThreadTurns?: RemoteDesktopClient["boundedThreadTurns"];
  agentStatuses?: RemoteDesktopClient["agentStatuses"];
  agentSlashCommands?: RemoteDesktopClient["agentSlashCommands"];
  environment?: RemoteDesktopClient["environment"];
  environmentHttpBaseUrl?: string;
  hostMode?: "desktop" | "helper";
  autoUpdate?: boolean;
  browserPanel?: boolean;
  osNotifications?: boolean;
  projectCommand?: RemoteDesktopClient["projectCommand"];
  projectNotes?: RemoteDesktopClient["projectNotes"];
  projectSettings?: RemoteDesktopClient["projectSettings"];
  interruptThread?: RemoteDesktopClient["interruptThread"];
  closeThread?: RemoteDesktopClient["closeThread"];
  threadHistory?: RemoteDesktopClient["threadHistory"];
  threadRuntimeItemsPage?: RemoteDesktopClient["threadRuntimeItemsPage"];
  websocketTicket?: RemoteDesktopClient["websocketTicket"];
  websocketUrl?: RemoteDesktopClient["websocketUrl"];
  sendThreadCommand?: RemoteDesktopClient["sendThreadCommand"];
  sendThreadInput?: RemoteDesktopClient["sendThreadInput"];
  uploadAttachment?: RemoteDesktopClient["uploadAttachment"];
  startThread?: RemoteDesktopClient["startThread"];
  startNewThread?: RemoteDesktopClient["startNewThread"];
  writeTerminal?: RemoteDesktopClient["writeTerminal"];
  resizeTerminal?: RemoteDesktopClient["resizeTerminal"];
  startShell?: RemoteDesktopClient["startShell"];
  closeShell?: RemoteDesktopClient["closeShell"];
  callRemoteProcedure?: RemoteDesktopClient["callRemoteProcedure"];
  hostUpdateState?: RemoteDesktopClient["hostUpdateState"];
  checkHostUpdate?: RemoteDesktopClient["checkHostUpdate"];
  settings?: RemoteDesktopClient["settings"];
  installHostUpdate?: RemoteDesktopClient["installHostUpdate"];
}): RemoteDesktopClient {
  const boundedNegotiation = opts?.boundedNegotiation ?? "bounded";
  const snapshotImpl: RemoteDesktopClient["snapshot"] =
    opts?.snapshot ??
    (async () => {
      if (opts?.snapshotThrows) throw new Error("boom");
      return {
        snapshotSeq: 0,
        projects: opts?.snapshotProjects ?? [proj],
        threads: [],
        runtimeSummariesByThread: {},
        updatedAt: "now",
      };
    });
  const threadHistoryImpl: RemoteDesktopClient["threadHistory"] =
    opts?.threadHistory ?? (async () => remoteThreadSnapshot(remoteThread.id));
  return {
    // Gate 6 items 4.2/4.6: the store attaches the token-refresh lifecycle and
    // the certificate pin to every client it builds.
    setTokenLifecycle: () => {},
    setCertFingerprintPin: () => {},
    refreshTokens: async () => null,
    exchangePairingCredential: async () => ({
      accessToken: "acc-token",
      tokenType: "Bearer" as const,
      expiresAt: "2099-01-01T00:00:00.000Z",
      scopes: ["session:read", "projects:manage"],
    }),
    environment:
      opts?.environment ??
      (async () => ({
        protocolVersion: PORACODE_REMOTE_PROTOCOL_VERSION,
        ...(opts?.hostMode ? { hostMode: opts.hostMode } : {}),
        desktopId: "d1",
        label: "Server One",
        appVersion: "1.0",
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["bearer-access-token"],
          scopes: ["session:read", "projects:manage"],
        },
        endpoints: {
          httpBaseUrl: opts?.environmentHttpBaseUrl ?? "http://192.168.1.9:38987/",
          wsBaseUrl: "ws://192.168.1.9:38987/",
        },
      })),
    agentStatuses:
      opts?.agentStatuses ?? (async () => ({ windows: [], wsl: [], updatedAt: "now" })),
    agentSlashCommands: opts?.agentSlashCommands ?? (async (kind) => ({ kind, commands: [] })),
    snapshot: snapshotImpl,
    boundedShellSnapshot:
      opts?.boundedShellSnapshot ??
      (async () => {
        if (boundedNegotiation === "legacy") {
          return {
            negotiation: "legacy" as const,
            page: {
              snapshotSeq: 0,
              projects: [],
              threads: [],
              runtimeSummariesByThread: {},
              updatedAt: "legacy-probe",
            },
          };
        }
        const page = await snapshotImpl({});
        return {
          negotiation: "bounded" as const,
          page: {
            ...page,
            reads: "bounded-v1" as const,
            threadsNextCursor: null,
            projectsNextCursor: null,
          },
        };
      }),
    boundedThreadListPage:
      opts?.boundedThreadListPage ??
      (async () => ({
        negotiation: "bounded" as const,
        page: {
          threads: [],
          runtimeSummariesByThread: {},
          nextCursor: null,
          reads: "bounded-v1" as const,
        },
      })),
    boundedProjectListPage:
      opts?.boundedProjectListPage ??
      (async () => ({
        projects: [],
        projectsNextCursor: null,
        reads: "bounded-v1" as const,
      })),
    boundedCatalogMembership:
      opts?.boundedCatalogMembership ??
      (async (request: { threadIds?: string[]; projectIds?: string[] }) => ({
        existingThreadIds: request.threadIds ?? [],
        existingProjectIds: request.projectIds ?? [],
      })),
    boundedThreadHistory:
      opts?.boundedThreadHistory ??
      (async (threadId: string) => {
        const page = await threadHistoryImpl(threadId);
        if (boundedNegotiation === "legacy") return { negotiation: "legacy" as const, page };
        return {
          negotiation: "bounded" as const,
          page: { ...page, reads: "bounded-v1" as const, completedTurnsNextCursor: null },
        };
      }),
    boundedThreadHistoryItems:
      opts?.boundedThreadHistoryItems ??
      (async () => ({
        negotiation: "bounded" as const,
        page: { items: [], nextCursor: null, reads: "bounded-v1" as const },
      })),
    boundedThreadTurns:
      opts?.boundedThreadTurns ??
      (async () => ({
        turns: [],
        completedTurnsNextCursor: null,
        reads: "bounded-v1" as const,
      })),
    projectCommand:
      opts?.projectCommand ?? (async () => ({ projects: opts?.snapshotProjects ?? [proj] })),
    projectNotes: opts?.projectNotes ?? (async () => null),
    projectSettings: opts?.projectSettings ?? (async () => ({})),
    interruptThread: opts?.interruptThread ?? (async () => {}),
    closeThread: opts?.closeThread ?? (async () => {}),
    threadHistory: threadHistoryImpl,
    threadRuntimeItemsPage:
      opts?.threadRuntimeItemsPage ?? (async () => ({ items: [], nextCursor: null })),
    websocketTicket: opts?.websocketTicket ?? (async () => "ticket-1"),
    websocketUrl: opts?.websocketUrl ?? (() => "ws://192.168.1.9:38987/ws?ticket=ticket-1"),
    parseSocketMessage: (value: string) => JSON.parse(value),
    sendThreadCommand: opts?.sendThreadCommand ?? (async () => {}),
    sendThreadInput: opts?.sendThreadInput ?? (async () => {}),
    uploadAttachment: opts?.uploadAttachment ?? (async () => "/remote/attachment.png"),
    startThread: opts?.startThread ?? (async () => ({ threadId: remoteThread.id })),
    startNewThread: opts?.startNewThread ?? (async () => ({ threadId: crypto.randomUUID() })),
    writeTerminal: opts?.writeTerminal ?? (async () => {}),
    resizeTerminal: opts?.resizeTerminal ?? (async () => {}),
    startShell: opts?.startShell ?? (async () => {}),
    closeShell: opts?.closeShell ?? (async () => {}),
    callRemoteProcedure: opts?.callRemoteProcedure ?? (async () => ({})),
    hostUpdateState:
      opts?.hostUpdateState ??
      (async () => ({ currentVersion: "1.0", status: { type: "update-not-available" } })),
    checkHostUpdate:
      opts?.checkHostUpdate ??
      (async () => ({ currentVersion: "1.0", status: { type: "update-not-available" } })),
    settings: opts?.settings ?? (async () => ({})),
    installHostUpdate: opts?.installHostUpdate ?? (async () => {}),
    describeHost: async () =>
      hostServiceCapabilities({
        autoUpdate: opts?.autoUpdate ?? opts?.hostMode !== "helper",
        browserPanel: opts?.browserPanel ?? opts?.hostMode !== "helper",
        osNotifications: opts?.osNotifications ?? opts?.hostMode === "desktop",
      }),
  } as unknown as RemoteDesktopClient;
}

function factoryFor(client: RemoteDesktopClient): RemoteClientFactory {
  return () => client;
}

function makeEnvironment(
  appVersion = "1.0",
): Awaited<ReturnType<RemoteDesktopClient["environment"]>> {
  return {
    protocolVersion: PORACODE_REMOTE_PROTOCOL_VERSION,
    hostMode: "desktop",
    desktopId: "d1",
    label: "Server One",
    appVersion,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      scopes: ["session:read", "projects:manage"],
    },
    endpoints: {
      httpBaseUrl: "http://192.168.1.9:38987/",
      wsBaseUrl: "ws://192.168.1.9:38987/",
    },
  };
}

/**
 * Pair a server, then tear down its pair-time event stream and reinstall the
 * socket factory. Opening a thread restarts the same per-server stream, letting
 * tests observe that shared socket in isolation.
 */
async function pairIsolated(socketFactory: RemoteSocketFactory): Promise<void> {
  await useRemoteServersStore.getState().pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
  // Closes the pair-time event socket; opening a thread restarts it afterward.
  useRemoteServersStore.getState().setSocketFactory(socketFactory);
}

const clientWorkspaces = [
  {
    id: "client-work",
    name: "Work",
    createdAt: "2026-01-01T00:00:00.000Z",
    icon: "briefcase" as const,
  },
  {
    id: "client-side",
    name: "Side Hustle",
    createdAt: "2026-01-01T00:00:00.000Z",
    icon: "rocket" as const,
  },
];

/** Point this browser at a client-owned workspace list for one test. */
function installClientWorkspaces(
  workspaces: typeof clientWorkspaces | readonly [],
  activeWorkspaceId: string | null,
): () => void {
  const previousWorkspaces = useSharedSettings.getState().workspaces ?? [];
  const previousActive = useWorkspaceStore.getState().activeWorkspaceId;
  useSharedSettings.setState({ workspaces: [...workspaces] });
  useWorkspaceStore.setState({ activeWorkspaceId });
  return () => {
    useSharedSettings.setState({ workspaces: previousWorkspaces });
    useWorkspaceStore.setState({ activeWorkspaceId: previousActive });
  };
}

describe("useRemoteServersStore", () => {
  let uninstallWorkspaceSync: (() => void) | null = null;

  beforeEach(async () => {
    localStorage.clear();
    // Pairing now opens a per-server event socket; fully reset process-local
    // connection state so sockets/timers/seq cursors don't bleed across tests.
    __resetRemoteServersStoreForTest();
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    useRemoteServersStore.getState().setSocketFactory(() => makeSocket());
    const resetPersistence = useRemoteServersStore.setState({
      servers: [],
      runtime: {},
      hostUpdates: {},
      excludedProjectIds: {},
      projectWorkspaceIds: {},
      projectNameOverrides: {},
      lastKnownProjects: {},
      openThread: null,
    });
    useAppStore.setState((state) => ({
      threads: state.threads.filter((thread) => !thread.remoteServerId),
      provisioningWorktreeThreadIds: {},
    }));
    useGitStore.setState({ statuses: {}, worktreeStatuses: {} });
    sync.applyThreadSnapshot.mockClear();
    sync.dispatchRemoteSupervisorEvent.mockClear();
    toastDanger.mockClear();
    browserBridge.setClient.mockClear();
    bridge.sshConnect.mockReset();
    bridge.sshDisconnect.mockClear();
    bridge.remoteHttpBridgeVersion = REMOTE_HTTP_BRIDGE_VERSION;
    bridge.openRemoteHttpBridge.mockReset();
    bridge.cancelRemoteHttpBridge.mockClear();
    resetRemoteHttpBridgeClientForTest();
    // Mirrors the app-level wiring (app.tsx installs this at mount).
    uninstallWorkspaceSync = installRemoteProjectWorkspaceSync();
    // Await the queued storage write before inspecting the persisted reset.
    await resetPersistence;
    const persistedServers = JSON.parse(localStorage.getItem("poracode-remote-servers")!).state
      .servers;
    if (persistedServers.length !== 0) throw new Error("Remote server reset is not persisted yet");
  });

  afterEach(() => {
    uninstallWorkspaceSync?.();
    uninstallWorkspaceSync = null;
    // A loaded window must not carry into the next case.
    for (const threadId of ["rt-1", "rt-2"]) {
      const id = remoteThreadId("d1", threadId);
      invalidateThreadRuntimeHydration(id);
      useAppStore.getState().clearThreadRuntimeEvents(id);
    }
    vi.useRealTimers();
    resetClientRuntimeForTest();
    window.poracode = undefined as unknown as typeof window.poracode;
  });

  it.each(["electron", "browser"])(
    "loads a remote draft's catalog before opening a thread in %s",
    async (surface) => {
      if (surface === "browser") {
        installBrowserClientRuntime({} as PoracodeBridge);
        window.poracode = {} as PoracodeBridge;
      }
      const status: AgentStatus = {
        kind: "claude",
        label: "Claude",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "opus", label: "Opus" }],
          efforts: [],
          modelEfforts: {},
          modes: ["agent", "plan"],
          approvalPolicies: [],
          sandboxModes: [],
          settingDefs: [],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "terminal",
          presentationMode: "terminal",
        },
      };
      const commands = [{ id: "goal", label: "goal — Set a goal" }];
      const catalog = deferred<{ kind: string; commands: typeof commands }>();
      const agentSlashCommands = vi.fn<RemoteDesktopClient["agentSlashCommands"]>(
        () => catalog.promise,
      );
      const client = makeClient({
        agentStatuses: async () => ({ windows: [status], wsl: [], updatedAt: "now" }),
        agentSlashCommands,
      });
      useRemoteServersStore.getState().setClientFactory(factoryFor(client));
      await useRemoteServersStore.getState().pairServer({
        endpoint: `http://draft-catalog-${surface}.test/`,
        token: "a",
      });
      const localStatuses = useAgentStatusesStore.getState().agentStatuses;
      const load = () => useRemoteServersStore.getState().loadAgentSlashCommands("d1", "claude");
      const first = load();
      const second = load();
      expect(agentSlashCommands).toHaveBeenCalledOnce();
      catalog.resolve({ kind: "claude", commands });
      await Promise.all([first, second]);
      expect(useRemoteServersStore.getState().openThread).toBeNull();
      expect(useRemoteServersStore.getState().runtime.d1?.agentStatuses?.windows[0]).toEqual({
        ...status,
        capabilities: { ...status.capabilities, slashCommands: commands },
      });
      expect(useAgentStatusesStore.getState().agentStatuses).toEqual(
        surface === "browser"
          ? [{ ...status, capabilities: { ...status.capabilities, slashCommands: commands } }]
          : localStatuses,
      );
      const refreshedCommands = [{ id: "review", label: "review" }];
      agentSlashCommands.mockResolvedValue({ kind: "claude", commands: refreshedCommands });
      await useRemoteServersStore.getState().refreshServer("d1", { includeAgentStatuses: true });
      expect(
        useRemoteServersStore.getState().runtime.d1?.agentStatuses?.windows[0]?.capabilities
          .slashCommands,
      ).toEqual(refreshedCommands);
      await load();
      expect(agentSlashCommands).toHaveBeenCalledTimes(2);
    },
  );

  it("retries a failed command catalog on status refresh without toasting or opening a thread", async () => {
    const status = agentStatusSchema.parse({
      kind: "claude",
      label: "Claude",
      installed: true,
      authState: "authenticated",
      capabilities: {},
    });
    const commands = [{ id: "goal", label: "goal" }];
    const agentSlashCommands = vi
      .fn<RemoteDesktopClient["agentSlashCommands"]>()
      .mockRejectedValueOnce(new Error("Catalog unavailable"))
      .mockResolvedValueOnce({ kind: "claude", commands });
    useRemoteServersStore.getState().setClientFactory(
      factoryFor(
        makeClient({
          agentStatuses: async () => ({ windows: [status], wsl: [], updatedAt: "now" }),
          agentSlashCommands,
        }),
      ),
    );
    await useRemoteServersStore.getState().pairServer({
      endpoint: "http://draft-catalog-retry.test/",
      token: "a",
    });
    await expect(
      useRemoteServersStore.getState().loadAgentSlashCommands("d1", "claude"),
    ).rejects.toThrow("Catalog unavailable");
    await useRemoteServersStore.getState().refreshServer("d1", { includeAgentStatuses: true });
    expect(agentSlashCommands).toHaveBeenCalledTimes(2);
    expect(
      useRemoteServersStore.getState().runtime.d1?.agentStatuses?.windows[0]?.capabilities
        .slashCommands,
    ).toEqual(commands);
    expect(toastDanger).not.toHaveBeenCalled();
    expect(useRemoteServersStore.getState().openThread).toBeNull();
  });

  it("does not apply a late command catalog after the connection generation changes", async () => {
    const catalog = deferred<{ kind: string; commands: [] }>();
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ agentSlashCommands: () => catalog.promise })));
    await useRemoteServersStore.getState().pairServer({
      endpoint: "http://draft-catalog-stale.test/",
      token: "a",
    });
    const pending = useRemoteServersStore.getState().loadAgentSlashCommands("d1", "claude");
    bumpRemoteServerGeneration("d1");
    const runtime = useRemoteServersStore.getState().runtime.d1;
    catalog.resolve({ kind: "claude", commands: [] });
    await pending;
    expect(useRemoteServersStore.getState().runtime.d1).toBe(runtime);
  });

  it("keeps one browser action client across refreshes of the same host", async () => {
    installBrowserClientRuntime({} as PoracodeBridge);
    window.poracode = {} as PoracodeBridge;
    const client = makeClient();
    useRemoteServersStore.getState().setClientFactory(factoryFor(client));
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Server One",
          endpoint: "http://desktop-one.test/",
          accessToken: "token-one",
          scopes: [],
        },
      ],
      runtime: {
        d1: { status: "online", projects: [proj], threads: [] },
      },
    });

    await useRemoteServersStore.getState().refreshServer("d1");
    await useRemoteServersStore.getState().refreshServer("d1");

    expect(browserBridge.setClient).toHaveBeenCalledTimes(1);
    expect(browserBridge.setClient).toHaveBeenCalledWith(client);
  });

  it("routes the selected desktop event socket to the browser mirror", async () => {
    installBrowserClientRuntime({} as PoracodeBridge);
    window.poracode = {} as PoracodeBridge;
    resetBrowserMirror();
    const sent: string[] = [];
    const socket = makeSocket({ send: (message) => sent.push(message) });
    useRemoteServersStore.getState().setSocketFactory(() => socket);
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));

    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    startBrowserWatch();

    expect(sent.map((message) => JSON.parse(message))).toContainEqual({ type: "browser-watch" });

    socket.onmessage?.({
      data: JSON.stringify({
        type: "browser-state",
        state: {
          activeTabId: "tab-1",
          tabs: [
            {
              tabId: "tab-1",
              title: "Example",
              url: "https://example.com/",
              loading: false,
              canGoBack: false,
              canGoForward: false,
            },
          ],
        },
      }),
    });

    expect(useBrowserPanelStore.getState().activeTabId).toBe("tab-1");
    stopBrowserWatch();
    resetBrowserMirror();
  });

  it("hydrates browser model settings from the selected host's agent statuses", async () => {
    installBrowserClientRuntime({} as PoracodeBridge);
    window.poracode = {} as PoracodeBridge;
    const remoteStatus = {
      kind: "codex",
      label: "Codex on desktop",
      installed: true,
      authState: "authenticated",
      capabilities: {
        models: [],
        efforts: [],
        modelEfforts: {},
        modes: [],
        approvalPolicies: [],
        sandboxModes: [],
        supportsResume: true,
        supportsDirectInput: true,
        liveInputMode: "terminal",
        presentationMode: "terminal",
        settingDefs: [],
      },
    } as AgentStatus;
    useRemoteServersStore.getState().setClientFactory(
      factoryFor(
        makeClient({
          agentStatuses: async () => ({
            windows: [remoteStatus],
            wsl: [],
            updatedAt: "now",
          }),
        }),
      ),
    );

    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    expect(useAgentStatusesStore.getState().agentStatuses).toEqual([remoteStatus]);
  });

  it("keeps browser actions on the offline owner until another host is selected", async () => {
    installBrowserClientRuntime({} as PoracodeBridge);
    window.poracode = {} as PoracodeBridge;
    const firstSnapshot = vi
      .fn<RemoteDesktopClient["snapshot"]>()
      .mockResolvedValueOnce({
        snapshotSeq: 1,
        projects: [proj],
        threads: [],
        runtimeSummariesByThread: {},
        updatedAt: "now",
      })
      .mockRejectedValueOnce(new Error("offline"));
    const first = makeClient({ snapshot: firstSnapshot });
    const second = makeClient({ snapshotProjects: [proj2] });
    useRemoteServersStore
      .getState()
      .setClientFactory((endpoint) => (endpoint.includes("desktop-one") ? first : second));
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Server One",
          endpoint: "http://desktop-one.test/",
          accessToken: "token-one",
          scopes: [],
        },
        {
          desktopId: "d2",
          label: "Server Two",
          endpoint: "http://desktop-two.test/",
          accessToken: "token-two",
          scopes: [],
        },
      ],
      runtime: {
        d1: { status: "online", projects: [proj], threads: [] },
        d2: { status: "online", projects: [proj2], threads: [] },
      },
    });

    await useRemoteServersStore.getState().refreshServer("d1");
    await useRemoteServersStore.getState().refreshServer("d1");

    expect(browserBridge.setClient).toHaveBeenLastCalledWith(first);
    selectBrowserBridgeDesktop("d2");
    expect(browserBridge.setClient).toHaveBeenLastCalledWith(second);
  });

  it("keeps the active browser action client while its only host reconnects", async () => {
    installBrowserClientRuntime({} as PoracodeBridge);
    window.poracode = {} as PoracodeBridge;
    const snapshot = vi
      .fn<RemoteDesktopClient["snapshot"]>()
      .mockResolvedValueOnce({
        snapshotSeq: 1,
        projects: [proj],
        threads: [],
        runtimeSummariesByThread: {},
        updatedAt: "now",
      })
      .mockRejectedValueOnce(new Error("offline"));
    const client = makeClient({ snapshot });
    useRemoteServersStore.getState().setClientFactory(factoryFor(client));
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Server One",
          endpoint: "http://desktop-one.test/",
          accessToken: "token-one",
          scopes: [],
        },
      ],
      runtime: {
        d1: { status: "online", projects: [proj], threads: [] },
      },
    });

    await useRemoteServersStore.getState().refreshServer("d1");
    await useRemoteServersStore.getState().refreshServer("d1");

    expect(browserBridge.setClient).toHaveBeenCalledOnce();
    expect(browserBridge.setClient).toHaveBeenLastCalledWith(client);
  });

  it("automatically checks for updates when a desktop host is paired", async () => {
    const checkHostUpdate = vi.fn<RemoteDesktopClient["checkHostUpdate"]>(async () => ({
      currentVersion: "1.0",
      status: { type: "update-not-available" },
    }));
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ autoUpdate: true, checkHostUpdate })));

    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    expect(checkHostUpdate).toHaveBeenCalledOnce();
    expect(useRemoteServersStore.getState().hostUpdates.d1).toEqual({
      currentVersion: "1.0",
      status: { type: "update-not-available" },
    });
  });

  it("does not run desktop update checks against an SSH helper", async () => {
    const checkHostUpdate = vi.fn<RemoteDesktopClient["checkHostUpdate"]>();
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ hostMode: "helper", checkHostUpdate })));

    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    expect(checkHostUpdate).not.toHaveBeenCalled();
  });

  it("waits for the installed host version before restoring the connection", async () => {
    useFakeConnectionTimers();
    const environment = vi
      .fn<RemoteDesktopClient["environment"]>()
      .mockResolvedValueOnce(makeEnvironment("1.0"))
      .mockResolvedValue(makeEnvironment("1.1"));
    const installHostUpdate = vi.fn<RemoteDesktopClient["installHostUpdate"]>(async () => {});
    const checkHostUpdate = vi.fn<RemoteDesktopClient["checkHostUpdate"]>(async () => ({
      currentVersion: "1.1",
      status: { type: "update-not-available" },
    }));
    useRemoteServersStore
      .getState()
      .setClientFactory(
        factoryFor(makeClient({ environment, installHostUpdate, checkHostUpdate })),
      );
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Server One",
          endpoint: "http://192.168.1.9:38987/",
          accessToken: "acc-token",
          scopes: ["session:read", "projects:manage"],
          appVersion: "1.0",
          hostMode: "desktop",
          hostCapabilities: hostServiceCapabilities({
            autoUpdate: true,
            osNotifications: true,
            browserPanel: true,
          }),
        },
      ],
      runtime: { d1: { status: "online", projects: [proj], threads: [] } },
      hostUpdates: {
        d1: { currentVersion: "1.0", status: { type: "downloaded", version: "1.1" } },
      },
    });

    await useRemoteServersStore.getState().installHostUpdate("d1");

    expect(installHostUpdate).toHaveBeenCalledOnce();
    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("connecting");
    expect(useRemoteServersStore.getState().hostUpdates.d1).toBeUndefined();
    expect(useRemoteServersStore.getState().hostUpdateRestarts.d1).toBe("1.1");

    await vi.advanceTimersByTimeAsync(1_000);

    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online");
    expect(useRemoteServersStore.getState().servers[0]?.appVersion).toBe("1.1");
    expect(useRemoteServersStore.getState().hostUpdateRestarts.d1).toBeUndefined();
    expect(checkHostUpdate).toHaveBeenCalledOnce();
    expect(useRemoteServersStore.getState().hostUpdates.d1).toEqual({
      currentVersion: "1.1",
      status: { type: "update-not-available" },
    });
  });

  it("ignores a stale host update response after installation starts", async () => {
    const stale = deferred<Awaited<ReturnType<RemoteDesktopClient["hostUpdateState"]>>>();
    const hostUpdateState = vi.fn<RemoteDesktopClient["hostUpdateState"]>(() => stale.promise);
    const checkHostUpdate = vi.fn<RemoteDesktopClient["checkHostUpdate"]>(async () => ({
      currentVersion: "1.1",
      status: { type: "update-not-available" },
    }));
    const client = makeClient({
      hostUpdateState,
      checkHostUpdate,
      installHostUpdate: async () => {},
      environment: async () => makeEnvironment("1.1"),
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(client));
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Server One",
          endpoint: "http://192.168.1.9:38987/",
          accessToken: "acc-token",
          scopes: ["session:read", "projects:manage"],
          appVersion: "1.0",
          hostMode: "desktop",
          hostCapabilities: hostServiceCapabilities({
            autoUpdate: true,
            osNotifications: true,
            browserPanel: true,
          }),
        },
      ],
      runtime: { d1: { status: "online", projects: [proj], threads: [] } },
      hostUpdates: {
        d1: { currentVersion: "1.0", status: { type: "downloaded", version: "1.1" } },
      },
    });

    const staleRequest = useRemoteServersStore.getState().getHostUpdateState("d1");
    await useRemoteServersStore.getState().installHostUpdate("d1");
    await vi.waitFor(() => {
      expect(useRemoteServersStore.getState().hostUpdates.d1).toEqual({
        currentVersion: "1.1",
        status: { type: "update-not-available" },
      });
    });

    stale.resolve({
      currentVersion: "1.0",
      status: { type: "downloaded", version: "1.1" },
    });
    await staleRequest;

    expect(useRemoteServersStore.getState().hostUpdates.d1).toEqual({
      currentVersion: "1.1",
      status: { type: "update-not-available" },
    });
  });

  it("stops waiting when the updated host does not reconnect in time", async () => {
    useFakeConnectionTimers();
    const environment = vi.fn<RemoteDesktopClient["environment"]>(() => new Promise(() => {}));
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ environment, installHostUpdate: async () => {} })));
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Server One",
          endpoint: "http://192.168.1.9:38987/",
          accessToken: "acc-token",
          scopes: ["session:read", "projects:manage"],
          appVersion: "1.0",
          hostMode: "desktop",
          hostCapabilities: hostServiceCapabilities({
            autoUpdate: true,
            osNotifications: true,
            browserPanel: true,
          }),
        },
      ],
      runtime: { d1: { status: "online", projects: [proj], threads: [] } },
      hostUpdates: {
        d1: { currentVersion: "1.0", status: { type: "downloaded", version: "1.1" } },
      },
    });

    await useRemoteServersStore.getState().installHostUpdate("d1");
    await useRemoteServersStore.getState().connectAll();
    await useRemoteServersStore.getState().reconnectServer("d1");
    await vi.advanceTimersByTimeAsync(60_000);

    // The restart wait gave up, and the host went back to the normal ladder
    // (one more reachability probe) instead of waiting for a manual Reconnect;
    // this fake host still answers its snapshot, so the ladder brings it back.
    expect(environment).toHaveBeenCalledTimes(2);
    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online");
    expect(useRemoteServersStore.getState().hostUpdateRestarts.d1).toBeUndefined();
  });

  it("bounds the connection refresh after the updated version appears", async () => {
    useFakeConnectionTimers();
    const environment = vi
      .fn<RemoteDesktopClient["environment"]>()
      .mockResolvedValueOnce(makeEnvironment("1.1"))
      .mockImplementation(() => new Promise(() => {}));
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ environment, installHostUpdate: async () => {} })));
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Server One",
          endpoint: "http://192.168.1.9:38987/",
          accessToken: "acc-token",
          scopes: ["session:read", "projects:manage"],
          appVersion: "1.0",
          hostMode: "desktop",
          hostCapabilities: hostServiceCapabilities({
            autoUpdate: true,
            osNotifications: true,
            browserPanel: true,
          }),
        },
      ],
      runtime: { d1: { status: "online", projects: [proj], threads: [] } },
      hostUpdates: {
        d1: { currentVersion: "1.0", status: { type: "downloaded", version: "1.1" } },
      },
    });

    await useRemoteServersStore.getState().installHostUpdate("d1");
    await vi.advanceTimersByTimeAsync(60_000);

    // The updated-version read, then the hand-back to the normal ladder, which
    // brings this fake host (it still answers its snapshot) back online.
    expect(environment).toHaveBeenCalledTimes(3);
    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online");
    expect(useRemoteServersStore.getState().hostUpdateRestarts.d1).toBeUndefined();
  });

  it("clears only the unpaired host's follow-up queues and invalidates pending reads", () => {
    const removedId = remoteThreadId("d1", "same-thread");
    const retainedId = remoteThreadId("d2", "same-thread");
    const queue = { paused: false, items: [{ id: "queued", prompt: "Continue", stagedAt: 1 }] };
    useThreadFollowUpQueueStore.getState().setQueue(removedId, queue);
    useThreadFollowUpQueueStore.getState().setQueue(retainedId, queue);
    const guard = captureThreadFollowUpQueueSnapshot(removedId);
    useRemoteServersStore.getState().removeServer("d1");
    expect(useThreadFollowUpQueueStore.getState().byThread[removedId]).toBeUndefined();
    expect(useThreadFollowUpQueueStore.getState().byThread[retainedId]?.queue).toEqual(queue);
    expect(isThreadFollowUpQueueSnapshotCurrent(removedId, guard)).toBe(false);
    useThreadFollowUpQueueStore.getState().reset();
  });

  it("ignores an update response from a removed server after it is paired again", async () => {
    const stale = deferred<Awaited<ReturnType<RemoteDesktopClient["hostUpdateState"]>>>();
    const hostUpdateState = vi
      .fn<RemoteDesktopClient["hostUpdateState"]>()
      .mockImplementationOnce(() => stale.promise)
      .mockResolvedValue({
        currentVersion: "2.0",
        status: { type: "update-not-available" },
      });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ hostUpdateState })));
    const server: RemoteServerRecord = {
      desktopId: "d1",
      label: "Server One",
      endpoint: "http://192.168.1.9:38987/",
      accessToken: "acc-token",
      scopes: ["session:read", "projects:manage"],
      appVersion: "1.0",
      hostMode: "desktop",
      hostCapabilities: hostServiceCapabilities({
        autoUpdate: true,
        osNotifications: true,
        browserPanel: true,
      }),
    };
    useRemoteServersStore.setState({
      servers: [server],
      runtime: { d1: { status: "online", projects: [proj], threads: [] } },
    });

    const staleRequest = useRemoteServersStore.getState().getHostUpdateState("d1");
    useRemoteServersStore.getState().removeServer("d1");
    useRemoteServersStore.setState({
      servers: [server],
      runtime: { d1: { status: "online", projects: [proj], threads: [] } },
    });
    await useRemoteServersStore.getState().getHostUpdateState("d1");

    stale.resolve({
      currentVersion: "1.0",
      status: { type: "downloaded", version: "1.1" },
    });
    await staleRequest;

    expect(useRemoteServersStore.getState().hostUpdates.d1).toEqual({
      currentVersion: "2.0",
      status: { type: "update-not-available" },
    });
  });

  it("ignores an update reconnect snapshot after the server is removed and paired again", async () => {
    const staleSnapshot = deferred<RemoteShellSnapshot>();
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(() => staleSnapshot.promise);
    const environment = vi.fn<RemoteDesktopClient["environment"]>(async () =>
      makeEnvironment("1.1"),
    );
    useRemoteServersStore
      .getState()
      .setClientFactory(
        factoryFor(makeClient({ environment, snapshot, installHostUpdate: async () => {} })),
      );
    const server: RemoteServerRecord = {
      desktopId: "d1",
      label: "Server One",
      endpoint: "http://192.168.1.9:38987/",
      accessToken: "acc-token",
      scopes: ["session:read", "projects:manage"],
      appVersion: "1.0",
      hostMode: "desktop",
      hostCapabilities: hostServiceCapabilities({
        autoUpdate: true,
        osNotifications: true,
        browserPanel: true,
      }),
    };
    useRemoteServersStore.setState({
      servers: [server],
      runtime: { d1: { status: "online", projects: [proj], threads: [] } },
      hostUpdates: {
        d1: { currentVersion: "1.0", status: { type: "downloaded", version: "1.1" } },
      },
    });

    await useRemoteServersStore.getState().installHostUpdate("d1");
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledOnce());

    useRemoteServersStore.getState().removeServer("d1");
    useRemoteServersStore.setState({
      servers: [{ ...server, appVersion: "2.0" }],
      runtime: { d1: { status: "online", projects: [proj2], threads: [] } },
    });
    staleSnapshot.resolve({
      snapshotSeq: 99,
      projects: [proj],
      threads: [remoteThread],
      runtimeSummariesByThread: {},
      updatedAt: "stale",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({
      status: "online",
      projects: [proj2],
      threads: [],
    });
    expect(useRemoteServersStore.getState().servers[0]?.appVersion).toBe("2.0");
  });

  it("ignores an update reconnect error after the server is removed and paired again", async () => {
    const pendingEnvironment = deferred<Awaited<ReturnType<RemoteDesktopClient["environment"]>>>();
    const environment = vi.fn<RemoteDesktopClient["environment"]>(() => pendingEnvironment.promise);
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ environment, installHostUpdate: async () => {} })));
    const server: RemoteServerRecord = {
      desktopId: "d1",
      label: "Server One",
      endpoint: "http://192.168.1.9:38987/",
      accessToken: "acc-token",
      scopes: ["session:read", "projects:manage"],
      appVersion: "1.0",
      hostMode: "desktop",
      hostCapabilities: hostServiceCapabilities({
        autoUpdate: true,
        osNotifications: true,
        browserPanel: true,
      }),
    };
    useRemoteServersStore.setState({
      servers: [server],
      runtime: { d1: { status: "online", projects: [proj], threads: [] } },
      hostUpdates: {
        d1: { currentVersion: "1.0", status: { type: "downloaded", version: "1.1" } },
      },
    });

    await useRemoteServersStore.getState().installHostUpdate("d1");
    await vi.waitFor(() => expect(environment).toHaveBeenCalledOnce());

    useRemoteServersStore.getState().removeServer("d1");
    useRemoteServersStore.setState({
      servers: [{ ...server, appVersion: "2.0" }],
      runtime: { d1: { status: "online", projects: [proj2], threads: [] } },
    });
    pendingEnvironment.reject(
      new RemoteClientError(
        "This app version is incompatible with that server.",
        426,
        "protocol_version_mismatch",
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({
      status: "online",
      projects: [proj2],
    });
    expect(useRemoteServersStore.getState().runtime.d1?.message).toBeUndefined();
  });

  it("reports a protocol mismatch immediately after the host update", async () => {
    const mismatch = new RemoteClientError(
      "This app version is incompatible with that server.",
      426,
      "protocol_version_mismatch",
    );
    useRemoteServersStore.getState().setClientFactory(
      factoryFor(
        makeClient({
          environment: async () => {
            throw mismatch;
          },
          installHostUpdate: async () => {},
        }),
      ),
    );
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Server One",
          endpoint: "http://192.168.1.9:38987/",
          accessToken: "acc-token",
          scopes: ["session:read", "projects:manage"],
          appVersion: "1.0",
          hostMode: "desktop",
          hostCapabilities: hostServiceCapabilities({
            autoUpdate: true,
            osNotifications: true,
            browserPanel: true,
          }),
        },
      ],
      runtime: { d1: { status: "online", projects: [proj], threads: [] } },
      hostUpdates: {
        d1: { currentVersion: "1.0", status: { type: "downloaded", version: "1.1" } },
      },
    });

    await useRemoteServersStore.getState().installHostUpdate("d1");

    await vi.waitFor(() => {
      expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({
        status: "error",
        message: "This app version is incompatible with that server.",
      });
      expect(useRemoteServersStore.getState().hostUpdateRestarts.d1).toBeUndefined();
    });
  });

  it("clears the restart watch when the server is paired again mid-restart", async () => {
    useFakeConnectionTimers();
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ installHostUpdate: async () => {} })));
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Server One",
          endpoint: "http://192.168.1.9:38987/",
          accessToken: "acc-token",
          scopes: ["session:read", "projects:manage"],
          appVersion: "1.0",
          hostMode: "desktop",
          hostCapabilities: hostServiceCapabilities({
            autoUpdate: true,
            osNotifications: true,
            browserPanel: true,
          }),
        },
      ],
      runtime: { d1: { status: "online", projects: [proj], threads: [] } },
      hostUpdates: {
        d1: { currentVersion: "1.0", status: { type: "downloaded", version: "1.1" } },
      },
    });

    await useRemoteServersStore.getState().installHostUpdate("d1");
    expect(useRemoteServersStore.getState().hostUpdateRestarts.d1).toBe("1.1");

    await useRemoteServersStore.getState().pairServer({
      endpoint: "192.168.1.9:38987",
      token: "lc_pair_x",
    });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(useRemoteServersStore.getState().hostUpdateRestarts.d1).toBeUndefined();
    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online");
  });

  it.each([
    ["host_update_not_ready", true],
    ["install_failed", false],
  ] as const)("invalidates a stale offer only for %s", async (code, clearsOffer) => {
    const stale = deferred<Awaited<ReturnType<RemoteDesktopClient["hostUpdateState"]>>>();
    const error = new RemoteClientError("Install rejected", 409, code);
    const installHostUpdate = vi.fn<RemoteDesktopClient["installHostUpdate"]>(async () => {
      throw error;
    });
    useRemoteServersStore.getState().setClientFactory(
      factoryFor(
        makeClient({
          hostUpdateState: () => stale.promise,
          installHostUpdate,
        }),
      ),
    );
    await useRemoteServersStore.getState().pairServer({
      endpoint: "192.168.1.9:38987",
      token: "lc_pair_x",
    });
    const offer = {
      currentVersion: "1.0",
      status: { type: "downloaded", version: "1.1" } as const,
    };
    useRemoteServersStore.setState({ hostUpdates: { d1: offer } });
    const staleRequest = useRemoteServersStore.getState().getHostUpdateState("d1");

    await expect(useRemoteServersStore.getState().installHostUpdate("d1")).rejects.toBe(error);

    expect(useRemoteServersStore.getState().hostUpdates.d1).toEqual(
      clearsOffer ? undefined : offer,
    );
    expect(useRemoteServersStore.getState().hostUpdateRestarts.d1).toBeUndefined();
    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online");
    stale.resolve(offer);
    await staleRequest;
    expect(useRemoteServersStore.getState().hostUpdates.d1).toEqual(
      clearsOffer ? undefined : offer,
    );
  });

  it("installs without tracking a restart when no downloaded update is recorded", async () => {
    const installHostUpdate = vi.fn<RemoteDesktopClient["installHostUpdate"]>(async () => {});
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ installHostUpdate })));
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Server One",
          endpoint: "http://192.168.1.9:38987/",
          accessToken: "acc-token",
          scopes: ["session:read", "projects:manage"],
          appVersion: "1.0",
          hostMode: "desktop",
          hostCapabilities: hostServiceCapabilities({
            autoUpdate: true,
            osNotifications: true,
            browserPanel: true,
          }),
        },
      ],
      runtime: { d1: { status: "online", projects: [proj], threads: [] } },
      hostUpdates: {},
    });

    await useRemoteServersStore.getState().installHostUpdate("d1");

    expect(installHostUpdate).toHaveBeenCalledOnce();
    expect(useRemoteServersStore.getState().hostUpdateRestarts.d1).toBeUndefined();
  });

  it("pairs a server and stores its snapshot online", async () => {
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    const record = await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "lc_pair_x" });

    expect(record.desktopId).toBe("d1");
    expect(record.endpoint).toBe("http://192.168.1.9:38987/");
    expect(record.accessToken).toBe("acc-token");

    const state = useRemoteServersStore.getState();
    expect(state.servers).toHaveLength(1);
    expect(state.runtime.d1?.status).toBe("online");
    expect(state.runtime.d1?.projects[0]?.name).toBe("Remote App");
    expect(state.lastKnownProjects.d1).toEqual([proj]);
    expect(useAppStore.getState().projects).toContainEqual(
      expect.objectContaining({
        id: remoteProjectId("d1", "p1"),
        remoteServerId: "d1",
        remoteId: "p1",
      }),
    );
  });

  it.each([{ versions: [] }, { versions: [2] }])(
    "does not infer browser entry v1 from versions $versions",
    async ({ versions }) => {
      const environment = vi.fn<RemoteDesktopClient["environment"]>(async () => ({
        ...makeEnvironment("1.1"),
        capabilities: { browserForward: { versions } },
      }));
      useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ environment })));
      await useRemoteServersStore
        .getState()
        .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
      expect(useRemoteServersStore.getState().servers[0]?.browserForwardAvailable).toBe(false);
      await useRemoteServersStore.getState().reconnectServer("d1");
      expect(useRemoteServersStore.getState().servers[0]?.browserForwardAvailable).toBe(false);
    },
  );

  it("persists browser-forward support from the descriptor and clears it when support ends", async () => {
    const environment = vi
      .fn<RemoteDesktopClient["environment"]>(async () => makeEnvironment("1.1"))
      .mockResolvedValueOnce({
        ...makeEnvironment("1.1"),
        capabilities: { browserForward: { versions: [1] } },
      });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ environment })));

    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    expect(useRemoteServersStore.getState().servers[0]?.browserForwardAvailable).toBe(true);

    // A later descriptor without the capability is authoritative: stale
    // support must not survive the reconnect.
    await useRemoteServersStore.getState().reconnectServer("d1");
    expect(useRemoteServersStore.getState().servers[0]?.browserForwardAvailable).toBe(false);
  });

  it("probes an offline server and restores it online after a successful action", async () => {
    const gitCall = vi.fn<RemoteDesktopClient["callRemoteProcedure"]>(async () => ({}));
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ callRemoteProcedure: gitCall })));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    useRemoteServersStore.setState((state) => ({
      runtime: {
        ...state.runtime,
        d1: { ...state.runtime.d1!, status: "offline" },
      },
    }));

    await expect(
      useRemoteServersStore.getState().withClient("d1", (client) =>
        client.callRemoteProcedure("ghMergePr", {
          projectLocation: { kind: "posix", path: "/r/app" },
          prNumber: 42,
          method: "squash",
          admin: false,
        }),
      ),
    ).resolves.toEqual({});
    expect(gitCall).toHaveBeenCalledOnce();
    expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({ status: "online" });
    expect(useRemoteServersStore.getState().runtime.d1?.message).toBeUndefined();
  });

  it("keeps newer live thread state when a follow-up read-back arrives late", async () => {
    const history = Promise.withResolvers<RemoteThreadHistorySnapshot>();
    const store = useRemoteServersStore.getState();
    store.setClientFactory(factoryFor(makeClient({ threadHistory: () => history.promise })));
    await store.pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    seedRemoteThreadOwner();
    const viewId = remoteThreadId("d1", remoteThread.id);
    const host = entityHost({ id: viewId, remoteId: remoteThread.id, remoteServerId: "d1" })!;
    const reading = readHostThreadExistence(host, viewId);
    host.session.recordApplied(2, [remoteThread.id]);
    useAppStore.getState().updateThreadRuntime(viewId, {
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
    });
    expect(useAppStore.getState().threads.find((row) => row.id === viewId)?.status).toBe("working");
    history.resolve({
      ...remoteThreadSnapshot(remoteThread.id),
      snapshotSeq: 1,
      thread: { ...remoteThread, status: "inactive" },
    });
    await expect(reading).resolves.toBe("present");
    expect(useAppStore.getState().threads.find((row) => row.id === viewId)?.status).toBe("working");
  });

  it.each(["answers", "stays silent"] as const)(
    "checks HTTP timeouts against a socket that %s",
    async (peer) => {
      useFakeConnectionTimers();
      const timeout = new RemoteClientError("Request timed out", 0, "timeout");
      const sendThreadInput = vi
        .fn<RemoteDesktopClient["sendThreadInput"]>()
        .mockRejectedValue(timeout);
      const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(makeClient().snapshot);
      const send = vi.fn<(payload: string) => void>();
      const socket = makeSocket({ send, readyState: 1 });
      const socketFactory = vi.fn<RemoteSocketFactory>(() => socket);
      const store = useRemoteServersStore.getState();
      store.setClientFactory(factoryFor(makeClient({ sendThreadInput, snapshot })));
      store.setSocketFactory(socketFactory);
      await store.pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
      send.mockClear();

      await expect(
        store.withClient("d1", (client) =>
          client.sendThreadInput({
            threadId: remoteThread.id,
            config: remoteThread.config,
            prompt: "Next",
          }),
        ),
      ).rejects.toBe(timeout);
      snapshot.mockRejectedValueOnce(timeout);
      await store.refreshServer("d1");
      expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online");
      const pings = send.mock.calls
        .map(([raw]) => JSON.parse(raw) as { type: string; id: string })
        .filter((frame) => frame.type === "ping");
      expect(pings).toHaveLength(1);
      if (peer === "answers")
        socket.onmessage?.({ data: JSON.stringify({ type: "pong", id: pings[0]!.id }) });
      await vi.advanceTimersByTimeAsync(5_001);
      expect(useRemoteServersStore.getState().runtime.d1?.status).toBe(
        peer === "answers" ? "online" : "connecting",
      );
      expect(socket.close).toHaveBeenCalledTimes(peer === "answers" ? 0 : 1);
      expect(socketFactory).toHaveBeenCalledTimes(1);
      expect(sendThreadInput).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps a connected host available when its catalog is temporarily busy", async () => {
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(makeClient().snapshot);
    const socket = makeSocket({ send: vi.fn<(payload: string) => void>(), readyState: 1 });
    const store = useRemoteServersStore.getState();
    store.setClientFactory(factoryFor(makeClient({ snapshot })));
    store.setSocketFactory(() => socket);
    await store.pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    snapshot.mockRejectedValueOnce(
      new RemoteClientError("please retry", 503, "persistence_read_refused"),
    );
    await store.refreshServer("d1");
    expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({
      status: "online",
      projects: [proj],
    });
    expect(socket.close).not.toHaveBeenCalled();
  });

  it("marks an online server unreachable when an action discovers a transport failure", async () => {
    const gitCall = vi.fn<RemoteDesktopClient["callRemoteProcedure"]>(async () => {
      throw new TypeError("fetch failed");
    });
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ callRemoteProcedure: gitCall })));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    await expect(
      useRemoteServersStore.getState().withClient("d1", (client) =>
        client.callRemoteProcedure("ghMergePr", {
          projectLocation: { kind: "posix", path: "/r/app" },
          prNumber: 42,
          method: "squash",
          admin: false,
        }),
      ),
    ).rejects.toThrow("Can't reach the remote server");
    expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({
      status: "offline",
      message: "Can't reach the remote server. Check that it is online, then reconnect it.",
    });
  });

  it.each([
    [500, "internal", "Internal server error."],
    [429, "overloaded", "Too many active remote requests."],
    [429, "principal_busy", "This paired client has too much work in flight; retry shortly."],
  ])(
    "keeps a reachable server online after an application error (%s %s)",
    async (status, code, message) => {
      const gitCall = vi
        .fn<RemoteDesktopClient["callRemoteProcedure"]>()
        .mockRejectedValueOnce(new RemoteClientError(message, status, code))
        .mockResolvedValueOnce({ ok: true });
      useRemoteServersStore
        .getState()
        .setClientFactory(factoryFor(makeClient({ callRemoteProcedure: gitCall })));
      await useRemoteServersStore
        .getState()
        .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

      await expect(
        useRemoteServersStore
          .getState()
          .withClient("d1", (client) => client.callRemoteProcedure("getGitStatus", {})),
      ).rejects.toThrow(message);
      expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({ status: "online" });
      expect(useRemoteServersStore.getState().runtime.d1?.message).toBeUndefined();

      await expect(
        useRemoteServersStore
          .getState()
          .withClient("d1", (client) => client.callRemoteProcedure("getGitStatus", {})),
      ).resolves.toEqual({ ok: true });
      expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({ status: "online" });
      expect(useRemoteServersStore.getState().runtime.d1?.message).toBeUndefined();
    },
  );

  it.each(["bounded", "legacy"] as const)(
    "uses the %s bootstrap epoch on the first socket after pairing and reconnect",
    async (boundedNegotiation) => {
      const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => ({
        snapshotSeq: 42,
        snapshotEpoch: "epoch-a",
        projects: [proj],
        threads: [],
        runtimeSummariesByThread: {},
        updatedAt: "now",
      }));
      const socketFactory = vi.fn<RemoteSocketFactory>(() => makeSocket());
      useRemoteServersStore.getState().setClientFactory(
        factoryFor(
          makeClient({
            snapshot,
            boundedNegotiation,
            websocketUrl: (ticket, seq) =>
              `ws://192.168.1.9:38987/ws?ticket=${ticket}&lastSeenSeq=${seq}`,
          }),
        ),
      );
      useRemoteServersStore.getState().setSocketFactory(socketFactory);
      await useRemoteServersStore
        .getState()
        .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
      await useRemoteServersStore.getState().reconnectServer("d1");
      expect(socketFactory).toHaveBeenCalledTimes(2);
      for (const [url] of socketFactory.mock.calls) {
        expect(new URL(url).searchParams.get("lastSeenSeq")).toBe("42");
        expect(new URL(url).searchParams.get("lastSeenEpoch")).toBe("epoch-a");
      }
      expect(snapshot).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps a replacement pairing's snapshot cursor when it closes the old socket", async () => {
    let seq = 42;
    let epoch = "epoch-a";
    let pairings = 0;
    const client = makeClient({
      snapshot: async () => ({
        snapshotSeq: seq,
        snapshotEpoch: epoch,
        projects: [proj],
        threads: [],
        runtimeSummariesByThread: {},
        updatedAt: "now",
      }),
      websocketUrl: (ticket, cursor) =>
        `ws://192.168.1.9:38987/ws?ticket=${ticket}&lastSeenSeq=${cursor}`,
    });
    const exchange = client.exchangePairingCredential.bind(client);
    client.exchangePairingCredential = async (input) => ({
      ...(await exchange(input)),
      accessToken: `pair-${++pairings}`,
    });
    const socketFactory = vi.fn<RemoteSocketFactory>(() => makeSocket());
    useRemoteServersStore.getState().setClientFactory(factoryFor(client));
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    seq = 55;
    epoch = "epoch-b";
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "b" });
    expect(socketFactory).toHaveBeenCalledTimes(2);
    const replacement = new URL(socketFactory.mock.calls[1]![0]);
    expect(replacement.searchParams.get("lastSeenSeq")).toBe("55");
    expect(replacement.searchParams.get("lastSeenEpoch")).toBe("epoch-b");
    expect(remoteServerSnapshotSeq("d1")).toBe(55);
    expect(remoteServerSnapshotEpoch("d1")).toBe("epoch-b");
  });

  it("keeps the live socket and resume fence after a routine bearer rotation", async () => {
    const client = makeClient({
      snapshot: async () => ({
        snapshotSeq: 42,
        snapshotEpoch: "epoch-a",
        projects: [proj],
        threads: [],
        runtimeSummariesByThread: {},
        updatedAt: "now",
      }),
    });
    let lifecycle: Parameters<RemoteDesktopClient["setTokenLifecycle"]>[0];
    client.setTokenLifecycle = (value) => {
      lifecycle = value;
    };
    const socketFactory = vi.fn<RemoteSocketFactory>(() => makeSocket());
    useRemoteServersStore.getState().setClientFactory(factoryFor(client));
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    const fence = remoteServerResumeFence("d1");
    await lifecycle?.onTokensRefreshed({ accessToken: "rotated-access" });
    await expect(
      useRemoteServersStore.getState().openRemoteThread("d1", remoteThread.id),
    ).resolves.toBe(true);
    expect(socketFactory).toHaveBeenCalledTimes(1);
    expect(remoteServerResumeFence("d1")).toBe(fence);
    expect(remoteServerSnapshotEpoch("d1")).toBe("epoch-a");
  });

  it("installs history when its HTTP request rotates the bearer", async () => {
    let lifecycle: Parameters<RemoteDesktopClient["setTokenLifecycle"]>[0];
    const client = makeClient({
      threadHistory: async (threadId) => {
        await lifecycle?.onTokensRefreshed({ accessToken: "rotated-during-history" });
        return remoteThreadSnapshot(threadId);
      },
    });
    client.setTokenLifecycle = (value) => {
      lifecycle = value;
    };
    const socketFactory = vi.fn<RemoteSocketFactory>(() => makeSocket());
    useRemoteServersStore.getState().setClientFactory(factoryFor(client));
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await expect(
      useRemoteServersStore.getState().openRemoteThread("d1", remoteThread.id),
    ).resolves.toBe(true);
    expect(useRemoteServersStore.getState().openThread?.threadId).toBe(remoteThread.id);
    expect(sync.applyThreadSnapshot).toHaveBeenCalled();
    expect(socketFactory).toHaveBeenCalledTimes(1);
    expect(useRemoteServersStore.getState().servers[0]?.accessToken).toBe("rotated-during-history");
  });

  it("reconnects immediately while a dropped socket is waiting on backoff", async () => {
    const socketFactory = vi.fn<RemoteSocketFactory>(() => makeSocket());
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    useFakeConnectionTimers();
    try {
      socketFactory.mock.results[0]!.value.onclose?.({ code: 1006 });
      await useRemoteServersStore.getState().reconnectServer("d1");
      expect(socketFactory).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(socketFactory).toHaveBeenCalledTimes(2);
    } finally {
      __resetRemoteServersStoreForTest();
      vi.useRealTimers();
    }
  });

  it("pairs with one bounded shell and opens the live channel before reconnect metadata finishes", async () => {
    const client = makeClient();
    const shell = vi.spyOn(client, "boundedShellSnapshot");
    const legacy = vi.spyOn(client, "snapshot");
    const sockets = vi.fn<RemoteSocketFactory>(() => makeSocket());
    const store = useRemoteServersStore.getState();
    store.setClientFactory(factoryFor(client));
    store.setSocketFactory(sockets);
    await store.pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    expect(shell).toHaveBeenCalledTimes(1);
    expect(legacy).not.toHaveBeenCalled();
    const capabilities = await client.describeHost();
    const statuses = await client.agentStatuses();
    const delay = deferred<void>();
    vi.spyOn(client, "describeHost").mockImplementation(async () => {
      await delay.promise;
      return capabilities;
    });
    vi.spyOn(client, "agentStatuses").mockImplementation(async () => {
      await delay.promise;
      return statuses;
    });
    const reconnect = store.reconnectServer("d1");
    try {
      await vi.waitFor(() => expect(sockets).toHaveBeenCalledTimes(2));
      expect(shell).toHaveBeenCalledTimes(2);
      expect(client.describeHost).toHaveBeenCalledTimes(1);
      expect(client.agentStatuses).toHaveBeenCalledTimes(1);
    } finally {
      delay.resolve();
      await reconnect;
    }
    expect(useRemoteServersStore.getState().servers[0]?.hostCapabilities).toEqual(capabilities);
  });

  it("retains a rotated bearer when reconnect negotiation finishes", async () => {
    const client = makeClient();
    const environment = client.environment.bind(client);
    let lifecycle: Parameters<RemoteDesktopClient["setTokenLifecycle"]>[0];
    let rotate = false;
    client.setTokenLifecycle = (value) => {
      lifecycle = value;
    };
    client.environment = async () => {
      if (rotate) {
        rotate = false;
        await lifecycle?.onTokensRefreshed({ accessToken: "rotated-access" });
      }
      return environment();
    };
    useRemoteServersStore.getState().setClientFactory(factoryFor(client));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    rotate = true;
    await useRemoteServersStore.getState().reconnectServer("d1");
    expect(useRemoteServersStore.getState().servers[0]?.accessToken).toBe("rotated-access");
    expect(lifecycle?.accessToken?.()).toBe("rotated-access");
  });

  it.each(["rejects", "resolves"] as const)(
    "keeps a re-pair committed while reconnect capability negotiation %s",
    async (outcome) => {
      const client = makeClient();
      const describeHost = client.describeHost.bind(client);
      const held = deferred<Awaited<ReturnType<RemoteDesktopClient["describeHost"]>>>();
      let holdNextDescribe = false;
      let describeHeld = false;
      client.describeHost = async () => {
        if (!holdNextDescribe) return describeHost();
        holdNextDescribe = false;
        describeHeld = true;
        return held.promise;
      };
      let pairings = 0;
      client.exchangePairingCredential = async () => {
        pairings += 1;
        return {
          accessToken: pairings === 1 ? "acc-token" : "repaired-access",
          tokenType: "Bearer" as const,
          expiresAt: "2099-01-01T00:00:00.000Z",
          scopes: pairings === 1 ? ["session:read"] : ["session:read", "projects:manage"],
        };
      };
      useRemoteServersStore.getState().setClientFactory(factoryFor(client));
      await useRemoteServersStore
        .getState()
        .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

      holdNextDescribe = true;
      const reconnect = useRemoteServersStore.getState().reconnectServer("d1");
      await vi.waitFor(() => expect(describeHeld).toBe(true));
      await useRemoteServersStore
        .getState()
        .pairServer({ endpoint: "192.168.1.9:38987", token: "b" });
      const repaired = useRemoteServersStore.getState().servers[0];
      expect(repaired).toMatchObject({
        accessToken: "repaired-access",
        scopes: ["session:read", "projects:manage"],
      });

      if (outcome === "rejects") {
        held.reject(new RemoteClientError("Host description failed.", 503, "unavailable"));
      } else {
        held.resolve(
          hostServiceCapabilities({
            autoUpdate: false,
            browserPanel: false,
            osNotifications: false,
          }),
        );
      }
      await reconnect;

      expect(useRemoteServersStore.getState().servers).toEqual([repaired]);
    },
  );

  it("keeps a local rename made while reconnect negotiation is pending", async () => {
    const client = makeClient();
    const describeHost = client.describeHost.bind(client);
    const held = deferred<Awaited<ReturnType<RemoteDesktopClient["describeHost"]>>>();
    let holdNextDescribe = false;
    let describeHeld = false;
    client.describeHost = async () => {
      if (!holdNextDescribe) return describeHost();
      holdNextDescribe = false;
      describeHeld = true;
      return held.promise;
    };
    useRemoteServersStore.getState().setClientFactory(factoryFor(client));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    holdNextDescribe = true;
    const reconnect = useRemoteServersStore.getState().reconnectServer("d1");
    await vi.waitFor(() => expect(describeHeld).toBe(true));
    useRemoteServersStore.getState().renameServer("d1", "Build Mac");
    held.resolve(await describeHost());
    await reconnect;

    expect(useRemoteServersStore.getState().servers[0]).toMatchObject({
      label: "Build Mac",
      remoteLabel: "Server One",
      accessToken: "acc-token",
      appVersion: "1.0",
    });
  });

  it("keeps a bearer rotated while an SSH tunnel reconnects", async () => {
    const connection = {
      id: "1a2f655a-e274-4213-9a2b-029f29062fd7",
      label: "Build host",
      target: "dev@build",
    };
    const tunnel = deferred<unknown>();
    bridge.sshConnect.mockReturnValue(tunnel.promise);
    const client = makeClient();
    let lifecycle: Parameters<RemoteDesktopClient["setTokenLifecycle"]>[0];
    client.setTokenLifecycle = (value) => {
      lifecycle = value;
    };
    useRemoteServersStore.getState().setClientFactory(factoryFor(client));
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Build host",
          endpoint: "http://127.0.0.1:39001/",
          accessToken: "token",
          scopes: [],
          transport: { kind: "ssh", connection },
        },
      ],
      runtime: {},
    });

    const connecting = useRemoteServersStore.getState().connectAll();
    await vi.waitFor(() => expect(bridge.sshConnect).toHaveBeenCalledTimes(1));
    // A request still riding the live tunnel renews the session meanwhile.
    await useRemoteServersStore.getState().withClient("d1", async () => undefined);
    await lifecycle?.onTokensRefreshed({ accessToken: "rotated-access" });
    expect(useRemoteServersStore.getState().servers[0]?.accessToken).toBe("rotated-access");

    tunnel.resolve({
      connectionId: connection.id,
      endpoint: "http://127.0.0.1:39001/",
      remotePort: 38987,
    });
    await connecting;

    expect(useRemoteServersStore.getState().servers[0]).toMatchObject({
      endpoint: "http://127.0.0.1:39001/",
      accessToken: "rotated-access",
    });
    expect(lifecycle?.accessToken?.()).toBe("rotated-access");
  });

  it.each([
    [401, "Pairing expired — pair again to reconnect."],
    [403, "This client lacks the required scope."],
  ])(
    "shows a refresh that ends %i as the matching session state, never the raw 401",
    async (status, expected) => {
      let refuse = false;
      useRemoteServersStore.getState().setClientFactory(
        factoryFor(
          makeClient({
            snapshot: async () => {
              if (refuse) {
                throw new RemoteClientError(
                  status === 401
                    ? "Invalid access token."
                    : "This client lacks the required scope.",
                  status,
                  status === 401 ? "invalid_access_token" : "forbidden",
                );
              }
              return {
                snapshotSeq: 0,
                projects: [proj],
                threads: [],
                runtimeSummariesByThread: {},
                updatedAt: "now",
              };
            },
          }),
        ),
      );
      await useRemoteServersStore
        .getState()
        .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

      // A revoked session: the client's own refresh is already exhausted, so
      // the failure is the "pair again" state, not the host's wording.
      refuse = true;
      await useRemoteServersStore.getState().refreshServer("d1");

      expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({
        status: "error",
        message: expected,
      });
    },
  );

  it.each([
    ["overloaded", "Too many active remote requests for this window."],
    ["principal_busy", "This paired client has too much work in flight; retry shortly."],
  ])("localizes a %s refusal on the server status", async (code, message) => {
    await dynamicActivate("es");
    try {
      let refuse = false;
      useRemoteServersStore.getState().setClientFactory(
        factoryFor(
          makeClient({
            snapshot: async () => {
              if (refuse) throw new RemoteClientError(message, 429, code);
              return {
                snapshotSeq: 0,
                projects: [proj],
                threads: [],
                runtimeSummariesByThread: {},
                updatedAt: "now",
              };
            },
          }),
        ),
      );
      await useRemoteServersStore
        .getState()
        .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

      refuse = true;
      await useRemoteServersStore.getState().refreshServer("d1");

      expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({
        status: "error",
        message: "Hay demasiadas solicitudes remotas en curso. Inténtalo de nuevo en un momento.",
      });
    } finally {
      await dynamicActivate("en");
    }
  });

  it.each([
    ["error", () => new RemoteClientError("Too many active remote requests.", 429, "overloaded")],
    ["offline", () => new RemoteClientError("Remote request timed out.", 0, "timeout")],
  ] as const)("keeps the host's agent list when a refresh fails (%s)", async (status, failure) => {
    const remoteStatus = { kind: "codex", label: "Codex", installed: true } as AgentStatus;
    let refuse = false;
    useRemoteServersStore.getState().setClientFactory(
      factoryFor(
        makeClient({
          agentStatuses: async () => ({ windows: [remoteStatus], wsl: [], updatedAt: "now" }),
          snapshot: async () => {
            if (refuse) throw failure();
            return {
              snapshotSeq: 0,
              projects: [proj],
              threads: [],
              runtimeSummariesByThread: {},
              updatedAt: "now",
            };
          },
        }),
      ),
    );
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    // The event-driven refresh shape: agent statuses are not re-read.
    refuse = true;
    await useRemoteServersStore.getState().refreshServer("d1", { includeAgentStatuses: false });
    expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({
      status,
      agentStatuses: { windows: [remoteStatus], wsl: [] },
    });

    refuse = false;
    await useRemoteServersStore.getState().refreshServer("d1", { includeAgentStatuses: false });
    expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({
      status: "online",
      agentStatuses: { windows: [remoteStatus], wsl: [] },
    });
  });

  it("does not rewrite online state after a successful action", async () => {
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    const runtime = useRemoteServersStore.getState().runtime.d1;
    const listener = vi.fn<(state: unknown, previousState: unknown) => void>();
    const unsubscribe = useRemoteServersStore.subscribe(listener);

    await useRemoteServersStore.getState().withClient("d1", async () => "ok");

    expect(useRemoteServersStore.getState().runtime.d1).toBe(runtime);
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("allows a reconnecting server action without changing its connecting status", async () => {
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    useRemoteServersStore.setState((state) => ({
      runtime: { ...state.runtime, d1: { ...state.runtime.d1!, status: "connecting" } },
    }));

    await expect(useRemoteServersStore.getState().withClient("d1", async () => "ok")).resolves.toBe(
      "ok",
    );

    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("connecting");
  });

  it("normalizes main-process IPC fetch failures for routed controls", async () => {
    useRemoteServersStore
      .getState()
      .setClientFactory(
        (endpoint, accessToken) => new RemoteDesktopClient(endpoint, accessToken, mainProcessFetch),
      );
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Server One",
          endpoint: "http://192.168.1.9:38987/",
          accessToken: "acc-token",
          scopes: ["session:read", "projects:manage"],
        },
      ],
      runtime: {
        d1: { status: "online", projects: [proj], threads: [] },
      },
    });
    bridge.openRemoteHttpBridge.mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'poracode:remote-http-bridge-open': TypeError: fetch failed",
      ),
    );

    await expect(
      invokeRemoteRoute("getGitStatus", {
        projectLocation: { kind: "posix", path: "/r/app", remoteServerId: "d1" },
        detail: "summary",
      }),
    ).rejects.toThrow("Can't reach the remote server");
    expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({
      status: "offline",
      message: "Can't reach the remote server. Check that it is online, then reconnect it.",
    });
  });

  it("rejects a preload that advertises a different remote HTTP bridge frame set", async () => {
    installClientRuntime({
      version: PORACODE_CLIENT_RUNTIME_VERSION,
      host: "electron",
      surface: "adaptive",
      transport: "electron-backend-host",
      capabilities: {
        localBackend: true,
        manageRemoteEnvironments: true,
        nativeAppUpdates: true,
        nativeBrowserWebContents: true,
        nativeShell: true,
        nativeSsh: true,
        osNotifications: true,
      },
      procedures: bridge as never,
      native: bridge as never,
    });
    bridge.remoteHttpBridgeVersion = REMOTE_HTTP_BRIDGE_VERSION + 1;
    window.poracodeHost = {} as NonNullable<typeof window.poracodeHost>;
    try {
      await expect(mainProcessFetch("https://host.example.test/api")).rejects.toMatchObject({
        status: 0,
        code: "network",
      });
      expect(bridge.openRemoteHttpBridge).not.toHaveBeenCalled();
    } finally {
      delete window.poracodeHost;
      resetClientRuntimeForTest();
    }
  });

  it("loads project notes through an offline server recovery probe", async () => {
    const projectNotes = vi.fn<RemoteDesktopClient["projectNotes"]>(async () => ({
      projectId: "p1",
      doc: null,
      todos: [],
      updatedAt: "now",
    }));
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ projectNotes })));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    useRemoteServersStore.setState((state) => ({
      runtime: { ...state.runtime, d1: { ...state.runtime.d1!, status: "offline" } },
    }));

    await expect(
      invokeRemoteRoute("dbGetProjectNotes", {
        projectId: remoteProjectId("d1", "p1"),
      }),
    ).resolves.toMatchObject({ projectId: remoteProjectId("d1", "p1") });

    expect(projectNotes).toHaveBeenCalledWith("p1");
    expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({ status: "online" });
  });

  it("persists a local name for a remote connection", async () => {
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    useRemoteServersStore.getState().renameServer("d1", "Mac Studio");

    expect(useRemoteServersStore.getState().servers[0]?.label).toBe("Mac Studio");
    expect(useRemoteServersStore.getState().servers[0]?.remoteLabel).toBe("Server One");
    // The storage read waits for the rename's queued write to complete.
    await useRemoteServersStore.persist.getOptions().storage!.getItem("poracode-remote-servers");
    expect(
      JSON.parse(localStorage.getItem("poracode-remote-servers")!).state.servers[0].label,
    ).toBe("Mac Studio");
  });

  it("hydrates persisted servers before the initial reconnect pass", async () => {
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => makeClient().snapshot());
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ snapshot })));
    const persist = useRemoteServersStore.persist;
    const originalHasHydrated = persist.hasHydrated;
    const originalRehydrate = persist.rehydrate;
    persist.hasHydrated = vi.fn<() => boolean>(() => false);
    persist.rehydrate = vi.fn<() => Promise<void>>(async () => {
      useRemoteServersStore.setState({
        servers: [
          {
            desktopId: "d1",
            label: "Server One",
            endpoint: "http://192.168.1.9:38987/",
            accessToken: "acc-token",
            scopes: ["session:read", "projects:manage"],
          },
        ],
      });
    });

    try {
      await useRemoteServersStore.getState().connectAll();
      expect(persist.rehydrate).toHaveBeenCalledOnce();
      expect(snapshot).toHaveBeenCalledOnce();
      expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online");
    } finally {
      persist.hasHydrated = originalHasHydrated;
      persist.rehydrate = originalRehydrate;
    }
  });

  it.each(["", "expired-access"])(
    "waits for saved refresh credentials before reconnecting a restored bearer %j",
    async (accessToken) => {
      const hydration = Promise.withResolvers<void>();
      const hydrationEntered = Promise.withResolvers<void>();
      const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => {
        expect(__peekRefreshTokenForTest("d1")).toBe("saved-refresh");
        return makeClient().snapshot();
      });
      useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ snapshot })));
      // Flush earlier store writes before installing the released v2 document.
      await useRemoteServersStore.persist.rehydrate();
      localStorage.setItem(
        "poracode-remote-servers",
        JSON.stringify({
          version: 2,
          state: {
            servers: [
              {
                connectionId: "d1",
                desktopId: "d1",
                label: "Server One",
                endpoint: "http://192.168.1.9:38987/",
                accessToken,
                scopes: ["session:read", "projects:manage"],
              },
            ],
          },
        }),
      );
      const hydrate = vi
        .spyOn(refreshTokens, "hydrateRefreshTokens")
        .mockImplementation(async () => {
          hydrationEntered.resolve();
          await hydration.promise;
          rememberRefreshToken("d1", "saved-refresh");
        });
      const rehydrating = useRemoteServersStore.persist.rehydrate();
      let connecting: Promise<void> | undefined;
      try {
        expect(
          await Promise.race([
            hydrationEntered.promise.then(() => true),
            rehydrating.then(() => false),
          ]),
          "refresh token hydration must start before rehydration completes",
        ).toBe(true);
        expect(hydrate).toHaveBeenCalledOnce();
        connecting = useRemoteServersStore.getState().connectAll();
        // Keep a rejection observed until the test or cleanup awaits it.
        void connecting.catch(() => {});
        expect(useRemoteServersStore.persist.hasHydrated()).toBe(false);
        expect(snapshot).not.toHaveBeenCalled();
        hydration.resolve();
        await rehydrating;
        await connecting;
        expect(snapshot).toHaveBeenCalledOnce();
        expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online");
      } finally {
        hydration.resolve();
        await Promise.allSettled([rehydrating, ...(connecting ? [connecting] : [])]);
        hydrate.mockRestore();
        __forgetRefreshTokenForTest(connectionRefreshSubject("d1"));
      }
    },
  );

  it("restores last-known remote projects when a persisted server is offline", async () => {
    await useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Server One",
          endpoint: "http://192.168.1.9:38987/",
          accessToken: "acc-token",
          scopes: ["session:read", "projects:manage"],
        },
      ],
      lastKnownProjects: { d1: [proj] },
      projectWorkspaceIds: { d1: { p1: "workspace-1" } },
      projectNameOverrides: { d1: { p1: "Pinned Remote App" } },
    });
    expect(
      JSON.parse(localStorage.getItem("poracode-remote-servers")!).state.lastKnownProjects.d1,
    ).toEqual([proj]);
    const persisted = localStorage.getItem("poracode-remote-servers")!;

    __resetRemoteServersStoreForTest();
    useAppStore.setState((state) => ({
      projects: state.projects.filter((project) => project.remoteServerId !== "d1"),
      threads: state.threads.filter((thread) => thread.remoteServerId !== "d1"),
    }));
    await useRemoteServersStore.setState({ servers: [], runtime: {}, lastKnownProjects: {} });
    expect(JSON.parse(localStorage.getItem("poracode-remote-servers")!).state.servers).toEqual([]);
    localStorage.setItem("poracode-remote-servers", persisted);
    await useRemoteServersStore.persist.rehydrate();
    expect(useRemoteServersStore.getState().projectWorkspaceIds).toEqual({
      d1: { p1: "workspace-1" },
    });
    expect(useRemoteServersStore.getState().projectNameOverrides).toEqual({
      d1: { p1: "Pinned Remote App" },
    });
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => {
      throw new Error("offline");
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ snapshot })));
    useRemoteServersStore.getState().setSocketFactory(() => makeSocket({ readyState: 0 }));

    const connecting = useRemoteServersStore.getState().connectAll();

    expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({
      status: "connecting",
      projects: [proj],
    });
    expect(useAppStore.getState().projects).toContainEqual(
      expect.objectContaining({ id: remoteProjectId("d1", "p1") }),
    );
    expect(useGitStore.getState().statuses).not.toHaveProperty(remoteProjectId("d1", "p1"));
    await connecting;

    expect(snapshot).toHaveBeenCalledOnce();
    expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({
      status: "error",
      projects: [proj],
    });
    expect(useAppStore.getState().projects).toContainEqual(
      expect.objectContaining({
        id: remoteProjectId("d1", "p1"),
        name: "Pinned Remote App",
        remoteServerId: "d1",
        remoteId: "p1",
        workspaceId: "workspace-1",
      }),
    );
  });

  it("restores pre-upgrade and icon-bearing lastKnownProjects across v2 rehydration while offline", async () => {
    const preUpgradeProject: Project = {
      id: "p-legacy",
      name: "Legacy Cached",
      location: { kind: "posix", path: "/srv/legacy", remoteServerId: "d1" },
      createdAt: "2026-08-01T00:00:00.000Z",
    };
    const iconProject: Project = {
      ...proj,
      id: "p-icon",
      name: "Icon Cached",
      icon: "lucide:rocket:blue",
    };
    localStorage.setItem(
      "poracode-remote-servers",
      JSON.stringify({
        state: {
          servers: [
            {
              desktopId: "d1",
              label: "Server One",
              endpoint: "http://192.168.1.9:38987/",
              accessToken: "acc-token",
              scopes: ["session:read", "projects:manage"],
            },
          ],
          excludedProjectIds: {},
          projectWorkspaceIds: {},
          projectNameOverrides: {},
          lastKnownProjects: { d1: [preUpgradeProject, iconProject] },
        },
        version: 2,
      }),
    );

    await useRemoteServersStore.persist.rehydrate();

    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => {
      throw new Error("offline");
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ snapshot })));
    useRemoteServersStore.getState().setSocketFactory(() => makeSocket({ readyState: 0 }));

    await useRemoteServersStore.getState().connectAll();

    expect(useAppStore.getState().projects).toContainEqual(
      expect.objectContaining({
        id: remoteProjectId("d1", "p-legacy"),
        remoteServerId: "d1",
      }),
    );
    expect(useAppStore.getState().projects).toContainEqual(
      expect.objectContaining({
        id: remoteProjectId("d1", "p-icon"),
        icon: "lucide:rocket:blue",
        remoteServerId: "d1",
      }),
    );
  });

  it("keeps pre-v1 remote workspace overrides when rehydrating", async () => {
    localStorage.setItem(
      "poracode-remote-servers",
      JSON.stringify({
        state: {
          servers: [],
          excludedProjectIds: {},
          projectWorkspaceIds: { d1: { p1: "workspace-1" } },
          projectNameOverrides: {},
          lastKnownProjects: { d1: [proj] },
        },
        version: 0,
      }),
    );

    await useRemoteServersStore.persist.rehydrate();

    expect(useRemoteServersStore.getState().projectWorkspaceIds.d1?.p1).toBe("workspace-1");
  });

  it("keeps a mirrored project's workspace filing local across reconnects", async () => {
    const remoteWorkspaceProject = { ...proj, workspaceId: "remote-workspace" };
    const projectCommand = vi.fn<() => Promise<{ projects: unknown[] }>>(async () => ({
      projects: [remoteWorkspaceProject],
    })) as unknown as RemoteDesktopClient["projectCommand"];
    useRemoteServersStore
      .getState()
      .setClientFactory(
        factoryFor(makeClient({ snapshotProjects: [remoteWorkspaceProject], projectCommand })),
      );
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    const projectedId = remoteProjectId("d1", "p1");
    const projected = useAppStore.getState().projects.find((project) => project.id === projectedId);
    expect(projected).toBeDefined();
    expect(projected?.workspaceId).toBeUndefined();

    const write = vi.spyOn(useRemoteServersStore.persist.getOptions().storage!, "setItem");
    try {
      useAppStore.getState().setProjectWorkspace(projectedId, "local-workspace");
      expect(write).toHaveBeenCalled();
      await Promise.all(write.mock.results.map((result) => result.value));
    } finally {
      write.mockRestore();
    }
    expect(useRemoteServersStore.getState().projectWorkspaceIds.d1?.p1).toBe("local-workspace");
    expect(projectCommand).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem("poracode-remote-servers")!).state).toEqual(
      expect.objectContaining({
        projectWorkspaceIds: { d1: { p1: "local-workspace" } },
      }),
    );

    __resetRemoteServersStoreForTest();
    useRemoteServersStore.setState({ runtime: {} });
    await useRemoteServersStore.getState().refreshServer("d1");

    expect(
      useAppStore.getState().projects.find((project) => project.id === projectedId)?.workspaceId,
    ).toBe("local-workspace");
  });

  it("renames a mirrored project on its host and drops an older client's name alias", async () => {
    const projectCommand = vi.fn<
      (command: { kind: string; projectId?: string; patch?: unknown }) => Promise<{
        projects: unknown[];
      }>
    >(async () => ({ projects: [{ ...proj, name: "Renamed" }] }));
    useRemoteServersStore.getState().setClientFactory(
      factoryFor(
        makeClient({
          snapshotProjects: [proj],
          projectCommand: projectCommand as unknown as RemoteDesktopClient["projectCommand"],
        }),
      ),
    );
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    const projectedId = remoteProjectId("d1", "p1");
    const projectName = () =>
      useAppStore.getState().projects.find((project) => project.id === projectedId)?.name;

    // An alias persisted by an older client still names the project.
    useRemoteServersStore.setState({ projectNameOverrides: { d1: { p1: "Old Alias" } } });
    await useRemoteServersStore.getState().refreshServer("d1");
    expect(projectName()).toBe("Old Alias");

    renameProject(projectedId, "Renamed");
    await vi.waitFor(() =>
      expect(useRemoteServersStore.getState().projectNameOverrides.d1?.p1).toBeUndefined(),
    );
    expect(projectCommand.mock.calls[0]?.[0]).toMatchObject({
      kind: "update",
      projectId: "p1",
      patch: { name: "Renamed" },
    });
    // This fixture host never echoes the new name; retire the optimistic edit.
    forgetPendingCatalogEdit("project", projectedId);
  });

  it("files browser projects into the client workspace and ignores server workspace ids", async () => {
    const restoreWorkspaces = installClientWorkspaces(clientWorkspaces, "client-work");
    installBrowserClientRuntime({} as PoracodeBridge);
    window.poracode = {} as PoracodeBridge;
    const remoteWorkspaceProject = { ...proj, workspaceId: "server-work" };
    const snapshotProjects = [remoteWorkspaceProject];
    const projectCommand = vi.fn<() => Promise<{ projects: unknown[] }>>(async () => ({
      projects: snapshotProjects,
    })) as unknown as RemoteDesktopClient["projectCommand"];
    try {
      useRemoteServersStore
        .getState()
        .setClientFactory(factoryFor(makeClient({ snapshotProjects, projectCommand })));
      await useRemoteServersStore
        .getState()
        .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

      const projectedId = remoteProjectId("d1", "p1");
      const mirroredWorkspace = () =>
        useAppStore.getState().projects.find((project) => project.id === projectedId)?.workspaceId;
      expect(mirroredWorkspace()).toBe("client-work");
      expect(useRemoteServersStore.getState().projectWorkspaceIds.d1?.p1).toBe("client-work");
      expect(projectCommand).not.toHaveBeenCalled();

      // The filing is pinned, so a later local project edit does not treat the
      // mirror as unfiled and clear it.
      useAppStore.setState((state) => ({
        projects: state.projects.map((project) => ({ ...project })),
      }));
      expect(mirroredWorkspace()).toBe("client-work");
      expect(useRemoteServersStore.getState().projectWorkspaceIds.d1?.p1).toBe("client-work");

      snapshotProjects.push({ ...proj2, workspaceId: "server-side" });
      useWorkspaceStore.setState({ activeWorkspaceId: "client-side" });
      useAppStore.setState((state) => ({
        projects: state.projects.filter((project) => !project.remoteServerId),
      }));
      useRemoteServersStore.setState({ runtime: {} });
      await useRemoteServersStore.getState().refreshServer("d1");

      expect(mirroredWorkspace()).toBe("client-work");
      const secondId = remoteProjectId("d1", "p2");
      expect(
        useAppStore.getState().projects.find((project) => project.id === secondId)?.workspaceId,
      ).toBe("client-side");
      expect(useRemoteServersStore.getState().projectWorkspaceIds.d1).toEqual({
        p1: "client-work",
        p2: "client-side",
      });
      expect(projectCommand).not.toHaveBeenCalled();

      useAppStore.getState().setProjectWorkspace(projectedId, undefined);
      expect(useRemoteServersStore.getState().projectWorkspaceIds.d1?.p1).toBeNull();
      useAppStore.setState((state) => ({
        projects: state.projects.filter((project) => !project.remoteServerId),
      }));
      useRemoteServersStore.setState({ runtime: {} });
      await useRemoteServersStore.getState().refreshServer("d1");

      expect(mirroredWorkspace()).toBeUndefined();
      expect(
        useAppStore.getState().projects.find((project) => project.id === secondId)?.workspaceId,
      ).toBe("client-side");
      expect(useRemoteServersStore.getState().projectWorkspaceIds.d1?.p1).toBeNull();
      expect(projectCommand).not.toHaveBeenCalled();
    } finally {
      restoreWorkspaces();
    }
  });

  it("leaves a browser project unfiled when the client has no workspace", async () => {
    const restoreWorkspaces = installClientWorkspaces([], null);
    installBrowserClientRuntime({} as PoracodeBridge);
    window.poracode = {} as PoracodeBridge;
    const projectCommand = vi.fn<() => Promise<{ projects: unknown[] }>>(async () => ({
      projects: [],
    })) as unknown as RemoteDesktopClient["projectCommand"];
    try {
      useRemoteServersStore.getState().setClientFactory(
        factoryFor(
          makeClient({
            snapshotProjects: [{ ...proj, workspaceId: "server-work" }],
            projectCommand,
          }),
        ),
      );
      await useRemoteServersStore
        .getState()
        .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

      const projectedId = remoteProjectId("d1", "p1");
      const projected = useAppStore
        .getState()
        .projects.find((project) => project.id === projectedId);
      expect(projected).toBeDefined();
      expect(projected?.workspaceId).toBeUndefined();
      expect(useRemoteServersStore.getState().projectWorkspaceIds.d1?.p1).toBeUndefined();
      expect(projectCommand).not.toHaveBeenCalled();
    } finally {
      restoreWorkspaces();
    }
  });

  it("keeps a server thread workspace id on the desktop mirror", () => {
    resetClientRuntimeForTest();
    syncRemoteAppRows("d1", [proj], [{ ...remoteThread, workspaceId: "server-thread" }]);

    expect(
      useAppStore.getState().threads.find((thread) => thread.id === remoteThreadId("d1", "rt-1"))
        ?.workspaceId,
    ).toBe("server-thread");
  });

  it("drops a server thread workspace id on the browser and keeps a local filing", () => {
    const restoreWorkspaces = installClientWorkspaces(clientWorkspaces, "client-work");
    installBrowserClientRuntime({} as PoracodeBridge);
    window.poracode = {} as PoracodeBridge;
    const serverThread = { ...remoteThread, workspaceId: "server-thread" };
    syncRemoteAppRows("d1", [proj], [serverThread]);

    const projectedId = remoteThreadId("d1", "rt-1");
    const mirroredWorkspace = () =>
      useAppStore.getState().threads.find((thread) => thread.id === projectedId)?.workspaceId;
    expect(mirroredWorkspace()).toBeUndefined();

    useAppStore.getState().setThreadWorkspace(projectedId, "client-work");
    syncRemoteAppRows("d1", [proj], [{ ...serverThread, title: "Renamed" }]);
    expect(mirroredWorkspace()).toBe("client-work");

    useAppStore.getState().setThreadWorkspace(projectedId, undefined);
    syncRemoteAppRows("d1", [proj], [{ ...serverThread, title: "Renamed again" }]);
    expect(mirroredWorkspace()).toBeUndefined();
    restoreWorkspaces();
  });

  it("declares the bounded project-command result mode only for capable paired connections", async () => {
    __resetProjectCommandResultsCapabilityForTest();
    const calls: Array<{ readonly command: unknown; readonly options: unknown }> = [];
    const projectCommand = (async (command: unknown, options?: unknown) => {
      calls.push({ command, options });
      return { ok: true, project: proj };
    }) as unknown as RemoteDesktopClient["projectCommand"];
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ projectCommand })));
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Server One",
          endpoint: "http://desktop-one.test/",
          accessToken: "token-one",
          scopes: [],
        },
      ],
      runtime: { d1: { status: "online", projects: [proj], threads: [] } },
    });
    noteProjectCommandResultsCapability("d1", true);

    await useRemoteServersStore
      .getState()
      .runProjectCommand("d1", { kind: "update", projectId: "p1", patch: { name: "Renamed" } });
    expect(calls).toHaveLength(1);
    expect((calls[0]?.options as { readonly result?: string } | undefined)?.result).toBe("bounded");
    expect((calls[0]?.options as { readonly commandId?: string } | undefined)?.commandId).toEqual(
      expect.any(String),
    );

    // An unconverted (or downgraded) connection keeps the complete response
    // path and sends no unsupported declaration.
    noteProjectCommandResultsCapability("d1", false);
    await useRemoteServersStore
      .getState()
      .runProjectCommand("d1", { kind: "update", projectId: "p1", patch: { name: "Renamed" } });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.options).toBeUndefined();
  });

  it("schedules a catalog refresh after a rejected paired thread command and rethrows", async () => {
    const failure = new Error("thread command refused");
    const sendThreadCommand: RemoteDesktopClient["sendThreadCommand"] = async () => {
      throw failure;
    };
    const client = makeClient({ sendThreadCommand });
    (client as unknown as { endpoint: string }).endpoint = "http://desktop-one.test/";
    useRemoteServersStore.getState().setClientFactory(factoryFor(client));
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Server One",
          endpoint: "http://desktop-one.test/",
          accessToken: "token-one",
          scopes: [],
        },
      ],
      runtime: { d1: { status: "online", projects: [proj], threads: [] } },
    });
    const scheduleServerRefresh = vi.fn<(desktopId: string) => void>();
    const originalScheduleServerRefresh = useRemoteServersStore.getState().scheduleServerRefresh;
    useRemoteServersStore.setState({ scheduleServerRefresh });
    try {
      await expect(
        useRemoteServersStore
          .getState()
          .sendThreadCommand("d1", { kind: "delete", threadId: "t1" }),
      ).rejects.toBe(failure);
      expect(scheduleServerRefresh).toHaveBeenCalledWith("d1");
    } finally {
      useRemoteServersStore.setState({ scheduleServerRefresh: originalScheduleServerRefresh });
    }
  });

  it("schedules a catalog refresh after a rejected paired project command and rethrows", async () => {
    const failure = new Error("project command refused");
    const projectCommand: RemoteDesktopClient["projectCommand"] = async () => {
      throw failure;
    };
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ projectCommand })));
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Server One",
          endpoint: "http://desktop-one.test/",
          accessToken: "token-one",
          scopes: [],
        },
      ],
      runtime: { d1: { status: "online", projects: [proj], threads: [] } },
    });
    const scheduleServerRefresh = vi.fn<(desktopId: string) => void>();
    const originalScheduleServerRefresh = useRemoteServersStore.getState().scheduleServerRefresh;
    useRemoteServersStore.setState({ scheduleServerRefresh });
    try {
      await expect(
        useRemoteServersStore
          .getState()
          .runProjectCommand("d1", { kind: "add-existing", path: "/r/two" }),
      ).rejects.toBe(failure);
      expect(scheduleServerRefresh).toHaveBeenCalledWith("d1");
    } finally {
      useRemoteServersStore.setState({ scheduleServerRefresh: originalScheduleServerRefresh });
    }
  });

  it("derives a mirror's workspace from its local counterpart until filed explicitly", async () => {
    const previousProjects = useAppStore.getState().projects;
    useAppStore.setState({
      projects: [{ ...proj, id: "local-1", workspaceId: "workspace-side" }],
    });
    try {
      useRemoteServersStore
        .getState()
        .setClientFactory(factoryFor(makeClient({ snapshotProjects: [proj] })));
      await useRemoteServersStore
        .getState()
        .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

      const projectedId = remoteProjectId("d1", "p1");
      const mirroredWorkspace = () =>
        useAppStore.getState().projects.find((project) => project.id === projectedId)?.workspaceId;
      // Same name as the local project, so the mirror joins its workspace…
      expect(mirroredWorkspace()).toBe("workspace-side");
      // …without pinning: the filing stays derived from the counterpart.
      expect(useRemoteServersStore.getState().projectWorkspaceIds.d1?.p1).toBeUndefined();

      // Moving the local project moves the mirror live, not on the next sync.
      useAppStore.getState().setProjectWorkspace("local-1", "workspace-other");
      expect(mirroredWorkspace()).toBe("workspace-other");
      expect(useRemoteServersStore.getState().projectWorkspaceIds.d1?.p1).toBeUndefined();
      await useRemoteServersStore.getState().refreshServer("d1");
      expect(mirroredWorkspace()).toBe("workspace-other");

      // An explicit filing pins the mirror and stops the inheritance.
      useAppStore.getState().setProjectWorkspace(projectedId, "workspace-side");
      expect(useRemoteServersStore.getState().projectWorkspaceIds.d1?.p1).toBe("workspace-side");
      useAppStore.getState().setProjectWorkspace("local-1", undefined);
      await useRemoteServersStore.getState().refreshServer("d1");
      expect(mirroredWorkspace()).toBe("workspace-side");

      // Explicitly unfiling the mirror must survive refreshes and stop
      // inheriting the local counterpart's workspace.
      useAppStore.getState().setProjectWorkspace(projectedId, undefined);
      expect(useRemoteServersStore.getState().projectWorkspaceIds.d1?.p1).toBeNull();
      await useRemoteServersStore.getState().refreshServer("d1");
      expect(mirroredWorkspace()).toBeUndefined();
    } finally {
      useAppStore.setState({ projects: previousProjects });
    }
  });

  it("does not inherit a workspace from ambiguous duplicate local project names", async () => {
    const previousProjects = useAppStore.getState().projects;
    const localProjects: Project[] = [
      {
        ...proj,
        id: "local-1",
        location: { kind: "windows", path: "C:\\one" },
        workspaceId: "w1",
      },
      {
        ...proj,
        id: "local-2",
        location: { kind: "windows", path: "C:\\two" },
        workspaceId: "w2",
      },
    ];
    useAppStore.setState({ projects: localProjects });
    try {
      useRemoteServersStore
        .getState()
        .setClientFactory(factoryFor(makeClient({ snapshotProjects: [proj] })));
      await useRemoteServersStore
        .getState()
        .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

      const projects = useAppStore.getState().projects;
      expect(projects).toHaveLength(3);
      expect(projects).toEqual(expect.arrayContaining(localProjects));
      const mirrored = projects.find((project) => project.id === remoteProjectId("d1", "p1"));
      expect(mirrored).toBeDefined();
      expect(mirrored?.workspaceId).toBeUndefined();
    } finally {
      useAppStore.setState({ projects: previousProjects });
    }
  });

  it("bootstraps and persists an SSH-backed server through the shared protocol", async () => {
    const id = "1a2f655a-e274-4213-9a2b-029f29062fd7";
    const connection = { id, label: "Build host", target: "dev@build" };
    const listing = {
      path: "/srv",
      parentPath: "/",
      homePath: "/home/dev",
      entries: [{ name: "app", path: "/srv/app", type: "directory" as const }],
      truncated: false,
    };
    const gitCall = vi.fn<RemoteDesktopClient["callRemoteProcedure"]>(async () => listing);
    bridge.sshConnect.mockResolvedValue({
      connectionId: id,
      endpoint: "http://127.0.0.1:39001/",
      remotePort: 38987,
      pairingCredential: "lc_pair_ssh",
    });
    useRemoteServersStore
      .getState()
      .setClientFactory(
        factoryFor(makeClient({ callRemoteProcedure: gitCall, hostMode: "helper" })),
      );

    const record = await useRemoteServersStore.getState().pairSshServer(connection);
    const folders = await useRemoteServersStore
      .getState()
      .browseHostDirectory(record.desktopId, "/srv");

    expect(bridge.sshConnect).toHaveBeenCalledWith({
      connection,
      issuePairingCredential: true,
    });
    expect(record).toMatchObject({
      endpoint: "http://127.0.0.1:39001/",
      hostMode: "helper",
      transport: { kind: "ssh", connection },
    });
    expect(folders).toEqual(listing);
    expect(gitCall).toHaveBeenCalledWith("browseHostDirectory", { path: "/srv" });
  });

  it("re-establishes and disconnects an SSH tunnel for a persisted server", async () => {
    const id = "1a2f655a-e274-4213-9a2b-029f29062fd7";
    const connection = { id, label: "Build host", target: "dev@build" };
    bridge.sshConnect.mockResolvedValue({
      connectionId: id,
      endpoint: "http://127.0.0.1:39002/",
      remotePort: 38987,
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Build host",
          endpoint: "http://127.0.0.1:39999/",
          accessToken: "token",
          scopes: [],
          transport: { kind: "ssh", connection },
        },
      ],
      runtime: {},
    });

    await useRemoteServersStore.getState().connectAll();
    expect(useRemoteServersStore.getState().servers[0]?.endpoint).toBe("http://127.0.0.1:39002/");
    useRemoteServersStore.getState().removeServer("d1");
    expect(bridge.sshDisconnect).toHaveBeenCalledWith({ connectionId: id });
  });

  it("marks a persisted SSH server offline when reconnecting its tunnel fails", async () => {
    const connection = {
      id: "1a2f655a-e274-4213-9a2b-029f29062fd7",
      label: "Build host",
      target: "dev@build",
    };
    bridge.sshConnect.mockRejectedValue(new Error("SSH connection failed"));
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Build host",
          endpoint: "http://127.0.0.1:39999/",
          accessToken: "token",
          scopes: [],
          transport: { kind: "ssh", connection },
        },
      ],
      runtime: {},
    });

    await useRemoteServersStore.getState().connectAll();

    expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({
      status: "offline",
      message: "SSH connection failed",
    });
  });

  it("stops reconnecting when a persisted server reports the previous protocol", async () => {
    const versionError = () =>
      new RemoteClientError(
        "This app version is incompatible with that server.",
        409,
        "protocol_version_mismatch",
      );
    // WS3 #6 overlaps the environment probe with the first snapshot refresh,
    // so both requests fire once; the failed refresh and the probe land on the
    // same error state, and neither is retried.
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => {
      throw versionError();
    });
    const environment = vi.fn<RemoteDesktopClient["environment"]>(async () => {
      throw versionError();
    });
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ environment, snapshot })));
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Old host",
          endpoint: "http://127.0.0.1:38987/",
          accessToken: "token",
          scopes: [],
        },
      ],
      runtime: {
        d1: { status: "offline", projects: [], threads: [] },
      },
    });

    await useRemoteServersStore.getState().connectAll();

    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({
      status: "error",
      message: "This app version is incompatible with that server.",
    });
  });

  it("de-duplicates when the same desktop is paired twice", async () => {
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "b" });
    expect(useRemoteServersStore.getState().servers).toHaveLength(1);
  });

  it("keeps the paired relay endpoint instead of the server-advertised LAN endpoint", async () => {
    const endpoints: string[] = [];
    const client = makeClient({ environmentHttpBaseUrl: "http://127.0.0.1:38987/" });
    useRemoteServersStore.getState().setClientFactory((endpoint) => {
      endpoints.push(endpoint);
      return client;
    });

    const record = await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "https://relay.example.test/s/server-1/", token: "a" });

    expect(record.endpoint).toBe("https://relay.example.test/s/server-1/");
    // Every client factory call (token exchange, environment/snapshot, and the
    // event stream started at pair time) must use the paired relay endpoint —
    // never the server-advertised LAN endpoint.
    expect(endpoints.length).toBeGreaterThanOrEqual(2);
    expect(endpoints.every((e) => e === "https://relay.example.test/s/server-1/")).toBe(true);
  });

  it("removes a server and its runtime", async () => {
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    useRemoteServersStore.getState().removeServer("d1");
    const state = useRemoteServersStore.getState();
    expect(state.servers).toHaveLength(0);
    expect(state.runtime.d1).toBeUndefined();
    expect(state.lastKnownProjects.d1).toBeUndefined();
  });

  it("marks a server errored when refresh fails but retains projects", async () => {
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ snapshotThrows: true })));
    await useRemoteServersStore.getState().refreshServer("d1");

    const state = useRemoteServersStore.getState();
    expect(state.runtime.d1?.status).toBe("error");
    expect(state.runtime.d1?.message).toBe("boom");
    expect(state.runtime.d1?.projects).toHaveLength(1);
  });

  it("marks a server offline when refresh finds a nested transport failure", async () => {
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => {
      throw new Error("wrapped", {
        cause: new RemoteClientError("network", 0, "network"),
      });
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ snapshot })));

    await useRemoteServersStore.getState().refreshServer("d1");

    expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({
      status: "offline",
      projects: [proj],
    });
  });

  it("opens a server event stream and refreshes snapshots on remote metadata events", async () => {
    const sockets: RemoteSocketLike[] = [];
    // Pairing (seq 1), then the metadata-change refresh (seq 5). connectAll does
    // not re-open the socket (same server key), so only two snapshots are needed.
    const snapshots: RemoteShellSnapshot[] = [
      {
        snapshotSeq: 1,
        projects: [proj],
        threads: [],
        runtimeSummariesByThread: {},
        updatedAt: "pair",
      },
      {
        snapshotSeq: 5,
        projects: [proj, proj2],
        threads: [{ ...remoteThread, id: "rt-2", title: "Changed elsewhere" } as Thread],
        runtimeSummariesByThread: {},
        updatedAt: "event",
      },
    ];
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => snapshots.shift()!);
    const websocketTicket = vi.fn<RemoteDesktopClient["websocketTicket"]>(async () => "ticket-1");
    const websocketUrl = vi.fn<RemoteDesktopClient["websocketUrl"]>(
      (ticket, lastSeenSeq) => `ws://192.168.1.9:38987/ws?ticket=${ticket}&last=${lastSeenSeq}`,
    );
    const socketFactory = vi.fn<RemoteSocketFactory>(() => {
      const socket = makeSocket();
      sockets.push(socket);
      return socket;
    });
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ snapshot, websocketTicket, websocketUrl })));
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    // Pairing starts the event stream (finding #3); wait for the socket to open.
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1));

    // connectAll must not re-open the already-connected server's socket.
    await useRemoteServersStore.getState().connectAll();
    expect(socketFactory).toHaveBeenCalledTimes(1);
    snapshot.mockClear();
    sync.dispatchRemoteSupervisorEvent.mockClear();
    useFakeConnectionTimers();

    sockets[0]?.onmessage?.({
      data: JSON.stringify({
        type: "event",
        seq: 4,
        event: { type: "remote-projects-changed", projects: [proj, proj2] },
      }),
    });

    await vi.advanceTimersByTimeAsync(600);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(useRemoteServersStore.getState().runtime.d1?.projects).toHaveLength(2);
    expect(useRemoteServersStore.getState().runtime.d1?.threads[0]?.title).toBe(
      "Changed elsewhere",
    );
    // A desktop-global project-change event is NOT forwarded into the shared
    // runtime store on the per-server event socket path.
    expect(sync.dispatchRemoteSupervisorEvent).not.toHaveBeenCalled();
  });

  it("replaces remote event streams when a suspended client resumes", async () => {
    const sockets: RemoteSocketLike[] = [];
    const threadHistory = vi.fn<RemoteDesktopClient["threadHistory"]>(async () =>
      remoteThreadSnapshot("rt-1"),
    );
    const socketFactory = vi.fn<RemoteSocketFactory>(() => {
      const socket = makeSocket();
      sockets.push(socket);
      return socket;
    });
    useRemoteServersStore
      .getState()
      .setClientFactory(
        factoryFor(makeClient({ websocketTicket: async () => "resume-ticket", threadHistory })),
      );
    useRemoteServersStore.getState().setSocketFactory(socketFactory);

    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.waitFor(() => expect(socketFactory).toHaveBeenCalledOnce());
    seedRemoteThreadOwner();
    useRemoteServersStore.setState({
      openThread: { desktopId: "d1", threadId: "rt-1", thread: remoteThread },
    });

    await useRemoteServersStore.getState().connectAll({ forceTransportReconnect: true });
    await vi.waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(threadHistory).toHaveBeenCalledWith("rt-1"), { interval: 5 });

    expect(sockets[0]?.close).toHaveBeenCalledOnce();
    expect(sockets[1]).toBeDefined();
    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online");
  });

  it("leaves a live connection alone on a plain pass and only health-probes it on verify", async () => {
    const sent: string[] = [];
    const socketFactory = vi.fn<RemoteSocketFactory>(() =>
      makeSocket({ readyState: 1, send: vi.fn<(data: string) => void>((data) => sent.push(data)) }),
    );
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => ({
      snapshotSeq: 1,
      projects: [proj],
      threads: [],
      runtimeSummariesByThread: {},
      updatedAt: "pair",
    }));
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ snapshot })));
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.waitFor(() => expect(socketFactory).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online"),
    );
    snapshot.mockClear();
    const statuses: (string | undefined)[] = [];
    const unsubscribe = useRemoteServersStore.subscribe((state) =>
      statuses.push(state.runtime.d1?.status),
    );

    // Opening Remote Environments or finishing another pairing runs a plain
    // pass: the healthy host must not blink to "connecting" or re-snapshot.
    await useRemoteServersStore.getState().connectAll();
    expect(statuses).not.toContain("connecting");
    expect(snapshot).not.toHaveBeenCalled();

    // A tab switch probes the live socket instead of replacing it.
    await useRemoteServersStore.getState().verifyConnections();
    expect(sent.map((frame) => (JSON.parse(frame) as { type: string }).type)).toContain("ping");
    expect(socketFactory).toHaveBeenCalledOnce();
    expect(statuses).not.toContain("connecting");
    expect(snapshot).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("verify reconnects a server whose connection is no longer live", async () => {
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => ({
      snapshotSeq: 1,
      projects: [proj],
      threads: [],
      runtimeSummariesByThread: {},
      updatedAt: "pair",
    }));
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ snapshot })));
    useRemoteServersStore
      .getState()
      .setSocketFactory(() => makeSocket({ readyState: 1, send: vi.fn<(data: string) => void>() }));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.waitFor(() =>
      expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online"),
    );
    useRemoteServersStore.setState((state) => ({
      runtime: { ...state.runtime, d1: { ...state.runtime.d1!, status: "offline" } },
    }));
    snapshot.mockClear();

    await useRemoteServersStore.getState().verifyConnections();
    expect(snapshot).toHaveBeenCalled();
    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online");
  });

  it("coalesces resume reconnect signals while a pass is in flight", async () => {
    const sockets: RemoteSocketLike[] = [];
    const heldSnapshot = deferred<RemoteShellSnapshot>();
    const snapshot = vi
      .fn<RemoteDesktopClient["snapshot"]>()
      .mockResolvedValueOnce({
        snapshotSeq: 1,
        projects: [proj],
        threads: [],
        runtimeSummariesByThread: {},
        updatedAt: "pair",
      })
      .mockImplementationOnce(() => heldSnapshot.promise)
      .mockResolvedValue({
        snapshotSeq: 2,
        projects: [proj],
        threads: [],
        runtimeSummariesByThread: {},
        updatedAt: "resume",
      });
    const socketFactory = vi.fn<RemoteSocketFactory>(() => {
      const socket = makeSocket();
      sockets.push(socket);
      return socket;
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ snapshot })));
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.waitFor(() => expect(socketFactory).toHaveBeenCalledOnce());

    const first = useRemoteServersStore.getState().connectAll({ forceTransportReconnect: true });
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(2));
    const second = useRemoteServersStore.getState().connectAll({ forceTransportReconnect: true });
    const third = useRemoteServersStore.getState().connectAll({ forceTransportReconnect: true });
    heldSnapshot.resolve({
      snapshotSeq: 2,
      projects: [proj],
      threads: [],
      runtimeSummariesByThread: {},
      updatedAt: "resume",
    });

    await Promise.all([first, second, third]);
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(socketFactory).toHaveBeenCalledTimes(2);
    expect(sockets[0]?.close).toHaveBeenCalledOnce();
  });

  it("hands interested live events to the reducer while the resume history is re-read", async () => {
    const sockets: RemoteSocketLike[] = [];
    const heldHistory = deferred<RemoteThreadHistorySnapshot>();
    const threadHistory = vi.fn<RemoteDesktopClient["threadHistory"]>(() => heldHistory.promise);
    const socketFactory = vi.fn<RemoteSocketFactory>(() => {
      const socket = makeSocket();
      sockets.push(socket);
      return socket;
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ threadHistory })));
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.waitFor(() => expect(socketFactory).toHaveBeenCalledOnce());
    seedRemoteThreadOwner();
    useRemoteServersStore.setState({
      openThread: { desktopId: "d1", threadId: "rt-1", thread: remoteThread },
    });
    sync.dispatchRemoteSupervisorEvent.mockClear();

    const reconnecting = useRemoteServersStore
      .getState()
      .connectAll({ forceTransportReconnect: true });
    await vi.waitFor(() => expect(threadHistory).toHaveBeenCalledWith("rt-1"), { interval: 5 });
    const runtimeEvent = (seq: number) => ({
      data: JSON.stringify({
        type: "event",
        seq,
        event: {
          type: "thread-runtime-events-multi",
          batches: [
            {
              threadId: "rt-1",
              events: [
                {
                  type: "content.delta",
                  threadId: "rt-1",
                  itemId: "answer",
                  stream: "assistant_text",
                  delta: "C",
                  replace: false,
                },
              ],
            },
          ],
        },
      }),
    });
    // The connection hands every frame to the one reducer, which holds a
    // recovering thread's frames behind its baseline (covered by the
    // reducer's own tests), exactly as for the desktop host.
    sockets[1]?.onmessage?.(runtimeEvent(1));
    sockets[1]?.onmessage?.(runtimeEvent(2));
    expect(sync.dispatchRemoteSupervisorEvent).toHaveBeenCalledTimes(2);

    heldHistory.resolve({ ...remoteThreadSnapshot("rt-1"), snapshotSeq: 2 });
    await reconnecting;
    expect(sync.dispatchRemoteSupervisorEvent).toHaveBeenCalledTimes(2);
  });

  it("applies a queue event even when the thread filter has not learned the thread yet", async () => {
    const sockets: RemoteSocketLike[] = [];
    const socketFactory = vi.fn<RemoteSocketFactory>(() => {
      const socket = makeSocket();
      sockets.push(socket);
      return socket;
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    useRemoteServersStore.getState().setSocketFactory(socketFactory);

    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.waitFor(() => expect(socketFactory).toHaveBeenCalledOnce());
    sync.dispatchRemoteSupervisorEvent.mockClear();

    // The shell has not learned this thread yet, so the normal per-thread
    // event filter returns null. Queue state still needs to invalidate any
    // history request already in flight for the newly opened thread.
    sockets[0]?.onmessage?.({
      data: JSON.stringify({
        type: "event",
        seq: 1,
        event: {
          type: "thread-follow-up-queue",
          threadId: "new-thread",
          queue: null,
        },
      }),
    });

    expect(sync.dispatchRemoteSupervisorEvent).toHaveBeenCalledWith({
      type: "thread-follow-up-queue",
      threadId: remoteThreadId("d1", "new-thread"),
      queue: null,
    });
  });

  it("keeps live thread rows the socket already applied when a stale snapshot refresh resolves", async () => {
    const sockets: RemoteSocketLike[] = [];
    const row = (id: string, status: Thread["status"], updatedAt: string): Thread =>
      ({ ...remoteThread, id, status, updatedAt }) as unknown as Thread;
    let nextSnapshot: RemoteShellSnapshot = {
      // Seq 8: the live events below (9, 10) must stay contiguous with the
      // initial cursor — the session now treats a seq jump as lost frames.
      snapshotSeq: 8,
      projects: [proj],
      threads: [
        row("rt-1", "idle", "pair"),
        row("rt-2", "idle", "pair"),
        row("rt-3", "idle", "pair"),
      ],
      runtimeSummariesByThread: {},
      updatedAt: "pair",
    };
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => nextSnapshot);
    const socketFactory = vi.fn<RemoteSocketFactory>(() => {
      const socket = makeSocket();
      sockets.push(socket);
      return socket;
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ snapshot })));
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1));
    const appRowStatus = (id: string) =>
      useAppStore.getState().threads.find((thread) => thread.id === remoteThreadId("d1", id))
        ?.status;

    // Live turn: rt-1 and rt-2 start working. The dispatcher is mocked in this
    // file, so apply its exact `thread-state` mutation and assert the live
    // state the stale refresh must preserve before the GET resolves.
    useFakeConnectionTimers();
    const applyLiveThreadState = (remoteId: string, status: Thread["status"]): void => {
      const event = {
        type: "thread-state" as const,
        threadId: remoteThreadId("d1", remoteId),
        status,
        attention: "working" as const,
        canResumeWithConfig: false,
      };
      useAppStore
        .getState()
        .updateThreadRuntime(event.threadId, normalizeRuntimeSnapshotLaunchConfig(event));
    };
    sockets[0]?.onmessage?.({
      data: JSON.stringify({
        type: "event",
        seq: 9,
        event: { type: "thread-state", threadId: "rt-2", status: "working" },
      }),
    });
    applyLiveThreadState("rt-2", "working");
    sockets[0]?.onmessage?.({
      data: JSON.stringify({
        type: "event",
        seq: 10,
        event: { type: "thread-state", threadId: "rt-1", status: "working" },
      }),
    });
    applyLiveThreadState("rt-1", "working");
    expect(appRowStatus("rt-1")).toBe("working");
    expect(appRowStatus("rt-2")).toBe("working");

    // The debounced GET was built at seq 5, before the turn: rt-1 still idle,
    // rt-2 omitted entirely, while rt-3 changed legitimately.
    nextSnapshot = {
      snapshotSeq: 5,
      projects: [proj],
      threads: [row("rt-1", "idle", "stale"), row("rt-3", "working", "stale")],
      runtimeSummariesByThread: {},
      updatedAt: "stale",
    };
    await useRemoteServersStore.getState().refreshServer("d1");

    expect(appRowStatus("rt-1")).toBe("working");
    expect(appRowStatus("rt-2")).toBe("working");
    expect(appRowStatus("rt-3")).toBe("working");
    expect(useRemoteServersStore.getState().runtime.d1?.threads).toHaveLength(3);

    // A snapshot at or past the applied seq is authoritative again.
    nextSnapshot = {
      snapshotSeq: 12,
      projects: [proj],
      threads: [
        row("rt-1", "idle", "fresh"),
        row("rt-2", "idle", "fresh"),
        row("rt-3", "working", "fresh"),
      ],
      runtimeSummariesByThread: {},
      updatedAt: "fresh",
    };
    await useRemoteServersStore.getState().refreshServer("d1");
    expect(appRowStatus("rt-1")).toBe("idle");
    expect(appRowStatus("rt-2")).toBe("idle");
    expect(appRowStatus("rt-3")).toBe("working");
  });

  it("applies a fresh snapshot after resync-required resets the per-thread applied marks", async () => {
    const sockets: RemoteSocketLike[] = [];
    const row = (status: Thread["status"]): Thread =>
      ({ ...remoteThread, id: "rt-1", status }) as unknown as Thread;
    let nextSnapshot: RemoteShellSnapshot = {
      snapshotSeq: 1,
      projects: [proj],
      threads: [row("idle")],
      runtimeSummariesByThread: {},
      updatedAt: "pair",
    };
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => nextSnapshot);
    const socketFactory = vi.fn<RemoteSocketFactory>(() => {
      const socket = makeSocket();
      sockets.push(socket);
      return socket;
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ snapshot })));
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1));
    const appRowStatus = () =>
      useAppStore.getState().threads.find((thread) => thread.id === remoteThreadId("d1", "rt-1"))
        ?.status;

    useFakeConnectionTimers();
    sockets[0]?.onmessage?.({
      data: JSON.stringify({
        type: "event",
        seq: 2,
        event: { type: "thread-state", threadId: "rt-1", status: "working" },
      }),
    });
    // Exact dispatcher mutation (dispatch is mocked in this file), asserted
    // before the refresh so the preserved state is observable evidence.
    const event = {
      type: "thread-state" as const,
      threadId: remoteThreadId("d1", "rt-1"),
      status: "working" as const,
      attention: "working" as const,
      canResumeWithConfig: false,
    };
    useAppStore
      .getState()
      .updateThreadRuntime(event.threadId, normalizeRuntimeSnapshotLaunchConfig(event));
    expect(appRowStatus()).toBe("working");

    await vi.advanceTimersByTimeAsync(650);
    expect(snapshot).toHaveBeenCalledTimes(1);

    // The server restarts its event sequence: the reset cursor re-baselines
    // the per-thread marks too, or every post-restart snapshot (low seqs)
    // would stay suppressed forever.
    sockets[0]?.onmessage?.({
      data: JSON.stringify({ type: "resync-required", seq: 3, reason: "History expired" }),
    });
    nextSnapshot = {
      snapshotSeq: 6,
      projects: [proj],
      threads: [row("idle")],
      runtimeSummariesByThread: {},
      updatedAt: "post-restart",
    };
    await vi.advanceTimersByTimeAsync(600);

    expect(appRowStatus()).toBe("idle");
    expect(useRemoteServersStore.getState().runtime.d1?.threads[0]?.status).toBe("idle");
  });

  it("reconnects the server event stream from the latest seen seq", async () => {
    useFakeConnectionTimers();
    const sockets: RemoteSocketLike[] = [];
    let ticketSeq = 0;
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => ({
      snapshotSeq: 2,
      projects: [proj],
      threads: [],
      runtimeSummariesByThread: {},
      updatedAt: "now",
    }));
    const websocketTicket = vi.fn<RemoteDesktopClient["websocketTicket"]>(
      async () => `ticket-${++ticketSeq}`,
    );
    const websocketUrl = vi.fn<RemoteDesktopClient["websocketUrl"]>(
      (ticket, lastSeenSeq) => `ws://192.168.1.9:38987/ws?ticket=${ticket}&last=${lastSeenSeq}`,
    );
    const socketFactory = vi.fn<RemoteSocketFactory>(() => {
      const socket = makeSocket();
      sockets.push(socket);
      return socket;
    });
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ snapshot, websocketTicket, websocketUrl })));
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await useRemoteServersStore.getState().connectAll();

    expect(socketFactory).toHaveBeenCalledTimes(1);
    expect(websocketUrl).toHaveBeenNthCalledWith(1, "ticket-1", 2, {
      threadItemInterests: [],
    });
    const projectedId = remoteProjectId("d1", "p1");
    useAppStore.getState().setProjectWorkspace(projectedId, "local-workspace");
    snapshot.mockResolvedValue({
      snapshotSeq: 8,
      projects: [{ ...proj, workspaceId: "host-workspace" }],
      threads: [remoteThread],
      runtimeSummariesByThread: {},
      updatedAt: "later",
    });

    deliverFillersThrough(sockets[0]!, 7);
    sockets[0]?.onmessage?.({
      data: JSON.stringify({ type: "event", seq: 7, event: { type: "noop" } }),
    });
    sockets[0]?.onclose?.();
    // A queued callback from the retired socket must not advance the resume
    // cursor or dispatch data after the connection owner has detached it.
    sockets[0]?.onmessage?.({
      data: JSON.stringify({ type: "event", seq: 999, event: { type: "noop" } }),
    });
    await vi.advanceTimersByTimeAsync(20_000);
    await Promise.resolve();

    expect(socketFactory).toHaveBeenCalledTimes(2);
    expect(websocketUrl).toHaveBeenNthCalledWith(2, "ticket-2", 7, {
      threadItemInterests: [],
    });
    sockets[1]?.onmessage?.({
      data: JSON.stringify({ type: "resync-required", seq: 8, reason: "History expired" }),
    });
    await vi.advanceTimersByTimeAsync(600);
    expect(
      useAppStore.getState().projects.find((project) => project.id === projectedId)?.workspaceId,
    ).toBe("local-workspace");
    expect(useAppStore.getState().threads).toContainEqual(
      expect.objectContaining({
        id: remoteThreadId("d1", remoteThread.id),
        projectId: projectedId,
      }),
    );
    expect(useRemoteServersStore.getState().projectWorkspaceIds.d1?.p1).toBe("local-workspace");
  });

  it("reconnects an event stream that closed at its session deadline right away, like any transport loss", async () => {
    useFakeConnectionTimers();
    const sockets: RemoteSocketLike[] = [];
    const socketFactory = vi.fn<RemoteSocketFactory>(() => {
      const socket = makeSocket();
      sockets.push(socket);
      return socket;
    });
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.advanceTimersByTimeAsync(0);

    sockets[0]?.onclose?.({ code: 1008, reason: "Remote access session expired" });
    // The deadline close is routine: the reconnect's ticket mint renews the
    // same session (a refused grant retires it there), so it reads as
    // reconnecting rather than a terminal "pair again", and does not wait.
    expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({ status: "connecting" });
    await vi.advanceTimersByTimeAsync(999);
    expect(socketFactory).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(socketFactory).toHaveBeenCalledTimes(2);
  });

  it("retries any other unauthorized close at the slower authorization interval", async () => {
    useFakeConnectionTimers();
    const sockets: RemoteSocketLike[] = [];
    const socketFactory = vi.fn<RemoteSocketFactory>(() => {
      const socket = makeSocket();
      sockets.push(socket);
      return socket;
    });
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.advanceTimersByTimeAsync(0);

    sockets[0]?.onclose?.({ code: 1008, reason: "Unauthorized" });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(socketFactory).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(socketFactory).toHaveBeenCalledTimes(2);
  });

  it("retries an unauthorized websocket ticket on the normal ladder while a grant is held", async () => {
    useFakeConnectionTimers();
    const sockets: RemoteSocketLike[] = [];
    const websocketTicket = vi
      .fn<RemoteDesktopClient["websocketTicket"]>()
      .mockResolvedValueOnce("ticket-1")
      .mockRejectedValueOnce(new RemoteClientError("Missing access token.", 401, "unauthorized"))
      .mockResolvedValueOnce("ticket-3");
    const socketFactory = vi.fn<RemoteSocketFactory>(() => {
      const socket = makeSocket();
      sockets.push(socket);
      return socket;
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ websocketTicket })));
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.advanceTimersByTimeAsync(0);
    rememberRefreshToken("d1", "grant-1");

    try {
      sockets[0]?.onclose?.();
      await vi.advanceTimersByTimeAsync(1_000);
      // A held grant can still recover on the next attempt: no terminal state.
      expect(websocketTicket).toHaveBeenCalledTimes(2);
      expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({ status: "offline" });
      expect(socketFactory).toHaveBeenCalledTimes(1);

      // The host answered, so the retry rides the normal backoff (attempt 1:
      // under 2 s) instead of parking a minute on "connecting".
      await vi.advanceTimersByTimeAsync(2_000);
      expect(websocketTicket).toHaveBeenCalledTimes(3);
      expect(socketFactory).toHaveBeenCalledTimes(2);
    } finally {
      __forgetRefreshTokenForTest(connectionRefreshSubject("d1"));
    }
  });

  it("slows repeated held-grant 401s while keeping the host Offline", async () => {
    useFakeConnectionTimers();
    const sockets: RemoteSocketLike[] = [];
    const websocketTicket = vi
      .fn<RemoteDesktopClient["websocketTicket"]>()
      .mockResolvedValueOnce("ticket-1")
      .mockRejectedValue(new RemoteClientError("Missing access token.", 401, "unauthorized"));
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ websocketTicket })));
    useRemoteServersStore.getState().setSocketFactory(() => {
      const socket = makeSocket();
      sockets.push(socket);
      return socket;
    });
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.advanceTimersByTimeAsync(0);
    rememberRefreshToken("d1", "grant-1");
    const retries = () => websocketTicket.mock.calls.length - 1;

    try {
      sockets[0]?.onclose?.();
      // The first refusals ride the normal backoff…
      await vi.advanceTimersByTimeAsync(10_000);
      expect(retries()).toBe(3);
      // …then the ladder slows to the authorization interval.
      await vi.advanceTimersByTimeAsync(53_000);
      expect(retries()).toBe(3);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(retries()).toBe(4);
      expect(useRemoteServersStore.getState().runtime.d1?.status).not.toBe("error");

      // The count alone does not establish that a grant has expired.
      await vi.advanceTimersByTimeAsync(8 * 61_000);
      expect(retries()).toBeGreaterThanOrEqual(12);
      expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({
        status: "offline",
        message: expect.not.stringContaining("Pairing expired"),
      });
    } finally {
      __forgetRefreshTokenForTest(connectionRefreshSubject("d1"));
    }
  });

  it("retires the connection when an unauthorized websocket ticket has no grant left", async () => {
    useFakeConnectionTimers();
    const sockets: RemoteSocketLike[] = [];
    const websocketTicket = vi
      .fn<RemoteDesktopClient["websocketTicket"]>()
      .mockResolvedValueOnce("ticket-1")
      .mockRejectedValue(new RemoteClientError("Missing access token.", 401, "unauthorized"));
    const socketFactory = vi.fn<RemoteSocketFactory>(() => {
      const socket = makeSocket();
      sockets.push(socket);
      return socket;
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ websocketTicket })));
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.advanceTimersByTimeAsync(0);

    sockets[0]?.onclose?.();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({
      status: "error",
      message: "Pairing expired — pair again to reconnect.",
    });

    // Retired: a refused bearer with no grant never recovers by retrying.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(websocketTicket).toHaveBeenCalledTimes(2);
    expect(socketFactory).toHaveBeenCalledTimes(1);
  });

  it("marks a server offline when its event stream reconnect cannot reach it", async () => {
    useFakeConnectionTimers();
    const sockets: RemoteSocketLike[] = [];
    const websocketTicket = vi
      .fn<RemoteDesktopClient["websocketTicket"]>()
      .mockResolvedValueOnce("ticket-1")
      .mockRejectedValueOnce(new RemoteClientError("fetch failed", 0, "offline"));
    const socketFactory = vi.fn<RemoteSocketFactory>(() => {
      const socket = makeSocket();
      sockets.push(socket);
      return socket;
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ websocketTicket })));
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.advanceTimersByTimeAsync(0);

    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online");
    sockets[0]?.onclose?.();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(useRemoteServersStore.getState().runtime.d1).toMatchObject({
      status: "offline",
      projects: [proj],
    });
    expect(useAppStore.getState().projects).toContainEqual(
      expect.objectContaining({ id: remoteProjectId("d1", "p1") }),
    );
  });

  it("times out and reconnects a server event stream whose handshake never opens", async () => {
    useFakeConnectionTimers();
    const sockets: RemoteSocketLike[] = [];
    const socketFactory = vi.fn<RemoteSocketFactory>(() => {
      const socket = makeSocket({ readyState: 0, onopen: null });
      sockets.push(socket);
      return socket;
    });
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.advanceTimersByTimeAsync(0);

    expect(socketFactory).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(sockets[0]?.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(sockets[0]?.close).toHaveBeenCalledTimes(1);
    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("offline");

    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.resolve();
    expect(socketFactory).toHaveBeenCalledTimes(2);
  });

  it("reconnects a half-open server event stream when its health pong never arrives", async () => {
    useFakeConnectionTimers();
    const sockets: RemoteSocketLike[] = [];
    const socketFactory = vi.fn<RemoteSocketFactory>(() => {
      const socket = makeSocket({
        send: vi.fn<(data: string) => void>(),
        readyState: 1,
      });
      sockets.push(socket);
      return socket;
    });
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.advanceTimersByTimeAsync(0);

    expect(socketFactory).toHaveBeenCalledTimes(1);
    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online");

    await vi.advanceTimersByTimeAsync(25_000);
    expect(sockets[0]?.send).toHaveBeenCalledWith(expect.stringContaining('"type":"ping"'));

    await vi.advanceTimersByTimeAsync(5_000);
    expect(sockets[0]?.close).toHaveBeenCalledTimes(1);
    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("connecting");

    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.resolve();
    expect(socketFactory).toHaveBeenCalledTimes(2);
  });

  it("keeps the server event stream online after its correlated health pong", async () => {
    useFakeConnectionTimers();
    const send = vi.fn<(data: string) => void>();
    const socket = makeSocket({ send, readyState: 1 });
    useRemoteServersStore.getState().setSocketFactory(() => socket);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.advanceTimersByTimeAsync(25_000);

    const pingCall = send.mock.calls.find(([data]) => String(data).includes('"type":"ping"'));
    const ping = JSON.parse(String(pingCall?.[0])) as { id: string };
    socket.onmessage?.({
      data: JSON.stringify({ type: "pong", id: ping.id, receivedAt: Date.now() }),
    });
    await vi.advanceTimersByTimeAsync(5_001);

    expect(socket.close).not.toHaveBeenCalled();
    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online");
  });

  it("does not health-probe sockets that cannot send", async () => {
    useFakeConnectionTimers();
    const socket = makeSocket({ readyState: 1 });
    const socketFactory = vi.fn<RemoteSocketFactory>(() => socket);
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    await vi.advanceTimersByTimeAsync(30_001);

    expect(socket.close).not.toHaveBeenCalled();
    expect(socketFactory).toHaveBeenCalledTimes(1);
    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online");
  });

  it("runs a remote project command then refreshes the snapshot", async () => {
    const projectCommand = vi.fn<() => Promise<{ projects: unknown[]; project: unknown }>>(
      async () => ({ projects: [proj, proj2], project: proj2 }),
    ) as unknown as RemoteDesktopClient["projectCommand"];
    useRemoteServersStore
      .getState()
      .setClientFactory(
        factoryFor(makeClient({ projectCommand, snapshotProjects: [proj, proj2] })),
      );
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    const response = await useRemoteServersStore
      .getState()
      .runProjectCommand("d1", { kind: "add-existing", path: "/r/two" });

    expect(projectCommand).toHaveBeenCalledWith({ kind: "add-existing", path: "/r/two" });
    expect(useRemoteServersStore.getState().runtime.d1?.projects).toHaveLength(2);
    // Callers learn which row the command touched without re-reading the catalog.
    expect(response.project).toEqual(proj2);
  });

  it("loads sensitive project settings into the projected project row", async () => {
    const server = {
      id: "memory-id",
      name: "memory",
      description: "Memory tools",
      enabled: true,
      timeoutMs: 30_000,
      transport: { type: "stdio" as const, command: "node", args: ["server.js"], env: {} },
    };
    const projectSettings = vi.fn<RemoteDesktopClient["projectSettings"]>(async () => ({
      mcpServers: [server],
    }));
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ projectSettings })));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    __resetProjectSettingsLoaderForTest();
    await ensureProjectMcpServersLoaded(remoteProjectId("d1", "p1"));

    expect(projectSettings).toHaveBeenCalledWith("p1");
    expect(
      useAppStore.getState().projects.find((project) => project.id === remoteProjectId("d1", "p1"))
        ?.mcpServers,
    ).toEqual([server]);
    // The loaded marker suppresses a duplicate authoritative read.
    await ensureProjectMcpServersLoaded(remoteProjectId("d1", "p1"));
    expect(projectSettings).toHaveBeenCalledTimes(1);
  });

  it("a retired project's late settings response never paints and never marks loaded", async () => {
    const server = {
      id: "memory-id",
      name: "memory",
      description: "Memory tools",
      enabled: true,
      timeoutMs: 30_000,
      transport: { type: "stdio" as const, command: "node", args: ["server.js"], env: {} },
    };
    let releaseSettings!: (value: { mcpServers: (typeof server)[] }) => void;
    const heldSettings = new Promise<{ mcpServers: (typeof server)[] }>((resolve) => {
      releaseSettings = resolve;
    });
    const projectSettings = vi
      .fn<RemoteDesktopClient["projectSettings"]>()
      .mockImplementationOnce(() => heldSettings)
      .mockResolvedValue({ mcpServers: [] });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ projectSettings })));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    __resetProjectSettingsLoaderForTest();
    const projectedId = remoteProjectId("d1", "p1");
    const pending = ensureProjectMcpServersLoaded(projectedId);
    await vi.waitFor(() => expect(projectSettings).toHaveBeenCalledTimes(1));
    // The row is retired while the read is in flight (dropped exactly the way
    // `syncRemoteAppRows` drops unsynced mirrors): the late response must not
    // resurrect anything, and the marker must stay unset.
    useAppStore.getState().deleteProject(projectedId);
    releaseSettings({ mcpServers: [server] });
    await pending;
    expect(useAppStore.getState().projects.some((project) => project.id === projectedId)).toBe(
      false,
    );

    // A re-projected row under the same owner re-reads: the fenced-out
    // response left "not loaded", never "loaded empty".
    useAppStore.setState((state) => ({
      projects: [...state.projects, projectRemoteProject("d1", proj)],
    }));
    await ensureProjectMcpServersLoaded(projectedId);
    expect(projectSettings).toHaveBeenCalledTimes(2);
  });

  it("a reconnect to the same host retires the loaded marker and re-reads", async () => {
    const server = {
      id: "memory-id",
      name: "memory",
      description: "Memory tools",
      enabled: true,
      timeoutMs: 30_000,
      transport: { type: "stdio" as const, command: "node", args: ["server.js"], env: {} },
    };
    const projectSettings = vi.fn<RemoteDesktopClient["projectSettings"]>(async () => ({
      mcpServers: [server],
    }));
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ projectSettings })));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    __resetProjectSettingsLoaderForTest();
    await ensureProjectMcpServersLoaded(remoteProjectId("d1", "p1"));
    expect(projectSettings).toHaveBeenCalledTimes(1);

    // A reconnect to the SAME host keeps desktopId/remoteId but starts a new
    // client identity generation: the cached marker must not survive it.
    bumpRemoteServerGeneration("d1");
    const row = useAppStore
      .getState()
      .projects.find((project) => project.id === remoteProjectId("d1", "p1"));
    expect(isProjectMcpServersLoaded(row!)).toBe(false);

    await ensureProjectMcpServersLoaded(remoteProjectId("d1", "p1"));
    expect(projectSettings).toHaveBeenCalledTimes(2);
  });

  it("browses folders through the selected remote server", async () => {
    const listing = {
      path: "/srv",
      parentPath: "/",
      homePath: "/home/remote",
      entries: [{ name: "app", path: "/srv/app", type: "directory" as const }],
      truncated: false,
    };
    const gitCall = vi.fn<RemoteDesktopClient["callRemoteProcedure"]>(async () => listing);
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ callRemoteProcedure: gitCall })));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    await expect(
      useRemoteServersStore.getState().browseHostDirectory("d1", "/srv"),
    ).resolves.toEqual(listing);
    expect(gitCall).toHaveBeenCalledWith("browseHostDirectory", { path: "/srv" });
  });

  it("routes project-scoped renderer procedures by explicit remote ownership", async () => {
    const gitCall = vi.fn<RemoteDesktopClient["callRemoteProcedure"]>(async () => ({
      skills: [],
      effectiveSkillIds: [],
    }));
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ callRemoteProcedure: gitCall })));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    const projectedProject = useAppStore
      .getState()
      .projects.find((project) => project.remoteServerId === "d1");
    expect(projectedProject?.location.remoteServerId).toBe("d1");

    await expect(
      invokeRemoteRoute("scanSkills", {
        projectLocation: projectedProject?.location,
        agentKind: "claude",
      }),
    ).resolves.toEqual({ skills: [], effectiveSkillIds: [] });
    expect(gitCall).toHaveBeenCalledWith("scanSkills", {
      projectLocation: { kind: "posix", path: "/r/app" },
      agentKind: "claude",
    });

    expect(
      routeRemoteProcedure("scanSkills", {
        projectLocation: { kind: "posix", path: "/r/app" },
        agentKind: "claude",
      }),
    ).toEqual({ kind: "local" });
  });

  it("openRemoteThread with focus:false installs history without navigating the app view", async () => {
    const threadHistory = vi.fn<RemoteDesktopClient["threadHistory"]>(async () =>
      remoteThreadSnapshot(remoteThread.id),
    );
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ threadHistory })));
    const sockets: RemoteSocketLike[] = [];
    await pairIsolated(() => {
      const socket = makeSocket();
      sockets.push(socket);
      return socket;
    });
    seedRemoteThreadOwner();
    // Startup restore context: the view is somewhere else while the pane's
    // live subscription is reattached.
    useAppStore.setState({ view: { kind: "home" } });
    sync.applyThreadSnapshot.mockClear();

    await expect(
      useRemoteServersStore.getState().openRemoteThread("d1", "rt-1", { focus: false }),
    ).resolves.toBe(true);

    // History applied and the open-thread slice tracked. Live content follows
    // the panes' interest leases, not this open.
    expect(sync.applyThreadSnapshot).toHaveBeenCalledTimes(1);
    expect(useRemoteServersStore.getState().openThread?.threadId).toBe("rt-1");
    // …but the app view is left exactly where the user put it.
    expect(useAppStore.getState().view).toEqual({ kind: "home" });
  });

  it("pages older runtime history through the thread's remote server", async () => {
    const threadRuntimeItemsPage = vi.fn<RemoteDesktopClient["threadRuntimeItemsPage"]>(
      async () => ({ items: [], nextCursor: null }),
    );
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ threadRuntimeItemsPage })));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    useAppStore.setState((state) => ({
      threads: [
        ...state.threads,
        {
          ...remoteThread,
          id: remoteThreadId("d1", "rt-1"),
          remoteId: "rt-1",
          remoteServerId: "d1",
          projectId: remoteProjectId("d1", "p1"),
        } as Thread,
      ],
    }));

    await expect(
      invokeRemoteRoute("dbGetThreadRuntimeItemsPage", {
        threadId: remoteThreadId("d1", "rt-1"),
        beforePosition: 77,
        limit: 500,
        targetTimelineEntryCount: 40,
      }),
    ).resolves.toEqual({ items: [], nextCursor: null });
    expect(threadRuntimeItemsPage).toHaveBeenCalledWith({
      threadId: "rt-1",
      beforePosition: 77,
      limit: 500,
      targetTimelineEntryCount: 40,
    });
  });

  it("routes normal project terminal operations through the remote server", async () => {
    const startShell = vi.fn<RemoteDesktopClient["startShell"]>(async () => {});
    const writeTerminal = vi.fn<RemoteDesktopClient["writeTerminal"]>(async () => {});
    const resizeTerminal = vi.fn<RemoteDesktopClient["resizeTerminal"]>(async () => {});
    const closeShell = vi.fn<RemoteDesktopClient["closeShell"]>(async () => {});
    useRemoteServersStore
      .getState()
      .setClientFactory(
        factoryFor(makeClient({ startShell, writeTerminal, resizeTerminal, closeShell })),
      );
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    const location = useAppStore
      .getState()
      .projects.find((project) => project.remoteServerId === "d1")?.location;

    expect(location).toBeDefined();
    await invokeRemoteRoute("startShell", {
      shellId: "shell:remote",
      projectLocation: location!,
      initialSize: { cols: 90, rows: 25 },
    });
    await invokeRemoteRoute("writeTerminal", {
      threadId: "shell:remote",
      data: "pwd\r",
    });
    await invokeRemoteRoute("resizeTerminal", {
      threadId: "shell:remote",
      cols: 100,
      rows: 30,
    });
    await invokeRemoteRoute("closeThread", { threadId: "shell:remote" });

    expect(startShell).toHaveBeenCalledWith({
      shellId: "shell:remote",
      projectLocation: { kind: "posix", path: "/r/app" },
      initialSize: { cols: 90, rows: 25 },
    });
    expect(writeTerminal).toHaveBeenCalledWith({
      threadId: "shell:remote",
      data: "pwd\r",
    });
    expect(resizeTerminal).toHaveBeenCalledWith({
      threadId: "shell:remote",
      cols: 100,
      rows: 30,
    });
    expect(closeShell).toHaveBeenCalledWith({ threadId: "shell:remote" });
  });

  it("reports a remote shell exit even when no view watches the terminal", async () => {
    const socket = makeSocket();
    const startShell = vi.fn<RemoteDesktopClient["startShell"]>(async () => {});
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ startShell })));
    useRemoteServersStore.getState().setSocketFactory(() => socket);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    const location = useAppStore
      .getState()
      .projects.find((project) => project.remoteServerId === "d1")?.location;
    expect(location).toBeDefined();
    await invokeRemoteRoute("startShell", { shellId: "shell:remote", projectLocation: location! });
    const onExited = vi.fn<(id: string) => void>();
    const unsubscribe = onRemoteTerminalExited(onExited);

    socket.onmessage?.({
      data: JSON.stringify({
        type: "event",
        seq: 1,
        event: { type: "thread-exited", threadId: "shell:remote", exitCode: 0 },
      }),
    });
    unsubscribe();

    expect(onExited).toHaveBeenCalledWith("shell:remote");
  });

  it("routes a remote thread interrupt through the central bridge owner", async () => {
    const interruptThread = vi.fn<RemoteDesktopClient["interruptThread"]>(async () => {});
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ interruptThread })));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    seedRemoteThreadOwner();

    await invokeRemoteRoute("interruptThread", { threadId: remoteThreadId("d1", "rt-1") });
    expect(interruptThread).toHaveBeenCalledWith("rt-1");
  });

  it("opens a remote thread: hydrates history and streams socket events", async () => {
    const sockets: RemoteSocketLike[] = [];
    const send = vi.fn<(data: string) => void>();
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    const socketFactory = vi.fn<RemoteSocketFactory>(() => {
      const socket = makeSocket({ send });
      sockets.push(socket);
      return socket;
    });
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    await vi.waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1));

    await useRemoteServersStore.getState().openRemoteThread("d1", "rt-1");

    expect(sync.applyThreadSnapshot).toHaveBeenCalledTimes(1);
    expect(useRemoteServersStore.getState().openThread?.threadId).toBe("rt-1");
    expect(sockets[0]?.close).not.toHaveBeenCalled();
    // The pane showing the thread holds its live interest, as for any host.
    const lease = retainRendererEventInterest("runtime", remoteThreadId("d1", "rt-1"));
    await lease.ready;
    expect(send).toHaveBeenCalledWith(
      JSON.stringify({ type: "thread-item-interests", threadIds: ["rt-1"] }),
    );

    // A thread-scoped live event frame for the OPEN thread is forwarded.
    const threadStateEvent = { type: "thread-state", threadId: "rt-1", status: "idle" };
    sockets[0]?.onmessage?.({
      data: JSON.stringify({ type: "event", seq: 1, event: threadStateEvent }),
    });
    expect(sync.dispatchRemoteSupervisorEvent).toHaveBeenCalledWith({
      ...threadStateEvent,
      threadId: remoteThreadId("d1", "rt-1"),
    });

    useRemoteServersStore.getState().closeRemoteThread();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      lease.release();
      await vi.advanceTimersByTimeAsync(249);
      expect(send).toHaveBeenLastCalledWith(
        JSON.stringify({ type: "thread-item-interests", threadIds: ["rt-1"] }),
      );
      // The grace expiry schedules publication with a nested zero-delay timer.
      await vi.advanceTimersByTimeAsync(2);
      expect(send).toHaveBeenLastCalledWith(
        JSON.stringify({ type: "thread-item-interests", threadIds: [] }),
      );
    } finally {
      vi.useRealTimers();
    }
    expect(sockets[0]?.close).not.toHaveBeenCalled();
    expect(useRemoteServersStore.getState().openThread).toBeNull();
  });

  it("keeps each pane's live interest while another thread opens and fails", async () => {
    const send = vi.fn<(data: string) => void>();
    const socket = makeSocket({ send });
    const threadHistory = vi.fn<RemoteDesktopClient["threadHistory"]>(async (threadId) => {
      if (threadId === "rt-2") throw new Error("history failed");
      return remoteThreadSnapshot(threadId);
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ threadHistory })));
    await pairIsolated(() => socket);
    const visible = retainRendererEventInterest("runtime", remoteThreadId("d1", "rt-1"));
    try {
      await visible.ready;
      send.mockClear();

      await expect(
        useRemoteServersStore.getState().openRemoteThread("d1", "rt-2", { quiet: true }),
      ).resolves.toBe(false);

      // Opens never touch the panes' interests.
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        visible.release();
        // Advance past the 250ms release grace and the deferred publish it
        // schedules: fake timers place that nested setTimeout(0) 1ms later.
        await vi.advanceTimersByTimeAsync(300);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("does not restore a removed thread after a pending replacement fails", async () => {
    const pendingHistory = deferred<RemoteThreadHistorySnapshot>();
    const send = vi.fn<(data: string) => void>();
    const socket = makeSocket({ send });
    const snapshot = vi
      .fn<RemoteDesktopClient["snapshot"]>()
      .mockResolvedValueOnce({
        snapshotSeq: 1,
        projects: [proj],
        threads: [{ ...remoteThread, id: "rt-1" }],
        runtimeSummariesByThread: {},
        updatedAt: "pair",
      })
      .mockResolvedValueOnce({
        snapshotSeq: 2,
        projects: [proj],
        threads: [],
        runtimeSummariesByThread: {},
        updatedAt: "refresh",
      });
    const threadHistory = vi.fn<RemoteDesktopClient["threadHistory"]>((threadId) =>
      threadId === "rt-2"
        ? pendingHistory.promise
        : Promise.resolve(remoteThreadSnapshot(threadId)),
    );
    useRemoteServersStore
      .getState()
      .setClientFactory(
        factoryFor(makeClient({ snapshot, threadHistory, boundedNegotiation: "legacy" })),
      );
    await pairIsolated(() => socket);
    await useRemoteServersStore.getState().openRemoteThread("d1", "rt-1");

    const replacement = useRemoteServersStore.getState().openRemoteThread("d1", "rt-2");
    await vi.waitFor(() =>
      expect(threadHistory.mock.calls.some(([id]) => id === "rt-2")).toBe(true),
    );
    await useRemoteServersStore.getState().refreshServer("d1");
    pendingHistory.reject(new Error("history failed"));

    await expect(replacement).resolves.toBe(false);
    expect(useRemoteServersStore.getState().openThread).toBeNull();
  });

  it("streams a remote terminal through the open-thread connection", async () => {
    const send = vi.fn<(data: string) => void>();
    const socket: RemoteSocketLike = {
      close: vi.fn<() => void>(),
      send,
      onmessage: null,
      onclose: null,
    };
    const threadHistory = vi.fn<RemoteDesktopClient["threadHistory"]>(async () => ({
      ...remoteThreadSnapshot("rt-1"),
      thread: {
        ...remoteThread,
        id: "rt-1",
        presentationMode: "terminal",
      } as Thread,
      terminalScrollback: "remote frame",
      terminalSize: { cols: 120, rows: 30 },
    }));
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ threadHistory })));
    await pairIsolated(() => socket);
    await useRemoteServersStore.getState().openRemoteThread("d1", "rt-1");

    expect(useRemoteServersStore.getState().openThread).toMatchObject({
      terminalScrollback: "remote frame",
      terminalSize: { cols: 120, rows: 30 },
    });
    const onOutput = vi.fn<(data: string) => void>();
    const onReset = vi.fn<() => void>();
    const onExited = vi.fn<(exitCode: number | null) => void>();
    const unsubscribe = watchRemoteTerminal("d1", "rt-1", { onOutput, onReset, onExited });
    expect(send).toHaveBeenCalledWith(JSON.stringify({ type: "terminal-watch", id: "rt-1" }));

    socket.onmessage?.({
      data: JSON.stringify({ type: "terminal-output", id: "rt-1", data: "next frame" }),
    });
    socket.onmessage?.({
      data: JSON.stringify({
        type: "event",
        seq: 2,
        event: { type: "thread-reset", threadId: "rt-1" },
      }),
    });
    socket.onmessage?.({
      data: JSON.stringify({
        type: "event",
        seq: 3,
        event: { type: "thread-exited", threadId: "rt-1", exitCode: 7 },
      }),
    });
    expect(onOutput).toHaveBeenCalledWith("next frame");
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(onExited).toHaveBeenCalledWith(7);

    unsubscribe();
    expect(send).toHaveBeenCalledWith(JSON.stringify({ type: "terminal-unwatch", id: "rt-1" }));
  });

  it.each(["reconnect", "force-connect-all"])(
    "restores a mounted terminal's retained history and live output after %s",
    async (action) => {
      const sends = [
        vi.fn<(data: string) => void>(),
        vi.fn<(data: string) => void>(),
        vi.fn<(data: string) => void>(),
      ];
      const sockets = sends.map((send) => makeSocket({ send }));
      let connection = 0;
      let revoked = false;
      useRemoteServersStore.getState().setSocketFactory(() => sockets[connection++]!);
      useRemoteServersStore.getState().setClientFactory(
        factoryFor(
          makeClient({
            environment: async () => {
              if (revoked) throw new RemoteClientError("Revoked", 401, "unauthorized");
              return {
                ...makeEnvironment(),
                capabilities: { terminalCursorSync: { versions: [1, 2] } },
              };
            },
          }),
        ),
      );
      await useRemoteServersStore
        .getState()
        .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

      const onSnapshot =
        vi.fn<NonNullable<Parameters<typeof watchRemoteTerminal>[2]["onSnapshot"]>>();
      const onOutput = vi.fn<(data: string) => void>();
      const onDisconnected = vi.fn<() => void>();
      const unsubscribe = watchRemoteTerminal("d1", "rt-1", {
        onSnapshot,
        onOutput,
        onDisconnected,
        onReset: () => {},
        onExited: () => {},
      });
      const otherSend = vi.fn<() => boolean>(() => true);
      const otherDisconnected = vi.fn<() => void>();
      setRemoteTerminalSocketSender("d2", otherSend, { cursorSyncVersion: 2 });
      const unsubscribeOther = watchRemoteTerminal("d2", "rt-1", {
        onOutput: () => {},
        onReset: () => {},
        onExited: () => {},
        onDisconnected: otherDisconnected,
      });
      const first = sends[0]!.mock.calls
        .map(([data]) => JSON.parse(data) as RemoteWebSocketClientMessage)
        .find((message) => message.type === "terminal-watch");
      expect(first?.cursorSync?.version).toBe(2);
      sockets[0]!.onmessage?.({
        data: JSON.stringify({
          type: "terminal-watch-baseline-chunk",
          id: "rt-1",
          cursorSync: {
            version: 2,
            watchId: first?.cursorSync?.watchId,
            generation: "g1",
            chunkIndex: 0,
            chunkCount: 1,
            fromCursor: 0,
            toCursor: 7,
            data: "HISTORY",
            resumeServed: false,
            processState: "running",
            terminalSize: null,
          },
        }),
      });
      expect(onSnapshot).toHaveBeenLastCalledWith(expect.objectContaining({ data: "HISTORY" }));

      if (action === "reconnect") await useRemoteServersStore.getState().reconnectServer("d1");
      else await useRemoteServersStore.getState().connectAll({ forceTransportReconnect: true });
      expect(onDisconnected).toHaveBeenCalledTimes(1);
      expect(sockets[0]!.close).toHaveBeenCalledTimes(1);
      const resumed = sends[1]!.mock.calls
        .map(([data]) => JSON.parse(data) as RemoteWebSocketClientMessage)
        .find((message) => message.type === "terminal-watch");
      expect(resumed?.cursorSync).toMatchObject({
        version: 2,
        resume: { generation: "g1", cursor: 7 },
      });
      expect(resumed?.cursorSync?.watchId).not.toBe(first?.cursorSync?.watchId);
      sockets[1]!.onmessage?.({
        data: JSON.stringify({
          type: "terminal-watch-baseline-chunk",
          id: "rt-1",
          cursorSync: {
            version: 2,
            watchId: resumed?.cursorSync?.watchId,
            generation: "g1",
            chunkIndex: 0,
            chunkCount: 1,
            fromCursor: 7,
            toCursor: 11,
            data: "-GAP",
            resumeServed: true,
            processState: "running",
            terminalSize: null,
          },
        }),
      });
      expect(onSnapshot).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: "HISTORY-GAP", toCursor: 11 }),
      );
      sockets[0]!.onmessage?.({
        data: JSON.stringify({ type: "terminal-output", id: "rt-1", data: "stale" }),
      });
      sockets[1]!.onmessage?.({
        data: JSON.stringify({
          type: "terminal-output",
          id: "rt-1",
          data: "-LIVE",
          cursorSync: {
            version: 1,
            watchId: resumed?.cursorSync?.watchId,
            generation: "g1",
            fromCursor: 11,
            toCursor: 16,
          },
        }),
      });
      expect(onOutput.mock.calls).toEqual([["-LIVE"]]);

      // Hard retirement must dispose listeners even without a socket entry.
      closeRemoteServerEventSocket("d1", { preserveReplayState: true });
      if (action === "reconnect") useRemoteServersStore.getState().removeServer("d1");
      else {
        revoked = true;
        await useRemoteServersStore.getState().reconnectServer("d1");
        revoked = false;
      }
      expect(useRemoteServersStore.getState().runtime.d1?.status).toBe(
        action === "reconnect" ? undefined : "error",
      );
      expect(connection).toBe(2);
      await useRemoteServersStore
        .getState()
        .pairServer({ endpoint: "192.168.1.9:38987", token: "b" });
      expect(sends[2]!.mock.calls.map(([data]) => JSON.parse(data))).not.toContainEqual(
        expect.objectContaining({ type: "terminal-watch", id: "rt-1" }),
      );
      expect(otherSend).toHaveBeenCalledTimes(1);
      expect(otherDisconnected).not.toHaveBeenCalled();
      unsubscribe();
      unsubscribeOther();
    },
  );

  it("refreshes shell snapshot when remote thread metadata changes over the socket", async () => {
    const socket: RemoteSocketLike = { close: vi.fn<() => void>(), onmessage: null, onclose: null };
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => ({
      snapshotSeq: 2,
      projects: [proj],
      threads: [{ ...remoteThread, id: "rt-1", title: "Renamed remotely" } as Thread],
      runtimeSummariesByThread: {},
      updatedAt: "later",
    }));
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ snapshot })));
    await pairIsolated(() => socket);
    await useRemoteServersStore.getState().openRemoteThread("d1", "rt-1");
    snapshot.mockClear();
    sync.dispatchRemoteSupervisorEvent.mockClear();
    useFakeConnectionTimers();

    socket.onmessage?.({
      data: JSON.stringify({
        type: "event",
        seq: 2,
        event: { type: "remote-threads-changed", threadIds: ["rt-1"] },
      }),
    });

    // `remote-threads-changed` is a desktop-global broadcast: it must NOT be
    // forwarded into the shared runtime store on the desktop-as-client path…
    expect(sync.dispatchRemoteSupervisorEvent).not.toHaveBeenCalled();
    // …but it still triggers a (debounced) snapshot refresh so the sidebar picks
    // up the renamed thread.
    await vi.advanceTimersByTimeAsync(600);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(useRemoteServersStore.getState().runtime.d1?.threads[0]?.title).toBe("Renamed remotely");
  });

  it("closes a remote thread pane when the refreshed snapshot no longer contains it", async () => {
    const socket: RemoteSocketLike = { close: vi.fn<() => void>(), onmessage: null, onclose: null };
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => ({
      snapshotSeq: 1,
      projects: [proj],
      threads: [remoteThread],
      runtimeSummariesByThread: {},
      updatedAt: "now",
    }));
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ snapshot, boundedNegotiation: "legacy" })));
    await pairIsolated(() => socket);
    await useRemoteServersStore.getState().openRemoteThread("d1", "rt-1");
    const projectedThreadId = remoteThreadId("d1", "rt-1");
    useAppStore.setState({ view: { kind: "thread", panes: [projectedThreadId] } });
    snapshot.mockResolvedValue({
      snapshotSeq: 2,
      projects: [proj],
      threads: [],
      runtimeSummariesByThread: {},
      updatedAt: "later",
    });
    useFakeConnectionTimers();

    socket.onmessage?.({
      data: JSON.stringify({
        type: "event",
        seq: 2,
        event: { type: "remote-threads-changed", threadIds: ["rt-1"] },
      }),
    });
    await vi.advanceTimersByTimeAsync(600);

    expect(useAppStore.getState().threads).not.toContainEqual(
      expect.objectContaining({ id: projectedThreadId }),
    );
    expect(useAppStore.getState().view).toEqual({ kind: "home" });
    expect(useRemoteServersStore.getState().openThread).toBeNull();
  });

  it("closes a remote project draft when the refreshed snapshot no longer contains it", async () => {
    const socket: RemoteSocketLike = { close: vi.fn<() => void>(), onmessage: null, onclose: null };
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => ({
      snapshotSeq: 1,
      projects: [proj],
      threads: [],
      runtimeSummariesByThread: {},
      updatedAt: "now",
    }));
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ snapshot, boundedNegotiation: "legacy" })));
    useRemoteServersStore.getState().setSocketFactory(() => socket);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    const projectedProjectId = remoteProjectId("d1", "p1");
    useAppStore.setState({ view: { kind: "draft", projectId: projectedProjectId } });
    snapshot.mockResolvedValue({
      snapshotSeq: 2,
      projects: [],
      threads: [],
      runtimeSummariesByThread: {},
      updatedAt: "later",
    });
    useFakeConnectionTimers();

    socket.onmessage?.({
      data: JSON.stringify({
        type: "event",
        seq: 2,
        event: { type: "remote-projects-changed", projects: [] },
      }),
    });
    await vi.advanceTimersByTimeAsync(600);

    expect(useAppStore.getState().projects).not.toContainEqual(
      expect.objectContaining({ id: projectedProjectId }),
    );
    expect(useAppStore.getState().view).toEqual({ kind: "home" });
  });

  it("reconciles cached Git counts from the authoritative shell snapshot", async () => {
    const projectedProjectId = remoteProjectId("d1", "p1");
    useGitStore.setState({ statuses: { [projectedProjectId]: gitStatus(6) } });
    useRemoteServersStore.getState().setClientFactory(
      factoryFor(
        makeClient({
          snapshot: async () => ({
            snapshotSeq: 1,
            projects: [proj],
            threads: [remoteThread],
            runtimeSummariesByThread: {},
            gitSummariesByThread: {
              "rt-1": {
                isRepo: true,
                branch: "main",
                totalInsertions: 0,
                totalDeletions: 0,
                ahead: 0,
                behind: 0,
                pr: null,
              },
            },
            updatedAt: "now",
          }),
        }),
      ),
    );

    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    expect(useGitStore.getState().statuses[projectedProjectId]?.behind).toBe(0);
  });

  it("reconciles a remote project row from the host Git state snapshot", async () => {
    const projectedProjectId = remoteProjectId("d1", "p1");
    useGitStore.setState({ statuses: { [projectedProjectId]: gitStatus(7) } });
    useRemoteServersStore.getState().setClientFactory(
      factoryFor(
        makeClient({
          snapshot: async () => ({
            snapshotSeq: 1,
            projects: [proj],
            threads: [],
            runtimeSummariesByThread: {},
            gitState: gitState(0),
            updatedAt: "now",
          }),
        }),
      ),
    );

    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    expect(useGitStore.getState().statuses[projectedProjectId]?.behind).toBe(0);
  });

  it("updates cached Git counts when the remote desktop publishes a pull result", async () => {
    const socket = makeSocket();
    useRemoteServersStore.getState().setClientFactory(
      factoryFor(
        makeClient({
          snapshot: async () => ({
            snapshotSeq: 1,
            projects: [proj],
            threads: [remoteThread],
            runtimeSummariesByThread: {},
            updatedAt: "now",
          }),
        }),
      ),
    );
    useRemoteServersStore.getState().setSocketFactory(() => socket);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    const projectedProjectId = remoteProjectId("d1", "p1");
    useGitStore.setState({ statuses: { [projectedProjectId]: gitStatus(6) } });

    socket.onmessage?.({
      data: JSON.stringify({
        type: "event",
        seq: 2,
        event: {
          type: "remote-git-summaries",
          summaries: {
            "rt-1": {
              isRepo: true,
              branch: "main",
              totalInsertions: 0,
              totalDeletions: 0,
              ahead: 0,
              behind: 0,
              pr: null,
            },
          },
        },
      }),
    });

    expect(useGitStore.getState().statuses[projectedProjectId]?.behind).toBe(0);
  });

  it("updates a remote project row from a live host Git state patch", async () => {
    const socket = makeSocket();
    useRemoteServersStore.getState().setClientFactory(
      factoryFor(
        makeClient({
          snapshot: async () => ({
            snapshotSeq: 1,
            projects: [proj],
            threads: [],
            runtimeSummariesByThread: {},
            gitState: gitState(7),
            updatedAt: "now",
          }),
        }),
      ),
    );
    useRemoteServersStore.getState().setSocketFactory(() => socket);
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    const projectedProjectId = remoteProjectId("d1", "p1");

    socket.onmessage?.({
      data: JSON.stringify({
        type: "event",
        seq: 2,
        event: {
          type: "remote-git-state",
          patch: {
            revision: 2,
            projects: gitState(0, 2).projects,
          },
        },
      }),
    });

    expect(useGitStore.getState().statuses[projectedProjectId]?.behind).toBe(0);
  });

  it("reconnects the shared server socket from the latest seen event seq", async () => {
    useFakeConnectionTimers();
    let ticketSeq = 0;
    const sockets: RemoteSocketLike[] = [];
    const websocketTicket = vi.fn<RemoteDesktopClient["websocketTicket"]>(
      async () => `ticket-${++ticketSeq}`,
    );
    const websocketUrl = vi.fn<RemoteDesktopClient["websocketUrl"]>(
      (ticket, lastSeenSeq) => `ws://192.168.1.9:38987/ws?ticket=${ticket}&last=${lastSeenSeq}`,
    );
    const socketFactory = vi.fn<(url: string) => RemoteSocketLike>(() => {
      const socket: RemoteSocketLike = {
        close: vi.fn<() => void>(),
        onmessage: null,
        onclose: null,
      };
      sockets.push(socket);
      return socket;
    });
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ websocketTicket, websocketUrl })));
    // Pair, then close the pair-time event stream and reset socket/ticket
    // tracking so we observe the stream restarted by openRemoteThread below.
    await pairIsolated(socketFactory);
    await vi.advanceTimersByTimeAsync(0);
    sockets.length = 0;
    socketFactory.mockClear();
    websocketUrl.mockClear();
    ticketSeq = 0;

    // A pane shows the thread: its interest lease rides every connection.
    const lease = retainRendererEventInterest("runtime", remoteThreadId("d1", "rt-1"));
    await lease.ready;
    // The thread's history is loaded (the installer is mocked here).
    seedOlderThreadRuntimeItemsCursor(remoteThreadId("d1", "rt-1"), null);
    await useRemoteServersStore.getState().openRemoteThread("d1", "rt-1");
    expect(socketFactory).toHaveBeenCalledTimes(1);
    expect(websocketUrl).toHaveBeenNthCalledWith(1, "ticket-1", 1, {
      threadItemInterests: ["rt-1"],
    });
    expect(socketFactory).toHaveBeenNthCalledWith(
      1,
      "ws://192.168.1.9:38987/ws?ticket=ticket-1&last=1&notices=v1&eventEpoch=v1",
    );

    deliverFillersThrough(sockets[0]!, 7);
    sockets[0]?.onmessage?.({
      data: JSON.stringify({
        type: "event",
        seq: 7,
        event: { type: "thread-state", threadId: "rt-1", status: "idle" },
      }),
    });
    sockets[0]?.onclose?.();
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.resolve();

    expect(socketFactory).toHaveBeenCalledTimes(2);
    expect(websocketUrl).toHaveBeenNthCalledWith(2, "ticket-2", 7, {
      threadItemInterests: ["rt-1"],
    });
    expect(socketFactory).toHaveBeenNthCalledWith(
      2,
      "ws://192.168.1.9:38987/ws?ticket=ticket-2&last=7&notices=v1&eventEpoch=v1",
    );

    sync.dispatchRemoteSupervisorEvent.mockClear();
    const second = { type: "thread-state", threadId: "rt-1", status: "running" };
    sockets[1]?.onmessage?.({
      data: JSON.stringify({ type: "event", seq: 8, event: second }),
    });
    expect(sync.dispatchRemoteSupervisorEvent).toHaveBeenCalledWith({
      ...second,
      threadId: remoteThreadId("d1", "rt-1"),
    });

    sockets[1]?.onmessage?.({
      data: JSON.stringify({
        type: "resync-required",
        seq: 2,
        reason: "The remote server restarted.",
      }),
    });
    sockets[1]?.onclose?.();
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.resolve();

    expect(socketFactory).toHaveBeenCalledTimes(3);
    expect(socketFactory).toHaveBeenNthCalledWith(
      3,
      "ws://192.168.1.9:38987/ws?ticket=ticket-3&last=2&notices=v1&eventEpoch=v1",
    );
    lease.release();
    await vi.advanceTimersByTimeAsync(300);
    forgetThreadRuntimeWindow(remoteThreadId("d1", "rt-1"));
  });

  it("refreshes remote thread history when websocket replay requires resync", async () => {
    const socket: RemoteSocketLike = {
      close: vi.fn<() => void>(),
      onmessage: null,
      onclose: null,
    };
    const threadHistory = vi.fn<RemoteDesktopClient["threadHistory"]>(async () =>
      remoteThreadSnapshot("rt-1"),
    );
    threadHistory.mockResolvedValueOnce(remoteThreadSnapshot("rt-1"));
    threadHistory.mockResolvedValueOnce({
      ...remoteThreadSnapshot("rt-1"),
      snapshotSeq: 9,
      thread: { ...remoteThread, id: "rt-1", title: "Remote rt-1 resynced" },
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ threadHistory })));
    await pairIsolated(() => socket);
    const applyCallsBefore = sync.applyThreadSnapshot.mock.calls.length;
    await useRemoteServersStore.getState().openRemoteThread("d1", "rt-1");
    seedRemoteThreadOwner();

    socket.onmessage?.({
      data: JSON.stringify({
        type: "resync-required",
        seq: 9,
        reason: "Event replay window expired; request a fresh snapshot.",
      }),
    });

    // The thread re-baselines through the live reducer: its host's history is
    // re-read and installed (not just fetched).
    await vi.waitFor(() =>
      expect(sync.applyThreadSnapshot).toHaveBeenCalledTimes(applyCallsBefore + 2),
    );
    expect(threadHistory).toHaveBeenCalledTimes(2);
  });

  it("does not clear cached goal and plan rows before applying remote history", async () => {
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    await pairIsolated(() => makeSocket());
    const id = remoteThreadId("d1", "rt-1");
    useAppStore.getState().applyRuntimeEvents(id, [
      {
        type: "item.started",
        threadId: id,
        itemId: "old-goal",
        itemType: "goal",
        payload: { action: "set", objective: "Previous visit", status: "active" },
      },
      {
        type: "item.started",
        threadId: id,
        itemId: "old-plan",
        itemType: "plan",
        payload: { steps: [] },
      },
    ]);
    await useRemoteServersStore.getState().openRemoteThread("d1", "rt-1");
    expect(useAppStore.getState().runtimeItemIdsByThread[id]).toEqual(["old-goal", "old-plan"]);
    expect(sync.applyThreadSnapshot).toHaveBeenCalled();
  });

  it("preserves a live delegated row when reopening its remote pane", async () => {
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    await pairIsolated(() => makeSocket());
    const id = remoteThreadId("d1", "rt-1");
    useAppStore.getState().applyRuntimeEvent(id, {
      type: "item.started",
      threadId: id,
      itemId: "live-agent",
      itemType: "tool_call",
      payload: { name: "Crossagent", status: "running", isCrossagent: true },
    });
    const row = useAppStore.getState().runtimeItemsByIdByThread[id]?.["live-agent"];
    await useRemoteServersStore.getState().openRemoteThread("d1", "rt-1");
    expect(useAppStore.getState().runtimeItemsByIdByThread[id]?.["live-agent"]).toBe(row);
  });

  it("keeps the shared server event socket alive after manual thread close", async () => {
    useFakeConnectionTimers();
    const sockets: RemoteSocketLike[] = [];
    const socketFactory = vi.fn<(url: string) => RemoteSocketLike>(() => {
      const socket: RemoteSocketLike = {
        close: vi.fn<() => void>(),
        onmessage: null,
        onclose: null,
      };
      sockets.push(socket);
      return socket;
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    await pairIsolated(socketFactory);
    await vi.advanceTimersByTimeAsync(0);
    sockets.length = 0;
    socketFactory.mockClear();

    await useRemoteServersStore.getState().openRemoteThread("d1", "rt-1");

    useRemoteServersStore.getState().closeRemoteThread();
    await vi.advanceTimersByTimeAsync(20_000);
    await Promise.resolve();

    expect(sockets[0]?.close).not.toHaveBeenCalled();
    expect(socketFactory).toHaveBeenCalledTimes(1);
  });

  it("closes the shared event socket when its server is removed", async () => {
    const socket: RemoteSocketLike = { close: vi.fn<() => void>(), onmessage: null, onclose: null };
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    // pairIsolated tears down the pair-time stream; opening the thread restarts
    // that single shared server socket, which removeServer closes exactly once.
    await pairIsolated(() => socket);
    await useRemoteServersStore.getState().openRemoteThread("d1", "rt-1");
    expect(useRemoteServersStore.getState().openThread).not.toBeNull();

    useRemoteServersStore.getState().removeServer("d1");
    expect(useRemoteServersStore.getState().openThread).toBeNull();
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(useRemoteServersStore.getState().servers).toHaveLength(0);
  });

  it("sends thread input with the normal composer's full payload", async () => {
    const sendThreadInput = vi.fn<RemoteDesktopClient["sendThreadInput"]>(async () => {});
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ sendThreadInput })));
    useRemoteServersStore.getState().setSocketFactory(() => ({
      close: vi.fn<() => void>(),
      onmessage: null,
      onclose: null,
    }));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    seedRemoteThreadOwner();
    await invokeRemoteRoute("sendThreadInput", {
      threadId: remoteThreadId("d1", "rt-1"),
      prompt: "hello remote",
      segments: [{ kind: "text", content: "hello remote" }],
      config: { model: "claude-sonnet" },
      userMessageItemId: "user-1",
    });
    expect(sendThreadInput).toHaveBeenCalledWith({
      threadId: "rt-1",
      prompt: "hello remote",
      segments: [{ kind: "text", content: "hello remote" }],
      config: { model: "claude-sonnet" },
      userMessageItemId: "user-1",
    });
  });

  it("uploads pasted clipboard images to the remote host", async () => {
    const uploadAttachment = vi.fn<RemoteDesktopClient["uploadAttachment"]>(
      async () => "C:\\remote\\attachments\\clipboard.png",
    );
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ uploadAttachment })));
    useRemoteServersStore.getState().setSocketFactory(() => ({
      close: vi.fn<() => void>(),
      onmessage: null,
      onclose: null,
    }));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    const data = new Uint8Array([1, 2, 3]);
    await expect(
      useRemoteServersStore.getState().saveClipboardImage("d1", {
        threadId: "rt-1",
        data,
        extension: "png",
      }),
    ).resolves.toBe("C:\\remote\\attachments\\clipboard.png");
    expect(uploadAttachment).toHaveBeenCalledWith({
      threadId: "rt-1",
      fileName: expect.stringMatching(/^clipboard-[0-9a-f-]+\.png$/),
      data,
    });
  });

  it("keeps a pane's loader up while it shares an open's read, then ends it once installed", async () => {
    let resolveHistory: (
      snapshot: Awaited<ReturnType<RemoteDesktopClient["threadHistory"]>>,
    ) => void = () => undefined;
    const threadHistory = vi.fn<RemoteDesktopClient["threadHistory"]>(
      () =>
        new Promise((resolve) => {
          resolveHistory = resolve;
        }),
    );
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ threadHistory })));
    await pairIsolated(() => makeSocket());
    seedRemoteThreadOwner();
    const viewThreadId = remoteThreadId("d1", "rt-1");
    // An empty pane, so its first read shows the loader.
    useAppStore.setState({ runtimeItemIdsByThread: {}, runtimeItemsByIdByThread: {} });

    const open = useRemoteServersStore.getState().openRemoteThread("d1", "rt-1");
    // The pane's hydration joins the open's read instead of starting its own.
    const hydration = hydrateThreadRuntimeItems(viewThreadId);
    await vi.waitFor(() => expect(threadHistory).toHaveBeenCalled());
    // Still reading: the loader stays (a cleared status here is a blank pane).
    expect(useAppStore.getState().runtimeHydrationStatus[viewThreadId]).toBe("pending");

    resolveHistory(remoteThreadSnapshot("rt-1"));
    await open;
    await hydration;
    // Installed: the loader ends, so history paging resumes.
    expect(useAppStore.getState().runtimeHydrationStatus[viewThreadId]).toBeUndefined();
    expect(threadHistory).toHaveBeenCalledTimes(1);
  });

  it("keeps the latest open remote thread when an earlier history request resolves last", async () => {
    const slow = deferred<RemoteThreadHistorySnapshot>();
    const fast = deferred<RemoteThreadHistorySnapshot>();
    const threadHistory = vi.fn<RemoteDesktopClient["threadHistory"]>((threadId) =>
      threadId === "rt-slow" ? slow.promise : fast.promise,
    );
    const socketFactory = vi.fn<() => RemoteSocketLike>(() => ({
      close: vi.fn<() => void>(),
      onmessage: null,
      onclose: null,
    }));
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ threadHistory })));
    // Pair, then isolate: tear down the pair-time event socket so socketFactory
    // below counts only the shared stream restarted for the winning open.
    await pairIsolated(socketFactory);
    const applyCallsBefore = sync.applyThreadSnapshot.mock.calls.length;

    const firstOpen = useRemoteServersStore.getState().openRemoteThread("d1", "rt-slow");
    const secondOpen = useRemoteServersStore.getState().openRemoteThread("d1", "rt-fast");
    fast.resolve(remoteThreadSnapshot("rt-fast"));
    // The applied open resolves true; the superseded one resolves false so
    // callers can gate follow-up work (e.g. relaunching) on having applied.
    expect(await secondOpen).toBe(true);
    expect(useRemoteServersStore.getState().openThread?.threadId).toBe("rt-fast");

    slow.resolve(remoteThreadSnapshot("rt-slow"));
    expect(await firstOpen).toBe(false);

    expect(useRemoteServersStore.getState().openThread?.threadId).toBe("rt-fast");
    // Both histories install into their own threadId-keyed slices (concurrent
    // background hydration must not drop the superseded pane's transcript);
    // only the global `openThread` slice keeps latest-wins.
    expect(sync.applyThreadSnapshot).toHaveBeenCalledTimes(applyCallsBefore + 2);
    expect(socketFactory).toHaveBeenCalledTimes(1);
  });

  it("hydrates two concurrent background panes with barriers: both histories, both interests, no focus steal", async () => {
    const first = deferred<RemoteThreadHistorySnapshot>();
    const second = deferred<RemoteThreadHistorySnapshot>();
    const threadHistory = vi.fn<RemoteDesktopClient["threadHistory"]>((threadId) =>
      threadId === "rt-1" ? first.promise : second.promise,
    );
    const connectInterests: Array<readonly string[] | undefined> = [];
    const websocketUrl: RemoteDesktopClient["websocketUrl"] = (_ticket, _seq, options) => {
      connectInterests.push(options?.threadItemInterests);
      return "ws://192.168.1.9:38987/ws?ticket=ticket-1";
    };
    const send = vi.fn<(data: string) => void>();
    const socket = makeSocket({ send });
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ threadHistory, websocketUrl })));
    await pairIsolated(() => socket);
    const applyCallsBefore = sync.applyThreadSnapshot.mock.calls.length;
    useAppStore.setState({ view: { kind: "home" } });

    // Two background opens run concurrently (split panes): neither may
    // invalidate the other's history fetch.
    const firstOpen = useRemoteServersStore
      .getState()
      .openRemoteThread("d1", "rt-1", { focus: false, quiet: true });
    const secondOpen = useRemoteServersStore
      .getState()
      .openRemoteThread("d1", "rt-2", { focus: false, quiet: true });
    // Barrier: resolve in reverse order to prove order-independence.
    second.resolve(remoteThreadSnapshot("rt-2"));
    first.resolve(remoteThreadSnapshot("rt-1"));

    await expect(firstOpen).resolves.toBe(true);
    await expect(secondOpen).resolves.toBe(true);
    // Both histories truly installed, not just interests after global latest wins.
    expect(sync.applyThreadSnapshot).toHaveBeenCalledTimes(applyCallsBefore + 2);
    expect(
      new Set(
        sync.applyThreadSnapshot.mock.calls
          .slice(applyCallsBefore)
          .map((call) => (call[0] as { thread: { id: string } }).thread.id),
      ),
    ).toEqual(new Set([remoteThreadId("d1", "rt-1"), remoteThreadId("d1", "rt-2")]));
    // Both visible panes hold their interests on the one connection.
    const firstPane = retainRendererEventInterest("runtime", remoteThreadId("d1", "rt-1"));
    const secondPane = retainRendererEventInterest("runtime", remoteThreadId("d1", "rt-2"));
    try {
      await Promise.all([firstPane.ready, secondPane.ready]);
      const latestFrame = send.mock.calls
        .map((call) => JSON.parse(call[0] as string) as { type: string; threadIds: string[] })
        .filter((frame) => frame.type === "thread-item-interests")
        .pop()?.threadIds;
      const latest = latestFrame ?? connectInterests.at(-1) ?? [];
      expect(new Set(latest)).toEqual(new Set(["rt-1", "rt-2"]));
      // focus:false never steals focus and never depends on one global openThread
      // for hydration: the view stays where the user put it.
      expect(useAppStore.getState().view).toEqual({ kind: "home" });
    } finally {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        firstPane.release();
        secondPane.release();
        // Advance past the 250ms release grace and the deferred publish it
        // schedules: fake timers place that nested setTimeout(0) 1ms later.
        await vi.advanceTimersByTimeAsync(300);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("does not install openRemoteThread history after the server is removed mid-fetch", async () => {
    const history = deferred<RemoteThreadHistorySnapshot>();
    const threadHistory = vi.fn<RemoteDesktopClient["threadHistory"]>(() => history.promise);
    const socketFactory = vi.fn<() => RemoteSocketLike>(() => makeSocket());
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ threadHistory })));
    await pairIsolated(socketFactory);
    socketFactory.mockClear();
    const applyBefore = sync.applyThreadSnapshot.mock.calls.length;
    const open = useRemoteServersStore.getState().openRemoteThread("d1", "rt-1");
    useRemoteServersStore.getState().removeServer("d1");
    history.resolve(remoteThreadSnapshot("rt-1"));
    await expect(open).resolves.toBe(false);
    expect(sync.applyThreadSnapshot.mock.calls.length).toBe(applyBefore);
    expect(useRemoteServersStore.getState().openThread).toBeNull();
    expect(useRemoteServersStore.getState().servers).toHaveLength(0);
    expect(socketFactory).not.toHaveBeenCalled();
  });

  it("does not install a stale openRemoteThread history after re-pair", async () => {
    const history = deferred<RemoteThreadHistorySnapshot>();
    const threadHistory = vi.fn<RemoteDesktopClient["threadHistory"]>(() => history.promise);
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ threadHistory })));
    await pairIsolated(() => makeSocket());
    const applyBefore = sync.applyThreadSnapshot.mock.calls.length;
    const open = useRemoteServersStore.getState().openRemoteThread("d1", "rt-1");
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    history.resolve(remoteThreadSnapshot("rt-1"));
    await expect(open).resolves.toBe(false);
    expect(sync.applyThreadSnapshot.mock.calls.length).toBe(applyBefore);
    expect(useRemoteServersStore.getState().openThread).toBeNull();
  });

  it("drops a resync snapshot that resolves after the server is removed", async () => {
    const resyncHistory = deferred<RemoteThreadHistorySnapshot>();
    const threadHistory = vi.fn<RemoteDesktopClient["threadHistory"]>(async (id: string) => {
      if (id === "rt-1" && resyncHistory) {
        // First call is the open; subsequent resync calls hang until released.
        const calls = threadHistory.mock.calls.length;
        if (calls > 1) return resyncHistory.promise;
      }
      return remoteThreadSnapshot(id);
    });
    const socket = makeSocket();
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ threadHistory })));
    await pairIsolated(() => socket);
    await useRemoteServersStore.getState().openRemoteThread("d1", "rt-1");
    seedRemoteThreadOwner();
    const applyBefore = sync.applyThreadSnapshot.mock.calls.length;
    socket.onmessage?.({
      data: JSON.stringify({ type: "resync-required", seq: 5, reason: "restart" }),
    });
    await vi.waitFor(() => expect(threadHistory.mock.calls.length).toBeGreaterThan(1));
    useRemoteServersStore.getState().removeServer("d1");
    resyncHistory.resolve({
      ...remoteThreadSnapshot("rt-1"),
      snapshotSeq: 9,
      thread: { ...remoteThread, id: "rt-1", title: "Stale resync" },
    });
    await vi.waitFor(() => expect(useRemoteServersStore.getState().servers).toHaveLength(0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sync.applyThreadSnapshot.mock.calls.length).toBe(applyBefore);
    expect(useRemoteServersStore.getState().openThread).toBeNull();
  });

  describe("filterRemoteThreadEvent", () => {
    it("drops unrelated desktop-global events but keeps Git state events", () => {
      expect(
        filterRemoteThreadEvent({ type: "windows-agent-statuses", statuses: [] }, "rt-1"),
      ).toBeNull();
      expect(
        filterRemoteThreadEvent({ type: "wsl-agent-statuses", statuses: [] }, "rt-1"),
      ).toBeNull();
      expect(
        filterRemoteThreadEvent({ type: "agent-status-updated", status: {} }, "rt-1"),
      ).toBeNull();
      const gitSummaries = { type: "remote-git-summaries", summaries: {} };
      expect(filterRemoteThreadEvent(gitSummaries, "rt-1")).toBe(gitSummaries);
      const gitStateEvent = { type: "remote-git-state", patch: { revision: 1 } };
      expect(filterRemoteThreadEvent(gitStateEvent, "rt-1")).toBe(gitStateEvent);
      expect(
        filterRemoteThreadEvent({ type: "remote-projects-changed", projects: [] }, "rt-1"),
      ).toBeNull();
      expect(
        filterRemoteThreadEvent({ type: "remote-threads-changed", threadIds: ["rt-1"] }, "rt-1"),
      ).toBeNull();
    });

    it("forwards thread-scoped lifecycle events only for the open thread", () => {
      const own = { type: "thread-state", threadId: "rt-1", status: "idle" };
      expect(filterRemoteThreadEvent(own, "rt-1")).toBe(own);
      const other = { type: "thread-state", threadId: "rt-2", status: "idle" };
      expect(filterRemoteThreadEvent(other, "rt-1")).toBeNull();
    });

    it("filters runtime-event batches down to the open thread only", () => {
      // A multi-batch carrying the open thread plus an unrelated one keeps only ours.
      const multi = {
        type: "thread-runtime-events-multi",
        batches: [
          { threadId: "rt-1", events: [{ type: "session.started", threadId: "rt-1" }] },
          { threadId: "rt-2", events: [{ type: "session.started", threadId: "rt-2" }] },
        ],
      };
      const filtered = filterRemoteThreadEvent(multi, "rt-1") as {
        type: string;
        batches: Array<{ threadId: string }>;
      };
      expect(filtered.type).toBe("thread-runtime-events-multi");
      expect(filtered.batches).toHaveLength(1);
      expect(filtered.batches[0]?.threadId).toBe("rt-1");

      // An unrelated single-thread runtime batch is dropped entirely.
      expect(
        filterRemoteThreadEvent(
          {
            type: "thread-runtime-event",
            threadId: "rt-2",
            event: { type: "session.started", threadId: "rt-2" },
          },
          "rt-1",
        ),
      ).toBeNull();
    });
  });

  it("does not clobber local agent statuses when a remote agent-status event arrives", async () => {
    useFakeConnectionTimers();
    const socket = makeSocket({ readyState: 1 });
    const remoteStatus = makeStatus({ kind: "remote-only", label: "Remote inventory" });
    let remoteInventory: AgentStatus[] = [];
    const agentStatuses: RemoteDesktopClient["agentStatuses"] = async () => ({
      windows: remoteInventory,
      wsl: [],
      updatedAt: "now",
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ agentStatuses })));
    await pairIsolated(() => socket);
    await expect(useRemoteServersStore.getState().openRemoteThread("d1", "rt-1")).resolves.toBe(
      true,
    );
    expect(getRemoteServerEventSocketEntry("d1")?.socket).toBe(socket);
    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online");
    expect(useRemoteServersStore.getState().runtime.d1?.agentStatuses?.windows).toEqual([]);
    const onMessage = socket.onmessage;
    if (!onMessage) throw new Error("The paired socket has no message listener");
    sync.dispatchRemoteSupervisorEvent.mockClear();

    const { agentStatuses: previousNative, wslAgentStatuses: previousWsl } =
      useAgentStatusesStore.getState();
    const localNative = [makeStatus({ kind: "local-native", label: "Local native inventory" })];
    const localWsl = [
      makeStatus({
        kind: "local-wsl",
        label: "Local WSL inventory",
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];
    const expectedNative = structuredClone(localNative);
    const expectedWsl = structuredClone(localWsl);
    useAgentStatusesStore.setState({ agentStatuses: localNative, wslAgentStatuses: localWsl });
    remoteInventory = [remoteStatus];
    const expectLocalInventory = () => {
      const { agentStatuses: native, wslAgentStatuses: wsl } = useAgentStatusesStore.getState();
      expect(native).toBe(localNative);
      expect(wsl).toBe(localWsl);
      expect(native).toEqual(expectedNative);
      expect(wsl).toEqual(expectedWsl);
    };
    try {
      expectLocalInventory();
      let seq = remoteServerSnapshotSeq("d1");
      for (const event of [
        { type: "windows-agent-statuses", statuses: [remoteStatus] },
        {
          type: "wsl-agent-statuses",
          statuses: [{ ...remoteStatus, envKind: "wsl", envDistro: "Debian" }],
        },
        { type: "agent-status-updated", status: remoteStatus },
      ]) {
        seq += 1;
        onMessage({ data: JSON.stringify({ type: "event", seq, event }) });
        expect(remoteServerSnapshotSeq("d1")).toBe(seq);
        expect(sync.dispatchRemoteSupervisorEvent).not.toHaveBeenCalled();
        expectLocalInventory();
      }

      await vi.advanceTimersByTimeAsync(600);
      expect(useRemoteServersStore.getState().runtime.d1?.agentStatuses?.windows).toEqual([
        remoteStatus,
      ]);
      expectLocalInventory();
    } finally {
      useAgentStatusesStore.setState({
        agentStatuses: previousNative,
        wslAgentStatuses: previousWsl,
      });
    }
  });

  it("does not hydrate an unrelated thread's runtime batch but applies the open thread's", async () => {
    const socket: RemoteSocketLike = { close: vi.fn<() => void>(), onmessage: null, onclose: null };
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    await pairIsolated(() => socket);
    await useRemoteServersStore.getState().openRemoteThread("d1", "rt-1");
    sync.dispatchRemoteSupervisorEvent.mockClear();

    // Unrelated thread's runtime batch: not forwarded.
    socket.onmessage?.({
      data: JSON.stringify({
        type: "event",
        seq: 2,
        event: {
          type: "thread-runtime-event",
          threadId: "rt-other",
          event: { type: "session.started", threadId: "rt-other" },
        },
      }),
    });
    expect(sync.dispatchRemoteSupervisorEvent).not.toHaveBeenCalled();

    // The open thread's own runtime batch IS forwarded (as a narrowed multi).
    socket.onmessage?.({
      data: JSON.stringify({
        type: "event",
        seq: 3,
        event: {
          type: "thread-runtime-event",
          threadId: "rt-1",
          event: { type: "session.started", threadId: "rt-1" },
        },
      }),
    });
    expect(sync.dispatchRemoteSupervisorEvent).toHaveBeenCalledTimes(1);
    const forwarded = sync.dispatchRemoteSupervisorEvent.mock.calls[0]?.[0] as {
      type: string;
      batches: Array<{ threadId: string }>;
    };
    expect(forwarded.type).toBe("thread-runtime-events-multi");
    expect(forwarded.batches[0]?.threadId).toBe(remoteThreadId("d1", "rt-1"));
  });

  // ── Finding #2: refresh coalescing / out-of-order + seq clamp ───────
  it("ignores a stale refresh result that resolves after a newer one", async () => {
    const first = deferred<RemoteShellSnapshot>();
    const second = deferred<RemoteShellSnapshot>();
    let refreshCall = 0;
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(() =>
      ++refreshCall === 1 ? first.promise : second.promise,
    );
    // Pair with a client whose snapshot resolves immediately, then swap to the
    // deferred-snapshot client so ONLY the two explicit refreshes are controlled.
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    await pairIsolated(() => makeSocket());
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ snapshot })));

    // Two overlapping refreshes; the SECOND (newer) resolves first with the
    // fresh state, then the FIRST (stale) resolves — it must be ignored.
    const p1 = useRemoteServersStore.getState().refreshServer("d1");
    const p2 = useRemoteServersStore.getState().refreshServer("d1");
    second.resolve({
      snapshotSeq: 9,
      projects: [proj, proj2],
      threads: [{ ...remoteThread, id: "rt-1", title: "Newer" } as Thread],
      runtimeSummariesByThread: {},
      updatedAt: "newer",
    });
    await p2;
    expect(useRemoteServersStore.getState().runtime.d1?.threads[0]?.title).toBe("Newer");

    first.resolve({
      snapshotSeq: 3,
      projects: [proj],
      threads: [{ ...remoteThread, id: "rt-1", title: "Stale" } as Thread],
      runtimeSummariesByThread: {},
      updatedAt: "stale",
    });
    await p1;

    // Stale result did NOT overwrite the newer state, and the seq cursor was
    // clamped with Math.max (stays at 9, not regressed to 3).
    expect(useRemoteServersStore.getState().runtime.d1?.threads[0]?.title).toBe("Newer");
    expect(useRemoteServersStore.getState().runtime.d1?.projects).toHaveLength(2);
  });

  it("does not flicker to connecting when a snapshot is already cached", async () => {
    const statuses: (string | undefined)[] = [];
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => {
      statuses.push(useRemoteServersStore.getState().runtime.d1?.status);
      return {
        snapshotSeq: 2,
        projects: [proj],
        threads: [],
        runtimeSummariesByThread: {},
        updatedAt: "now",
      };
    });
    // Pair with a default client (seeds an "online" runtime), then swap to the
    // status-tracking client so `statuses` only records the explicit refresh.
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    await pairIsolated(() => makeSocket());
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ snapshot })));

    // pairServer seeded an "online" runtime; a subsequent refresh must not flip
    // it to "connecting" while the snapshot GET is in flight.
    await useRemoteServersStore.getState().refreshServer("d1");
    expect(statuses).toEqual(["online"]);
  });

  it("marks a cached server as connecting while connectAll checks it", async () => {
    const statuses: (string | undefined)[] = [];
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => {
      statuses.push(useRemoteServersStore.getState().runtime.d1?.status);
      return {
        snapshotSeq: 2,
        projects: [proj],
        threads: [],
        runtimeSummariesByThread: {},
        updatedAt: "now",
      };
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    await pairIsolated(() => makeSocket());
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ snapshot })));

    await useRemoteServersStore.getState().connectAll();

    expect(statuses).toEqual(["connecting"]);
    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online");
  });

  it("preserves an unchanged remote runtime snapshot identity", async () => {
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient()));
    await pairIsolated(() => makeSocket());
    const before = useRemoteServersStore.getState().runtime.d1!;
    useRemoteServersStore.getState().setClientFactory(
      factoryFor(
        makeClient({
          agentStatuses: async () => ({ windows: [], wsl: [], updatedAt: "later" }),
          snapshot: async () => ({
            snapshotSeq: 2,
            projects: [{ ...proj, location: { ...proj.location } }],
            threads: [],
            runtimeSummariesByThread: {},
            updatedAt: "later",
          }),
        }),
      ),
    );

    await useRemoteServersStore.getState().refreshServer("d1");
    const after = useRemoteServersStore.getState().runtime.d1!;

    expect(after).toBe(before);
    expect(after.projects).toBe(before.projects);
  });

  it("keeps app-store thread row identity across refreshes of an unchanged thread", async () => {
    // Fresh deserialization per snapshot: the source object identity differs
    // every refresh even though the content is equal (WS6 P1-12).
    useRemoteServersStore.getState().setClientFactory(
      factoryFor(
        makeClient({
          snapshot: async () => ({
            snapshotSeq: 2,
            projects: [{ ...proj, location: { ...proj.location } }],
            threads: [{ ...remoteThread }],
            runtimeSummariesByThread: {},
            updatedAt: "later",
          }),
        }),
      ),
    );
    await pairIsolated(() => makeSocket());
    const projectedId = remoteThreadId("d1", "rt-1");
    const before = useAppStore.getState().threads.find((thread) => thread.id === projectedId);
    expect(before).toBeDefined();

    await useRemoteServersStore.getState().refreshServer("d1");
    const after = useAppStore.getState().threads.find((thread) => thread.id === projectedId);

    expect(after).toBe(before);

    // A real content change ships a new row object.
    useRemoteServersStore.getState().setClientFactory(
      factoryFor(
        makeClient({
          snapshot: async () => ({
            snapshotSeq: 3,
            projects: [{ ...proj, location: { ...proj.location } }],
            threads: [{ ...remoteThread, title: "Renamed" }],
            runtimeSummariesByThread: {},
            updatedAt: "later",
          }),
        }),
      ),
    );
    await useRemoteServersStore.getState().refreshServer("d1");
    const renamed = useAppStore.getState().threads.find((thread) => thread.id === projectedId);

    expect(renamed).not.toBe(before);
    expect(renamed?.title).toBe("Renamed");
  });

  // ── Finding #3: pairing during in-flight connectAll ─────────────────
  it("starts the event stream for a server paired during an in-flight connectAll", async () => {
    // Pre-seed one persisted server whose refresh hangs, so connectAll stays
    // in flight while we pair a NEW server.
    const hang = deferred<RemoteShellSnapshot>();
    const socketFactory = vi.fn<RemoteSocketFactory>(() => makeSocket());
    useRemoteServersStore.getState().setSocketFactory(socketFactory);
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d0",
          label: "Existing",
          endpoint: "http://192.168.1.8:38987/",
          accessToken: "tok0",
          scopes: [],
        },
      ],
      runtime: {},
    });
    const existingClient = makeClient({ snapshot: () => hang.promise });
    const newClient = makeClient();
    useRemoteServersStore
      .getState()
      .setClientFactory((endpoint) =>
        endpoint.includes("192.168.1.8") ? existingClient : newClient,
      );

    const connectAllPromise = useRemoteServersStore.getState().connectAll();
    // Pair a new server while connectAll is still awaiting the hung refresh.
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    // The newly paired server got its own event stream immediately (its socket
    // was created by startRemoteServerEventStream from pairServer's closure).
    await vi.waitFor(() => expect(socketFactory).toHaveBeenCalled());

    hang.resolve({
      snapshotSeq: 1,
      projects: [],
      threads: [],
      runtimeSummariesByThread: {},
      updatedAt: "now",
    });
    await connectAllPromise;
  });

  // ── Finding #5: debounced refresh coalesces a burst ─────────────────
  it("coalesces a burst of qualifying events into a single snapshot refresh", async () => {
    useFakeConnectionTimers();
    const socket: RemoteSocketLike = { close: vi.fn<() => void>(), onmessage: null, onclose: null };
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => ({
      snapshotSeq: 2,
      projects: [proj],
      threads: [],
      runtimeSummariesByThread: {},
      updatedAt: "now",
    }));
    const agentStatuses = vi.fn<RemoteDesktopClient["agentStatuses"]>(async () => ({
      windows: [],
      wsl: [],
      updatedAt: "now",
    }));
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ snapshot, agentStatuses })));
    await pairIsolated(() => socket);
    // Fire the debounced scheduler via qualifying events on the open-thread
    // socket; only the debounced scheduler snapshots (not open/pair).
    await useRemoteServersStore.getState().openRemoteThread("d1", "rt-1");
    snapshot.mockClear();
    agentStatuses.mockClear();

    // A burst of qualifying (metadata-changing) events.
    deliverFillersThrough(socket, 10);
    for (let i = 0; i < 5; i++) {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "event",
          seq: 10 + i,
          event: { type: "remote-threads-changed", threadIds: ["rt-1"] },
        }),
      });
    }
    // No immediate GET; the scheduler is debounced.
    expect(snapshot).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(agentStatuses).not.toHaveBeenCalled();

    deliverFillersThrough(socket, 20);
    socket.onmessage?.({
      data: JSON.stringify({
        type: "event",
        seq: 20,
        event: { type: "windows-agent-statuses", statuses: [] },
      }),
    });
    await vi.advanceTimersByTimeAsync(600);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(agentStatuses).toHaveBeenCalledTimes(1);

    socket.onmessage?.({
      data: JSON.stringify({
        type: "event",
        seq: 21,
        event: { type: "agent-status-updated", status: { kind: "claude" } },
      }),
    });
    await vi.advanceTimersByTimeAsync(600);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(agentStatuses).toHaveBeenCalledTimes(2);

    for (const [seq, type] of [
      [22, "remote-projects-changed"],
      [23, "windows-agent-statuses"],
    ]) {
      socket.onmessage?.({
        data: JSON.stringify({ type: "event", seq, event: { type, statuses: [] } }),
      });
    }
    await vi.advanceTimersByTimeAsync(600);
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(agentStatuses).toHaveBeenCalledTimes(3);
  });

  // ── Finding #6: failing openRemoteThread does not reject ────────────
  it("does not reject or mark the server offline when openRemoteThread fails", async () => {
    const threadHistory = vi.fn<RemoteDesktopClient["threadHistory"]>(async () => {
      throw new Error("server offline");
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ threadHistory })));
    useRemoteServersStore.getState().setSocketFactory(() => makeSocket());
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    // Must resolve (not reject) so the caller's `void openRemoteThread(...)`
    // never hits the renderer's global unhandledrejection crash screen. It
    // resolves false: no snapshot was applied, so no reopen should follow.
    await expect(useRemoteServersStore.getState().openRemoteThread("d1", "rt-1")).resolves.toBe(
      false,
    );
    expect(toastDanger).toHaveBeenCalledWith("server offline");
    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online");
    expect(useRemoteServersStore.getState().runtime.d1?.message).toBeUndefined();
    expect(useRemoteServersStore.getState().openThread).toBeNull();
  });

  // ── Selective project sync ──────────────────────────────────────────
  it("mirrors Home chats for a browser client and retains them on refresh without navigating another view", async () => {
    // The web app, PWA, and chat sidebar all run the browser runtime.
    installBrowserClientRuntime({} as PoracodeBridge);
    window.poracode = {} as PoracodeBridge;
    const home: Project = { ...proj, id: HOME_PROJECT_ID, name: "Home", disabled: true };
    const chat: Thread = { ...remoteThread, projectId: HOME_PROJECT_ID, presentationMode: "gui" };
    const view = useAppStore.getState().view;
    useRemoteServersStore.getState().setClientFactory(
      factoryFor(
        makeClient({
          snapshot: async () => ({
            snapshotSeq: 0,
            projects: [home, proj],
            threads: [chat],
            runtimeSummariesByThread: {},
            updatedAt: "now",
          }),
        }),
      ),
    );
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    expect(
      useAppStore
        .getState()
        .projects.filter((project) => project.remoteServerId === "d1")
        .map((project) => project.remoteId),
    ).toEqual([HOME_PROJECT_ID, "p1"]);
    expect(
      useAppStore.getState().threads.find((thread) => thread.remoteId === chat.id)
        ?.presentationMode,
    ).toBe("gui");
    await useRemoteServersStore.getState().refreshServer("d1");
    expect(
      useAppStore.getState().threads.find((thread) => thread.remoteId === chat.id)?.projectId,
    ).toBe(remoteProjectId("d1", HOME_PROJECT_ID));
    expect(useAppStore.getState().view).toBe(view);
  });

  it("mirrors the remote's built-in Home on the desktop app alongside its own Home", async () => {
    installClientRuntime({
      version: PORACODE_CLIENT_RUNTIME_VERSION,
      host: "electron",
      surface: "adaptive",
      transport: "electron-backend-host",
      capabilities: {
        localBackend: true,
        manageRemoteEnvironments: true,
        nativeAppUpdates: true,
        nativeBrowserWebContents: true,
        nativeShell: true,
        nativeSsh: true,
        osNotifications: true,
      },
      procedures: bridge as never,
      native: bridge as never,
    });
    const home: Project = { ...proj, id: HOME_PROJECT_ID, name: "Home" };
    useRemoteServersStore
      .getState()
      .setClientFactory(factoryFor(makeClient({ snapshotProjects: [home, proj] })));

    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });

    const mirrored = useAppStore
      .getState()
      .projects.filter((project) => project.remoteServerId === "d1");
    expect(mirrored.map((project) => project.remoteId)).toEqual([HOME_PROJECT_ID, "p1"]);
    // The full list stays in the runtime snapshot for the settings picker.
    expect(useRemoteServersStore.getState().runtime.d1?.projects).toHaveLength(2);
  });

  it("excludes a project from sync locally, without reaching the server", async () => {
    const snapshot = vi.fn<RemoteDesktopClient["snapshot"]>(async () => ({
      snapshotSeq: 0,
      projects: [proj, proj2],
      threads: [remoteThread],
      runtimeSummariesByThread: {},
      updatedAt: "now",
    }));
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ snapshot })));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    const callsAfterPairing = snapshot.mock.calls.length;
    const provisionalId = remoteThreadId("d1", "rt-provisional");
    useAppStore.getState().createThread({
      threadId: provisionalId,
      projectId: remoteProjectId("d1", "p1"),
      remoteServerId: "d1",
      remoteId: "rt-provisional",
      agentKind: "claude",
      config: { model: "claude-sonnet" },
      prompt: "work remotely",
      worktreeProvisioning: true,
    });

    useRemoteServersStore.getState().setRemoteProjectSynced("d1", "p1", false);

    const remoteIds = () =>
      useAppStore
        .getState()
        .projects.filter((project) => project.remoteServerId === "d1")
        .map((project) => project.remoteId);
    expect(remoteIds()).toEqual(["p2"]);
    // Threads of an unsynced project would be orphans in the sidebar.
    expect(useAppStore.getState().threads.map((thread) => thread.remoteId)).not.toContain("rt-1");
    expect(useAppStore.getState().threads.map((thread) => thread.id)).not.toContain(provisionalId);
    expect(useAppStore.getState().provisioningWorktreeThreadIds[provisionalId]).toBeUndefined();
    // Purely local state — nothing was asked of the server.
    expect(snapshot).toHaveBeenCalledTimes(callsAfterPairing);
    expect(useRemoteServersStore.getState().excludedProjectIds.d1).toEqual(["p1"]);

    // A later refresh must not resurrect it.
    await useRemoteServersStore.getState().refreshServer("d1");
    expect(remoteIds()).toEqual(["p2"]);

    useRemoteServersStore.getState().setRemoteProjectSynced("d1", "p1", true);
    expect(remoteIds()).toEqual(expect.arrayContaining(["p1", "p2"]));
  });

  it("rejects interrupt application failures without disabling the connection", async () => {
    const interruptThread = vi.fn<RemoteDesktopClient["interruptThread"]>(async () => {
      throw new Error("unreachable");
    });
    useRemoteServersStore.getState().setClientFactory(factoryFor(makeClient({ interruptThread })));
    await useRemoteServersStore
      .getState()
      .pairServer({ endpoint: "192.168.1.9:38987", token: "a" });
    seedRemoteThreadOwner();

    await expect(
      invokeRemoteRoute("interruptThread", { threadId: remoteThreadId("d1", "rt-1") }),
    ).rejects.toThrow("unreachable");
    expect(useRemoteServersStore.getState().runtime.d1?.status).toBe("online");
  });

  it("pins the QR-asserted certificate fingerprint at pairing and clears it on removal (Gate 6 item 4.2)", async () => {
    const fingerprint = "a".repeat(64);
    const exchanges: Array<Record<string, unknown>> = [];
    const client = makeClient();
    const originalExchange = client.exchangePairingCredential.bind(client);
    client.exchangePairingCredential = (async (input: never) => {
      exchanges.push(input as Record<string, unknown>);
      return originalExchange(input);
    }) as RemoteDesktopClient["exchangePairingCredential"];
    useRemoteServersStore.getState().setClientFactory(factoryFor(client));

    // The scanned value is a full pairing link whose fragment asserts the
    // server certificate fingerprint the desktop rendered into the QR.
    await useRemoteServersStore.getState().pairServer({
      endpoint: "192.168.1.9:38987",
      token: `https://192.168.1.20:49152/#token=lc_pair_test&fp=sha256%3A${fingerprint}`,
    });

    // The assertion reached the exchange so a mismatch would refuse before the
    // one-time credential is spent.
    expect(exchanges[0]?.certFingerprint).toBe(fingerprint);
    // And it is pinned beside the server record for later verification.
    const pins = JSON.parse(localStorage.getItem("poracode.remoteServerCertPins")!) as Record<
      string,
      string
    >;
    expect(pins.d1).toBe(fingerprint);

    // Removing the server removes its pin — a stale pin can never attach to a
    // future server with the same id.
    useRemoteServersStore.getState().removeServer("d1");
    expect(localStorage.getItem("poracode.remoteServerCertPins")).toBe("{}");
  });
});

describe("host-owned environment removal cascade (C1 R2)", () => {
  const ENVIRONMENT_ID = "11111111-1111-4111-8111-111111111111";
  const PARENT_KEY = "conn-parent";
  const CHILD_KEY = "conn-child";
  const parentRecord = {
    connectionId: PARENT_KEY,
    desktopId: "parent-desktop",
    label: "Parent",
    endpoint: "http://127.0.0.1:49153/",
    accessToken: "parent-access",
    scopes: ["session:read"],
    transport: { kind: "direct" },
  } as unknown as RemoteServerRecord;
  const childRecord = {
    connectionId: CHILD_KEY,
    desktopId: "child-desktop",
    label: "Child",
    endpoint: `http://127.0.0.1:49153/api/environments/${ENVIRONMENT_ID}/proxy/`,
    accessToken: "child-access",
    scopes: ["session:read"],
    transport: {
      kind: "environment",
      parentConnectionId: PARENT_KEY,
      environmentId: ENVIRONMENT_ID,
      childDesktopId: "child-desktop",
    },
  } as unknown as RemoteServerRecord;

  beforeEach(() => {
    __resetRemoteServersStoreForTest();
    useRemoteServersStore.setState({
      servers: [parentRecord, childRecord],
      homeThreadWorkspaceIds: {},
    });
  });

  afterEach(() => {
    __resetRemoteServersStoreForTest();
  });

  it("refuses to cascade a parent with dependents without explicit confirmation", () => {
    expect(() => useRemoteServersStore.getState().removeServer(PARENT_KEY)).toThrow(
      EnvironmentCascadeConfirmationRequiredError,
    );
    expect(useRemoteServersStore.getState().servers).toHaveLength(2);
  });

  it("cascades local records and child grants only, never the host environment", () => {
    rememberRefreshToken(PARENT_KEY, "parent-refresh");
    rememberRefreshTokenForSubject(
      environmentChildGrantSubject(childRecord.transport as RemoteEnvironmentTransport)!,
      "child-refresh",
    );
    useRemoteServersStore.getState().removeServer(PARENT_KEY, { cascadeEnvironments: true });
    expect(useRemoteServersStore.getState().servers).toHaveLength(0);
    expect(
      __peekRefreshTokenForTest(
        environmentChildGrantSubject(childRecord.transport as RemoteEnvironmentTransport)!,
      ),
    ).toBeUndefined();
    expect(__peekRefreshTokenForTest(PARENT_KEY)).toBeUndefined();
  });

  it("purges only the forgotten connections' Home thread filings", () => {
    const parentThread = remoteThreadId(PARENT_KEY, "home-1");
    const childThread = remoteThreadId(CHILD_KEY, "home-2");
    // Same renderer prefix pattern but a different connection identity.
    const otherThread = remoteThreadId(`${PARENT_KEY}-other`, "home-1");
    useRemoteServersStore.setState({
      homeThreadWorkspaceIds: {
        [parentThread]: "client-work",
        [childThread]: null,
        [otherThread]: "client-side",
      },
    });

    useRemoteServersStore.getState().removeServer(PARENT_KEY, { cascadeEnvironments: true });

    expect(useRemoteServersStore.getState().homeThreadWorkspaceIds).toEqual({
      [otherThread]: "client-side",
    });
  });

  it("removing an environment never deletes the parent record or grant", () => {
    rememberRefreshToken(PARENT_KEY, "parent-refresh");
    rememberRefreshTokenForSubject(
      environmentChildGrantSubject(childRecord.transport as RemoteEnvironmentTransport)!,
      "child-refresh",
    );
    useRemoteServersStore.getState().removeServer(CHILD_KEY);
    expect(useRemoteServersStore.getState().servers.map((s) => s.connectionId)).toEqual([
      PARENT_KEY,
    ]);
    expect(__peekRefreshTokenForTest(PARENT_KEY)).toBe("parent-refresh");
    expect(
      __peekRefreshTokenForTest(
        environmentChildGrantSubject(childRecord.transport as RemoteEnvironmentTransport)!,
      ),
    ).toBeUndefined();
  });

  it("renames an environment record by its connection key (C1 F8)", () => {
    useRemoteServersStore.getState().renameServer(CHILD_KEY, "Build box");
    const renamed = useRemoteServersStore
      .getState()
      .servers.find((server) => server.connectionId === CHILD_KEY);
    expect(renamed?.label).toBe("Build box");
    expect(renamed?.remoteLabel).toBe("Child");
    // The direct/ssh record keyed by its own connection is untouched.
    expect(
      useRemoteServersStore.getState().servers.find((s) => s.connectionId === PARENT_KEY)?.label,
    ).toBe("Parent");
  });

  it("restores an environment reconnect under its own connection key without clobbering the same child's direct row (C1 F3)", async () => {
    const directChild = {
      connectionId: "child-desktop",
      desktopId: "child-desktop",
      label: "Direct child",
      endpoint: "http://127.0.0.1:49153/",
      accessToken: "direct-access",
      scopes: ["session:read"],
      transport: { kind: "direct" },
    } as unknown as RemoteServerRecord;
    useRemoteServersStore.setState({
      servers: [parentRecord, directChild, childRecord],
      runtime: {
        "child-desktop": { status: "online", projects: [], threads: [] },
      },
    });
    void useRemoteServersStore
      .getState()
      .reconnectServer(CHILD_KEY)
      .catch(() => undefined);
    // The environment's connecting row is keyed by the connection key; the
    // direct pairing of the same child host keeps its own online row.
    expect(useRemoteServersStore.getState().runtime[CHILD_KEY]?.status).toBe("connecting");
    expect(useRemoteServersStore.getState().runtime["child-desktop"]?.status).toBe("online");
  });
});
