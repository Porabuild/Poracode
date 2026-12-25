package com.poracode.app.ui.home

import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import com.poracode.app.R
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.model.repositories.RepositoryLaunchException
import com.poracode.app.model.repositories.RepositoryProblem
import com.poracode.app.session.HostPresentation
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.threads.ThreadSessionRuntime
import com.poracode.app.ui.repositories.RepositoryMoveSheet
import com.poracode.app.ui.repositories.RepositoryText
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/** Moves threads to a worktree from the thread list and the open thread, one at a time. */
internal class HomeThreadMover(
    private val scope: CoroutineScope,
    private val richChat: RichChatSessionRuntime,
    private val threadRuntime: ThreadSessionRuntime,
    private val projectRuntime: ProjectSessionRuntime,
) {
    private var isMoving = false
    var hasFailed by mutableStateOf(false)
        private set
    var problem by mutableStateOf<RepositoryProblem?>(null)
        private set

    /** Waits for the user, because the project has several repositories. */
    var pending by mutableStateOf<PendingRepositoryMove?>(null)
        private set
    var onOpenThread: (String) -> Unit = {}

    fun reportFailure() {
        hasFailed = true
    }

    fun clearFailure() {
        hasFailed = false
        problem = null
    }

    fun dismissPending() {
        pending = null
    }

    fun start(item: HostPresentation.UnifiedThreadItem, target: ProjectWorkspaceTarget, bringChanges: Boolean) {
        if (isMoving) return
        isMoving = true
        scope.launch {
            try {
                pending = repositoryMove(
                    item.thread.id, target.identity, item.project.worktreeBaseBranch,
                    bringChanges, threadRuntime, projectRuntime,
                )
                if (pending != null) return@launch
                val moved = moveHomeThreadToWorktree(
                    thread = item.thread, project = item.project, target = target,
                    bringChanges = bringChanges, richChat = richChat,
                    threadRuntime = threadRuntime, projectRuntime = projectRuntime,
                    onOpenThread = { onOpenThread(it) },
                )
                if (!moved) reportFailure()
            } catch (error: RepositoryLaunchException) {
                problem = error.problem
                reportFailure()
            } finally {
                isMoving = false
            }
        }
    }
}

/** The mover together with its sheet and its failure dialog. */
@Composable
internal fun rememberHomeThreadMover(
    richChat: RichChatSessionRuntime,
    threadRuntime: ThreadSessionRuntime,
    projectRuntime: ProjectSessionRuntime,
    openThreadId: String?,
    onOpenThread: (String) -> Unit,
    onRefresh: () -> Unit,
): HomeThreadMover {
    val scope = rememberCoroutineScope()
    val mover = remember(richChat, threadRuntime, projectRuntime) {
        HomeThreadMover(scope, richChat, threadRuntime, projectRuntime)
    }
    mover.onOpenThread = onOpenThread
    mover.pending?.let { pending ->
        RepositoryMoveSheet(
            move = pending.move,
            threadId = pending.threadId,
            list = pending.list,
            onMoved = {
                onRefresh()
                if (openThreadId == pending.threadId) onOpenThread(pending.threadId)
            },
            onDismiss = mover::dismissPending,
        )
    }
    if (mover.hasFailed) {
        val problem = mover.problem?.let { RepositoryText.problem(LocalResources.current, it) }
        AlertDialog(
            onDismissRequest = mover::clearFailure,
            title = { Text(stringResource(R.string.thread_lifecycle_failed)) },
            text = { Text(problem ?: stringResource(R.string.thread_lifecycle_failure_generic)) },
            confirmButton = {
                TextButton(onClick = mover::clearFailure) {
                    Text(stringResource(R.string.thread_lifecycle_close))
                }
            },
        )
    }
    return mover
}
