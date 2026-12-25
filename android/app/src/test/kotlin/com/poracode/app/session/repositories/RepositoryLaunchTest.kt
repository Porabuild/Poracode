package com.poracode.app.session.repositories

import com.poracode.app.model.repositories.*
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.connectionA
import com.poracode.app.session.projects.connectionB
import com.poracode.app.session.projects.lease
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RepositoryLaunchTest {
    private val session = MutableStateFlow<ProjectHostLease?>(lease())
    private val gateway = FakeRepositoriesGateway()
    private var branchCount = 0
    private fun TestScope.store() = RepositoriesStore(session, gateway, backgroundScope)
    private fun draft(store: RepositoriesStore) =
        RepositoryLaunchDraft(store, connectionA, newBranch = { "feature-${++branchCount}" })

    private suspend fun problem(block: suspend () -> Unit): RepositoryProblem? = try {
        block()
        null
    } catch (error: Exception) {
        error.asRepositoryProblem()
    }

    @Test
    fun oneRepositoryKeepsTheExistingLaunchInEveryMode() {
        RepositoryWorktreeMode.entries.forEach { mode ->
            assertEquals(RepositoryLaunchRoute.OneBranch, RepositoryLaunchRoute.resolve(null, mode))
            assertEquals(
                RepositoryLaunchRoute.OneBranch,
                RepositoryLaunchRoute.resolve(ProjectRepositories.single(PROJECT), mode),
            )
        }
    }

    @Test
    fun severalRepositoriesRouteByMode() {
        fun route(list: ProjectRepositories, mode: RepositoryWorktreeMode) = RepositoryLaunchRoute.resolve(list, mode)
        assertEquals(RepositoryLaunchRoute.MainCheckout, route(Samples.folder, RepositoryWorktreeMode.Branch))
        assertEquals(
            RepositoryLaunchRoute.RepositoryWorktree,
            route(Samples.folder, RepositoryWorktreeMode.Worktree),
        )
        assertEquals(
            RepositoryLaunchRoute.RepositoryWorktree,
            route(Samples.folder.copy(layout = RepositoryLayout.Separate), RepositoryWorktreeMode.Branch),
        )
        val one = Samples.list(RepositoryLayout.Folder, listOf(Samples.repository("api")))
        assertEquals(RepositoryLaunchRoute.MainCheckout, route(one, RepositoryWorktreeMode.Worktree))
    }

    @Test
    fun failedSearchIsNotAProjectWithOneRepository() = runTest {
        val failed = RepositoryEntry<ProjectRepositories>(failure = RepositoryFailure.Unavailable)
        assertEquals(
            RepositoryLaunchProblem.SearchFailed,
            problem { RepositoryLaunchRoute.requireOneRepository(failed) },
        )
        assertNull(problem { RepositoryLaunchRoute.requireOneRepository(null) })
    }

    @Test
    fun createsEverySelectedRepositoryFromItsBase() = runTest {
        gateway.creations += { Samples.created }
        assertEquals(Samples.created, draft(store()).createWorktree(Samples.folder, withChanges = false))
        val request = gateway.createRequests.single()
        assertEquals(
            listOf(
                RepositoryBaseSelection("api", "origin/main"),
                RepositoryBaseSelection("web-app", "origin/main"),
            ),
            request.selections,
        )
        assertNull(request.transferUncommitted)
    }

    @Test
    fun changesStayInTheMainCheckoutWhenCopied() = runTest {
        gateway.creations += { Samples.created }
        draft(store()).createWorktree(Samples.folder, withChanges = true)
        val request = gateway.createRequests.single()
        assertEquals(listOf("main", "main"), request.selections.map { it.baseBranch })
        assertEquals(true, request.transferUncommitted)
        assertEquals(true, request.keepChangesInSource)
    }

    @Test
    fun uncertainAnswerRepeatsTheSameOperation() = runTest {
        gateway.creations += { fails(RepositoryFailure.Uncertain) }
        gateway.creations += { Samples.created }
        val draft = draft(store())
        assertEquals(RepositoryFailure.Uncertain, problem { draft.createWorktree(Samples.folder, false) })
        draft.createWorktree(Samples.folder, false)
        // A failed thread start repeats neither the worktree nor its operation.
        draft.createWorktree(Samples.folder, false)
        assertEquals(2, gateway.createRequests.size)
        assertEquals(1, gateway.createRequests.distinct().size)
    }

    @Test
    fun rejectionKeepsTheHostMessageAndStartsANewOperation() = runTest {
        val rejected = RepositoryFailure.Rejected("repository_branch_exists", "web-app: feature already exists")
        gateway.creations += { fails(rejected) }
        gateway.creations += { Samples.created }
        val draft = draft(store())
        assertEquals(rejected, problem { draft.createWorktree(Samples.folder, false) })
        draft.createWorktree(Samples.folder, false)
        assertEquals(2, gateway.createRequests.map { it.operationKey }.distinct().size)
        assertEquals(listOf("feature-1", "feature-2"), gateway.createRequests.map { it.branch })
    }

    @Test
    fun unreadableBranchNamesItsRepositoryAndSendsNothing() = runTest {
        gateway.branches = {
            if (it.id == "web-app") fails(RepositoryFailure.Unavailable) else Samples.branches(listOf("main"))
        }
        assertEquals(
            RepositoryLaunchProblem.Base("web-app", RepositoryBase.Unreadable("main")),
            problem { draft(store()).createWorktree(Samples.folder, false) },
        )
        assertTrue(gateway.createRequests.isEmpty())
    }

    @Test
    fun anotherHostNeverGetsTheRequest() = runTest {
        val draft = draft(store())
        draft.choices.load(Samples.folder.repositories)
        session.value = lease(connectionB)
        assertEquals(RepositoryFailure.Unavailable, problem { draft.createWorktree(Samples.folder, false) })
        assertTrue(gateway.createRequests.isEmpty())
    }

    @Test
    fun addingSendsOnlyNewRepositories() = runTest {
        val addition = RepositoryAddition(store(), connectionA)
        val inUse = listOf(Samples.checkout("api"))
        assertFalse("Nothing is preselected", addition.add(Samples.folder, WORKTREE, inUse))
        assertEquals(RepositoryLaunchProblem.NothingSelected, addition.state.value.problem)
        addition.choices.toggle(Samples.folder.repositories[1], Samples.folder, preselects = false)
        assertTrue(addition.add(Samples.folder, WORKTREE, inUse))
        assertEquals(
            listOf(listOf("web-app")),
            gateway.addRequests.map { request -> request.selections.map { it.repositoryId } },
        )
        assertNull(addition.state.value.problem)
    }
}
