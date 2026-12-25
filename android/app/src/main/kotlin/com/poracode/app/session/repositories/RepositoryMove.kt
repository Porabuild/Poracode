package com.poracode.app.session.repositories

import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.repositories.MoveThreadToRepositoryWorktreeRequest
import com.poracode.app.model.repositories.MovedThread
import com.poracode.app.model.repositories.ProjectRepositories
import com.poracode.app.model.repositories.ProjectRepository
import com.poracode.app.model.repositories.RepositoryBranchList
import com.poracode.app.model.repositories.RepositoryFailure
import com.poracode.app.model.repositories.RepositoryProblem
import com.poracode.app.model.repositories.ThreadRepositoryScope
import com.poracode.app.model.repositories.asRepositoryProblem
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/** Starts the setup scripts in the folder a thread moved to; false if they did not start. */
fun interface RepositoryMoveSetup {
    suspend fun run(projectId: String, worktreePath: String): Boolean
}

data class RepositoryMoveState(
    val isReading: Boolean = false,
    val isMoving: Boolean = false,
    val problem: RepositoryProblem? = null,
    /** Repositories whose changes go with the thread. */
    val changed: List<RepositoryReviewUnit> = emptyList(),
    val unreadable: List<String> = emptyList(),
    /** Set once the thread has moved, whether or not its setup started. */
    val moved: MovedThread? = null,
    val hasSetupFailed: Boolean = false,
    /** Names of the repositories whose main checkout kept its changes. */
    val keptIn: List<String> = emptyList(),
) {
    /** Changes decide which repositories move. Without any, the user does. */
    val isChoosing: Boolean get() = !isReading && changed.all { it.repository.isRoot }
}

/** Moves a running thread and the repositories it works in to a new worktree. */
class RepositoryMove(
    val withChanges: Boolean,
    private val store: RepositoriesStore,
    private val connectionId: ClientConnectionId?,
    private val review: RepositoryReview,
    private val setup: RepositoryMoveSetup,
    projectBase: String? = null,
    loadBranches: suspend (ProjectRepository) -> RepositoryBranchList = store::branches,
) {
    val choices = RepositoryChoices(loadBranches).apply { setProjectBase(projectBase) }
    private val mutableState = MutableStateFlow(RepositoryMoveState(isReading = withChanges))
    val state: StateFlow<RepositoryMoveState> = mutableState.asStateFlow()

    /** Kept while its answer is unknown, so a retry continues the same move. */
    private var attempt: MoveThreadToRepositoryWorktreeRequest? = null

    suspend fun read(list: ProjectRepositories) {
        if (!withChanges) return
        mutableState.update { it.copy(isReading = true) }
        review.synchronize(ThreadRepositoryScope.project(list))
        review.refresh()
        val units = review.state.value.units
        val changed = units.filter { it.hasChanges }
        val ids = changed.filterNot { it.repository.isRoot }.mapTo(HashSet()) { it.id }
        if (ids.isNotEmpty()) choices.choose(ids)
        mutableState.update {
            it.copy(
                isReading = false,
                changed = changed,
                unreadable = units.filter { unit -> unit.status == null }.map { unit -> unit.repository.name },
            )
        }
    }

    /** The status just read is newer than the project's list. */
    private fun ProjectRepositories.onReadBranches() = copy(
        repositories = repositories.map { repository ->
            val status = review.state.value.unit(repository.id)?.status
            if (status == null) repository else repository.copy(currentBranch = status.branch)
        },
    )

    /** True once the thread has moved. A second call after that does nothing. */
    suspend fun move(threadId: String, list: ProjectRepositories): Boolean {
        val before = state.value
        if (before.moved != null) return true
        if (before.isMoving || before.isReading) return false
        mutableState.update { it.copy(isMoving = true, problem = null) }
        try {
            val selections = choices.selections(if (withChanges) list.onReadBranches() else list, withChanges)
            val request = attempt?.takeIf { it.threadId == threadId && it.selections == selections }
                ?: MoveThreadToRepositoryWorktreeRequest(threadId, selections, withChanges, newOperationKey())
            store.requireConnection(connectionId)
            val startedOn = store.sessionKey
            attempt = request
            val moved = store.move(request, list.projectId)
            attempt = null
            val names = list.repositories.associate { it.id to it.name }
            mutableState.update {
                it.copy(moved = moved, keptIn = moved.changesKeptIn.orEmpty().map { id -> names[id] ?: id })
            }
            // Another connection did not ask for this move, so it starts no scripts.
            if (store.sessionKey == startedOn) {
                val hasStarted = setup.run(list.projectId, moved.worktreePath)
                mutableState.update { it.copy(hasSetupFailed = !hasStarted) }
            }
            return true
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            val problem = error.asRepositoryProblem()
            if ((problem as? RepositoryFailure)?.keepsOperation != true) attempt = null
            mutableState.update { it.copy(problem = problem) }
            return false
        } finally {
            mutableState.update { it.copy(isMoving = false) }
        }
    }
}
