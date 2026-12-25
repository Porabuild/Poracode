package com.poracode.app.ui.richchat

import android.graphics.Bitmap
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.chat.RichImagePathPart
import com.poracode.app.session.richchat.RichChatHostKey
import com.poracode.app.session.richchat.RichChatOperationResult
import com.poracode.app.session.richchat.RichChatSessionRuntime
import java.security.MessageDigest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext

/** Thread gallery image list supplied by [RichTimelineView] for lightbox navigation. */
internal val LocalRichChatImageGallery = compositionLocalOf<List<RichImageSource>> { emptyList() }

/**
 * Bounded LRU cache of decoded [Bitmap] instances so scrolling a conversation
 * LazyColumn never re-decodes visible images on every scroll-in. Evicted on
 * backgrounding, host removal, and [android.content.ComponentCallbacks2.onTrimMemory].
 */
internal object RichDecodedImageCache {
    private const val MAX_BYTES = 24L * 1024L * 1024L
    private const val MAX_ENTRIES = 64

    private data class Entry(val bitmap: Bitmap, val bytes: Long)

    private val lock = Any()
    private val entries = LinkedHashMap<String, Entry>(16, 0.75f, true)
    private var totalBytes = 0L

    fun get(key: String): Bitmap? = synchronized(lock) {
        entries[key]?.bitmap?.takeUnless { it.isRecycled }
    }

    fun put(key: String, bitmap: Bitmap) {
        val bytes = bitmap.allocationByteCount.toLong().coerceAtLeast(1L)
        if (bytes > MAX_BYTES) return
        synchronized(lock) {
            entries.remove(key)?.let { totalBytes -= it.bytes }
            while (entries.isNotEmpty() && (totalBytes + bytes > MAX_BYTES || entries.size >= MAX_ENTRIES)) {
                val oldest = entries.entries.iterator()
                totalBytes -= oldest.next().value.bytes
                oldest.remove()
            }
            entries[key] = Entry(bitmap, bytes)
            totalBytes += bytes
        }
    }

    fun clear() {
        synchronized(lock) {
            entries.clear()
            totalBytes = 0L
        }
    }
}

/**
 * Cache key for one decoded variant of [source] on one host connection. It carries the full source
 * identity (see [richImageSourceKey]), never a hash code, so distinct sources cannot share a bitmap.
 */
internal fun imageCacheKey(hostKey: RichChatHostKey?, source: RichImageSource, variant: String): String =
    "${hostKey?.connectionId?.value}:${hostKey?.generation}:$variant:${richImageSourceKey(source)}"

/**
 * Stable `kind:identity` string for [source]: the path or ref fields themselves, or, for inline
 * sources whose value is the image data, a SHA-256 digest of that value.
 */
internal fun richImageSourceKey(source: RichImageSource): String = when (source) {
    is RichImageSource.Inline -> "inline:${sha256Hex(source.value)}"
    is RichImageSource.Local -> "local:${source.path}"
    is RichImageSource.Runtime -> {
        val ref = source.ref
        val parts = listOf(ref.threadId, ref.itemId) + ref.path.map { part ->
            when (part) {
                is RichImagePathPart.Key -> "k${part.value}"
                is RichImagePathPart.Index -> "i${part.value}"
            }
        }
        // Length-prefixed so field boundaries cannot be forged by delimiter characters in an id.
        "runtime:" + parts.joinToString("") { "${it.length}:$it" }
    }
}

/**
 * One unique pager/strip key per gallery entry: `"$occurrence:$identity"`, where the identity is
 * [richImageSourceKey] and `occurrence` counts the earlier entries with the same identity (0 for
 * the first, always present). The prefix is digits up to the first `:`, so no identity text can make
 * two different (occurrence, identity) pairs produce the same key.
 */
internal fun lightboxPageKeys(sources: List<RichImageSource>): List<String> {
    val seen = HashMap<String, Int>()
    return sources.map { source ->
        val identity = richImageSourceKey(source)
        val occurrence = seen[identity] ?: 0
        seen[identity] = occurrence + 1
        "$occurrence:$identity"
    }
}

private fun sha256Hex(value: String): String =
    MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
        .joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }

private sealed interface RichImageLoadState {
    data object Loading : RichImageLoadState
    data class Loaded(val bitmap: Bitmap) : RichImageLoadState
    data object Unavailable : RichImageLoadState
}

@Composable
fun RichRemoteImage(
    source: RichImageSource,
    runtime: RichChatSessionRuntime,
    modifier: Modifier = Modifier,
    onOpenLightbox: ((Bitmap) -> Unit)? = null,
) {
    val imageSignalFlow = remember(runtime) {
        runtime.chat.state
            .map { s ->
                Triple(s.selection?.host?.key, s.selection?.generation, s.needsAuthoritativeRefresh)
            }
            .distinctUntilChanged()
    }
    val initialSignal = remember(runtime) {
        val s = runtime.chat.state.value
        Triple(s.selection?.host?.key, s.selection?.generation, s.needsAuthoritativeRefresh)
    }
    val imageSignal by imageSignalFlow.collectAsStateWithLifecycle(initialValue = initialSignal)
    val hostKey = imageSignal.first
    val selectionGen = imageSignal.second
    val needsRefresh = imageSignal.third
    val gallery = LocalRichChatImageGallery.current
    val cacheKey = remember(source, hostKey) { imageCacheKey(hostKey, source, "card") }
    var lightboxOpen by remember(source, hostKey) { mutableStateOf(false) }

    val state by produceState<RichImageLoadState>(
        RichDecodedImageCache.get(cacheKey)?.let(RichImageLoadState::Loaded) ?: RichImageLoadState.Loading,
        source,
        hostKey,
        selectionGen,
        needsRefresh,
    ) {
        RichDecodedImageCache.get(cacheKey)?.let { cached ->
            value = RichImageLoadState.Loaded(cached)
            return@produceState
        }
        val bytes = fetchImageBytes(source, runtime, variant = "card")
        val decoded = bytes?.let { data ->
            withContext(Dispatchers.Default) { decodeSampled(data, MAX_CARD_BITMAP_DIMENSION) }
        }
        if (decoded != null) {
            RichDecodedImageCache.put(cacheKey, decoded)
            value = RichImageLoadState.Loaded(decoded)
        } else {
            value = RichImageLoadState.Unavailable
        }
    }

    val loadedBitmap = (state as? RichImageLoadState.Loaded)?.bitmap
    if (lightboxOpen && loadedBitmap != null && onOpenLightbox == null) {
        val sources = remember(gallery, source) {
            if (source in gallery) gallery else listOf(source) + gallery
        }
        val initialIndex = remember(sources, source) { sources.indexOf(source).coerceAtLeast(0) }
        RichImageLightboxDialog(
            sources = sources,
            initialIndex = initialIndex,
            hostKey = hostKey,
            runtime = runtime,
            initialPreview = loadedBitmap,
            onDismiss = { lightboxOpen = false },
        )
    }

    val openImageLabel = stringResource(R.string.rich_chat_image_description)
    Box(
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 80.dp, max = 360.dp)
            .then(
                if (loadedBitmap != null) {
                    Modifier.clickable(
                        role = androidx.compose.ui.semantics.Role.Button,
                        onClickLabel = openImageLabel,
                    ) {
                        if (onOpenLightbox != null) onOpenLightbox(loadedBitmap) else lightboxOpen = true
                    }
                } else {
                    Modifier
                },
            ),
        contentAlignment = Alignment.Center,
    ) {
        when (val image = state) {
            RichImageLoadState.Loading -> CircularProgressIndicator()
            RichImageLoadState.Unavailable -> Text(
                stringResource(R.string.rich_chat_image_unavailable),
                style = MaterialTheme.typography.bodySmall,
                color = com.poracode.app.ui.theme.PoracodeTheme.colors.muted,
            )
            is RichImageLoadState.Loaded -> Image(
                bitmap = image.bitmap.asImageBitmap(),
                contentDescription = stringResource(R.string.rich_chat_image_description),
                modifier = Modifier.fillMaxWidth(),
                contentScale = ContentScale.Fit,
            )
        }
    }
}

internal suspend fun fetchImageBytes(
    source: RichImageSource,
    runtime: RichChatSessionRuntime,
    variant: String?,
): ByteArray? = when (source) {
    is RichImageSource.Inline -> withContext(Dispatchers.Default) { inlineBytes(source.value) }
    is RichImageSource.Local -> when (val result = runtime.media.loadLocalImage(source.path, variant = variant)) {
        is RichChatOperationResult.Success -> result.value.bytes
        else -> null
    }
    is RichImageSource.Runtime -> when (val result = runtime.media.loadRuntimeImage(source.ref, variant = variant)) {
        is RichChatOperationResult.Success -> result.value.bytes
        else -> null
    }
}
