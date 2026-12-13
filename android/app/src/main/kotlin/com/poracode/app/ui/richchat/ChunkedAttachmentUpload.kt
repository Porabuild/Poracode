package com.poracode.app.ui.richchat

import com.poracode.app.transport.richchat.ChunkedAttachmentChunkResult
import com.poracode.app.transport.richchat.ChunkedAttachmentUploadCreated
import com.poracode.app.transport.richchat.MAX_ATTACHMENT_BYTES
import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal interface ChunkedAttachmentTransport {
    suspend fun create(threadId: String, name: String, size: Long): ChunkedAttachmentUploadCreated
    suspend fun sendChunk(
        uploadId: String,
        offset: Long,
        payload: ByteArray,
        length: Int,
    ): ChunkedAttachmentChunkResult
    suspend fun cancel(uploadId: String)
}

internal class ChunkedAttachmentTransferException : Exception("Chunked attachment upload failed.")

/** The host's definite `attachment_upload_busy` (HTTP 429): the chunk was not stored; retry it. */
internal class ChunkedAttachmentBusyException : Exception("Chunked attachment upload is busy.")

/**
 * Random-access reader for a version-2 upload. [readAt] is blocking and must be
 * safe for concurrent calls at different offsets; callers run it on an IO dispatcher.
 */
internal interface ChunkSource : AutoCloseable {
    /** Fills [buffer] with up to [length] bytes at [offset]; fewer only at end of data. */
    fun readAt(offset: Long, buffer: ByteArray, length: Int): Int
}

/** Positional reads on a seekable file channel; never moves a shared cursor. */
internal class FileChannelChunkSource(
    private val channel: FileChannel,
    private val onClose: () -> Unit = {},
) : ChunkSource {
    override fun readAt(offset: Long, buffer: ByteArray, length: Int): Int {
        val target = ByteBuffer.wrap(buffer, 0, length)
        var position = offset
        while (target.hasRemaining()) {
            val count = channel.read(target, position)
            if (count < 0) break
            position += count
        }
        return target.position()
    }

    override fun close() {
        try {
            channel.close()
        } finally {
            onClose()
        }
    }

    companion object {
        /** Null when the channel cannot seek (pipes, some providers): use the sequential path. */
        fun openOrNull(channel: FileChannel, onClose: () -> Unit = {}): FileChannelChunkSource? {
            val seekable = runCatching { channel.position() }.isSuccess
            return if (seekable) FileChannelChunkSource(channel, onClose) else null
        }
    }
}

private fun validChunkBytes(created: ChunkedAttachmentUploadCreated): Int {
    if (created.chunkBytes <= 0 || created.chunkBytes.toLong() > MAX_ATTACHMENT_BYTES) {
        throw ChunkedAttachmentTransferException()
    }
    return created.chunkBytes
}

/**
 * Runs [block] with the created upload id and, on any failure after creation,
 * cancels the upload once, best-effort, even when the parent job was cancelled.
 */
private suspend fun <T> cancellingOnFailure(
    transport: ChunkedAttachmentTransport,
    block: suspend (register: (String) -> Unit) -> T,
): T {
    var uploadId: String? = null
    try {
        return block { uploadId = it }
    } catch (error: Throwable) {
        val id = uploadId
        if (id != null) {
            // A cancelled upload still has to tell the host; the parent job
            // would otherwise drop this request at the first suspend point.
            withContext(NonCancellable) {
                try {
                    transport.cancel(id)
                } catch (_: Exception) {
                    // The original failure is the one the composer reports.
                }
            }
        }
        throw error
    }
}

/**
 * Version 1: streams [input] sequentially in server-declared chunk buffers. The
 * caller owns the stream.
 */
internal suspend fun uploadStreamedAttachment(
    threadId: String,
    name: String,
    size: Long,
    input: InputStream,
    transport: ChunkedAttachmentTransport,
): String = cancellingOnFailure(transport) { register ->
    val created = transport.create(threadId, name, size)
    val id = created.uploadId
    register(id)
    val chunkBytes = validChunkBytes(created)
    val buffer = ByteArray(chunkBytes)
    var sent = 0L
    while (sent < size) {
        val want = minOf(chunkBytes.toLong(), size - sent).toInt()
        val count = withContext(Dispatchers.IO) { readChunk(input, buffer, want) }
        if (count != want) throw ChunkedAttachmentTransferException()
        val result = transport.sendChunk(id, sent, buffer, count)
        if (result.received != sent + count) throw ChunkedAttachmentTransferException()
        val path = result.path
        if (path != null) {
            if (result.received != size) throw ChunkedAttachmentTransferException()
            return@cancellingOnFailure path
        }
        sent += count
    }
    throw ChunkedAttachmentTransferException()
}

/** Backoff before re-sending a chunk the host refused as busy: 50, 100, 200 ... capped at 1 s. */
internal fun defaultBusyBackoffMs(attempt: Int): Long =
    (50L shl (attempt - 1).coerceIn(0, 5)).coerceAtMost(1_000L)

internal const val MAX_BUSY_RETRIES = 12

/**
 * Version 2: up to [parallelism] chunk requests in flight. Chunk indices are
 * issued in order; each chunk is read from [source] just before it is sent, so
 * memory stays at one buffer per in-flight request. The first failure cancels
 * the other requests, cancels the upload on the host, and is rethrown. The
 * caller owns [source].
 */
internal suspend fun uploadChunkedAttachmentParallel(
    threadId: String,
    name: String,
    size: Long,
    source: ChunkSource,
    transport: ChunkedAttachmentTransport,
    parallelism: Int,
    busyBackoffMs: (attempt: Int) -> Long = ::defaultBusyBackoffMs,
): String = cancellingOnFailure(transport) { register ->
    val created = transport.create(threadId, name, size)
    val id = created.uploadId
    register(id)
    val chunkBytes = validChunkBytes(created)
    val chunkCount = (size + chunkBytes - 1) / chunkBytes
    val workers = minOf(parallelism.toLong().coerceAtLeast(1L), chunkCount).toInt()
    val nextIndex = AtomicLong(0L)
    val finalPath = AtomicReference<String?>(null)
    coroutineScope {
        repeat(workers) {
            launch {
                val buffer = ByteArray(minOf(chunkBytes.toLong(), size).toInt())
                while (true) {
                    val index = nextIndex.getAndIncrement()
                    if (index >= chunkCount) break
                    val offset = index * chunkBytes
                    val length = minOf(chunkBytes.toLong(), size - offset).toInt()
                    val read = withContext(Dispatchers.IO) { source.readAt(offset, buffer, length) }
                    if (read != length) throw ChunkedAttachmentTransferException()
                    val result = sendWithBusyRetry(transport, id, offset, buffer, length, busyBackoffMs)
                    if (result.received < length || result.received > size) {
                        throw ChunkedAttachmentTransferException()
                    }
                    val path = result.path
                    if (path != null) {
                        if (result.received != size) throw ChunkedAttachmentTransferException()
                        finalPath.compareAndSet(null, path)
                    }
                }
            }
        }
    }
    finalPath.get() ?: throw ChunkedAttachmentTransferException()
}

private suspend fun sendWithBusyRetry(
    transport: ChunkedAttachmentTransport,
    uploadId: String,
    offset: Long,
    buffer: ByteArray,
    length: Int,
    busyBackoffMs: (Int) -> Long,
): ChunkedAttachmentChunkResult {
    var attempt = 0
    while (true) {
        try {
            return transport.sendChunk(uploadId, offset, buffer, length)
        } catch (error: ChunkedAttachmentBusyException) {
            attempt++
            if (attempt > MAX_BUSY_RETRIES) throw error
            delay(busyBackoffMs(attempt))
        }
    }
}

private fun readChunk(input: InputStream, buffer: ByteArray, max: Int): Int {
    var filled = 0
    while (filled < max) {
        val count = input.read(buffer, filled, max - filled)
        if (count < 0) break
        filled += count
    }
    return filled
}
