package com.poracode.app.session.repositories

import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.repositories.ProjectRepository
import com.poracode.app.model.repositories.RepositoryBranchList
import com.poracode.app.model.repositories.RepositoryControlKind
import com.poracode.app.model.repositories.RepositoryProblem
import com.poracode.app.model.repositories.RepositorySelectionRules
import com.poracode.app.model.repositories.RepositoryWorktree
import com.poracode.app.model.repositories.RepositoryWorktreeMode
import com.poracode.app.model.repositories.asRepositoryProblem
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

data class RepositoryComposerState(
    val mode: RepositoryWorktreeMode = RepositoryWorktreeMode.Branch,
    val isPreparing: Boolean = false,
    /** Why the last thread did not start. */
    val problem: RepositoryProblem? = null,
)

/** Where the composer starts its thread. */
sealed interface PreparedLaunch {
    /** One repository: exactly what the composer has selected. */
    data object AsSelected : PreparedLaunch
    data object MainCheckout : PreparedLaunch
    data class Worktree(val worktree: RepositoryWorktree) : PreparedLaunch
}

/** The repositories of the thread being written, for one project of one host. */
class RepositoryComposer(
    private val store: RepositoriesStore,
    connectionId: ClientConnectionId?,
    private val projectId: String,
    newBranch: () -> String,
    loadBranches: suspend (ProjectRepository) -> RepositoryBranchList = store::branches,
) {
    private val draft = RepositoryLaunchDraft(store, connectionId, newBranch, loadBranches)
    private val mutableState = MutableStateFlow(RepositoryComposerState())
    val state: StateFlow<RepositoryComposerState> = mutableState.asStateFlow()
    val choices: RepositoryChoices get() = draft.choices

    fun setMode(mode: RepositoryWorktreeMode) = mutableState.update { it.copy(mode = mode, problem = null) }

    fun clearProblem() = mutableState.update { it.copy(problem = null) }

    /** The thread has started; the next one chooses again. */
    fun reset() {
        draft.reset()
        mutableState.value = RepositoryComposerState()
    }

    /** Null when nothing may start: another launch is being prepared, or this one failed. */
    suspend fun prepare(): PreparedLaunch? {
        if (state.value.isPreparing) return null
        mutableState.update { it.copy(isPreparing = true, problem = null) }
        try {
            val mode = state.value.mode
            // Changes start from the branch each repository is on now.
            if (store.list(projectId) == null || mode == RepositoryWorktreeMode.WorktreeWithChanges) {
                store.loadProject(projectId)
            }
            RepositoryLaunchRoute.requireOneRepository(store.entry(projectId))
            val list = store.list(projectId)
            return when (RepositoryLaunchRoute.resolve(list, mode)) {
                RepositoryLaunchRoute.OneBranch -> PreparedLaunch.AsSelected
                RepositoryLaunchRoute.MainCheckout -> PreparedLaunch.MainCheckout
                RepositoryLaunchRoute.RepositoryWorktree -> PreparedLaunch.Worktree(
                    draft.createWorktree(
                        checkNotNull(list),
                        withChanges = RepositorySelectionRules.worktreeMode(mode, list) ==
                            RepositoryWorktreeMode.WorktreeWithChanges,
                    ),
                )
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            mutableState.update { it.copy(problem = error.asRepositoryProblem()) }
            return null
        } finally {
            mutableState.update { it.copy(isPreparing = false) }
        }
    }

    /** Whether a worktree of only the project folder may be made. */
    suspend fun allowsSingleWorktree(): Boolean {
        if (store.list(projectId) == null) store.loadProject(projectId)
        return try {
            RepositoryLaunchRoute.requireOneRepository(store.entry(projectId))
            RepositorySelectionRules.controlKind(store.list(projectId)) == RepositoryControlKind.None
        } catch (error: Exception) {
            mutableState.update { it.copy(problem = error.asRepositoryProblem()) }
            false
        }
    }
}
