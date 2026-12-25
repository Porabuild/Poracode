import type { SupervisorProcedureName } from "../ipc";
import type { RemoteAccessScope } from "./protocol";

export type RemoteProcedureOwner =
  | "none"
  | "projectLocation"
  | "worktreeLocation"
  | "location"
  | "parentLocation"
  | "runtime"
  | "optionalProjectLocation"
  | "skillLocations"
  | "thread"
  | "project"
  | "terminal"
  /**
   * Desktop-scoped: the call addresses the host this runtime is attached to
   * (the managed desktop's loopback host, the standalone-attach desktop, or
   * the browser's paired host) rather than a payload-carried project/thread
   * owner. The host resolves its own desktop id (V6 B.2).
   */
  | "desktop";

interface RemoteProcedureSpec {
  readonly scope: RemoteAccessScope;
  readonly owner: RemoteProcedureOwner;
  readonly timeout?: "long";
  /** Client-local delivery intent, excluded from published authorization/routing metadata.
   * The operation can produce an external effect; transport failure may leave its outcome unknown. */
  readonly mutation?: boolean;
  /** Client-local replay permission for queries sent through the POST passthrough. */
  readonly retryableRead?: boolean;
}

function readScope<const Owner extends RemoteProcedureOwner>(owner: Owner) {
  return { scope: "session:read" as const, owner };
}

function read<const Owner extends RemoteProcedureOwner>(owner: Owner) {
  return retryableRead(readScope(owner));
}

function retryableRead<const Spec extends RemoteProcedureSpec>(spec: Spec) {
  return { ...spec, retryableRead: true as const };
}

function operate<const Owner extends RemoteProcedureOwner>(owner: Owner) {
  return { scope: "session:operate" as const, owner };
}

function manageProjects<const Owner extends RemoteProcedureOwner>(owner: Owner) {
  return { scope: "projects:manage" as const, owner };
}

function longRunning<const Spec extends RemoteProcedureSpec>(spec: Spec) {
  return { ...spec, timeout: "long" as const };
}

function mutating<const Spec extends RemoteProcedureSpec>(spec: Spec) {
  return { ...spec, mutation: true as const };
}

/**
 * Supervisor procedures exposed through the generic remote passthrough. The
 * scope is enforced by the remote server; the owner tells reused renderer
 * controls which desktop must execute the operation.
 */
export const REMOTE_PROCEDURE_SPECS = {
  hexVoice: mutating(operate("desktop")),
  // Host-owned usage: collection and credentials stay on the addressed host.
  getProviderUsage: read("desktop"),
  // Additive host-owned Windows shell inventory for remote Terminal settings.
  getAvailableWindowsShells: read("desktop"),
  refreshProviderUsage: operate("desktop"),
  resolveLinkMetadata: read("desktop"),
  // Host CLI transcripts: paths and first prompts, so project-management scope.
  listImportableSessions: retryableRead(manageProjects("desktop")),
  // Host agent management: version probes, config defaults, native MCP and hook
  // status reads stay read-scoped, while mutations (installs, updates, native
  // plugins, credentials, model providers, CLI MCP/hook writes) require operate.
  // Additive names: older hosts reject unknown procedures without local fallback.
  getLatestAgentVersion: read("desktop"),
  resolveAgentAccount: read("desktop"),
  getAgentConfigDefaults: read("desktop"),
  getNativeMcpSetup: read("desktop"),
  applyNativeMcpSetup: mutating(operate("desktop")),
  reloadAgentMcpServers: mutating(operate("desktop")),
  getAgentHookPluginStatuses: read("desktop"),
  installAgentHookPlugin: mutating(operate("desktop")),
  uninstallAgentHookPlugin: mutating(operate("desktop")),
  manageAgentPlugins: mutating(longRunning(operate("desktop"))),
  manageAgentCredentials: mutating(operate("desktop")),
  manageModelProviders: mutating(operate("desktop")),
  // Additive: older hosts reject this name; clients report the failure without a local fallback.
  refreshAgentStatuses: mutating(longRunning(operate("desktop"))),
  listAcpRegistry: mutating(longRunning(operate("desktop"))),
  installAcpRegistryAgent: mutating(longRunning(operate("desktop"))),
  removeAcpRegistryAgent: mutating(longRunning(operate("desktop"))),
  updateAgentBinary: mutating(longRunning(operate("desktop"))),
  updateAcpRegistryAgent: mutating(longRunning(operate("desktop"))),
  setAcpRegistryAgentAuth: mutating(operate("desktop")),
  authenticateAcpAgent: mutating(longRunning(operate("desktop"))),
  logoutAcpAgent: mutating(operate("desktop")),

  listThreadSessionActions: read("thread"),
  invokeThreadSessionAction: mutating(operate("thread")),
  // Thread checkpoints / rollback
  rollbackThreadConversation: operate("thread"),
  queueThreadFollowUp: operate("thread"),
  removeQueuedThreadFollowUp: operate("thread"),
  reorderQueuedThreadFollowUp: operate("thread"),
  editQueuedThreadFollowUp: operate("thread"),
  steerQueuedThreadFollowUp: operate("thread"),
  pauseThreadFollowUps: operate("thread"),
  resumeThreadFollowUps: operate("thread"),
  getThreadFollowUpQueue: read("thread"),
  createFileCheckpoint: operate("thread"),
  finalizeFileCheckpoint: operate("thread"),
  listFileCheckpoints: read("thread"),
  restoreFileCheckpoint: operate("thread"),
  subagentSubscribe: readScope("thread"),
  subagentUnsubscribe: readScope("thread"),
  stageThreadInput: operate("thread"),
  workflowGetRun: read("location"),
  workflowAgentChat: read("location"),

  // Skills and MCP
  controlMcpApp: mutating(operate("thread")),
  scanSkills: read("optionalProjectLocation"),
  listSkillMarketplace: read("desktop"),
  setSkillEnabled: operate("optionalProjectLocation"),
  deleteSkill: operate("optionalProjectLocation"),
  importSkills: operate("skillLocations"),
  installMarketplaceSkill: operate("optionalProjectLocation"),
  // Plugin packages live on the addressed host. Reads stay scoped to a
  // registered project when one is supplied; catalog and account operations
  // change that host's packages and credentials, so they require operate.
  // Catalog refreshes and installs clone remote Git repositories, so they use
  // the long request timeout.
  listPlugins: read("optionalProjectLocation"),
  refreshPlugins: readScope("optionalProjectLocation"),
  pluginCatalog: mutating(longRunning(operate("desktop"))),
  pluginAccounts: mutating(operate("desktop")),
  discoverExternalMcpServers: read("optionalProjectLocation"),
  probeMcpServer: operate("optionalProjectLocation"),
  getMcpOauthStatus: read("optionalProjectLocation"),
  beginMcpServerOauth: operate("optionalProjectLocation"),
  waitMcpServerOauth: longRunning(operate("optionalProjectLocation")),
  clearMcpServerOauth: operate("optionalProjectLocation"),

  // Project files
  searchProjectFiles: read("projectLocation"),
  listProjectTree: read("projectLocation"),
  browseHostDirectory: retryableRead(manageProjects("none")),
  searchProjectTree: read("projectLocation"),
  readProjectFile: read("projectLocation"),
  // Arbitrary absolute paths can reach host credentials and app data, so they
  // require project-management scope rather than the basic session read scope.
  readAbsoluteFile: retryableRead(manageProjects("projectLocation")),
  readExternalFile: retryableRead(manageProjects("projectLocation")),
  writeProjectFile: operate("projectLocation"),
  writeExternalFile: manageProjects("projectLocation"),
  createProjectEntry: operate("projectLocation"),
  renameProjectEntry: operate("projectLocation"),
  moveProjectEntry: operate("projectLocation"),
  deleteProjectEntry: operate("projectLocation"),
  detectSetupScript: read("projectLocation"),

  // Git and GitHub reads
  getGitStatus: read("projectLocation"),
  getGitDiff: read("projectLocation"),
  getGitDiffBatch: read("projectLocation"),
  getGitFileContent: read("projectLocation"),
  gitListBranches: read("projectLocation"),
  gitListWorktrees: read("projectLocation"),
  gitProjectSnapshot: read("projectLocation"),
  gitWorktreeStatusBatch: read("projectLocation"),
  gitGetWorktreeSourceBranch: read("projectLocation"),
  gitWorktreeSourceBranchBatch: read("projectLocation"),
  gitGetWorktreeOwner: read("projectLocation"),
  ghCheckAvailable: read("projectLocation"),
  ghGetPrForBranch: read("projectLocation"),
  ghPollPullRequests: read("projectLocation"),
  ghListPrs: read("projectLocation"),
  forgeGetRepository: read("projectLocation"),
  forgeGetPrViewedFiles: read("projectLocation"),
  forgeGetPrReviewGuide: read("projectLocation"),
  forgeWritePrReviewGuide: mutating(operate("projectLocation")),
  forgeSetPrFileViewed: mutating(operate("projectLocation")),
  forgeEditPrComment: mutating(operate("projectLocation")),
  forgeGetPrForBranch: read("projectLocation"),
  forgeListPrs: read("projectLocation"),
  forgeListPullRequests: read("projectLocation"),
  forgeGetPrChecks: read("projectLocation"),
  forgeGetPrFiles: read("projectLocation"),
  forgeGetPrDiff: read("projectLocation"),
  forgeGetPrDetails: read("projectLocation"),
  forgeGetPrReviewComments: read("projectLocation"),
  forgeListPullRequestsInState: read("projectLocation"),
  forgeListPrLabelCandidates: read("projectLocation"),
  forgeListPrReviewerCandidates: read("projectLocation"),
  forgeGetPrCommitDiff: read("projectLocation"),
  ghListPullRequests: read("projectLocation"),
  ghGetPrChecks: read("projectLocation"),
  ghGetPrFiles: read("projectLocation"),
  ghGetPrDiff: read("projectLocation"),
  ghGetPrDetails: read("projectLocation"),
  ghGetPrReviewComments: read("projectLocation"),
  ghListAccounts: read("runtime"),
  ghListRepos: read("runtime"),
  ghListWorkflows: read("projectLocation"),
  ghListWorkflowRuns: read("projectLocation"),
  ghGetWorkflowRun: read("projectLocation"),
  ghGetWorkflowDefinition: read("projectLocation"),

  // Working-tree + index mutations
  gitStage: operate("projectLocation"),
  gitUnstage: operate("projectLocation"),
  gitRevert: operate("projectLocation"),
  gitStageAll: operate("projectLocation"),
  gitUnstageAll: operate("projectLocation"),
  gitRevertAll: operate("projectLocation"),
  gitCommit: longRunning(operate("projectLocation")),
  gitInit: operate("projectLocation"),
  gitAddRemote: operate("projectLocation"),
  generateCommitMessage: longRunning(operate("projectLocation")),
  generateTitle: longRunning(operate("projectLocation")),
  generatePrSummary: longRunning(operate("projectLocation")),

  // Sync / branches / worktrees
  gitFetch: longRunning(operate("projectLocation")),
  gitPull: longRunning(operate("projectLocation")),
  gitPullRebase: longRunning(operate("projectLocation")),
  gitPush: longRunning(operate("projectLocation")),
  gitSync: longRunning(operate("projectLocation")),
  gitSyncRebase: longRunning(operate("projectLocation")),
  gitSwitchBranch: operate("projectLocation"),
  gitDeleteBranch: operate("projectLocation"),
  // The timeout is client-side guidance only; the request and result remain
  // compatible with hosts and clients predating this metadata.
  gitAddWorktree: mutating(longRunning(operate("projectLocation"))),
  gitRemoveWorktree: operate("projectLocation"),
  gitPruneWorktrees: operate("projectLocation"),
  gitMergeToSource: longRunning(operate("projectLocation")),
  gitPullFromSource: longRunning(operate("worktreeLocation")),
  gitAbortMerge: operate("worktreeLocation"),
  gitFinishMerge: longRunning(operate("worktreeLocation")),

  // Pull-request mutations
  ghCreatePr: longRunning(operate("projectLocation")),
  forgeCreatePr: mutating(longRunning(operate("projectLocation"))),
  forgeMergePr: mutating(longRunning(operate("projectLocation"))),
  forgeMergePrAtHead: mutating(longRunning(operate("projectLocation"))),
  forgeClosePr: mutating(operate("projectLocation")),
  forgeReopenPr: mutating(operate("projectLocation")),
  forgeMarkPrReady: mutating(operate("projectLocation")),
  forgeSubmitPrReview: mutating(longRunning(operate("projectLocation"))),
  forgeUpdatePrBranch: mutating(longRunning(operate("projectLocation"))),
  forgePostPrComment: mutating(operate("projectLocation")),
  forgeEditPr: mutating(operate("projectLocation")),
  forgeSetPrLabels: mutating(operate("projectLocation")),
  forgeRequestPrReviewers: mutating(operate("projectLocation")),
  forgeConvertPrToDraft: mutating(operate("projectLocation")),
  forgeSetPrReaction: mutating(operate("projectLocation")),
  forgeSubmitPrReviewDraft: mutating(longRunning(operate("projectLocation"))),
  forgeEnqueuePr: mutating(operate("projectLocation")),
  forgeDequeuePr: mutating(operate("projectLocation")),
  forgeGetPrStack: read("projectLocation"),
  forgeLinkPrStack: mutating(operate("projectLocation")),
  forgeRestackPr: mutating(longRunning(operate("projectLocation"))),
  forgeMergePrStack: mutating(longRunning(operate("projectLocation"))),
  ghMergePr: longRunning(operate("projectLocation")),
  ghClosePr: operate("projectLocation"),
  ghReopenPr: operate("projectLocation"),
  ghMarkPrReady: operate("projectLocation"),
  ghSubmitPrReview: longRunning(operate("projectLocation")),
  ghUpdatePrBranch: longRunning(operate("projectLocation")),
  ghPostPrComment: operate("projectLocation"),
  ghDispatchWorkflow: operate("projectLocation"),
  ghRerunWorkflowRun: operate("projectLocation"),
  ghCancelWorkflowRun: operate("projectLocation"),
  ghDeleteWorkflowRun: operate("projectLocation"),

  // V6 B.2: former IPC-only / remote-noop names. Loopback HTTP is the data
  // plane; paired clients invoke the same allowlisted passthrough.
  // R1: this table is SUPERVISOR-typed — the satisfies constraint below turns
  // any main-local IPC name (raw DB or local-shell procedure) into a compile
  // error, closing the misroute class that sent `dbDeleteThread` and the
  // legacy goal read to the supervisor as HTTP 500s. Main-local reads that
  // remote legs genuinely need ride the bounded-history adapter
  // (`REMOTE_IPC_ADAPTER_SPECS`) or stay local (`NON_ROUTER_PROJECT_PROCEDURES`).
  gitWatchProject: operate("projectLocation"),
  gitWatchWorktrees: operate("project"),
  gitUnwatchProject: operate("project"),
  // Restoring a large native session can exceed a minute before it can accept input.
  startThread: longRunning(operate("projectLocation")),
  ensureThreadRunning: longRunning(operate("projectLocation")),
  createRevertAnchor: operate("thread"),
  restoreToRevertAnchor: operate("thread"),
  relocateProject: manageProjects("project"),
  // The host searches the project folder. Changing the set opens more folders
  // and scripts to agents, so it needs the scope that adds projects.
  listProjectRepositories: longRunning(read("project")),
  updateProjectRepository: mutating(manageProjects("project")),
  addProjectRepository: mutating(longRunning(manageProjects("project"))),
  removeProjectRepository: mutating(manageProjects("project")),
  // There is no project yet, so the call names the host it runs on.
  createProjectFromFolders: mutating(longRunning(manageProjects("desktop"))),
  // Thread folders. Like one worktree, but in several repositories at once.
  listWorktreeRepositories: longRunning(read("project")),
  inspectWorktreeRemoval: longRunning(read("project")),
  createRepositoryWorktree: mutating(longRunning(operate("project"))),
  addWorktreeRepositories: mutating(longRunning(operate("project"))),
  moveThreadToRepositoryWorktree: mutating(longRunning(operate("thread"))),
  restoreRepositoryBranch: mutating(longRunning(operate("project"))),
  cloneRepo: manageProjects("parentLocation"),
  extractContext: operate("thread"),
  cancelExtractContext: operate("thread"),
  connectThreadVoice: operate("thread"),
  disconnectThreadVoice: operate("thread"),
  lspStart: operate("projectLocation"),
  readTerminalScrollback: read("thread"),
  readTerminalSize: read("thread"),
  readTerminalSnapshot: read("thread"),
  readThreadBackgroundTasks: read("thread"),
} as const satisfies Partial<Record<SupervisorProcedureName, RemoteProcedureSpec>>;

export type RemoteProcedureName = keyof typeof REMOTE_PROCEDURE_SPECS;

/** Queue procedures are additive to the v9 remote API. Older v9 hosts reject
 * them at the generic passthrough boundary; the remote client turns that
 * response into an explicit unsupported-feature error instead of routing the
 * request through the legacy pending-steer procedure.
 */
export const REMOTE_FOLLOW_UP_QUEUE_PROCEDURES = [
  "queueThreadFollowUp",
  "removeQueuedThreadFollowUp",
  "reorderQueuedThreadFollowUp",
  "editQueuedThreadFollowUp",
  "steerQueuedThreadFollowUp",
  "pauseThreadFollowUps",
  "resumeThreadFollowUps",
  "getThreadFollowUpQueue",
] as const satisfies readonly RemoteProcedureName[];

const remoteFollowUpQueueProcedures: ReadonlySet<string> = new Set(
  REMOTE_FOLLOW_UP_QUEUE_PROCEDURES,
);

export function isRemoteFollowUpQueueProcedure(
  procedure: string,
): procedure is (typeof REMOTE_FOLLOW_UP_QUEUE_PROCEDURES)[number] {
  return remoteFollowUpQueueProcedures.has(procedure);
}

/** Agent install/update procedures; clients give them the supervisor's agent
 * update budget instead of the generic long-request timeout. */
export const REMOTE_AGENT_UPDATE_PROCEDURES = [
  "refreshAgentStatuses",
  "listAcpRegistry",
  "installAcpRegistryAgent",
  "removeAcpRegistryAgent",
  "updateAgentBinary",
  "updateAcpRegistryAgent",
  "authenticateAcpAgent",
  "manageAgentPlugins",
] as const satisfies readonly RemoteProcedureName[];

const remoteAgentUpdateProcedures: ReadonlySet<string> = new Set(REMOTE_AGENT_UPDATE_PROCEDURES);

export function isRemoteAgentUpdateProcedure(procedure: string): boolean {
  return remoteAgentUpdateProcedures.has(procedure);
}

export function isRemoteProcedure(name: string): name is RemoteProcedureName {
  return Object.hasOwn(REMOTE_PROCEDURE_SPECS, name);
}
