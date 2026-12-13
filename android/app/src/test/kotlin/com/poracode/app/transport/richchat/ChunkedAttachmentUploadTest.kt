package com.poracode.app.transport.richchat

import com.poracode.app.chat.RichAttachmentPolicy
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.ConnectionProfile
import com.poracode.app.model.HostRecord
import com.poracode.app.model.RemoteClientException
import com.poracode.app.model.RemoteEnvironmentDescriptor
import com.poracode.app.protocol.GeneratedRemoteV3RichChatContract
import com.poracode.app.protocol.ProtocolConstants
import com.poracode.app.session.AppSession
import com.poracode.app.session.HostUiCatalog
import com.poracode.app.session.richchat.SelectedRichChatHostLeaseSource
import com.poracode.app.transport.ClientCapabilityDeclaration
import com.poracode.app.transport.ForegroundNetworkGate
import com.poracode.app.transport.RemoteApiClient
import com.poracode.app.transport.RemoteV3TransportAdapters
import com.poracode.app.transport.RemoteWebSocketClient
import com.poracode.app.ui.richchat.ChunkedAttachmentTransferException
import com.poracode.app.ui.richchat.ChunkedAttachmentTransport
import com.poracode.app.ui.richchat.uploadStreamedAttachment
import java.io.ByteArrayInputStream
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChunkedAttachmentUploadTest {
    @Test
    fun decodesChunkedCapabilityThroughTheGeneratedEnvironment() {
        val advertisedEnvironment = RemoteV3TransportAdapters.environment(
            environmentJson(
                """"chunkedAttachmentUpload":{"versions":[1],"maxBytes":$TWO_GIB,"chunkBytes":$FOUR_MIB}""",
            ),
            legacy = false,
        )
        assertEquals(listOf(1), advertisedEnvironment.capabilities?.browserForward?.versions)
        val advertised = advertisedEnvironment.capabilities?.chunkedAttachmentUpload

        assertEquals(listOf(1), advertised?.versions)
        assertEquals(TWO_GIB, advertised?.maxBytes)
        assertEquals(FOUR_MIB, advertised?.chunkBytes)
        assertTrue(advertised?.supportsV1() == true)

        val declarations = ClientCapabilityDeclaration()
        declarations.observe(descriptor(advertised))
        assertEquals(advertised, declarations.chunkedAttachmentUpload)

        val v2Only = RemoteV3TransportAdapters.environment(
            environmentJson(
                """"chunkedAttachmentUpload":{"versions":[2],"maxBytes":$TWO_GIB,"chunkBytes":$FOUR_MIB,"maxParallelChunks":4}""",
            ),
            legacy = false,
        ).capabilities?.chunkedAttachmentUpload
        assertTrue(v2Only?.isSupported() == true)
        declarations.observe(descriptor(v2Only))
        assertEquals(v2Only, declarations.chunkedAttachmentUpload)

        val future = RemoteV3TransportAdapters.environment(
            environmentJson(
                """"chunkedAttachmentUpload":{"versions":[3],"maxBytes":$TWO_GIB,"chunkBytes":$FOUR_MIB}""",
            ),
            legacy = false,
        ).capabilities?.chunkedAttachmentUpload
        assertFalse(future?.isSupported() == true)
        declarations.observe(descriptor(future))
        assertNull(declarations.chunkedAttachmentUpload)

        val older = RemoteV3TransportAdapters.environment(environmentJson(null), legacy = false)
        assertNull(older.capabilities?.chunkedAttachmentUpload)
        // A bad capability object fails the generated environment codec the same
        // way a malformed sibling capability does: the whole descriptor is rejected.
        val malformed = runCatching {
            RemoteV3TransportAdapters.environment(
                environmentJson(""""chunkedAttachmentUpload":{"versions":"nope"}"""),
                legacy = false,
            )
        }.exceptionOrNull()
        val sibling = runCatching {
            RemoteV3TransportAdapters.environment(
                environmentJson(null).replace(
                    """"browserForward": {"versions":[1]}""",
                    """"browserForward": {"versions":"nope"}""",
                ),
                legacy = false,
            )
        }.exceptionOrNull()
        assertTrue(malformed is RemoteClientException)
        assertTrue(sibling is RemoteClientException)
        assertEquals("invalid_response", (malformed as RemoteClientException).code)
        assertEquals((sibling as RemoteClientException).code, (malformed as RemoteClientException).code)
    }

    @Test
    fun limitStaysAtTwentyMiBWithoutVersionOneAndFollowsMaxBytesWhenSupported() {
        val capable = capability(versions = listOf(1))
        val v2Only = capability(versions = listOf(2))
        val future = capability(versions = listOf(3))
        val overLegacy = MAX_ATTACHMENT_BYTES + 1

        assertEquals(RichAttachmentPolicy.MAX_BODY_BYTES, MAX_ATTACHMENT_BYTES)
        assertEquals(MAX_ATTACHMENT_BYTES, attachmentUploadLimit(null))
        assertEquals(MAX_ATTACHMENT_BYTES, attachmentUploadLimit(future))
        assertEquals(MAX_ATTACHMENT_BYTES, RichAttachmentPolicy.limitFor(null))
        assertEquals(MAX_ATTACHMENT_BYTES, RichAttachmentPolicy.limitFor(future))
        assertEquals(TWO_GIB, attachmentUploadLimit(capable))
        assertEquals(TWO_GIB, RichAttachmentPolicy.limitFor(capable))
        assertEquals(TWO_GIB, attachmentUploadLimit(v2Only))
        assertEquals(TWO_GIB, RichAttachmentPolicy.limitFor(v2Only))
        assertTrue(RichAttachmentPolicy.acceptsChunkedUpload("a.bin", overLegacy, v2Only))

        val legacy = RichAttachmentPolicy.evaluate("a.bin", overLegacy)
        assertFalse(legacy.accepted)
        assertEquals("attachment_too_large", legacy.error?.wireCode)
        assertTrue(
            RichAttachmentPolicy.evaluate("a.bin", overLegacy, attachmentUploadLimit(capable)).accepted,
        )
        assertFalse(RichAttachmentPolicy.acceptsChunkedUpload("a.bin", MAX_ATTACHMENT_BYTES, capable))
        assertTrue(RichAttachmentPolicy.acceptsChunkedUpload("a.bin", overLegacy, capable))
        assertFalse(RichAttachmentPolicy.acceptsChunkedUpload("a.bin", overLegacy, null))
        assertFalse(RichAttachmentPolicy.acceptsChunkedUpload("a.bin", TWO_GIB + 1, capable))
        assertTrue(
            runCatching { AttachmentUploadBody.streaming(overLegacy) {} }
                .exceptionOrNull() is RichChatInvalidRequestException,
        )
    }

    @Test
    fun advertisedCapabilityRidesTheHostLease() {
        val id = ClientConnectionId("50000000-0000-4000-8000-000000000005")
        val profile = ConnectionProfile(
            desktopId = "desktop",
            label = "Host",
            httpBaseUrl = "https://host.test",
            wsBaseUrl = "wss://host.test",
            appVersion = "1",
            pairedAtEpochMs = 10,
        )
        val source = SelectedRichChatHostLeaseSource(
            AppSession.UiState(
                profile = profile,
                phase = AppSession.Phase.Ready,
                socketState = RemoteWebSocketClient.ConnectionState.Online,
                hostCatalog = HostUiCatalog(
                    hosts = listOf(HostRecord(id, profile)),
                    selectedConnectionId = id,
                    lru = listOf(id),
                ),
            ),
        )
        assertNull(source.state.value?.chunkedAttachmentUpload)

        val capable = capability(versions = listOf(1))
        source.update(
            AppSession.UiState(
                profile = profile,
                phase = AppSession.Phase.Ready,
                socketState = RemoteWebSocketClient.ConnectionState.Online,
                liveChunkedAttachmentUpload = capable,
                hostCatalog = HostUiCatalog(
                    hosts = listOf(HostRecord(id, profile)),
                    selectedConnectionId = id,
                    lru = listOf(id),
                ),
            ),
        )
        assertEquals(capable, source.state.value?.chunkedAttachmentUpload)
    }

    @Test
    fun chunkRequestCarriesOffsetPathAndWriterProtocolHeader() = runBlocking {
        val server = MockWebServer()
        server.enqueue(MockResponse().setBody("""{"uploadId":"up 1","chunkBytes":4}"""))
        server.enqueue(MockResponse().setBody("""{"received":4}"""))
        server.enqueue(MockResponse().setBody("""{"received":8}"""))
        server.enqueue(
            MockResponse().setBody("""{"received":10,"path":"/tmp/big.bin"}"""),
        )
        server.start()
        try {
            val http = RemoteApiClient(
                endpoint = server.url("/base").toString(),
                accessToken = "access-secret",
                client = OkHttpClient(),
                networkGate = ForegroundNetworkGate(),
            )
            val transport = GeneratedRichChatRemoteTransport(http, RichChatRemoteBodyExecutor(http))
            val payload = byteArrayOf(0, 1, 2, 3, 4, 5, 6, 7, 8, 9)
            val route = GeneratedRemoteV3RichChatContract.chunkedAttachmentChunk("up 1", 4)
            assertEquals("up 1", route.pathValues.getValue("uploadId"))
            assertEquals(listOf("offset" to "4"), route.query)

            val path = uploadStreamedAttachment(
                threadId = "thread rich",
                name = "big.bin",
                size = payload.size.toLong(),
                input = ByteArrayInputStream(payload),
                transport = object : ChunkedAttachmentTransport {
                    override suspend fun create(threadId: String, name: String, size: Long) =
                        transport.createChunkedAttachmentUpload(threadId, name, size)

                    override suspend fun sendChunk(
                        uploadId: String,
                        offset: Long,
                        payload: ByteArray,
                        length: Int,
                    ) = transport.uploadAttachmentChunk(
                        uploadId,
                        offset,
                        AttachmentUploadBody.streaming(length.toLong()) { it.write(payload, 0, length) },
                    )

                    override suspend fun cancel(uploadId: String) {
                        transport.cancelChunkedAttachmentUpload(uploadId)
                    }
                },
            )

            assertEquals("/tmp/big.bin", path)
            val requests = List(4) { server.takeRequest() }
            val create = requests[0]
            assertEquals("POST", create.method)
            assertEquals("/base/api/files/attachment-uploads", create.requestUrl!!.encodedPath)
            assertEquals(
                ProtocolConstants.REMOTE_PROTOCOL_VERSION.toString(),
                create.getHeader(ProtocolConstants.PROTOCOL_VERSION_HEADER),
            )
            assertEquals("Bearer access-secret", create.getHeader("Authorization"))
            val createBody = Json.parseToJsonElement(create.body.readUtf8()).jsonObject
            assertEquals("thread rich", createBody.getValue("threadId").jsonPrimitive.content)
            assertEquals("big.bin", createBody.getValue("name").jsonPrimitive.content)
            assertEquals(10L, createBody.getValue("size").jsonPrimitive.long)

            val offsets = listOf(0L, 4L, 8L)
            val lengths = listOf(4, 4, 2)
            requests.drop(1).forEachIndexed { index, request ->
                assertEquals("POST", request.method)
                assertEquals(
                    "/base/api/files/attachment-uploads/up%201/chunk",
                    request.requestUrl!!.encodedPath,
                )
                assertEquals(offsets[index].toString(), request.requestUrl!!.queryParameter("offset"))
                assertEquals(
                    ProtocolConstants.REMOTE_PROTOCOL_VERSION.toString(),
                    request.getHeader(ProtocolConstants.PROTOCOL_VERSION_HEADER),
                )
                assertEquals("Bearer access-secret", request.getHeader("Authorization"))
                assertEquals("application/octet-stream", request.getHeader("Content-Type"))
                assertArrayEquals(payload.copyOfRange(offsets[index].toInt(), offsets[index].toInt() + lengths[index]), request.body.readByteArray())
            }
            assertEquals(4, server.requestCount)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun chunkFailureCancelsTheUpload() = runBlocking {
        val fake = FakeChunkTransport(failAt = 1)
        val error = runCatching {
            uploadStreamedAttachment(
                threadId = "thread",
                name = "big.bin",
                size = 10,
                input = ByteArrayInputStream(ByteArray(10)),
                transport = fake,
            )
        }.exceptionOrNull()
        assertTrue(error is IllegalStateException)
        assertEquals(listOf(0L), fake.offsets)
        assertEquals(listOf("up-1"), fake.cancels)

        val server = MockWebServer()
        server.enqueue(MockResponse().setBody("""{"uploadId":"up-1","chunkBytes":4}"""))
        server.enqueue(MockResponse().setBody("""{"received":4}"""))
        server.enqueue(
            MockResponse().setResponseCode(409).setBody(
                """{"error":{"code":"attachment_upload_offset_mismatch","message":"secret"}}""",
            ),
        )
        server.enqueue(MockResponse().setBody("""{"ok":true}"""))
        server.start()
        try {
            val http = RemoteApiClient(
                endpoint = server.url("/base").toString(),
                accessToken = "access-secret",
                client = OkHttpClient(),
                networkGate = ForegroundNetworkGate(),
            )
            val transport = GeneratedRichChatRemoteTransport(http, RichChatRemoteBodyExecutor(http))
            val failed = runCatching {
                uploadStreamedAttachment(
                    threadId = "thread",
                    name = "big.bin",
                    size = 10,
                    input = ByteArrayInputStream(ByteArray(10)),
                    transport = object : ChunkedAttachmentTransport {
                        override suspend fun create(threadId: String, name: String, size: Long) =
                            transport.createChunkedAttachmentUpload(threadId, name, size)

                        override suspend fun sendChunk(
                            uploadId: String,
                            offset: Long,
                            payload: ByteArray,
                            length: Int,
                        ) = transport.uploadAttachmentChunk(
                            uploadId,
                            offset,
                            AttachmentUploadBody.bytes(payload.copyOf(length)),
                        )

                        override suspend fun cancel(uploadId: String) {
                            transport.cancelChunkedAttachmentUpload(uploadId)
                        }
                    },
                )
            }.exceptionOrNull()
            assertTrue(failed is RichChatRemoteRejectedException)
            assertEquals(409, (failed as RichChatRemoteRejectedException).status)
            assertFalse(failed.message.orEmpty().contains("secret"))
            repeat(3) { server.takeRequest() }
            val cancel = server.takeRequest()
            assertEquals("/base/api/files/attachment-uploads/up-1/cancel", cancel.requestUrl!!.encodedPath)
            assertEquals("POST", cancel.method)
            assertEquals(
                ProtocolConstants.REMOTE_PROTOCOL_VERSION.toString(),
                cancel.getHeader(ProtocolConstants.PROTOCOL_VERSION_HEADER),
            )
            assertEquals(4, server.requestCount)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun coroutineCancellationStillSendsCancel() = runBlocking {
        val started = CompletableDeferred<Unit>()
        val cancels = mutableListOf<String>()
        val transport = object : ChunkedAttachmentTransport {
            override suspend fun create(threadId: String, name: String, size: Long) =
                ChunkedAttachmentUploadCreated("up-1", 4)

            override suspend fun sendChunk(
                uploadId: String,
                offset: Long,
                payload: ByteArray,
                length: Int,
            ): ChunkedAttachmentChunkResult {
                started.complete(Unit)
                awaitCancellation()
            }

            override suspend fun cancel(uploadId: String) {
                yield()
                cancels += uploadId
            }
        }
        val job = launch {
            uploadStreamedAttachment(
                threadId = "thread",
                name = "big.bin",
                size = 10,
                input = ByteArrayInputStream(ByteArray(10)),
                transport = transport,
            )
        }
        withTimeout<Unit>(5_000) {
            started.await()
            job.cancelAndJoin()
        }
        assertEquals(listOf("up-1"), cancels)
    }

    @Test
    fun receivedMismatchThrowsAndCancels() = runBlocking {
        val short = receiptTransport { offset, _ ->
            ChunkedAttachmentChunkResult(received = offset, path = null)
        }
        val mismatch = runCatching {
            uploadStreamedAttachment(
                threadId = "thread",
                name = "big.bin",
                size = 10,
                input = ByteArrayInputStream(ByteArray(10)),
                transport = short,
            )
        }.exceptionOrNull()
        assertTrue(mismatch is ChunkedAttachmentTransferException)
        assertEquals(listOf("up-1"), short.cancels)

        val earlyPath = receiptTransport { offset, length ->
            ChunkedAttachmentChunkResult(received = offset + length, path = "/tmp/early")
        }
        val early = runCatching {
            uploadStreamedAttachment(
                threadId = "thread",
                name = "big.bin",
                size = 10,
                input = ByteArrayInputStream(ByteArray(10)),
                transport = earlyPath,
            )
        }.exceptionOrNull()
        assertTrue(early is ChunkedAttachmentTransferException)
        assertEquals(listOf("up-1"), earlyPath.cancels)
    }

    private fun receiptTransport(
        receipt: (offset: Long, length: Int) -> ChunkedAttachmentChunkResult,
    ) = object : ChunkedAttachmentTransport {
        val cancels = mutableListOf<String>()

        override suspend fun create(threadId: String, name: String, size: Long) =
            ChunkedAttachmentUploadCreated("up-1", 4)

        override suspend fun sendChunk(
            uploadId: String,
            offset: Long,
            payload: ByteArray,
            length: Int,
        ) = receipt(offset, length)

        override suspend fun cancel(uploadId: String) {
            cancels += uploadId
        }
    }

    private class FakeChunkTransport(private val failAt: Int) : ChunkedAttachmentTransport {
        val offsets = mutableListOf<Long>()
        val cancels = mutableListOf<String>()

        override suspend fun create(threadId: String, name: String, size: Long) =
            ChunkedAttachmentUploadCreated("up-1", 4)

        override suspend fun sendChunk(
            uploadId: String,
            offset: Long,
            payload: ByteArray,
            length: Int,
        ): ChunkedAttachmentChunkResult {
            if (offsets.size == failAt) throw IllegalStateException("boom")
            offsets += offset
            val received = offset + length
            return ChunkedAttachmentChunkResult(
                received,
                path = if (received == 10L) "/tmp/done" else null,
            )
        }

        override suspend fun cancel(uploadId: String) {
            cancels += uploadId
        }
    }

    private fun capability(versions: List<Int>) = RemoteEnvironmentDescriptor.ChunkedAttachmentUpload(
        versions = versions,
        maxBytes = TWO_GIB,
        chunkBytes = FOUR_MIB,
    )

    private fun descriptor(
        chunked: RemoteEnvironmentDescriptor.ChunkedAttachmentUpload?,
    ) = RemoteEnvironmentDescriptor(
        protocolVersion = ProtocolConstants.REMOTE_PROTOCOL_VERSION,
        desktopId = "desktop",
        label = "Host",
        appVersion = "1",
        auth = RemoteEnvironmentDescriptor.Auth(policy = "remote-reachable"),
        endpoints = RemoteEnvironmentDescriptor.Endpoints(
            httpBaseUrl = "https://host.test/",
            wsBaseUrl = "wss://host.test/",
        ),
        capabilities = chunked?.let {
            RemoteEnvironmentDescriptor.Capabilities(chunkedAttachmentUpload = it)
        },
    )

    private fun environmentJson(chunkedMember: String?): String {
        val extra = chunkedMember?.let { ",$it" }.orEmpty()
        return """
            {
              "protocolVersion": ${ProtocolConstants.REMOTE_PROTOCOL_VERSION},
              "hostMode": "desktop",
              "desktopId": "desktop-fixture-001",
              "label": "Fixture Mac",
              "appVersion": "3.0.0-fixture",
              "platform": "darwin",
              "auth": {
                "policy": "remote-reachable",
                "bootstrapMethods": ["one-time-token"],
                "sessionMethods": ["bearer-access-token"],
                "scopes": ["session:read"]
              },
              "endpoints": {
                "httpBaseUrl": "https://poracode-host.example.test/",
                "wsBaseUrl": "wss://poracode-host.example.test/"
              },
              "capabilities": {
                "browserForward": {"versions":[1]}
                $extra
              }
            }
        """.trimIndent()
    }

    private companion object {
        const val TWO_GIB = 2L * 1024L * 1024L * 1024L
        const val FOUR_MIB = 4 * 1024 * 1024
    }
}
