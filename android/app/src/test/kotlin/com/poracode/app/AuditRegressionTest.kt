package com.poracode.app

import com.poracode.app.diagnostics.CrashDiagnosticsManager
import com.poracode.app.diagnostics.DiagnosticsEnabledStore
import com.poracode.app.model.GitStateSnapshot
import com.poracode.app.model.RemoteWebSocketServerMessage
import com.poracode.app.session.replay.GitSummaryIndexCache
import com.poracode.app.transport.RemoteApiClient
import com.poracode.app.transport.RemoteEventSocket
import com.poracode.app.transport.RemoteHttpClients
import com.poracode.app.transport.RemoteWebSocketClient
import com.poracode.app.transport.ws.WsClientState
import com.poracode.app.transport.ws.WsFrameRouter
import com.poracode.app.ui.changelog.ChangelogStore
import com.poracode.app.ui.projects.workspace.parseUnifiedDiffBundle
import com.poracode.app.ui.richchat.RichChatComposerDraftStore
import com.poracode.app.ui.richchat.RichMarkdownMemoCache
import com.poracode.app.ui.terminal.TerminalGenerationTextBuffer
import java.io.File
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class AuditRegressionTest {
    @get:Rule
    val temp = TemporaryFolder()

    @Test
    fun wsFrameRouterDoesNotAdvanceCursorWhenOnEventRejectsFrame() {
        val wsState = WsClientState()
        val gen = wsState.generationGate.generation
        wsState.cursor.noteAuthoritativeSnapshot(10)
        var acceptNext = false
        var deliveredCount = 0
        wsState.listenerRef.set(
            object : RemoteEventSocket.Listener {
                override fun onStateChanged(state: RemoteWebSocketClient.ConnectionState, detail: String?) = Unit
                override fun onMessage(message: RemoteWebSocketServerMessage) = Unit
                override fun onEvent(event: RemoteWebSocketServerMessage.Event): Boolean {
                    deliveredCount += 1
                    return acceptNext
                }
                override fun onResyncRequired(reason: String) = Unit
                override fun onSessionExpired(reason: String) = Unit
            },
        )
        val router = WsFrameRouter(wsState, onReady = {})
        val frame11 = """{"type":"event","seq":11,"event":"thread.updated","payload":{"id":"t1"}}"""

        router.handleText(frame11, gen)
        assertEquals(1, deliveredCount)
        assertEquals(10, wsState.cursor.appliedSeq)

        acceptNext = true
        router.handleText(frame11, gen)
        assertEquals(2, deliveredCount)
        assertEquals(11, wsState.cursor.appliedSeq)
    }

    @Test
    fun gitSummaryIndexCacheIsThreadSafeAcrossConcurrentSnapshots() {
        val cache = GitSummaryIndexCache()
        val snapshots = (1..8).map { rev ->
            GitStateSnapshot(
                revision = rev,
                targets = emptyMap(),
                projects = JsonObject(emptyMap()),
            )
        }
        val pool = Executors.newFixedThreadPool(4)
        try {
            val tasks = (0 until 64).map { idx ->
                Callable {
                    val snap = snapshots[idx % snapshots.size]
                    val targets = cache.indexFor(snap)
                    val urls = cache.remoteUrlsFor(snap)
                    assertNotNull(targets)
                    assertNotNull(urls)
                }
            }
            pool.invokeAll(tasks).forEach { it.get() }
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun sharedHttpAndWebSocketClientsReusePoolAndDisableWsReadTimeout() {
        val first = RemoteApiClient("https://example.invalid:8443", "tok-1")
        val second = RemoteApiClient("https://example.invalid:8443", "tok-2")
        assertSame(RemoteHttpClients.sharedBaseClient, first.baseOkHttpClient)
        assertSame(first.baseOkHttpClient, second.baseOkHttpClient)

        val wsClient = RemoteHttpClients.webSocketClientFrom(first.baseOkHttpClient)
        assertSame(RemoteHttpClients.sharedWebSocketClient, wsClient)
        assertEquals(0, wsClient.readTimeoutMillis)
        assertEquals(0, wsClient.callTimeoutMillis)
        assertSame(RemoteHttpClients.sharedBaseClient.connectionPool, wsClient.connectionPool)
        assertSame(RemoteHttpClients.sharedBaseClient.dispatcher, wsClient.dispatcher)
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun composerDraftKeysEmitOnlyOnPresenceTransitionsAndClearByConnection() = runTest {
        val store = RichChatComposerDraftStore()
        val emissions = mutableListOf<Set<String>>()
        val collector = backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) {
            store.draftKeys.toList(emissions)
        }

        store.set("connA:t1", "h")
        store.set("connA:t1", "he")
        store.set("connA:t1", "hello")
        store.set("connB:t2", "world")
        store.clearConnection("connA")
        store.clearAll()

        collector.cancel()
        assertEquals(
            listOf(
                emptySet(),
                setOf("connA:t1"),
                setOf("connA:t1", "connB:t2"),
                setOf("connB:t2"),
                emptySet(),
            ),
            emissions,
        )
    }

    @Test
    fun crashDiagnosticsDefersDiskInitWhenRequested() {
        val dir = temp.newFolder("deferred-diag")
        val enabledStore = object : DiagnosticsEnabledStore {
            override fun isEnabled(): Boolean = true
            override fun setEnabled(enabled: Boolean) = Unit
        }
        val writer = CrashDiagnosticsManager(dir, enabledStore, buildEnabled = true)
        val report = writer.fromThrowable(IllegalArgumentException("boom"))
        writer.record(report)

        val deferred = CrashDiagnosticsManager(
            directory = dir,
            enabledStore = enabledStore,
            buildEnabled = true,
            deferDiskInit = true,
        )
        assertTrue(deferred.reports.value.isEmpty())
        deferred.reload()
        assertEquals(1, deferred.reports.value.size)
        assertEquals(report.id, deferred.reports.value.first().id)
    }

    @Test
    fun changelogStoreDefersCacheLoadUntilRequested() = runTest {
        val cacheFile = File(temp.newFolder("changelog"), ChangelogStore.CACHE_FILE_NAME)
        val feedJson =
            """{"releases":[{"version":"1.0.0","date":"2026-01-01","title":"Init","summary":"Summary","changes":[{"kind":"added","text":"Init"}]}]}"""
        val writer = ChangelogStore(
            cacheFile = cacheFile,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler),
            fetcher = { feedJson },
        )
        writer.refresh()

        val store = ChangelogStore(
            cacheFile = cacheFile,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler),
            deferCacheLoad = true,
            fetcher = { error("offline") },
        )
        assertNull(store.state.value.document)
        store.loadCacheIfNeeded()
        assertEquals("1.0.0", store.state.value.document?.newestFirst?.firstOrNull()?.version)
    }

    @Test
    fun terminalGenerationTextBufferIsThreadSafeAcrossConcurrentUpdates() {
        val buffer = TerminalGenerationTextBuffer()
        val pool = Executors.newFixedThreadPool(4)
        try {
            val tasks = (1..48).map { idx ->
                Callable {
                    val text = (1..idx).joinToString("\n") { "line-$it" }
                    val doc = buffer.update(text, 0L, emptyList(), emptyList(), "reconnected")
                    assertTrue(doc.lines.isNotEmpty())
                }
            }
            pool.invokeAll(tasks).forEach { it.get() }
            val finalDoc = buffer.update("alpha\nbeta", 0L, emptyList(), emptyList(), "reconnected")
            assertEquals(listOf("alpha", "beta"), finalDoc.lines)
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun unifiedDiffBundleAndMarkdownCacheUpdateAndClearCleanly() {
        val diffA = "@@ -1,1 +1,1 @@\n-old\n+new\n"
        val diffB = "@@ -1,1 +1,1 @@\n-foo\n+bar\n"
        assertEquals(parseUnifiedDiffBundle(diffA).first.lines.size, parseUnifiedDiffBundle(diffB).first.lines.size)
        assertTrue(parseUnifiedDiffBundle("").first.lines.all { it.text.isBlank() })

        val blocks = RichMarkdownMemoCache.parse("# Heading\n\nBody")
        assertTrue(blocks.isNotEmpty())
        RichMarkdownMemoCache.clear()
        assertEquals(blocks, RichMarkdownMemoCache.parse("# Heading\n\nBody"))
    }
}
