package com.poracode.app.ui.home

import androidx.compose.foundation.layout.RowScope
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.RemoteThread
import com.poracode.app.session.AppSession
import com.poracode.app.session.HostPresentation
import com.poracode.app.session.browsermirror.BrowserMirrorComposition
import com.poracode.app.session.ports.PortForwardRuntime
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.threads.ThreadSessionRuntime
import com.poracode.app.ui.GitSummaryResolver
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
    RichChatThreadScreen(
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
