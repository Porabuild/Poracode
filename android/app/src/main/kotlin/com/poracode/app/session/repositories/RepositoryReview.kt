package com.poracode.app.session.repositories

import com.poracode.app.model.GitFileChange
import com.poracode.app.model.GitMutationOutcome
import com.poracode.app.model.GitOperationRequest
import com.poracode.app.model.GitRequests
import com.poracode.app.model.GitStatusDetail
import com.poracode.app.model.GitStatusResult
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.model.repositories.RepositoryProblem
import com.poracode.app.model.repositories.ScopedRepository
import com.poracode.app.model.repositories.ThreadRepositoryScope
import com.poracode.app.model.repositories.asRepositoryProblem
import com.poracode.app.protocol.git.GitProcedure
import com.poracode.app.session.projects.GitOperationsGateway
import com.poracode.app.session.projects.ProjectCapability
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.ProjectOperationFailure
import com.poracode.app.session.projects.ProjectWorkspaceGateway
import com.poracode.app.session.projects.asProjectFailure
import com.poracode.app.session.projects.currentLease
import com.poracode.app.session.projects.isCurrent
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.serialization.json.JsonPrimitive

/**
 * Git of one repository, on that repository's own location. A file action sent through a
 * unit can only reach the unit's checkout.
 */
data class RepositoryReviewUnit(
    val repository: ScopedRepository,
    val status: GitStatusResult? = null,
    val hasReadFailure: Boolean = false,
    val isBusy: Boolean = false,
    val actionFailure: ProjectOperationFailure? = null,
    val isRestoring: Boolean = false,
    val restoreProblem: RepositoryProblem? = null,
    /** Counts the changes the host has confirmed. */
    val appliedCount: Int = 0,
) {
    val id: String get() = repository.id
    val hasChanges: Boolean
        get() = status != null && (
            status.staged.isNotEmpty() || status.unstaged.isNotEmpty() ||
                status.mergeInProgress == true || !status.conflictFiles.isNullOrEmpty()
            )

    /** The checkout is not on the thread's branch, so a commit would go astray. */
    val hasDrifted: Boolean
        get() = status != null && repository.threadBranch != null && status.branch != repository.threadBranch
}

/** A changed file and the repository it belongs to. */
data class RepositoryChangeSelection(val repositoryId: String, val path: String, val staged: Boolean)

/** A revert waits for the user, in its own repository. */
data class RepositoryConfirmation(val repositoryId: String, val request: GitOperationRequest)

data class RepositoryReviewState(
    val isMulti: Boolean = false,
    val units: List<RepositoryReviewUnit> = emptyList(),
    /** Null shows every repository that has something to say. */
    val filter: String? = null,
    val selection: RepositoryChangeSelection? = null,
    val confirmation: RepositoryConfirmation? = null,
    val commitMessage: String = "",
) {
    fun unit(id: String?): RepositoryReviewUnit? = units.firstOrNull { it.id == id }

    val listed: List<RepositoryReviewUnit>
        get() = unit(filter)?.let { unit -> listOf(unit).filterNot { it.hasReadFailure } }
            ?: units.filter { !it.hasReadFailure && (it.hasChanges || it.hasDrifted) }

    val failed: List<RepositoryReviewUnit>
        get() = units.filter { it.hasReadFailure && (filter == null || filter == it.id) }

    val isLoading: Boolean get() = units.any { it.status == null && !it.hasReadFailure }

    /** Repositories that can be committed. One off the thread's branch cannot. */
    val committable: List<RepositoryReviewUnit> get() = units.filter { it.hasChanges && !it.hasDrifted }

    /** A commit always goes to one named repository. */
    val commitTarget: RepositoryReviewUnit?
        get() = unit(filter)?.takeUnless { it.hasReadFailure || it.hasDrifted }
}

/** The changes of every repository of a thread, one group each. */
class RepositoryReview(
    private val identity: ProjectIdentity,
    private val session: StateFlow<ProjectHostLease?>,
    private val workspace: ProjectWorkspaceGateway,
    private val git: GitOperationsGateway,
) {
    private val mutableState = MutableStateFlow(RepositoryReviewState())
    val state: StateFlow<RepositoryReviewState> = mutableState.asStateFlow()
    private val permits = Semaphore(CONCURRENT_READS)
    private val lock = Any()
    private val readRevisions = HashMap<String, Int>()

    /** Keeps the state of a repository whose checkout has not changed. */
    fun synchronize(scope: ThreadRepositoryScope) = mutableState.update { state ->
        val units = scope.repositories.map { repository ->
            state.unit(repository.id)?.takeIf { it.repository == repository } ?: RepositoryReviewUnit(repository)
        }
        val ids = units.mapTo(HashSet()) { it.id }
        state.copy(
            isMulti = scope.isMulti,
            units = units,
            filter = state.filter?.takeIf { it in ids },
            selection = state.selection?.takeIf { it.repositoryId in ids },
            confirmation = state.confirmation?.takeIf { pending ->
                units.any { it.id == pending.repositoryId && it.repository == state.unit(it.id)?.repository }
            },
        )
    }

    fun filter(repositoryId: String?) = mutableState.update { it.copy(filter = repositoryId) }
    fun setCommitMessage(message: String) = mutableState.update { it.copy(commitMessage = message) }
    fun select(selection: RepositoryChangeSelection?) = mutableState.update { it.copy(selection = selection) }

    fun target(repositoryId: String): ProjectWorkspaceTarget? =
        state.value.unit(repositoryId)?.let { ProjectWorkspaceTarget(identity, it.repository.location) }

    // Reading

    suspend fun refresh() = coroutineScope {
        state.value.units.forEach { unit -> launch { permits.withPermit { refresh(unit.id) } } }
    }

    suspend fun refresh(repositoryId: String) {
        val target = target(repositoryId) ?: return
        val lease = lease(ProjectCapability.Read)
        val revision = synchronized(lock) {
            ((readRevisions[repositoryId] ?: 0) + 1).also { readRevisions[repositoryId] = it }
        }
        val status = try {
            lease?.let { workspace.gitStatus(it, target, GitStatusDetail.Full) }?.takeIf { it.isRepo }
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            null
        }
        if (synchronized(lock) { readRevisions[repositoryId] } != revision) return
        // An answer of a connection that has ended is not this one's.
        if (lease != null && !session.isCurrent(lease)) return
        mutableState.update { state ->
            if (state.unit(repositoryId)?.repository?.location != target.location) return@update state
            // A failed read keeps nothing: old changes must not look current.
            val next = state.replace(repositoryId) { it.copy(status = status, hasReadFailure = status == null) }
            val selection = next.selection
            if (selection?.repositoryId != repositoryId || status == null) return@update next
            val changes = status.staged + status.unstaged
            val change = changes.firstOrNull { it.path == selection.path && it.staged == selection.staged }
                ?: changes.firstOrNull { it.path == selection.path }
            next.copy(selection = change?.let { selection.copy(staged = it.staged) })
        }
    }

    // Actions

    suspend fun perform(procedure: GitProcedure, repositoryId: String, change: GitFileChange? = null) {
        val target = target(repositoryId) ?: return
        val fields = change?.let { mapOf("filePath" to JsonPrimitive(it.path)) }.orEmpty()
        request(repositoryId, GitRequests.create(procedure, target.location, fields))
    }

    /** Sends a prepared action of this repository, after the user confirms one that needs it. */
    suspend fun request(repositoryId: String, request: GitOperationRequest) {
        if (request.requiresConfirmation) {
            mutableState.update { it.copy(confirmation = RepositoryConfirmation(repositoryId, request)) }
        } else {
            submit(repositoryId, request)
        }
    }

    fun cancelConfirmation() = mutableState.update { it.copy(confirmation = null) }

    suspend fun confirm() {
        val pending = state.value.confirmation ?: return
        cancelConfirmation()
        submit(pending.repositoryId, pending.request)
    }

    suspend fun commit() {
        val message = state.value.commitMessage
        val unit = state.value.commitTarget ?: return
        if (message.isBlank()) return
        val request = GitRequests.create(
            GitProcedure.Commit,
            unit.repository.location,
            mapOf("message" to JsonPrimitive(message)),
        )
        if (submit(unit.id, request)) {
            mutableState.update { if (it.commitMessage == message) it.copy(commitMessage = "") else it }
        }
    }

    /** True once the host has confirmed the change. */
    private suspend fun submit(repositoryId: String, request: GitOperationRequest): Boolean {
        val target = target(repositoryId) ?: return false
        if (!begin(repositoryId) { it.copy(isBusy = true, actionFailure = null) }) return false
        var failure: ProjectOperationFailure? = null
        var applied = false
        try {
            val (lease, gateFailure) = session.currentLease(ProjectCapability.Operate)
            if (lease == null || gateFailure != null) {
                failure = gateFailure ?: ProjectOperationFailure.NoSession
            } else {
                applied = git.mutate(lease, target, request) is GitMutationOutcome.Applied
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            failure = error.asProjectFailure(ProjectCapability.Operate, false)
        } finally {
            update(repositoryId) { 
                it.copy(
                    isBusy = false,
                    actionFailure = failure,
                    appliedCount = it.appliedCount + if (applied) 1 else 0,
                )
            }
        }
        refresh(repositoryId)
        return applied
    }

    suspend fun restoreBranch(repositoryId: String, restore: suspend (String) -> Unit) {
        if (!begin(repositoryId) { it.copy(isRestoring = true, restoreProblem = null) }) return
        var problem: RepositoryProblem? = null
        try {
            restore(repositoryId)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            problem = error.asRepositoryProblem()
        } finally {
            update(repositoryId) { it.copy(isRestoring = false, restoreProblem = problem) }
        }
        refresh(repositoryId)
    }

    /** One action at a time in each repository. */
    private fun begin(repositoryId: String, change: (RepositoryReviewUnit) -> RepositoryReviewUnit): Boolean =
        synchronized(lock) {
            val unit = state.value.unit(repositoryId) ?: return false
            if (unit.isBusy || unit.isRestoring) return false
            update(repositoryId, change)
            true
        }

    private fun update(repositoryId: String, change: (RepositoryReviewUnit) -> RepositoryReviewUnit) =
        mutableState.update { it.replace(repositoryId, change) }

    private fun RepositoryReviewState.replace(
        repositoryId: String,
        change: (RepositoryReviewUnit) -> RepositoryReviewUnit,
    ) = copy(units = units.map { if (it.id == repositoryId) change(it) else it })

    private fun lease(capability: ProjectCapability): ProjectHostLease? =
        session.currentLease(capability).let { (lease, failure) -> lease.takeIf { failure == null } }

    private companion object {
        const val CONCURRENT_READS = 4
    }
}
