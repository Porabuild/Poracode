import type { ListPluginsPayload } from "@/shared/contracts";
import {
  invokeThreadSessionActionPayloadSchema,
  editQueuedThreadFollowUpPayloadSchema,
  sendThreadInputPayloadSchema,
  setPendingSteerPayloadSchema,
  startThreadPayloadSchema,
} from "@/shared/contracts";
import { defineSupervisorIpcHandlers, type SupervisorIpcHandlerMap } from "@/shared/ipc";
import { getProjectFsPath } from "@/shared/wsl";
import {
  exportThreadTransferGit,
  importThreadTransferGit,
  inspectThreadTransferGit,
  probeThreadTransferRepositories,
  threadTransferGitHaves,
} from "./git/threadTransferGit";
import type { SupervisorRuntime } from "./supervisorRuntime";

/**
 * Maps IPC procedures straight onto the runtime's services. Payload → argument
 * unpacking lives here; `SupervisorRuntime` itself only hosts service wiring
 * and the few cross-service orchestrations (worktree removal/prune, project
 * relocation, sync, snapshots, clone) that the map calls through `runtime`.
 */
export function createSupervisorIpcHandlers(
  runtime: SupervisorRuntime,
  trustedUserPrompt = false,
): SupervisorIpcHandlerMap {
  const registry = runtime.agentRegistryService;
  const usage = runtime.usageService;
  const hookPlugins = runtime.cliHookPluginCoordinator;
  const threads = runtime.threadSessionManager;
  const git = runtime.gitService;
  const checkpoints = runtime.gitCheckpointService;
  const github = runtime.githubService;
  const reviews = runtime.forgeReviewService;
  const generation = runtime.generationService;
  const fileIndex = runtime.fileIndexService;
  const projectTree = runtime.projectTreeService;
  const lsp = runtime.lspManager;
  const mcpProbe = runtime.mcpProbeService;
  const mcpOAuth = runtime.mcpOAuthService;
  const externalMcpDiscovery = runtime.externalMcpDiscoveryService;
  const skills = runtime.skillsService;
  const pluginRegistry = runtime.pluginRegistry;
  const listPlugins = (payload: ListPluginsPayload) => ({
    plugins: pluginRegistry.listPlugins(
      payload.projectLocation ? getProjectFsPath(payload.projectLocation) : undefined,
    ),
    userPluginsDir: pluginRegistry.ensureUserPluginsDir(),
  });
  const withUsageReconciliation = async <T>(operation: Promise<T>): Promise<T> => {
    try {
      return await operation;
    } finally {
      try {
        await usage.reconcileProfileSources();
      } catch {
        console.warn("[usage] account-source reconciliation failed");
      }
    }
  };
  return defineSupervisorIpcHandlers({
    confirmCrossagentRoutingOverride: (payload) =>
      runtime.confirmCrossagentRoutingOverride(payload),
    confirmSupervisorSettingsEdits: (payload) => runtime.confirmSupervisorSettingsEdits(payload),
    getCrossagentRouting: () => runtime.getCrossagentRoutingSnapshot(),
    manageAgentPlugins: (payload) => registry.manageAgentPlugins(payload),
    manageAgentCredentials: (payload) => registry.manageAgentCredentials(payload),
    manageModelProviders: (payload) => registry.manageModelProviders(payload),
    listWslDistros: () => registry.listWslDistros(),
    resolveLinkMetadata: (payload) => runtime.resolveLinkMetadata(payload.url),
    getAgentStatuses: (payload) => registry.getAgentStatuses(payload),
    probeSelectedAgent: (payload) => registry.probeSelectedAgent(payload),
    cancelAgentDiscovery: () => registry.cancelAgentDiscovery(),
    refreshAgentStatuses: (payload) =>
      withUsageReconciliation(registry.refreshAgentStatuses(payload)),
    getProviderUsage: (payload) => usage.getProviderUsage(payload),
    refreshProviderUsage: (payload) => usage.refreshProviderUsage(payload),
    getNativeMcpSetup: (payload) => runtime.nativeMcpSetupCoordinator.getStatus(payload),
    applyNativeMcpSetup: (payload) => runtime.nativeMcpSetupCoordinator.apply(payload),
    getAgentHookPluginStatuses: (payload) => hookPlugins.getStatuses(payload),
    installAgentHookPlugin: (payload) => hookPlugins.installPlugin(payload),
    uninstallAgentHookPlugin: (payload) => hookPlugins.uninstallPlugin(payload),
    listAcpRegistry: () => registry.listAcpRegistry(),
    installAcpRegistryAgent: (payload) => registry.installAcpRegistryAgent(payload),
    updateAcpRegistryAgent: (payload) => registry.updateAcpRegistryAgent(payload),
    updateAgentBinary: (payload) => registry.updateAgentBinary(payload),
    getLatestAgentVersion: (payload) => registry.getLatestAgentVersion(payload),
    resolveAgentAccount: (payload) => registry.resolveAgentAccount(payload),
    getAgentConfigDefaults: (payload) => registry.getAgentConfigDefaults(payload),
    removeAcpRegistryAgent: (payload) => registry.removeAcpRegistryAgent(payload),
    setAcpRegistryAgentAuth: (payload) => registry.setAcpRegistryAgentAuth(payload),
    authenticateAcpAgent: (payload) =>
      withUsageReconciliation(registry.authenticateAcpAgent(payload)),
    controlAcpAuthentication: (payload) =>
      withUsageReconciliation(registry.controlAcpAuthentication(payload)),
    logoutAcpAgent: (payload) => withUsageReconciliation(registry.logoutAcpAgent(payload)),
    listImportableSessions: (payload) => runtime.sessionImportService.list(payload),
    importSessionTranscript: (payload) => runtime.sessionImportService.importTranscript(payload),
    getThreadSnapshots: () => threads.getThreadSnapshots(),
    getResourceAdmissionStatus: () => runtime.getResourceAdmissionStatus(),
    getTerminalShellSnapshots: () => threads.getTerminalShellSnapshots(),
    getAvailableWindowsShells: () => runtime.getAvailableWindowsShells(),
    startThread: (payload) =>
      threads.startThreadForIpc({
        ...startThreadPayloadSchema.parse(payload),
        ...(trustedUserPrompt ? { trustedUserPrompt: true } : {}),
      }),
    controlThreadExecution: (payload) => threads.controlThreadExecution(payload),
    reserveThreadExecution: (payload) => threads.reserveThreadExecution(payload),
    controlledThreadRequest: (payload) => threads.controlledThreadRequest(payload),
    appThreadRequests: (payload) => threads.appThreadRequests(payload),
    ensureThreadRunning: (payload) => threads.ensureThreadRunning(payload),
    sendThreadInput: (payload) =>
      threads.sendThreadInput(sendThreadInputPayloadSchema.parse(payload), trustedUserPrompt),
    interruptThread: (payload) => threads.interruptThread(payload),
    controlThreadGoal: (payload) => threads.controlThreadGoal(payload),
    listThreadSessionActions: (payload) => threads.listThreadSessionActions(payload),
    invokeThreadSessionAction: (payload) =>
      threads.invokeThreadSessionAction(invokeThreadSessionActionPayloadSchema.parse(payload)),
    connectThreadVoice: (payload) => threads.connectThreadVoice(payload),
    disconnectThreadVoice: (payload) => threads.disconnectThreadVoice(payload),
    rollbackThreadConversation: (payload) => threads.rollbackThreadConversation(payload),
    createRevertAnchor: (payload) => threads.createRevertAnchor(payload),
    restoreToRevertAnchor: (payload) => threads.restoreToRevertAnchor(payload),
    setPendingSteer: (payload) =>
      threads.setPendingSteer(
        setPendingSteerPayloadSchema.parse(payload),
        trustedUserPrompt ? { trustedUserPrompt: true } : undefined,
      ),
    clearPendingSteer: (payload) => threads.clearPendingSteer(payload),
    queueThreadFollowUp: (payload) =>
      threads.queueThreadFollowUp(setPendingSteerPayloadSchema.parse(payload), trustedUserPrompt),
    removeQueuedThreadFollowUp: (payload) => threads.removeQueuedThreadFollowUp(payload),
    reorderQueuedThreadFollowUp: (payload) => threads.reorderQueuedThreadFollowUp(payload),
    editQueuedThreadFollowUp: (payload) =>
      threads.editQueuedThreadFollowUp(
        editQueuedThreadFollowUpPayloadSchema.parse(payload),
        trustedUserPrompt,
      ),
    steerQueuedThreadFollowUp: (payload) => threads.steerQueuedThreadFollowUp(payload),
    pauseThreadFollowUps: (payload) => threads.pauseThreadFollowUps(payload),
    resumeThreadFollowUps: ({ threadId }) => threads.resumeThreadFollowUps(threadId),
    getThreadFollowUpQueue: ({ threadId }) => threads.getThreadFollowUpQueue(threadId),
    writeTerminal: (payload) => threads.writeTerminal(payload),
    stageThreadInput: (payload) => threads.stageThreadInput(payload),
    resizeTerminal: (payload) => threads.resizeTerminal(payload),
    resolveThreadServerRequest: (payload) => threads.resolveThreadServerRequest(payload),
    reloadAgentMcpServers: (payload) => threads.reloadAgentMcpServers(payload),
    resolveMcpSessionIdentity: (payload) => threads.resolveMcpSessionIdentity(payload),
    closeThread: (payload) => threads.closeThread(payload),
    closeThreadConfirmed: (payload) => threads.closeThreadConfirmed(payload),
    startShell: (payload) => threads.startShell(payload),
    controlWorkspaceTerminal: (payload) => threads.controlWorkspaceTerminal(payload),
    extractContext: (payload) => generation.extractContext(payload),
    cancelExtractContext: ({ threadId }) => generation.cancelExtractContext(threadId),
    cancelCrossagentRun: ({ threadId, runId }) => runtime.cancelCrossagentRun(runId, threadId),
    readTerminalScrollback: ({ threadId }) => threads.readTerminalScrollback(threadId),
    readTerminalSize: ({ threadId }) => threads.readTerminalSize(threadId),
    readTerminalSnapshot: ({ threadId }) => threads.readTerminalSnapshot(threadId),
    readThreadBackgroundTasks: ({ threadId }) => [...threads.readThreadBackgroundTasks(threadId)],
    subagentSubscribe: (payload) => threads.subagentSubscribe(payload),
    subagentUnsubscribe: async (payload) => {
      threads.subagentUnsubscribe(payload);
    },
    workflowGetRun: async (payload) => {
      const { readWorkflowRun } = await import("./workflows/transcriptReader");
      // `run` is null when the manifest hasn't been written yet (normal for the
      // first few seconds after a workflow launches). Pass it through verbatim
      // so the renderer keeps the row in a "starting…" state while polling.
      const run = await readWorkflowRun({
        manifestPath: payload.manifestPath,
        location: payload.location,
        ...(payload.transcriptDir ? { transcriptDir: payload.transcriptDir } : {}),
        ...(payload.includeAgentChats ? { includeAgentChats: true } : {}),
      });
      return { run };
    },
    workflowAgentChat: async (payload) => {
      const { readWorkflowAgentChatEvents } = await import("./workflows/agentChatEvents");
      const { runtimeItemPresentationSnapshot } =
        await import("@/shared/runtimeItemPresentationSnapshot");
      const events = await readWorkflowAgentChatEvents(payload);
      const itemPresentations = runtimeItemPresentationSnapshot(events, payload.threadId);
      return { events, ...(itemPresentations ? { itemPresentations } : {}) };
    },
    createFileCheckpoint: async (payload) => ({
      checkpoint: await checkpoints.create(payload),
    }),
    finalizeFileCheckpoint: async (payload) => ({
      checkpoint: await checkpoints.finalize(payload),
    }),
    listFileCheckpoints: (payload) => checkpoints.list(payload),
    restoreFileCheckpoint: async (payload) => {
      await checkpoints.restore(payload);
    },
    getGitStatus: (payload) => git.getStatus(payload.projectLocation, payload.detail),
    getGitDiff: (payload) => git.getDiff(payload.projectLocation, payload.filePath, payload.staged),
    getGitDiffBatch: (payload) => git.getDiffBatch(payload.projectLocation, payload.untrackedPaths),
    getGitFileContent: (payload) =>
      git.getFileContent(payload.projectLocation, payload.filePath, payload.staged),
    gitStagePaths: (payload) => git.stagePaths(payload),
    gitGetRangeDiff: (payload) => git.getRangeDiff(payload),
    gitGetLog: (payload) => git.getLog(payload),
    ghGetWorkflowRunLog: (payload) => github.getWorkflowRunLog(payload),
    forgeAttachPrFiles: (payload) => reviews.attachPrFiles(payload),
    forgeSetPrAutoMerge: (payload) => reviews.setPrAutoMerge(payload),
    gitStage: (payload) => git.stage(payload.projectLocation, payload.filePath),
    gitUnstage: (payload) => git.unstage(payload.projectLocation, payload.filePath),
    gitRevert: (payload) => git.revert(payload.projectLocation, payload.filePath),
    gitStageAll: (payload) => git.stageAll(payload.projectLocation),
    gitUnstageAll: (payload) => git.unstageAll(payload.projectLocation),
    gitRevertAll: (payload) => git.revertAll(payload.projectLocation),
    gitCommit: async (payload) => {
      const result = await git.commit(
        payload.projectLocation,
        payload.message,
        payload.addAll ?? false,
        payload.reapplyStashCommit,
      );
      return { ...result, message: payload.message };
    },
    gitInit: (payload) => git.init(payload.projectLocation),
    gitAddRemote: async (payload) => {
      await git.addRemote(payload.projectLocation, payload.remote, payload.url);
      reviews.invalidate(payload.projectLocation);
    },
    evaluateScheduleCompletion: (payload) => generation.evaluateScheduleCompletion(payload),
    cancelScheduleCompletionEvaluation: ({ id }) =>
      generation.cancelScheduleCompletionEvaluation(id),
    generateCommitMessage: (payload) => generation.generateCommitMessage(payload),
    generateTitle: (payload) => generation.generateTitle(payload),
    generateMemoryText: (payload) => generation.generateMemoryText(payload),
    generatePrSummary: (payload) => generation.generatePrSummary(payload),
    createExperimentWorktrees: (payload) => git.createExperimentWorktrees(payload),
    removeExperimentWorktrees: (payload) => runtime.removeExperimentWorktrees(payload),
    captureExperimentSnapshot: (payload) => runtime.captureExperimentSnapshot(payload),
    judgeExperimentSnapshot: (payload) => runtime.judgeExperimentSnapshot(payload),
    getExperimentCandidateStats: (payload) =>
      git.getExperimentCandidateStats(payload.projectLocation, payload.baseRef),
    cancelJudgeExperiment: (payload) => {
      generation.cancelJudgeExperiment(payload.experimentId);
    },
    gitListBranches: (payload) => git.listBranches(payload.projectLocation, payload.includeRemote),
    gitFetch: (payload) => git.fetch(payload.projectLocation, payload.remote, payload.prune),
    gitReconcileTrackingRef: (payload) =>
      git.reconcileTrackingRef(
        payload,
        (location, branch, repository) => reviews.remoteBranchHead(location, branch, repository),
        (location) => reviews.repositoryIdentity(location),
      ),
    gitListWorktrees: (payload) => git.listWorktrees(payload.projectLocation),
    gitAddWorktree: (payload) =>
      git.addWorktree(
        payload.projectLocation,
        payload.path,
        payload.branch,
        payload.createBranch,
        payload.startPoint,
        payload.copyIgnoredPatterns,
        payload.transferUncommitted,
        payload.keepChangesInSource,
        {
          ...(payload.worktreeRoot ? { root: payload.worktreeRoot } : {}),
          ...(payload.worktreeOmitRepoDir ? { omitRepoDir: true } : {}),
        },
        payload.sourceBranch,
        payload.ownerToken,
      ),
    gitRemoveWorktree: (payload) => runtime.gitRemoveWorktree(payload),
    threadTransferInspectGit: (payload) => inspectThreadTransferGit(payload.projectLocation),
    threadTransferRepoProbe: (payload) => probeThreadTransferRepositories(payload.projectLocations),
    threadTransferGitHaves: (payload) => threadTransferGitHaves(payload.projectLocation),
    threadTransferExportGit: (payload) => exportThreadTransferGit(payload),
    threadTransferImportGit: (payload) => importThreadTransferGit(payload),
    gitPruneWorktrees: (payload) => runtime.gitPruneWorktrees(payload),
    gitDeleteBranch: (payload) =>
      payload.remote
        ? git.deleteRemoteBranch(payload.projectLocation, payload.remote, payload.branch)
        : git.deleteBranch(
            payload.projectLocation,
            payload.branch,
            payload.force,
            payload.expectedOwnerToken,
          ),
    gitSwitchBranch: (payload) =>
      git.switchBranch(payload.projectLocation, payload.branch, payload.createNew),
    gitPull: (payload) =>
      git.pull(payload.projectLocation, payload.remote ?? "origin", payload.preserveLocalChanges),
    gitPullRebase: (payload) =>
      git.pullRebase(
        payload.projectLocation,
        payload.remote ?? "origin",
        payload.preserveLocalChanges,
      ),
    gitPush: (payload) =>
      git.push(
        payload.projectLocation,
        payload.remote ?? "origin",
        payload.branch,
        payload.setUpstream ?? false,
      ),
    gitSync: (payload) => runtime.gitSync(payload, false),
    gitSyncRebase: (payload) => runtime.gitSync(payload, true),
    gitGetWorktreeSourceBranch: (payload) =>
      git.getWorktreeSourceBranch(
        payload.projectLocation,
        payload.branch,
        payload.sourceBranchOverride,
      ),
    gitWorktreeSourceBranchBatch: async (payload) => ({
      results: await git.getWorktreeSourceBranchesBatch(payload.projectLocation, payload.branches),
    }),
    gitGetWorktreeOwner: (payload) => git.getWorktreeOwner(payload.projectLocation, payload.branch),
    gitProjectSnapshot: (payload) => runtime.gitProjectSnapshot(payload),
    gitWorktreeStatusBatch: async (payload) => ({
      statuses: await git.getWorktreeStatusBatch(
        payload.projectLocation,
        payload.worktreePaths,
        payload.detail ?? "full",
      ),
    }),
    gitMergeToSource: (payload) =>
      git.mergeToSource(
        payload.projectLocation,
        payload.worktreeLocation,
        payload.worktreeBranch,
        payload.sourceBranch,
        payload.expectedWorktreeCommit,
      ),
    gitPullFromSource: (payload) =>
      git.pullFromSource(
        payload.worktreeLocation,
        payload.sourceBranch,
        payload.preserveLocalChanges,
      ),
    gitAbortMerge: (payload) =>
      git.abortMerge(payload.worktreeLocation, payload.reapplyStashCommit),
    gitFinishMerge: (payload) =>
      git.finishMerge(payload.worktreeLocation, payload.reapplyStashCommit),
    gitWatchProject: async (payload) => {
      await runtime.projectWatcher.watch(payload.projectId, payload.projectLocation);
    },
    gitWatchWorktrees: async (payload) => {
      await runtime.projectWatcher.watchWorktrees(payload.projectId, payload.worktreePaths);
    },
    gitUnwatchProject: async (payload) => {
      await runtime.projectWatcher.unwatch(payload.projectId);
      if (payload.releaseWslDistro) {
        runtime.releaseWslBridgeIfUnused(payload.releaseWslDistro);
      }
    },
    relocateProject: (payload) => runtime.relocateProject(payload),
    searchProjectFiles: (payload) => fileIndex.searchProjectFiles(payload),
    listProjectTree: (payload) => projectTree.listProjectTree(payload),
    browseHostDirectory: (payload) => projectTree.browseHostDirectory(payload),
    searchProjectTree: (payload) => projectTree.searchProjectTree(payload),
    readProjectFile: (payload) => projectTree.readProjectFile(payload),
    readAbsoluteFile: (payload) => projectTree.readAbsoluteFile(payload),
    readExternalFile: (payload) => projectTree.readExternalFile(payload),
    writeProjectFile: (payload) => projectTree.writeProjectFile(payload),
    writeExternalFile: (payload) => projectTree.writeExternalFile(payload),
    createProjectEntry: (payload) => projectTree.createProjectEntry(payload),
    renameProjectEntry: (payload) => projectTree.renameProjectEntry(payload),
    moveProjectEntry: (payload) => projectTree.moveProjectEntry(payload),
    deleteProjectEntry: (payload) => projectTree.deleteProjectEntry(payload),
    detectSetupScript: (payload) => runtime.detectSetupScript(payload),
    ghCheckAvailable: (payload) => reviews.checkAvailable(payload.projectLocation),
    ghCreatePr: (payload) => reviews.createPr(payload),
    ghGetPrForBranch: (payload) => reviews.getPrForBranch(payload),
    ghPollPullRequests: (payload) => reviews.pollPullRequests(payload),
    ghListPrs: (payload) => reviews.listPrs(payload),
    ghListPullRequests: (payload) => reviews.listPullRequests(payload),
    ghListWorkflows: (payload) => github.listWorkflows(payload.projectLocation, payload.ghAccount),
    ghListWorkflowRuns: (payload) =>
      github.listWorkflowRuns(payload.projectLocation, payload.workflowId, payload.ghAccount),
    ghGetWorkflowDefinition: (payload) =>
      github.getWorkflowDefinition(
        payload.projectLocation,
        payload.workflowId,
        payload.ref,
        payload.ghAccount,
      ),
    ghGetWorkflowRun: (payload) =>
      github.getWorkflowRun(payload.projectLocation, payload.runId, payload.ghAccount),
    ghDispatchWorkflow: (payload) =>
      github.dispatchWorkflow(
        payload.projectLocation,
        payload.workflowId,
        payload.ref,
        payload.inputs,
        payload.ghAccount,
      ),
    ghRerunWorkflowRun: (payload) =>
      github.rerunWorkflowRun(
        payload.projectLocation,
        payload.runId,
        payload.failedOnly,
        payload.ghAccount,
      ),
    ghCancelWorkflowRun: (payload) =>
      github.cancelWorkflowRun(payload.projectLocation, payload.runId, payload.ghAccount),
    ghDeleteWorkflowRun: (payload) =>
      github.deleteWorkflowRun(payload.projectLocation, payload.runId, payload.ghAccount),
    ghMergePr: (payload) => reviews.mergePr(payload),
    ghMergePrAtHead: (payload) => reviews.mergePr(payload),
    ghClosePr: (payload) => reviews.closePr(payload),
    ghReopenPr: (payload) => reviews.reopenPr(payload),
    ghMarkPrReady: (payload) => reviews.markPrReady(payload),
    ghUpdatePrBranch: (payload) => reviews.updatePrBranch(payload),
    ghGetPrChecks: (payload) => reviews.getPrChecks(payload),
    ghGetPrFiles: (payload) => reviews.getPrFiles(payload),
    ghGetPrDiff: (payload) => reviews.getPrDiff(payload),
    ghGetPrDetails: (payload) => reviews.getPrDetails(payload),
    ghGetPrReviewComments: (payload) => reviews.getPrReviewThreads(payload),
    ghPostPrComment: (payload) => reviews.postPrComment(payload),
    ghSubmitPrReview: (payload) => reviews.submitPrReview(payload),
    forgeGetRepository: (payload) => reviews.getRepository(payload),
    forgeGetPrViewedFiles: (payload) => reviews.getPrViewedFiles(payload),
    forgeGetPrReviewGuide: (payload) => reviews.getPrReviewGuide(payload),
    forgeWritePrReviewGuide: (payload) =>
      reviews.writePrReviewGuide(payload, (snapshot, source) =>
        generation.generateReviewGuide(payload, snapshot, source),
      ),
    forgeSetPrFileViewed: (payload) => reviews.setPrFileViewed(payload),
    forgeEditPr: (payload) => reviews.editPr(payload),
    forgeEditPrComment: (payload) => reviews.editPrComment(payload),
    forgeCreatePr: (payload) => reviews.createPr(payload),
    forgeGetPrForBranch: (payload) => reviews.getPrForBranch(payload),
    forgeListPrs: (payload) => reviews.listPrs(payload),
    forgeListPullRequests: (payload) => reviews.listPullRequests(payload),
    forgeMergePr: (payload) => reviews.mergePr(payload),
    forgeMergePrAtHead: (payload) => reviews.mergePr(payload),
    forgeClosePr: (payload) => reviews.closePr(payload),
    forgeReopenPr: (payload) => reviews.reopenPr(payload),
    forgeMarkPrReady: (payload) => reviews.markPrReady(payload),
    forgeUpdatePrBranch: (payload) => reviews.updatePrBranch(payload),
    forgeGetPrChecks: (payload) => reviews.getPrChecks(payload),
    forgeGetPrFiles: (payload) => reviews.getPrFiles(payload),
    forgeGetPrDiff: (payload) => reviews.getPrDiff(payload),
    forgeGetPrDetails: (payload) => reviews.getPrDetails(payload),
    forgeGetPrReviewComments: (payload) => reviews.getPrReviewThreads(payload),
    forgePostPrComment: (payload) => reviews.postPrComment(payload),
    forgeSubmitPrReview: (payload) => reviews.submitPrReview(payload),
    forgeListPullRequestsInState: (payload) => reviews.listPullRequestsInState(payload),
    forgeListPrLabelCandidates: (payload) => reviews.listPrLabelCandidates(payload),
    forgeListPrReviewerCandidates: (payload) => reviews.listPrReviewerCandidates(payload),
    forgeSetPrLabels: (payload) => reviews.setPrLabels(payload),
    forgeRequestPrReviewers: (payload) => reviews.requestPrReviewers(payload),
    forgeConvertPrToDraft: (payload) => reviews.convertPrToDraft(payload),
    forgeGetPrCommitDiff: (payload) => reviews.getPrCommitDiff(payload),
    forgeSetPrReaction: (payload) => reviews.setPrReaction(payload),
    forgeSubmitPrReviewDraft: (payload) => reviews.submitPrReviewDraft(payload),
    ghListAccounts: (payload) => github.listAccounts(payload.runtime),
    ghListRepos: (payload) => github.listRepos(payload.runtime, payload.account),
    cloneRepo: (payload) => runtime.cloneRepo(payload),
    lspStart: async (payload) => {
      await lsp.start(payload);
    },
    lspStop: async (payload) => {
      await lsp.stop(payload);
    },
    lspSendMessage: (payload) => lsp.sendMessage(payload),
    discoverExternalMcpServers: (payload) => externalMcpDiscovery.discover(payload),
    probeMcpServer: (payload) => mcpProbe.probe(payload),
    controlMcpApp: (payload) => runtime.mcpAppsService.control(payload),
    beginMcpServerOauth: (payload) => mcpOAuth.begin(payload),
    controlMcpAuthentication: (payload) => runtime.mcpAuthenticationService.control(payload),
    waitMcpServerOauth: (payload) => mcpOAuth.wait(payload),
    clearMcpServerOauth: (payload) => mcpOAuth.clear(payload),
    getMcpOauthStatus: () => mcpOAuth.status(),
    scanSkills: (payload) => skills.scan(payload),
    setSkillEnabled: (payload) => skills.setEnabled(payload),
    deleteSkill: (payload) => skills.delete(payload),
    importSkills: (payload) => skills.import(payload),
    listSkillMarketplace: (payload) => skills.listMarketplace(payload),
    installMarketplaceSkill: (payload) => skills.installMarketplace(payload),
    listPlugins: (payload) => listPlugins(payload),
    pluginCatalog: (payload) => runtime.pluginCatalogService.manage(payload),
    pluginAccounts: (payload) => runtime.pluginAccountService.manage(payload),
    refreshPlugins: (payload) => {
      pluginRegistry.refresh();
      return listPlugins(payload);
    },
    hexVoice: (payload) => runtime.hexVoiceService.handle(payload),
  });
}
