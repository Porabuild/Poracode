package com.poracode.app.ui.richchat

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.HOME_PROJECT_ID
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.model.RemoteGitSummary
import com.poracode.app.model.RemoteProject
import com.poracode.app.model.RemoteThread
import com.poracode.app.model.ThreadConfig
import com.poracode.app.model.threads.ThreadLifecycleCommand
import com.poracode.app.protocol.BackgroundTask
import com.poracode.app.session.browsermirror.BrowserMirrorComposition
import com.poracode.app.session.ports.PortForwardRuntime
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.threads.ThreadLifecycleController
import kotlinx.coroutines.launch
import com.poracode.app.ui.browsermirror.BrowserMirrorScreen
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.PoracodeDockedBar
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodePaneHeader
import com.poracode.app.ui.home.HomeProjectUtility
import com.poracode.app.ui.ports.PortForwardScreen
import com.poracode.app.ui.projects.ProjectNotesScreen
import com.poracode.app.ui.projects.ProjectUiAccess
import com.poracode.app.ui.projects.workspace.ProjectWorkspaceScreen
import com.poracode.app.ui.projects.workspace.ProjectWorkspaceSection
import com.poracode.app.ui.sidechat.SideChatPanel
import com.poracode.app.ui.terminal.ProjectTerminalScreen
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * Switchable right-hand Material 3 supporting pane / side sheet for tablets and
 * unfolded foldables (Thread Info, Files, Git, Terminal, Notes, Browser, Ports, Side Chat).
 */
@Composable
internal fun RichChatRightPanel(
    panelWidthDp: Float,
    threadId: String,
    thread: RemoteThread?,
    project: RemoteProject?,
    projectName: String?,
    projectLocation: ProjectLocation?,
    workspaceTarget: ProjectWorkspaceTarget?,
    gitSummary: RemoteGitSummary?,
    agentStatus: AgentStatusEntry?,
    canOperate: Boolean,
    terminalTextSizeSp: Int,
    runtime: RichChatSessionRuntime,
    projectRuntime: ProjectSessionRuntime?,
    browserMirror: BrowserMirrorComposition?,
    ports: PortForwardRuntime?,
    openExternalUrl: (String) -> Unit,
    onOpenProjectUtility: (HomeProjectUtility) -> Unit,
    onOpenBrowserMirror: () -> Unit,
    onManagePorts: () -> Unit,
    onOpenAgentSettings: () -> Unit,
    onOpenBackgroundTask: (BackgroundTask) -> Unit,
    onTransferSideChat: (String) -> Unit = {},
    onClose: () -> Unit = {},
    activeTab: RichChatRightPanelTab? = null,
    onSelectTab: ((RichChatRightPanelTab) -> Unit)? = null,
    isTerminalThread: Boolean = false,
    fallbackConfig: ThreadConfig? = null,
    threadLifecycleController: ThreadLifecycleController? = null,
    onOpenThread: ((String) -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    val scope = rememberCoroutineScope()
    val chatState by runtime.chat.state.collectAsStateWithLifecycle()
    val checkpointState by runtime.checkpoints.state.collectAsStateWithLifecycle()
    val sessionActionsState by runtime.sessionActions.state.collectAsStateWithLifecycle()
    val projectLeaseState = projectRuntime?.hostLease?.collectAsStateWithLifecycle()
    val projectLease = projectLeaseState?.value

    val hasProjectWorkspace = workspaceTarget != null &&
        project != null &&
        project.id != HOME_PROJECT_ID &&
        projectRuntime != null
    val availableTabs = remember(hasProjectWorkspace, project != null, browserMirror != null, ports != null, isTerminalThread) {
        buildList {
            add(RichChatRightPanelTab.Info)
            if (hasProjectWorkspace) {
                add(RichChatRightPanelTab.Files)
                add(RichChatRightPanelTab.Git)
                add(RichChatRightPanelTab.Terminal)
            }
            if (project != null && project.id != HOME_PROJECT_ID && projectRuntime != null) {
                add(RichChatRightPanelTab.Notes)
            }
            if (browserMirror != null) add(RichChatRightPanelTab.Browser)
            if (ports != null) add(RichChatRightPanelTab.Ports)
            if (!isTerminalThread) add(RichChatRightPanelTab.SideChat)
        }
    }

    var localActiveTab by rememberSaveable(threadId) { mutableStateOf(RichChatRightPanelTab.Info) }
    val resolvedTab = activeTab ?: localActiveTab
    fun selectTab(next: RichChatRightPanelTab) {
        localActiveTab = next
        onSelectTab?.invoke(next)
    }
    LaunchedEffect(availableTabs, resolvedTab) {
        if (resolvedTab !in availableTabs) selectTab(RichChatRightPanelTab.Info)
    }

    val expandAction: (() -> Unit)? = when (resolvedTab) {
        RichChatRightPanelTab.Info, RichChatRightPanelTab.SideChat -> null
        RichChatRightPanelTab.Files, RichChatRightPanelTab.Git ->
            if (hasProjectWorkspace) ({ onOpenProjectUtility(HomeProjectUtility.Workspace) }) else null
        RichChatRightPanelTab.Terminal ->
            if (hasProjectWorkspace) ({ onOpenProjectUtility(HomeProjectUtility.Terminal) }) else null
        RichChatRightPanelTab.Notes ->
            if (project != null && project.id != HOME_PROJECT_ID) ({ onOpenProjectUtility(HomeProjectUtility.Notes) }) else null
        RichChatRightPanelTab.Browser -> if (browserMirror != null) onOpenBrowserMirror else null
        RichChatRightPanelTab.Ports -> if (ports != null) onManagePorts else null
    }
    // Expand action sits in the top pane header, so the bottom tab bar gets full width.
    val tabSplit = remember(availableTabs, panelWidthDp) {
        RichChatPanelTabLayout.split(availableTabs, panelWidthDp, reservesExpand = false)
    }
    val transcriptItems = chatState.transcript?.itemsInOrder.orEmpty()
    val galleryImages = remember(transcriptItems) {
        RichChatMediaGalleryScrollPlan.chronologicalUnique(
            transcriptItems.flatMap { RichChatUiLogic.images(it) },
        )
    }
    val galleryVideos = remember(transcriptItems) { extractThreadVideoFiles(transcriptItems) }
    val readOnlyCrew = remember(thread?.config?.crew) { decodeReadOnlyCrew(thread?.config?.crew) }
    val refreshing = "history" in chatState.activeOperations
    val mutating = chatState.activeOperations.any { it != "history" && it != "older" }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.paneSurface),
    ) {
        PoracodePaneHeader(
            title = stringResource(resolvedTab.labelRes),
            horizontalPadding = 12.dp,
            trailing = {
                if (expandAction != null) {
                    PoracodeIconButton(
                        icon = PoracodeIcons.Maximize2,
                        contentDescription = stringResource(R.string.inspector_expand_panel),
                        onClick = expandAction,
                        tint = colors.muted,
                        iconSize = 16.dp,
                    )
                }
                PoracodeIconButton(
                    icon = PoracodeIcons.Close,
                    contentDescription = stringResource(R.string.inspector_hide),
                    onClick = onClose,
                    tint = colors.muted,
                    iconSize = 16.dp,
                )
            },
        )

        Box(Modifier.weight(1f).fillMaxWidth()) {
            when (resolvedTab) {
                RichChatRightPanelTab.Info -> {
                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .verticalScroll(rememberScrollState())
                            .padding(horizontal = PoracodeMetrics.paneInline, vertical = 4.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        // Exact Desktop ThreadDocksPanel order:
                        // 1. Urgent banners + active runtime cards (Goal, Plan, Delegated Agents, Background Tasks)
                        //    — Pending steer and Checkpoints are intentionally omitted from Thread Info.
                        RichChatControlPanel(
                            runtime = runtime,
                            items = transcriptItems,
                            agentStatus = agentStatus,
                            requests = chatState.transcript?.openRequests.orEmpty(),
                            pendingSteer = chatState.transcript?.pendingSteer,
                            backgroundTasks = chatState.backgroundTasks.orEmpty(),
                            sessionActionIds = sessionActionsState.actionIds,
                            onOpenBackgroundTask = onOpenBackgroundTask,
                            checkpointState = checkpointState,
                            projectLocation = projectLocation,
                            selection = chatState.selection,
                            config = chatState.config,
                            fallbackConfig = fallbackConfig,
                            canOperate = canOperate,
                            busy = mutating || refreshing,
                            onOpenAgentSettings = onOpenAgentSettings,
                            showSteerAndCheckpoints = false,
                            showOpenRequests = false,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        // 2. Crew
                        RichChatCrewInspectorCard(
                            crew = readOnlyCrew,
                            threadId = threadId,
                        )
                        // 3. Changes block (expanded by default), then metadata cards
                        //    (default collapsed, exact Desktop order): Thread info -> Context window -> Usage
                        RichChatChangesCard(
                            thread = thread,
                            projectName = projectName ?: project?.name,
                            gitSummary = gitSummary,
                            projectId = project?.id ?: thread?.projectId ?: workspaceTarget?.identity?.projectId,
                            onOpenGit = if (hasProjectWorkspace) {
                                { selectTab(RichChatRightPanelTab.Git) }
                            } else {
                                null
                            },
                            onPullRequestAction = if (canOperate && projectRuntime != null && workspaceTarget != null) {
                                { link, action ->
                                    executeRichChatPullRequestAction(projectRuntime, workspaceTarget, link, action)
                                }
                            } else {
                                null
                            },
                            onUnlinkPullRequest = if (canOperate && threadLifecycleController != null) {
                                { link ->
                                    scope.launch {
                                        threadLifecycleController.execute(
                                            ThreadLifecycleCommand.UnlinkPullRequest(
                                                threadId = threadId,
                                                projectId = link.projectId,
                                                repository = link.repository,
                                                prNumber = link.number.toLong(),
                                            ),
                                        )
                                    }
                                }
                            } else {
                                null
                            },
                        )
                        RichChatThreadInfoCard(
                            thread = thread,
                            projectName = projectName ?: project?.name,
                            projectLocation = projectLocation,
                            gitSummary = gitSummary,
                        )
                        RichChatContextWindowCard(
                            usage = chatState.transcript?.contextUsage,
                            threadId = threadId,
                            collapsible = true,
                        )
                        RichChatThreadUsageCard(
                            thread = thread,
                            agentLabel = agentStatus?.label,
                            projectLocation = projectLocation,
                            expectedConnectionId = chatState.selection?.host?.connectionId?.value,
                        )
                        // 4. Collections that grow with the thread stay last: Media, Files, Artifacts
                        RichChatMediaGalleryCard(
                            images = galleryImages,
                            videos = galleryVideos,
                            runtime = runtime,
                            threadId = threadId,
                        )
                        RichChatFilesDockCard(
                            items = transcriptItems,
                            threadId = threadId,
                        )
                        RichChatArtifactsDockCard(
                            items = transcriptItems,
                            threadId = threadId,
                        )
                    }
                }
                RichChatRightPanelTab.Files, RichChatRightPanelTab.Git -> {
                    if (hasProjectWorkspace) {
                        val runtimeRef = checkNotNull(projectRuntime)
                        val targetRef = checkNotNull(workspaceTarget)
                        val projectRef = checkNotNull(project)
                        ProjectWorkspaceScreen(
                            controller = runtimeRef.workspace,
                            gateway = runtimeRef.workspaceGateway,
                            gitController = runtimeRef.gitOperations,
                            githubController = runtimeRef.githubOperations,
                            lease = projectLease,
                            target = targetRef,
                            projectName = projectRef.name,
                            onBack = { selectTab(RichChatRightPanelTab.Info) },
                            initialSection = if (resolvedTab == RichChatRightPanelTab.Git) {
                                ProjectWorkspaceSection.Git
                            } else {
                                ProjectWorkspaceSection.Files
                            },
                            embeddedInInspector = true,
                            worktreePath = thread?.worktreePath,
                        )
                    }
                }
                RichChatRightPanelTab.Terminal -> {
                    val hostKey = "${projectLease?.connectionId?.value.orEmpty()}:${projectLease?.generation ?: 0}"
                    ProjectTerminalScreen(
                        runtime = runtime,
                        canOperate = canOperate,
                        projectName = projectName ?: project?.name,
                        projectLocation = projectLocation,
                        activationKey = "inspector:$hostKey:$threadId",
                        terminalTextSizeSp = terminalTextSizeSp,
                        onBack = { selectTab(RichChatRightPanelTab.Info) },
                        embeddedInInspector = true,
                    )
                }
                RichChatRightPanelTab.Notes -> {
                    if (project != null && projectRuntime != null && projectLease != null && workspaceTarget != null) {
                        ProjectNotesScreen(
                            runtime = projectRuntime,
                            lease = projectLease,
                            project = project,
                            identity = workspaceTarget.identity,
                            access = ProjectUiAccess.from(projectLease),
                            onBack = { selectTab(RichChatRightPanelTab.Info) },
                            embeddedInInspector = true,
                        )
                    } else {
                        EmptyStateView(
                            title = stringResource(R.string.projects_notes),
                            message = stringResource(R.string.rich_chat_offline),
                        )
                    }
                }
                RichChatRightPanelTab.Browser -> {
                    if (browserMirror != null) {
                        BrowserMirrorScreen(
                            controller = browserMirror.controller,
                            onBack = { selectTab(RichChatRightPanelTab.Info) },
                            embeddedInInspector = true,
                        )
                    }
                }
                RichChatRightPanelTab.Ports -> {
                    if (ports != null) {
                        PortForwardScreen(
                            controller = ports.controller,
                            onBack = { selectTab(RichChatRightPanelTab.Info) },
                            openBrowser = openExternalUrl,
                            embeddedInInspector = true,
                        )
                    }
                }
                RichChatRightPanelTab.SideChat -> {
                    SideChatPanel(
                        threadId = threadId,
                        threadTitle = thread?.title,
                        onTransferToComposer = onTransferSideChat,
                        parentThread = thread,
                        threadLifecycleController = threadLifecycleController,
                        onOpenThread = onOpenThread,
                    )
                }
            }
        }

        PoracodeDockedBar(containerColor = colors.paneSurface) {
            tabSplit.inline.forEach { tab ->
                InspectorTabButton(
                    tab = tab,
                    selected = resolvedTab == tab,
                    onClick = { selectTab(tab) },
                    modifier = Modifier.weight(1f),
                )
            }
            if (tabSplit.overflow.isNotEmpty()) {
                InspectorOverflowButton(
                    tabs = tabSplit.overflow,
                    activeTab = resolvedTab,
                    onSelect = ::selectTab,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}
