package com.poracode.app.ui.richchat

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import androidx.annotation.StringRes
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import com.poracode.app.R
import com.poracode.app.chat.RichAttachmentPolicy
import com.poracode.app.chat.RichPendingSteerDecoder
import com.poracode.app.chat.RichPromptSegment
import com.poracode.app.chat.toJsonObject
import com.poracode.app.model.RemoteJson
import com.poracode.app.model.ThreadConfig
import com.poracode.app.session.richchat.RichChatOperationResult
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.transport.richchat.AttachmentUploadBody
import com.poracode.app.transport.richchat.ChunkedAttachmentChunkResult
import com.poracode.app.transport.richchat.ChunkedAttachmentUploadCreated
import com.poracode.app.transport.richchat.MAX_ATTACHMENT_BYTES
import java.io.ByteArrayOutputStream
import java.io.InputStream
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

internal enum class AttachmentUiError { Invalid, UploadFailed, CameraUnavailable }

/** The thread composer's message for this attachment failure. */
@StringRes
internal fun AttachmentUiError.messageRes(): Int = when (this) {
    AttachmentUiError.Invalid -> R.string.rich_chat_attachment_invalid
    AttachmentUiError.UploadFailed -> R.string.rich_chat_attachment_upload_failed
    AttachmentUiError.CameraUnavailable -> R.string.rich_chat_camera_unavailable
}

internal fun uploadAttachment(
    uri: Uri,
    context: Context,
    runtime: RichChatSessionRuntime,
    scope: CoroutineScope,
    onStart: () -> Unit,
    onFinish: () -> Unit,
    onFailure: (AttachmentUiError) -> Unit,
    onSuccess: (UploadedAttachment) -> Unit,
) {
    runAttachmentUpload(
        uri = uri,
        context = context,
        runtime = runtime,
        scope = scope,
        threadId = null,
        onStart = onStart,
        onFinish = onFinish,
        onFailure = onFailure,
        onSuccess = onSuccess,
    ) { picked -> runtime.media.uploadAttachment(picked.name, picked.mimeType, picked.body) }
}

internal fun uploadAttachmentForThread(
    uri: Uri,
    context: Context,
    runtime: RichChatSessionRuntime,
    threadId: String,
    scope: CoroutineScope,
    onStart: () -> Unit,
    onFinish: () -> Unit,
    onFailure: (AttachmentUiError) -> Unit,
    onSuccess: (UploadedAttachment) -> Unit,
) {
    runAttachmentUpload(
        uri = uri,
        context = context,
        runtime = runtime,
        scope = scope,
        threadId = threadId,
        onStart = onStart,
        onFinish = onFinish,
        onFailure = onFailure,
        onSuccess = onSuccess,
    ) { picked ->
        runtime.media.uploadAttachmentForThread(
            threadId,
            picked.name,
            picked.mimeType,
            picked.body,
        )
    }
}

private fun runAttachmentUpload(
    uri: Uri,
    context: Context,
    runtime: RichChatSessionRuntime,
    scope: CoroutineScope,
    threadId: String?,
    onStart: () -> Unit,
    onFinish: () -> Unit,
    onFailure: (AttachmentUiError) -> Unit,
    onSuccess: (UploadedAttachment) -> Unit,
    upload: suspend (PickedAttachmentUpload) -> RichChatOperationResult<String>,
) {
    scope.launch {
        onStart()
        try {
            val cursor = readAttachmentCursor(context, uri)
            if (cursor != null && cursor.size != null && cursor.size > MAX_ATTACHMENT_BYTES) {
                uploadLargeAttachment(
                    uri = uri,
                    context = context,
                    runtime = runtime,
                    threadId = threadId,
                    cursor = cursor,
                    onFailure = onFailure,
                    onSuccess = onSuccess,
                )
                return@launch
            }
            val picked = prepareAttachment(context, uri)
            if (picked == null) {
                onFailure(AttachmentUiError.Invalid)
                return@launch
            }
            if (!awaitAttachmentSession(runtime)) {
                onFailure(AttachmentUiError.UploadFailed)
                return@launch
            }
            when (val result = upload(picked)) {
                is RichChatOperationResult.Success -> onSuccess(
                    UploadedAttachment(picked.name, picked.mimeType, result.value),
                )
                else -> onFailure(AttachmentUiError.UploadFailed)
            }
        } finally {
            onFinish()
        }
    }
}

private suspend fun awaitAttachmentSession(runtime: RichChatSessionRuntime): Boolean =
    withTimeoutOrNull(8_000) {
        while (!runtime.media.isReadyForUpload) delay(32)
        true
    } ?: false

private data class AttachmentCursor(val name: String, val size: Long?, val mimeType: String)

private suspend fun readAttachmentCursor(context: Context, uri: Uri): AttachmentCursor? =
    withContext(Dispatchers.IO) {
        runCatching {
            val resolver = context.contentResolver
            runCatching {
                resolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            var name: String? = null
            var size: Long? = null
            resolver.query(
                uri,
                arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
                null,
                null,
                null,
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
                    if (nameIndex >= 0) name = cursor.getString(nameIndex)
                    if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) size = cursor.getLong(sizeIndex)
                }
            }
            val resolvedName = name?.takeIf(String::isNotBlank) ?: uri.lastPathSegment
                ?: return@runCatching null
            val mime = resolver.getType(uri)?.takeIf(String::isNotBlank) ?: "application/octet-stream"
            AttachmentCursor(resolvedName, size, mime)
        }.getOrNull()
    }

private suspend fun uploadLargeAttachment(
    uri: Uri,
    context: Context,
    runtime: RichChatSessionRuntime,
    threadId: String?,
    cursor: AttachmentCursor,
    onFailure: (AttachmentUiError) -> Unit,
    onSuccess: (UploadedAttachment) -> Unit,
) {
    val size = cursor.size ?: return onFailure(AttachmentUiError.Invalid)
    val leaseReady = runtime.hostLease.value?.ready == true
    if (leaseReady && !RichAttachmentPolicy.acceptsChunkedUpload(
            cursor.name,
            size,
            runtime.hostLease.value?.chunkedAttachmentUpload,
        )
    ) {
        onFailure(AttachmentUiError.Invalid)
        return
    }
    if (!awaitAttachmentSession(runtime)) {
        onFailure(AttachmentUiError.UploadFailed)
        return
    }
    val capability = runtime.hostLease.value?.chunkedAttachmentUpload
    if (!RichAttachmentPolicy.acceptsChunkedUpload(cursor.name, size, capability)) {
        onFailure(AttachmentUiError.Invalid)
        return
    }
    val input = withContext(Dispatchers.IO) {
        context.contentResolver.openInputStream(uri)
    }
    if (input == null) {
        onFailure(AttachmentUiError.Invalid)
        return
    }
    try {
        val path = uploadStreamedAttachment(
            threadId = threadId.orEmpty(),
            name = cursor.name,
            size = size,
            input = input,
            transport = mediaChunkTransport(runtime, threadId),
        )
        onSuccess(UploadedAttachment(cursor.name, cursor.mimeType, path))
    } catch (error: kotlinx.coroutines.CancellationException) {
        throw error
    } catch (_: Exception) {
        onFailure(AttachmentUiError.UploadFailed)
    } finally {
        withContext(NonCancellable + Dispatchers.IO) { input.close() }
    }
}

private fun mediaChunkTransport(
    runtime: RichChatSessionRuntime,
    fixedThreadId: String?,
): ChunkedAttachmentTransport = object : ChunkedAttachmentTransport {
    override suspend fun create(threadId: String, name: String, size: Long): ChunkedAttachmentUploadCreated {
        val result = if (fixedThreadId == null) {
            runtime.media.createChunkedAttachmentUpload(name, size)
        } else {
            runtime.media.createChunkedAttachmentUploadForThread(fixedThreadId, name, size)
        }
        return result.unwrapChunked()
    }

    override suspend fun sendChunk(
        uploadId: String,
        offset: Long,
        payload: ByteArray,
        length: Int,
    ): ChunkedAttachmentChunkResult {
        val body = AttachmentUploadBody.streaming(length.toLong()) { sink ->
            sink.write(payload, 0, length)
        }
        return runtime.media.uploadAttachmentChunk(uploadId, offset, body).unwrapChunked()
    }

    override suspend fun cancel(uploadId: String) {
        runtime.media.cancelChunkedAttachmentUpload(uploadId).unwrapChunked()
    }
}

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

private fun <T> RichChatOperationResult<T>.unwrapChunked(): T = when (this) {
    is RichChatOperationResult.Success -> value
    else -> throw ChunkedAttachmentTransferException()
}

/**
 * Streams [input] in server-declared chunk buffers. The caller owns the stream.
 * A failure after the upload is created cancels it once, best-effort.
 */
internal suspend fun uploadStreamedAttachment(
    threadId: String,
    name: String,
    size: Long,
    input: InputStream,
    transport: ChunkedAttachmentTransport,
): String {
    var uploadId: String? = null
    try {
        val created = transport.create(threadId, name, size)
        val id = created.uploadId
        uploadId = id
        if (created.chunkBytes <= 0 || created.chunkBytes.toLong() > MAX_ATTACHMENT_BYTES) {
            throw ChunkedAttachmentTransferException()
        }
        val buffer = ByteArray(created.chunkBytes)
        var sent = 0L
        while (sent < size) {
            val want = minOf(created.chunkBytes.toLong(), size - sent).toInt()
            val count = withContext(Dispatchers.IO) { readChunk(input, buffer, want) }
            if (count != want) throw ChunkedAttachmentTransferException()
            val result = transport.sendChunk(id, sent, buffer, count)
            if (result.received != sent + count) throw ChunkedAttachmentTransferException()
            val path = result.path
            if (path != null) {
                if (result.received != size) throw ChunkedAttachmentTransferException()
                return path
            }
            sent += count
        }
        throw ChunkedAttachmentTransferException()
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

private fun readChunk(input: InputStream, buffer: ByteArray, max: Int): Int {
    var filled = 0
    while (filled < max) {
        val count = input.read(buffer, filled, max - filled)
        if (count < 0) break
        filled += count
    }
    return filled
}

internal suspend fun prepareAttachment(context: Context, uri: Uri): PickedAttachmentUpload? =
    withContext(Dispatchers.IO) {
        val resolver = context.contentResolver
        runCatching {
            resolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        var name: String? = null
        var size: Long? = null
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)
            ?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
                    if (nameIndex >= 0) name = cursor.getString(nameIndex)
                    if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) size = cursor.getLong(sizeIndex)
                }
            }
        val resolvedName = name?.takeIf(String::isNotBlank) ?: uri.lastPathSegment
            ?: return@withContext null
        if (size != null && size!! > MAX_ATTACHMENT_BYTES) {
            return@withContext null
        }
        val bytes = resolver.openInputStream(uri)?.use { input ->
            val output = ByteArrayOutputStream()
            val chunk = ByteArray(DEFAULT_BUFFER_SIZE)
            var total = 0L
            while (true) {
                val count = input.read(chunk)
                if (count < 0) break
                total += count
                if (total > MAX_ATTACHMENT_BYTES) return@use null
                output.write(chunk, 0, count)
            }
            output.toByteArray()
        } ?: return@withContext null
        if (!RichAttachmentPolicy.evaluate(resolvedName, bytes.size.toLong()).accepted) {
            return@withContext null
        }
        val mime = resolver.getType(uri)?.takeIf(String::isNotBlank) ?: "application/octet-stream"
        PickedAttachmentUpload(
            name = resolvedName,
            mimeType = mime,
            body = AttachmentUploadBody.bytes(bytes),
        )
    }

internal val attachmentSaver = listSaver<List<UploadedAttachment>, String>(
    save = { values -> values.flatMap { listOf(it.name, it.mimeType, it.remotePath) } },
    restore = { values ->
        values.chunked(3).mapNotNull { chunk ->
            if (chunk.size == 3) UploadedAttachment(chunk[0], chunk[1], chunk[2]) else null
        }
    },
)

internal val promptSegmentsSaver = listSaver<List<RichPromptSegment>, String>(
    save = { values -> values.map { it.toJsonObject().toString() } },
    restore = { values ->
        values.mapNotNull { raw ->
            runCatching { RichPendingSteerDecoder.decodeSegment(RemoteJson.parseToJsonElement(raw)) }
                .getOrNull()
        }
    },
)

internal val threadConfigSaver = Saver<ThreadConfig, String>(
    save = { RemoteJson.encodeToString(ThreadConfig.serializer(), it) },
    restore = {
        runCatching { RemoteJson.decodeFromString(ThreadConfig.serializer(), it) }.getOrNull()
    },
)
