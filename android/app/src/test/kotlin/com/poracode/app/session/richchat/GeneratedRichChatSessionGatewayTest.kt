package com.poracode.app.session.richchat

import com.poracode.app.model.RemoteAccessTokenResult
import com.poracode.app.model.RemoteClientException
import com.poracode.app.model.RemoteEnvironmentDescriptor
import com.poracode.app.model.RemoteRuntimeItemsPage
import com.poracode.app.model.RemoteShellSnapshot
import com.poracode.app.model.RemoteThreadSnapshot
import com.poracode.app.model.ThreadConfig
import com.poracode.app.transport.RemoteAgentStatuses
import com.poracode.app.transport.RemoteApiGateway
import com.poracode.app.transport.richchat.AttachmentUploadBody
import com.poracode.app.transport.richchat.BinaryRequestPlan
import com.poracode.app.transport.richchat.RequestResolution
import com.poracode.app.transport.richchat.RichChatRemoteTransport
import com.poracode.app.transport.richchat.RichChatRevertFailedException
import com.poracode.app.transport.richchat.RuntimeImagePathSegment
import com.poracode.app.transport.richchat.TerminalStartInput
import com.poracode.app.transport.richchat.ThreadGoalUpdate
import com.poracode.app.transport.richchat.ThreadSteerInput
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class GeneratedRichChatSessionGatewayTest {
    @Test
    fun mutationRefusesTransportThatMayAutomaticallyRetry() = runTest {
        val host = richLease()
        val core = FakeCoreGateway()
        val gateway = generatedGateway(host, core, FakeSpecializedTransport(), unsafe = true)

        val error = expectGatewayFailure {
            gateway.send(host, "thread-a", "hello", ThreadConfig(), null, "message-a")
        }

        assertEquals("unsafe_retry_policy", error.code)
        assertEquals(0, core.sendCalls)
        assertFalse(error.requestMayHaveCommitted)
    }

    @Test
    fun backgroundOutputUsesReadTransportButStillRequiresOperateScope() = runTest {
        val host = richLease()
        val specialized = FakeSpecializedTransport()
        val gateway = generatedGateway(host, FakeCoreGateway(), specialized)
        val payload = buildJsonObject { put("token", "fixture") }

        gateway.readBackgroundTaskOutput(host, "thread-a", "output.v1", payload)
        gateway.invokeSessionAction(host, "thread-a", "stop.v1", payload)

        assertEquals(listOf("read", "invoke"), specialized.sessionActionKinds)
        assertEquals("thread-a", specialized.sessionActionPayloads[0].getValue("threadId").jsonPrimitive.content)
        assertEquals("output.v1", specialized.sessionActionPayloads[0].getValue("actionId").jsonPrimitive.content)
        assertEquals(payload, specialized.sessionActionPayloads[0].getValue("payload").jsonObject)

        val readOnlyHost = richLease(scopes = setOf("session:read"))
        val denied = generatedGateway(readOnlyHost, FakeCoreGateway(), specialized)
        val error = expectGatewayFailure {
            denied.readBackgroundTaskOutput(readOnlyHost, "thread-a", "output.v1", payload)
        }
        assertEquals("missing_scope", error.code)
        assertEquals(listOf("read", "invoke"), specialized.sessionActionKinds)
    }

    @Test
    fun singleAttemptNetworkFailureIsAmbiguousAndNeverRetried() = runTest {
        val host = richLease()
        val core = FakeCoreGateway().apply {
            sendFailure = RemoteClientException("lost", 0, "network")
        }
        val gateway = generatedGateway(host, core, FakeSpecializedTransport())

        val error = expectGatewayFailure {
            gateway.send(host, "thread-a", "hello", ThreadConfig(), null, "message-a")
        }

        assertEquals(1, core.sendCalls)
        assertEquals("network", error.code)
        assertTrue(error.requestMayHaveCommitted)
    }

    @Test
    fun exactScopeIsCheckedBeforeProviderAnd403ClassificationIsStable() = runTest {
        val host = richLease(scopes = setOf("session:read", "session:operate"))
        var providerCalls = 0
        val session = MutableStateFlow<RichChatHostLease?>(host)
        val gateway = GeneratedRichChatSessionGateway(session, RichChatGatewayProvider {
            providerCalls += 1
            RichChatGatewayBundle(
                FakeCoreGateway(),
                FakeSpecializedTransport(),
                RichChatMutationDelivery.SingleAttempt,
            )
        })

        val error = expectGatewayFailure {
            gateway.resolveRequest(
                host,
                "thread-a",
                RequestResolution(
                    kotlinx.serialization.json.JsonPrimitive("r"),
                    "approve",
                    JsonObject(emptyMap()),
                ),
            )
        }

        assertEquals(403, error.statusCode)
        assertEquals("missing_scope", error.code)
        assertEquals(0, providerCalls)
        val failure = error.asRichChatFailure(RichChatCapability.ResolveRequests, true)
            as RichChatOperationFailure.AuthorizationDenied
        assertTrue(failure.missingScope)
        assertEquals("requests:resolve", failure.requiredScope)
    }

    @Test
    fun checkpointFixtureDecodesThroughGatewayBoundary() = runTest {
        val host = richLease()
        val root = Json.parseToJsonElement(fixture("checkpoint-turn-sequences.json")).jsonObject
        val specialized = FakeSpecializedTransport().apply {
            checkpointList = root.getValue("listResult").jsonObject
        }
        val gateway = generatedGateway(host, FakeCoreGateway(), specialized)

        val result = gateway.listCheckpoints(
            host,
            "thread-rich",
            root.getValue("listRequest").jsonObject,
        )

        assertEquals(2, result.checkpoints.size)
        assertEquals(2, result.turns.size)
        assertTrue(result.turns.all { it.threadId == "thread-rich" && it.isTurn })
        assertEquals(1, specialized.listCalls)
    }

    @Test
    fun checkpointRevertGuardsThreadIdAndReachesTransport() = runTest {
        val host = richLease()
        val specialized = FakeSpecializedTransport()
        val gateway = generatedGateway(host, FakeCoreGateway(), specialized)
        val payload = buildJsonObject {
            put("threadId", "thread-a")
            put("checkpointItemId", "assistant-1")
            put("operationKey", "checkpoint-revert.thread-a.assistant-1")
        }

        val mismatch = expectGatewayFailure {
            gateway.checkpointRevert(host, "thread-b", payload)
        }
        assertEquals(400, mismatch.statusCode)
        assertEquals("invalid_request", mismatch.code)
        assertEquals(0, specialized.revertCalls)

        gateway.checkpointRevert(host, "thread-a", payload)
        assertEquals(1, specialized.revertCalls)
    }

    @Test
    fun checkpointRevertFailureIsDefiniteAndNeverFlaggedAsCommitted() = runTest {
        val host = richLease()
        val specialized = FakeSpecializedTransport().apply {
            revertFailure = RichChatRevertFailedException()
        }
        val gateway = generatedGateway(host, FakeCoreGateway(), specialized)

        val error = expectGatewayFailure {
            gateway.checkpointRevert(
                host,
                "thread-a",
                buildJsonObject {
                    put("threadId", "thread-a")
                    put("checkpointItemId", "assistant-1")
                    put("operationKey", "checkpoint-revert.thread-a.assistant-1")
                },
            )
        }

        assertEquals("checkpoint_revert_failed", error.code)
        assertFalse(error.requestMayHaveCommitted)
        assertEquals(1, specialized.revertCalls)
    }

    @Test
    fun mutationAmbiguityIsClassifiedFromStatusAndCode() = runTest {
        data class Case(val status: Int, val code: String, val committed: Boolean)
        val cases = listOf(
            Case(500, "request_failed", true),
            Case(503, "request_failed", true),
            Case(0, "network", true),
            Case(0, "timeout", true),
            Case(200, "invalid_response", true),
            Case(400, "request_failed", false),
            Case(404, "request_failed", false),
            Case(409, "command_id_conflict", false),
            Case(409, "command_outcome_uncertain", true),
            Case(422, "request_failed", false),
        )
        for (case in cases) {
            val core = FakeCoreGateway().apply {
                sendFailure = RemoteClientException("x", case.status, case.code)
            }
            val gateway = generatedGateway(richLease(), core, FakeSpecializedTransport())

            val error = expectGatewayFailure {
                gateway.send(richLease(), "thread-a", "hello", ThreadConfig(), null, "message-a")
            }

            assertEquals(
                "status=${case.status} code=${case.code}",
                case.committed,
                error.requestMayHaveCommitted,
            )
            assertEquals("status=${case.status} code=${case.code}", 1, core.sendCalls)
        }
    }

    @Test
    fun explicitUncertainReceipt409KeepsItsHostCodeAndAmbiguity() = runTest {
        val core = FakeCoreGateway().apply {
            sendFailure = RemoteClientException("uncertain", 409, "command_outcome_uncertain")
        }
        val gateway = generatedGateway(richLease(), core, FakeSpecializedTransport())

        val error = expectGatewayFailure {
            gateway.send(richLease(), "thread-a", "hello", ThreadConfig(), null, "message-a")
        }

        assertEquals(409, error.statusCode)
        assertEquals("command_outcome_uncertain", error.code)
        assertTrue(error.requestMayHaveCommitted)
        assertEquals(1, core.sendCalls)
    }

    @Test
    fun readServerFailuresStayDefinite() = runTest {
        val core = FakeCoreGateway().apply {
            historyFailure = RemoteClientException("lost", 503, "request_failed")
        }
        val host = richLease()
        val gateway = generatedGateway(host, core, FakeSpecializedTransport())

        val error = expectGatewayFailure { gateway.history(host, "thread-a") }

        assertEquals(503, error.statusCode)
        assertFalse(error.requestMayHaveCommitted)
    }

    @Test
    fun readTimeoutStaysDefiniteWithItsOwnCode() = runTest {
        val core = FakeCoreGateway().apply {
            historyFailure = RemoteClientException("timed out", 0, "timeout")
        }
        val host = richLease()
        val gateway = generatedGateway(host, core, FakeSpecializedTransport())

        val error = expectGatewayFailure { gateway.history(host, "thread-a") }

        assertEquals(0, error.statusCode)
        assertEquals("timeout", error.code)
        assertFalse(error.requestMayHaveCommitted)
    }

    @Test
    fun staleHostSuppressesMutationAndReportsDefiniteStaleLease() = runTest {
        val host = richLease()
        val core = FakeCoreGateway()
        val session = MutableStateFlow<RichChatHostLease?>(host)
        val gateway = GeneratedRichChatSessionGateway(session, RichChatGatewayProvider {
            RichChatGatewayBundle(
                core,
                FakeSpecializedTransport(),
                RichChatMutationDelivery.SingleAttempt,
            )
        })
        session.value = richLease(generation = 2)

        val error = expectGatewayFailure {
            gateway.send(host, "thread-a", "hello", ThreadConfig(), null, "message-a")
        }

        assertEquals(409, error.statusCode)
        assertEquals("stale_lease", error.code)
        assertFalse(error.requestMayHaveCommitted)
        assertEquals(0, core.sendCalls)
    }

    @Test
    fun queueAndEditPayloadsMatchTheSharedProtocolFixture() = runTest {
        val host = richLease()
        val specialized = FakeSpecializedTransport()
        val gateway = generatedGateway(host, FakeCoreGateway(), specialized)
        val root = Json.parseToJsonElement(fixture("thread-follow-up-queue-envelope.json")).jsonObject
        val requests = root.getValue("procedureRequests").jsonObject
        val expectedSet = requests.getValue("queueThreadFollowUp").jsonObject
        val expectedEdit = requests.getValue("editQueuedThreadFollowUp").jsonObject
        val segments = root.getValue("snapshotField").jsonObject
            .getValue("items").jsonArray[1].jsonObject.getValue("segments").jsonArray

        gateway.queueFollowUp(
            host,
            "thread-rich",
            prompt = expectedSet.getValue("prompt").jsonPrimitive.content,
            config = expectedSet.getValue("config").jsonObject,
            segments = null,
        )
        gateway.queueFollowUp(
            host,
            "thread-rich",
            prompt = expectedSet.getValue("prompt").jsonPrimitive.content,
            config = expectedSet.getValue("config").jsonObject,
            segments = segments,
        )
        // The caller edits without a threadId; the gateway injects the lease's.
        gateway.editQueuedFollowUp(
            host,
            "thread-rich",
            payload = JsonObject(expectedEdit.filterKeys { it != "threadId" }),
        )

        assertEquals(listOf("thread-rich", "thread-rich"), specialized.queuePayloads.map { it.first })
        assertEquals(expectedSet, specialized.queuePayloads[0].second)
        assertFalse(specialized.queuePayloads[0].second.containsKey("segments"))
        assertEquals(JsonObject(expectedSet + ("segments" to segments)), specialized.queuePayloads[1].second)
        assertEquals(listOf("thread-rich" to expectedEdit), specialized.editPayloads)
    }

    @Test
    fun downloadCleansOwnedFileWhenLeaseFlipsAfterTransfer() = runTest {
        // The file transport completes the transfer, then the active host
        // selection flips before invoke()'s post-check runs — the gateway
        // must surface the stale error AND remove the downloaded directory.
        val host = richLease()
        val flow = MutableStateFlow<RichChatHostLease?>(host)
        val transport = object : com.poracode.app.transport.richchat.RichChatFileTransport {
            override suspend fun downloadRichFile(
                request: com.poracode.app.chat.RichChatFileAccess,
                projectLocation: com.poracode.app.model.ProjectLocation,
                suggestedName: String,
                destinationDirectory: java.io.File,
            ): com.poracode.app.transport.richchat.RichChatDownloadedFile {
                val dir = java.io.File(destinationDirectory, "dl-${System.nanoTime()}").apply { mkdirs() }
                val file = java.io.File(dir, suggestedName).apply { writeText("zip-bytes") }
                flow.value = richLease(connectionId = richConnectionB, generation = 2)
                return com.poracode.app.transport.richchat.RichChatDownloadedFile(
                    fileName = suggestedName,
                    file = file,
                    directory = dir,
                    sizeBytes = file.length(),
                )
            }
        }
        val gateway = GeneratedRichChatSessionGateway(
            flow,
            RichChatGatewayProvider {
                RichChatGatewayBundle(
                    FakeCoreGateway(),
                    FakeSpecializedTransport(),
                    RichChatMutationDelivery.SingleAttempt,
                    files = transport,
                )
            },
            receivedAtEpochMs = { 1L },
        )
        val destRoot = kotlin.io.path.createTempDirectory("chat-file-gw").toFile()
        try {
            try {
                gateway.downloadRichFile(
                    host,
                    com.poracode.app.chat.RichChatFileAccess.Project("out.zip"),
                    com.poracode.app.model.PosixProjectLocation("/repo"),
                    "out.zip",
                    destRoot,
                )
                fail("stale lease must throw")
            } catch (_: Exception) {
            }
            // The downloaded directory was discarded with the stale result.
            assertTrue(destRoot.listFiles().isNullOrEmpty())
        } finally {
            destRoot.deleteRecursively()
        }
    }

    private fun generatedGateway(
        host: RichChatHostLease,
        core: FakeCoreGateway,
        specialized: FakeSpecializedTransport,
        unsafe: Boolean = false,
    ) = GeneratedRichChatSessionGateway(
        MutableStateFlow<RichChatHostLease?>(host),
        RichChatGatewayProvider {
            RichChatGatewayBundle(
                core,
                specialized,
                if (unsafe) {
                    RichChatMutationDelivery.AutomaticRetryPossible
                } else {
                    RichChatMutationDelivery.SingleAttempt
                },
            )
        },
        receivedAtEpochMs = { 1L },
    )

    private suspend fun expectGatewayFailure(block: suspend () -> Unit): RichChatGatewayException {
        try {
            block()
            fail("Expected RichChatGatewayException")
        } catch (error: RichChatGatewayException) {
            return error
        }
        error("unreachable")
    }
}

private class FakeCoreGateway : RemoteApiGateway {
    var sendCalls = 0
    var sendFailure: RemoteClientException? = null
    var historyFailure: RemoteClientException? = null

    override fun setAccessToken(token: String?) = Unit
    override suspend fun environment(): RemoteEnvironmentDescriptor = unused()
    override suspend fun exchangePairingCredential(
        credential: String,
        scopes: List<String>,
    ): RemoteAccessTokenResult = unused()

    override suspend fun snapshot(): RemoteShellSnapshot = unused()
    override suspend fun agentStatuses(): RemoteAgentStatuses = unused()
    override suspend fun threadHistory(
        threadId: String,
        targetTimelineEntryCount: Int?,
    ): RemoteThreadSnapshot {
        historyFailure?.let { throw it }
        return unused()
    }

    override suspend fun threadRuntimeItemsPage(
        threadId: String,
        beforePosition: Int?,
        limit: Int,
        targetTimelineEntryCount: Int?,
    ): RemoteRuntimeItemsPage = unused()

    override suspend fun sendThreadInput(
        threadId: String,
        prompt: String,
        config: ThreadConfig,
        segments: JsonArray?,
        userMessageItemId: String?,
    ) {
        sendCalls += 1
        sendFailure?.let { throw it }
    }

    override suspend fun interruptThread(threadId: String) = Unit
    override suspend fun websocketTicket(): String = unused()
    override fun websocketUrl(
        ticket: String,
        lastSeenSeq: Int?,
        threadItemInterests: List<String>?,
    ): String = unused()

    private fun <T> unused(): T = throw UnsupportedOperationException("unused")
}

private class FakeSpecializedTransport : RichChatRemoteTransport {
    var checkpointList = JsonObject(emptyMap())
    var listCalls = 0
    var revertCalls = 0
    var revertFailure: Exception? = null
    val queuePayloads = mutableListOf<Pair<String, JsonObject>>()
    val editPayloads = mutableListOf<Pair<String, JsonObject>>()
    val sessionActionKinds = mutableListOf<String>()
    val sessionActionPayloads = mutableListOf<JsonObject>()

    override suspend fun invokeThreadSessionAction(payload: JsonObject): JsonObject {
        sessionActionKinds += "invoke"
        sessionActionPayloads += payload
        return JsonObject(emptyMap())
    }

    override suspend fun readBackgroundTaskOutput(payload: JsonObject): JsonObject {
        sessionActionKinds += "read"
        sessionActionPayloads += payload
        return JsonObject(emptyMap())
    }

    override suspend fun truncateRuntime(threadId: String, itemId: String) = Unit
    override suspend fun queueFollowUp(threadId: String, payload: JsonObject) {
        queuePayloads += threadId to payload
    }

    override suspend fun editQueuedFollowUp(threadId: String, payload: JsonObject) {
        editPayloads += threadId to payload
    }

    override suspend fun checkpointRevert(threadId: String, payload: JsonObject): String {
        revertCalls += 1
        revertFailure?.let { throw it }
        return "completed"
    }

    override suspend fun updateThreadGoal(threadId: String, update: ThreadGoalUpdate) = Unit
    override suspend fun setSteer(threadId: String, input: ThreadSteerInput) = Unit
    override suspend fun clearSteer(threadId: String) = Unit
    override suspend fun resolveRequest(threadId: String, resolution: RequestResolution) = Unit
    override suspend fun startTerminal(input: TerminalStartInput) = Unit
    override suspend fun writeTerminal(threadId: String, data: String) = Unit
    override suspend fun resizeTerminal(threadId: String, columns: Int, rows: Int) = Unit
    override suspend fun closeTerminal(threadId: String) = Unit
    override suspend fun closeThread(threadId: String) = Unit
    override suspend fun rollbackThreadConversation(payload: JsonObject) = Unit
    override suspend fun createFileCheckpoint(payload: JsonObject): JsonObject = unused()
    override suspend fun finalizeFileCheckpoint(payload: JsonObject): JsonObject = unused()
    override suspend fun listFileCheckpoints(payload: JsonObject): JsonObject {
        listCalls += 1
        return checkpointList
    }

    override suspend fun restoreFileCheckpoint(payload: JsonObject) = Unit
    override suspend fun subagentSubscribe(payload: JsonObject): JsonObject = unused()
    override suspend fun subagentUnsubscribe(payload: JsonObject) = Unit
    override suspend fun stageThreadInput(payload: JsonObject) = Unit
    override suspend fun uploadAttachment(
        threadId: String,
        name: String,
        contentType: String,
        body: AttachmentUploadBody,
    ): String = unused()

    override fun localImageRequest(path: String, variant: String?): BinaryRequestPlan = unused()
    override fun runtimeImageRequest(
        threadId: String,
        itemId: String,
        path: List<RuntimeImagePathSegment>,
        variant: String?,
    ): BinaryRequestPlan = unused()

    private fun <T> unused(): T = throw UnsupportedOperationException("unused")
}
