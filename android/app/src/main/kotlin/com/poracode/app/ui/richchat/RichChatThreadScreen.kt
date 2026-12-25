package com.poracode.app.ui.richchat

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.ProjectFileEntry
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.model.RemoteGitSummary
import com.poracode.app.model.RemoteProject
import com.poracode.app.model.RemoteThread
import com.poracode.app.model.ThreadConfig
import com.poracode.app.protocol.ThreadPresentationPolicy
import com.poracode.app.session.browsermirror.BrowserMirrorComposition
import com.poracode.app.session.ports.PortForwardRuntime
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.session.projects.ProjectWorkspaceController
import com.poracode.app.session.richchat.RichChatOperationResult
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.threads.ThreadLifecycleController
import com.poracode.app.ui.components.rememberPredictiveBackModifier
import com.poracode.app.ui.home.HomeProjectUtility
import com.poracode.app.ui.home.canMoveThreadToWorktree
import com.poracode.app.ui.sidechat.SideChatSessionStore
import com.poracode.app.ui.terminal.RichTerminalControlsDock
import com.poracode.app.ui.terminal.RichTerminalPane
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun RichChatThreadScreen(
    runtime: RichChatSessionRuntime,
    userHiddenModels: kotlinx.serialization.json.JsonObject? = null,
    threadLifecycleController: ThreadLifecycleController,
    thread: RemoteThread?,
    /** The live catalog row; a resume relaunch is admitted against it, never the history read. */
    catalogThread: RemoteThread? = null,
    agentStatus: AgentStatusEntry?,
    projectLocation: ProjectLocation?,
    canOperate: Boolean,
    showBack: Boolean,
    onBack: () -> Unit,
    onOpenAgentSettings: () -> Unit,
    gitSummary: RemoteGitSummary?,
    mentionThreads: List<RemoteThread> = emptyList(),
    workspaceController: ProjectWorkspaceController? = null,
    workspaceTarget: ProjectWorkspaceTarget? = null,
    terminalTextSizeSp: Int = 13,
    forksSupported: Boolean = false,
    onOpenThread: (String) -> Unit = {},
    onOpenWorkspaceGit: () -> Unit = {},
    onMoveToWorktree: ((Boolean) -> Unit)? = null,
    onShowRepositories: (() -> Unit)? = null,
    /** False when the move opens a sheet that asks by itself. */
    confirmsMove: Boolean = true,
    handoffAgents: List<AgentStatusEntry> = emptyList(),
    onOpenProjectUtility: (HomeProjectUtility) -> Unit = {},
    projectName: String? = null, hostName: String? = null, hostOnline: Boolean = false,
    /** Selected host has no live connection; drives the in-thread Reconnect retry. */
    hostOffline: Boolean = false,
    onReconnect: () -> Unit = {},
    project: RemoteProject? = null,
    projectRuntime: ProjectSessionRuntime? = null,
    browserMirror: BrowserMirrorComposition? = null,
    ports: PortForwardRuntime? = null,
    openExternalUrl: (String) -> Unit = {},
    onOpenBrowserMirror: () -> Unit = {},
    onManagePorts: () -> Unit = {},
    draftStore: RichChatComposerDraftStore? = null,
    draftKey: String? = null,
    leadingToolbarControls: (@Composable RowScope.() -> Unit)? = null,
    inSplitShell: Boolean = false,
    tabletopTopHeightDp: Float = 0f,
    tabletopHingeHeightDp: Float = 0f,
    findToggleSeq: Int = 0,
    inspectorOpen: Boolean = false,
    onToggleInspector: () -> Unit = {},
    onCloseInspector: () -> Unit = {},
    preferredInspectorWidthDp: Int = 0,
    onCommitInspectorWidthDp: (Int) -> Unit = {},
    onResetInspectorWidth: () -> Unit = {},
    modifier: Modifier = Modifier,
    providerUsageControl: @Composable (RemoteThread?, AgentStatusEntry?, ProjectLocation?) -> Unit = { _, _, _ -> },
) {
    val state by runtime.chat.state.collectAsStateWithLifecycle()
    val checkpointState by runtime.checkpoints.state.collectAsStateWithLifecycle()
    val sessionActionsState by runtime.sessionActions.state.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val threadId = state.selection?.threadId ?: thread?.id.orEmpty()
    val resolvedDraftKey = draftKey ?: threadId
    val isTerminalThread = ThreadPresentationPolicy.isTerminal(thread?.presentationMode)
    val initialConfiguration = thread?.config ?: ThreadConfig()

    var draft by rememberSaveable(resolvedDraftKey) {
        mutableStateOf(draftStore?.get(resolvedDraftKey).orEmpty())
    }
    val findState = rememberRichChatFindState(resolvedDraftKey, state.transcript?.itemsInOrder.orEmpty())
    LaunchedEffect(findToggleSeq) {
        if (findToggleSeq > 0) findState.toggle()
    }
    var activeInspectorTab by rememberSaveable(resolvedDraftKey) { mutableStateOf(RichChatRightPanelTab.Info) }
    var composerConfiguration by rememberSaveable(resolvedDraftKey, stateSaver = threadConfigSaver) {
        mutableStateOf(initialConfiguration)
    }
    var baseConfiguration by rememberSaveable(resolvedDraftKey, stateSaver = threadConfigSaver) {
        mutableStateOf(initialConfiguration)
    }
    var attachments by rememberSaveable(resolvedDraftKey, stateSaver = attachmentSaver) { mutableStateOf(emptyList()) }
    var queuedSegments by rememberSaveable(resolvedDraftKey, stateSaver = promptSegmentsSaver) { mutableStateOf(emptyList()) }
    var pendingUploads by remember(resolvedDraftKey) { mutableIntStateOf(0) }
    val uploading = pendingUploads > 0
    var attachmentError by rememberSaveable(resolvedDraftKey) { mutableStateOf<AttachmentUiError?>(null) }
    var workspaceFiles by remember(resolvedDraftKey) { mutableStateOf(emptyList<ProjectFileEntry>()) }

    // Single PredictiveBackHandler for the thread: dismisses Find, then Inspector, then exits.
    val backModifier = rememberPredictiveBackModifier(
        enabled = findState.open || inspectorOpen || showBack,
        onBack = {
            when {
                findState.open -> findState.onClose()
                inspectorOpen -> onCloseInspector()
                showBack -> onBack()
            }
        },
    )

    val currentThreadForComposer = RichChatResumePlanner.threadForComposer(
        catalogThread,
        thread ?: mentionThreads.firstOrNull { it.id == state.selection?.threadId },
    )
    val resume = rememberRichChatThreadResume(
        runtime, threadId, catalogThread, threadLifecycleController, projectLocation,
    )
    val isTurnActive = resume.isTurnActive(state, currentThreadForComposer)
    val canInterruptSettledWork = RichChatRuntimeInfo.hasSettledForegroundWork(
        status = currentThreadForComposer?.status,
        hasLiveDelegatedAgent = RichChatRuntimeInfo
            .liveDelegatedAgents(state.transcript?.itemsInOrder.orEmpty())
            .isNotEmpty(),
        hasBackgroundTasks = !state.backgroundTasks.isNullOrEmpty(),
    )
    val sending = "send" in state.activeOperations
    val refreshing = "history" in state.activeOperations
    val mutating = state.activeOperations.any { it != "history" && it != "older" }
    val title = thread?.title?.ifBlank { null } ?: stringResource(R.string.rich_chat_conversation)
    var pendingTruncateItemId by rememberSaveable(resolvedDraftKey) { mutableStateOf<String?>(null) }
    var pendingRevertItemId by rememberSaveable(resolvedDraftKey) { mutableStateOf<String?>(null) }
    val fileDownloadSnackbarHost = remember { SnackbarHostState() }
    var showCloseDialog by rememberSaveable(resolvedDraftKey) { mutableStateOf(false) }
    var pendingMoveBringChanges by rememberSaveable(resolvedDraftKey) { mutableStateOf<Boolean?>(null) }
    var showHandoff by rememberSaveable(resolvedDraftKey) { mutableStateOf(false) }
    var showPhoneThreadInfo by rememberSaveable(resolvedDraftKey) { mutableStateOf(false) }
    var showPhoneSideChat by rememberSaveable(resolvedDraftKey) { mutableStateOf(false) }
    var showAgentVision by rememberSaveable(resolvedDraftKey) { mutableStateOf(false) }
    var openPromptRailSeq by remember(resolvedDraftKey) { mutableIntStateOf(0) }
    val transferSupport = rememberThreadTransferSupport(threadId)
    val openBackgroundTask = rememberRichChatBackgroundTaskDetails(runtime, state, sessionActionsState.actionIds, canOperate, scope)
    val canMutate = canOperate && state.selection != null && !mutating && !refreshing
    var forkIntent by rememberSaveable(
        resolvedDraftKey,
        state.selection?.host?.connectionId,
        state.selection?.host?.bindingGeneration,
        stateSaver = RichChatForkIntent.Saver,
    ) { mutableStateOf<RichChatForkIntent?>(null) }
    val canFork = canMutate && forksSupported && thread?.status in listOf("idle", "inactive", "error")
    val forkBoundaryItemId = thread?.forkedFrom?.get("throughItemId")?.jsonPrimitive?.contentOrNull
    val requestFork: ((String) -> Unit)? = if (canFork) { anchor ->
        forkIntent = RichChatForkIntent(threadId, anchor, title)
    } else null
    val closeThreadLabel = stringResource(R.string.rich_chat_close_thread)
    val canConfigure = canOperate && agentStatus != null &&
        (thread?.canResumeWithConfig == true || thread?.status == "launching")
    val resumePlan = resume.plan(
        currentThreadForComposer,
        state,
        canOperate && !uploading,
        composerEmpty = draft.isBlank() && queuedSegments.isEmpty() && attachments.isEmpty(),
    )

    RichChatThreadEffects(
        runtime = runtime, state = state, checkpointState = checkpointState,
        sessionActionsState = sessionActionsState, thread = thread, draft = draft,
        projectLocation = projectLocation, workspaceController = workspaceController,
        workspaceTarget = workspaceTarget, composerConfiguration = composerConfiguration,
        baseConfiguration = baseConfiguration, onWorkspaceFilesChange = { workspaceFiles = it },
        onConfigurationSynchronized = { nextComposer, nextBase ->
            composerConfiguration = nextComposer
            baseConfiguration = nextBase
        },
    )

    fun submitComposer(queueInsteadOfSteer: Boolean) {
        val rowAtSubmit = currentThreadForComposer
        scope.launch {
            val result = submitRichChatComposer(
                runtime = runtime, draft = draft, configuration = composerConfiguration,
                queuedSegments = queuedSegments, attachments = attachments,
                isTurnActive = isTurnActive,
                activeRequest = state.transcript?.openRequests?.firstOrNull(),
                queueInsteadOfSteer = queueInsteadOfSteer,
            ).also { resume.settle(it, rowAtSubmit) }
            if (result is RichChatOperationResult.Success) {
                draft = ""
                draftStore?.clear(resolvedDraftKey)
                attachments = emptyList()
                queuedSegments = emptyList()
            }
        }
    }

    RichChatForkDialogHost(runtime, forkIntent, canFork, { forkIntent = null }, onOpenThread)
    RichChatMoveAndHandoffOverlays(
        pendingMoveBringChanges = pendingMoveBringChanges, onDismissMove = { pendingMoveBringChanges = null },
        onConfirmMove = { bringChanges -> onMoveToWorktree?.invoke(bringChanges) },
        showHandoff = showHandoff, thread = thread, transcriptItems = state.transcript?.itemsInOrder.orEmpty(),
        agentStatus = agentStatus, handoffAgents = handoffAgents, controller = threadLifecycleController,
        onDismissHandoff = { showHandoff = false }, onOpenThread = onOpenThread,
    )
    RichChatThreadParityOverlays(
        showPhoneThreadInfo = showPhoneThreadInfo, showPhoneSideChat = showPhoneSideChat,
        showAgentVision = showAgentVision, threadId = threadId, thread = thread, project = project,
        projectName = projectName, projectLocation = projectLocation, gitSummary = gitSummary,
        agentStatus = agentStatus, canOperate = canOperate, runtime = runtime,
        threadLifecycleController = threadLifecycleController, fallbackConfig = composerConfiguration,
        onOpenAgentSettings = onOpenAgentSettings, onOpenBackgroundTask = openBackgroundTask,
        onTransferToComposer = { text ->
            draft = if (draft.isBlank()) text else "$draft\n$text"
            draftStore?.set(resolvedDraftKey, draft)
        },
        onOpenThread = onOpenThread,
        onDismissPhoneThreadInfo = { showPhoneThreadInfo = false },
        onDismissPhoneSideChat = { showPhoneSideChat = false },
        onDismissAgentVision = { showAgentVision = false },
        projectRuntime = projectRuntime, workspaceTarget = workspaceTarget,
    )
    RichChatThreadSurface(
        modifier = modifier.then(backModifier),
        hasComposer = !isTerminalThread,
        gitSummary = gitSummary,
        contextUsage = state.transcript?.contextUsage,
        onOpenWorkspaceGit = onOpenWorkspaceGit,
        providerUsageControl = { providerUsageControl(thread, agentStatus, projectLocation) },
        auxiliaryControls = {
            RichChatCompactRuntimeDock(
                runtime = runtime,
                agentStatus = agentStatus,
                projectLocation = projectLocation,
                canOperate = canOperate,
                onOpenAgentSettings = onOpenAgentSettings,
                fallbackConfig = composerConfiguration,
                gitSummary = gitSummary,
                onGitClick = onOpenWorkspaceGit,
                threadKey = resolvedDraftKey,
                providerUsageControl = { providerUsageControl(thread, agentStatus, projectLocation) },
            )
        },
        urgentControls = {
            RichChatUrgentControlsOverlay(
                runtime = runtime,
                requests = state.transcript?.openRequests.orEmpty(),
                pendingSteer = state.transcript?.pendingSteer,
                selection = state.selection,
                canOperate = canOperate,
                busy = mutating || refreshing,
                onOpenInspectorInfo = { activeInspectorTab = RichChatRightPanelTab.Info },
            )
        },
        tabletopBottomControls = if (isTerminalThread) {
            {
                RichTerminalControlsDock(
                    runtime = runtime,
                    canOperate = canOperate,
                    projectLocation = projectLocation,
                )
            }
        } else null,
        threadKey = resolvedDraftKey,
        containerColor = if (inSplitShell) PoracodeTheme.colors.paneSurface else PoracodeTheme.colors.background,
        snackbarHost = { SnackbarHost(fileDownloadSnackbarHost) },
        inSplitShell = inSplitShell,
        tabletopTopHeightDp = tabletopTopHeightDp,
        tabletopHingeHeightDp = tabletopHingeHeightDp,
        inspectorOpen = inspectorOpen,
        inspectorShowsInfo = activeInspectorTab == RichChatRightPanelTab.Info,
        onCloseInspector = onCloseInspector,
        preferredInspectorWidthDp = preferredInspectorWidthDp,
        onCommitInspectorWidthDp = onCommitInspectorWidthDp,
        onResetInspectorWidth = onResetInspectorWidth,
        inspectorContent = { panelWidthDp ->
            RichChatRightPanel(
                panelWidthDp = panelWidthDp, threadId = threadId, thread = thread,
                project = project, projectName = projectName, projectLocation = projectLocation,
                workspaceTarget = workspaceTarget, gitSummary = gitSummary, agentStatus = agentStatus,
                canOperate = canOperate, terminalTextSizeSp = terminalTextSizeSp,
                runtime = runtime, projectRuntime = projectRuntime, browserMirror = browserMirror,
                ports = ports, openExternalUrl = openExternalUrl,
                onOpenProjectUtility = onOpenProjectUtility, onOpenBrowserMirror = onOpenBrowserMirror,
                onManagePorts = onManagePorts, onOpenAgentSettings = onOpenAgentSettings,
                onOpenBackgroundTask = openBackgroundTask,
                onTransferSideChat = { text ->
                    draft = if (draft.isBlank()) text else "$draft\n$text"
                    draftStore?.set(resolvedDraftKey, draft)
                },
                onClose = onCloseInspector,
                activeTab = activeInspectorTab,
                onSelectTab = { activeInspectorTab = it },
                isTerminalThread = isTerminalThread,
                fallbackConfig = composerConfiguration,
                threadLifecycleController = threadLifecycleController,
                onOpenThread = onOpenThread,
            )
        },
        topBar = { capability ->
            RichChatThreadTopBar(
                title = title, agentLabel = agentStatus?.label, thread = thread,
                showBack = showBack, hasSelection = state.selection != null,
                refreshing = refreshing, mutating = mutating, canMutate = canMutate,
                closeThreadLabel = closeThreadLabel, runtime = runtime,
                threadLifecycleController = threadLifecycleController, projectLocation = projectLocation,
                onBack = onBack, onShowCloseDialog = { showCloseDialog = true },
                onOpenProjectUtility = onOpenProjectUtility, onOpenWorkspaceGit = onOpenWorkspaceGit,
                onForkThread = state.transcript?.completedTurns?.lastOrNull()?.anchorItemId?.let { anchor ->
                    requestFork?.let { fork -> { fork(anchor) } }
                },
                onShowRepositories = onShowRepositories,
                onMoveToWorktree = if (onMoveToWorktree != null && canMutate && canMoveThreadToWorktree(thread)) {
                    { if (confirmsMove) pendingMoveBringChanges = it else onMoveToWorktree(it) }
                } else null,
                onContinueInProvider = if (canMutate && thread != null && handoffAgents.any { isHandoffCandidate(thread, it) }) {
                    { showHandoff = true }
                } else null,
                projectName = projectName, hostName = hostName, hostOnline = hostOnline,
                leadingAccessory = leadingToolbarControls, applyStatusBarsPadding = !inSplitShell,
                showInspectorToggle = capability.supportsInspector, inspectorOpen = inspectorOpen,
                onToggleInspector = onToggleInspector, onToggleFind = findState.toggle,
                onOpenThreadInfo = { showPhoneThreadInfo = true },
                onOpenPrompts = { openPromptRailSeq += 1 },
                onOpenAgentVision = { showAgentVision = true },
                onNewThreadInWorktree = thread?.worktreePath?.takeIf { it.isNotBlank() && canMutate }?.let { wtPath ->
                    { launchThreadInWorktree(scope, thread, wtPath, composerConfiguration, threadLifecycleController, onOpenThread) }
                },
                transferDestinations = transferSupport.destinations,
                onTransfer = transferSupport.onTransfer,
            )
        },
        bottomBar = {
            if (!isTerminalThread) {
                RichChatThreadComposerSection(
                    userHiddenModels = userHiddenModels, runtime = runtime, contextKey = resolvedDraftKey,
                    sessionActionOwnerKey = RichChatUiLogic.sessionActionOwnerKey(currentThreadForComposer),
                    canOperate = canOperate, enabled = canOperate && state.selection != null && !refreshing,
                    draft = draft, attachments = attachments, sending = sending, uploading = uploading,
                    errorText = attachmentError?.let { stringResource(it.messageRes()) },
                    configuration = composerConfiguration, agentStatus = agentStatus, canConfigure = canConfigure,
                    currentThread = currentThreadForComposer, followUpQueue = state.transcript?.followUpQueue,
                    mentionItems = state.transcript?.itemsInOrder.orEmpty(), workspaceFiles = workspaceFiles,
                    mentionThreads = mentionThreads, isTurnActive = isTurnActive,
                    canInterruptSettledWork = canInterruptSettledWork, queuedSegments = queuedSegments,
                    sessionActionIds = if (state.selection != null) sessionActionsState.actionIds else null,
                    sessionActionsState = sessionActionsState,
                    onSessionActionInvoke = runtime.sessionActions::invoke,
                    onSessionActionRefreshInventory = { scope.launch { runtime.sessionActions.refreshInventory() } },
                    onInsertIntoComposer = { suggestion ->
                        val next = if (draft.isBlank()) suggestion else "$draft\n$suggestion"
                        draft = next
                        draftStore?.set(resolvedDraftKey, next)
                    },
                    onDraftChange = { next ->
                        draft = next
                        draftStore?.set(resolvedDraftKey, next)
                    },
                    onConfigurationChange = { composerConfiguration = it },
                    onQueueSegment = { segment -> if (queuedSegments.none { it == segment }) queuedSegments += segment },
                    onRemoveSegment = { segment -> queuedSegments = queuedSegments.filterNot { it == segment } },
                    onAttachmentUri = { uri ->
                        uploadAttachment(
                            uri, context, runtime, scope,
                            onStart = { pendingUploads += 1; attachmentError = null },
                            onFinish = { pendingUploads -= 1 },
                            onFailure = { attachmentError = it },
                            onSuccess = { attachments = attachments + it },
                        )
                    },
                    onRemoveAttachment = { target -> attachments = attachments - target },
                    onCameraUnavailable = { attachmentError = AttachmentUiError.CameraUnavailable },
                    onSend = { submitComposer(queueInsteadOfSteer = false) },
                    onQueueSend = { submitComposer(queueInsteadOfSteer = true) },
                    onInterrupt = { scope.launch { runtime.chat.interrupt() } },
                    resumePlan = resumePlan,
                    onResume = { resume.resume(resumePlan, composerConfiguration, state, currentThreadForComposer) },
                )
            }
        },
    ) { padding, layout ->
        if (isTerminalThread) {
            RichTerminalPane(
                runtime = runtime,
                canOperate = canOperate,
                projectLocation = projectLocation,
                textSizeSp = terminalTextSizeSp,
                applyNavigationBarsPadding = !inSplitShell,
                showControls = tabletopTopHeightDp <= 0f,
                modifier = Modifier.padding(padding),
            )
            return@RichChatThreadSurface
        }
        Column(Modifier.fillMaxSize().padding(padding).then(layout.backdrop)) {
            if (findState.open) {
                RichChatFindBar(
                    query = findState.query,
                    matchCount = findState.matchCount,
                    currentMatchIndex = findState.currentMatchIndex,
                    onQueryChange = findState.onQueryChange,
                    onPrevious = findState.onPrevious,
                    onNext = findState.onNext,
                    onClose = findState.onClose,
                    matchCase = findState.matchCase,
                    onToggleMatchCase = findState.onToggleMatchCase,
                )
            }
            RichChatForkOrigin(thread, onOpenThread)
            RichChatThreadTranscriptArea(
                state = state, checkpointFailure = checkpointState.failure, layout = layout,
                runtime = runtime, threadId = threadId, threadKey = resolvedDraftKey,
                activeFindMatchItemId = findState.activeMatchItemId,
                findQuery = if (findState.open) findState.query else "",
                findMatchCase = findState.matchCase,
                findBarOpen = findState.open,
                openPromptRailSeq = openPromptRailSeq,
                onAskInSideChat = if (threadId.isNotBlank()) {
                    { excerpt ->
                        SideChatSessionStore.seedQuestion(threadId, excerpt)
                        if (layout.compact) {
                            showPhoneSideChat = true
                        } else {
                            activeInspectorTab = RichChatRightPanelTab.SideChat
                            if (!inspectorOpen) onToggleInspector()
                        }
                    }
                } else null,
                agentStatus = agentStatus,
                projectLocation = projectLocation, canOperate = canOperate, hostOffline = hostOffline,
                onReconnect = onReconnect, onOpenAgentSettings = onOpenAgentSettings,
                onTruncateItem = { pendingTruncateItemId = it }, onRevertItem = { pendingRevertItemId = it },
                requestFork = requestFork, forkBoundaryItemId = forkBoundaryItemId,
                fileDownloadSnackbarHost = fileDownloadSnackbarHost, scope = scope,
                afterBanners = {
                    RichChatThreadConfirmDialogs(
                        runtime = runtime, scope = scope, pendingTruncateItemId = pendingTruncateItemId,
                        pendingRevertItemId = pendingRevertItemId, showCloseDialog = showCloseDialog,
                        mutating = mutating, transcriptItems = state.transcript?.itemsInOrder.orEmpty(),
                        selectionThreadId = state.selection?.threadId, onBack = onBack,
                        onDismissTruncate = { pendingTruncateItemId = null },
                        onDismissRevert = { pendingRevertItemId = null },
                        onDismissClose = { showCloseDialog = false },
                    )
                },
            )
        }
    }
}
