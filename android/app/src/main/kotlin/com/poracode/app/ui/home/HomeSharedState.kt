package com.poracode.app.ui.home

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.push.PushUiState
import com.poracode.app.session.AppSession
import com.poracode.app.session.HostPresentation
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.threads.ThreadSessionRuntime
import com.poracode.app.storage.HomeShortcut
import com.poracode.app.storage.HomeWorkspaceState
import com.poracode.app.storage.PinnedSettingsShortcut
import com.poracode.app.transport.RemoteApiClient
import com.poracode.app.transport.RemoteWebSocketClient
import com.poracode.app.ui.settings.SettingsUiComposition
import com.poracode.app.ui.thread.ConversationFullTextSearchSheet
import kotlinx.serialization.json.JsonObject

@Stable
internal class HomeUiState(
    searchVisible: Boolean = false,
    searchText: String = "",
    searchTab: HomeSearchTab = HomeSearchTab.All,
    filterExpanded: Boolean = false,
    selectedProjects: Set<String> = emptySet(),
    statusFilter: HomeThreadStatusFilter = HomeThreadStatusFilter.Active,
    showAllWorkspaces: Boolean = false,
    expandedWorktrees: Set<String> = emptySet(),
    showMore: Boolean = false,
    showQuickCompose: Boolean = false,
    quickComposeProjectId: String? = null,
    quickComposeWorktreePath: String? = null,
    quickComposeDraft: String = "",
    quickComposeAutoSubmit: Boolean = false,
    projectUtilityName: String? = null,
    showFullTextSearch: Boolean = false,
) {
    var searchVisible by mutableStateOf(searchVisible)
    var searchText by mutableStateOf(searchText)
    var searchTab by mutableStateOf(searchTab)
    var filterExpanded by mutableStateOf(filterExpanded)
    var selectedProjects by mutableStateOf(selectedProjects)
    var statusFilter by mutableStateOf(statusFilter)
    var showAllWorkspaces by mutableStateOf(showAllWorkspaces)
    var expandedWorktrees by mutableStateOf(expandedWorktrees)
    var showMore by mutableStateOf(showMore)
    var showQuickCompose by mutableStateOf(showQuickCompose)
    var quickComposeProjectId by mutableStateOf(quickComposeProjectId)
    var quickComposeWorktreePath by mutableStateOf(quickComposeWorktreePath)
    var quickComposeDraft by mutableStateOf(quickComposeDraft)
    var quickComposeAutoSubmit by mutableStateOf(quickComposeAutoSubmit)
    var projectUtilityName by mutableStateOf(projectUtilityName)
    var showFullTextSearch by mutableStateOf(showFullTextSearch)

    fun openQuickCompose(
        projectId: String? = null,
        worktreePath: String? = null,
        autoSubmit: Boolean = false,
    ) {
        quickComposeProjectId = projectId
        quickComposeWorktreePath = worktreePath
        quickComposeAutoSubmit = autoSubmit
        showQuickCompose = true
    }

    fun dismissQuickCompose() {
        showQuickCompose = false
        quickComposeProjectId = null
        quickComposeWorktreePath = null
        quickComposeAutoSubmit = false
    }

    fun toggleWorktree(id: String) {
        expandedWorktrees = if (id in expandedWorktrees) {
            expandedWorktrees - id
        } else {
            expandedWorktrees + id
        }
    }

    fun toggleProject(id: String, availableIds: Set<String>) {
        val base = if (selectedProjects.isEmpty()) availableIds else selectedProjects
        val next = if (id in base) base - id else base + id
        selectedProjects = if (next.isEmpty() || next == availableIds) emptySet() else next
    }

    fun closeSearch() {
        searchText = ""
        searchTab = HomeSearchTab.All
        searchVisible = false
    }

    companion object {
        val Saver: Saver<HomeUiState, Any> = listSaver<HomeUiState, Any?>(
            save = { state ->
                listOf(
                    state.searchVisible,
                    state.searchText,
                    state.filterExpanded,
                    state.selectedProjects.toList(),
                    state.statusFilter.name,
                    state.expandedWorktrees.toList(),
                    state.showMore,
                    state.showQuickCompose,
                    state.quickComposeProjectId,
                    state.projectUtilityName,
                    state.showFullTextSearch,
                    state.showAllWorkspaces,
                    state.quickComposeDraft,
                    state.quickComposeWorktreePath,
                    state.searchTab.name,
                )
            },
            restore = { saved ->
                @Suppress("UNCHECKED_CAST")
                HomeUiState(
                    searchVisible = saved[0] as? Boolean ?: false,
                    searchText = saved[1] as? String ?: "",
                    filterExpanded = saved[2] as? Boolean ?: false,
                    selectedProjects = (saved[3] as? List<String>).orEmpty().toSet(),
                    statusFilter = HomeThreadStatusFilter.entries.firstOrNull { it.name == saved[4] }
                        ?: HomeThreadStatusFilter.Active,
                    expandedWorktrees = (saved[5] as? List<String>).orEmpty().toSet(),
                    showMore = saved[6] as? Boolean ?: false,
                    showQuickCompose = saved[7] as? Boolean ?: false,
                    quickComposeProjectId = saved[8] as? String,
                    projectUtilityName = saved[9] as? String,
                    showFullTextSearch = saved[10] as? Boolean ?: false,
                    showAllWorkspaces = saved.getOrNull(11) as? Boolean ?: false,
                    quickComposeDraft = saved.getOrNull(12) as? String ?: "",
                    quickComposeWorktreePath = saved.getOrNull(13) as? String,
                    searchTab = HomeSearchTab.entries.firstOrNull { it.name == saved.getOrNull(14) }
                        ?: HomeSearchTab.All,
                )
            },
        )
    }
}

@Composable
internal fun rememberHomeUiState(): HomeUiState =
    rememberSaveable(saver = HomeUiState.Saver) { HomeUiState() }

@Composable
internal fun HomeSharedOverlays(
    uiState: HomeUiState,
    isSplit: Boolean,
    state: AppSession.UiState,
    userHiddenModels: JsonObject?,
    onRefreshModelVisibility: () -> Unit,
    workspaceState: HomeWorkspaceState,
    onSelectWorkspace: (String?) -> Unit,
    projectOptions: List<HomeProjectFilterOption>,
    unavailableProjectOptions: List<HomeProjectFilterOption>,
    workspaceThreads: List<HostPresentation.UnifiedThreadItem>,
    doneCount: Int,
    excludedProjectIds: Map<String, Set<String>>,
    onStopSyncingProject: (HomeProjectFilterOption) -> Unit,
    richChat: RichChatSessionRuntime,
    threadRuntime: ThreadSessionRuntime,
    projectRuntime: ProjectSessionRuntime,
    settingsComposition: SettingsUiComposition,
    pushState: PushUiState,
    onPushAction: () -> Unit,
    visibleShortcuts: List<HomeShortcut>,
    pinnedSettingsShortcuts: List<PinnedSettingsShortcut>,
    voiceLanguageTag: String? = null,
    onOpenThread: (String) -> Unit,
    onManageHosts: () -> Unit,
    onManageProjects: () -> Unit,
    onManagePorts: () -> Unit,
    onOpenBrowserMirror: () -> Unit,
    onOpenSchedules: () -> Unit,
    onOpenProfile: () -> Unit,
    onOpenUsage: () -> Unit,
    onOpenSettings: () -> Unit,
    onOpenPinnedSettings: (PinnedSettingsShortcut) -> Unit,
    onOpenProjectUtility: (ClientConnectionId, String, HomeProjectUtility) -> Unit,
    onOpenPullRequestReview: (ClientConnectionId, String, Long) -> Unit,
) {
    HomeProjectFilterMenu(
        expanded = uiState.filterExpanded,
        options = projectOptions,
        selectedProjects = uiState.selectedProjects,
        onDismiss = { uiState.filterExpanded = false },
        onSelectAll = { uiState.selectedProjects = emptySet() },
        onToggle = { id ->
            uiState.toggleProject(id, projectOptions.mapTo(mutableSetOf()) { it.id })
        },
        statusFilter = if (isSplit) null else uiState.statusFilter,
        doneCount = doneCount,
        onSelectStatus = if (isSplit) null else ({ uiState.statusFilter = it }),
        workspaces = if (isSplit) emptyList() else workspaceState.workspaces,
        activeWorkspaceId = if (uiState.showAllWorkspaces) null else workspaceState.resolvedActiveId(),
        onSelectWorkspace = onSelectWorkspace,
        unavailableOptions = unavailableProjectOptions,
        onProjectSettings = { option ->
            onOpenProjectUtility(option.connectionId, option.project.id, HomeProjectUtility.Workspace)
        },
        onProjectTerminal = { option ->
            onOpenProjectUtility(option.connectionId, option.project.id, HomeProjectUtility.Terminal)
        },
        onProjectGit = { option ->
            onOpenProjectUtility(option.connectionId, option.project.id, HomeProjectUtility.Workspace)
        },
        onProjectRemove = onStopSyncingProject,
    )

    if (uiState.showMore) {
        val selectedProjectOptions = projectOptions.filter {
            it.connectionId == state.hostCatalog.selectedConnectionId
        }
        HomeMoreSheet(
            pushState = pushState,
            onPushAction = onPushAction,
            onDismiss = { uiState.showMore = false },
            onManageHosts = { uiState.showMore = false; onManageHosts() },
            onManageProjects = { uiState.showMore = false; onManageProjects() },
            onOpenBrowserMirror = { uiState.showMore = false; onOpenBrowserMirror() },
            onOpenSchedules = { uiState.showMore = false; onOpenSchedules() },
            onOpenProfile = { uiState.showMore = false; onOpenProfile() },
            onOpenUsage = { uiState.showMore = false; onOpenUsage() },
            onOpenTerminal = { uiState.showMore = false; uiState.projectUtilityName = HomeProjectUtility.Terminal.name },
            onOpenNotes = { uiState.showMore = false; uiState.projectUtilityName = HomeProjectUtility.Notes.name },
            onOpenPullRequests = { uiState.showMore = false; uiState.projectUtilityName = HomeProjectUtility.PullRequests.name },
            onOpenGithubActions = { uiState.showMore = false; uiState.projectUtilityName = HomeProjectUtility.GithubActions.name },
            onManagePorts = { uiState.showMore = false; onManagePorts() },
            onOpenSettings = { uiState.showMore = false; onOpenSettings() },
            visibleShortcuts = visibleShortcuts,
            pinnedSettingsShortcuts = pinnedSettingsShortcuts,
            onOpenPinnedSettings = { uiState.showMore = false; onOpenPinnedSettings(it) },
            remoteAvailable = state.canSessionRead &&
                state.phase == AppSession.Phase.Ready &&
                !state.sessionExpired &&
                state.socketState == RemoteWebSocketClient.ConnectionState.Online,
            availableUtilities = HomeProjectUtility.entries.filterTo(mutableSetOf()) { utility ->
                selectedProjectOptions.any { utility.supports(it.project) }
            },
        )
    }

    if (uiState.showQuickCompose) {
        val globalMcpState by settingsComposition.globalMcp.state.collectAsStateWithLifecycle()
        LaunchedEffect(Unit) {
            onRefreshModelVisibility()
            if (globalMcpState.servers.isEmpty()) {
                settingsComposition.globalMcp.refresh()
            }
        }
        val availableMcpServers = remember(globalMcpState.servers) {
            globalMcpState.servers.map { server ->
                server.name.ifBlank { server.id } to server.enabled
            }
        }
        HomeQuickComposeOverlay(
            userHiddenModels = userHiddenModels,
            state = state,
            threads = workspaceThreads,
            runtime = threadRuntime,
            richChat = richChat,
            projectRuntime = projectRuntime,
            excludedProjectIds = excludedProjectIds,
            initialProjectId = uiState.quickComposeProjectId,
            initialWorktreePath = uiState.quickComposeWorktreePath,
            initialPrompt = uiState.quickComposeDraft,
            autoSubmitOnOpen = uiState.quickComposeAutoSubmit,
            onPromptDraftChange = { uiState.quickComposeDraft = it },
            availableMcpServers = availableMcpServers,
            voiceLanguageTag = voiceLanguageTag,
            centeredModal = isSplit,
            onDismiss = uiState::dismissQuickCompose,
            onStarted = { threadId ->
                uiState.quickComposeDraft = ""
                uiState.dismissQuickCompose()
                onOpenThread(threadId)
            },
        )
    }

    val utility = HomeProjectUtility.entries.firstOrNull { it.name == uiState.projectUtilityName }
    if (utility != null) {
        com.poracode.app.ui.projects.HomeUtilityOverlay(
            utility = utility,
            state = state,
            projectOptions = projectOptions,
            onDismiss = { uiState.projectUtilityName = null },
            onOpenProjectUtility = onOpenProjectUtility,
            onOpenPullRequest = { connectionId, projectId, number ->
                uiState.projectUtilityName = null
                onOpenPullRequestReview(connectionId, projectId, number)
            },
        )
    }

    if (uiState.showFullTextSearch) {
        val searchApiClient by produceState<RemoteApiClient?>(
            initialValue = null,
            key1 = state.hostCatalog.selectedConnectionId,
            key2 = uiState.showFullTextSearch,
        ) {
            value = settingsComposition.createBoundApiClient()
        }
        ConversationFullTextSearchSheet(
            apiClient = searchApiClient,
            connectionId = state.hostCatalog.selectedConnectionId,
            initialQuery = uiState.searchText,
            onOpenThread = { threadId ->
                uiState.showFullTextSearch = false
                onOpenThread(threadId)
            },
            onDismiss = { uiState.showFullTextSearch = false },
        )
    }
}
