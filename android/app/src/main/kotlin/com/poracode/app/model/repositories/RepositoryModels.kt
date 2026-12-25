package com.poracode.app.model.repositories

import com.poracode.app.model.ProjectLocation
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** The id of the repository at the project folder. */
const val ROOT_REPOSITORY_ID = ""

/** [ProjectRepository.source] of a repository inside the project folder. */
const val FOUND_REPOSITORY_SOURCE = "found"

@Serializable
enum class RepositoryLayout {
    @SerialName("single") Single,
    @SerialName("superproject") Superproject,
    @SerialName("folder") Folder,
    @SerialName("separate") Separate,
}

@Serializable
enum class RepositoryState {
    @SerialName("ready") Ready,
    @SerialName("missing") Missing,
    @SerialName("not_downloaded") NotDownloaded,
}

@Serializable
data class ProjectRepository(
    val id: String,
    val name: String,
    val location: ProjectLocation,
    val source: String = FOUND_REPOSITORY_SOURCE,
    val submodule: Boolean = false,
    val state: RepositoryState = RepositoryState.Ready,
    val currentBranch: String? = null,
    val description: String? = null,
    val baseBranch: String? = null,
    val hidden: Boolean = false,
) {
    val isRoot: Boolean get() = id == ROOT_REPOSITORY_ID
}

@Serializable
data class ProjectRepositories(
    val projectId: String,
    val layout: RepositoryLayout,
    val repositories: List<ProjectRepository>,
    val lastSelection: List<String>? = null,
    val truncated: Boolean? = null,
) {
    companion object {
        /** What a host without the feature has: one repository, at the project folder. */
        fun single(projectId: String) =
            ProjectRepositories(projectId, RepositoryLayout.Single, emptyList())
    }
}

@Serializable
data class WorktreeRepository(
    val repositoryId: String,
    val name: String,
    val location: ProjectLocation,
    val branch: String,
    /** Absent when the checkout is on no branch or its folder is gone. */
    val currentBranch: String? = null,
    val missing: Boolean? = null,
    val createdByUs: Boolean = true,
    val state: String = "ready",
) {
    val isRoot: Boolean get() = repositoryId == ROOT_REPOSITORY_ID
}

@Serializable
data class RepositoryBaseSelection(val repositoryId: String, val baseBranch: String)

@Serializable
data class CreateRepositoryWorktreeRequest(
    val projectId: String,
    val branch: String? = null,
    val selections: List<RepositoryBaseSelection>,
    val operationKey: String,
    val transferUncommitted: Boolean? = null,
    val keepChangesInSource: Boolean? = null,
)

@Serializable
data class RepositoryWorktree(
    val worktreePath: String,
    val branch: String,
    val repositories: List<WorktreeRepository>,
)

@Serializable
data class AddWorktreeRepositoriesRequest(
    val projectId: String,
    val worktreePath: String,
    val selections: List<RepositoryBaseSelection>,
    val operationKey: String,
)

/** The host stops the agent, moves the thread and starts the agent again. */
@Serializable
data class MoveThreadToRepositoryWorktreeRequest(
    val threadId: String,
    val selections: List<RepositoryBaseSelection>,
    val withChanges: Boolean,
    val operationKey: String,
)

@Serializable
data class MovedThread(
    val threadId: String,
    val worktreePath: String,
    val branch: String,
    val changesTransferred: Boolean? = null,
    /** Repositories whose main checkout kept a copy of the changes. */
    val changesKeptIn: List<String>? = null,
)

@Serializable
data class WorktreeRemovalRepository(
    val repositoryId: String,
    val name: String,
    val uncommitted: Int,
    val unpushed: Int,
    /** Poracode did not make this worktree, so its folder and branch stay on disk. */
    val kept: Boolean = false,
) {
    val isAtRisk: Boolean get() = uncommitted > 0 || unpushed > 0
    val confirmed: ConfirmedRepositoryWork get() = ConfirmedRepositoryWork(repositoryId, uncommitted, unpushed)
}

/** Work the user has seen and agreed to lose. The host refuses if there is more by then. */
@Serializable
data class ConfirmedRepositoryWork(val repositoryId: String, val uncommitted: Int, val unpushed: Int)

@Serializable
data class RepositoryBranch(
    val name: String,
    val current: Boolean = false,
    val isRemote: Boolean = false,
    val remote: String? = null,
)

/** The `gitListBranches` result, as the repository features read it. */
@Serializable
data class RepositoryBranchList(
    val branches: List<RepositoryBranch>,
    val current: String = "",
    val defaultBranch: String? = null,
)

/** A null [value] clears the saved setting; an absent change keeps it. */
data class RepositoryTextChange(val value: String?)

data class ProjectRepositoryPatch(
    val description: RepositoryTextChange? = null,
    val baseBranch: RepositoryTextChange? = null,
    val hidden: Boolean? = null,
) {
    val isEmpty: Boolean get() = description == null && baseBranch == null && hidden == null

    fun wire(): JsonObject = buildJsonObject {
        description?.let { change ->
            if (change.value == null) put("description", JsonNull) else put("description", change.value)
        }
        baseBranch?.let { change ->
            if (change.value == null) put("baseBranch", JsonNull) else put("baseBranch", change.value)
        }
        hidden?.let { put("hidden", it) }
    }
}

/** Anything a repository screen has to tell the user. */
sealed interface RepositoryProblem

/** Why a thread cannot start yet. The prompt stays in the composer. */
sealed interface RepositoryLaunchProblem : RepositoryProblem {
    data object NothingSelected : RepositoryLaunchProblem

    /** The host could not look for repositories, so one branch must not be assumed. */
    data object SearchFailed : RepositoryLaunchProblem

    data class Base(val repository: String, val base: RepositoryBase) : RepositoryLaunchProblem
}

/** Why a repository call did not work. The host's sentence is kept: it names the repository. */
sealed interface RepositoryFailure : RepositoryProblem {
    data object Unavailable : RepositoryFailure

    /** The host is older than this feature. */
    data object Unsupported : RepositoryFailure

    /** The request may have been carried out. A retry must reuse its operation key. */
    data object Uncertain : RepositoryFailure

    /** The answer belongs to a host connection that has ended. */
    data object Stale : RepositoryFailure

    data class Rejected(val code: String, val message: String) : RepositoryFailure

    /** The outcome is unknown, so a retry has to continue the same operation. */
    val keepsOperation: Boolean get() = this == Uncertain || this == Stale
}

class RepositoryException(val failure: RepositoryFailure) : Exception("Repository request failed.")

class RepositoryLaunchException(val problem: RepositoryLaunchProblem) : Exception("The thread cannot start yet.")

fun Exception.asRepositoryProblem(): RepositoryProblem = when (this) {
    is RepositoryException -> failure
    is RepositoryLaunchException -> problem
    else -> RepositoryFailure.Unavailable
}
