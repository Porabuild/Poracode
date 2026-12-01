package com.poracode.app.transport.richchat

import com.poracode.app.model.RemoteJson
import com.poracode.app.transport.ForegroundNetworkGate
import com.poracode.app.transport.RemoteApiClient
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class GeneratedRichChatRemoteTransportTest {
    @Test
    fun sendsEncodedPathsCanonicalBodiesAndExplicitEmptyJsonWithoutCommandIds() = runBlocking {
        val server = MockWebServer()
        repeat(9) { server.enqueue(MockResponse().setBody("""{"ok":true}""")) }
        server.start()
        try {
            val transport = transport(server)
            val requestFixture = fixture("rich-request-events.json")
            val openedRequestId = requestFixture.getValue("opened").jsonArray.first().jsonObject
                .getValue("requestId").jsonPrimitive.content
            val resolvedOutcome = requestFixture.getValue("resolved").jsonArray.first().jsonObject
                .getValue("outcome")
            transport.truncateRuntime("thread /東京", "item-1")
            transport.updateThreadGoal("thread /東京", ThreadGoalUpdate.Edit("  Ship it  "))
            transport.setSteer(
                "thread /東京",
                ThreadSteerInput(
                    prompt = "continue",
                    config = buildJsonObject { put("model", "default") },
                ),
            )
            transport.clearSteer("thread /東京")
            transport.resolveRequest(
                "thread /東京",
                RequestResolution(
                    JsonPrimitive(openedRequestId),
                    "resolve",
                    buildJsonObject { put("outcome", resolvedOutcome) },
                ),
            )
            transport.startTerminal(
                TerminalStartInput(
                    shellId = "shell-1",
                    projectLocation = buildJsonObject {
                        put("kind", "posix")
                        put("path", "/tmp/work tree")
                    },
                    initialColumns = 80,
                    initialRows = 24,
                ),
            )
            transport.writeTerminal("thread /東京", "ls\n")
            transport.resizeTerminal("thread /東京", 100, 40)
            transport.closeTerminal("thread /東京")

            val requests = List(9) { server.takeRequest() }
            assertEquals(
                "/base/api/threads/thread%20%2F%E6%9D%B1%E4%BA%AC/runtime/truncate",
                requests[0].requestUrl!!.encodedPath,
            )
            assertEquals("item-1", body(requests[0]).getValue("itemId").jsonPrimitive.content)
            assertEquals("Ship it", body(requests[1]).getValue("objective").jsonPrimitive.content)
            assertEquals("continue", body(requests[2]).getValue("prompt").jsonPrimitive.content)
            assertEquals("{}", requests[3].body.readUtf8())
            assertEquals(
                openedRequestId,
                body(requests[4]).getValue("requestId").jsonPrimitive.content,
            )
            assertEquals("/base/api/terminal/start", requests[5].requestUrl!!.encodedPath)
            assertEquals(80, body(requests[5]).getValue("initialSize")
                .jsonObject.getValue("cols").jsonPrimitive.int)
            assertEquals("ls\n", body(requests[6]).getValue("data").jsonPrimitive.content)
            assertEquals(100, body(requests[7]).getValue("cols").jsonPrimitive.int)
            assertEquals("{}", requests[8].body.readUtf8())
            requests.forEach { request ->
                assertEquals("POST", request.method)
                assertEquals("application/json", request.getHeader("Content-Type")
                    ?.substringBefore(';'))
                assertNull(request.getHeader("x-poracode-command-id"))
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun consumesCheckpointFixtureThroughProcedureTransport() = runBlocking {
        val fixture = fixture("checkpoint-turn-sequences.json")
        val capture = fixture.getValue("captures").jsonArray.first().jsonObject
        val turn = fixture.getValue("turns").jsonArray.first().jsonObject
        val server = MockWebServer()
        listOf(
            capture.getValue("result"),
            turn.getValue("result"),
            fixture.getValue("listResult"),
        ).forEach { result ->
            server.enqueue(
                MockResponse().setBody(buildJsonObject { put("result", result) }.toString()),
            )
        }
        server.start()
        try {
            val transport = transport(server)
            assertEquals(
                "rich-user-1",
                transport.createFileCheckpoint(capture.getValue("request").jsonObject)
                    .getValue("checkpoint").jsonObject
                    .getValue("checkpointItemId").jsonPrimitive.content,
            )
            assertEquals(
                "rich-user-1",
                transport.finalizeFileCheckpoint(turn.getValue("request").jsonObject)
                    .getValue("checkpoint").jsonObject
                    .getValue("baseCheckpointItemId").jsonPrimitive.content,
            )
            assertEquals(
                2,
                transport.listFileCheckpoints(fixture.getValue("listRequest").jsonObject)
                    .getValue("turns").jsonArray.size,
            )
            repeat(3) { index ->
                val request = server.takeRequest()
                assertEquals("/base/api/git/call", request.requestUrl!!.encodedPath)
                assertEquals(
                    listOf("createFileCheckpoint", "finalizeFileCheckpoint", "listFileCheckpoints")[index],
                    body(request).getValue("procedure").jsonPrimitive.content,
                )
                assertNull(request.getHeader("x-poracode-command-id"))
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun followUpQueueProceduresRideTheProcedureRouteWithCanonicalBodies() = runBlocking {
        val fixture = fixture("thread-follow-up-queue-envelope.json")
        val requests = fixture.getValue("procedureRequests").jsonObject
        val getResult = fixture.getValue("getResult").jsonObject
        val server = MockWebServer()
        repeat(7) { server.enqueue(MockResponse().setBody("{}")) }
        server.enqueue(MockResponse().setBody(buildJsonObject { put("result", getResult) }.toString()))
        server.start()
        try {
            val transport = transport(server)
            transport.queueFollowUp(
                "thread-rich",
                requests.getValue("queueThreadFollowUp").jsonObject,
            )
            transport.editQueuedFollowUp(
                "thread-rich",
                requests.getValue("editQueuedThreadFollowUp").jsonObject,
            )
            transport.reorderQueuedFollowUp("thread-rich", "queue-rich-2", null)
            transport.steerQueuedFollowUp("thread-rich", "queue-rich-2")
            transport.removeQueuedFollowUp("thread-rich", "queue-rich-1")
            transport.pauseFollowUps("thread-rich", "queue-rich-1")
            transport.resumeFollowUps("thread-rich")
            assertEquals(getResult, transport.getFollowUpQueue("thread-rich"))

            // RecordedRequest bodies are single-use okio buffers — parse once.
            val sent = List(8) { server.takeRequest() }
            val bodies = sent.map { body(it) }
            val procedureNames = listOf(
                "queueThreadFollowUp",
                "editQueuedThreadFollowUp",
                "reorderQueuedThreadFollowUp",
                "steerQueuedThreadFollowUp",
                "removeQueuedThreadFollowUp",
                "pauseThreadFollowUps",
                "resumeThreadFollowUps",
                "getThreadFollowUpQueue",
            )
            sent.forEachIndexed { index, request ->
                assertEquals("POST", request.method)
                assertEquals("/base/api/git/call", request.requestUrl!!.encodedPath)
                assertNull(request.getHeader("x-poracode-command-id"))
                assertEquals(procedureNames[index], bodies[index].getValue("procedure").jsonPrimitive.content)
            }
            val payloads = bodies.map { it.getValue("payload").jsonObject }
            assertEquals(
                "Run the integration suite after the current turn.",
                payloads[0].getValue("prompt").jsonPrimitive.content,
            )
            assertEquals(
                1786557600000L,
                payloads[1].getValue("expectedStagedAt").jsonPrimitive.long,
            )
            assertEquals(JsonNull, payloads[2].getValue("beforeId"))
            assertEquals("queue-rich-2", payloads[3].getValue("id").jsonPrimitive.content)
            assertEquals("thread-rich", payloads[6].getValue("threadId").jsonPrimitive.content)
            assertEquals("thread-rich", payloads[7].getValue("threadId").jsonPrimitive.content)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun sessionActionProceduresRideCanonicalEnvelopesAndFailHonest() = runBlocking {
        val server = MockWebServer()
        server.enqueue(
            MockResponse().setBody(
                """{"result":{"actions":[{"id":"devin.session.rename"},{"id":"devin.rules.list"}]}}""",
            ),
        )
        server.enqueue(MockResponse().setBody("""{"result":{"renamed":true}}"""))
        // A 2xx answer with an unusable body: the action ran, the result lies.
        server.enqueue(MockResponse().setBody("""{"result":"bogus"}"""))
        // Ambiguous transport loss on the mutation.
        server.enqueue(
            MockResponse()
                .setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
                .setBody("""{"result":{}}"""),
        )
        server.start()
        try {
            val transport = transport(server)
            val listed = transport.listThreadSessionActions(
                buildJsonObject { put("threadId", "thread-rich") },
            )
            assertEquals(
                listOf("devin.session.rename", "devin.rules.list"),
                listed.getValue("actions").jsonArray
                    .map { it.jsonObject.getValue("id").jsonPrimitive.content },
            )
            val invoked = transport.invokeThreadSessionAction(
                buildJsonObject {
                    put("threadId", "thread-rich")
                    put("actionId", "devin.session.rename")
                    put("payload", buildJsonObject { put("title", "New title") })
                },
            )
            assertTrue((invoked.getValue("renamed") as JsonPrimitive).boolean)

            val requests = List(2) { server.takeRequest() }
            assertEquals("/base/api/git/call", requests[0].requestUrl!!.encodedPath)
            // RecordedRequest bodies are single-use okio buffers — parse once.
            val bodies = requests.map { body(it) }
            assertEquals(
                "listThreadSessionActions",
                bodies[0].getValue("procedure").jsonPrimitive.content,
            )
            assertEquals(
                "thread-rich",
                bodies[0].getValue("payload").jsonObject
                    .getValue("threadId").jsonPrimitive.content,
            )
            assertEquals(
                "invokeThreadSessionAction",
                bodies[1].getValue("procedure").jsonPrimitive.content,
            )
            val invokePayload = bodies[1].getValue("payload").jsonObject
            assertEquals("devin.session.rename", invokePayload.getValue("actionId").jsonPrimitive.content)
            assertEquals(
                "New title",
                invokePayload.getValue("payload").jsonObject.getValue("title").jsonPrimitive.content,
            )

            try {
                transport.invokeThreadSessionAction(
                    buildJsonObject {
                        put("threadId", "thread-rich")
                        put("actionId", "devin.session.rename")
                        put("payload", buildJsonObject { put("title", "x") })
                    },
                )
                fail("Malformed result must fail, never fabricate success.")
            } catch (expected: RichChatInvalidResponseException) {
                assertTrue(true)
            }

            try {
                transport.invokeThreadSessionAction(
                    buildJsonObject {
                        put("threadId", "thread-rich")
                        put("actionId", "devin.session.rename")
                        put("payload", buildJsonObject { put("title", "x") })
                    },
                )
                fail("Ambiguous delivery must surface as an unknown outcome.")
            } catch (expected: RichChatMutationOutcomeUnknownException) {
                assertEquals("invokeThreadSessionAction", expected.operation)
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun backgroundOutputReadRecoversFromOnePreResponseDisconnect() = runBlocking {
        val server = MockWebServer()
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AT_START))
        server.enqueue(MockResponse().setBody("""{"result":{"output":"ok","totalBytes":2,"truncated":false}}"""))
        server.start()
        try {
            val attempts = AtomicInteger()
            val client = actionCountingClient(attempts)
            val result = transport(server, client).readBackgroundTaskOutput(
                backgroundOutputPayload(),
            )
            assertEquals("ok", result.getValue("output").jsonPrimitive.content)
            assertEquals("the read replays exactly once", 2, attempts.get())
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun backgroundOutputReadCanReplayAfterTheHostReceivedTheRequest() = runBlocking {
        val server = MockWebServer()
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
        server.enqueue(MockResponse().setBody("""{"result":{"output":"ok","totalBytes":2,"truncated":false}}"""))
        server.start()
        try {
            val attempts = AtomicInteger()
            val result = transport(server, actionCountingClient(attempts))
                .readBackgroundTaskOutput(backgroundOutputPayload())
            assertEquals("ok", result.getValue("output").jsonPrimitive.content)
            assertEquals(2, attempts.get())
            val first = body(server.takeRequest())
            val second = body(server.takeRequest())
            assertEquals(first, second)
            assertEquals("background-task.output.v1", first.getValue("payload").jsonObject
                .getValue("actionId").jsonPrimitive.content)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun cancellingBackgroundOutputReadNeverReplaysIt() = runBlocking {
        val server = MockWebServer()
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
        server.start()
        try {
            val attempts = AtomicInteger()
            val client = actionCountingClient(attempts)
            val pending = async(Dispatchers.IO) {
                transport(server, client).readBackgroundTaskOutput(backgroundOutputPayload())
            }
            assertTrue("the initial read reached the host", server.takeRequest(5, TimeUnit.SECONDS) != null)
            pending.cancel()
            val error = runCatching { pending.await() }.exceptionOrNull()
            assertTrue(error is CancellationException)
            withTimeout(5_000) {
                while (client.dispatcher.runningCalls().isNotEmpty()) delay(5)
            }
            assertEquals("caller cancellation must not replay the read", 1, attempts.get())
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun genericSessionActionNeverReplaysOnPreResponseDisconnect() = runBlocking {
        val server = MockWebServer()
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AT_START))
        server.enqueue(MockResponse().setBody("""{"result":{}}"""))
        server.start()
        try {
            val attempts = AtomicInteger()
            val client = actionCountingClient(attempts)
            val error = runCatching {
                transport(server, client).invokeThreadSessionAction(
                    buildJsonObject {
                        put("threadId", "thread-rich")
                        put("actionId", "fixture.mutation")
                        put("payload", buildJsonObject { })
                    },
                )
            }.exceptionOrNull()
            assertTrue(error is RichChatMutationOutcomeUnknownException)
            assertEquals("mutations remain single-attempt", 1, attempts.get())
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun backgroundOutputReadSurfacesPersistentDisconnectAfterOneReplay() = runBlocking {
        val server = MockWebServer()
        repeat(2) { server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AT_START)) }
        server.start()
        try {
            val attempts = AtomicInteger()
            val client = actionCountingClient(attempts)
            val error = runCatching {
                transport(server, client).readBackgroundTaskOutput(
                    backgroundOutputPayload(),
                )
            }.exceptionOrNull()
            assertTrue(error is RichChatTransportUnavailableException)
            assertEquals("a persistent failure is surfaced after one replay", 2, attempts.get())
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun binaryPlansPreserveBinaryKindAndEncodeStructuredRuntimeQuery() {
        val server = MockWebServer()
        val transport = transport(server)
        val local = transport.localImageRequest("/tmp/画像 one.png")
        assertEquals(RichChatResponseKind.BINARY, local.responseKind)
        assertEquals("GET", local.method)
        assertEquals(RichChatAuthKind.BEARER_OR_QUERY, local.authKind)
        assertEquals(RichChatBodyKind.EMPTY, local.bodyKind)
        assertEquals(listOf("path" to "/tmp/画像 one.png"), local.query)

        val runtime = transport.runtimeImageRequest(
            "thread /東京",
            "item ?1",
            listOf(
                RuntimeImagePathSegment.Key("payload"),
                RuntimeImagePathSegment.Index(0),
                RuntimeImagePathSegment.Key("url"),
            ),
        )
        assertEquals(RichChatResponseKind.BINARY, runtime.responseKind)
        assertEquals("[\"payload\",0,\"url\"]", runtime.query.single().second)
        val url = addQuery(server.url(runtime.path), runtime.query)
        assertTrue(url.encodedPath.contains("thread%20%2F%E6%9D%B1%E4%BA%AC"))
        assertTrue(url.encodedQuery.orEmpty().contains("path=%5B%22payload%22%2C0%2C%22url%22%5D"))
    }

    @Test
    fun attachmentSeamUsesFixtureLimitsAndValidatesGeneratedResponse() = runBlocking {
        val fixture = fixture("attachment-boundaries.json")
        val exactLimit = fixture.getValue("limits").jsonObject
            .getValue("maxBytes").jsonPrimitive.long
        lateinit var capturedPlan: AttachmentUploadPlan
        val executor = RawAttachmentUploadExecutor { plan, _ ->
            capturedPlan = plan
            """{"path":"/tmp/uploaded.bin"}"""
        }
        val transport = GeneratedRichChatRemoteTransport(
            http = remoteClient(MockWebServer()),
            rawUpload = executor,
        )
        val body = AttachmentUploadBody.streaming(exactLimit) { }
        assertEquals(
            "/tmp/uploaded.bin",
            transport.uploadAttachment("thread rich", "a b.bin", "application/octet-stream", body),
        )
        assertEquals(exactLimit, capturedPlan.contentLength)
        assertEquals(RichChatResponseKind.JSON, capturedPlan.responseKind)
        assertEquals("POST", capturedPlan.method)
        assertEquals(RichChatAuthKind.BEARER, capturedPlan.authKind)
        assertEquals(RichChatBodyKind.RAW_UPLOAD, capturedPlan.bodyKind)
        assertEquals(listOf("threadId" to "thread rich", "name" to "a b.bin"), capturedPlan.query)
        assertTrue(runCatching { AttachmentUploadBody.streaming(0) {} }
            .exceptionOrNull() is RichChatInvalidRequestException)
        assertTrue(runCatching { AttachmentUploadBody.streaming(exactLimit + 1) {} }
            .exceptionOrNull() is RichChatInvalidRequestException)
    }

    @Test
    fun boundedAttachmentWriterRejectsShortAndOverlongStreams() {
        val short = AttachmentUploadBody.streaming(2) { it.writeByte(1) }
        assertTrue(runCatching { short.writeBoundedTo(Buffer()) }
            .exceptionOrNull() is RichChatInvalidRequestException)
        val long = AttachmentUploadBody.streaming(1) { it.write(byteArrayOf(1, 2)) }
        assertTrue(runCatching { long.writeBoundedTo(Buffer()) }
            .exceptionOrNull() is RichChatInvalidRequestException)
    }

    @Test
    fun mapsAuthCancellationAndAmbiguousFailuresWithoutLeakingServerMessages() = runBlocking {
        val server = MockWebServer()
        server.enqueue(MockResponse().setResponseCode(403).setBody(
            """{"error":{"code":"denied","message":"server-secret"}}""",
        ))
        server.enqueue(MockResponse().setResponseCode(401).setBody(
            """{"error":{"code":"expired","message":"another-secret"}}""",
        ))
        server.enqueue(MockResponse().setBody("""{"ok":false,"secret":"response-secret"}"""))
        server.enqueue(MockResponse().setBodyDelay(30, TimeUnit.SECONDS).setBody("{}"))
        server.start()
        try {
            val transport = transport(server)
            val auth = runCatching { transport.clearSteer("thread") }.exceptionOrNull()
            assertTrue(auth is RichChatAuthorizationException)
            assertFalse(auth?.message.orEmpty().contains("server-secret"))
            val expired = runCatching { transport.clearSteer("thread") }.exceptionOrNull()
            assertTrue(expired is RichChatAuthorizationException)
            assertEquals(401, (expired as RichChatAuthorizationException).status)
            assertFalse(expired.message.orEmpty().contains("another-secret"))
            val malicious = runCatching { transport.clearSteer("thread") }.exceptionOrNull()
            assertTrue(malicious is RichChatMutationOutcomeUnknownException)
            assertFalse(malicious?.message.orEmpty().contains("response-secret"))

            val pending = async { transport.clearSteer("thread") }
            server.takeRequest()
            pending.cancel()
            val cancelled = runCatching { pending.await() }.exceptionOrNull()
            assertTrue(cancelled is CancellationException)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun serverFailuresLeaveMutationOutcomeUnknownAndAreNotRetried() = runBlocking {
        for (status in listOf(500, 502, 503)) {
            val server = MockWebServer()
            server.enqueue(MockResponse().setResponseCode(status).setBody("{}"))
            server.start()
            try {
                val error = runCatching { transport(server).clearSteer("thread") }.exceptionOrNull()
                assertTrue(
                    "mutation with HTTP $status must be ambiguous",
                    error is RichChatMutationOutcomeUnknownException,
                )
                assertEquals("HTTP $status must not be retried", 1, server.requestCount)
            } finally {
                server.shutdown()
            }
        }
    }

    @Test
    fun clientErrorsRejectMutationsDefinitelyWithoutRetry() = runBlocking {
        for (status in listOf(400, 404, 422)) {
            val server = MockWebServer()
            server.enqueue(MockResponse().setResponseCode(status).setBody("{}"))
            server.start()
            try {
                val error = runCatching { transport(server).clearSteer("thread") }.exceptionOrNull()
                assertTrue(
                    "mutation with HTTP $status must be definite",
                    error is RichChatRemoteRejectedException,
                )
                assertEquals(status, (error as RichChatRemoteRejectedException).status)
                assertEquals("HTTP $status must not be retried", 1, server.requestCount)
            } finally {
                server.shutdown()
            }
        }
    }

    @Test
    fun explicitUncertainReceipt409IsAmbiguousWhileOrdinary409IsDefinite() = runBlocking {
        val server = MockWebServer()
        server.enqueue(
            MockResponse().setResponseCode(409).setBody(
                """{"error":{"code":"command_outcome_uncertain","message":"uncertain"}}""",
            ),
        )
        server.enqueue(
            MockResponse().setResponseCode(409).setBody(
                """{"error":{"code":"command_id_conflict","message":"conflict"}}""",
            ),
        )
        server.start()
        try {
            val transport = transport(server)
            val uncertain = runCatching { transport.clearSteer("thread") }.exceptionOrNull()
            assertTrue(
                "explicit uncertain receipt must be an unknown mutation outcome",
                uncertain is RichChatMutationOutcomeUnknownException,
            )
            val definite = runCatching { transport.clearSteer("thread") }.exceptionOrNull()
            assertTrue(
                "ordinary 409 must stay a definite rejection",
                definite is RichChatRemoteRejectedException,
            )
            assertEquals(409, (definite as RichChatRemoteRejectedException).status)
            assertEquals("no automatic resend", 2, server.requestCount)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun readFailuresStayDefiniteFor503AndInvalidBodies() = runBlocking {
        val listRequest = fixture("checkpoint-turn-sequences.json").getValue("listRequest").jsonObject

        val unavailable = MockWebServer()
        repeat(2) { unavailable.enqueue(MockResponse().setResponseCode(503).setBody("{}")) }
        unavailable.start()
        try {
            val error = runCatching {
                transport(unavailable).listFileCheckpoints(listRequest)
            }.exceptionOrNull()
            assertTrue("read with HTTP 503 must be definite", error is RichChatRemoteRejectedException)
            assertEquals(2, unavailable.requestCount)
        } finally {
            unavailable.shutdown()
        }

        val malformed = MockWebServer()
        malformed.enqueue(MockResponse().setBody("not-json"))
        malformed.start()
        try {
            val error = runCatching {
                transport(malformed).listFileCheckpoints(listRequest)
            }.exceptionOrNull()
            assertTrue("read with invalid body must be definite", error is RichChatInvalidResponseException)
            assertEquals(1, malformed.requestCount)
        } finally {
            malformed.shutdown()
        }
    }

    @Test
    fun transportDeadlinesKeepMutationsAmbiguousAndReadsDefiniteWithoutResend() = runBlocking {
        val mutationServer = MockWebServer()
        mutationServer.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
        mutationServer.start()
        try {
            val transport = transport(mutationServer, deadlineClient())
            val error = runCatching { transport.clearSteer("thread") }.exceptionOrNull()
            assertTrue(
                "a dispatched mutation whose response deadline expires may have committed: $error",
                error is RichChatMutationOutcomeUnknownException,
            )
            assertEquals("the timed-out mutation must not be resent", 1, mutationServer.requestCount)
        } finally {
            mutationServer.shutdown()
        }

        val readServer = MockWebServer()
        readServer.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
        readServer.start()
        try {
            val listRequest = fixture("checkpoint-turn-sequences.json").getValue("listRequest").jsonObject
            val transport = transport(readServer, deadlineClient())
            val error = runCatching {
                transport.listFileCheckpoints(listRequest)
            }.exceptionOrNull()
            assertTrue(
                "a read deadline must be a definite transport failure: $error",
                error is RichChatTransportUnavailableException,
            )
            assertEquals("the timed-out read must not be resent", 1, readServer.requestCount)
        } finally {
            readServer.shutdown()
        }
    }

    @Test
    fun threadClosePostsEmptyBodyToEncodedClosePathWithoutCommandId() = runBlocking {
        val server = MockWebServer()
        server.enqueue(MockResponse().setBody("""{"ok":true}"""))
        server.start()
        try {
            transport(server).closeThread("thread /東京")
            val request = server.takeRequest()
            assertEquals(
                "/base/api/threads/thread%20%2F%E6%9D%B1%E4%BA%AC/close",
                request.requestUrl!!.encodedPath,
            )
            assertEquals("POST", request.method)
            assertEquals("{}", request.body.readUtf8())
            assertNull(request.getHeader("x-poracode-command-id"))
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun checkpointRevertPostsCompoundRouteWithCommandIdAndDecodesOutcomes() = runBlocking {
        fun result(outcome: String) = buildJsonObject {
            put("outcome", outcome)
            put("replayed", outcome == "noop")
            put("numTurns", 1)
            put("providerPhase", "completed")
            put("filesPhase", "completed")
            put("truncatePhase", "completed")
            put("removedCompletedTurnAnchors", kotlinx.serialization.json.JsonArray(emptyList()))
        }.toString()
        val server = MockWebServer()
        listOf(result("completed"), result("noop"), result("failed"), result("ambiguous"))
            .forEach { server.enqueue(MockResponse().setBody(it)) }
        server.start()
        try {
            val transport = transport(server)
            val payload = buildJsonObject {
                put("threadId", "thread /東京")
                put("checkpointItemId", "assistant-1")
                put("operationKey", "checkpoint-revert.3f2504e0.assistant-1")
            }
            assertEquals("completed", transport.checkpointRevert("thread /東京", payload))
            assertEquals("noop", transport.checkpointRevert("thread /東京", payload))
            val failed = runCatching { transport.checkpointRevert("thread /東京", payload) }
                .exceptionOrNull()
            assertTrue(failed is RichChatRevertFailedException)
            val ambiguous = runCatching { transport.checkpointRevert("thread /東京", payload) }
                .exceptionOrNull()
            assertTrue(ambiguous is RichChatMutationOutcomeUnknownException)

            repeat(2) {
                val request = server.takeRequest()
                assertEquals(
                    "/base/api/threads/thread%20%2F%E6%9D%B1%E4%BA%AC/checkpoint-revert",
                    request.requestUrl!!.encodedPath,
                )
                assertEquals(
                    "checkpoint-revert:checkpoint-revert.3f2504e0.assistant-1",
                    request.getHeader("x-poracode-command-id"),
                )
                assertEquals("assistant-1", body(request).getValue("checkpointItemId").jsonPrimitive.content)
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun checkpointRevertWithoutOperationKeyIsInvalidBeforeAnyRequest() = runBlocking {
        val server = MockWebServer()
        server.start()
        try {
            val error = runCatching {
                transport(server).checkpointRevert(
                    "thread",
                    buildJsonObject {
                        put("threadId", "thread")
                        put("checkpointItemId", "assistant-1")
                    },
                )
            }.exceptionOrNull()
            assertTrue(error is RichChatInvalidRequestException)
            assertEquals(0, server.requestCount)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun disconnectedMutationHasUnknownOutcomeAndIsNotRetried() = runBlocking {
        val server = MockWebServer()
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
        server.start()
        try {
            val error = runCatching { transport(server).clearSteer("thread") }.exceptionOrNull()
            assertTrue(error is RichChatMutationOutcomeUnknownException)
            assertEquals(1, server.requestCount)
        } finally {
            server.shutdown()
        }
    }

    private fun transport(server: MockWebServer): GeneratedRichChatRemoteTransport =
        GeneratedRichChatRemoteTransport(remoteClient(server))

    private fun transport(
        server: MockWebServer,
        client: OkHttpClient,
    ): GeneratedRichChatRemoteTransport =
        GeneratedRichChatRemoteTransport(remoteClient(server, client))

    /** Short injected production seam: the same callTimeout that ships at 60 s. */
    private fun deadlineClient(): OkHttpClient =
        OkHttpClient.Builder().callTimeout(300, TimeUnit.MILLISECONDS).build()

    private fun remoteClient(
        server: MockWebServer,
        client: OkHttpClient = OkHttpClient(),
    ): RemoteApiClient = RemoteApiClient(
        endpoint = server.url("/base").toString(),
        accessToken = "access-secret",
        client = client,
        networkGate = ForegroundNetworkGate(),
    )

    private fun actionCountingClient(attempts: AtomicInteger): OkHttpClient =
        OkHttpClient.Builder()
            .retryOnConnectionFailure(false)
            .addInterceptor { chain ->
                attempts.incrementAndGet()
                chain.proceed(chain.request())
            }
            .build()

    private fun backgroundOutputPayload(): JsonObject = buildJsonObject {
        put("threadId", "thread-rich")
        put("actionId", "background-task.output.v1")
        put("payload", buildJsonObject { put("token", "fixture") })
    }

    private fun body(request: okhttp3.mockwebserver.RecordedRequest): JsonObject =
        RemoteJson.parseToJsonElement(request.body.readUtf8()).jsonObject

    private fun addQuery(base: HttpUrl, query: List<Pair<String, String>>): HttpUrl =
        base.newBuilder().apply {
            query.forEach { (name, value) -> addQueryParameter(name, value) }
        }.build()

    private fun fixture(name: String): JsonObject {
        val stream = javaClass.classLoader!!.getResourceAsStream("fixtures/$name")
            ?: error("Missing rich-chat fixture $name")
        return RemoteJson.parseToJsonElement(stream.bufferedReader().use { it.readText() })
            .jsonObject
    }
}
