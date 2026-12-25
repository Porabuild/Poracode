package com.poracode.app.ui.home

import androidx.compose.foundation.layout.RowScope
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.RemoteThread
import com.poracode.app.model.repositories.RepositoryControlKind
import com.poracode.app.session.AppSession
import com.poracode.app.session.HostPresentation
import com.poracode.app.session.browsermirror.BrowserMirrorComposition
import com.poracode.app.session.ports.PortForwardRuntime
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.threads.ThreadSessionRuntime
import com.poracode.app.ui.GitSummaryResolver
import com.poracode.app.ui.repositories.LocalRepositories
import com.poracode.app.ui.repositories.LocalRewindRepositories
import com.poracode.app.ui.repositories.RewindRepositories
import com.poracode.app.ui.repositories.ThreadRepositoriesSheet
import com.poracode.app.ui.repositories.rememberRepositoryScope
import com.poracode.app.ui.richchat.RichChatComposerDraftStore
import com.poracode.app.ui.richchat.RichChatThreadScreen
import kotlinx.serialization.json.JsonObject

@Composable
internal fun HomeDetailThreadSlot(
    state: AppSession.UiState,
    userHiddenModels: JsonObject?,
    openItem: HostPresentation.UnifiedThreadItem?,
    openHostOnline: Boolean,
    openHostOffline: Boolean,
    selectedPresentedThreadId: String?,
    handoffAgents: List<AgentStatusEntry>,
    richChat: RichChatSessionRuntime,
    threadRuntime: ThreadSessionRuntime,
    projectRuntime: ProjectSessionRuntime,
    browserMirror: BrowserMirrorComposition,
    ports: PortForwardRuntime,
    draftStore: RichChatComposerDraftStore,
    openExternalUrl: (String) -> Unit,
    onReconnect: (ClientConnectionId) -> Unit,
    onOpenThread: (String) -> Unit,
    onCloseThread: () -> Unit,
    onMoveToWorktree: (Boolean) -> Unit,
    onOpenAgentSettings: () -> Unit,
    onOpenBrowserMirror: () -> Unit,
    onManagePorts: () -> Unit,
    onOpenProjectUtility: (ClientConnectionId, String, HomeProjectUtility) -> Unit,
    terminalTextSizeSp: Int,
    layout: HomeAdaptiveLayoutPolicy,
    findToggleSeq: Int,
    inspectorOpen: Boolean,
    onToggleInspector: () -> Unit,
    onCloseInspector: () -> Unit,
    preferredInspectorWidthDp: Int,
    onCommitInspectorWidthDp: (Int) -> Unit,
    onResetInspectorWidth: () -> Unit,
    showBack: Boolean,
    inSplitShell: Boolean,
    leadingControls: (@Composable RowScope.() -> Unit)?,
    providerUsageControl: @Composable (RemoteThread?, AgentStatusEntry?, ProjectLocation?) -> Unit,
    modifier: Modifier = Modifier,
) {
    val shownThread = openThread(state)
    val connectionId = state.hostCatalog.selectedConnectionId
    val access = LocalRepositories.current
    val worktreePath = shownThread?.worktreePath?.takeIf(String::isNotBlank)
    val repositories = rememberRepositoryScope(connectionId, shownThread?.projectId, worktreePath)
    val rewind = repositories.list?.takeIf { repositories.scope.isMulti }?.let { list ->
        RewindRepositories(list.repositories, repositories.scope.repositories, openItem?.project?.name.orEmpty())
    }
    var showsRepositories by rememberSaveable(shownThread?.id) { mutableStateOf(false) }
    val canChooseRepositories = worktreePath != null &&
        (repositories.scope.isMulti || repositories.controlKind == RepositoryControlKind.Choose)
    if (showsRepositories && access != null && connectionId != null && shownThread != null && worktreePath != null) {
        ThreadRepositoriesSheet(access, connectionId, shownThread.projectId, worktreePath) {
            showsRepositories = false
        }
    }
    CompositionLocalProvider(LocalRewindRepositories provides rewind) {
        RichChatThreadScreen(
            onShowRepositories = if (canChooseRepositories) ({ showsRepositories = true }) else null,
            // The sheet for several repositories asks by itself.
            confirmsMove = repositories.controlKind == RepositoryControlKind.None,
            providerUsageControl = providerUsageControl,
            userHiddenModels = userHiddenModels,
            runtime = richChat,
            forksSupported = 1 in state.liveThreadForkVersions,
            onOpenThread = onOpenThread,
            onMoveToWorktree = onMoveToWorktree,
            handoffAgents = handoffAgents,
            onOpenWorkspaceGit = {
                openProjectTarget(state)?.let { target ->
                    onOpenProjectUtility(
                        target.identity.connectionId,
                        target.identity.projectId,
                        HomeProjectUtility.Workspace,
                    )
                }
            },
            onOpenProjectUtility = { utility ->
                openProjectTarget(state)?.let { target ->
                    onOpenProjectUtility(
                        target.identity.connectionId,
                        target.identity.projectId,
                        utility,
                    )
                }
            },
            threadLifecycleController = threadRuntime.controller,
            thread = openThread(state),
            catalogThread = state.openCatalogThread(),
            agentStatus = openAgentStatus(state),
            projectLocation = openProjectLocation(state),
            mentionThreads = state.snapshot?.threads.orEmpty(),
            workspaceController = projectRuntime.workspace,
            workspaceTarget = openProjectTarget(state),
            canOperate = state.canSessionOperate,
            onBack = onCloseThread,
            onOpenAgentSettings = onOpenAgentSettings,
            showBack = showBack,
            gitSummary = openThread(state)?.let {
                GitSummaryResolver.forThread(
                    it,
                    state.hostReplay.gitSummariesByThread,
                    state.hostReplay.gitSummaryByTarget,
                )
            },
            terminalTextSizeSp = terminalTextSizeSp,
            projectName = openItem?.project?.name,
            hostName = openItem?.hostName,
            hostOnline = openHostOnline,
            hostOffline = openHostOffline,
            onReconnect = { openItem?.connectionId?.let(onReconnect) },
            project = openItem?.project,
            projectRuntime = projectRuntime,
            browserMirror = browserMirror,
            ports = ports,
            openExternalUrl = openExternalUrl,
            onOpenBrowserMirror = onOpenBrowserMirror,
            onManagePorts = onManagePorts,
            draftStore = draftStore,
            draftKey = selectedPresentedThreadId ?: state.openThreadId,
            leadingToolbarControls = leadingControls,
            inSplitShell = inSplitShell,
            tabletopTopHeightDp = layout.tabletopTopHeightDp,
            tabletopHingeHeightDp = layout.tabletopHingeHeightDp,
            findToggleSeq = findToggleSeq,
            inspectorOpen = inspectorOpen,
            onToggleInspector = onToggleInspector,
            onCloseInspector = onCloseInspector,
            preferredInspectorWidthDp = preferredInspectorWidthDp,
            onCommitInspectorWidthDp = onCommitInspectorWidthDp,
            onResetInspectorWidth = onResetInspectorWidth,
            modifier = modifier,
        )
    }
}
