import type { IpcProcedureName } from "@/shared/ipc";
import { REMOTE_IPC_ADAPTER_SPECS } from "@/shared/remote";
import {
  REMOTE_PROCEDURE_SPECS,
  type RemoteProcedureName,
  type RemoteProcedureOwner,
} from "@/shared/remote/procedures";

export type RemoteRouteHandler =
  | "passthrough"
  | "adapter"
  | "thread-clipboard-image"
  | "thread-handoff-context"
  | "shell-start"
  | "shell-close";

export interface RemoteProcedureRouteSpec {
  readonly owner: RemoteProcedureOwner;
  readonly handler: RemoteRouteHandler;
}

const passthroughRoutes = Object.fromEntries(
  Object.entries(REMOTE_PROCEDURE_SPECS).map(([procedure, spec]) => [
    procedure,
    { owner: spec.owner, handler: "passthrough" },
  ]),
) as Record<RemoteProcedureName, RemoteProcedureRouteSpec>;

const adapterRoutes = Object.fromEntries(
  Object.entries(REMOTE_IPC_ADAPTER_SPECS).map(([procedure, owner]) => [
    procedure,
    { owner, handler: "adapter" },
  ]),
) as Record<keyof typeof REMOTE_IPC_ADAPTER_SPECS, RemoteProcedureRouteSpec>;

/** Single policy table for choosing the host and transport for project-aware IPC. */
export const REMOTE_PROCEDURE_ROUTES = {
  ...passthroughRoutes,
  ...adapterRoutes,
  saveClipboardImage: { owner: "thread", handler: "thread-clipboard-image" },
  saveHandoffContext: { owner: "thread", handler: "thread-handoff-context" },
  startShell: { owner: "projectLocation", handler: "shell-start" },
  closeThread: { owner: "terminal", handler: "shell-close" },
} as const satisfies Partial<Record<IpcProcedureName, RemoteProcedureRouteSpec>>;

/**
 * Every procedure dispatched OUTSIDE the router, with the reason it can never
 * leave the local shell (V6 B.2). A name must be classified in exactly one of
 * {@link REMOTE_PROCEDURE_ROUTES} (router-owned; refused over preload IPC) or
 * this table (executes over preload IPC on every leg; never expected to work
 * remotely). A classification test enumerates `IpcProcedureName` and fails on
 * any unclassified fall-through or missing justification.
 */
export const NON_ROUTER_PROJECT_PROCEDURES = {
  importSessionTranscript:
    "local-shell: legacy desktop replay; every client imports through the host's import-session thread command",

  // Native dialogs, clipboard, and local files
  pickFolder: "local-shell: native folder dialog on this machine",
  pickFiles: "local-shell: native file dialog on this machine",
  browserStartPicker: "local-shell: native in-page picker dialog",
  saveImageFile: "local-shell: native save dialog writes this machine's disk",
  copyImageToClipboard: "local-shell: OS clipboard of this machine",
  copyShareImage: "local-shell: OS clipboard share handoff of this machine",
  readLocalImageFile: "local-shell: reads a file from this machine's disk for inline preview",
  readClientDraftFile:
    "local-shell: bounded import of this device's files into a client-owned draft",
  openPluginsFolder: "local-shell: reveals a folder in this machine's file manager",

  // R1: this machine's file manager and disk probes — meaningless against a
  // paired host's paths, and already guarded off or null-tolerated remotely.
  revealProjectEntry: "local-shell: reveals a project path in this machine's file manager",
  detectProjectIcon: "local-shell: probes this machine's disk for a project icon image",
  listProjectIconFiles: "local-shell: probes this machine's disk for candidate icon files",

  // Window, OS, and app lifecycle
  focusWindow: "local-shell: focuses this desktop's own window",
  setWindowChrome: "local-shell: restyles this desktop window's native chrome",
  relaunchApp: "local-shell: restarts this desktop's app process",
  openExternal: "local-shell: opens a URL in this machine's default browser",
  openExternalNative: "local-shell: opens a URL via this machine's OS shell",
  openMicrophoneSettings: "local-shell: opens this machine's OS settings app",
  showEmojiPanel: "local-shell: opens this machine's OS emoji picker",
  showNotification: "local-shell: OS notification",
  getHomeScopeLocation: "local-shell: this machine's home directory as the default project parent",
  listLocalPorts: "local-shell: inspects this machine's listening sockets and process owners",
  closeLocalPort: "local-shell: stops a validated socket owner on this machine",
  listWslDistros: "local-shell: enumerates this machine's WSL distros for location picking",
  resolveWslProjectParent: "local-shell: checks the project folder in this machine's WSL distro",

  // Keybindings and global shortcuts (accelerators registered by this main process)
  getKeybindings: "local-shell: keybindings consumed by this desktop's main-process accelerators",
  setKeybindings: "local-shell: keybinding writes consumed by this desktop's accelerators",
  setGlobalShortcutsSuspended: "local-shell: OS-global shortcuts registered by this desktop",

  // Transport bootstrap (must run before any other data plane exists)
  getManagedLoopbackBootstrap:
    "local-shell: mints the loopback credential itself, so it precedes the loopback leg on IPC",

  // Host-owned destructive-retirement check (housekeeping purge)
  closeThreadConfirmed:
    "local-shell: host-owned confirmed-retirement close for destructive housekeeping; the renderer never issues it and no remote route exists",
  controlWorkspaceTerminal:
    "local-shell: app-controls checks checkout scope on its own supervisor; renderers use the existing terminal routes",
  controlThreadExecution:
    "local-shell: local administration owns provider execution and confirmed retirement on this supervisor",
  reserveThreadExecution:
    "local-shell: local administration reserves execution custody on this supervisor before launching",
  controlledThreadRequest:
    "local-shell: local administration binds answers to this supervisor's exact pending request incarnation",
  appThreadRequests:
    "local-shell: App Controls binds replies to the owning supervisor's live requests",
  ghMergePrAtHead:
    "local-shell: app-controls invokes this host's guarded merge directly; older supervisors reject its distinct name and no remote route exists",
  gitStagePaths:
    "local-shell: app-controls stages many paths in one Git process on its own supervisor; renderers use the per-path routes",
  gitGetRangeDiff:
    "local-shell: app-controls reads committed changes on its own supervisor; the renderer never issues it and no remote route exists",
  gitGetLog:
    "local-shell: app-controls reads commit history on its own supervisor; the renderer never issues it and no remote route exists",
  ghGetWorkflowRunLog:
    "local-shell: app-controls reads a workflow run log on its own supervisor; the renderer never issues it and no remote route exists",
  forgeAttachPrFiles:
    "local-shell: app-controls uploads review attachments from a checkout on its own supervisor; the renderer never issues it and no remote route exists",
  forgeSetPrAutoMerge:
    "local-shell: app-controls toggles merge-when-ready on its own supervisor; the renderer never issues it and no remote route exists",

  // The schedule coordinator invokes these helpers on its own supervisor.
  // Remote clients control schedules through the schedule registry routes.
  evaluateScheduleCompletion:
    "local-shell: host-owned schedule completion evaluation; the renderer never issues it and no remote route exists",
  cancelScheduleCompletionEvaluation:
    "local-shell: host-owned cancellation of a schedule evaluation; the renderer never issues it and no remote route exists",

  // The owning host's thread-transfer service calls these Git steps on its
  // own supervisor; clients move threads through the thread-transfer routes.
  threadTransferInspectGit:
    "local-shell: the owning host's transfer service inspects thread Git state on its own supervisor; clients use the thread-transfer routes",
  threadTransferRepoProbe:
    "local-shell: the owning host's transfer service probes the target repository on its own supervisor; clients use the thread-transfer routes",
  threadTransferGitHaves:
    "local-shell: the owning host's transfer service lists target-side commits on its own supervisor; clients use the thread-transfer routes",
  threadTransferExportGit:
    "local-shell: the owning host's transfer service exports the thread's Git package on its own supervisor; clients use the thread-transfer routes",
  threadTransferImportGit:
    "local-shell: the owning host's transfer service imports the Git package on its own supervisor; clients use the thread-transfer routes",

  // The host's git-state service repairs a stale remote-tracking ref on its own
  // supervisor from PR state it already holds; clients never call this directly.
  gitReconcileTrackingRef:
    "local-shell: the owning host's git-state service repairs the checkout's remote-tracking ref on its own supervisor; clients read the result through git state",

  // R1: host-custody thread/project deletion — the renderer's real deletes ride
  // the thread-command / project-command registry routes, which own
  // notifications and housekeeping; the raw DB row deletes stay preload-only.
  dbDeleteThread:
    "local-shell: thread deletion goes through the thread-command registry route, which owns notifications and housekeeping; the raw DB row delete stays preload-only",
  dbDeleteProject:
    "local-shell: project deletion goes through the project-command registry route with host custody; the raw DB row delete stays preload-only",

  // R1: raw runtime persistence writes are host-owned. Remote history mutation
  // is the truncate/bounded registry surface, never a renderer DB replace.
  dbReplaceThreadRuntimeItems:
    "local-shell: raw runtime item persistence is host-owned; remote clients mutate history through the truncate registry route, never a renderer DB replace",
  dbReplaceThreadCompletedTurns:
    "local-shell: raw completed-turn persistence is host-owned; remote clients never replace turn history through a renderer DB write",
  dbReplaceThreadRuntimeSnapshot:
    "local-shell: raw runtime snapshot persistence is host-owned; remote clients never replace the snapshot through a renderer DB write",

  // R1: unbounded full-transcript read — the bounded history-items pages are
  // the remote data plane (the experiment judge walks them).
  dbGetThreadRuntimeItems:
    "local-shell: unbounded full-transcript read; remote clients page the bounded history-items route instead of one raw DB read",
  // Per-thread crew spend is read from this desktop's own usage ledger; the
  // remote protocol does not carry it yet, so remote clients show no breakdown.
  dbGetThreadTokenUsage:
    "local-shell: per-thread crew spend reads this desktop's usage ledger; the remote protocol does not carry it yet",

  // Remote-access server control — the host's own trust surface
  getRemoteAccessPairing:
    "local-shell: this host's pairing surface; a remote operator must never reconfigure the trust boundary",
  refreshRemoteAccessPairing:
    "local-shell: re-mints this host's pairing credential; trust-surface control stays with the physical host",
  setRemoteAccessEnabled:
    "local-shell: toggles this host's remote-access server; trust-surface control stays with the physical host",
  setRemoteAccessLanEnabled:
    "local-shell: retired no-op kept for client/host hop compatibility; trust-surface control stays with the physical host",
  revokeRemoteAccessSession:
    "local-shell: revokes sessions on this host's server; trust-surface control stays with the physical host",
  getRemoteAccessTailscaleStatus:
    "local-shell: this host's Tailscale status; trust-surface control stays with the physical host",
  setRemoteAccessTailscaleHttps:
    "local-shell: reconfigures this host's Tailscale HTTPS; trust-surface control stays with the physical host",
  startTailscale:
    "local-shell: launches this host's Tailscale GUI; trust-surface control stays with the physical host",
  setRemoteAccessAdvertisedUrl:
    "local-shell: overrides this host's advertised URL; trust-surface control stays with the physical host",
  // Locked Computer Use changes this Mac's login rules behind an admin prompt
  getLockedComputerUseStatus:
    "local-shell: reads this Mac's Locked Computer Use plug-in and login rule",
  installLockedComputerUse:
    "local-shell: installs a login plug-in on this Mac behind an administrator prompt; a remote client must never trigger it",
  uninstallLockedComputerUse:
    "local-shell: removes this Mac's login plug-in behind an administrator prompt; a remote client must never trigger it",
  probeTlsCertificateFingerprint:
    "local-shell: probes a TLS host from this machine's network stack for pairing pinning",

  // Renderer-to-main push that feeds THIS host's server
  publishRemoteGitSummaries:
    "local-shell: renderer-to-main push of live git state feeding this host's server; the server, not a client, serves the summaries",

  // This install's auto-updater
  getUpdateStatus:
    "local-shell: this app install's updater state; remote clients read host update state via the host-update registry routes",
  checkForUpdate:
    "local-shell: runs this app install's updater; remote clients use the host-update-check registry route",
  startUpdateDownload:
    "local-shell: downloads into this app install; remote clients use the host-update registry route",
  installUpdate:
    "local-shell: quits and replaces this app install; remote clients use the host-update-install registry route",

  // Window catalog mirrors — this window's SQLite, not host truth
  dbGetProjects: "local-shell: this window's project catalog rows; host truth is the describe API",
  dbGetThreads:
    "local-shell: this window's thread catalog rows; host truth is the thread-list registry route",
  dbGetThreadsPage:
    "local-shell: this window's paginated catalog hydration; host truth is the thread-list registry route",
  dbUpsertProject: "local-shell: this window's catalog write; host truth is the snapshot/API",
  dbUpsertThread: "local-shell: this window's catalog write; host truth is the snapshot/API",
  dbSyncAll: "local-shell: this window's catalog sync; host truth is the snapshot/API",
  dbSyncChanges: "local-shell: this window's catalog sync; host truth is the snapshot/API",
  dbGetState: "local-shell: this window's persisted UI state blob",
  dbSetState: "local-shell: this window's persisted UI state blob",

  // Shared settings — desktop store; remote legs use the settings registry routes
  getSharedSettings:
    "local-shell: this desktop's settings store; remote clients read via the settings-read registry route",
  setSharedSettings:
    "local-shell: this desktop's settings store; remote clients write via the settings-write registry route",
  settingsTransactionMutate:
    "local-shell: atomic multi-write over this desktop's settings store; remote legs write per-key via settings-write",
  settingsTransactionSnapshot: "local-shell: snapshot phase of this desktop's settings transaction",

  // Profile — device reads plus local CLI profile files
  getProfileIdentity:
    "local-shell: this device's profile identity read; remote clients use the profile-identity registry route",
  setProfileIdentity:
    "local-shell: this device's profile identity write; remote clients use the profile-identity registry route",
  getProfileCoreStats:
    "local-shell: this device's profile stats; remote clients use the profile-core-stats registry route",
  getProfileDevices:
    "local-shell: this device's paired devices; remote clients use the profile-devices registry route",
  getProfileTokenStats:
    "local-shell: this device's token stats; remote clients use the profile-token-stats registry route",
  setProfileEnvironment: "local-shell: writes this machine's CLI profile environment files",
  createProfile: "local-shell: creates a CLI profile on this machine's disk",

  // Usage capture and device login
  appendUsageEvents: "local-shell: this device's usage capture into its own catalog",
  getUsageLoginState: "local-shell: this device's provider login flow state",
  startUsageLogin: "local-shell: device login flow (local OAuth window plus secret storage)",
  cancelUsageLogin: "local-shell: device login flow (local OAuth window plus secret storage)",
  clearUsageLogin: "local-shell: clears this device's stored provider login",
  submitUsageApiKey: "local-shell: stores an API key in this device's secret storage",
  resolveUsageLoginConfirmation: "local-shell: resolves this device's login confirmation dialog",

  // Device agent + CLI management — installs, binaries, auth, secrets
  getAgentStatuses:
    "local-shell: this machine's CLI agent inventory; remote clients read via the agent-statuses registry route",
  cancelAgentDiscovery: "local-shell: cancels this machine's full agent discovery sweep",
  probeSelectedAgent: "local-shell: local administration probes an exact provider on this machine",
  confirmSupervisorSettingsEdits: "local-shell: this device's settings owner acknowledgement",
  controlAcpAuthentication:
    "local-shell: supervisor-owned authentication operation IDs and cancellation stay on this host",
  controlMcpAuthentication:
    "local-shell: supervisor-owned integration OAuth operations and cancellation stay on this host",
  setAgentSecretSetting: "local-shell: writes a secret into this machine's keychain",
  resolveMcpSessionIdentity:
    "local-shell: resolves a pooled provider MCP session back to its live thread and policy on this host",

  // Cross-agent routing and memory — this device's config
  getCrossagentRouting: "local-shell: this device's cross-agent routing config",
  cancelCrossagentRun: "local-shell: cancels this host's crossagent child runs",
  confirmCrossagentRoutingOverride: "local-shell: this device's routing override decision",
  removeCrossagentRoutingOverride: "local-shell: this device's routing override decision",
  updateCrossagentMemoryEntryTags: "local-shell: this device's memory catalog",
  removeCrossagentMemoryEntry: "local-shell: this device's memory catalog",
  memoryCommand:
    "local-shell: privileged local memory commands. Remote catalog and sync use their own HTTP routes",
  generateMemoryText:
    "local-shell: host-owned background capture/dream one-shot generation on this machine",

  // Desktop browser panel — the WebContentsView tab strip of this window
  browserGetState: "local-shell: this desktop window's browser tab strip",
  browserCreateTab:
    "local-shell: drives this desktop window's in-app browser; remote page control is the browser-state/browser-command registry routes",
  browserPreviewClientPdf:
    "local-shell: previews client-owned bytes in this device's browser panel",
  browserCloseTab:
    "local-shell: drives this desktop window's in-app browser; remote page control is the browser-state/browser-command registry routes",
  browserActivateTab:
    "local-shell: drives this desktop window's in-app browser; remote page control is the browser-state/browser-command registry routes",
  browserMoveTab:
    "local-shell: drives this desktop window's in-app browser; remote page control is the browser-state/browser-command registry routes",
  browserSetGroupCollapsed:
    "local-shell: drives this desktop window's in-app browser; remote page control is the browser-state/browser-command registry routes",
  browserUngroupGroup:
    "local-shell: drives this desktop window's in-app browser; remote page control is the browser-state/browser-command registry routes",
  browserCloseGroup:
    "local-shell: drives this desktop window's in-app browser; remote page control is the browser-state/browser-command registry routes",
  browserNewTabInGroup:
    "local-shell: drives this desktop window's in-app browser; remote page control is the browser-state/browser-command registry routes",
  browserRenameGroup:
    "local-shell: drives this desktop window's in-app browser; remote page control is the browser-state/browser-command registry routes",
  browserSetGroupColor:
    "local-shell: drives this desktop window's in-app browser; remote page control is the browser-state/browser-command registry routes",
  browserNavigate:
    "local-shell: drives this desktop window's in-app browser; remote page control is the browser-state/browser-command registry routes",
  browserBack:
    "local-shell: drives this desktop window's in-app browser; remote page control is the browser-state/browser-command registry routes",
  browserForward:
    "local-shell: drives this desktop window's in-app browser; remote page control is the browser-state/browser-command registry routes",
  browserReload:
    "local-shell: drives this desktop window's in-app browser; remote page control is the browser-state/browser-command registry routes",
  browserHardReload:
    "local-shell: drives this desktop window's in-app browser; remote page control is the browser-state/browser-command registry routes",
  browserToggleDevTools: "local-shell: devtools of this desktop window's in-app browser view",
  browserClearHistory: "local-shell: this desktop window's browser profile data",
  browserClearCookies: "local-shell: this desktop window's browser profile data",
  browserClearCache: "local-shell: this desktop window's browser profile data",
  browserCopyScreenshot: "local-shell: copies a shot of this window's browser view",
  browserCapturePreview: "local-shell: captures this window's browser view preview",
  browserAttachWebContents: "local-shell: hosts a view inside this desktop window",
  browserCancelPicker: "local-shell: cancels this window's native picker dialog",
  browserSuggest: "local-shell: this window's address-bar suggestions",
  browserAddBookmark: "local-shell: this window's browser bookmarks",
  browserRemoveBookmark: "local-shell: this window's browser bookmarks",
  browserSetBookmarkBarVisible: "local-shell: this window's bookmark bar visibility",
  browserRecentHistory: "local-shell: this window's browser history",
  browserOpenInternalPage: "local-shell: local download and credential pages have no remote mirror",
  browserFindInPage: "local-shell: searches this desktop's native browser webContents",
  browserStopFindInPage: "local-shell: clears a native browser find session on this desktop",
  browserPrint: "local-shell: opens this desktop's native print dialog",
  browserSetZoomFactor: "local-shell: controls the zoom of this desktop's native browser view",
  browserSetDeviceEmulation: "local-shell: emulates a device in this desktop's native browser view",
  browserGetDownloads: "local-shell: enumerates downloads owned by this desktop's browser session",
  browserDownloadAction: "local-shell: controls native downloads and files on this machine",
  browserListCredentials:
    "local-shell: reads metadata from this desktop's encrypted credential store",
  browserGetCredentialPassword:
    "local-shell: decrypts a password using this desktop's secret storage",
  browserUpsertCredential: "local-shell: encrypts and saves a credential on this desktop",
  browserDeleteCredential: "local-shell: removes a credential from this desktop's encrypted store",
  browserListImportSources: "local-shell: discovers browser profiles on this machine's filesystem",
  browserImportData:
    "local-shell: reads local browser profiles using this machine's OS secret storage",
  browserExtractToWindow: "local-shell: reparents a view inside this desktop window",
  browserInjectToMain: "local-shell: injects scripts into this window's browser views",

  // SSH dials out from this device; no registry surface by design
  sshDiscoverHosts: "local-shell: SSH discovery runs from this device's network",
  sshConnect: "local-shell: SSH dials out from this device; no registry surface by design",
  sshDisconnect: "local-shell: SSH dials out from this device; no registry surface by design",

  // Snapshot hydration reads for this window
  getThreadSnapshots:
    "local-shell: this window's hydration read of the backend snapshot stores; remote clients page snapshots through the server surfaces",
  getTerminalShellSnapshots:
    "local-shell: this window's hydration read of the backend snapshot stores; remote clients page snapshots through the server surfaces",
  getResourceAdmissionStatus:
    "local-shell: internal managed-supervisor diagnostics; network diagnostics are restricted to loopback metrics, not the remote procedure allowlist",

  // Local language clients
  lspStop: "local-shell: language-client lifetime is bound to this renderer window",
  lspSendMessage: "local-shell: LSP JSON-RPC is a per-window language client",

  // New-project local prep
  createProjectDirectory:
    "local-shell: preps a directory on this machine's disk; creating projects on a remote host is the project-command registry route",

  // Experiments — this window's git catalog
  createExperimentWorktrees:
    "local-shell: experiment worktrees are this window's git catalog; unique-candidate refinements are not portable wire validators",
  removeExperimentWorktrees:
    "local-shell: experiment worktrees are this window's git catalog; unique-candidate refinements are not portable wire validators",
  captureExperimentSnapshot:
    "local-shell: experiment snapshots are this window's git catalog; unique-candidate refinements are not portable wire validators",
  judgeExperimentSnapshot:
    "local-shell: experiment judging is this window's catalog; response-match refinements are not portable wire validators",
  getExperimentCandidateStats: "local-shell: experiment diff stats are this window's git catalog",
  cancelJudgeExperiment: "local-shell: experiment judge cancellation is this window's catalog",
} as const satisfies Partial<Record<IpcProcedureName, string>>;

export type RemoteRoutableProcedureName = keyof typeof REMOTE_PROCEDURE_ROUTES;

export function isRemoteRoutableProcedure(
  procedure: string,
): procedure is RemoteRoutableProcedureName {
  return Object.hasOwn(REMOTE_PROCEDURE_ROUTES, procedure);
}

/** Whether `procedure` is a router-owned PASSTHROUGH: a supervisor-allowlist
 * name the generic remote passthrough (`/api/git/call`) executes. The managed
 * loopback transport uses this metadata to decide that a local-resolving
 * routable call still belongs to the co-located server — the single policy
 * table stays the only source of that fact. */
export function isPassthroughRemoteProcedure(procedure: IpcProcedureName): boolean {
  return (
    isRemoteRoutableProcedure(procedure) &&
    REMOTE_PROCEDURE_ROUTES[procedure].handler === "passthrough"
  );
}
