package com.poracode.app.ui.home

import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.adaptive.currentWindowAdaptiveInfoV2
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.RemoteThread
import com.poracode.app.model.threads.ThreadPresentationMode
import com.poracode.app.push.PushUiState
import com.poracode.app.push.RemoteUserNotificationBanner
import com.poracode.app.session.AppSession
import com.poracode.app.session.HostPresentation
import com.poracode.app.session.browsermirror.BrowserMirrorComposition
import com.poracode.app.session.ports.PortForwardRuntime
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.threads.ThreadSessionRuntime
import com.poracode.app.storage.DeviceSettingsPreferences
import com.poracode.app.storage.HomeShortcut
import com.poracode.app.storage.HomeWorkspacePreferences
import com.poracode.app.storage.PinnedSettingsShortcut
import com.poracode.app.ui.richchat.LocalChatLinkOpener
import com.poracode.app.ui.richchat.RichChatComposerDraftStore
import com.poracode.app.ui.settings.SettingsUiComposition
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
internal fun HomeScreen(
    state: AppSession.UiState,
    userHiddenModels: JsonObject?,
    onRefreshModelVisibility: () -> Unit,
    threads: List<HostPresentation.UnifiedThreadItem>,
    onRefresh: () -> Unit,
    onAckGlobalError: (String) -> Unit,
    onReconnect: (ClientConnectionId) -> Unit,
    onSelectHost: (ClientConnectionId) -> Unit = {},
    onUnpair: () -> Unit,
    onOpenThread: (String) -> Unit,
    onCloseThread: () -> Unit,
    richChat: RichChatSessionRuntime,
    threadRuntime: ThreadSessionRuntime,
    projectRuntime: ProjectSessionRuntime,
    settingsComposition: SettingsUiComposition,
    browserMirror: BrowserMirrorComposition,
    ports: PortForwardRuntime,
    deviceSettings: DeviceSettingsPreferences,
    workspaces: HomeWorkspacePreferences,
    draftStore: RichChatComposerDraftStore,
    openExternalUrl: (String) -> Unit,
    onManageHosts: () -> Unit,
    onManageProjects: () -> Unit,
    onManagePorts: () -> Unit,
    onOpenBrowserMirror: () -> Unit,
    onOpenSchedules: () -> Unit,
    onOpenProfile: () -> Unit,
    onOpenUsage: () -> Unit,
    onOpenSettings: () -> Unit,
    onOpenPinnedSettings: (PinnedSettingsShortcut) -> Unit,
    onOpenAgentSettings: () -> Unit,
    onOpenProjectUtility: (ClientConnectionId, String, HomeProjectUtility) -> Unit,
    onOpenPullRequestReview: (ClientConnectionId, String, Long) -> Unit,
    onManageWorkspaces: () -> Unit,
    excludedProjectIds: Map<String, Set<String>>,
    selectedPresentedThreadId: String?,
    pushState: PushUiState,
    onPushAction: () -> Unit,
    visibleShortcuts: List<HomeShortcut>,
    pinnedSettingsShortcuts: List<PinnedSettingsShortcut>,
    terminalTextSizeSp: Int,
    notificationBanner: RemoteUserNotificationBanner?,
    onOpenNotification: (Long) -> Unit,
    onDismissNotification: (Long) -> Unit,
    onOpenReleaseNotes: () -> Unit = {},
    providerUsageControl: @Composable (RemoteThread?, AgentStatusEntry?, ProjectLocation?) -> Unit = { _, _, _ -> },
) {
    val deviceState by deviceSettings.state.collectAsStateWithLifecycle()
    val workspaceState by workspaces.state.collectAsStateWithLifecycle()
    val draftsMap by draftStore.drafts.collectAsStateWithLifecycle()
    val draftKeys = remember(draftsMap) { draftsMap.keys }
    val density = LocalDensity.current
    val adaptiveInfo = currentWindowAdaptiveInfoV2()
    val uiState = rememberHomeUiState()

    val workspaceInputs = remember(
        state.hostCatalog.hosts, state.hostCatalog.selectedConnectionId, state.snapshot, state.hostSnapshots,
    ) { buildHomeWorkspaceInputs(state) }
    LaunchedEffect(workspaceInputs) {
        if (workspaceInputs.isNotEmpty()) workspaces.importHosts(workspaceInputs)
    }

    val allProjectOptions = remember(
        state.hostCatalog.hosts, state.hostCatalog.selectedConnectionId, state.snapshot, state.hostSnapshots, excludedProjectIds,
    ) {
        HomeProjectFilterPresentation.options(
            state.hostCatalog.hosts, state.hostCatalog.selectedConnectionId,
            state.snapshot, state.hostSnapshots, excludedProjectIds,
        )
    }
    val unavailableProjectOptions = remember(
        state.hostCatalog.hosts, state.hostCatalog.selectedConnectionId, state.snapshot, state.hostSnapshots, excludedProjectIds,
    ) {
        HomeProjectFilterPresentation.unavailableOptions(
            state.hostCatalog.hosts, state.hostCatalog.selectedConnectionId,
            state.snapshot, state.hostSnapshots, excludedProjectIds,
        )
    }
    LaunchedEffect(allProjectOptions, threads) {
        HomeWorkspaceFilingCatalog.update(allProjectOptions, threads)
    }
    val projectOptions = remember(allProjectOptions, workspaceState, uiState.showAllWorkspaces) {
        if (uiState.showAllWorkspaces) {
            allProjectOptions
        } else {
            allProjectOptions.filter { workspaceState.includesProject(it.project.id, it.connectionId) }
        }
    }
    LaunchedEffect(projectOptions.map(HomeProjectFilterOption::id)) {
        uiState.selectedProjects = uiState.selectedProjects.intersect(
            projectOptions.mapTo(mutableSetOf()) { it.id },
        )
    }
    val workspaceThreads = remember(threads, workspaceState, uiState.showAllWorkspaces) {
        if (uiState.showAllWorkspaces) {
            threads
        } else {
            threads.filter { workspaceState.includes(it) }
        }
    }
    val threadScope = remember(workspaceThreads, uiState.searchText, uiState.selectedProjects) {
        HomeThreadListScope.from(workspaceThreads, uiState.searchText, uiState.selectedProjects)
    }
    val canStartThread = state.canSessionOperate && projectOptions.any {
        it.connectionId == state.hostCatalog.selectedConnectionId
    }

    var isDockedSidebarVisible by rememberSaveable { mutableStateOf(true) }
    var isOverlaySidebarVisible by rememberSaveable { mutableStateOf(false) }
    var isInspectorOpen by rememberSaveable { mutableStateOf(false) }
    var findToggleSeq by rememberSaveable { mutableIntStateOf(0) }
    var usesOverlaySidebar by remember { mutableStateOf(false) }
    val rootFocusRequester = remember { FocusRequester() }

    val homeScope = rememberCoroutineScope()
    var moveInFlight by remember { mutableStateOf(false) }
    var moveFailed by remember { mutableStateOf(false) }
    val moveOpenThreadToWorktree: (Boolean) -> Unit = { bringChanges ->
        val item = findOpenHomeThread(state, threads, selectedPresentedThreadId)
        val target = openProjectTarget(state)
        if (item != null && target != null && !moveInFlight) {
            moveInFlight = true
            homeScope.launch {
                val moved = moveHomeThreadToWorktree(
                    thread = item.thread, project = item.project, target = target,
                    bringChanges = bringChanges, richChat = richChat,
                    threadRuntime = threadRuntime, projectRuntime = projectRuntime,
                    onOpenThread = onOpenThread,
                )
                moveInFlight = false
                if (!moved) moveFailed = true
            }
        }
    }
    val handoffAgents = openProjectLocation(state)?.let { location ->
        val mode = if (openThread(state)?.presentationMode == "terminal") {
            ThreadPresentationMode.Terminal
        } else {
            ThreadPresentationMode.Gui
        }
        homeQuickComposeAgents(location, state.hostReplay, mode)
    }.orEmpty()

    LaunchedEffect(notificationBanner?.id) {
        val id = notificationBanner?.id ?: return@LaunchedEffect
        delay(6_000)
        onDismissNotification(id)
    }
    if (moveFailed) {
        AlertDialog(
            onDismissRequest = { moveFailed = false },
            title = { Text(stringResource(R.string.thread_lifecycle_failed)) },
            text = { Text(stringResource(R.string.thread_lifecycle_failure_generic)) },
            confirmButton = {
                TextButton(onClick = { moveFailed = false }) {
                    Text(stringResource(R.string.thread_lifecycle_close))
                }
            },
        )
    }

    val threadActionCallbacks = remember(
        state,
        workspaceState,
        excludedProjectIds,
        settingsComposition,
    ) {
        buildHomeThreadActionCallbacks(
            state = state,
            workspaceState = workspaceState,
            workspaces = workspaces,
            excludedProjectIds = excludedProjectIds,
            scope = homeScope,
            richChat = richChat,
            threadRuntime = threadRuntime,
            projectRuntime = projectRuntime,
            settingsComposition = settingsComposition,
            onSelectHost = onSelectHost,
            onRefresh = onRefresh,
            onOpenThread = onOpenThread,
            onCloseThread = onCloseThread,
            onOpenProjectUtility = onOpenProjectUtility,
            onNewThreadInWorktree = { projId, wtPath ->
                uiState.openQuickCompose(projectId = projId, worktreePath = wtPath)
            },
            onMoveFailed = { moveFailed = true },
        )
    }
    val inlineSearchApiProvider: suspend () -> com.poracode.app.transport.RemoteApiClient? =
        remember(settingsComposition) { { settingsComposition.createBoundApiClient() } }

    val failurePopupHostState = rememberHomeFailurePopups(state.globalError, state.connectionError, onAckGlobalError)
    val chatLinkOpener = rememberChatLinkOpener(
        state = state, enabled = deviceState.openGithubPullRequestsInPoracode,
        workspace = workspaceState, projectRuntime = projectRuntime,
        excludedProjectIds = excludedProjectIds, onOpenPullRequestReview = onOpenPullRequestReview,
    )
    CompositionLocalProvider(LocalChatLinkOpener provides chatLinkOpener) {
        BoxWithConstraints(
            Modifier
                .fillMaxSize()
                .focusRequester(rootFocusRequester)
                .focusable()
                .then(
                    homeKeyboardShortcutsModifier(
                        hasOpenThread = state.openThreadId != null,
                        canOperate = canStartThread,
                        onToggleSidebar = {
                            if (usesOverlaySidebar) {
                                isOverlaySidebarVisible = !isOverlaySidebarVisible
                            } else {
                                isDockedSidebarVisible = !isDockedSidebarVisible
                            }
                        },
                        onToggleInspector = { isInspectorOpen = !isInspectorOpen },
                        onNewThread = { uiState.openQuickCompose(null) },
                        onToggleFind = { findToggleSeq += 1 },
                        onOpenSettings = onOpenSettings,
                        onEscape = {
                            when {
                                uiState.showQuickCompose -> { uiState.dismissQuickCompose(); true }
                                uiState.showFullTextSearch -> { uiState.showFullTextSearch = false; true }
                                uiState.searchVisible -> { uiState.closeSearch(); true }
                                isOverlaySidebarVisible -> { isOverlaySidebarVisible = false; true }
                                isInspectorOpen -> { isInspectorOpen = false; true }
                                else -> false
                            }
                        },
                    ),
                ),
        ) {
            val imeVisible = WindowInsets.isImeVisible
            val widthBucket = maxWidth.value.toInt() / 4
            var rememberedUnobstructedHeightDp by remember(widthBucket) { mutableFloatStateOf(maxHeight.value) }
            if (!imeVisible && maxHeight.value > rememberedUnobstructedHeightDp) {
                rememberedUnobstructedHeightDp = maxHeight.value
            }
            var lastMode by remember { mutableStateOf<HomeLayoutMode?>(null) }
            val foldingHinge = remember(adaptiveInfo.windowPosture, density) {
                adaptiveInfo.windowPosture.hingeList.firstOrNull { it.isSeparating }?.let { hinge ->
                    FoldingHinge(
                        leftDp = with(density) { hinge.bounds.left.toDp().value },
                        widthDp = with(density) { hinge.bounds.width.toDp().value },
                        topDp = with(density) { hinge.bounds.top.toDp().value },
                        heightDp = with(density) { hinge.bounds.height.toDp().value },
                        isVertical = hinge.isVertical,
                        isSeparating = hinge.isSeparating,
                    )
                }
            }
            val layout = remember(
                maxWidth, maxHeight, imeVisible, rememberedUnobstructedHeightDp,
                deviceState.sidebarWidthDp, density.fontScale, foldingHinge,
            ) {
                HomeAdaptiveLayoutPolicy.resolve(
                    widthDp = maxWidth.value, heightDp = maxHeight.value,
                    preferredSidebarWidthDp = deviceState.sidebarWidthDp.takeIf { it > 0 }?.toFloat(),
                    fontScale = density.fontScale, hinge = foldingHinge,
                    unobstructedHeightDp = if (imeVisible) rememberedUnobstructedHeightDp else maxHeight.value,
                    retainingMode = if (imeVisible) lastMode else null,
                )
            }
            lastMode = layout.mode
            usesOverlaySidebar = layout.usesOverlaySidebar
            LaunchedEffect(layout.sidebarPresentation) { isOverlaySidebarVisible = false }

            val openItem = findOpenHomeThread(state, threads, selectedPresentedThreadId)
            val (openHostOnline, openHostOffline) = homeThreadConnectionStatus(state, openItem?.connectionId)
            val threadDetail: @Composable (Boolean, Boolean, (@Composable RowScope.() -> Unit)?, Modifier) -> Unit =
                { showBack, inSplitShell, leadingControls, detailModifier ->
                    HomeDetailThreadSlot(
                        state = state, userHiddenModels = userHiddenModels,
                        openItem = openItem, openHostOnline = openHostOnline, openHostOffline = openHostOffline,
                        selectedPresentedThreadId = selectedPresentedThreadId, handoffAgents = handoffAgents,
                        richChat = richChat, threadRuntime = threadRuntime, projectRuntime = projectRuntime,
                        browserMirror = browserMirror, ports = ports, draftStore = draftStore,
                        openExternalUrl = openExternalUrl, onReconnect = onReconnect,
                        onOpenThread = onOpenThread, onCloseThread = onCloseThread,
                        onMoveToWorktree = moveOpenThreadToWorktree, onOpenAgentSettings = onOpenAgentSettings,
                        onOpenBrowserMirror = onOpenBrowserMirror, onManagePorts = onManagePorts,
                        onOpenProjectUtility = onOpenProjectUtility, terminalTextSizeSp = terminalTextSizeSp,
                        layout = layout, findToggleSeq = findToggleSeq,
                        inspectorOpen = isInspectorOpen, onToggleInspector = { isInspectorOpen = !isInspectorOpen },
                        onCloseInspector = { isInspectorOpen = false },
                        preferredInspectorWidthDp = deviceState.inspectorWidthDp,
                        onCommitInspectorWidthDp = deviceSettings::setInspectorWidthDp,
                        onResetInspectorWidth = { deviceSettings.setInspectorWidthDp(0) },
                        showBack = showBack, inSplitShell = inSplitShell,
                        leadingControls = leadingControls, providerUsageControl = providerUsageControl,
                        modifier = detailModifier,
                    )
                }

            if (layout.isSplit) {
                val sidebarVisible = if (layout.usesOverlaySidebar) isOverlaySidebarVisible else isDockedSidebarVisible
                HomeSplitShell(
                    layout = layout,
                    uiState = uiState,
                    state = state,
                    workspaceState = workspaceState,
                    projectOptions = projectOptions,
                    scope = threadScope,
                    canStartThread = canStartThread,
                    onSelectWorkspace = { id ->
                        uiState.showAllWorkspaces = false
                        workspaces.selectWorkspace(id)
                    },
                    selectedPresentedThreadId = selectedPresentedThreadId,
                    draftKeys = draftKeys,
                    isSidebarVisible = sidebarVisible,
                    onSetSidebarVisible = { visible ->
                        if (layout.usesOverlaySidebar) isOverlaySidebarVisible = visible else isDockedSidebarVisible = visible
                    },
                    onCommitSidebarWidthDp = deviceSettings::setSidebarWidthDp,
                    onResetSidebarWidth = { deviceSettings.setSidebarWidthDp(0) },
                    onRefresh = onRefresh,
                    onManageHosts = onManageHosts,
                    onOpenThread = onOpenThread,
                    threadRuntime = threadRuntime,
                    settingsComposition = settingsComposition,
                    onManageProjects = onManageProjects,
                    onOpenSchedules = onOpenSchedules,
                    onOpenUsage = onOpenUsage,
                    onOpenPinnedSettings = onOpenPinnedSettings,
                    onOpenProjectUtility = onOpenProjectUtility,
                    visibleShortcuts = visibleShortcuts,
                    pinnedSettingsShortcuts = pinnedSettingsShortcuts,
                    usageDisplayMode = deviceState.usageDisplayMode,
                    actionCallbacks = threadActionCallbacks,
                ) { leadingControls ->
                    threadDetail(false, true, leadingControls, Modifier.fillMaxSize())
                }
            } else if (state.openThreadId != null) {
                threadDetail(true, false, null, Modifier.fillMaxSize())
            } else {
                ThreadListPane(
                    uiState = uiState,
                    state = state,
                    projectOptions = projectOptions,
                    scope = threadScope,
                    canStartThread = canStartThread,
                    selectedThreadId = null,
                    onRefresh = onRefresh,
                    onManageHosts = onManageHosts,
                    onOpenThread = onOpenThread,
                    onOpenProjectUtility = onOpenProjectUtility,
                    threadRuntime = threadRuntime,
                    apiClientProvider = inlineSearchApiProvider,
                    draftKeys = draftKeys,
                    actionCallbacks = threadActionCallbacks,
                    modifier = Modifier.fillMaxSize(),
                )
            }

            HomeSharedOverlays(
                uiState = uiState,
                isSplit = layout.isSplit,
                state = state,
                userHiddenModels = userHiddenModels,
                onRefreshModelVisibility = onRefreshModelVisibility,
                workspaceState = workspaceState,
                onSelectWorkspace = { id ->
                    if (id == null) {
                        uiState.showAllWorkspaces = true
                    } else {
                        uiState.showAllWorkspaces = false
                        workspaces.selectWorkspace(id)
                    }
                },
                projectOptions = projectOptions,
                unavailableProjectOptions = unavailableProjectOptions,
                workspaceThreads = workspaceThreads,
                doneCount = threadScope.done.size,
                excludedProjectIds = excludedProjectIds,
                onStopSyncingProject = { option ->
                    projectRuntime.syncPreferences.setSynced(option.connectionId, option.project.id, false)
                },
                richChat = richChat,
                threadRuntime = threadRuntime,
                projectRuntime = projectRuntime,
                settingsComposition = settingsComposition,
                pushState = pushState,
                onPushAction = onPushAction,
                visibleShortcuts = visibleShortcuts,
                pinnedSettingsShortcuts = pinnedSettingsShortcuts,
                onOpenThread = onOpenThread,
                onManageHosts = onManageHosts,
                onManageProjects = onManageProjects,
                onManagePorts = onManagePorts,
                onOpenBrowserMirror = onOpenBrowserMirror,
                onOpenSchedules = onOpenSchedules,
                onOpenProfile = onOpenProfile,
                onOpenUsage = onOpenUsage,
                onOpenSettings = onOpenSettings,
                onOpenPinnedSettings = onOpenPinnedSettings,
                onOpenProjectUtility = onOpenProjectUtility,
                onOpenPullRequestReview = onOpenPullRequestReview,
            )

            if (!layout.isSplit && state.openThreadId == null) {
                HomeFailurePopups(failurePopupHostState, Modifier.align(Alignment.BottomCenter))
            }
            HomeTopOverlays(
                notificationBanner = notificationBanner,
                onOpenNotification = onOpenNotification,
                onDismissNotification = onDismissNotification,
                failurePopupHostState = failurePopupHostState.takeIf { layout.isSplit },
                modifier = Modifier.align(Alignment.TopCenter),
            )
        }
    }
}
