package com.poracode.app.transport.richchat

import com.poracode.app.model.RemoteEnvironmentDescriptor
import com.poracode.app.model.RemoteJson
import com.poracode.app.session.richchat.RichChatOperationFailure
import com.poracode.app.session.richchat.RichChatOperationResult
import com.poracode.app.ui.richchat.ChunkSource
import com.poracode.app.ui.richchat.ChunkedAttachmentBusyException
import com.poracode.app.ui.richchat.ChunkedAttachmentTransferException
import com.poracode.app.ui.richchat.ChunkedAttachmentTransport
import com.poracode.app.ui.richchat.FileChannelChunkSource
import com.poracode.app.ui.richchat.MAX_BUSY_RETRIES
import com.poracode.app.ui.richchat.unwrapChunk
import com.poracode.app.ui.richchat.uploadChunkedAttachmentParallel
import java.io.File
import java.io.RandomAccessFile
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChunkedAttachmentParallelUploadTest {
    @Test
    fun capabilityDecodesMaxParallelChunksAndClampsParallelism() {
        fun decode(json: String) = RemoteJson.decodeFromString(
            RemoteEnvironmentDescriptor.ChunkedAttachmentUpload.serializer(),
            json,
        )

        val v2 = decode("""{"versions":[1,2],"maxBytes":100,"chunkBytes":4,"maxParallelChunks":3}""")
        assertEquals(3, v2.maxParallelChunks)
        assertTrue(v2.supportsV1())
        assertTrue(v2.supportsV2())
        assertEquals(3, v2.uploadParallelism())

        assertEquals(
            4,
            decode("""{"versions":[1,2],"maxBytes":100,"chunkBytes":4,"maxParallelChunks":16}""")
                .uploadParallelism(),
        )
        // Absent, zero, or negative slots mean one request at a time.
        val absent = decode("""{"versions":[1,2],"maxBytes":100,"chunkBytes":4}""")
        assertNull(absent.maxParallelChunks)
        assertEquals(1, absent.uploadParallelism())
        assertEquals(
            1,
            decode("""{"versions":[1,2],"maxBytes":100,"chunkBytes":4,"maxParallelChunks":0}""")
                .uploadParallelism(),
        )
        // A version-1 host ignores maxParallelChunks.
        val v1 = decode("""{"versions":[1],"maxBytes":100,"chunkBytes":4,"maxParallelChunks":4}""")
        assertFalse(v1.supportsV2())
        assertEquals(1, v1.uploadParallelism())
    }

    @Test
    fun parallelUploadSendsEveryChunkWithBoundedConcurrency() = runBlocking {
        val payload = ByteArray(22) { it.toByte() }
        val fake = ParallelFake(size = payload.size.toLong(), chunkBytes = 4, awaitConcurrency = 3)
        val path = withTimeout(5_000) {
            uploadChunkedAttachmentParallel(
                threadId = "thread",
                name = "big.bin",
                size = payload.size.toLong(),
                source = ArraySource(payload),
                transport = fake,
                parallelism = 3,
                busyBackoffMs = { 0L },
            )
        }

        assertEquals("/tmp/done", path)
        assertEquals((0L until 22L step 4).toList(), fake.received.keys.sorted())
        fake.received.forEach { (offset, bytes) ->
            assertArrayEquals(payload.copyOfRange(offset.toInt(), minOf(22, offset.toInt() + 4)), bytes)
        }
        // Every chunk is issued once with bounded concurrency.
        assertEquals(6, fake.issueOrder.size)
        assertEquals(fake.received.keys.sorted(), fake.issueOrder.sorted())
        assertEquals(3, fake.peak.get())
        assertTrue(fake.cancels.isEmpty())
    }

    @Test
    fun parallelismNeverExceedsTheChunkCount() = runBlocking {
        val payload = ByteArray(6) { it.toByte() }
        val fake = ParallelFake(size = 6, chunkBytes = 4, awaitConcurrency = 2)
        uploadChunkedAttachmentParallel(
            "thread", "a.bin", 6, ArraySource(payload), fake, parallelism = 4, busyBackoffMs = { 0L },
        )
        assertEquals(listOf(0L, 4L), fake.received.keys.sorted())
        assertEquals(2, fake.peak.get())
    }

    @Test
    fun busyChunksAreRetriedWithBackoffAndThenSucceed() = runBlocking {
        val payload = ByteArray(10) { it.toByte() }
        val fake = ParallelFake(size = 10, chunkBytes = 4, busyUntil = mapOf(4L to 2))
        val delays = mutableListOf<Int>()
        val path = uploadChunkedAttachmentParallel(
            "thread", "a.bin", 10, ArraySource(payload), fake, parallelism = 2,
            busyBackoffMs = { attempt -> delays += attempt; 0L },
        )
        assertEquals("/tmp/done", path)
        assertEquals(listOf(1, 2), delays)
        assertEquals(3, fake.attempts.getValue(4L))
        assertTrue(fake.cancels.isEmpty())
    }

    @Test
    fun persistentBusyGivesUpAndCancels() = runBlocking {
        val fake = ParallelFake(size = 8, chunkBytes = 4, busyUntil = mapOf(0L to Int.MAX_VALUE))
        val error = runCatching {
            uploadChunkedAttachmentParallel(
                "thread", "a.bin", 8, ArraySource(ByteArray(8)), fake, parallelism = 1,
                busyBackoffMs = { 0L },
            )
        }.exceptionOrNull()
        assertTrue(error is ChunkedAttachmentBusyException)
        assertEquals(MAX_BUSY_RETRIES + 1, fake.attempts.getValue(0L))
        assertEquals(listOf("up-1"), fake.cancels)
    }

    @Test
    fun firstFailureCancelsSiblingsCancelsUploadOnceAndRethrows() = runBlocking {
        val fake = ParallelFake(size = 16, chunkBytes = 4, failAt = 4L, holdOthers = true)
        val error = runCatching {
            withTimeout(5_000) {
                uploadChunkedAttachmentParallel(
                    "thread", "a.bin", 16, ArraySource(ByteArray(16)), fake, parallelism = 3,
                    busyBackoffMs = { 0L },
                )
            }
        }.exceptionOrNull()
        assertTrue("was $error", error is IllegalStateException)
        assertEquals("boom", error?.message)
        assertEquals(listOf("up-1"), fake.cancels)
        // The held siblings were cancelled; no chunk past the issued window went out.
        assertTrue(fake.issueOrder.size <= 3)
    }

    @Test
    fun invalidReceiptsAndMissingPathFailAndCancel() = runBlocking {
        suspend fun failure(
            size: Long,
            receipt: (offset: Long, length: Int) -> ChunkedAttachmentChunkResult,
        ): Pair<Throwable?, List<String>> {
            val cancels = mutableListOf<String>()
            val transport = object : ChunkedAttachmentTransport {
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
            val error = runCatching {
                uploadChunkedAttachmentParallel(
                    "thread", "a.bin", size, ArraySource(ByteArray(size.toInt())), transport, 2,
                    busyBackoffMs = { 0L },
                )
            }.exceptionOrNull()
            return error to cancels
        }

        // received beyond the declared size
        val over = failure(8) { _, _ -> ChunkedAttachmentChunkResult(9, null) }
        assertTrue(over.first is ChunkedAttachmentTransferException)
        assertEquals(listOf("up-1"), over.second)
        // path before the last byte
        val early = failure(8) { _, length -> ChunkedAttachmentChunkResult(length.toLong(), "/tmp/x") }
        assertTrue(early.first is ChunkedAttachmentTransferException)
        assertEquals(listOf("up-1"), early.second)
        // every chunk acknowledged, none carried a path
        val noPath = failure(8) { _, _ -> ChunkedAttachmentChunkResult(8, null) }
        assertTrue(noPath.first is ChunkedAttachmentTransferException)
        assertEquals(listOf("up-1"), noPath.second)
    }

    @Test
    fun shortSourceReadFails() = runBlocking {
        val fake = ParallelFake(size = 8, chunkBytes = 4)
        val error = runCatching {
            uploadChunkedAttachmentParallel(
                "thread", "a.bin", 8, ArraySource(ByteArray(5)), fake, parallelism = 2,
                busyBackoffMs = { 0L },
            )
        }.exceptionOrNull()
        assertTrue(error is ChunkedAttachmentTransferException)
        assertEquals(listOf("up-1"), fake.cancels)
    }

    @Test
    fun http429MapsToBusyAndOtherFailuresDoNot() {
        val busy = RichChatOperationResult.Failed(
            RichChatOperationFailure.Remote(statusCode = 429, code = "remote_error", requestMayHaveCommitted = false),
        )
        assertTrue(runCatching { busy.unwrapChunk() }.exceptionOrNull() is ChunkedAttachmentBusyException)
        val conflict = RichChatOperationResult.Failed(
            RichChatOperationFailure.Remote(statusCode = 409, code = "remote_error", requestMayHaveCommitted = false),
        )
        assertTrue(runCatching { conflict.unwrapChunk() }.exceptionOrNull() is ChunkedAttachmentTransferException)
        assertEquals(7, RichChatOperationResult.Success(7).unwrapChunk())
    }

    @Test
    fun fileChannelSourceReadsPositionallyAndConcurrently() = runBlocking {
        val payload = ByteArray(1_000) { (it % 251).toByte() }
        val file = File.createTempFile("chunk-source", ".bin").apply {
            deleteOnExit()
            writeBytes(payload)
        }
        val source = FileChannelChunkSource.openOrNull(RandomAccessFile(file, "r").channel)!!
        try {
            val reads = listOf(900L, 0L, 450L, 990L).map { offset ->
                async(kotlinx.coroutines.Dispatchers.IO) {
                    val length = minOf(100, 1_000 - offset.toInt())
                    val buffer = ByteArray(100)
                    val count = source.readAt(offset, buffer, length)
                    Triple(offset, count, buffer.copyOf(count))
                }
            }.awaitAll()
            reads.forEach { (offset, count, bytes) ->
                assertEquals(minOf(100, 1_000 - offset.toInt()), count)
                assertArrayEquals(payload.copyOfRange(offset.toInt(), offset.toInt() + count), bytes)
            }
            assertEquals(0, source.readAt(1_000, ByteArray(4), 4))
        } finally {
            source.close()
        }
    }

    @Test
    fun readExactlySpillsWhenStreamExceedsDeclaredSizeWithinLimit() {
        val payload = ByteArray(10) { (it + 1).toByte() }
        // Provider under-reported size (4) while stream holds 10 bytes (<= maxBytes 16).
        val spilled = com.poracode.app.ui.richchat.readExactly(
            java.io.ByteArrayInputStream(payload),
            declared = 4,
            maxBytes = 16L,
        )
        assertArrayEquals(payload, spilled)
        // Exact match takes fast path.
        val exact = com.poracode.app.ui.richchat.readExactly(
            java.io.ByteArrayInputStream(payload),
            declared = 10,
            maxBytes = 16L,
        )
        assertArrayEquals(payload, exact)
        // Stream exceeding maxBytes still returns null.
        val overLimit = com.poracode.app.ui.richchat.readExactly(
            java.io.ByteArrayInputStream(payload),
            declared = 4,
            maxBytes = 8L,
        )
        assertEquals(null, overLimit)
    }

    private class ArraySource(private val bytes: ByteArray) : ChunkSource {
        override fun readAt(offset: Long, buffer: ByteArray, length: Int): Int {
            if (offset >= bytes.size) return 0
            val count = minOf(length, bytes.size - offset.toInt())
            System.arraycopy(bytes, offset.toInt(), buffer, 0, count)
            return count
        }

        override fun close() = Unit
    }

    /**
     * Host stand-in: tracks the in-flight peak, answers `received` as the total of
     * completed chunks, and returns `path` only on the response that completes the last one.
     */
    private class ParallelFake(
        private val size: Long,
        private val chunkBytes: Int,
        private val busyUntil: Map<Long, Int> = emptyMap(),
        private val failAt: Long? = null,
        private val holdOthers: Boolean = false,
        private val awaitConcurrency: Int = 0,
    ) : ChunkedAttachmentTransport {
        val received = java.util.concurrent.ConcurrentHashMap<Long, ByteArray>()
        val attempts = java.util.concurrent.ConcurrentHashMap<Long, Int>()
        val issueOrder = java.util.Collections.synchronizedList(mutableListOf<Long>())
        val cancels = java.util.Collections.synchronizedList(mutableListOf<String>())
        val peak = AtomicInteger(0)
        private val inFlight = AtomicInteger(0)
        private val gate = Mutex()
        private val release = CompletableDeferred<Unit>()
        private val reached = CompletableDeferred<Unit>()
        private var completed = 0L

        override suspend fun create(threadId: String, name: String, size: Long) =
            ChunkedAttachmentUploadCreated("up-1", chunkBytes)

        override suspend fun sendChunk(
            uploadId: String,
            offset: Long,
            payload: ByteArray,
            length: Int,
        ): ChunkedAttachmentChunkResult {
            val attempt = attempts.merge(offset, 1) { a, b -> a + b }!!
            if (attempt == 1) issueOrder += offset
            val now = inFlight.incrementAndGet()
            peak.updateAndGet { maxOf(it, now) }
            try {
                if (failAt == offset) throw IllegalStateException("boom")
                if (awaitConcurrency > 0) {
                    if (now >= awaitConcurrency) reached.complete(Unit)
                    reached.await()
                }
                if (holdOthers) release.await()
                if (attempt <= (busyUntil[offset] ?: 0)) throw ChunkedAttachmentBusyException()
                // Yield so parallel workers genuinely overlap.
                kotlinx.coroutines.yield()
                val copy = payload.copyOf(length)
                return gate.withLock {
                    received[offset] = copy
                    completed += length
                    ChunkedAttachmentChunkResult(
                        completed,
                        path = if (completed == size) "/tmp/done" else null,
                    )
                }
            } finally {
                inFlight.decrementAndGet()
            }
        }

        override suspend fun cancel(uploadId: String) {
            cancels += uploadId
        }
    }
}
