package com.poracode.app.model.repositories

/** Whether the composer offers repositories instead of one branch. */
enum class RepositoryControlKind { Choose, BranchOnly, None }

/** Where a new thread of a project with several repositories runs. */
enum class RepositoryWorktreeMode { Branch, Worktree, WorktreeWithChanges }

/** Which repositories a thread can use, as on the other clients. */
object RepositorySelectionRules {
    /** Above this many repositories the user picks, instead of removing most of them. */
    const val MAXIMUM_PRESELECTED = 8
    const val SEARCH_COUNT_THRESHOLD = 20

    /** The repository at the project folder. Every thread of the project has it. */
    fun root(list: ProjectRepositories?): ProjectRepository? =
        list?.takeIf { it.layout == RepositoryLayout.Superproject }?.repositories?.firstOrNull { it.isRoot }

    /**
     * The root when the others were only added beside it. It is then listed like them, but
     * cannot be left out. A root with repositories inside it is not listed.
     */
    fun peerRoot(list: ProjectRepositories?): ProjectRepository? =
        root(list)?.takeIf { others(list).none { it.source == FOUND_REPOSITORY_SOURCE } }

    /** Repositories the picker and the names list, a peer root first. */
    fun choosable(list: ProjectRepositories?): List<ProjectRepository> =
        listOfNotNull(peerRoot(list)) + others(list)

    /** Repositories whose branches a launch may need: the root can also start alone. */
    fun launchable(list: ProjectRepositories?): List<ProjectRepository> =
        listOfNotNull(root(list)) + others(list)

    fun usableCount(list: ProjectRepositories?): Int =
        (if (list?.layout == RepositoryLayout.Superproject) 1 else 0) +
            others(list).count { it.state == RepositoryState.Ready }

    private fun others(list: ProjectRepositories?): List<ProjectRepository> =
        if (list == null || list.layout == RepositoryLayout.Single) {
            emptyList()
        } else {
            list.repositories.filter { !it.hidden && !it.isRoot }
        }

    /**
     * A project of separate folders has no checkout of its own, so it can only use
     * worktrees. A plain folder with one repository has nothing to choose.
     */
    fun controlKind(list: ProjectRepositories?): RepositoryControlKind = when {
        list == null || list.layout == RepositoryLayout.Single -> RepositoryControlKind.None
        list.layout == RepositoryLayout.Separate || usableCount(list) >= 2 -> RepositoryControlKind.Choose
        list.layout == RepositoryLayout.Folder -> RepositoryControlKind.BranchOnly
        else -> RepositoryControlKind.None
    }

    fun modes(list: ProjectRepositories?): List<RepositoryWorktreeMode> = when {
        controlKind(list) == RepositoryControlKind.BranchOnly -> listOf(RepositoryWorktreeMode.Branch)
        list?.layout == RepositoryLayout.Separate ->
            RepositoryWorktreeMode.entries - RepositoryWorktreeMode.Branch
        else -> RepositoryWorktreeMode.entries
    }

    /** The mode a new thread really uses. */
    fun worktreeMode(mode: RepositoryWorktreeMode, list: ProjectRepositories?): RepositoryWorktreeMode =
        modes(list).let { offered -> mode.takeIf { it in offered } ?: offered.first() }

    /** The last thread's repositories, else all of a few, else none. A peer root is not counted. */
    fun defaultSelection(list: ProjectRepositories): Set<String> {
        val usable = others(list).filter { it.state == RepositoryState.Ready }.map { it.id }
        val last = usable.filter { it in list.lastSelection.orEmpty() }
        return when {
            last.isNotEmpty() -> last.toSet()
            // The last thread used only the project's own repository.
            root(list) != null && list.lastSelection == listOf(ROOT_REPOSITORY_ID) -> emptySet()
            usable.size <= MAXIMUM_PRESELECTED -> usable.toSet()
            else -> emptySet()
        }
    }

    /** A listed root, repositories already in the thread, selected ones, then the rest. */
    fun pickerOrder(
        repositories: List<ProjectRepository>,
        locked: Set<String>,
        selected: Set<String>,
    ): List<ProjectRepository> = repositories.sortedBy {
        when (it.id) {
            ROOT_REPOSITORY_ID -> -1
            in locked -> 0
            in selected -> 1
            else -> 2
        }
    }

    fun matching(repositories: List<ProjectRepository>, query: String): List<ProjectRepository> {
        val wanted = query.trim()
        if (wanted.isEmpty()) return repositories
        return repositories.filter {
            it.name.contains(wanted, ignoreCase = true) ||
                it.description?.contains(wanted, ignoreCase = true) == true
        }
    }

    /** As many names as fit, then how many more there are: `api, web-app +5`. */
    fun namesLabel(names: List<String>, budget: Int = 24): String {
        var shown = names.firstOrNull() ?: return ""
        var count = 1
        for (name in names.drop(1)) {
            if (shown.length + name.length + 2 > budget) break
            shown += ", $name"
            count += 1
        }
        return if (names.size > count) "$shown +${names.size - count}" else shown
    }

    /** Branch names over several repositories and how many have each, the most common first. */
    fun sharedBranches(lists: List<RepositoryBranchList?>): List<Pair<String, Int>> = lists
        .flatMap { list -> list?.branches.orEmpty().map { it.name }.distinct() }
        .groupingBy { it }
        .eachCount()
        .toList()
        .sortedWith(compareByDescending<Pair<String, Int>> { it.second }.thenBy { it.first })
}

/** The branch a new worktree of one repository starts from. */
sealed interface RepositoryBase {
    val name: String

    /** [ref] goes to the host; [name] is what the user reads. */
    data class Ready(override val name: String, val ref: String) : RepositoryBase
    data class Loading(override val name: String) : RepositoryBase
    data class Missing(override val name: String) : RepositoryBase
    data class Unreadable(override val name: String) : RepositoryBase
    data object None : RepositoryBase {
        override val name: String = ""
    }

    /** A branch that is still being read is not a problem yet. */
    val isBroken: Boolean get() = this is Missing || this is Unreadable || this == None

    companion object {
        fun resolve(
            repository: ProjectRepository,
            chosen: String?,
            branches: RepositoryBranchList?,
            hasReadError: Boolean,
            withChanges: Boolean,
            /** The base branch set for the whole project. Used for its own repository. */
            projectBase: String? = null,
        ): RepositoryBase {
            // Uncommitted changes can only be copied onto the branch they were made on.
            if (withChanges) {
                return RepositoryBranchRef.checkedOut(repository.currentBranch)?.let { Ready(it, it) } ?: None
            }
            val current = RepositoryBranchRef.checkedOut(
                branches?.current?.takeIf(String::isNotEmpty) ?: repository.currentBranch,
            )
            val list = branches?.branches
            // As in a project with one repository, a project setting that is gone is ignored.
            val ofProject = projectBase?.takeIf { base ->
                repository.isRoot && base.isNotEmpty() &&
                    (list == null || list.any { it.name == base || RepositoryBranchRef.qualifiedName(it) == base })
            }
            val wanted = chosen ?: repository.baseBranch ?: ofProject ?: branches?.defaultBranch ?: current.orEmpty()
            val name = RepositoryBranchRef.localName(wanted, list.orEmpty())
            if (list == null) return if (hasReadError) Unreadable(name) else Loading(name)
            if (wanted.isEmpty()) return None
            val exists = list.any {
                it.name == wanted || it.name == name || RepositoryBranchRef.qualifiedName(it) == wanted
            }
            return if (exists) Ready(name, RepositoryBranchRef.originRef(wanted, list)) else Missing(wanted)
        }
    }
}

/** Maps between a branch and its remote-tracking ref (`src/shared/worktreeBaseRef.ts`). */
object RepositoryBranchRef {
    /** The branch a status or list names. Null for a detached HEAD. */
    fun checkedOut(branch: String?): String? = branch?.takeIf { it !in DETACHED }

    private val DETACHED = setOf("", "HEAD", "detached", "(detached)")

    fun qualifiedName(branch: RepositoryBranch): String? =
        branch.remote?.takeIf { branch.isRemote && it.isNotEmpty() }?.let { "$it/${branch.name}" }

    fun localName(ref: String, branches: List<RepositoryBranch>): String {
        if (branches.any { !it.isRemote && it.name == ref }) return ref
        branches.firstOrNull { qualifiedName(it) == ref }?.let { return it.name }
        return ref.removePrefix("origin/")
    }

    /** A new worktree starts from the remote's copy of a branch when there is one. */
    fun originRef(name: String, branches: List<RepositoryBranch>): String {
        if (branches.any { qualifiedName(it) == name }) return name
        val local = localName(name, branches)
        val remotes = branches.filter { it.isRemote && it.name == local }
        return remotes.firstOrNull { (it.remote ?: "origin") == "origin" }?.let(::qualifiedName)
            ?: remotes.firstNotNullOfOrNull(::qualifiedName)
            ?: local
    }
}
