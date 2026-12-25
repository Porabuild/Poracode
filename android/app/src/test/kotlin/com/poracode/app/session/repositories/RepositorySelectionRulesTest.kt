package com.poracode.app.session.repositories

import com.poracode.app.model.repositories.*
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class RepositorySelectionRulesTest {
    private val rules = RepositorySelectionRules
    private fun folder(repositories: List<ProjectRepository>, last: List<String>? = null) =
        Samples.list(RepositoryLayout.Folder, repositories, last)

    @Test
    fun preselectsUpToEightRepositoriesAndNoneAbove() {
        val eight = (1..8).map { Samples.repository("repo-$it") }
        assertEquals(8, rules.defaultSelection(folder(eight)).size)
        assertTrue(rules.defaultSelection(folder(eight + Samples.repository("repo-9"))).isEmpty())
    }

    @Test
    fun lastSelectionWinsAndDropsWhatIsNoLongerUsable() {
        val all = listOf(
            Samples.repository("api"),
            Samples.repository("web-app"),
            Samples.repository("docs", state = RepositoryState.Missing),
        )
        assertEquals(setOf("web-app"), rules.defaultSelection(folder(all, listOf("web-app", "docs"))))
        assertEquals(setOf("api", "web-app"), rules.defaultSelection(folder(all, listOf("docs"))))
    }

    @Test
    fun controlAppearsOnlyWithSeveralUsableRepositories() {
        val api = Samples.repository("api")
        val root = Samples.repository("")
        val missing = Samples.repository("web-app", state = RepositoryState.NotDownloaded)
        fun kind(layout: RepositoryLayout, vararg values: ProjectRepository) =
            rules.controlKind(Samples.list(layout, values.toList()))
        assertEquals(RepositoryControlKind.None, rules.controlKind(null))
        assertEquals(RepositoryControlKind.None, rules.controlKind(ProjectRepositories.single(PROJECT)))
        assertEquals(RepositoryControlKind.None, kind(RepositoryLayout.Superproject, root, missing))
        assertEquals(RepositoryControlKind.Choose, kind(RepositoryLayout.Superproject, root, api))
        assertEquals(RepositoryControlKind.BranchOnly, kind(RepositoryLayout.Folder, api, missing))
        assertEquals(RepositoryControlKind.Choose, kind(RepositoryLayout.Separate, api))
    }

    @Test
    fun separateFoldersUseOnlyWorktrees() {
        val separate = Samples.list(RepositoryLayout.Separate, listOf(Samples.repository("api")))
        val one = folder(listOf(Samples.repository("api")))
        val (branch, worktree, changes) = RepositoryWorktreeMode.entries
        assertEquals(worktree, rules.worktreeMode(branch, separate))
        assertEquals(changes, rules.worktreeMode(changes, separate))
        assertEquals(branch, rules.worktreeMode(worktree, one))
        assertEquals(worktree, rules.worktreeMode(worktree, null))
        assertEquals(branch, rules.worktreeMode(branch, ProjectRepositories.single(PROJECT)))
    }

    @Test
    fun namesLabelKeepsWithinItsBudget() {
        assertEquals("api, web-app", rules.namesLabel(listOf("api", "web-app")))
        assertEquals("api, web-app +1", rules.namesLabel(listOf("api", "web-app", "a-very-long-repository")))
        assertEquals("", rules.namesLabel(emptyList()))
    }

    @Test
    fun baseResolvesToTheRemoteCopyAndReportsProblems() {
        val api = Samples.repository("api", base = "develop")
        val branches = Samples.branches(listOf("main", "develop"), remote = listOf("develop"))
        fun base(
            list: RepositoryBranchList?,
            chosen: String? = null,
            error: Boolean = false,
            changes: Boolean = false,
        ) = RepositoryBase.resolve(api, chosen, list, error, changes)
        assertEquals(RepositoryBase.Ready("develop", "origin/develop"), base(branches))
        assertEquals(RepositoryBase.Ready("main", "main"), base(branches, chosen = "main"))
        assertEquals(RepositoryBase.Missing("gone"), base(branches, chosen = "gone"))
        assertEquals(RepositoryBase.Loading("develop"), base(null))
        assertTrue(base(null, error = true).isBroken)
        assertEquals(RepositoryBase.Ready("main", "main"), base(branches, changes = true))
    }

    @Test
    fun oneBranchChangesOnlyRepositoriesThatHaveIt() = runTest {
        val lists = mapOf(
            "api" to Samples.branches(listOf("main", "release")),
            "web-app" to Samples.branches(listOf("main")),
        )
        val choices = RepositoryChoices { lists.getValue(it.id) }
        val repositories = Samples.folder.repositories
        choices.load(repositories)
        assertEquals(
            listOf("main" to 2, "release" to 1),
            rules.sharedBranches(repositories.map { choices.state.value.branches[it.id]?.list }),
        )
        choices.useOneBranch("release", repositories)
        assertEquals(mapOf("api" to "release"), choices.state.value.bases)
    }

    @Test
    fun launchSummary() {
        val ready = RepositoryBase.Ready("main", "main")
        val other = RepositoryBase.Ready("develop", "develop")
        assertEquals(
            RepositorySummary.NamesFrom("api, web-app", "main"),
            RepositorySummary.worktree(listOf("api" to ready, "web-app" to ready)),
        )
        assertEquals(
            RepositorySummary.NamesFromBranches("api, web-app", 2),
            RepositorySummary.worktree(listOf("api" to ready, "web-app" to other)),
        )
        assertEquals(
            RepositorySummary.NeedsBranch("web-app"),
            RepositorySummary.worktree(listOf("api" to ready, "web-app" to RepositoryBase.None)),
        )
        assertEquals(
            RepositorySummary.Label("main"),
            RepositorySummary.launch(Samples.folder, RepositoryChoicesState(), RepositoryWorktreeMode.Branch),
        )
    }

    @Test
    fun detachedHeadIsNoBranch() {
        listOf(null, "", "HEAD", "detached", "(detached)").forEach { current ->
            val api = Samples.repository("api", current = current)
            assertEquals(RepositoryBase.None, RepositoryBase.resolve(api, null, null, false, withChanges = true))
            val list = Samples.branches(listOf("main")).copy(current = current.orEmpty())
            assertEquals(RepositoryBase.None, RepositoryBase.resolve(api, null, list, false, withChanges = false))
        }
    }
}
