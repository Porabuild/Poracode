package com.poracode.app.session.repositories

import com.poracode.app.model.repositories.ProjectRepositories
import com.poracode.app.model.repositories.RepositoryBase
import com.poracode.app.model.repositories.RepositoryBranchRef
import com.poracode.app.model.repositories.RepositoryLayout
import com.poracode.app.model.repositories.RepositorySelectionRules
import com.poracode.app.model.repositories.RepositoryState
import com.poracode.app.model.repositories.RepositoryWorktreeMode

/** One line about the repositories of a new thread. The screen turns it into text. */
sealed interface RepositorySummary {
    data object Choose : RepositorySummary
    data object NoneFound : RepositorySummary
    data class NeedsBranch(val names: String) : RepositorySummary
    data class NamesFrom(val names: String, val branch: String) : RepositorySummary
    data class NamesFromBranches(val names: String, val count: Int) : RepositorySummary
    data class Label(val text: String) : RepositorySummary

    /** The repositories that are on [branch]; the others are on none. */
    data class OnBranch(val repositories: Int, val branch: String) : RepositorySummary
    data class OnBranches(val repositories: Int, val branches: Int) : RepositorySummary

    companion object {
        fun launch(
            list: ProjectRepositories,
            choices: RepositoryChoicesState,
            mode: RepositoryWorktreeMode,
        ): RepositorySummary {
            if (mode == RepositoryWorktreeMode.Branch) return mainCheckout(list)
            return worktree(
                choices.launched(list).map {
                    it.name to choices.base(it, mode == RepositoryWorktreeMode.WorktreeWithChanges)
                },
            )
        }

        /** `api, web-app +5 from main` */
        fun worktree(bases: List<Pair<String, RepositoryBase>>): RepositorySummary {
            if (bases.isEmpty()) return Choose
            val blocked = bases.filter { it.second.isBroken }.map { it.first }
            if (blocked.isNotEmpty()) return NeedsBranch(RepositorySelectionRules.namesLabel(blocked))
            val names = RepositorySelectionRules.namesLabel(bases.map { it.first })
            val branches = bases.map { it.second.name }.filter(String::isNotEmpty).distinct()
            return when (branches.size) {
                0 -> Label(names)
                1 -> NamesFrom(names, branches.single())
                else -> NamesFromBranches(names, branches.size)
            }
        }

        /** One branch name when every repository is on it, else how many there are. */
        private fun mainCheckout(list: ProjectRepositories): RepositorySummary {
            val shown = list.repositories.filter {
                !it.hidden && it.state == RepositoryState.Ready &&
                    (list.layout == RepositoryLayout.Superproject || !it.isRoot)
            }
            if (shown.isEmpty()) return NoneFound
            // A repository on a detached HEAD is on no branch, so it is not counted.
            val current = shown.mapNotNull { RepositoryBranchRef.checkedOut(it.currentBranch) }
            val branches = current.distinct()
            return when (branches.size) {
                0 -> Label(RepositorySelectionRules.namesLabel(shown.map { it.name }))
                1 -> if (current.size == shown.size) {
                    Label(branches.single())
                } else {
                    OnBranch(current.size, branches.single())
                }
                else -> OnBranches(current.size, branches.size)
            }
        }
    }
}
