package com.poracode.app.session.repositories

import com.poracode.app.model.HOME_PROJECT_ID
import com.poracode.app.model.repositories.*
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.connectionA
import com.poracode.app.session.projects.connectionB
import com.poracode.app.session.projects.lease
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RepositoriesStoreTest {
    private val session = MutableStateFlow<ProjectHostLease?>(lease())
    private val gateway = FakeRepositoriesGateway()
    private fun TestScope.store() = RepositoriesStore(session, gateway, backgroundScope)

    @Test
    fun olderHostCountsAsOneRepositoryWithoutAFailure() = runTest {
        gateway.list = { fails(RepositoryFailure.Unsupported) }
        val store = store()
        store.loadProject(PROJECT)
        assertEquals(RepositoryLayout.Single, store.list(PROJECT)?.layout)
        assertNull(store.entry(PROJECT)?.failure)
        assertFalse(store.scope(PROJECT, null).isMulti)
        assertFalse(store.mayHoldRepositories(PROJECT, WORKTREE))
    }

    @Test
    fun otherFailuresStayFailuresAndKeepTheLastList() = runTest {
        val store = store()
        gateway.list = { fails(RepositoryFailure.Rejected("internal", "Busy")) }
        store.loadProject(PROJECT)
        assertNull(store.list(PROJECT))
        assertNotNull(store.entry(PROJECT)?.failure)
        gateway.list = { Samples.folder }
        store.loadProject(PROJECT)
        gateway.list = { fails(RepositoryFailure.Unavailable) }
        store.loadProject(PROJECT)
        assertEquals(Samples.folder, store.list(PROJECT))
        assertEquals(RepositoryFailure.Unavailable, store.entry(PROJECT)?.failure)
        assertEquals(false, store.entry(PROJECT)?.isLoading)
    }

    @Test
    fun homeScopeIsNeverAskedFor() = runTest {
        store().loadProject(HOME_PROJECT_ID)
        assertEquals(0, gateway.listCount)
    }

    @Test
    fun concurrentReadsShareOneRequestAndAChangeNoticeAsksAgain() = runTest {
        val gate = CompletableDeferred<Unit>()
        gateway.list = { gate.await(); Samples.folder }
        val store = store()
        launch { store.loadProject(PROJECT) }
        launch { store.loadProject(PROJECT) }
        runCurrent()
        assertEquals(1, gateway.listCount)
        store.onProjectsChanged(connectionA)
        launch { store.loadProject(PROJECT) }
        gate.complete(Unit)
        runCurrent()
        assertEquals(2, gateway.listCount)
        assertEquals(Samples.folder, store.list(PROJECT))
    }

    @Test
    fun rowsReadAWorktreeAgainOnlyAfterAChange() = runTest {
        gateway.list = { Samples.folder }
        gateway.worktree = { listOf(Samples.checkout("api")) }
        val store = store()
        repeat(2) { store.loadScopeIfNeeded(PROJECT, WORKTREE) }
        assertEquals(1, gateway.worktreeCount)
        store.onProjectsChanged(connectionA)
        store.loadScopeIfNeeded(PROJECT, WORKTREE)
        assertEquals(2, gateway.worktreeCount)
        assertEquals(listOf("api"), store.scope(PROJECT, WORKTREE).names)
    }

    @Test
    fun singleRepositoryProjectAsksNothingAboutItsWorktrees() = runTest {
        val store = store()
        store.loadScope(PROJECT, WORKTREE)
        store.loadScopeIfNeeded(PROJECT, WORKTREE)
        assertEquals(0, gateway.worktreeCount)
    }

    @Test
    fun answerOfAnEndedConnectionIsDropped() = runTest {
        val gate = CompletableDeferred<Unit>()
        gateway.list = { gate.await(); Samples.folder }
        val store = store()
        launch { store.loadProject(PROJECT) }
        runCurrent()
        session.value = lease(generation = 2)
        gate.complete(Unit)
        runCurrent()
        assertNull(store.list(PROJECT))
        session.value = lease(connectionB)
        assertNull(store.entry(PROJECT))
    }

    @Test
    fun mutationAnswerBeatsAnOlderRead() = runTest {
        val gate = CompletableDeferred<Unit>()
        gateway.list = { gate.await(); ProjectRepositories.single(PROJECT) }
        val store = store()
        launch { store.loadProject(PROJECT) }
        runCurrent()
        store.update(PROJECT, "api", ProjectRepositoryPatch(hidden = true))
        gate.complete(Unit)
        runCurrent()
        assertEquals(Samples.folder, store.list(PROJECT))
    }

    @Test
    fun mutationAfterTheConnectionEndedIsStale() = runTest {
        gateway.creations += { session.value = lease(generation = 2); Samples.created }
        val store = store()
        val error = runCatching {
            store.create(CreateRepositoryWorktreeRequest(PROJECT, "feature", emptyList(), "key"))
        }.exceptionOrNull() as RepositoryException
        assertEquals(RepositoryFailure.Stale, error.failure)
        assertTrue(error.failure.keepsOperation)
        assertNull(store.worktree(PROJECT, WORKTREE))
    }

    // Removal

    @Test
    fun singleRepositoryWorktreeIsNotInspected() = runTest {
        val review = WorktreeRemovalReview(store())
        assertFalse(review.open(PROJECT, WORKTREE))
        assertNull(review.state.value)
        assertEquals(0, gateway.inspectCount)
    }

    @Test
    fun removalListsOnlyRepositoriesWithWorkAtRisk() = runTest {
        gateway.list = { Samples.folder }
        gateway.removal = {
            listOf(
                WorktreeRemovalRepository("api", "api", 0, 0),
                WorktreeRemovalRepository("web-app", "web-app", 3, 2),
            )
        }
        val review = WorktreeRemovalReview(store())
        assertTrue(review.open(PROJECT, WORKTREE))
        val state = checkNotNull(review.state.value)
        assertEquals(
            listOf("web-app"),
            (state.findings as WorktreeRemovalFindings.Checked).atRisk.map { it.name },
        )
        assertEquals(listOf(ConfirmedRepositoryWork("web-app", 3, 2)), state.confirmedWork)
    }

    @Test
    fun keptFolderIsNamedButConfirmedOnlyWithWork() = runTest {
        gateway.list = { Samples.folder }
        gateway.removal = {
            listOf(
                WorktreeRemovalRepository("api", "api", 0, 0, kept = true),
                WorktreeRemovalRepository("web-app", "web-app", 1, 0, kept = true),
            )
        }
        val review = WorktreeRemovalReview(store())
        review.open(PROJECT, WORKTREE)
        val findings = review.state.value?.findings as WorktreeRemovalFindings.Checked
        assertEquals(listOf("web-app", "api"), findings.listed.map { it.name })
        assertEquals(listOf(ConfirmedRepositoryWork("web-app", 1, 0)), review.state.value?.confirmedWork)
        val clean = WorktreeRemovalRepository("api", "api", 0, 0, kept = true)
        gateway.removal = { listOf(clean) }
        review.check()
        val state = checkNotNull(review.state.value)
        assertEquals(WorktreeRemovalFindings.Checked(listOf(clean)), state.findings)
        assertTrue(state.canConfirm)
        assertNull(state.confirmedWork)
    }

    @Test
    fun cleanWorktreeIsRemovedWithoutConfirmingWork() = runTest {
        gateway.list = { Samples.folder }
        val review = WorktreeRemovalReview(store())
        review.open(PROJECT, WORKTREE)
        assertEquals(true, review.state.value?.canConfirm)
        assertNull(review.state.value?.confirmedWork)
    }

    @Test
    fun failedInspectionIsNotNothingAtRisk() = runTest {
        gateway.list = { Samples.folder }
        gateway.removal = {
            fails(RepositoryFailure.Rejected("repository_check_failed", "web-app could not be checked"))
        }
        val review = WorktreeRemovalReview(store())
        review.open(PROJECT, WORKTREE)
        val state = checkNotNull(review.state.value)
        assertEquals(WorktreeRemovalFindings.Unchecked("web-app"), state.findings)
        assertFalse(state.canConfirm)
        assertNull(state.confirmedWork)
        gateway.removal = { emptyList() }
        review.check()
        assertEquals(true, review.state.value?.canConfirm)
    }

    @Test
    fun failedProjectSearchStillAsksAboutTheWorktree() = runTest {
        gateway.list = { fails(RepositoryFailure.Unavailable) }
        val review = WorktreeRemovalReview(store())
        assertTrue(review.open(PROJECT, WORKTREE))
        assertEquals(1, gateway.inspectCount)
    }

    @Test
    fun refusalShowsTheRefreshedList() = runTest {
        gateway.list = { Samples.folder }
        gateway.removal = { listOf(WorktreeRemovalRepository("api", "api", 1, 0)) }
        val review = WorktreeRemovalReview(store())
        assertFalse(review.refused(PROJECT, WORKTREE, "git_repository_busy", "Busy"))
        assertTrue(review.refused(PROJECT, WORKTREE, "repository_work_at_risk", "api has work"))
        val state = checkNotNull(review.state.value)
        assertTrue(state.wasRefused)
        assertEquals(listOf(ConfirmedRepositoryWork("api", 1, 0)), state.confirmedWork)
        assertNull(state.hostMessage)
    }

    // Settings

    @Test
    fun settingsPatchSendsOnlyChangesAndClearsWithNull() {
        val saved = Samples.repository("api", base = "develop").copy(description = "Public API")
        val draft = RepositorySettingsDraft(saved)
        assertTrue(draft.patch(saved).isEmpty)
        val body = draft.copy(description = " ", hidden = true).patch(saved).wire()
        assertEquals("""{"description":null,"hidden":true}""", body.toString())
    }
}
