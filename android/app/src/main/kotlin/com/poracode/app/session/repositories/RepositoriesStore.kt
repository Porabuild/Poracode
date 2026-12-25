package com.poracode.app.session.repositories

import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.HOME_PROJECT_ID
import com.poracode.app.model.repositories.AddWorktreeRepositoriesRequest
import com.poracode.app.model.repositories.CreateRepositoryWorktreeRequest
import com.poracode.app.model.repositories.MoveThreadToRepositoryWorktreeRequest
import com.poracode.app.model.repositories.MovedThread
import com.poracode.app.model.repositories.ProjectRepositories
import com.poracode.app.model.repositories.ProjectRepository
import com.poracode.app.model.repositories.ProjectRepositoryPatch
import com.poracode.app.model.repositories.RepositoryBranchList
import com.poracode.app.model.repositories.RepositoryException
import com.poracode.app.model.repositories.RepositoryFailure
import com.poracode.app.model.repositories.RepositoryLayout
import com.poracode.app.model.repositories.RepositoryWorktree
import com.poracode.app.model.repositories.ThreadRepositoryScope
import com.poracode.app.model.repositories.WorktreeRemovalRepository
import com.poracode.app.model.repositories.WorktreeRepository
import com.poracode.app.session.projects.ProjectCapability
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.ProjectSessionKey
import com.poracode.app.session.projects.ProjectsChangedListener
import com.poracode.app.session.projects.currentLease
import com.poracode.app.session.projects.isCurrent
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class RepositoryProjectKey(val connectionId: ClientConnectionId, val projectId: String)

data class RepositoryWorktreeKey(val project: RepositoryProjectKey, val path: String)

/** A later failure keeps the last answer and sets [failure]. */
data class RepositoryEntry<out T>(
    val value: T? = null,
    val failure: RepositoryFailure? = null,
    val isLoading: Boolean = false,
)

data class RepositoriesState(
    val projects: Map<RepositoryProjectKey, RepositoryEntry<ProjectRepositories>> = emptyMap(),
    val worktrees: Map<RepositoryWorktreeKey, RepositoryEntry<List<WorktreeRepository>>> = emptyMap(),
    /** Raised for each projects-changed event, so visible lists read again. */
    val changeCount: Int = 0,
) {
    fun entry(connectionId: ClientConnectionId?, projectId: String) =
        connectionId?.let { projects[RepositoryProjectKey(it, projectId)] }

    fun list(connectionId: ClientConnectionId?, projectId: String) = entry(connectionId, projectId)?.value

    fun worktree(connectionId: ClientConnectionId?, projectId: String, path: String) =
        connectionId?.let { worktrees[RepositoryWorktreeKey(RepositoryProjectKey(it, projectId), path)] }

    fun scope(connectionId: ClientConnectionId?, projectId: String, worktreePath: String?) =
        if (worktreePath.isNullOrEmpty()) {
            ThreadRepositoryScope.project(list(connectionId, projectId))
        } else {
            ThreadRepositoryScope.worktree(
                worktree(connectionId, projectId, worktreePath)?.value,
                list(connectionId, projectId),
            )
        }
}

/** What a removal would lose. A failed check is never the same as nothing. */
sealed interface WorktreeRemovalFindings {
    /** What the user has to know: work at risk first, then clean folders that stay. */
    data class Checked(val listed: List<WorktreeRemovalRepository>) : WorktreeRemovalFindings {
        val atRisk: List<WorktreeRemovalRepository> get() = listed.filter { it.isAtRisk }
    }

    /** [repositoryName] is the one that could not be checked, if the host named one. */
    data class Unchecked(val repositoryName: String? = null) : WorktreeRemovalFindings
}

/**
 * Repositories of projects and of thread worktrees, as the host reports them. The host
 * owns every answer; this only keeps the last one for display.
 */
class RepositoriesStore(
    private val session: StateFlow<ProjectHostLease?>,
    private val gateway: RepositoriesGateway,
    private val scope: CoroutineScope,
) : ProjectsChangedListener {
    private data class Read(val change: Int, val job: Job)

    private val mutableState = MutableStateFlow(RepositoriesState())
    val state: StateFlow<RepositoriesState> = mutableState.asStateFlow()
    val hostLease: StateFlow<ProjectHostLease?> get() = session

    private val lock = Any()
    private val reads = HashMap<Any, Read>()

    /** Raised by every answer that is newer than the lists still being read. */
    private val revisions = HashMap<Any, Int>()

    /** The change notice each worktree was last read for. */
    private val worktreeReadChanges = HashMap<RepositoryWorktreeKey, Int>()

    private val connectionId: ClientConnectionId? get() = session.value?.connectionId

    /** Changes when the host connection does. */
    val sessionKey: ProjectSessionKey? get() = session.value?.key

    fun entry(projectId: String) = state.value.entry(connectionId, projectId)
    fun list(projectId: String) = entry(projectId)?.value
    fun worktree(projectId: String, path: String) = state.value.worktree(connectionId, projectId, path)
    fun scope(projectId: String, worktreePath: String?) =
        state.value.scope(connectionId, projectId, worktreePath)

    override fun onProjectsChanged(connectionId: ClientConnectionId) {
        mutableState.update { it.copy(changeCount = it.changeCount + 1) }
    }

    // Reading

    suspend fun loadProject(projectId: String, refresh: Boolean = false) {
        if (projectId == HOME_PROJECT_ID) return
        val lease = readable() ?: return
        val key = RepositoryProjectKey(lease.connectionId, projectId)
        read(
            key = key,
            lease = lease,
            force = refresh,
            unsupported = ProjectRepositories.single(projectId),
            update = { change ->
                mutableState.update {
                    it.copy(projects = it.projects + (key to change(it.projects[key] ?: RepositoryEntry())))
                }
            },
        ) { gateway.listProject(lease, projectId, refresh) }
    }

    suspend fun loadWorktree(projectId: String, path: String) {
        val lease = readable() ?: return
        val key = RepositoryWorktreeKey(RepositoryProjectKey(lease.connectionId, projectId), path)
        synchronized(lock) { worktreeReadChanges[key] = state.value.changeCount }
        read(
            key = key,
            lease = lease,
            force = false,
            unsupported = emptyList(),
            update = { change ->
                mutableState.update {
                    it.copy(worktrees = it.worktrees + (key to change(it.worktrees[key] ?: RepositoryEntry())))
                }
            },
        ) { gateway.listWorktree(lease, projectId, path) }
    }

    /** Nothing more is asked for a worktree of a single-repository project. */
    suspend fun loadScope(projectId: String, worktreePath: String?) {
        loadProject(projectId)
        if (!worktreePath.isNullOrEmpty() && isMulti(projectId)) loadWorktree(projectId, worktreePath)
    }

    /** Rows only fill in what is missing; an open screen reads the list again. */
    suspend fun loadScopeIfNeeded(projectId: String, worktreePath: String?) {
        if (entry(projectId) == null) loadProject(projectId)
        if (worktreePath.isNullOrEmpty() || !isMulti(projectId)) return
        val key = connectionId?.let { RepositoryWorktreeKey(RepositoryProjectKey(it, projectId), worktreePath) }
            ?: return
        val current = synchronized(lock) { worktreeReadChanges[key] } == state.value.changeCount
        if (!current) loadWorktree(projectId, worktreePath)
    }

    suspend fun branches(repository: ProjectRepository): RepositoryBranchList {
        val lease = readable() ?: throw RepositoryException(RepositoryFailure.Unavailable)
        return gateway.branches(lease, repository).also { requireCurrent(lease) }
    }

    private fun isMulti(projectId: String): Boolean =
        list(projectId)?.let { it.layout != RepositoryLayout.Single } == true

    private suspend fun <T> read(
        key: Any,
        lease: ProjectHostLease,
        force: Boolean,
        unsupported: T,
        update: ((RepositoryEntry<T>) -> RepositoryEntry<T>) -> Unit,
        call: suspend () -> T,
    ) {
        while (true) {
            val running = synchronized(lock) { reads[key] } ?: break
            running.job.join()
            // A read that began before the change notice may have missed it.
            if (!force && running.change == state.value.changeCount) return
        }
        update { it.copy(isLoading = true) }
        val revision = synchronized(lock) { revisions[key] ?: 0 }
        // The read outlives a caller that goes away, because others may wait for it.
        val job = scope.launch(start = CoroutineStart.LAZY) {
            val answer = try {
                RepositoryEntry(value = call())
            } catch (error: RepositoryException) {
                if (error.failure == RepositoryFailure.Unsupported) {
                    RepositoryEntry(value = unsupported)
                } else {
                    RepositoryEntry(failure = error.failure)
                }
            }
            val isNewest = synchronized(lock) {
                if (reads[key]?.job === coroutineContext[Job]) reads.remove(key)
                (revisions[key] ?: 0) == revision
            }
            if (!isNewest) return@launch
            update { last ->
                when {
                    !session.isCurrent(lease) -> last.copy(isLoading = false)
                    answer.failure != null -> last.copy(failure = answer.failure, isLoading = false)
                    else -> answer
                }
            }
        }
        synchronized(lock) { reads[key] = Read(state.value.changeCount, job) }
        job.start()
        job.join()
    }

    // Changing

    suspend fun update(projectId: String, repositoryId: String, patch: ProjectRepositoryPatch) {
        val lease = require(ProjectCapability.Manage)
        val list = gateway.update(lease, projectId, repositoryId, patch)
        requireCurrent(lease)
        accept(RepositoryProjectKey(lease.connectionId, projectId), list)
    }

    suspend fun create(request: CreateRepositoryWorktreeRequest): RepositoryWorktree {
        val lease = operable()
        val created = gateway.create(lease, request)
        requireCurrent(lease)
        accept(lease, request.projectId, created.worktreePath, created.repositories)
        // The host now remembers this selection for the next thread.
        scope.launch { loadProject(request.projectId) }
        return created
    }

    suspend fun add(request: AddWorktreeRepositoriesRequest) {
        val lease = operable()
        val repositories = gateway.add(lease, request)
        requireCurrent(lease)
        accept(lease, request.projectId, request.worktreePath, repositories)
    }

    suspend fun move(request: MoveThreadToRepositoryWorktreeRequest, projectId: String): MovedThread {
        val lease = operable()
        val moved = gateway.move(lease, request)
        // The thread has moved, even if the connection has changed since.
        if (session.isCurrent(lease)) scope.launch { loadWorktree(projectId, moved.worktreePath) }
        return moved
    }

    suspend fun restoreBranch(projectId: String, path: String, repositoryId: String) {
        val lease = operable()
        val restored = gateway.restoreBranch(lease, projectId, path, repositoryId)
        requireCurrent(lease)
        val known = worktree(projectId, path)?.value ?: return loadWorktree(projectId, path)
        accept(lease, projectId, path, known.map { if (it.repositoryId == repositoryId) restored else it })
    }

    private fun accept(key: RepositoryProjectKey, list: ProjectRepositories) {
        synchronized(lock) { revisions[key] = (revisions[key] ?: 0) + 1 }
        mutableState.update { it.copy(projects = it.projects + (key to RepositoryEntry(list))) }
    }

    private fun accept(
        lease: ProjectHostLease,
        projectId: String,
        path: String,
        repositories: List<WorktreeRepository>,
    ) {
        val key = RepositoryWorktreeKey(RepositoryProjectKey(lease.connectionId, projectId), path)
        synchronized(lock) { revisions[key] = (revisions[key] ?: 0) + 1 }
        mutableState.update { it.copy(worktrees = it.worktrees + (key to RepositoryEntry(repositories))) }
    }

    // Removal

    /**
     * Whether this worktree may hold several repositories. A project that could not be
     * searched may, so its removal is checked first.
     */
    suspend fun mayHoldRepositories(projectId: String, path: String): Boolean {
        if (worktree(projectId, path)?.value?.any { !it.isRoot } == true) return true
        if (list(projectId) == null) loadProject(projectId)
        return list(projectId)?.let { it.layout != RepositoryLayout.Single } ?: true
    }

    suspend fun removalFindings(projectId: String, path: String): WorktreeRemovalFindings {
        val lease = readable() ?: return WorktreeRemovalFindings.Unchecked()
        return try {
            val listed = gateway.inspectRemoval(lease, projectId, path)
            if (session.isCurrent(lease)) {
                WorktreeRemovalFindings.Checked(
                    listed.filter { it.isAtRisk || it.kept }.sortedBy { !it.isAtRisk },
                )
            } else {
                WorktreeRemovalFindings.Unchecked()
            }
        } catch (error: RepositoryException) {
            when (val failure = error.failure) {
                RepositoryFailure.Unsupported -> WorktreeRemovalFindings.Checked(emptyList())
                is RepositoryFailure.Rejected -> WorktreeRemovalFindings.Unchecked(
                    list(projectId)?.repositories.orEmpty().map { it.name }
                        .firstOrNull { "$it could not be checked" in failure.message },
                )
                else -> WorktreeRemovalFindings.Unchecked()
            }
        }
    }

    private fun readable(): ProjectHostLease? =
        session.currentLease(ProjectCapability.Read).let { (lease, failure) -> lease.takeIf { failure == null } }

    private fun operable(): ProjectHostLease = require(ProjectCapability.Operate)

    private fun require(capability: ProjectCapability): ProjectHostLease =
        session.currentLease(capability).let { (lease, failure) ->
            lease.takeIf { failure == null }
        } ?: throw RepositoryException(RepositoryFailure.Unavailable)

    private fun requireCurrent(lease: ProjectHostLease) {
        if (!session.isCurrent(lease)) throw RepositoryException(RepositoryFailure.Stale)
    }
}
