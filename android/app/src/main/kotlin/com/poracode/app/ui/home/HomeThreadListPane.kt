package com.poracode.app.ui.home

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.GitSummaryTargetKey
import com.poracode.app.model.RemoteGitSummary
import com.poracode.app.session.AppSession
import com.poracode.app.session.threads.ThreadLifecycleController
import com.poracode.app.session.threads.ThreadSessionRuntime
import com.poracode.app.transport.RemoteApiClient
import com.poracode.app.transport.RemoteWebSocketClient
import com.poracode.app.ui.GitSummaryResolver
import com.poracode.app.ui.components.BrandWordmark
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.ErrorStateView
import com.poracode.app.ui.components.LoadingStateView
import com.poracode.app.ui.components.PoracodeHazeHost
import com.poracode.app.ui.components.PoracodeHomeHeader
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.rememberPredictiveBackModifier
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun ThreadListPane(
    uiState: HomeUiState,
    state: AppSession.UiState,
    projectOptions: List<HomeProjectFilterOption>,
    scope: HomeThreadListScope,
    canStartThread: Boolean,
    selectedThreadId: String?,
    onRefresh: () -> Unit,
    onManageHosts: () -> Unit,
    onOpenThread: (String) -> Unit,
    onOpenProjectUtility: (ClientConnectionId, String, HomeProjectUtility) -> Unit,
    threadRuntime: ThreadSessionRuntime,
    apiClientProvider: (suspend () -> RemoteApiClient?)? = null,
    draftKeys: Set<String> = emptySet(),
    actionCallbacks: HomeThreadActionCallbacks = HomeThreadActionCallbacks(),
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    val visibleItems = scope[uiState.statusFilter]
    val entries = remember(visibleItems, uiState.statusFilter) {
        if (uiState.statusFilter == HomeThreadStatusFilter.Done) {
            visibleItems.map { HomeThreadListEntry.Thread(it) }
        } else {
            HomeThreadListPresentation.entries(visibleItems)
        }
    }
    val matchingProjects = remember(projectOptions, uiState.searchText) {
        filterHomeSearchProjects(projectOptions, uiState.searchText)
    }
    val isSearching = uiState.searchText.isNotBlank()
    val isOffline = state.hostCatalog.hosts.isNotEmpty() &&
        state.socketState != RemoteWebSocketClient.ConnectionState.Online
    val isFiltered = uiState.selectedProjects.isNotEmpty() ||
        uiState.statusFilter == HomeThreadStatusFilter.Done ||
        uiState.showAllWorkspaces
    val agentLabels = remember(state.hostReplay.agentMergedStatuses) {
        state.hostReplay.agentMergedStatuses.values.associate { it.kind to it.label }
    }
    val messageSearchState = rememberInlineMessageSearch(
        query = uiState.searchText,
        enabled = isSearching && state.canSessionRead,
        apiClientProvider = apiClientProvider,
    )
    val searchBackModifier = rememberPredictiveBackModifier(
        enabled = uiState.searchVisible,
        onBack = uiState::closeSearch,
    )

    PoracodeHazeHost { backdrop ->
        Box(modifier = modifier.background(colors.background).then(searchBackModifier)) {
            Column(Modifier.fillMaxSize().then(backdrop)) {
                PoracodeHomeHeader(
                    title = {
                        BrandWordmark(
                            style = PoracodeTextStyles.headerTitle,
                            color = colors.foreground,
                            isHeading = true,
                        )
                    },
                    trailing = {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            if (isOffline) {
                                PoracodeIconButton(
                                    icon = PoracodeIcons.CloudOff,
                                    contentDescription = stringResource(R.string.home_offline_status),
                                    onClick = onManageHosts,
                                    tint = colors.warning,
                                )
                            }
                            PoracodeIconButton(
                                icon = PoracodeIcons.FilterList,
                                contentDescription = stringResource(R.string.home_filter_threads),
                                onClick = { uiState.filterExpanded = true },
                                tint = if (isFiltered) colors.accent else colors.muted,
                            )
                        }
                    },
                )
                when {
                    entries.isNotEmpty() || isSearching -> HomeThreadEntryList(
                        entries = entries,
                        isSearching = isSearching,
                        searchTab = uiState.searchTab,
                        onSelectSearchTab = { uiState.searchTab = it },
                        matchingProjects = matchingProjects,
                        canSearchMessages = isSearching && state.canSessionRead,
                        messageSearchState = messageSearchState,
                        selectedThreadId = selectedThreadId,
                        selectedConnectionId = state.hostCatalog.selectedConnectionId,
                        hostOnline = state.socketState == RemoteWebSocketClient.ConnectionState.Online,
                        gitSummaries = state.hostReplay.gitSummariesByThread,
                        gitSummaryByTarget = state.hostReplay.gitSummaryByTarget,
                        agentLabels = agentLabels,
                        draftKeys = draftKeys,
                        expandedWorktrees = uiState.expandedWorktrees,
                        onToggleWorktree = uiState::toggleWorktree,
                        onOpenThread = onOpenThread,
                        onOpenProject = { option ->
                            onOpenProjectUtility(
                                option.connectionId,
                                option.project.id,
                                HomeProjectUtility.Workspace,
                            )
                        },
                        onOpenFullTextSearch = { uiState.showFullTextSearch = true },
                        lifecycleController = threadRuntime.controller,
                        canOperateThreads = state.canSessionOperate,
                        actionCallbacks = actionCallbacks,
                        modifier = Modifier.weight(1f),
                    )
                    visibleItems.isEmpty() && isFiltered -> {
                        EmptyStateView(
                            title = stringResource(R.string.home_no_matching_threads),
                            message = stringResource(R.string.home_no_matching_threads_message),
                            modifier = Modifier.weight(1f),
                        )
                    }
                    state.projectsLoadState == AppSession.LoadState.Loading ||
                        state.projectsLoadState == AppSession.LoadState.Idle -> {
                        LoadingStateView(
                            stringResource(R.string.loading_conversations),
                            modifier = Modifier.weight(1f),
                        )
                    }
                    state.projectsLoadState == AppSession.LoadState.Failed -> {
                        ErrorStateView(
                            message = state.projectsLoadError
                                ?: stringResource(R.string.failed_load_projects),
                            onRetry = onRefresh,
                            modifier = Modifier.weight(1f),
                        )
                    }
                    else -> {
                        EmptyStateView(
                            title = stringResource(R.string.no_conversations_title),
                            message = stringResource(R.string.no_conversations_message),
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }

            HomeActionDock(
                newThreadEnabled = canStartThread,
                searchVisible = uiState.searchVisible,
                searchText = uiState.searchText,
                onSearchTextChange = { uiState.searchText = it },
                onToggleSearch = {
                    if (uiState.searchVisible) uiState.closeSearch() else uiState.searchVisible = true
                },
                onNewThread = { uiState.openQuickCompose(null) },
                onMore = { uiState.showMore = true },
                draftPreview = uiState.quickComposeDraft,
                onQuickSendDraft = {
                    uiState.openQuickCompose(projectId = null, autoSubmit = true)
                },
                modifier = Modifier.align(Alignment.BottomCenter),
            )
        }
    }
}

@Composable
private fun HomeThreadEntryList(
    entries: List<HomeThreadListEntry>,
    isSearching: Boolean,
    searchTab: HomeSearchTab,
    onSelectSearchTab: (HomeSearchTab) -> Unit,
    matchingProjects: List<HomeProjectFilterOption>,
    canSearchMessages: Boolean,
    messageSearchState: InlineMessageSearchState,
    selectedThreadId: String?,
    selectedConnectionId: ClientConnectionId?,
    hostOnline: Boolean,
    gitSummaries: Map<String, RemoteGitSummary>,
    gitSummaryByTarget: Map<GitSummaryTargetKey, RemoteGitSummary>,
    agentLabels: Map<String, String>,
    draftKeys: Set<String>,
    expandedWorktrees: Set<String>,
    onToggleWorktree: (String) -> Unit,
    onOpenThread: (String) -> Unit,
    onOpenProject: (HomeProjectFilterOption) -> Unit,
    onOpenFullTextSearch: () -> Unit,
    lifecycleController: ThreadLifecycleController,
    canOperateThreads: Boolean,
    actionCallbacks: HomeThreadActionCallbacks,
    modifier: Modifier = Modifier,
) {
    val selectedConnectionValue = selectedConnectionId?.value
    val showThreadRows = !isSearching ||
        searchTab == HomeSearchTab.All ||
        searchTab == HomeSearchTab.Threads
    val gapEntryId = remember(entries) { HomeThreadListPresentation.pinnedGapEntryId(entries) }
    LazyColumn(
        modifier = modifier,
        contentPadding = PaddingValues(
            start = PoracodeMetrics.pageInline,
            top = 4.dp,
            end = PoracodeMetrics.pageInline,
            bottom = HomeFloatingDockClearance,
        ),
        verticalArrangement = Arrangement.spacedBy(PoracodeMetrics.rowGap),
    ) {
        if (isSearching) {
            homeSearchSupplementaryItems(
                searchTab = searchTab,
                onSelectSearchTab = onSelectSearchTab,
                matchingProjects = matchingProjects,
                canSearchMessages = canSearchMessages,
                messageSearchState = messageSearchState,
                selectedConnectionId = selectedConnectionId,
                hasMatchingThreads = entries.isNotEmpty(),
                onOpenProject = onOpenProject,
                onOpenMessageThread = onOpenThread,
                onOpenFullTextSearch = onOpenFullTextSearch,
            )
        }
        if (showThreadRows) {
            items(
                entries,
                key = { it.id },
                contentType = { entry ->
                    when (entry) {
                        is HomeThreadListEntry.Thread -> "thread"
                        is HomeThreadListEntry.Worktree -> "worktree"
                    }
                },
            ) { entry ->
                if (entry.id == gapEntryId) PinnedThreadsGap()
                when (entry) {
                    is HomeThreadListEntry.Thread -> {
                        val sameHost = entry.item.connectionId.value == selectedConnectionValue
                        HomeThreadRowWithActions(
                            item = entry.item,
                            grouped = false,
                            selected = entry.item.id == selectedThreadId,
                            gitSummary = if (sameHost) {
                                GitSummaryResolver.forThread(entry.item.thread, gitSummaries, gitSummaryByTarget)
                            } else {
                                null
                            },
                            agentLabel = if (sameHost) agentLabels[entry.item.thread.agentKind] else null,
                            online = sameHost && hostOnline,
                            hasDraft = entry.item.id in draftKeys,
                            lifecycleController = lifecycleController,
                            canOperateThreads = canOperateThreads,
                            sameHost = sameHost,
                            actionCallbacks = actionCallbacks,
                            onClick = { onOpenThread(entry.item.id) },
                        )
                    }
                    is HomeThreadListEntry.Worktree -> HomeWorktreeGroup(
                        group = entry,
                        collapsed = entry.id !in expandedWorktrees,
                        onToggle = { onToggleWorktree(entry.id) },
                        onOpenThread = onOpenThread,
                        lifecycleController = lifecycleController,
                        canOperateThreads = canOperateThreads,
                        selectedThreadId = selectedThreadId,
                        selectedConnectionId = selectedConnectionValue,
                        hostOnline = hostOnline,
                        gitSummaries = gitSummaries,
                        gitSummaryByTarget = gitSummaryByTarget,
                        agentLabels = agentLabels,
                        draftKeys = draftKeys,
                        actionCallbacks = actionCallbacks,
                    )
                }
            }
        }
    }
}
