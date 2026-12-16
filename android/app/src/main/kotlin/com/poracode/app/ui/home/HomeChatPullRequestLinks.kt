package com.poracode.app.ui.home

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.session.AppSession
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.storage.HomeWorkspaceState
import com.poracode.app.ui.richchat.ChatLinkOpener
import com.poracode.app.ui.richchat.ChatPullRequestLinks

@Composable
internal fun rememberChatLinkOpener(
    state: AppSession.UiState,
    enabled: Boolean,
    workspace: HomeWorkspaceState,
    projectRuntime: ProjectSessionRuntime,
    excludedProjectIds: Map<String, Set<String>>,
    onOpenPullRequestReview: (ClientConnectionId, String, Long) -> Unit,
): ChatLinkOpener {
    val latestState by rememberUpdatedState(state)
    val latestWorkspace by rememberUpdatedState(workspace)
    val latestEnabled by rememberUpdatedState(enabled)
    val excluded by rememberUpdatedState(excludedProjectIds)
    val latestReview by rememberUpdatedState(onOpenPullRequestReview)
    return remember(projectRuntime) {
        ChatLinkOpener opener@{ url ->
            if (!latestEnabled) return@opener false
            val link = ChatPullRequestLinks.parse(url) ?: return@opener false
            val current = latestState
            val connectionId = current.hostCatalog.selectedConnectionId ?: return@opener false
            val lease = projectRuntime.hostLease.value ?: return@opener false
            if (lease.connectionId != connectionId || !lease.online || !lease.ready) return@opener false
            val project = ChatPullRequestLinks.orderedProjects(
                current.snapshot?.projects.orEmpty(),
                preferredProjectId = openThread(current)?.projectId,
                workspace = latestWorkspace,
                connectionId = connectionId,
            ).firstOrNull {
                it.id !in excluded[connectionId.value].orEmpty() &&
                    ChatPullRequestLinks.matchesRemote(link, current.hostReplay.gitRemoteUrlsByProjectId[it.id])
            } ?: return@opener false
            latestReview(connectionId, project.id, link.number)
            true
        }
    }
}
