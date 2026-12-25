package com.poracode.app.ui.projects.workspace

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.model.GitMutationOutcome
import com.poracode.app.model.GitOperationRequest
import com.poracode.app.model.GitStatusResult
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.model.repositories.ThreadRepositoryScope
import com.poracode.app.protocol.git.GitProcedure
import com.poracode.app.session.projects.GitExecutionResult
import com.poracode.app.session.projects.GitOperationsController
import com.poracode.app.session.projects.ProjectOperationFailure
import com.poracode.app.session.repositories.RepositoryChangeSelection
import com.poracode.app.session.repositories.RepositoryReview
import com.poracode.app.session.repositories.RepositoryReviewState
import com.poracode.app.session.repositories.WorktreeRemovalReview
import com.poracode.app.ui.repositories.LocalRepositories
import com.poracode.app.ui.repositories.RepositoriesAccess
import com.poracode.app.ui.repositories.RepositoryRemovalDialog
import com.poracode.app.ui.repositories.rememberRepositoryScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonPrimitive

/**
 * Git of every repository of the thread or project on screen. Everything here is null or
 * false for a single repository, whose Git section stays the usual one.
 */
internal class ProjectRepositoryReview(
    private val access: RepositoriesAccess?,
    private val target: ProjectWorkspaceTarget,
    private val worktreePath: String?,
    val review: RepositoryReview?,
    val state: RepositoryReviewState,
    /** Known to have one repository, so an empty folder may become one. */
    val allowsInit: Boolean,
) {
    val isMulti: Boolean get() = review != null && state.isMulti
    val changeSelection: RepositoryChangeSelection? get() = state.selection.takeIf { isMulti }
    val selectedStatus: GitStatusResult? get() = state.unit(changeSelection?.repositoryId)?.status
    val selectedDisplayPath: String?
        get() = changeSelection?.let { "${state.unit(it.repositoryId)?.repository?.name}/${it.path}" }

    /** What the diff shows: the change chosen here, or [path] of a single repository. */
    fun diffSource(path: String?, staged: Boolean): RepositoryDiffSource? = if (isMulti) {
        changeSelection?.let { change ->
            review?.target(change.repositoryId)?.let { RepositoryDiffSource(it, change.path, change.staged) }
        }
    } else {
        path?.let { RepositoryDiffSource(target, it, staged) }
    }

    fun clearChangeSelection() {
        review?.select(null)
    }

    suspend fun refresh() {
        if (!isMulti) return
        access?.store?.loadScope(target.identity.projectId, worktreePath)
        review?.refresh()
    }

    suspend fun restoreBranch(repositoryId: String) {
        val store = access?.store ?: return
        val path = worktreePath ?: return
        review?.restoreBranch(repositoryId) { store.restoreBranch(target.identity.projectId, path, it) }
    }
}

internal data class RepositoryDiffSource(val target: ProjectWorkspaceTarget, val path: String, val staged: Boolean)

@Composable
internal fun rememberProjectRepositoryReview(
    target: ProjectWorkspaceTarget,
    worktreePath: String?,
): ProjectRepositoryReview {
    val access = LocalRepositories.current
        ?: return ProjectRepositoryReview(null, target, worktreePath, null, RepositoryReviewState(), true)
    val identity = target.identity
    val repositories = rememberRepositoryScope(identity.connectionId, identity.projectId, worktreePath)
    val review = remember(access, identity, worktreePath) { access.review(identity) }
    LaunchedEffect(review, repositories.scope) {
        review.synchronize(repositories.scope)
        if (!repositories.scope.isMulti) return@LaunchedEffect
        combine(access.gitRevision, access.store.hostLease) { revision, lease ->
            Triple(revision, lease?.key, lease?.online == true && lease.ready)
        }.conflate().collect { (_, _, isReady) ->
            if (isReady) review.refresh()
            // A busy agent sends many notices; one read covers them.
            delay(REFRESH_INTERVAL_MS)
        }
    }
    val state by review.state.collectAsStateWithLifecycle()
    return ProjectRepositoryReview(
        access = access,
        target = target,
        worktreePath = worktreePath,
        review = review,
        // The review follows the scope one frame later and must not show another thread's files.
        state = if (repositories.scope.isMulti) state else RepositoryReviewState(),
        allowsInit = repositories.list?.let { !ThreadRepositoryScope.project(it).isMulti } == true,
    )
}

/**
 * Asks about unpushed work before a thread folder with several repositories is removed.
 * Returns whether the usual confirmation applies to [pending] instead.
 */
@Composable
internal fun rememberWorktreeRemovalConfirmation(
    target: ProjectWorkspaceTarget,
    pending: GitOperationRequest?,
    git: GitOperationsController,
    onRemoved: suspend () -> Unit,
): Boolean {
    val store = LocalRepositories.current?.store ?: return true
    val projectId = target.identity.projectId
    val scope = rememberCoroutineScope()
    val removal = remember(store, target.identity) { WorktreeRemovalReview(store) }
    val state by removal.state.collectAsStateWithLifecycle()
    var plain by remember(target.identity) { mutableStateOf<GitOperationRequest?>(null) }
    val removedPath = pending?.takeIf { it.procedure == GitProcedure.RemoveWorktree }
        ?.let { (it.payload["path"] as? JsonPrimitive)?.content }
    LaunchedEffect(removal, pending) {
        if (removedPath != null && !removal.open(projectId, removedPath)) plain = pending
    }
    state?.let { shown ->
        RepositoryRemovalDialog(
            state = shown,
            onConfirm = { confirmedWork ->
                removal.close()
                git.dismissConfirmation(target.identity)
                scope.launch {
                    val request = gitRemoveWorktreeRequest(target.location, shown.path, confirmedWork)
                    when (val result = git.execute(target, request, confirmed = true)) {
                        is GitExecutionResult.Completed ->
                            if (result.outcome is GitMutationOutcome.Applied) onRemoved()
                        is GitExecutionResult.Failed -> {
                            val failure = result.failure as? ProjectOperationFailure.Remote
                            removal.refused(projectId, shown.path, failure?.code, failure?.hostMessage)
                        }
                        else -> Unit
                    }
                }
            },
            onRetry = { scope.launch { removal.check() } },
            onDismiss = {
                removal.close()
                git.dismissConfirmation(target.identity)
            },
        )
    }
    return removedPath == null || plain == pending
}

private const val REFRESH_INTERVAL_MS = 1_000L
