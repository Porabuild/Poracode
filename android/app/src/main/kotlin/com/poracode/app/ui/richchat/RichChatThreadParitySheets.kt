package com.poracode.app.ui.richchat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.PoracodeApplication
import com.poracode.app.R
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.HOME_PROJECT_ID
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.model.RemoteGitSummary
import com.poracode.app.model.RemoteJson
import com.poracode.app.model.RemoteProject
import com.poracode.app.model.RemoteThread
import com.poracode.app.model.ThreadConfig
import com.poracode.app.model.threads.ThreadCommandId
import com.poracode.app.model.threads.ThreadLifecycleCommand
import com.poracode.app.model.threads.ThreadPresentationMode
import com.poracode.app.protocol.BackgroundTask
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.threads.ThreadLifecycleController
import com.poracode.app.session.threads.ThreadOperationResult
import com.poracode.app.transport.RemoteApiClient
import com.poracode.app.transport.threads.ThreadTransferWire
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.settings.LocalHostApiClientProvider
import com.poracode.app.ui.sidechat.SideChatPanel
import com.poracode.app.ui.thread.ThreadTransferHostOption
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.util.UUID

internal fun launchThreadInWorktree(
    scope: CoroutineScope,
    thread: RemoteThread,
    worktreePath: String,
    configuration: ThreadConfig,
    controller: ThreadLifecycleController,
    onOpenThread: (String) -> Unit,
) {
    scope.launch {
        val newId = UUID.randomUUID().toString()
        val result = controller.execute(
            ThreadLifecycleCommand.Start(
                threadId = newId,
                projectId = thread.projectId,
                agentKind = thread.agentKind,
                agentInstanceId = thread.agentInstanceId,
                config = configuration,
                prompt = "",
                commandId = ThreadCommandId(UUID.randomUUID().toString()),
                presentationMode = ThreadPresentationMode.Gui,
                worktreePath = worktreePath,
                worktreeBranch = thread.worktreeBranch,
                focus = true,
            ),
        )
        if (result is ThreadOperationResult.Success) onOpenThread(newId)
    }
}

@Composable
internal fun RichChatThreadParityOverlays(
    showPhoneThreadInfo: Boolean,
    showPhoneSideChat: Boolean,
    showAgentVision: Boolean,
    threadId: String,
    thread: RemoteThread?,
    project: RemoteProject?,
    projectName: String?,
    projectLocation: ProjectLocation?,
    gitSummary: RemoteGitSummary?,
    agentStatus: AgentStatusEntry?,
    canOperate: Boolean,
    runtime: RichChatSessionRuntime,
    threadLifecycleController: ThreadLifecycleController,
    fallbackConfig: ThreadConfig?,
    onOpenAgentSettings: () -> Unit,
    onOpenBackgroundTask: (BackgroundTask) -> Unit,
    onTransferToComposer: (String) -> Unit,
    onOpenThread: (String) -> Unit,
    onDismissPhoneThreadInfo: () -> Unit,
    onDismissPhoneSideChat: () -> Unit,
    onDismissAgentVision: () -> Unit,
    projectRuntime: ProjectSessionRuntime? = null,
    workspaceTarget: ProjectWorkspaceTarget? = null,
) {
    if (showPhoneThreadInfo) {
        RichChatPhoneThreadInfoSheet(
            threadId = threadId, thread = thread, project = project, projectName = projectName,
            projectLocation = projectLocation, gitSummary = gitSummary, agentStatus = agentStatus,
            canOperate = canOperate, runtime = runtime, fallbackConfig = fallbackConfig,
            threadLifecycleController = threadLifecycleController,
            projectRuntime = projectRuntime, workspaceTarget = workspaceTarget,
            onOpenAgentSettings = onOpenAgentSettings, onOpenBackgroundTask = onOpenBackgroundTask,
            onDismiss = onDismissPhoneThreadInfo,
        )
    }
    if (showPhoneSideChat) {
        RichChatPhoneSideChatSheet(
            threadId = threadId, thread = thread, threadLifecycleController = threadLifecycleController,
            onTransferToComposer = onTransferToComposer, onOpenThread = onOpenThread,
            onDismiss = onDismissPhoneSideChat,
        )
    }
    if (showAgentVision && threadId.isNotBlank()) {
        RichChatAgentVisionOverlay(threadId = threadId, onDismiss = onDismissAgentVision)
    }
}

/**
 * Compact-phone modal sheets for Thread Info, Side Chat, Agent Vision, and
 * cross-host Thread Transfer support — keeping [RichChatThreadScreen] focused.
 */
@Composable
internal fun RichChatPhoneThreadInfoSheet(
    threadId: String,
    thread: RemoteThread?,
    project: RemoteProject?,
    projectName: String?,
    projectLocation: ProjectLocation?,
    gitSummary: RemoteGitSummary?,
    agentStatus: AgentStatusEntry?,
    canOperate: Boolean,
    runtime: RichChatSessionRuntime,
    fallbackConfig: ThreadConfig?,
    onOpenAgentSettings: () -> Unit,
    onOpenBackgroundTask: (BackgroundTask) -> Unit,
    onDismiss: () -> Unit,
    threadLifecycleController: ThreadLifecycleController? = null,
    projectRuntime: ProjectSessionRuntime? = null,
    workspaceTarget: ProjectWorkspaceTarget? = null,
) {
    val scope = rememberCoroutineScope()
    val chatState by runtime.chat.state.collectAsStateWithLifecycle()
    val checkpointState by runtime.checkpoints.state.collectAsStateWithLifecycle()
    val sessionActionsState by runtime.sessionActions.state.collectAsStateWithLifecycle()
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

    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.inspector_tab_info),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 560.dp)
                .verticalScroll(rememberScrollState())
                .padding(bottom = 12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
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
            RichChatCrewInspectorCard(crew = readOnlyCrew, threadId = threadId)
            RichChatChangesCard(
                thread = thread,
                projectName = projectName ?: project?.name,
                gitSummary = gitSummary,
                projectId = project?.id ?: thread?.projectId ?: workspaceTarget?.identity?.projectId,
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
            RichChatMediaGalleryCard(images = galleryImages, videos = galleryVideos, runtime = runtime, threadId = threadId)
            RichChatFilesDockCard(items = transcriptItems, threadId = threadId)
            RichChatArtifactsDockCard(items = transcriptItems, threadId = threadId)
        }
    }
}

@Composable
internal fun RichChatPhoneSideChatSheet(
    threadId: String,
    thread: RemoteThread?,
    threadLifecycleController: ThreadLifecycleController,
    onTransferToComposer: (String) -> Unit,
    onOpenThread: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(RichChatRightPanelTab.SideChat.labelRes),
    ) {
        Box(Modifier.fillMaxWidth().heightIn(min = 340.dp, max = 560.dp)) {
            SideChatPanel(
                threadId = threadId,
                threadTitle = thread?.title,
                onTransferToComposer = { text ->
                    onTransferToComposer(text)
                    onDismiss()
                },
                parentThread = thread,
                threadLifecycleController = threadLifecycleController,
                onOpenThread = { childId ->
                    onDismiss()
                    onOpenThread(childId)
                },
            )
        }
    }
}

@Composable
internal fun RichChatAgentVisionOverlay(
    threadId: String,
    onDismiss: () -> Unit,
) {
    val apiProvider = LocalHostApiClientProvider.current
    var resolvedApi by remember(apiProvider) { mutableStateOf<RemoteApiClient?>(null) }
    LaunchedEffect(apiProvider) {
        resolvedApi = runCatching { apiProvider?.invoke() }.getOrNull()
    }
    RichAgentVisionSheet(
        threadId = threadId,
        api = resolvedApi,
        onDismiss = onDismiss,
    )
}

internal data class RichChatThreadTransferSupport(
    val destinations: List<ThreadTransferHostOption>,
    val onTransfer: (suspend (hostId: String, projectId: String) -> Result<Unit>)?,
)

@Composable
internal fun rememberThreadTransferSupport(threadId: String): RichChatThreadTransferSupport {
    val app = LocalContext.current.applicationContext as? PoracodeApplication
        ?: return RichChatThreadTransferSupport(emptyList(), null)
    val sessionState by app.session.state.collectAsStateWithLifecycle()
    val destinations = remember(sessionState.hostCatalog, sessionState.hostSnapshots) {
        val currentId = sessionState.hostCatalog.selectedConnectionId
        sessionState.hostCatalog.hosts.mapNotNull { host ->
            if (host.connectionId == currentId) return@mapNotNull null
            val snapshot = sessionState.hostSnapshots[host.connectionId] ?: return@mapNotNull null
            val projects = snapshot.projects
                .filter { it.disabled != true && it.id != HOME_PROJECT_ID }
                .sortedBy { it.name.lowercase() }
                .map { it.id to it.name }
            if (projects.isEmpty()) return@mapNotNull null
            ThreadTransferHostOption(hostId = host.connectionId.value, label = host.label, projects = projects)
        }
    }
    val onTransfer: (suspend (String, String) -> Result<Unit>)? = if (destinations.isEmpty() || threadId.isBlank()) {
        null
    } else {
        { targetHostId, targetProjectId ->
            try {
                val sourceApi = app.settings.createBoundApiClient() ?: error("Source host unavailable")
                val exportedJson = withContext(Dispatchers.IO) {
                    ThreadTransferWire.exportThread(threadId, sourceApi)
                }
                val parsedTransferId = runCatching {
                    RemoteJson.parseToJsonElement(exportedJson)
                        .jsonObject["transferId"]?.jsonPrimitive?.content
                }.getOrNull()?.takeIf(String::isNotBlank) ?: UUID.randomUUID().toString()
                val targetConnectionId = ClientConnectionId(targetHostId)
                app.session.selectHost(targetConnectionId)
                var destinationApi: RemoteApiClient? = null
                repeat(20) {
                    val lease = app.settings.hostLease.value
                    if (lease != null && lease.connectionId.value == targetHostId) {
                        val candidate = app.settings.createBoundApiClient()
                        if (candidate != null) {
                            destinationApi = candidate
                            return@repeat
                        }
                    }
                    delay(150L)
                }
                val targetApi = destinationApi ?: error("Target host did not become ready")
                withContext(Dispatchers.IO) {
                    ThreadTransferWire.uploadBundle(parsedTransferId, exportedJson, targetApi)
                    ThreadTransferWire.commitImport(parsedTransferId, targetProjectId, targetApi)
                }
                app.session.refreshSnapshot()
                Result.success(Unit)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Throwable) {
                Result.failure(error)
            }
        }
    }
    return RichChatThreadTransferSupport(destinations, onTransfer)
}
