package com.poracode.app.ui.richchat

import android.graphics.Bitmap
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.center
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.session.richchat.RichChatHostKey
import com.poracode.app.session.richchat.RichChatSessionRuntime
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * What one lightbox page shows. [B] is the bitmap type (`Bitmap` in production) so the
 * state choice stays a pure, JVM-testable function.
 * - [Loading]: no bitmap yet.
 * - [Showing]: a bitmap; [Showing.isOriginal] is false while it is only the card/preview.
 * - [OriginalFailed]: the original could not be loaded; [OriginalFailed.cardBitmap] is the
 *   lower-resolution image to keep showing, when one exists.
 * - [CardFailed]: a page that is not current could not load its card; it shows the unavailable
 *   message with Retry instead of spinning until it becomes current.
 */
internal sealed interface LightboxPageState<out B : Any> {
    data object Loading : LightboxPageState<Nothing>
    data class Showing<B : Any>(val bitmap: B, val isOriginal: Boolean) : LightboxPageState<B>
    data class OriginalFailed<B : Any>(val cardBitmap: B?) : LightboxPageState<B>
    data object CardFailed : LightboxPageState<Nothing>
}

/**
 * First state of a page: this source's full-variant cache hit, else its card cache hit, else the
 * [initialPreview] (honored only when [isInitialSource], since it is the opened card's bitmap),
 * else [LightboxPageState.Loading]. Another source's bitmap is never an input.
 */
internal fun <B : Any> lightboxPageStartState(
    fullHit: B?,
    cardHit: B?,
    initialPreview: B?,
    isInitialSource: Boolean,
): LightboxPageState<B> = when {
    fullHit != null -> LightboxPageState.Showing(fullHit, isOriginal = true)
    cardHit != null -> LightboxPageState.Showing(cardHit, isOriginal = false)
    isInitialSource && initialPreview != null -> LightboxPageState.Showing(initialPreview, isOriginal = false)
    else -> LightboxPageState.Loading
}

/**
 * State after this page's card load finished ([card] is null when it failed). The card only ever
 * fills an empty page: it is ignored once the original is showing or the page already has a card,
 * so a late card never replaces the original.
 */
internal fun <B : Any> lightboxStateAfterCard(state: LightboxPageState<B>, card: B?): LightboxPageState<B> = when {
    card == null -> state
    state is LightboxPageState.Loading -> LightboxPageState.Showing(card, isOriginal = false)
    state is LightboxPageState.OriginalFailed && state.cardBitmap == null -> LightboxPageState.OriginalFailed(card)
    else -> state
}

/**
 * State after this page's card load failed. A page that is not [isCurrent] has no original load
 * running beside the card, so an empty page becomes [LightboxPageState.CardFailed] (unavailable
 * with Retry) rather than spinning until it is selected. The current page keeps its state: its
 * original load, running beside the card, decides whether it is unavailable (see
 * [lightboxStateAfterOriginal]).
 */
internal fun <B : Any> lightboxStateAfterCardFailed(state: LightboxPageState<B>, isCurrent: Boolean): LightboxPageState<B> =
    if (!isCurrent && state is LightboxPageState.Loading) LightboxPageState.CardFailed else state

/**
 * Whether a card load that just finished ([cardLoaded]) is a recovery the strip should hear about:
 * the page [previous]ly held a failure ([LightboxPageState.CardFailed] or
 * [LightboxPageState.OriginalFailed]), so its strip tile may have failed on the same card and is
 * keyed only to its source. A first load (from [LightboxPageState.Loading]) never notifies.
 */
internal fun shouldNotifyCardRecovered(previous: LightboxPageState<*>, cardLoaded: Boolean): Boolean =
    cardLoaded && (previous is LightboxPageState.CardFailed || previous is LightboxPageState.OriginalFailed)

/**
 * State after this page's original load finished ([original] is null when it failed). The original
 * replaces whatever is showing; a failure keeps the card, when one has arrived, under the failure chip.
 */
internal fun <B : Any> lightboxStateAfterOriginal(state: LightboxPageState<B>, original: B?): LightboxPageState<B> =
    if (original != null) {
        LightboxPageState.Showing(original, isOriginal = true)
    } else {
        LightboxPageState.OriginalFailed(state.displayBitmap())
    }

/** What one page loads: its lower-resolution [Card], or its full [Original]. */
internal enum class LightboxLoadTarget { Card, Original }

/**
 * Load target for a page: only the current page loads its original; every other page (the
 * off-screen neighbors the pager keeps composed) stays on its card, so at most one original is
 * being decoded at a time (each can take up to [MAX_LIGHTBOX_BITMAP_BYTES]).
 */
internal fun lightboxLoadTarget(isCurrent: Boolean): LightboxLoadTarget =
    if (isCurrent) LightboxLoadTarget.Original else LightboxLoadTarget.Card

private fun <B : Any> LightboxPageState<B>.displayBitmap(): B? = when (this) {
    LightboxPageState.Loading, LightboxPageState.CardFailed -> null
    is LightboxPageState.Showing -> bitmap
    is LightboxPageState.OriginalFailed -> cardBitmap
}

/**
 * One pager page: shows this source's card and, while [isCurrent] (the pager's settled page, not
 * its mid-drag current page), loads and shows its original (the card stays up while that loads or
 * after it failed; with no card yet, both load concurrently, see [lightboxStateAfterCard] and
 * [lightboxStateAfterOriginal]); owns its zoom. State is keyed by [source], so a page never shows
 * another source's bitmap. A page that stops being current cancels loads that have not finished,
 * keeps its card, and resets to fit; the pager and the page share horizontal drags through
 * [detectLightboxGestures]. [onCardRecovered] fires when a card loads after the page had failed
 * (a successful Retry, see [shouldNotifyCardRecovered]), so the thumbnail strip can reload its tile.
 * A one-pointer vertical drag at fit scale belongs to [dismiss] (swipe down to close, even before the
 * image has loaded); the failure overlays fade with it and stop taking taps while it runs.
 */
@Composable
internal fun RichImageLightboxPage(
    source: RichImageSource,
    hostKey: RichChatHostKey?,
    runtime: RichChatSessionRuntime,
    initialPreview: Bitmap?,
    isInitialSource: Boolean,
    isCurrent: Boolean,
    onCardRecovered: () -> Unit,
    modifier: Modifier = Modifier,
    dismiss: LightboxDismissState? = null,
) {
    val cardKey = remember(source, hostKey) { imageCacheKey(hostKey, source, "card") }
    val fullKey = remember(source, hostKey) { imageCacheKey(hostKey, source, "full") }
    var state by remember(source, hostKey) {
        mutableStateOf<LightboxPageState<Bitmap>>(
            lightboxPageStartState(
                fullHit = RichDecodedImageCache.get(fullKey),
                cardHit = RichDecodedImageCache.get(cardKey),
                initialPreview = initialPreview,
                isInitialSource = isInitialSource,
            ),
        )
    }
    var attempt by remember(source, hostKey) { mutableIntStateOf(0) }
    // What the page showed before a Retry (or its selection) reset it, so a card that then loads is a recovery.
    var stateBeforeRetry by remember(source, hostKey) {
        mutableStateOf<LightboxPageState<Bitmap>>(LightboxPageState.Loading)
    }
    val currentOnCardRecovered by rememberUpdatedState(onCardRecovered)

    // Keyed by isCurrent: when the page stops being current this coroutine's scope ends, which
    // cancels unfinished loads and starts the card-only branch for the page.
    LaunchedEffect(source, hostKey, isCurrent, attempt) {
        suspend fun loadCard(): Bitmap? = RichDecodedImageCache.get(cardKey)
            ?: loadLightboxCard(source, runtime)?.also { RichDecodedImageCache.put(cardKey, it) }

        fun notifyIfRecovered(card: Bitmap?) {
            if (shouldNotifyCardRecovered(stateBeforeRetry, cardLoaded = card != null)) {
                stateBeforeRetry = LightboxPageState.Loading
                currentOnCardRecovered()
            }
        }

        if (lightboxLoadTarget(isCurrent) == LightboxLoadTarget.Card) {
            if (state !is LightboxPageState.Loading) return@LaunchedEffect
            val card = loadCard()
            state = if (card != null) {
                lightboxStateAfterCard(state, card)
            } else {
                lightboxStateAfterCardFailed(state, isCurrent)
            }
            notifyIfRecovered(card)
            return@LaunchedEffect
        }
        // A card failure on a neighbor is retried now that the page is selected: back to the spinner.
        if (state is LightboxPageState.CardFailed) {
            stateBeforeRetry = state
            state = LightboxPageState.Loading
        }
        val before = state
        if (before is LightboxPageState.Showing && before.isOriginal) return@LaunchedEffect
        RichDecodedImageCache.get(fullKey)?.let { cached ->
            state = LightboxPageState.Showing(cached, isOriginal = true)
            return@LaunchedEffect
        }
        // A page selected before its card arrived loads the card and the original side by side: the
        // card shows as soon as it lands (unless the original already has), the original replaces it,
        // and a failed original still leaves the card to fall back on. Both children run on this
        // effect's dispatcher, so the state writes never interleave.
        coroutineScope {
            val cardJob = if (before.displayBitmap() == null) {
                launch {
                    val card = loadCard()
                    state = lightboxStateAfterCard(state, card)
                    notifyIfRecovered(card)
                }
            } else {
                null
            }
            launch {
                val decoded = loadLightboxOriginal(source, runtime)
                if (decoded != null) {
                    RichDecodedImageCache.put(fullKey, decoded)
                } else {
                    // Settle the card first so a card still on its way is not shown as "unavailable".
                    cardJob?.join()
                }
                state = lightboxStateAfterOriginal(state, decoded)
            }
        }
    }
    val retry = {
        // Back to the card (or the spinner) while the original loads again.
        stateBeforeRetry = state
        state = state.displayBitmap()?.let { LightboxPageState.Showing(it, isOriginal = false) }
            ?: LightboxPageState.Loading
        attempt += 1
    }

    val zoomState = remember(source, hostKey) { LightboxZoomState() }
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current
    val paddingPx = with(density) { LIGHTBOX_IMAGE_PADDING.toPx() }
    var viewportPx by remember { mutableStateOf(IntSize.Zero) }
    // For the dismiss drag, which is measured in window space: this page sits in the layer it moves.
    var pageCoordinates by remember { mutableStateOf<LayoutCoordinates?>(null) }
    val bitmap = state.displayBitmap()
    val geometry = remember(bitmap, viewportPx, paddingPx, density.density) {
        bitmap?.let {
            lightboxZoomGeometry(
                bitmapWidth = it.width,
                bitmapHeight = it.height,
                viewport = Size(viewportPx.width.toFloat(), viewportPx.height.toFloat()),
                paddingPx = paddingPx,
                density = density.density,
            )
        }
    }
    val currentGeometry by rememberUpdatedState(geometry)

    LaunchedEffect(isCurrent) { if (!isCurrent) zoomState.reset() }

    Box(
        modifier = modifier
            .fillMaxSize()
            .clipToBounds()
            .onSizeChanged { viewportPx = it }
            .onPlaced { pageCoordinates = it }
            .pointerInput(zoomState, dismiss) {
                // Runs before the bitmap arrives too: the zoom handlers no-op without geometry, a drag still dismisses.
                detectLightboxGestures(
                    isZoomed = { isLightboxZoomed(zoomState.scale) },
                    handsOffToPager = { dragX, dragY ->
                        currentGeometry?.let { zoomState.handsOffToPager(dragX, dragY, it) } ?: false
                    },
                    onGestureStart = zoomState::cancelAnimation,
                    onTransform = { centroid, pan, zoomChange ->
                        currentGeometry?.let { zoomState.transformBy(centroid - it.viewport.center, pan, zoomChange, it) }
                    },
                    onDoubleTap = { tap ->
                        currentGeometry?.let { zoomState.animateDoubleTap(scope, tap - it.viewport.center, it) }
                    },
                    dismiss = dismiss,
                    toWindow = { local ->
                        pageCoordinates?.takeIf { it.isAttached }?.localToWindow(local) ?: local
                    },
                )
            },
        contentAlignment = Alignment.Center,
    ) {
        if (bitmap != null) {
            val imageBitmap = remember(bitmap) { bitmap.asImageBitmap() }
            Image(
                bitmap = imageBitmap,
                contentDescription = stringResource(R.string.rich_chat_image_description),
                modifier = Modifier
                    .fillMaxSize()
                    .padding(LIGHTBOX_IMAGE_PADDING)
                    .graphicsLayer {
                        scaleX = zoomState.scale
                        scaleY = zoomState.scale
                        translationX = zoomState.offset.x
                        translationY = zoomState.offset.y
                    },
                contentScale = ContentScale.Fit,
            )
        }
        when (val current = state) {
            LightboxPageState.Loading -> CircularProgressIndicator(color = Color.White)
            is LightboxPageState.Showing -> Unit
            LightboxPageState.CardFailed -> FailureOverlay(dismiss) { enabled -> ImageUnavailableMessage(retry, enabled) }
            is LightboxPageState.OriginalFailed -> FailureOverlay(dismiss) { enabled ->
                if (current.cardBitmap != null) {
                    FullResolutionUnavailableChip(
                        onRetry = retry,
                        enabled = enabled,
                        modifier = Modifier.align(Alignment.BottomCenter),
                    )
                } else {
                    ImageUnavailableMessage(retry, enabled)
                }
            }
        }
    }
}

/**
 * Fades the failure message or chip with the dismiss drag; [content] gets whether its Retry takes
 * taps. While the drag settles it is also hidden from accessibility services.
 */
@Composable
private fun FailureOverlay(
    dismiss: LightboxDismissState?,
    content: @Composable BoxScope.(enabled: Boolean) -> Unit,
) {
    val interactive = dismiss?.isInteractive ?: true
    Box(
        modifier = Modifier
            .fillMaxSize()
            .graphicsLayer { alpha = dismiss?.visuals?.chromeAlpha ?: 1f }
            .then(if (interactive) Modifier else Modifier.clearAndSetSemantics {}),
        contentAlignment = Alignment.Center,
    ) {
        content(interactive)
    }
}

@Composable
private fun FullResolutionUnavailableChip(onRetry: () -> Unit, enabled: Boolean, modifier: Modifier = Modifier) {
    Row(
        modifier = modifier
            .padding(bottom = 12.dp)
            .clip(RoundedCornerShape(20.dp))
            .background(Color.Black.copy(alpha = 0.6f))
            .padding(start = 14.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            stringResource(R.string.rich_chat_image_full_resolution_unavailable),
            style = MaterialTheme.typography.labelMedium,
            color = Color.White.copy(alpha = 0.9f),
        )
        TextButton(onClick = onRetry, enabled = enabled, colors = ButtonDefaults.textButtonColors(contentColor = Color.White)) {
            Text(stringResource(R.string.retry))
        }
    }
}

@Composable
private fun ImageUnavailableMessage(onRetry: () -> Unit, enabled: Boolean) {
    Column(
        modifier = Modifier.padding(horizontal = 24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            stringResource(R.string.rich_chat_image_unavailable),
            style = MaterialTheme.typography.bodyMedium,
            color = Color.White.copy(alpha = 0.85f),
            textAlign = TextAlign.Center,
        )
        TextButton(onClick = onRetry, enabled = enabled, colors = ButtonDefaults.textButtonColors(contentColor = Color.White)) {
            Text(stringResource(R.string.retry))
        }
    }
}

/** Fetches and decodes the `card` variant, as the thread card does; null when it is unavailable. */
private suspend fun loadLightboxCard(source: RichImageSource, runtime: RichChatSessionRuntime): Bitmap? {
    val bytes = fetchImageBytes(source, runtime, variant = "card") ?: return null
    return withContext(Dispatchers.Default) { decodeSampled(bytes, MAX_CARD_BITMAP_DIMENSION) }
}

/** Fetches and decodes the original within the lightbox budget; null when it is unavailable. */
private suspend fun loadLightboxOriginal(source: RichImageSource, runtime: RichChatSessionRuntime): Bitmap? {
    val bytes = when (source) {
        is RichImageSource.Inline -> withContext(Dispatchers.Default) { inlineBytes(source.value) }
        else -> fetchImageBytes(source, runtime, variant = null)
    } ?: return null
    return withContext(Dispatchers.Default) { decodeForLightbox(bytes) }
}

private val LIGHTBOX_IMAGE_PADDING = 12.dp
