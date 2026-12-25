package com.poracode.app.ui.repositories

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.model.RemoteThread
import com.poracode.app.model.repositories.ProjectRepositories
import com.poracode.app.model.repositories.RepositoryControlKind
import com.poracode.app.model.repositories.RepositorySelectionRules
import com.poracode.app.model.repositories.ThreadRepositoryScope
import com.poracode.app.session.repositories.RepositoriesStore
import com.poracode.app.session.repositories.RepositoryReview
import kotlinx.coroutines.flow.StateFlow

/** What the repository screens need from the selected host's session. */
class RepositoriesAccess(
    val store: RepositoriesStore,
    val gitRevision: StateFlow<Int>,
    val review: (ProjectIdentity) -> RepositoryReview,
)

/** Null in previews and tests, which then behave as a project with one repository. */
val LocalRepositories = staticCompositionLocalOf<RepositoriesAccess?> { null }

/** The repositories of a thread or project on screen, read again after each change notice. */
data class RepositoryScopeUi(
    val list: ProjectRepositories? = null,
    val scope: ThreadRepositoryScope = ThreadRepositoryScope(),
) {
    val controlKind: RepositoryControlKind get() = RepositorySelectionRules.controlKind(list)
}

@Composable
fun rememberRepositoryScope(
    connectionId: ClientConnectionId?,
    projectId: String?,
    worktreePath: String?,
    /** Rows only fill in what is missing; an open screen reads the list again. */
    onlyIfNeeded: Boolean = false,
): RepositoryScopeUi {
    val store = LocalRepositories.current?.store
    if (store == null || connectionId == null || projectId == null) return RepositoryScopeUi()
    val lease by store.hostLease.collectAsStateWithLifecycle()
    val state by store.state.collectAsStateWithLifecycle()
    val isSelected = lease?.connectionId == connectionId
    LaunchedEffect(store, lease?.key, lease?.ready, lease?.online, isSelected, state.changeCount, projectId, worktreePath) {
        when {
            !isSelected -> Unit
            onlyIfNeeded -> store.loadScopeIfNeeded(projectId, worktreePath)
            else -> store.loadScope(projectId, worktreePath)
        }
    }
    return RepositoryScopeUi(
        list = state.list(connectionId, projectId),
        scope = state.scope(connectionId, projectId, worktreePath),
    )
}

/** Names on a thread row. Only a thread in a worktree of several repositories has any. */
@Composable
fun rememberThreadRepositoryNames(connectionId: ClientConnectionId?, thread: RemoteThread): String? {
    val path = thread.worktreePath?.takeIf(String::isNotBlank) ?: return null
    val names = rememberRepositoryScope(connectionId, thread.projectId, path, onlyIfNeeded = true).scope.names
    return RepositorySelectionRules.namesLabel(names).ifEmpty { null }
}
