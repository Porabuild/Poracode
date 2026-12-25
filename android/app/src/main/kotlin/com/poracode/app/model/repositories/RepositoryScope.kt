package com.poracode.app.model.repositories

import com.poracode.app.chat.RichCheckpoint
import com.poracode.app.chat.RichCheckpointChangedFile
import com.poracode.app.chat.RichOpenRequest
import com.poracode.app.chat.RichRequestType
import com.poracode.app.model.ProjectLocation
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * One repository a thread works in. Its own location sends each Git action to the
 * right checkout, so two files with the same path stay apart.
 */
data class ScopedRepository(
    val id: String,
    val name: String,
    val location: ProjectLocation,
    /** The thread's branch, set only for a checkout in a worktree. */
    val threadBranch: String? = null,
) {
    val isRoot: Boolean get() = id == ROOT_REPOSITORY_ID
}

/** Which repositories a thread works in: its project's own ones, or the set in its worktree. */
data class ThreadRepositoryScope(
    /** False for a single-repository project and for a worktree of only its root. */
    val isMulti: Boolean = false,
    val repositories: List<ScopedRepository> = emptyList(),
    /** The project's own repository is one of several beside each other, so it is named too. */
    val namesRoot: Boolean = false,
) {
    /** Names beside the project, its own repository first if it is named. */
    val names: List<String>
        get() = repositories.filter { namesRoot || !it.isRoot }.sortedBy { !it.isRoot }.map { it.name }

    companion object {
        fun project(list: ProjectRepositories?): ThreadRepositoryScope {
            if (list == null || list.layout == RepositoryLayout.Single) return ThreadRepositoryScope()
            // The project folder of these layouts is not a repository.
            val isFolder = list.layout != RepositoryLayout.Superproject
            val visible = list.repositories.filter { !it.hidden && (!isFolder || !it.isRoot) }
            if (!isFolder && visible.all { it.isRoot }) return ThreadRepositoryScope()
            return ThreadRepositoryScope(
                isMulti = true,
                repositories = visible.filter { it.state == RepositoryState.Ready }
                    .map { ScopedRepository(it.id, it.name, it.location) }
                    .sortedBy { !it.isRoot },
                namesRoot = RepositorySelectionRules.peerRoot(list) != null,
            )
        }

        /** [list] is the project the worktree belongs to, which decides how its root is shown. */
        fun worktree(
            checkouts: List<WorktreeRepository>?,
            list: ProjectRepositories? = null,
        ): ThreadRepositoryScope {
            if (checkouts == null || checkouts.all { it.isRoot }) return ThreadRepositoryScope()
            return ThreadRepositoryScope(
                isMulti = true,
                repositories = checkouts.filter { it.state == "ready" }
                    .map { ScopedRepository(it.repositoryId, it.name, it.location, it.branch) }
                    .sortedBy { !it.isRoot },
                namesRoot = RepositorySelectionRules.peerRoot(list) != null,
            )
        }
    }
}

/** Files a rewind undoes, by the repository they belong to. */
data class RepositoryChangedFiles(
    val id: String,
    val name: String,
    val files: List<RichCheckpointChangedFile>,
) {
    companion object {
        /**
         * In the project's order. A path repeated in one repository counts once, and the
         * same path in two repositories counts twice.
         */
        fun group(
            files: List<RichCheckpointChangedFile>,
            repositories: List<ProjectRepository>,
            projectName: String,
        ): List<RepositoryChangedFiles> {
            val order = repositories.withIndex().associate { (index, value) -> value.id to index }
            return files.groupBy { it.repositoryId ?: ROOT_REPOSITORY_ID }
                .map { (id, changed) ->
                    // A repository taken out of the project since then has only its id left.
                    val name = repositories.firstOrNull { it.id == id }?.name
                        ?: if (id == ROOT_REPOSITORY_ID) projectName else id
                    RepositoryChangedFiles(id, name, changed.distinctBy { it.path }.sortedBy { it.path })
                }
                .sortedWith(compareBy({ order[it.id] ?: Int.MAX_VALUE }, { it.id }))
        }

        /** Files changed by the turns that finished after [checkpoint] was taken. */
        fun after(
            checkpoint: RichCheckpoint,
            turns: List<RichCheckpoint>,
        ): List<RichCheckpointChangedFile> = turns.filter {
            it.checkpointItemId != checkpoint.checkpointItemId &&
                (
                    it.baseCheckpointItemId == checkpoint.checkpointItemId ||
                        it.capturedAt > checkpoint.capturedAt
                    )
        }.flatMap { it.changedFiles.orEmpty() }

        /** Files changed by the turns that a rewind to [checkpointItemId] undoes. */
        fun since(
            checkpointItemId: String,
            itemIds: List<String>,
            turns: List<RichCheckpoint>,
        ): List<RichCheckpointChangedFile> {
            val position = itemIds.withIndex().associate { (index, id) -> id to index }
            val start = position[checkpointItemId] ?: return emptyList()
            return turns.filter { turn -> (position[turn.baseCheckpointItemId] ?: -1) >= start }
                .flatMap { it.changedFiles.orEmpty() }
        }
    }
}

/** What a rewind does to each repository of the thread. */
data class RepositoryRewind(
    val restored: List<RepositoryChangedFiles>,
    /** Names of the repositories added after the checkpoint, which a rewind leaves alone. */
    val untouched: List<String>,
) {
    companion object {
        /** [files] are those of the turns undone; [current] is what the thread works in now. */
        fun to(
            checkpointItemId: String,
            files: List<RichCheckpointChangedFile>,
            checkpoints: List<RichCheckpoint>,
            repositories: List<ProjectRepository>,
            current: List<ScopedRepository>,
            projectName: String,
        ): RepositoryRewind {
            val groups = RepositoryChangedFiles.group(files, repositories, projectName)
            val checkpoint = checkpoints.firstOrNull { it.checkpointItemId == checkpointItemId }
                ?: return RepositoryRewind(groups, emptyList())
            val saved = checkpoint.repositoryIds?.toSet() ?: setOf(ROOT_REPOSITORY_ID)
            val hidden = repositories.filter { it.hidden }.mapTo(HashSet()) { it.id }
            return RepositoryRewind(
                restored = groups.filter { it.id in saved },
                untouched = current.filter { it.id !in saved && it.id !in hidden }.map { it.name },
            )
        }
    }
}

/** The agent's request to work in one more repository. */
data class AddRepositoryRequest(
    val name: String,
    val reason: String?,
    val allowOptionId: String,
    val denyOptionId: String,
) {
    companion object {
        fun parse(request: RichOpenRequest): AddRepositoryRequest? {
            if (request.type != RichRequestType.TOOL_CALL_APPROVAL) return null
            val details = request.payload.details as? JsonObject ?: return null
            if (details.text("kind") != "add_repository") return null
            val name = details.text("name") ?: return null
            val ids = request.payload.options.orEmpty().map { it.optionId }
            return AddRepositoryRequest(
                name = name,
                reason = details.text("reason"),
                allowOptionId = ids.firstOrNull { it.startsWith("allow") } ?: "allow",
                denyOptionId = ids.firstOrNull { it.startsWith("deny") } ?: "deny",
            )
        }

        private fun JsonObject.text(key: String): String? =
            (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()?.takeIf(String::isNotEmpty)
    }
}
