package com.poracode.app.session.repositories

import com.poracode.app.model.repositories.*
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.connectionA
import com.poracode.app.session.projects.lease
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The repository at the project folder: listed beside added ones, left out above found ones. */
class RootRepositoryTest {
    private val rules = RepositorySelectionRules
    private val session = MutableStateFlow<ProjectHostLease?>(lease())
    private val gateway = FakeRepositoriesGateway().apply {
        branches = { Samples.branches(listOf("main", "develop"), listOf("main", "develop")) }
    }
    private fun TestScope.store() = RepositoriesStore(session, gateway, backgroundScope)
    private fun TestScope.draft() = RepositoryLaunchDraft(store(), connectionA, newBranch = { "feature" })
    private fun ids(repositories: List<ProjectRepository>) = repositories.map { it.id }

    /** What the host is asked to create, as repository to base branch. */
    private suspend fun RepositoryLaunchDraft.launch(
        list: ProjectRepositories,
        withChanges: Boolean = false,
    ): List<Pair<String, String>> {
        gateway.creations += { Samples.created }
        createWorktree(list, withChanges)
        return gateway.createRequests.last().selections.map { it.repositoryId to it.baseBranch }
    }

    @Test
    fun rootIsListedFirstBesideAddedRepositories() {
        val listed = rules.choosable(Samples.peers)
        assertEquals(listOf("", "api", "web-app"), ids(listed))
        assertEquals(listOf("", "web-app", "api"), ids(rules.pickerOrder(listed, setOf("web-app"), setOf("", "api"))))
        assertEquals(3, rules.usableCount(Samples.peers))
    }

    @Test
    fun aHiddenFoundRepositoryDoesNotCount() {
        val hidden = Samples.repository("docs").copy(hidden = true)
        val list = Samples.peers.copy(repositories = Samples.peers.repositories + hidden)
        assertEquals("", rules.peerRoot(list)?.id)
    }

    @Test
    fun rootRowStaysSelected() {
        val choices = RepositoryChoices { Samples.branches(listOf("main")) }
        val (root, api, web) = rules.choosable(Samples.peers)
        choices.toggle(root, Samples.peers)
        assertEquals(setOf("", "api", "web-app"), choices.state.value.selected(Samples.peers))
        choices.toggle(api, Samples.peers)
        choices.toggle(web, Samples.peers)
        assertEquals(setOf(""), choices.state.value.selected(Samples.peers))
        choices.choose(setOf("api"))
        assertEquals(setOf("", "api"), choices.state.value.selected(Samples.peers))
    }

    @Test
    fun manyAddedRepositoriesLeaveOnlyTheRootSelected() {
        val added = (1..9).map { Samples.repository("repo-$it", source = "added") }
        val list = Samples.peers.copy(repositories = listOf(Samples.repository("")) + added)
        assertEquals(setOf(""), RepositoryChoicesState().selected(list))
        assertEquals(9, RepositoryChoicesState().selected(list.copy(repositories = list.repositories.dropLast(1))).size)
    }

    @Test
    fun rootOnlyIsRememberedForTheNextThread() = runTest {
        val last = listOf(ROOT_REPOSITORY_ID)
        val peers = Samples.peers.copy(lastSelection = last)
        assertEquals(setOf(""), RepositoryChoicesState().selected(peers))
        assertEquals(listOf("" to "origin/develop"), draft().launch(peers))
        val found = Samples.superproject.copy(lastSelection = last)
        assertTrue(RepositoryChoicesState().selected(found).isEmpty())
        assertEquals(listOf("" to "origin/main"), draft().launch(found))
    }

    @Test
    fun lastRepositoriesThatAreGoneFallBackToTheOrdinaryDefault() {
        listOf(listOf("", "docs"), listOf("docs")).forEach { last ->
            val gone = Samples.repository("docs", state = RepositoryState.Missing, source = "added")
            val list = Samples.peers.copy(repositories = Samples.peers.repositories + gone, lastSelection = last)
            assertEquals(setOf("", "api", "web-app"), RepositoryChoicesState().selected(list))
            assertEquals(
                setOf("api", "web-app"),
                RepositoryChoicesState().selected(Samples.superproject.copy(lastSelection = last)),
            )
        }
    }

    @Test
    fun rootSendsItsOwnBaseBranch() = runTest {
        val expected = listOf("api" to "origin/main", "web-app" to "origin/main")
        assertEquals(listOf("" to "origin/develop") + expected, draft().launch(Samples.peers))
        val chosen = draft().apply { choices.setBase("main", ROOT_REPOSITORY_ID) }
        assertEquals(listOf("" to "origin/main") + expected, chosen.launch(Samples.peers))
    }

    @Test
    fun everyProjectWithARootCanStartOnItAlone() = runTest {
        val peers = draft().apply { choices.choose(emptySet()) }
        assertEquals(listOf("" to "origin/develop"), peers.launch(Samples.peers))
        val found = draft().apply { choices.choose(emptySet()) }
        assertEquals(listOf("" to "origin/main"), found.launch(Samples.superproject))
        assertEquals(listOf("" to "main"), found.launch(Samples.superproject, withChanges = true))
        assertEquals(
            RepositorySummary.NamesFrom("acme-workspace", "main"),
            RepositorySummary.launch(
                Samples.superproject,
                found.choices.state.value,
                RepositoryWorktreeMode.Worktree,
            ),
        )
    }

    @Test
    fun foldersWithoutARootStillNeedOneRepository() = runTest {
        listOf(RepositoryLayout.Folder, RepositoryLayout.Separate).forEach { layout ->
            val list = Samples.folder.copy(layout = layout)
            val draft = draft().apply { choices.choose(emptySet()) }
            val problem = runCatching { draft.createWorktree(list, false) }.exceptionOrNull()
            assertEquals(RepositoryLaunchProblem.NothingSelected, (problem as Exception).asRepositoryProblem())
            assertEquals(
                RepositorySummary.Choose,
                RepositorySummary.launch(list, draft.choices.state.value, RepositoryWorktreeMode.Worktree),
            )
        }
        assertTrue(gateway.createRequests.isEmpty())
    }

    @Test
    fun superprojectWithFoundRepositoriesIsUnchanged() = runTest {
        assertNull(rules.peerRoot(Samples.superproject))
        assertEquals(listOf("api", "web-app"), ids(rules.choosable(Samples.superproject)))
        assertEquals(setOf("api", "web-app"), RepositoryChoicesState().selected(Samples.superproject))
        assertEquals(
            listOf("api" to "origin/main", "web-app" to "origin/main"),
            draft().launch(Samples.superproject),
        )
        assertEquals(listOf("api", "web-app"), ThreadRepositoryScope.project(Samples.superproject).names)
        val checkouts = listOf(Samples.checkout(""), Samples.checkout("api"))
        assertEquals(listOf("api"), ThreadRepositoryScope.worktree(checkouts, Samples.superproject).names)
    }

    @Test
    fun namesStartWithAPeerRoot() = runTest {
        val root = Samples.checkout("").copy(name = "acme-workspace")
        assertEquals(
            listOf("acme-workspace", "api", "web-app"),
            ThreadRepositoryScope.project(Samples.peers).names,
        )
        gateway.list = { Samples.peers }
        gateway.worktree = { listOf(Samples.checkout("api"), root) }
        val store = store()
        store.loadScopeIfNeeded(PROJECT, WORKTREE)
        assertEquals(listOf("acme-workspace", "api"), store.state.value.scope(connectionA, PROJECT, WORKTREE).names)
        assertEquals(
            RepositorySummary.NeedsBranch("acme-workspace, api +1"),
            RepositorySummary.launch(
                Samples.peers.copy(repositories = Samples.peers.repositories.map { it.copy(currentBranch = null) }),
                RepositoryChoicesState(),
                RepositoryWorktreeMode.WorktreeWithChanges,
            ),
        )
    }

    @Test
    fun addingToAThreadNeverSendsTheRoot() = runTest {
        val addition = RepositoryAddition(store(), connectionA)
        val inUse = listOf(Samples.checkout(""), Samples.checkout("api"))
        assertFalse(addition.add(Samples.peers, WORKTREE, inUse))
        assertEquals(RepositoryLaunchProblem.NothingSelected, addition.state.value.problem)
        addition.choices.toggle(Samples.peers.repositories[1], Samples.peers, preselects = false)
        assertTrue(addition.add(Samples.peers, WORKTREE, inUse))
        assertEquals(listOf("web-app"), gateway.addRequests.single().selections.map { it.repositoryId })
    }

    @Test
    fun branchCountLeavesOutDetachedRepositories() {
        val list = Samples.folder.copy(
            repositories = listOf(
                Samples.repository("api"),
                Samples.repository("web-app", current = "develop"),
                Samples.repository("docs", current = null),
            ),
        )
        assertEquals(
            RepositorySummary.OnBranches(repositories = 2, branches = 2),
            RepositorySummary.launch(list, RepositoryChoicesState(), RepositoryWorktreeMode.Branch),
        )
    }

    @Test
    fun rootStartsFromTheProjectsBaseBranchWhileItExists() = runTest {
        fun draft(base: String) = draft().apply { choices.setProjectBase(base) }
        val rest = listOf("api" to "origin/main", "web-app" to "origin/main")
        val list = Samples.peers.copy(
            repositories = Samples.peers.repositories.map { it.copy(baseBranch = null) },
        )
        assertEquals(listOf("" to "origin/develop") + rest, draft("develop").launch(list))
        assertEquals(listOf("" to "origin/main") + rest, draft("gone").launch(list))
        // Its own setting wins, and a new thread keeps the project's one.
        assertEquals(listOf("" to "origin/develop") + rest, draft("main").launch(Samples.peers))
        assertEquals(listOf("" to "origin/develop") + rest, draft("develop").apply { reset() }.launch(list))
    }

    @Test
    fun mainFoldersOnOneBranchCountOnlyTheRepositoriesOnIt() {
        listOf(null, "HEAD", "detached", "(detached)").forEach { detached ->
            val list = Samples.folder.copy(
                repositories = Samples.folder.repositories + Samples.repository("docs", current = detached),
            )
            assertEquals(
                RepositorySummary.OnBranch(repositories = 2, branch = "main"),
                RepositorySummary.launch(list, RepositoryChoicesState(), RepositoryWorktreeMode.Branch),
            )
        }
    }
}
