package com.poracode.app.transport.threads

import com.poracode.app.model.PosixProjectLocation
import com.poracode.app.model.ThreadConfig
import com.poracode.app.model.threads.ExistingThreadStartRequest
import com.poracode.app.model.threads.ThreadCommandId
import com.poracode.app.model.threads.ThreadLifecycleCommand
import com.poracode.app.model.threads.ThreadTerminalSize
import com.poracode.app.model.threads.ThreadPresentationMode
import com.poracode.app.session.threads.ThreadGatewayException
import com.poracode.app.protocol.ProtocolConstants
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ThreadLifecycleRemoteApiClientTest {
    private lateinit var server: MockWebServer
    private lateinit var client: ThreadLifecycleRemoteApiClient

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        client = ThreadLifecycleRemoteApiClient(server.url("/").toString(), "access-token")
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun explicitRuntimeSelectionsUseVersionedCommandsAndResumeOnV15() = runTest {
        assertEquals(16, ProtocolConstants.REMOTE_PROTOCOL_VERSION)
        for (variant in listOf("cli", "acp", "sdk")) {
            val mode = if (variant == "cli") ThreadPresentationMode.Terminal else ThreadPresentationMode.Gui
            val config = ThreadConfig(runtimeVariant = variant)
            server.enqueue(MockResponse().setBody(environment("""{"threadRuntimeSelection":{"versions":[1]}}""")))
            server.enqueue(MockResponse().setBody("""{"ok":true}"""))
            client.command(ThreadLifecycleCommand.Start(
                threadId = "thread/one", projectId = "p1", agentKind = "grok:work",
                config = config, prompt = "go", commandId = ThreadCommandId("handoff-$variant"),
                presentationMode = mode,
            ))
            assertEquals(ProtocolConstants.ENVIRONMENT_PATH, server.takeRequest().requestUrl!!.encodedPath)
            val handoff = server.takeRequest()
            assertEquals("/api/v1/thread-runtime/thread%2Fone/command", handoff.requestUrl!!.encodedPath)
            assertTrue(handoff.body.readUtf8().contains(""""runtimeVariant":"$variant""""))

            server.enqueue(MockResponse().setBody(environment("""{"threadRuntimeSelection":{"versions":[1]}}""")))
            server.enqueue(MockResponse().setBody("""{"threadId":"t1"}"""))
            val resumeRequest = resumeRequest(config, mode).let {
                if (variant == "sdk") it.copy(
                    config = ThreadConfig(),
                    sessionRef = buildJsonObject {
                        put("providerSessionId", "sdk:existing-v15-ref")
                        put("discoveredAt", "2026-01-01T00:00:00Z")
                    },
                ) else it
            }
            assertEquals("t1", client.startExisting(resumeRequest))
            assertEquals(ProtocolConstants.ENVIRONMENT_PATH, server.takeRequest().requestUrl!!.encodedPath)
            val resume = server.takeRequest()
            assertEquals("/api/v1/thread-runtime/start", resume.requestUrl!!.encodedPath)
            assertTrue(resume.body.readUtf8().contains(""""runtimeVariant":"$variant""""))
        }
        assertEquals(12, server.requestCount)
    }

    @Test
    fun absentUnreadableOrUnknownRuntimeCapabilityCannotPostALegacyStart() = runTest {
        val request = resumeRequest(ThreadConfig(runtimeVariant = "sdk"), ThreadPresentationMode.Gui)
        for (descriptor in listOf(environment("{}"), "unreadable",
            environment("""{"threadRuntimeSelection":{"versions":[2]}}"""))) {
            server.enqueue(MockResponse().setBody(descriptor))
            val failure = runCatching { client.startExisting(request) }.exceptionOrNull() as ThreadGatewayException
            assertEquals(THREAD_RUNTIME_SELECTION_UNSUPPORTED, failure.code)
            assertEquals(ProtocolConstants.ENVIRONMENT_PATH, server.takeRequest().requestUrl!!.encodedPath)
        }
        assertEquals(3, server.requestCount)
        server.enqueue(MockResponse().setBody(environment("""{"threadRuntimeSelection":{"versions":[1]}}""")))
        server.enqueue(MockResponse().setResponseCode(404).setBody("""{"error":{"code":"not_found","message":"Unknown route"}}"""))
        val failure = runCatching { client.startExisting(request) }.exceptionOrNull() as ThreadGatewayException
        assertEquals(THREAD_RUNTIME_SELECTION_UNSUPPORTED, failure.code)
        assertEquals(ProtocolConstants.ENVIRONMENT_PATH, server.takeRequest().requestUrl!!.encodedPath)
        assertEquals("/api/v1/thread-runtime/start", server.takeRequest().requestUrl!!.encodedPath)
        assertEquals(5, server.requestCount)
    }

    private fun environment(capabilities: String) = """{
        "protocolVersion":16,"hostMode":"desktop","desktopId":"existing-host","label":"Fixture",
        "appVersion":"3.0.0","platform":"darwin",
        "auth":{"policy":"remote-reachable","bootstrapMethods":["one-time-token"],"sessionMethods":["bearer-access-token"],"scopes":["session:operate"]},
        "endpoints":{"httpBaseUrl":"https://poracode.example/","wsBaseUrl":"wss://poracode.example/"},
        "capabilities":$capabilities
    }"""

    private fun resumeRequest(config: ThreadConfig, mode: ThreadPresentationMode) = ExistingThreadStartRequest(
        threadId = "t1", projectLocation = PosixProjectLocation("/repo"),
        agentKind = "grok:work", config = config, initialSize = ThreadTerminalSize(120, 30),
        commandId = ThreadCommandId("resume"), presentationMode = mode,
    )

    @Test
    fun ordinaryCommandHasExactEncodedPathAndNoCommandId() = runTest {
        server.enqueue(MockResponse().setBody("{\"ok\":true}"))
        client.command(ThreadLifecycleCommand.Rename("thread/α", "Title"))
        val request = server.takeRequest()
        assertEquals("/api/threads/thread%2F%CE%B1/command", request.requestUrl!!.encodedPath)
        assertEquals("Bearer access-token", request.headers["Authorization"])
        assertNull(request.headers[ProtocolConstants.COMMAND_ID_HEADER])
        assertEquals("{\"kind\":\"rename\",\"title\":\"Title\"}", request.body.readUtf8())
    }

    @Test
    fun startCommandIsTheOnlyCommandVariantWithIdempotencyHeader() = runTest {
        server.enqueue(MockResponse().setBody("{\"ok\":true}"))
        client.command(
            ThreadLifecycleCommand.Start(
                threadId = "t1",
                projectId = "p1",
                agentKind = "codex",
                config = ThreadConfig(),
                prompt = "go",
                commandId = ThreadCommandId("command-123"),
            ),
        )
        assertEquals(
            "command-123",
            server.takeRequest().headers[ProtocolConstants.COMMAND_ID_HEADER],
        )
    }

    @Test
    fun startCommandSendsAutomaticPromptOnlyWhenTheAppFilledThePrompt() = runTest {
        fun start(automatic: Boolean) = ThreadLifecycleCommand.Start(
            threadId = "t1",
            projectId = "p1",
            agentKind = "codex",
            config = ThreadConfig(),
            prompt = "go",
            commandId = ThreadCommandId("command-${if (automatic) "auto" else "typed"}"),
            automaticPrompt = automatic,
        )
        server.enqueue(MockResponse().setBody("{\"ok\":true}"))
        client.command(start(automatic = true))
        assertTrue(server.takeRequest().body.readUtf8().contains("\"automaticPrompt\":true"))

        server.enqueue(MockResponse().setBody("{\"ok\":true}"))
        client.command(start(automatic = false))
        assertTrue(!server.takeRequest().body.readUtf8().contains("automaticPrompt"))
    }

    @Test
    fun startExistingPostsOnceToThreadStartRouteWithCommandIdHeader() = runTest {
        server.enqueue(MockResponse().setBody("{\"threadId\":\"t1\"}"))
        val threadId = client.startExisting(
            ExistingThreadStartRequest(
                threadId = "t1",
                projectLocation = PosixProjectLocation("/repo"),
                agentKind = "codex",
                config = ThreadConfig(),
                initialSize = ThreadTerminalSize(120, 30),
                commandId = ThreadCommandId("command-xyz"),
            ),
        )

        assertEquals("t1", threadId)
        val request = server.takeRequest()
        // The thread-start-existing root: threadId is carried in the body, not the path.
        assertEquals("/api/threads/start", request.requestUrl!!.encodedPath)
        assertEquals("POST", request.method)
        assertEquals("Bearer access-token", request.headers["Authorization"])
        assertEquals("command-xyz", request.headers[ProtocolConstants.COMMAND_ID_HEADER])
        // Exactly one attempt was issued; no second request was enqueued.
        assertEquals(0, server.requestCount - 1)
    }

    @Test
    fun startExistingReturnsCanonicalThreadIdFromValidatedResponse() = runTest {
        server.enqueue(MockResponse().setBody("{\"threadId\":\"thread/unicode-λ\"}"))
        val threadId = client.startExisting(
            ExistingThreadStartRequest(
                threadId = "thread/unicode-λ",
                projectLocation = PosixProjectLocation("/repo"),
                agentKind = "codex",
                config = ThreadConfig(),
                initialSize = ThreadTerminalSize(80, 24),
                commandId = ThreadCommandId("cmd"),
            ),
        )
        assertEquals("thread/unicode-λ", threadId)
    }

    @Test
    fun startsAndRemovalsExtendTheCallAndReadDeadlines() = runTest {
        val timeouts = mutableListOf<Pair<Int, Long>>()
        val http = OkHttpClient.Builder().addInterceptor { chain ->
            timeouts += chain.readTimeoutMillis() to chain.call().timeout().timeoutNanos()
            chain.proceed(chain.request())
        }.build()
        val api = ThreadLifecycleRemoteApiClient(server.url("/").toString(), "access-token", http)
        server.enqueue(MockResponse().setBody("{\"threadId\":\"t1\"}"))
        api.startExisting(
            ExistingThreadStartRequest(
                threadId = "t1",
                projectLocation = PosixProjectLocation("/repo"),
                agentKind = "test-agent",
                config = ThreadConfig(),
                initialSize = ThreadTerminalSize(80, 24),
                commandId = ThreadCommandId("start"),
            ),
        )
        server.enqueue(MockResponse().setBody("{\"ok\":true}"))
        api.command(ThreadLifecycleCommand.Start(
            threadId = "t1", projectId = "p1", agentKind = "test-agent",
            config = ThreadConfig(), prompt = "", commandId = ThreadCommandId("relaunch"),
        ))
        listOf(
            ThreadLifecycleCommand.Archive("t1"),
            ThreadLifecycleCommand.Delete("t1"),
            ThreadLifecycleCommand.DeleteWorktreeGroup("t1", "p1", "/repo-wt", listOf("t1")),
        ).forEach { command ->
            server.enqueue(MockResponse().setBody("{\"ok\":true}"))
            api.command(command)
        }
        server.enqueue(MockResponse().setBody("{\"ok\":true}"))
        api.command(ThreadLifecycleCommand.Rename("t1", "Title"))
        assertEquals(listOf(600_000, 600_000, 300_000, 300_000, 300_000, http.readTimeoutMillis), timeouts.map { it.first })
        assertEquals(listOf(600_000_000_000L, 600_000_000_000L, 300_000_000_000L, 300_000_000_000L, 300_000_000_000L, 0L), timeouts.map { it.second })
        assertEquals(6, server.requestCount)
    }
}
