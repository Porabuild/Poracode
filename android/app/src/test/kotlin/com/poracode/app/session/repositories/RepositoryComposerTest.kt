package com.poracode.app.session.repositories

import com.poracode.app.model.repositories.*
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.connectionA
import com.poracode.app.session.projects.lease
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class RepositoryComposerTest {
    private val session = MutableStateFlow<ProjectHostLease?>(lease())
    private val gateway = FakeRepositoriesGateway()

    private fun TestScope.composer(mode: RepositoryWorktreeMode? = null) = RepositoryComposer(
        RepositoriesStore(session, gateway, backgroundScope),
        connectionA,
        PROJECT,
        newBranch = { "feature" },
    ).also { composer -> mode?.let(composer::setMode) }

    @Test
    fun oneRepositoryStartsAsSelectedAndCreatesNothing() = runTest {
        assertEquals(PreparedLaunch.AsSelected, composer(RepositoryWorktreeMode.Worktree).prepare())
        assertTrue(gateway.createRequests.isEmpty())
    }

    @Test
    fun olderHostStartsAsSelected() = runTest {
        gateway.list = { fails(RepositoryFailure.Unsupported) }
        val composer = composer()
        assertEquals(PreparedLaunch.AsSelected, composer.prepare())
        assertTrue(composer.allowsSingleWorktree())
        assertNull(composer.state.value.problem)
    }

    @Test
    fun branchModeStartsInTheMainFolders() = runTest {
        gateway.list = { Samples.folder }
        assertEquals(PreparedLaunch.MainCheckout, composer().prepare())
        assertTrue(gateway.createRequests.isEmpty())
    }

    @Test
    fun worktreeModeStartsInTheCreatedFolder() = runTest {
        gateway.list = { Samples.folder }
        gateway.creations += { Samples.created }
        assertEquals(
            PreparedLaunch.Worktree(Samples.created),
            composer(RepositoryWorktreeMode.Worktree).prepare(),
        )
    }

    @Test
    fun secondTapWhilePreparingStartsNothing() = runTest {
        gateway.list = { Samples.folder }
        val release = CompletableDeferred<Unit>()
        gateway.creations += { release.await(); Samples.created }
        val composer = composer(RepositoryWorktreeMode.Worktree)
        val first = async { composer.prepare() }
        runCurrent()
        assertTrue(composer.state.value.isPreparing)
        assertNull(composer.prepare())
        release.complete(Unit)
        assertNotNull(first.await())
        assertEquals(1, gateway.createRequests.size)
        assertFalse(composer.state.value.isPreparing)
    }

    @Test
    fun failureStartsNothingAndARetryClearsIt() = runTest {
        gateway.list = { Samples.folder }
        gateway.creations += { fails(RepositoryFailure.Unavailable) }
        gateway.creations += { Samples.created }
        val composer = composer(RepositoryWorktreeMode.Worktree)
        assertNull(composer.prepare())
        assertNotNull(composer.state.value.problem)
        assertFalse(composer.state.value.isPreparing)
        assertEquals(PreparedLaunch.Worktree(Samples.created), composer.prepare())
        assertNull(composer.state.value.problem)
    }

    @Test
    fun singleWorktreeNeedsASuccessfulSearch() = runTest {
        gateway.list = { fails(RepositoryFailure.Unavailable) }
        val failed = composer()
        assertFalse(failed.allowsSingleWorktree())
        assertEquals(RepositoryLaunchProblem.SearchFailed, failed.state.value.problem)
        gateway.list = { Samples.folder }
        assertFalse(composer().allowsSingleWorktree())
        gateway.list = { ProjectRepositories.single(PROJECT) }
        assertTrue(composer().allowsSingleWorktree())
    }

    @Test
    fun failedSearchStartsNothingInAnyMode() = runTest {
        gateway.list = { fails(RepositoryFailure.Unavailable) }
        RepositoryWorktreeMode.entries.forEach { mode ->
            val composer = composer(mode)
            assertNull(composer.prepare())
            assertEquals(RepositoryLaunchProblem.SearchFailed, composer.state.value.problem)
        }
        val retried = composer()
        assertNull(retried.prepare())
        gateway.list = { ProjectRepositories.single(PROJECT) }
        assertEquals(PreparedLaunch.AsSelected, retried.prepare())
    }

    @Test
    fun changesStartFromTheBranchTheRepositoriesAreOnNow() = runTest {
        fun on(branch: String) = Samples.folder.copy(
            repositories = listOf(Samples.repository("api", current = branch), Samples.repository("web-app")),
        )
        gateway.list = { on("main") }
        gateway.branches = { error("Changes need no branch list") }
        gateway.creations += { Samples.created }
        val store = RepositoriesStore(session, gateway, backgroundScope)
        store.loadProject(PROJECT)
        gateway.list = { on("topic") }
        val composer = RepositoryComposer(store, connectionA, PROJECT, newBranch = { "feature" })
        composer.setMode(RepositoryWorktreeMode.WorktreeWithChanges)
        assertNotNull(composer.prepare())
        assertEquals(listOf("topic", "main"), gateway.createRequests.single().selections.map { it.baseBranch })
    }
}
