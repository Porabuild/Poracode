package com.poracode.app.ui.home

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.session.AppSession
import com.poracode.app.session.threads.ThreadSessionRuntime
import com.poracode.app.storage.HomeShortcut
import com.poracode.app.storage.HomeWorkspaceState
import com.poracode.app.storage.PinnedSettingsShortcut
import com.poracode.app.storage.UsageDisplayMode
import com.poracode.app.transport.RemoteWebSocketClient
import com.poracode.app.ui.components.PanelResizeSide
import com.poracode.app.ui.components.PoracodeAdaptiveSplitShell
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodePaneHeader
import com.poracode.app.ui.components.PoracodePanelResizeHandle
import com.poracode.app.ui.settings.SettingsUiComposition
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * Adaptive two-column shell for Android tablets and unfolded foldable inner screens.
 * Supports both docked (collapsible + resizable + hinge-aware) and overlay sliding
 * sidebar modes while keeping the detail canvas mounted across toggles.
 */
@Composable
internal fun HomeSplitShell(
    layout: HomeAdaptiveLayoutPolicy,
    uiState: HomeUiState,
    state: AppSession.UiState,
    workspaceState: HomeWorkspaceState,
    projectOptions: List<HomeProjectFilterOption>,
    scope: HomeThreadListScope,
    canStartThread: Boolean,
    onSelectWorkspace: (String) -> Unit,
    selectedPresentedThreadId: String?,
    draftKeys: Set<String>,
    isSidebarVisible: Boolean,
    onSetSidebarVisible: (Boolean) -> Unit,
    onCommitSidebarWidthDp: (Int) -> Unit,
    onResetSidebarWidth: () -> Unit,
    onRefresh: () -> Unit,
    onManageHosts: () -> Unit,
    onOpenThread: (String) -> Unit,
    threadRuntime: ThreadSessionRuntime,
    settingsComposition: SettingsUiComposition,
    onManageProjects: () -> Unit,
    onOpenSchedules: () -> Unit,
    onOpenUsage: () -> Unit,
    onOpenPinnedSettings: (PinnedSettingsShortcut) -> Unit,
    onOpenProjectUtility: (ClientConnectionId, String, HomeProjectUtility) -> Unit,
    visibleShortcuts: List<HomeShortcut>,
    pinnedSettingsShortcuts: List<PinnedSettingsShortcut>,
    usageDisplayMode: UsageDisplayMode = UsageDisplayMode.Used,
    actionCallbacks: HomeThreadActionCallbacks = HomeThreadActionCallbacks(),
    detailContent: @Composable (leadingToolbarControls: @Composable RowScope.() -> Unit) -> Unit,
) {
    val colors = PoracodeTheme.colors
    var dragSidebarWidthDp by remember { mutableStateOf<Float?>(null) }

    val activeEntries = remember(scope.active) { HomeThreadListPresentation.entries(scope.active) }
    val doneEntries = remember(scope.done) { HomeThreadListPresentation.entries(scope.done) }
    val matchingProjects = remember(projectOptions, uiState.searchText) {
        filterHomeSearchProjects(projectOptions, uiState.searchText)
    }
    val agentLabels = remember(state.hostReplay.agentMergedStatuses) {
        state.hostReplay.agentMergedStatuses.values.associate { it.kind to it.label }
    }
    val footerShortcuts = remember(visibleShortcuts, pinnedSettingsShortcuts) {
        visibleShortcuts.map { SidebarFooterShortcut.Core(it) } +
            pinnedSettingsShortcuts.map { SidebarFooterShortcut.Settings(it) }
    }
    val effectiveSidebarWidthDp = (dragSidebarWidthDp ?: layout.sidebarWidthDp)
        .coerceIn(
            layout.resizableSidebarWidthRangeDp.start.coerceAtLeast(220f),
            layout.resizableSidebarWidthRangeDp.endInclusive.coerceAtLeast(220f),
        )
    val openSidebarThread: (String) -> Unit = { id ->
        if (layout.usesOverlaySidebar) onSetSidebarVisible(false)
        onOpenThread(id)
    }
    val openSidebarProject: (HomeProjectFilterOption) -> Unit = { option ->
        if (layout.usesOverlaySidebar) onSetSidebarVisible(false)
        onOpenProjectUtility(option.connectionId, option.project.id, HomeProjectUtility.Workspace)
    }
    val startNewThread: (String?) -> Unit = { projectId ->
        if (layout.usesOverlaySidebar) onSetSidebarVisible(false)
        uiState.openQuickCompose(projectId)
    }
    val openFooterShortcut: (SidebarFooterShortcut) -> Unit = { item ->
        if (layout.usesOverlaySidebar) onSetSidebarVisible(false)
        when (item) {
            is SidebarFooterShortcut.Core -> when (item.shortcut) {
                HomeShortcut.PullRequests -> uiState.projectUtilityName = HomeProjectUtility.PullRequests.name
                HomeShortcut.GithubActions -> uiState.projectUtilityName = HomeProjectUtility.GithubActions.name
                HomeShortcut.Schedules -> onOpenSchedules()
            }
            is SidebarFooterShortcut.Settings -> onOpenPinnedSettings(item.shortcut)
        }
    }

    val sidebarComposable: @Composable (Modifier) -> Unit = { sidebarModifier ->
        HomeSplitSidebar(
            state = state,
            activeEntries = activeEntries,
            doneEntries = doneEntries,
            doneCount = scope.done.size,
            matchingProjects = matchingProjects,
            selectedThreadId = selectedPresentedThreadId,
            searchText = uiState.searchText,
            onSearchTextChange = { uiState.searchText = it },
            searchTab = uiState.searchTab,
            onSelectSearchTab = { uiState.searchTab = it },
            isFiltered = uiState.selectedProjects.isNotEmpty(),
            onOpenFilter = { uiState.filterExpanded = true },
            onManageHosts = {
                if (layout.usesOverlaySidebar) onSetSidebarVisible(false)
                onManageHosts()
            },
            onOpenProject = openSidebarProject,
            onOpenFullTextSearch = {
                if (layout.usesOverlaySidebar) onSetSidebarVisible(false)
                uiState.showFullTextSearch = true
            },
            canStartThread = canStartThread,
            onStartNewThread = { startNewThread(null) },
            isProjectsAvailable = projectOptions.isNotEmpty(),
            onOpenProjects = {
                if (layout.usesOverlaySidebar) onSetSidebarVisible(false)
                onManageProjects()
            },
            onOpenMore = {
                if (layout.usesOverlaySidebar) onSetSidebarVisible(false)
                uiState.showMore = true
            },
            onOpenUsage = {
                if (layout.usesOverlaySidebar) onSetSidebarVisible(false)
                onOpenUsage()
            },
            footerShortcuts = footerShortcuts,
            onOpenFooterShortcut = openFooterShortcut,
            workspaces = workspaceState.workspaces,
            activeWorkspaceId = workspaceState.resolvedActiveId(),
            onSelectWorkspace = onSelectWorkspace,
            settingsComposition = settingsComposition,
            agentLabels = agentLabels,
            usageDisplayMode = usageDisplayMode,
            draftKeys = draftKeys,
            expandedWorktrees = uiState.expandedWorktrees,
            onToggleWorktree = uiState::toggleWorktree,
            onOpenThread = openSidebarThread,
            onRefresh = onRefresh,
            lifecycleController = threadRuntime.controller,
            actionCallbacks = actionCallbacks,
            isCompactHeight = layout.isCompactHeight,
            showCloseButton = layout.usesOverlaySidebar,
            onCloseSidebar = { onSetSidebarVisible(false) },
            modifier = sidebarModifier,
        )
    }

    val leadingControls: @Composable RowScope.() -> Unit = {
        PoracodeIconButton(
            icon = PoracodeIcons.PanelLeft,
            contentDescription = stringResource(
                if (isSidebarVisible) R.string.home_hide_sidebar else R.string.home_show_sidebar,
            ),
            onClick = { onSetSidebarVisible(!isSidebarVisible) },
            tint = if (isSidebarVisible) colors.foreground else colors.muted,
        )
        if (!isSidebarVisible) {
            PoracodeIconButton(
                icon = PoracodeIcons.SquarePen,
                contentDescription = stringResource(R.string.home_new_thread),
                onClick = { startNewThread(null) },
                enabled = canStartThread,
                tint = colors.muted,
            )
        }
    }

    val dockedVisible = layout.usesDockedSidebar && isSidebarVisible
    Box(Modifier.fillMaxSize()) {
        PoracodeAdaptiveSplitShell(
            dockedSidebarVisible = dockedVisible,
            sidebarWidthDp = if (layout.usesOverlaySidebar) layout.sidebarWidthDp.dp else effectiveSidebarWidthDp.dp,
            hingeGapDp = layout.hingeGapDp.dp,
            overlaySidebarVisible = layout.usesOverlaySidebar && isSidebarVisible,
            onDismissOverlaySidebar = { onSetSidebarVisible(false) },
            wrapDetailInPane = state.openThreadId == null,
            resizeHandle = {
                PoracodePanelResizeHandle(
                    side = PanelResizeSide.TrailingOfLeadingPanel,
                    label = stringResource(R.string.home_resize_sidebar),
                    currentWidthDp = effectiveSidebarWidthDp,
                    defaultWidthDp = layout.defaultSidebarWidthDp,
                    allowedRangeDp = layout.resizableSidebarWidthRangeDp,
                    enabled = layout.isSidebarResizable,
                    onLiveResize = { dragSidebarWidthDp = it },
                    onCommit = { committed ->
                        dragSidebarWidthDp = null
                        onCommitSidebarWidthDp(committed.toInt())
                    },
                    onReset = {
                        dragSidebarWidthDp = null
                        onResetSidebarWidth()
                    },
                )
            },
            sidebar = sidebarComposable,
        ) {
            if (state.openThreadId != null) {
                detailContent(leadingControls)
            } else {
                Column(Modifier.fillMaxSize()) {
                    PoracodePaneHeader(
                        background = colors.paneSurface,
                        horizontalPadding = 8.dp,
                        leading = leadingControls,
                        trailing = {
                            if (!isSidebarVisible) {
                                PoracodeIconButton(
                                    icon = PoracodeIcons.MoreHoriz,
                                    contentDescription = stringResource(R.string.home_more),
                                    onClick = { uiState.showMore = true },
                                    tint = colors.muted,
                                )
                            }
                        },
                    )
                    HomeSplitDetailEmptyView(
                        canStartTask = canStartThread,
                        isCompactHeight = layout.isCompactHeight,
                        workspaceState = workspaceState,
                        projects = projectOptions,
                        recentThreads = scope.active,
                        selectedConnectionId = state.hostCatalog.selectedConnectionId?.value,
                        hostOnline = state.socketState == RemoteWebSocketClient.ConnectionState.Online,
                        gitSummaries = state.hostReplay.gitSummariesByThread,
                        gitSummaryByTarget = state.hostReplay.gitSummaryByTarget,
                        agentLabels = agentLabels,
                        draftKeys = draftKeys,
                        lifecycleController = threadRuntime.controller,
                        canOperateThreads = state.canSessionOperate,
                        onStartNewTask = { startNewThread(null) },
                        onStartTaskInProject = { option -> startNewThread(option.project.id) },
                        onOpenProject = { option ->
                            onOpenProjectUtility(
                                option.connectionId,
                                option.project.id,
                                HomeProjectUtility.Workspace,
                            )
                        },
                        onOpenThread = onOpenThread,
                        threadActionExtras = actionCallbacks,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }
}
