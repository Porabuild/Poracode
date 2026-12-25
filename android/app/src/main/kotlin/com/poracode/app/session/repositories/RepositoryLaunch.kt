package com.poracode.app.session.repositories

import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.repositories.AddWorktreeRepositoriesRequest
import com.poracode.app.model.repositories.CreateRepositoryWorktreeRequest
import com.poracode.app.model.repositories.ProjectRepositories
import com.poracode.app.model.repositories.ProjectRepository
import com.poracode.app.model.repositories.RepositoryBranchList
import com.poracode.app.model.repositories.RepositoryControlKind
import com.poracode.app.model.repositories.RepositoryException
import com.poracode.app.model.repositories.RepositoryFailure
import com.poracode.app.model.repositories.RepositoryLaunchException
import com.poracode.app.model.repositories.RepositoryLaunchProblem
import com.poracode.app.model.repositories.RepositoryProblem
import com.poracode.app.model.repositories.RepositorySelectionRules
import com.poracode.app.model.repositories.RepositoryWorktree
import com.poracode.app.model.repositories.RepositoryWorktreeMode
import com.poracode.app.model.repositories.WorktreeRepository
import com.poracode.app.model.repositories.asRepositoryProblem
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** What a new thread of a project runs in. */
enum class RepositoryLaunchRoute {
    /** One repository: exactly the existing launch. */
    OneBranch,

    /** Every repository in its own folder, as it is. */
    MainCheckout,
    RepositoryWorktree,
    ;

    companion object {
        fun resolve(list: ProjectRepositories?, mode: RepositoryWorktreeMode): RepositoryLaunchRoute =
            when (RepositorySelectionRules.controlKind(list)) {
                RepositoryControlKind.None -> OneBranch
                RepositoryControlKind.BranchOnly -> MainCheckout
                RepositoryControlKind.Choose ->
                    if (RepositorySelectionRules.worktreeMode(mode, list) == RepositoryWorktreeMode.Branch) {
                        MainCheckout
                    } else {
                        RepositoryWorktree
                    }
            }

        /**
         * A failed search is not a project with one repository, so nothing may start
         * as if it had only the project folder.
         */
        fun requireOneRepository(entry: RepositoryEntry<ProjectRepositories>?) {
            if (entry?.value == null && entry?.failure != null) {
                throw RepositoryLaunchException(RepositoryLaunchProblem.SearchFailed)
            }
        }
    }
}

/** The repositories of the next thread, kept with its prompt. */
class RepositoryLaunchDraft(
    private val store: RepositoriesStore,
    private val connectionId: ClientConnectionId?,
    private val newBranch: () -> String,
    loadBranches: suspend (ProjectRepository) -> RepositoryBranchList = store::branches,
) {
    private data class Attempt(
        val request: CreateRepositoryWorktreeRequest,
        /** Set once the worktrees exist and only the thread start is left. */
        val created: RepositoryWorktree? = null,
    )

    val choices = RepositoryChoices(loadBranches)
    private var attempt: Attempt? = null

    fun reset() {
        choices.reset()
        attempt = null
    }

    /**
     * Makes every worktree or none. The same choice after an uncertain answer repeats the
     * same operation, so nothing is made twice.
     */
    suspend fun createWorktree(list: ProjectRepositories, withChanges: Boolean): RepositoryWorktree {
        val selections = choices.selections(list, withChanges)
        val next = attempt?.takeIf {
            it.request.projectId == list.projectId && it.request.selections == selections &&
                (it.request.transferUncommitted == true) == withChanges
        } ?: Attempt(
            CreateRepositoryWorktreeRequest(
                projectId = list.projectId,
                branch = newBranch(),
                selections = selections,
                operationKey = newOperationKey(),
                transferUncommitted = true.takeIf { withChanges },
                keepChangesInSource = true.takeIf { withChanges },
            ),
        )
        next.created?.let { return it }
        store.requireConnection(connectionId)
        attempt = next
        try {
            return store.create(next.request).also { attempt = next.copy(created = it) }
        } catch (error: RepositoryException) {
            if (!error.failure.keepsOperation) attempt = null
            throw error
        }
    }
}

data class RepositoryAdditionState(val isAdding: Boolean = false, val problem: RepositoryProblem? = null)

/** Adds repositories to a thread that is already running. */
class RepositoryAddition(
    private val store: RepositoriesStore,
    private val connectionId: ClientConnectionId?,
    loadBranches: suspend (ProjectRepository) -> RepositoryBranchList = store::branches,
) {
    val choices = RepositoryChoices(loadBranches)
    private val mutableState = MutableStateFlow(RepositoryAdditionState())
    val state: StateFlow<RepositoryAdditionState> = mutableState.asStateFlow()
    private var attempt: AddWorktreeRepositoriesRequest? = null

    /** Closing the sheet adds nothing. */
    fun reset() {
        choices.reset()
        mutableState.value = RepositoryAdditionState()
    }

    suspend fun add(list: ProjectRepositories, worktreePath: String, inUse: List<WorktreeRepository>): Boolean {
        if (state.value.isAdding) return false
        mutableState.value = RepositoryAdditionState(isAdding = true)
        var problem: RepositoryProblem? = null
        try {
            val selections = choices.selections(
                list,
                withChanges = false,
                preselects = false,
                locked = inUse.mapTo(HashSet()) { it.repositoryId },
            )
            val request = attempt?.takeIf {
                it.projectId == list.projectId && it.worktreePath == worktreePath && it.selections == selections
            } ?: AddWorktreeRepositoriesRequest(list.projectId, worktreePath, selections, newOperationKey())
            store.requireConnection(connectionId)
            attempt = request
            store.add(request)
            attempt = null
            choices.reset()
            return true
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            problem = error.asRepositoryProblem()
            if ((problem as? RepositoryFailure)?.keepsOperation != true) attempt = null
            return false
        } finally {
            mutableState.value = RepositoryAdditionState(problem = problem)
        }
    }
}

internal fun newOperationKey(): String = UUID.randomUUID().toString()

/** A request of one host's project must not go to another host. */
internal fun RepositoriesStore.requireConnection(connectionId: ClientConnectionId?) {
    if (connectionId == null || hostLease.value?.connectionId != connectionId) {
        throw RepositoryException(RepositoryFailure.Unavailable)
    }
}
