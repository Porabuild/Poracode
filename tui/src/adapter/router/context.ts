import type {
  OpenCodeEvent,
  PermissionReply,
  SessionInfo,
  SessionInboxUser,
} from "@opencode/client";
import type {
  AgentStatus,
  GoalItemPayload,
  PendingSteerState,
  ProjectLocation,
  RequestPayload,
  Thread,
  ThreadStatus,
  canonicalRequestTypeSchema,
} from "@/shared/contracts";
import type { RemoteDesktopClient, RemoteBoundedReadsProof } from "@/shared/remote/client";
import type { RemoteAgentStatuses, RemoteProject } from "@/shared/remote";
import type { PersistedCompletedTurn, PersistedRuntimeItem } from "@/shared/ipc/schemas";
import type { PermissionOption } from "../permissions";
import type { TuiBootstrap } from "../../bootstrap";
import type { EventStreamHub, ThreadEventContext } from "../events";
import type { formInfoForRequest } from "../forms";
import type { z } from "zod";
import type { CrewMemberSelection, SavedCrew, ThreadCrewBinding } from "@/shared/crew";
import type { CrewResult, CrewSaveResult, CrewState } from "./crewFacade";
import type { CrewModelChoice, CrewPick } from "./crews";
import type { LaunchRepositoryChoice, RepositoryStatus } from "./repositories";

export type ThreadContinuation = { cursor: string; after: RemoteBoundedReadsProof };

export interface RouterInput {
  bootstrap: TuiBootstrap;
  /** Test seams for the cold-start status poll (ms). */
  statusPollIntervalMs?: number;
  statusPollDeadlineMs?: number;
  client: RemoteDesktopClient;
  events: EventStreamHub;
  setThreadInterests: (ids: readonly string[]) => void | Promise<void>;
  watchTerminal?: (id: string, onOutput: (data: string) => void) => void;
  unwatchTerminal?: (id: string) => void;
  translate: (event: unknown) => OpenCodeEvent[];
  recordPermissionRequest: (threadId: string, requestId: string) => void;
  forgetPermissionRequest: (threadId: string, requestId: string) => void;
  recordPermissionReply: (threadId: string, requestId: string, reply: PermissionReply) => void;
  recordFormRequest: (threadId: string, requestId: string) => string;
  forgetFormRequest: (threadId: string, requestId: string) => void;
  resetThread: (threadId: string) => void;
  resetRuntime: () => void;
  hasActiveRun: (sessionID: string) => boolean;
  beginHistory: ReturnType<typeof import("../events").createEventTranslator>["beginHistory"];
  resumeTurn: ReturnType<typeof import("../events").createEventTranslator>["resumeTurn"];
  registerThreadContext: (threadId: string, context: ThreadEventContext) => void;
  /** `--repo`: the host makes a folder for every new thread of this project. */
  launchRepositories?: LaunchRepositoryChoice;
}

export type InboxEntry = {
  steer: PendingSteerState | null;
  queue: PendingSteerState[];
  paused: boolean;
  seeded: boolean;
};

export type PendingRequest = {
  requestId: string;
  threadId: string;
  requestType: z.infer<typeof canonicalRequestTypeSchema>;
  payload: RequestPayload;
  options: PermissionOption[];
  elicitation?: boolean;
};

export type SessionRecord = {
  threadId: string;
  projectId: string;
  agentID?: string;
  providerID?: string;
  model?: string;
  runtimeVariant?: string | undefined;
  effort?: string;
  fast?: boolean;
  thinking?: boolean;
  /** Per-thread workflow mode; never written to the saved last-model choice. */
  workflows?: boolean;
  contextSize?: string;
  approvalPolicy?: string;
  sandboxMode?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  createdAt?: number;
  remoteStarted?: boolean;
  crew?: ThreadCrewBinding | null;
};

/**
 * One shared mutable context for every router subsystem. Modules destructure
 * the state containers (assigned first, so always present) and call helpers
 * through `ctx.` — call-time lookup keeps construction order from mattering.
 */
export interface RouterContext {
  input: RouterInput;
  debug: boolean;
  wslLocation: boolean;

  sessions: Map<string, SessionRecord>;
  states: Map<string, ThreadStatus>;
  pendingReverts: Map<string, { messageID: string; checkpointItemId: string }>;
  pending: Map<string, PendingRequest>;
  inbox: Map<string, InboxEntry>;
  goals: Map<string, GoalItemPayload>;
  goalListeners: Set<(rawThreadId: string) => void>;
  createdWorktrees: Map<string, string>;
  pendingSwitches: Map<string, { providerID: string; modelID: string }>;
  threadMentionTools: Map<string, boolean>;
  capturedCheckpoints: Map<string, Set<string>>;
  finalizedAnchors: Set<string>;
  uncapturableAnchors: Set<string>;
  reconciling: Set<string>;
  pendingShellExits: Map<string, (code?: number) => void>;
  pendingShellTimeouts: Set<string>;
  shellStash: Map<string, import("@opencode/client").SessionMessageShell[]>;
  sessionMcpPending: Map<string, Map<string, boolean>>;
  backgroundTasks: Map<string, Record<string, unknown>[]>;
  subagentSubscriptions: Set<string>;
  threadCache: Map<string, Thread>;

  // Mutable scalars shared across modules — assigned through ctx.
  historyContinuation:
    | { threadId: string; cursor: string; turns: readonly PersistedCompletedTurn[] }
    | undefined;
  currentSession: string | undefined;
  project: RemoteProject | undefined;
  statuses: RemoteAgentStatuses | undefined;
  statusesRevision: number;
  statusesSettled: boolean;
  statusPollAbort: AbortController | undefined;
  defaultModel:
    | { providerID: string; model: string; runtimeVariant?: string | undefined }
    | undefined;
  activeProviderID: string | undefined;

  // threads.ts
  cachedThreadById: (rawId: string) => Promise<Thread | undefined>;
  listThreadItems: (rawThreadId: string) => Promise<PersistedRuntimeItem[]>;
  listThreads: () => Promise<Thread[]>;
  projectLocation: (value: RemoteProject) => ProjectLocation;
  directoryOf: (value: ProjectLocation) => string;
  toSession: (value: Thread, currentProject: RemoteProject) => SessionInfo;
  isSubAgentItem: (item: PersistedRuntimeItem) => boolean;
  presentationOf: (value: Thread, statusList: AgentStatus[]) => "gui" | "terminal" | undefined;
  isGuiThread: (value: Thread, statusList: AgentStatus[]) => boolean;
  guiThreads: () => Promise<Thread[]>;
  statusListNow: () => Promise<AgentStatus[]>;
  isHiddenThread: (rawId: string) => Promise<boolean>;
  visibleThread: (rawId: string) => Promise<Thread | undefined>;
  isLiveSubSession: (session: string) => Promise<boolean>;
  toSubSession: (
    parent: Thread,
    item: PersistedRuntimeItem,
    currentProject: RemoteProject,
  ) => SessionInfo;
  collectThreads: (page: { threads: Thread[] }) => void;
  threadListPage: (continuation?: ThreadContinuation) => Promise<{
    threads: Thread[];
    next?: ThreadContinuation;
    hasMore: boolean;
  }>;
  walkThreadPages: (visit: (threads: Thread[]) => boolean) => Promise<boolean>;
  findThreadsById: (
    ids: Iterable<string>,
    stopWhen?: (thread: Thread) => boolean,
  ) => Promise<{ matches: Map<string, Thread>; exhausted: boolean }>;
  findThreadById: (rawId: string) => Promise<Thread | undefined>;
  readThread: (rawId: string) => Promise<Thread | undefined>;
  resolveSessionThread: (session: string) => Promise<{
    remoteThread?: Thread;
    parent?: Thread;
    itemId?: string;
  }>;
  encodeThreadCursor: (next: ThreadContinuation) => string;
  decodeThreadCursor: (value: string | null) => ThreadContinuation | undefined;

  // catalog.ts
  resolveProject: () => Promise<RemoteProject>;
  agentStatuses: (location?: ProjectLocation) => Promise<AgentStatus[]>;
  hasGuiAuthentication: (status: AgentStatus) => boolean;
  resolveDefaultModel: (
    location?: ProjectLocation,
  ) => Promise<{ providerID: string; model: string } | undefined>;
  resolveDefaultSelection: (
    location?: ProjectLocation,
  ) => Promise<{ providerID: string; model: string; variant?: string } | undefined>;
  applyStatusesSnapshot: (fetched: RemoteAgentStatuses) => boolean;
  disposeStatusPolling: () => void;
  requestLocation: (url: URL) => { directory: string };
  persistLastModel: (patch: Record<string, unknown>) => Promise<void>;
  emptyStatuses: () => RemoteAgentStatuses;
  emitProviderRefresh: () => void;
  statusSignature: (list: AgentStatus[]) => string;
  handleAgentStatusEvent: (value: Record<string, unknown>) => boolean;

  // projects.ts
  launchProject: () => Promise<RemoteProject>;
  projectInventory: (refresh?: boolean) => Promise<Map<string, RemoteProject>>;
  projectById: (id: string) => Promise<RemoteProject | undefined>;
  threadProjects: () => Promise<(value: Thread) => RemoteProject>;
  projectOfThread: (value: Thread) => Promise<RemoteProject>;
  projectForSession: (session: string) => Promise<RemoteProject>;
  projectForDirectory: (directory: string) => Promise<RemoteProject>;
  runInRequestScope: <T>(url: URL, run: () => Promise<T>) => Promise<T>;
  runInSessionScope: <T>(session: string, run: () => Promise<T>) => Promise<T>;

  // repositories.ts
  threadRepositories: (session: string) => Promise<RepositoryStatus[] | undefined>;

  // checkpoints.ts
  captureFileCheckpoint: (
    rawThreadId: string,
    checkpointItemId: string | undefined,
    projectLocation: unknown,
  ) => Promise<void>;
  reconcileCheckpoints: (
    rawThreadId: string,
    turns?: readonly PersistedCompletedTurn[],
  ) => Promise<number>;
  scheduleCheckpointReconcile: (rawThreadId: string) => void;

  // shells.ts
  shellIdFor: (rawThreadId: string, taskId: string) => string;
  parseShellId: (id: string) => { rawThreadId: string; taskId: string } | undefined;
  taskFor: (id: string) => { task: Record<string, unknown>; rawThreadId: string } | undefined;
  shellInfoFor: (
    rawThreadId: string,
    task: Record<string, unknown>,
    cwd: string,
  ) => Record<string, unknown>;
  applyBackgroundTasks: (
    rawThreadId: string,
    tasks: Record<string, unknown>[],
    cwd: string,
  ) => void;

  // subagents.ts
  subagentKey: (rawThreadId: string, taskItemId: string) => string;
  subscribeSubagent: (rawThreadId: string, taskItemId: string) => void;
  unsubscribeSubagent: (rawThreadId: string, taskItemId: string) => void;
  disposeSubagentSubscriptions: () => void;

  // titles.ts
  followUpDelivery: () => Promise<"steer" | "queue">;
  hostOwnsTitles: () => Promise<boolean>;
  remoteSettings: () => Promise<Record<string, unknown>>;
  titleGenChoice: (
    thread: Thread,
    location: ProjectLocation,
  ) => Promise<{ error: string } | { agentKind: string; selection: unknown }>;
  generateTitle: (thread: Thread, prompt: string, currentProject: RemoteProject) => Promise<string>;
  firstPromptText: (rawThreadId: string) => Promise<string>;
  renameThreadTo: (rawThreadId: string, title: string) => Promise<void>;
  autoTitle: (rawThreadId: string, prompt: string, currentProject: RemoteProject) => void;

  // goals.ts
  goalLine: (session: string) => string | undefined;

  // goals.ts
  recordGoal: (rawThreadId: string, payload: unknown) => void;
  seedBackgroundTasks: (rawThreadId: string) => Promise<void>;
  seedGoal: (rawThreadId: string) => Promise<void>;
  goalState: (session: string) => Promise<
    | {
        objective: string;
        status: string;
        availableActions: string[];
        tokensUsed?: number;
        tokenBudget?: number;
        timeUsedSeconds?: number;
        lastReason?: string;
      }
    | undefined
  >;
  controlGoal: (
    session: string,
    control: { action: "pause" | "resume" | "clear" | "edit"; objective?: string },
  ) => Promise<{ error: string } | { ok: true }>;
  subscribeGoal: (listener: (rawThreadId: string) => void) => () => void;
  goalSupported: (session: string) => Promise<boolean>;

  // requests.ts
  pendingRequestKey: (rawThreadId: string, requestId: string) => string;
  rememberPendingRequest: (
    rawThreadId: string,
    requestId: string,
    requestType: unknown,
    payload: unknown,
  ) => PendingRequest | undefined;
  pendingRequestsForSession: (session: string) => Promise<PendingRequest[]>;
  pendingFormRequest: (session: string, rawFormID: string) => Promise<PendingRequest | undefined>;
  formFromPending: (request: PendingRequest) => ReturnType<typeof formInfoForRequest>;

  // prompt.ts
  sendPrompt: (
    session: string,
    body: Record<string, unknown>,
  ) => Promise<Response | { status: number; error: { code: string; message: string } }>;

  // facade.ts — session options shape consumed by the plugin layer
  sessionOptions: (
    session: string,
    remoteThread?: Thread | null,
  ) => Promise<{
    approvalPolicies: readonly { id: string; label: string }[];
    sandboxModes: readonly { id: string; label: string }[];
    fast: { offered: boolean; disabledReason: string | undefined };
    thinking: { offered: boolean };
    workflows: { offered: boolean; label: string };
    contextSizes: readonly { id: string; label: string }[];
    defaults: { approvalPolicy: string | undefined; sandboxMode: string | undefined };
  }>;
  setSessionOptions: (
    session: string,
    choice: {
      approvalPolicy?: string;
      sandboxMode?: string;
      fast?: boolean;
      thinking?: boolean;
      workflows?: boolean;
      contextSize?: string;
    },
  ) => Promise<{ error: string; status: number } | { ok: true }>;
  takeDraftApproval: (providerID: string, runtimeVariant?: string) => string | undefined;
  draftWorktreeStartPoint: (projectId: string) => string | undefined;
  setDraftWorktree: (projectId: string, startPoint?: string) => void;
  composerState: (session: string) => Promise<{
    approval?: {
      current: string;
      label: string;
      options: readonly { id: string; label: string }[];
    };
    fast?: { on: boolean; disabledReason?: string };
    thinking?: { on: boolean };
    workflows?: { on: boolean; label: string };
    context?: {
      current?: string;
      label?: string;
      options: readonly { id: string; label: string }[];
    };
  }>;
  gitChanges: (
    session: string,
  ) => Promise<{ insertions: number; deletions: number; worktree?: string } | undefined>;
  exportSession: (
    session: string,
    remoteThread?: Thread,
  ) => Promise<{ info: SessionInfo; messages: unknown[] }>;

  // remoteEvents.ts
  publishTranslated: (event: OpenCodeEvent) => void;
  handleRemoteEvent: (event: unknown) => void;

  // crewFacade.ts
  crewChoices: () => Promise<{
    statuses: AgentStatus[];
    helperChoices: CrewModelChoice[];
    leadChoices: CrewModelChoice[];
  }>;
  savedCrews: (statuses?: readonly AgentStatus[]) => Promise<SavedCrew[]>;
  crewCatalog: () => Promise<{ id: string; name: string }[]>;
  sessionLead: (session: string) => CrewMemberSelection | undefined;
  sessionCrew: (session: string) => ThreadCrewBinding | undefined;
  crewSessionModel: (session: string) => { providerID: string; id: string } | undefined;
  applyCrewPick: (session: string, pick: CrewPick) => void;
  crewState: (session: string) => Promise<CrewState>;
  updateCrew: (session: string, binding: ThreadCrewBinding | null) => Promise<CrewResult>;
  startNewCrew: (session: string) => Promise<CrewResult>;
  setCrewLead: (session: string, lead: CrewMemberSelection) => Promise<CrewResult>;
  saveCrew: (
    session: string,
    input: { readonly mode: "update" } | { readonly mode: "new"; readonly name: string },
  ) => Promise<CrewSaveResult>;
  crewLine: (session: string) => string | undefined;
  crewSidebar: (
    session: string,
  ) => { title: string; members: { label: string; detail: string }[] } | undefined;
  subscribeCrew: (listener: () => void) => () => void;
  notifyCrew: () => void;

  // facade.ts
  offeredProviders: () => Promise<{ id: string; label: string; model: string | undefined }[]>;
  threadFlags: (session: string) => Promise<{ starred: boolean; done: boolean } | undefined>;
  setStarred: (
    session: string,
    starred: boolean,
  ) => Promise<{ starred: boolean; done: boolean } | undefined>;
  setDone: (
    session: string,
    done: boolean,
  ) => Promise<{ starred: boolean; done: boolean } | undefined>;
  resumeQueue: (session: string) => Promise<{ resumed: boolean }>;
  sessionActions: (sessionID: string) => Promise<{ id: string }[]>;
  invokeSessionAction: (sessionID: string, actionId: string) => Promise<unknown>;
  pickerThreads: (archived: boolean, directory?: string) => Promise<Thread[]>;
  providerUsage: () => Promise<
    Awaited<ReturnType<NonNullable<RemoteDesktopClient["providerUsage"]>>> | undefined
  >;
  startSideChat: (sessionID: string, question: string) => Promise<string>;
  loginCandidates: () => Promise<{ kind: string; label: string; wslDistro?: string }[]>;

  // revert.ts
  emitRevertEvent: (
    type: "session.revert.staged" | "session.revert.cleared" | "session.revert.committed",
    sessionID: string,
    extra: Record<string, unknown>,
  ) => void;
  commitPendingRevert: (
    sessionID: string,
  ) => Promise<{ status: number; error: { code: string; message: string } } | undefined>;

  // inbox.ts
  inboxEntry: (rawThreadId: string) => InboxEntry;
  inboxUserItem: (
    rawThreadId: string,
    value: PendingSteerState,
    delivery: "steer" | "queue",
  ) => SessionInboxUser;
  emitInboxEvent: (
    rawThreadId: string,
    type: "session.inbox.enqueued" | "session.inbox.cancelled",
    value: PendingSteerState,
    delivery: "steer" | "queue",
  ) => void;
  dropInboxItem: (
    rawThreadId: string,
    value: PendingSteerState,
    delivery: "steer" | "queue",
  ) => void;
  updateInboxSteer: (rawThreadId: string, value: unknown) => void;
  updateInboxQueue: (rawThreadId: string, value: unknown) => void;
  seedInbox: (rawThreadId: string) => Promise<void>;
}

/** Arguments handed to each route-group handler in handleRequest's chain. */
export type RouteArgs = {
  ctx: RouterContext;
  request: Request;
  url: URL;
  method: string;
  path: string;
  readBody: () => Promise<Record<string, unknown>>;
  inputSummary: () => unknown;
};
