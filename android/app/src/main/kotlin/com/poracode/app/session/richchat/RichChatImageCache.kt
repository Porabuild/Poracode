package com.poracode.app.session.richchat

import com.poracode.app.transport.RemoteBinaryResponse
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async

internal data class RichImageCacheKey(
    val hostKey: RichChatHostKey,
    val generation: Long,
    val kind: String,
    val id: String,
    val variant: String?,
)

/** Host-scoped LRU image cache with in-flight request coalescing. */
internal class RichChatImageCache(
    private val fetchScope: CoroutineScope,
) {
    private val lock = Any()
    private val entries = LinkedHashMap<RichImageCacheKey, RemoteBinaryResponse>(16, 0.75f, true)
    private var totalBytes = 0L
    private var cachedHostKey: RichChatHostKey? = null
    private val inFlight =
        ConcurrentHashMap<RichImageCacheKey, Deferred<RichChatOperationResult<RemoteBinaryResponse>>>()

    fun enterBackground() {
        cancelInFlight()
        clear()
    }

    fun clear() {
        synchronized(lock) {
            entries.clear()
            totalBytes = 0L
            cachedHostKey = null
        }
    }

    private fun cancelInFlight() {
        val active = inFlight.values.toList()
        inFlight.clear()
        active.forEach { it.cancel() }
    }

    private fun ensureHost(hostKey: RichChatHostKey) {
        synchronized(lock) {
            if (cachedHostKey != null && cachedHostKey != hostKey) {
                entries.clear()
                totalBytes = 0L
            }
            cachedHostKey = hostKey
        }
    }

    private fun read(key: RichImageCacheKey): RemoteBinaryResponse? = synchronized(lock) {
        entries[key]
    }

    /**
     * Coalesces concurrent requests for the same image on a decoupled
     * supervisor scope so cancelling one caller (for example scrolling a tile
     * off screen) never aborts the download for another active waiter. Shared
     * fetches cancel on [enterBackground] or host/lease invalidation.
     */
    suspend fun loadCoalesced(
        cacheKey: RichImageCacheKey,
        hostKey: RichChatHostKey,
        load: suspend () -> RichChatOperationResult<RemoteBinaryResponse>,
    ): RichChatOperationResult<RemoteBinaryResponse> {
        ensureHost(hostKey)
        read(cacheKey)?.let { return RichChatOperationResult.Success(it) }
        if (cacheKey.variant != null) {
            read(cacheKey.copy(variant = null))?.let {
                return RichChatOperationResult.Success(it)
            }
        }
        val deferred = inFlight.computeIfAbsent(cacheKey) { key ->
            fetchScope.async {
                try {
                    val result = load()
                    if (result is RichChatOperationResult.Success) {
                        store(key, result.value)
                    }
                    result
                } finally {
                    inFlight.remove(key)
                }
            }
        }
        return deferred.await()
    }

    private fun store(key: RichImageCacheKey, value: RemoteBinaryResponse) {
        val size = value.bytes.size.toLong()
        if (size <= 0L || size > MAX_CACHED_IMAGE_BYTES) return
        synchronized(lock) {
            entries.remove(key)?.let { totalBytes -= it.bytes.size.toLong() }
            while (entries.isNotEmpty() &&
                (totalBytes + size > MAX_CACHED_IMAGE_BYTES || entries.size >= MAX_CACHED_IMAGES)
            ) {
                val oldest = entries.entries.iterator()
                totalBytes -= oldest.next().value.bytes.size.toLong()
                oldest.remove()
            }
            entries[key] = value
            totalBytes += size
        }
    }

    private companion object {
        const val MAX_CACHED_IMAGES = 64
        const val MAX_CACHED_IMAGE_BYTES = 24L * 1024L * 1024L
    }
}
