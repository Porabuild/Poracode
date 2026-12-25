package com.poracode.app.session.repositories

import com.poracode.app.model.GitRequests
import com.poracode.app.model.PosixProjectLocation
import com.poracode.app.model.RemoteClientException
import com.poracode.app.model.repositories.*
import com.poracode.app.protocol.git.GitProcedure
import com.poracode.app.protocol.git.RemoteV3GitContract
import com.poracode.app.protocol.repositories.RemoteV3RepositoriesContract
import com.poracode.app.protocol.repositories.RepositoryProcedure
import com.poracode.app.session.projects.FakeWorkspaceRemoteBase
import com.poracode.app.session.projects.lease
import com.poracode.app.transport.ProjectWorkspaceRemoteGatewayProvider
import com.poracode.app.ui.projects.workspace.gitRemoveWorktreeRequest
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RepositoriesGatewayTest {
    private var answer: (RepositoryProcedure) -> String = { error("no answer") }
    private val payloads = mutableListOf<JsonObject>()
    private val gateway = GeneratedRepositoriesGateway(
        ProjectWorkspaceRemoteGatewayProvider {
            object : FakeWorkspaceRemoteBase() {
                override suspend fun repositoryCall(procedure: RepositoryProcedure, payload: JsonObject): JsonElement {
                    // The generated codecs check both directions, as in the real client.
                    val sent = Json.parseToJsonElement(RemoteV3RepositoriesContract.request(procedure, payload))
                    payloads += (sent as JsonObject)["payload"] as JsonObject
                    return RemoteV3RepositoriesContract.result(procedure, """{"result":${answer(procedure)}}""")
                }
            }
        },
    )

    private suspend fun failure(block: suspend () -> Unit): RepositoryFailure? =
        (runCatching { block() }.exceptionOrNull() as? RepositoryException)?.failure

    private fun reject(status: Int, code: String, message: String = "host sentence") {
        answer = { throw RemoteClientException(message, status, code) }
    }

    @Test
    fun readsTheContractShapes() = runTest {
        answer = {
            """{"projectId":"project-1","layout":"folder","repositories":[{"id":"api","name":"api",
            "location":{"kind":"posix","path":"/w/api"},"source":"found","submodule":false,"state":"not_downloaded",
            "hidden":false}],"lastSelection":["api"]}"""
        }
        val list = gateway.listProject(lease(), PROJECT, refresh = false)
        assertEquals(RepositoryState.NotDownloaded, list.repositories.single().state)
        assertEquals("""{"projectId":"project-1"}""", payloads.single().toString())
    }

    @Test
    fun removalEntryIsKeptOnlyIfTheHostSaysSo() = runTest {
        answer = {
            """[{"repositoryId":"api","name":"api","uncommitted":1,"unpushed":0,"kept":true},
            {"repositoryId":"web-app","name":"web-app","uncommitted":0,"unpushed":2}]"""
        }
        val listed = gateway.inspectRemoval(lease(), PROJECT, WORKTREE)
        assertEquals(listOf(true, false), listed.map { it.kept })
    }

    @Test
    fun mutationsSendWhatTheHostExpects() = runTest {
        answer = { """{"threadId":"thread-1","worktreePath":"/w/f","branch":"f","changesKeptIn":["api"]}""" }
        val moved = gateway.move(
            lease(),
            MoveThreadToRepositoryWorktreeRequest(
                "thread-1",
                listOf(RepositoryBaseSelection("api", "main")),
                withChanges = true,
                operationKey = "00000000-0000-4000-8000-000000000001",
            ),
        )
        assertEquals(listOf("api"), moved.changesKeptIn)
        assertEquals(JsonPrimitive(true), payloads.single()["withChanges"])
        answer = { """{"projectId":"project-1","layout":"folder","repositories":[]}""" }
        gateway.update(
            lease(), PROJECT, "api",
            ProjectRepositoryPatch(description = RepositoryTextChange(null)),
        )
        assertEquals("""{"description":null}""", payloads.last()["patch"].toString())
    }

    @Test
    fun olderHostsAreUnsupported() = runTest {
        for ((status, code) in listOf(404 to "not_found", 403 to "git_procedure_not_allowed")) {
            reject(status, code)
            assertEquals(RepositoryFailure.Unsupported, failure { gateway.listProject(lease(), PROJECT, false) })
        }
        reject(403, "missing_scope")
        assertTrue(failure { gateway.listProject(lease(), PROJECT, false) } is RepositoryFailure.Rejected)
    }

    @Test
    fun onlyAnUnclearMutationIsUncertain() = runTest {
        val add = suspend {
            gateway.add(lease(), AddWorktreeRepositoriesRequest(PROJECT, WORKTREE, listOf(RepositoryBaseSelection("api", "main")), "key"))
            Unit
        }
        reject(502, "request_failed")
        assertEquals(RepositoryFailure.Uncertain, failure(add))
        assertTrue(failure { gateway.listProject(lease(), PROJECT, false) } is RepositoryFailure.Rejected)
        reject(500, "repository_worktree_failed")
        assertEquals(
            RepositoryFailure.Rejected("repository_worktree_failed", "host sentence"),
            failure(add),
        )
        reject(0, "network")
        assertEquals(RepositoryFailure.Unavailable, failure { gateway.listProject(lease(), PROJECT, false) })
    }

    @Test
    fun removalSendsExactlyTheConfirmedList() {
        val location = PosixProjectLocation("/acme-workspace")
        val request = gitRemoveWorktreeRequest(location, WORKTREE, listOf(ConfirmedRepositoryWork("web-app", 3, 2)))
        val body = RemoteV3GitContract.request(request.procedure, request.payload).toString()
        assertTrue(
            body,
            body.contains(
                """"confirmedRepositoryWork":[{"repositoryId":"web-app","uncommitted":3,"unpushed":2}]""",
            ),
        )
        val kept = WorktreeRemovalRepository("api", "api", uncommitted = 1, unpushed = 0, kept = true)
        assertEquals(
            """[{"repositoryId":"api","uncommitted":1,"unpushed":0}]""",
            gitRemoveWorktreeRequest(location, WORKTREE, listOf(kept.confirmed))
                .payload.getValue("confirmedRepositoryWork").toString(),
        )
        listOf(null, emptyList<ConfirmedRepositoryWork>()).forEach { work ->
            assertFalse("confirmedRepositoryWork" in gitRemoveWorktreeRequest(location, WORKTREE, work).payload)
        }
    }
}
