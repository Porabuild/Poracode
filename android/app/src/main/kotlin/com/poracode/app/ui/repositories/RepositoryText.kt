package com.poracode.app.ui.repositories

import android.content.res.Resources
import com.poracode.app.R
import com.poracode.app.model.repositories.RepositoryBase
import com.poracode.app.model.repositories.RepositoryBranchRef
import com.poracode.app.model.repositories.RepositoryFailure
import com.poracode.app.model.repositories.RepositoryLaunchProblem
import com.poracode.app.model.repositories.RepositoryProblem
import com.poracode.app.model.repositories.RepositoryRewind
import com.poracode.app.model.repositories.RepositorySelectionRules
import com.poracode.app.model.repositories.RepositoryState
import com.poracode.app.model.repositories.RepositoryWorktreeMode
import com.poracode.app.model.repositories.WorktreeRemovalRepository
import com.poracode.app.session.repositories.RepositorySummary
import com.poracode.app.session.repositories.WorktreeRemovalFindings
import com.poracode.app.session.repositories.WorktreeRemovalState

/** Text of the repository screens, composed from `repositories.xml`. */
internal object RepositoryText {
    fun searchPrompt(resources: Resources, count: Int): String =
        if (count > RepositorySelectionRules.SEARCH_COUNT_THRESHOLD) {
            resources.getString(R.string.repositories_search_count, count.toString())
        } else {
            resources.getString(R.string.repositories_search_repos)
        }

    fun mode(mode: RepositoryWorktreeMode): Int = when (mode) {
        RepositoryWorktreeMode.Branch -> R.string.repositories_mode_branch
        RepositoryWorktreeMode.Worktree -> R.string.repositories_mode_worktree
        RepositoryWorktreeMode.WorktreeWithChanges -> R.string.repositories_mode_worktree_with_changes
    }

    fun notReady(state: RepositoryState): Int =
        if (state == RepositoryState.Missing) {
            R.string.repositories_folder_not_found
        } else {
            R.string.repositories_not_downloaded
        }

    fun base(resources: Resources, base: RepositoryBase): String = when (base) {
        is RepositoryBase.Ready, is RepositoryBase.Loading -> base.name
        is RepositoryBase.Missing -> resources.getString(R.string.repositories_branch_not_found, base.name)
        is RepositoryBase.Unreadable -> resources.getString(R.string.repositories_could_not_read_branches)
        RepositoryBase.None -> resources.getString(R.string.repositories_choose_branch)
    }

    fun summary(resources: Resources, summary: RepositorySummary): String = when (summary) {
        RepositorySummary.Choose -> resources.getString(R.string.repositories_choose_repositories)
        RepositorySummary.NoneFound -> resources.getString(R.string.repositories_none_found)
        is RepositorySummary.Label -> summary.text
        is RepositorySummary.NeedsBranch ->
            resources.getString(R.string.repositories_needs_branch, summary.names)
        is RepositorySummary.NamesFrom ->
            resources.getString(R.string.repositories_names_from, summary.names, summary.branch)
        is RepositorySummary.NamesFromBranches ->
            resources.getString(R.string.repositories_names_from_count, summary.names, summary.count.toString())
        is RepositorySummary.OnBranch -> resources.getQuantityString(
            R.plurals.repositories_repos_on_branch,
            summary.repositories,
            summary.repositories,
            summary.branch,
        )
        is RepositorySummary.OnBranches -> resources.getString(
            R.string.repositories_repos_on_branches,
            summary.repositories.toString(),
            summary.branches.toString(),
        )
    }

    /** `Commit · api`, so the button names the one repository it commits to. */
    fun commitTo(resources: Resources, name: String): String =
        "${resources.getString(R.string.repositories_commit)} · $name"

    fun drift(resources: Resources, branch: String, current: String?): String =
        if (RepositoryBranchRef.checkedOut(current) == null) {
            resources.getString(R.string.repositories_detached_instead, branch)
        } else {
            resources.getString(R.string.repositories_on_instead, current, branch)
        }

    fun changedFiles(resources: Resources, count: Int): String =
        resources.getQuantityString(R.plurals.repositories_changed_files, count, count)

    /** `2 commits, 3 changed files` */
    fun risk(resources: Resources, repository: WorktreeRemovalRepository): String = listOfNotNull(
        repository.unpushed.takeIf { it > 0 }
            ?.let { resources.getQuantityString(R.plurals.repositories_commits, it, it) },
        repository.uncommitted.takeIf { it > 0 }?.let { changedFiles(resources, it) },
    ).joinToString(", ")

    /** `web-app: 2 commits · Folder stays` */
    fun removalLine(resources: Resources, repository: WorktreeRemovalRepository): String = removalLine(
        repository,
        risk(resources, repository),
        resources.getString(R.string.repositories_folder_stays),
    )

    internal fun removalLine(repository: WorktreeRemovalRepository, risk: String, folderStays: String): String =
        "${repository.name}: " + listOfNotNull(risk.ifEmpty { null }, folderStays.takeIf { repository.kept }).joinToString(" · ")

    /** What the removal dialog says; the list of repositories follows it. */
    fun removal(resources: Resources, state: WorktreeRemovalState): String? {
        state.hostMessage?.takeIf(String::isNotBlank)?.let { return it }
        return when (val findings = state.findings) {
            null -> null
            is WorktreeRemovalFindings.Unchecked -> findings.repositoryName
                ?.let { resources.getString(R.string.repositories_unchecked_named, it) }
                ?: resources.getString(R.string.repositories_unchecked)
            is WorktreeRemovalFindings.Checked -> when {
                state.wasRefused -> resources.getString(R.string.repositories_removal_refused)
                findings.atRisk.isNotEmpty() -> resources.getString(R.string.repositories_not_pushed)
                else -> null
            }
        }
    }

    fun rewind(resources: Resources, rewind: RepositoryRewind): String? = rewind(
        rewind,
        summary = resources.getString(R.string.repositories_rewind_summary),
        changedFiles = { changedFiles(resources, it) },
        untouched = { resources.getString(R.string.repositories_rewind_untouched, it) },
    )

    internal fun rewind(
        rewind: RepositoryRewind,
        summary: String,
        changedFiles: (Int) -> String,
        untouched: (String) -> String,
    ): String? = buildList {
        if (rewind.restored.isNotEmpty()) add(summary)
        rewind.restored.forEach { add("${it.name}: ${changedFiles(it.files.size)}") }
        if (rewind.untouched.isNotEmpty()) add(untouched(rewind.untouched.joinToString(", ")))
    }.joinToString("\n").ifEmpty { null }

    fun problem(resources: Resources, problem: RepositoryProblem): String = when (problem) {
        RepositoryLaunchProblem.NothingSelected -> resources.getString(R.string.repositories_choose_repositories)
        RepositoryLaunchProblem.SearchFailed -> resources.getString(R.string.repositories_search_failed)
        is RepositoryLaunchProblem.Base -> when (problem.base) {
            is RepositoryBase.Missing ->
                resources.getString(R.string.repositories_problem_not_found, problem.repository, problem.base.name)
            is RepositoryBase.Unreadable, is RepositoryBase.Loading ->
                resources.getString(R.string.repositories_problem_unreadable, problem.repository)
            RepositoryBase.None, is RepositoryBase.Ready ->
                resources.getString(R.string.repositories_problem_choose, problem.repository)
        }
        RepositoryFailure.Uncertain, RepositoryFailure.Stale -> resources.getString(R.string.repositories_uncertain)
        // The host's sentence names the repository and the reason.
        is RepositoryFailure.Rejected -> problem.message.ifBlank { unavailable(resources) }
        RepositoryFailure.Unavailable, RepositoryFailure.Unsupported -> unavailable(resources)
    }

    private fun unavailable(resources: Resources) = resources.getString(R.string.thread_lifecycle_failure_generic)
}
