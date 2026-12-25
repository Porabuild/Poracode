package com.poracode.app.session.repositories

import com.poracode.app.model.repositories.ProjectRepositories
import com.poracode.app.model.repositories.ProjectRepository
import com.poracode.app.model.repositories.RepositoryBase
import com.poracode.app.model.repositories.RepositoryBaseSelection
import com.poracode.app.model.repositories.RepositoryBranchList
import com.poracode.app.model.repositories.RepositoryLaunchException
import com.poracode.app.model.repositories.RepositoryLaunchProblem
import com.poracode.app.model.repositories.RepositorySelectionRules
import com.poracode.app.model.repositories.RepositoryState
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit

data class RepositoryBranches(val list: RepositoryBranchList? = null, val hasReadError: Boolean = false)

data class RepositoryChoicesState(
    /** Null until the user changes the preselected set. */
    val chosen: Set<String>? = null,
    val bases: Map<String, String> = emptyMap(),
    val branches: Map<String, RepositoryBranches> = emptyMap(),
    /** The base branch set for the whole project, which its own repository starts from. */
    val projectBase: String? = null,
) {
    /** A root listed beside the others is part of every new thread, whatever the user chose. */
    fun selected(list: ProjectRepositories, preselects: Boolean = true): Set<String> {
        val fixed = RepositorySelectionRules.peerRoot(list)?.id.takeIf { preselects }
        val usable = RepositorySelectionRules.choosable(list)
            .filter { it.state == RepositoryState.Ready && !it.isRoot }
            .mapTo(LinkedHashSet()) { it.id }
        val selected = when {
            chosen != null -> usable intersect chosen
            preselects -> RepositorySelectionRules.defaultSelection(list)
            else -> emptySet()
        }
        return setOfNotNull(fixed) + selected
    }

    /** What a new thread starts with: the selected repositories, else the root alone if there is one. */
    fun launched(list: ProjectRepositories): List<ProjectRepository> {
        val ids = selected(list)
        return RepositorySelectionRules.choosable(list).filter { it.id in ids }
            .ifEmpty { listOfNotNull(RepositorySelectionRules.root(list)) }
    }

    fun base(repository: ProjectRepository, withChanges: Boolean): RepositoryBase {
        val known = branches[repository.id]
        return RepositoryBase.resolve(
            repository = repository,
            chosen = bases[repository.id],
            branches = known?.list,
            hasReadError = known?.hasReadError == true,
            withChanges = withChanges,
            projectBase = projectBase,
        )
    }
}

/**
 * Which repositories a thread will use and the branch each one starts from.
 * Shared by the new-thread, running-thread and move sheets.
 */
class RepositoryChoices(private val loadBranches: suspend (ProjectRepository) -> RepositoryBranchList) {
    private val mutableState = MutableStateFlow(RepositoryChoicesState())
    val state: StateFlow<RepositoryChoicesState> = mutableState.asStateFlow()
    private val locks = ConcurrentHashMap<String, Mutex>()
    private val permits = Semaphore(CONCURRENT_READS)

    @Volatile private var epoch = 0

    fun reset() {
        epoch += 1
        mutableState.update { RepositoryChoicesState(projectBase = it.projectBase) }
    }

    fun setProjectBase(branch: String?) = mutableState.update { it.copy(projectBase = branch) }

    fun toggle(repository: ProjectRepository, list: ProjectRepositories, preselects: Boolean = true) {
        if (repository.state != RepositoryState.Ready || repository.isRoot) return
        mutableState.update {
            val selected = it.selected(list, preselects)
            it.copy(
                chosen = if (repository.id in selected) selected - repository.id else selected + repository.id,
            )
        }
    }

    fun choose(repositoryIds: Set<String>) = mutableState.update { it.copy(chosen = repositoryIds) }

    fun setBase(branch: String, repositoryId: String) =
        mutableState.update { it.copy(bases = it.bases + (repositoryId to branch)) }

    /** Applies to the repositories that have the branch. The others keep theirs. */
    fun useOneBranch(name: String, repositories: List<ProjectRepository>) = mutableState.update { state ->
        val having = repositories.filter { repository ->
            state.branches[repository.id]?.list?.branches.orEmpty().any { it.name == name }
        }
        state.copy(bases = state.bases + having.associate { it.id to name })
    }

    suspend fun load(repositories: List<ProjectRepository>, refresh: Boolean = false) = coroutineScope {
        repositories.filter { it.state == RepositoryState.Ready }.forEach { launch { load(it, refresh) } }
    }

    private suspend fun load(repository: ProjectRepository, refresh: Boolean) {
        // A second caller waits for the first answer instead of asking again.
        locks.getOrPut(repository.id) { Mutex() }.withLock {
            val known = state.value.branches[repository.id]?.list
            if (!refresh && known != null) return
            val started = epoch
            val answer = try {
                RepositoryBranches(permits.withPermit { loadBranches(repository) })
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                RepositoryBranches(known, hasReadError = true)
            }
            mutableState.update {
                if (epoch == started) it.copy(branches = it.branches + (repository.id to answer)) else it
            }
        }
    }

    /**
     * Base branches of the selected repositories. Branch lists are read first if needed, which
     * uncommitted changes do not: they stay on the current branch. Throws the first
     * problem, naming its repository.
     */
    suspend fun selections(
        list: ProjectRepositories,
        withChanges: Boolean,
        preselects: Boolean = true,
        locked: Set<String> = emptySet(),
    ): List<RepositoryBaseSelection> {
        val repositories = if (preselects) {
            state.value.launched(list).filter { it.id !in locked }
        } else {
            val ids = state.value.selected(list, preselects = false) - locked
            RepositorySelectionRules.choosable(list).filter { it.id in ids }
        }
        if (repositories.isEmpty()) throw RepositoryLaunchException(RepositoryLaunchProblem.NothingSelected)
        if (!withChanges) load(repositories)
        val loaded = state.value
        return repositories.map { repository ->
            val base = loaded.base(repository, withChanges)
            if (base !is RepositoryBase.Ready) {
                throw RepositoryLaunchException(RepositoryLaunchProblem.Base(repository.name, base))
            }
            RepositoryBaseSelection(repository.id, base.ref)
        }
    }

    private companion object {
        const val CONCURRENT_READS = 6
    }
}
