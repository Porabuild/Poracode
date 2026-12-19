package com.poracode.app.ui.home

import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.HOME_PROJECT_ID
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.model.RemoteJson
import com.poracode.app.session.AppSession
import com.poracode.app.session.HostPresentation
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.threads.ThreadSessionRuntime
import com.poracode.app.storage.HomeWorkspacePreferences
import com.poracode.app.storage.HomeWorkspaceState
import com.poracode.app.transport.threads.ThreadTransferWire
import com.poracode.app.ui.settings.SettingsUiComposition
import com.poracode.app.ui.thread.ThreadTransferHostOption
import java.net.URLEncoder
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

internal fun buildThreadTransferDestinations(
    state: AppSession.UiState,
    excludedProjectIds: Map<String, Set<String>>,
): List<ThreadTransferHostOption> {
    val currentId = state.hostCatalog.selectedConnectionId
    return state.hostCatalog.hosts.mapNotNull { host ->
        if (host.connectionId == currentId) return@mapNotNull null
        val snapshot = state.hostSnapshots[host.connectionId] ?: return@mapNotNull null
        val excluded = excludedProjectIds[host.connectionId.value].orEmpty()
        val projects = snapshot.projects
            .filter { it.disabled != true && it.id != HOME_PROJECT_ID && it.id !in excluded }
            .sortedBy { it.name.lowercase() }
            .map { it.id to it.name }
        if (projects.isEmpty()) return@mapNotNull null
        ThreadTransferHostOption(
            hostId = host.connectionId.value,
            label = host.label,
            projects = projects,
        )
    }
}

internal fun buildHomeThreadActionCallbacks(
    state: AppSession.UiState,
    workspaceState: HomeWorkspaceState,
    workspaces: HomeWorkspacePreferences,
    excludedProjectIds: Map<String, Set<String>>,
    scope: CoroutineScope,
    richChat: RichChatSessionRuntime,
    threadRuntime: ThreadSessionRuntime,
    projectRuntime: ProjectSessionRuntime,
    settingsComposition: SettingsUiComposition,
    onSelectHost: (ClientConnectionId) -> Unit,
    onRefresh: () -> Unit,
    onOpenThread: (String) -> Unit,
    onCloseThread: () -> Unit,
    onOpenProjectUtility: (ClientConnectionId, String, HomeProjectUtility) -> Unit,
    onNewThreadInWorktree: (projectId: String, worktreePath: String) -> Unit,
    onMoveFailed: () -> Unit,
): HomeThreadActionCallbacks {
    val destinations = buildThreadTransferDestinations(state, excludedProjectIds)
    return HomeThreadActionCallbacks(
        onCloseUnload = { item ->
            scope.launch {
                try {
                    val api = settingsComposition.createBoundApiClient() ?: return@launch
                    val encoded = URLEncoder.encode(item.thread.id, "UTF-8")
                    withContext(Dispatchers.IO) {
                        api.requestText(
                            path = "/api/threads/$encoded/close",
                            method = "POST",
                            jsonBody = "{}",
                            timeoutMs = 15_000L,
                        )
                    }
                    if (state.openThreadId == item.thread.id) onCloseThread()
                    onRefresh()
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Throwable) {
                    onMoveFailed()
                }
            }
        },
        onOpenProject = { item ->
            onOpenProjectUtility(item.connectionId, item.project.id, HomeProjectUtility.Workspace)
        },
        onMoveToWorktree = { item, bringChanges ->
            scope.launch {
                val target = ProjectWorkspaceTarget(
                    ProjectIdentity(item.connectionId, item.project.id),
                    item.project.location,
                )
                val moved = moveHomeThreadToWorktree(
                    thread = item.thread,
                    project = item.project,
                    target = target,
                    bringChanges = bringChanges,
                    richChat = richChat,
                    threadRuntime = threadRuntime,
                    projectRuntime = projectRuntime,
                    onOpenThread = onOpenThread,
                )
                if (!moved) onMoveFailed()
            }
        },
        onNewThreadInWorktree = { item ->
            item.thread.worktreePath?.takeIf(String::isNotBlank)?.let { wtPath ->
                onNewThreadInWorktree(item.project.id, wtPath)
            }
        },
        onMoveToWorkspace = { item, workspaceId ->
            workspaces.assignThread(item.id, workspaceId)
        },
        onTransferToHost = { item, targetHostId, targetProjectId ->
            try {
                val sourceApi = settingsComposition.createBoundApiClient()
                    ?: error("Source host unavailable")
                val exportedJson = withContext(Dispatchers.IO) {
                    ThreadTransferWire.exportThread(item.thread.id, sourceApi)
                }
                val parsedTransferId = runCatching {
                    RemoteJson.parseToJsonElement(exportedJson)
                        .jsonObject["transferId"]?.jsonPrimitive?.content
                }.getOrNull()?.takeIf(String::isNotBlank) ?: UUID.randomUUID().toString()
                val targetConnectionId = ClientConnectionId(targetHostId)
                onSelectHost(targetConnectionId)
                var destinationApi: com.poracode.app.transport.RemoteApiClient? = null
                repeat(25) {
                    if (settingsComposition.hostLease.value?.connectionId == targetConnectionId) {
                        val candidate = settingsComposition.createBoundApiClient()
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
                onRefresh()
                Result.success(Unit)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Throwable) {
                Result.failure(error)
            }
        },
        transferDestinations = destinations,
        workspaces = workspaceState.workspaces,
        activeThreadWorkspaceId = { item -> workspaceState.workspaceForThread(item.id) },
    )
}
