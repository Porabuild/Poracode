package com.poracode.app.session.repositories

import com.poracode.app.model.GitFileChange
import com.poracode.app.model.GitStatusDetail
import com.poracode.app.model.GitStatusResult
import com.poracode.app.model.GitMutationOutcome
import com.poracode.app.model.GitOperationRequest
import com.poracode.app.model.PosixProjectLocation
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.model.repositories.*
import com.poracode.app.session.projects.FakeWorkspaceGateway
import com.poracode.app.session.projects.GitOperationsGateway
import com.poracode.app.session.projects.ProjectHostLease
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull

internal const val PROJECT = "project-1"
internal const val WORKTREE = "/worktrees/feature"

internal object Samples {
    fun repository(
        id: String,
        base: String? = null,
        state: RepositoryState = RepositoryState.Ready,
        current: String? = "main",
        source: String = if (id.isEmpty()) "root" else "found",
    ) = ProjectRepository(
        id = id,
        name = id.ifEmpty { "acme-workspace" },
        location = PosixProjectLocation("/acme-workspace/$id"),
        state = state,
        currentBranch = current,
        baseBranch = base,
        source = source,
    )

    fun list(
        layout: RepositoryLayout,
        repositories: List<ProjectRepository>,
        last: List<String>? = null,
    ) = ProjectRepositories(PROJECT, layout, repositories, last)

    val folder = list(RepositoryLayout.Folder, listOf(repository("api"), repository("web-app")))

    /** The project folder's own repository and two that were added beside it. */
    val peers = list(
        RepositoryLayout.Superproject,
        listOf(
            repository("api", source = "added"),
            repository("web-app", source = "added"),
            repository("", base = "develop"),
        ),
    )

    /** A repository with two others inside it. */
    val superproject = list(
        RepositoryLayout.Superproject,
        listOf(repository(""), repository("api"), repository("web-app", source = "added")),
    )

    fun checkout(id: String) = WorktreeRepository(
        repositoryId = id,
        name = id,
        location = PosixProjectLocation("$WORKTREE/$id"),
        branch = "feature",
        currentBranch = "feature",
    )

    fun branches(local: List<String>, remote: List<String> = emptyList()) = RepositoryBranchList(
        branches = local.mapIndexed { index, name -> RepositoryBranch(name, current = index == 0) } +
            remote.map { RepositoryBranch(it, isRemote = true, remote = "origin") },
        current = local.firstOrNull().orEmpty(),
    )

    fun change(path: String, staged: Boolean = false) = GitFileChange(
        path = path,
        status = "modified",
        staged = staged,
        insertions = 1,
        deletions = 0,
    )

    fun status(
        branch: String = "feature",
        staged: List<GitFileChange> = emptyList(),
        unstaged: List<GitFileChange> = emptyList(),
    ) = GitStatusResult(
        isRepo = true, branch = branch, tracking = "", hasRemote = false, ahead = 0, behind = 0,
        staged = staged, unstaged = unstaged, totalInsertions = 0, totalDeletions = 0,
    )

    val created = RepositoryWorktree(WORKTREE, "feature", listOf(checkout("api"), checkout("web-app")))
    val moved = MovedThread("thread-1", WORKTREE, "feature")
}

internal fun fails(failure: RepositoryFailure): Nothing = throw RepositoryException(failure)

/** Every handler can be replaced; mutations record their requests. */
internal class FakeRepositoriesGateway : RepositoriesGateway {
    var list: suspend () -> ProjectRepositories = { ProjectRepositories.single(PROJECT) }
    var worktree: suspend () -> List<WorktreeRepository> = { emptyList() }
    var removal: suspend () -> List<WorktreeRemovalRepository> = { emptyList() }
    val creations = ArrayDeque<suspend () -> RepositoryWorktree>()
    val moves = ArrayDeque<suspend () -> MovedThread>()
    var branches: suspend (ProjectRepository) -> RepositoryBranchList = {
        Samples.branches(listOf("main"), listOf("main"))
    }
    var listCount = 0
    var worktreeCount = 0
    var inspectCount = 0
    val createRequests = mutableListOf<CreateRepositoryWorktreeRequest>()
    val addRequests = mutableListOf<AddWorktreeRepositoriesRequest>()
    val moveRequests = mutableListOf<MoveThreadToRepositoryWorktreeRequest>()
    val restored = mutableListOf<String>()
    val patches = mutableListOf<ProjectRepositoryPatch>()

    override suspend fun listProject(lease: ProjectHostLease, projectId: String, refresh: Boolean): ProjectRepositories {
        listCount += 1
        return list()
    }

    override suspend fun update(
        lease: ProjectHostLease,
        projectId: String,
        repositoryId: String,
        patch: ProjectRepositoryPatch,
    ): ProjectRepositories {
        patches += patch
        return Samples.folder
    }

    override suspend fun listWorktree(lease: ProjectHostLease, projectId: String, path: String): List<WorktreeRepository> {
        worktreeCount += 1
        return worktree()
    }

    override suspend fun inspectRemoval(
        lease: ProjectHostLease,
        projectId: String,
        path: String,
    ): List<WorktreeRemovalRepository> {
        inspectCount += 1
        return removal()
    }

    override suspend fun create(lease: ProjectHostLease, request: CreateRepositoryWorktreeRequest): RepositoryWorktree {
        createRequests += request
        return creations.removeFirst()()
    }

    override suspend fun add(lease: ProjectHostLease, request: AddWorktreeRepositoriesRequest): List<WorktreeRepository> {
        addRequests += request
        return Samples.created.repositories
    }

    override suspend fun move(lease: ProjectHostLease, request: MoveThreadToRepositoryWorktreeRequest): MovedThread {
        moveRequests += request
        return moves.removeFirst()()
    }

    override suspend fun restoreBranch(
        lease: ProjectHostLease,
        projectId: String,
        path: String,
        repositoryId: String,
    ): WorktreeRepository {
        restored += repositoryId
        return Samples.checkout(repositoryId)
    }

    override suspend fun branches(lease: ProjectHostLease, repository: ProjectRepository) = branches.invoke(repository)
}

/** Status by checkout path; a missing one cannot be read. */
internal class FakeReviewWorkspace(val statuses: MutableMap<String, GitStatusResult>) : FakeWorkspaceGateway() {
    override suspend fun gitStatus(
        lease: ProjectHostLease,
        target: ProjectWorkspaceTarget,
        detail: GitStatusDetail?,
    ): GitStatusResult = statuses[target.location.path] ?: error("unreadable")
}

internal class FakeReviewGit : GitOperationsGateway {
    val requests = mutableListOf<Pair<String, GitOperationRequest>>()
    var outcome: GitMutationOutcome = GitMutationOutcome.Applied(JsonNull)

    override suspend fun read(
        lease: ProjectHostLease,
        target: ProjectWorkspaceTarget,
        request: GitOperationRequest,
    ): JsonElement = JsonNull

    override suspend fun mutate(
        lease: ProjectHostLease,
        target: ProjectWorkspaceTarget,
        request: GitOperationRequest,
    ): GitMutationOutcome {
        requests += target.location.path to request
        return outcome
    }
}
