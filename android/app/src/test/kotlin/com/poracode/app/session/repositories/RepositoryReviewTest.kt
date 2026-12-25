package com.poracode.app.session.repositories

import com.poracode.app.chat.*
import com.poracode.app.model.GitMutationOutcome
import com.poracode.app.model.GitStatusResult
import com.poracode.app.model.PosixProjectLocation
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.model.repositories.*
import com.poracode.app.protocol.GeneratedRemoteV3RichChatContract
import com.poracode.app.protocol.git.GitProcedure
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.connectionA
import com.poracode.app.session.projects.connectionB
import com.poracode.app.session.projects.lease
import com.poracode.app.ui.repositories.RewindRepositories
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RepositoryReviewTest {
    private val session = MutableStateFlow<ProjectHostLease?>(lease())
    private val gateway = FakeRepositoriesGateway()
    private val git = FakeReviewGit()
    private val statuses = mutableMapOf<String, GitStatusResult>()
    private val setups = mutableListOf<Pair<String, String>>()
    private var setupStarts = true
    private fun TestScope.store() = RepositoriesStore(session, gateway, backgroundScope)

    private fun review() =
        RepositoryReview(ProjectIdentity(connectionA, PROJECT), session, FakeReviewWorkspace(statuses), git)

    private suspend fun worktreeReview(api: GitStatusResult?, web: GitStatusResult?): RepositoryReview {
        api?.let { statuses["$WORKTREE/api"] = it }
        web?.let { statuses["$WORKTREE/web-app"] = it }
        return review().apply {
            synchronize(ThreadRepositoryScope.worktree(listOf(Samples.checkout("api"), Samples.checkout("web-app"))))
            refresh()
        }
    }

    private fun TestScope.move(withChanges: Boolean) = RepositoryMove(
        withChanges = withChanges,
        store = store(),
        connectionId = connectionA,
        review = review(),
        setup = { project, path -> setups += project to path; setupStarts },
    )

    // Moving a thread

    @Test
    fun moveWithChangesTakesTheChangedRepositoriesAndRepeatsAnUncertainMove() = runTest {
        statuses["/acme-workspace/api"] = Samples.status("main")
        statuses["/acme-workspace/web-app"] = Samples.status("main", unstaged = listOf(Samples.change("README.md")))
        gateway.moves += { fails(RepositoryFailure.Uncertain) }
        gateway.moves += { Samples.moved.copy(changesKeptIn = listOf("web-app")) }
        val move = move(withChanges = true)
        move.read(Samples.folder)
        assertFalse(move.state.value.isChoosing)
        assertEquals(listOf("web-app"), move.state.value.changed.map { it.id })
        assertFalse(move.move("thread-1", Samples.folder))
        assertEquals(RepositoryFailure.Uncertain, move.state.value.problem)
        assertTrue("No setup after a failure", setups.isEmpty())
        repeat(2) { assertTrue(move.move("thread-1", Samples.folder)) }
        assertEquals(listOf(PROJECT to WORKTREE), setups)
        assertEquals(2, gateway.moveRequests.size)
        assertEquals(1, gateway.moveRequests.distinct().size)
        assertEquals(listOf(RepositoryBaseSelection("web-app", "main")), gateway.moveRequests[0].selections)
        assertTrue(gateway.moveRequests[0].withChanges)
        assertEquals(listOf("web-app"), move.state.value.keptIn)
        assertNull(move.state.value.problem)
    }

    @Test
    fun refusedMoveStartsNoSetup() = runTest {
        val refused = RepositoryFailure.Rejected("repository_worktree_failed", "refused")
        gateway.moves += { fails(refused) }
        val move = move(withChanges = false)
        assertFalse(move.move("thread-1", Samples.folder))
        assertEquals(refused, move.state.value.problem)
        assertTrue(setups.isEmpty())
    }

    @Test
    fun setupFailureKeepsTheMove() = runTest {
        setupStarts = false
        gateway.moves += { Samples.moved }
        val move = move(withChanges = false)
        assertTrue(move.move("thread-1", Samples.folder))
        assertTrue(move.state.value.hasSetupFailed)
        assertNull(move.state.value.problem)
        assertEquals(1, setups.size)
    }

    @Test
    fun connectionChangeDuringTheMoveStartsNoSetup() = runTest {
        gateway.moves += { session.value = lease(generation = 2); Samples.moved }
        val move = move(withChanges = false)
        assertTrue(move.move("thread-1", Samples.folder))
        assertTrue(move.move("thread-1", Samples.folder))
        assertTrue(setups.isEmpty())
        assertFalse(move.state.value.hasSetupFailed)
        assertEquals(1, gateway.moveRequests.size)
    }

    @Test
    fun anotherHostNeverGetsTheMove() = runTest {
        val move = move(withChanges = false)
        move.choices.load(Samples.folder.repositories)
        session.value = lease(connectionB)
        assertFalse(move.move("thread-1", Samples.folder))
        assertTrue(gateway.moveRequests.isEmpty())
    }

    @Test
    fun moveNamesARepositoryWhoseChangesCouldNotBeRead() = runTest {
        statuses["/acme-workspace/web-app"] = Samples.status("main")
        val move = move(withChanges = true)
        move.read(Samples.folder)
        assertTrue(move.state.value.isChoosing)
        assertEquals(listOf("api"), move.state.value.unreadable)
    }

    @Test
    fun cleanMoveLetsTheUserChoose() = runTest {
        gateway.moves += { Samples.moved }
        val move = move(withChanges = false)
        assertTrue(move.state.value.isChoosing)
        move.choices.toggle(Samples.folder.repositories[0], Samples.folder)
        assertTrue(move.move("thread-1", Samples.folder))
        assertEquals(
            listOf(RepositoryBaseSelection("web-app", "origin/main")),
            gateway.moveRequests.single().selections,
        )
    }

    // Review

    @Test
    fun samePathInTwoRepositoriesStaysApart() = runTest {
        val change = Samples.change("README.md")
        val changed = Samples.status(unstaged = listOf(change))
        val review = worktreeReview(changed, changed)
        assertEquals(listOf("api", "web-app"), review.state.value.listed.map { it.id })
        review.perform(GitProcedure.Stage, "web-app", change)
        assertEquals(listOf("$WORKTREE/web-app"), git.requests.map { it.first })
        // A revert waits for its confirmation, in its own repository.
        review.perform(GitProcedure.Revert, "api", change)
        assertEquals("api", review.state.value.confirmation?.repositoryId)
        assertEquals(1, git.requests.size)
        review.confirm()
        assertEquals("$WORKTREE/api", git.requests.last().first)
        assertNull(review.state.value.confirmation)
    }

    @Test
    fun commitNeedsOneNamedRepository() = runTest {
        val changed = Samples.status(staged = listOf(Samples.change("main.kt", staged = true)))
        val review = worktreeReview(changed, changed)
        review.setCommitMessage("Subject")
        assertEquals(2, review.state.value.committable.size)
        review.commit()
        assertTrue(git.requests.isEmpty())
        review.filter("web-app")
        review.commit()
        assertEquals(listOf("$WORKTREE/web-app"), git.requests.map { it.first })
        assertEquals("", review.state.value.commitMessage)
    }

    @Test
    fun uncertainCommitKeepsItsMessage() = runTest {
        git.outcome = GitMutationOutcome.Reconciled(GitProcedure.Commit, null)
        val review = worktreeReview(
            Samples.status(staged = listOf(Samples.change("main.kt", staged = true))),
            Samples.status(),
        )
        review.filter("api")
        review.setCommitMessage("Subject")
        review.commit()
        assertEquals("Subject", review.state.value.commitMessage)
    }

    @Test
    fun driftBlocksACommitUntilTheBranchIsRestored() = runTest {
        val staged = listOf(Samples.change("main.kt", staged = true))
        val review = worktreeReview(Samples.status("other", staged), Samples.status())
        assertEquals(listOf("api"), review.state.value.listed.map { it.id })
        review.filter("api")
        assertNull(review.state.value.commitTarget)
        review.restoreBranch("api") { fails(RepositoryFailure.Rejected("repository_busy", "api is busy")) }
        assertEquals(
            RepositoryFailure.Rejected("repository_busy", "api is busy"),
            review.state.value.unit("api")?.restoreProblem,
        )
        review.restoreBranch("api") { statuses["$WORKTREE/$it"] = Samples.status(staged = staged) }
        assertEquals("api", review.state.value.commitTarget?.id)
        assertNull(review.state.value.unit("api")?.restoreProblem)
    }

    @Test
    fun unreadableRepositoryIsAFailureNotAnEmptyOne() = runTest {
        val review = worktreeReview(Samples.status(), null)
        assertTrue(review.state.value.listed.isEmpty())
        assertEquals(listOf("web-app"), review.state.value.failed.map { it.id })
        assertFalse(review.state.value.isLoading)
    }

    // Rewind

    @Test
    fun rewindGroupsFilesByRepository() {
        fun file(id: String?) = RichCheckpointChangedFile("README.md", null, "modified", id)
        val groups = RepositoryChangedFiles.group(
            listOf(file("web-app"), file("api"), file("api"), file(null)),
            Samples.folder.repositories,
            projectName = "acme-workspace",
        )
        assertEquals(listOf("api", "web-app", "acme-workspace"), groups.map { it.name })
        assertEquals(listOf(1, 1, 1), groups.map { it.files.size })
    }

    @Test
    fun checkpointDecoderKeepsTheRepository() {
        fun decode(field: String) = RichSnapshotMapping.decodeCheckpoint(
            kotlinx.serialization.json.Json.parseToJsonElement(
                """{"threadId":"t","checkpointItemId":"c2","ref":"r","commit":"abc","capturedAt":"2026-01-01T00:00:00Z",
                "baseCheckpointItemId":"c1","baseRef":"r1","changedFiles":[{"path":"a","status":"modified"$field}]}""",
            ),
        )?.changedFiles?.single()
        assertEquals("api", decode(""","repositoryId":"api"""")?.repositoryId)
        assertEquals("", decode(""","repositoryId":""""")?.repositoryId)
        assertNull(decode("")?.repositoryId)
    }

    private fun turn(id: String, base: String, repositories: List<String>?, vararg files: String?) = RichCheckpoint(
        threadId = "t", checkpointItemId = id, ref = "r", commit = "c", capturedAt = "2026-01-01T00:00:0${id.last()}Z",
        baseCheckpointItemId = base, baseRef = "b",
        changedFiles = files.map { RichCheckpointChangedFile("README.md", null, "modified", it) },
        repositoryIds = repositories,
    )

    @Test
    fun rewindLeavesRepositoriesAddedLaterAlone() {
        val turns = listOf(
            turn("c1", "c0", listOf("", "api")),
            turn("c2", "c1", listOf("", "api", "web-app"), "api"),
            turn("c3", "c2", listOf("", "api", "web-app"), null, "api", "web-app"),
        )
        val list = Samples.superproject.copy(
            repositories = Samples.superproject.repositories + Samples.repository("docs").copy(hidden = true),
        )
        val current = ThreadRepositoryScope.worktree(
            listOf("", "api", "web-app", "docs").map(Samples::checkout),
            list,
        ).repositories
        val rewind = RewindRepositories(list.repositories, current, "acme-workspace")
        val items = listOf("c1", "c2", "c3")

        val toFirst = rewind.since("c1", items, turns)
        assertEquals(listOf("", "api"), toFirst.restored.map { it.id })
        assertEquals(listOf("web-app"), toFirst.untouched)
        assertEquals(toFirst, rewind.after(turns[0], turns))

        val toSecond = rewind.since("c2", items, turns)
        assertEquals(listOf("", "api", "web-app"), toSecond.restored.map { it.id })
        assertTrue(toSecond.untouched.isEmpty())
        assertEquals(toSecond, rewind.after(turns[1], turns))

        // Without the field only the project folder was saved.
        val older = rewind.since("c1", items, turns.map { it.copy(repositoryIds = null) })
        assertEquals(listOf(""), older.restored.map { it.id })
        assertEquals(listOf("api", "web-app"), older.untouched)
        val unknown = rewind.since("c1", items, turns.drop(1))
        assertEquals(listOf("", "api", "web-app"), unknown.restored.map { it.id })
        assertTrue(unknown.untouched.isEmpty())
        assertEquals(RepositoryRewind(emptyList(), emptyList()), rewind.since("c3", items, turns))

        val nothingChanged = rewind.since("c1", items, listOf(turn("c1", "c0", listOf("", "api"))))
        assertEquals(RepositoryRewind(emptyList(), listOf("web-app")), nothingChanged)
    }

    @Test
    fun checkpointDecoderReadsTheSavedRepositories() {
        fun decode(fields: String) = RichSnapshotMapping.decodeCheckpoint(
            kotlinx.serialization.json.Json.parseToJsonElement(
                """{"threadId":"t","checkpointItemId":"c2","ref":"r","commit":"abc",
                "capturedAt":"2026-01-01T00:00:00Z"$fields}""",
            ),
        )
        val turn = ""","baseCheckpointItemId":"c1","baseRef":"r1","changedFiles":[]"""
        assertNull(decode(turn)!!.repositoryIds)
        assertEquals(listOf("", "api"), decode("""$turn,"repositoryIds":["","api"]""")?.repositoryIds)
        assertNull(decode("""$turn,"repositoryIds":[1]"""))
        assertNull("The old turn fields still come together", decode(""","baseRef":"r1","repositoryIds":[""]"""))
    }

    /** The generated codec drops fields it does not know, so this fails if the field leaves the contract. */
    @Test
    fun savedRepositoriesSurviveTheGeneratedCodec() {
        val raw = """{"result":{"checkpoints":[],"turns":[{"threadId":"t","checkpointItemId":"c2","ref":"r",
            "commit":"abc","capturedAt":"2026-01-01T00:00:00Z","baseCheckpointItemId":"c1","baseRef":"r1",
            "changedFiles":[],"repositoryIds":["","api"]}]}}"""
        val result = GeneratedRemoteV3RichChatContract.procedureResponse("listFileCheckpoints", raw)
        val turns = (result as kotlinx.serialization.json.JsonObject)["turns"] as kotlinx.serialization.json.JsonArray
        assertEquals(listOf("", "api"), RichSnapshotMapping.decodeCheckpoint(turns.single())?.repositoryIds)
    }

    @Test
    fun moveWithChangesUsesTheBranchThatWasJustRead() = runTest {
        statuses["/acme-workspace/api"] = Samples.status("main")
        statuses["/acme-workspace/web-app"] = Samples.status("topic", unstaged = listOf(Samples.change("README.md")))
        gateway.branches = { error("Changes need no branch list") }
        gateway.moves += { Samples.moved }
        val move = move(withChanges = true)
        move.read(Samples.folder)
        assertTrue(move.move("thread-1", Samples.folder))
        assertEquals(listOf(RepositoryBaseSelection("web-app", "topic")), gateway.moveRequests.single().selections)
    }

    // Approval

    private fun request(details: String?) = RichOpenRequest(
        id = RichWireRequestId.Text("r1"),
        threadKey = RichThreadKey(connectionA, "thread-1"),
        type = RichRequestType.TOOL_CALL_APPROVAL,
        payload = RichRequestPayload(
            summary = "Add a repository",
            details = details?.let { kotlinx.serialization.json.Json.parseToJsonElement(it) },
            options = listOf(RichRequestOption("allow_once", "Allow"), RichRequestOption("deny", "Deny")),
        ),
        receivedAtEpochMs = 0,
    )

    @Test
    fun addRepositoryApprovalMapsToItsOwnButtons() {
        val addition = AddRepositoryRequest.parse(
            request(
                """{"kind":"add_repository","repositoryId":"web-app","name":"web-app","reason":"The client uses it."}""",
            ),
        )
        assertEquals(
            AddRepositoryRequest("web-app", "The client uses it.", "allow_once", "deny"),
            addition,
        )
        assertNull(AddRepositoryRequest.parse(request("""{"kind":"command"}""")))
        assertNull(AddRepositoryRequest.parse(request(null)))
    }
}
