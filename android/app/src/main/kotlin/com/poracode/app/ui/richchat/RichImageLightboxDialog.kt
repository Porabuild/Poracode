package com.poracode.app.ui.richchat

import android.graphics.Bitmap
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.PagerDefaults
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.max
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import com.poracode.app.R
import com.poracode.app.session.richchat.RichChatHostKey
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.ui.components.rememberReducedMotion
import com.poracode.app.ui.theme.PoracodeIcons
import kotlin.math.roundToInt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Full-resolution image lightbox: a swipeable pager over the thread gallery with a bottom
 * thumbnail strip (PWA `#1451` & iOS parity).
 * - Each page ([RichImageLightboxPage]) paints its cached `card` preview immediately; only the
 *   current page upgrades to the original (`variant = null`), so neighbors never hold a decoded
 *   original (see [lightboxLoadTarget]). The original is decoded within a pixel budget
 *   ([MAX_LIGHTBOX_BITMAP_EDGE] longest edge and [MAX_LIGHTBOX_BITMAP_PIXELS] total, see
 *   [lightboxDecodeTargetSize]).
 * - Zoom is per page: pinch about the centroid up to [lightboxMaxZoom], pan clamped to the
 *   content, double tap toggles. The pager always scrolls; each gesture's owner is decided by
 *   the page ([detectLightboxGestures]): a zoomed drag pans, unless it starts outward at the
 *   image's horizontal pan bound, where the pager pages instead; at fit scale a horizontal drag
 *   pages. A slow drag commits to the next page past [LIGHTBOX_SNAP_THRESHOLD] of the width.
 * - A one-pointer vertical drag at fit scale swipes the dialog away ([LightboxDismissState]): the pager
 *   follows the finger and shrinks, the backdrop fades to show the chat and the chrome (toolbar, strip)
 *   fades faster; a release past the commit distance or with a flick closes, anything else snaps back.
 * - Strip tiles load `card` bytes only — never fetching full originals for unselected gallery
 *   entries — and keep their 256px decode under a separate `thumb` cache key, so it is never
 *   mistaken for the card preview.
 */
@Composable
internal fun RichImageLightboxDialog(
    sources: List<RichImageSource>,
    initialIndex: Int,
    hostKey: RichChatHostKey?,
    runtime: RichChatSessionRuntime,
    initialPreview: Bitmap,
    onDismiss: () -> Unit,
) {
    val pageKeys = remember(sources) { lightboxPageKeys(sources) }
    val openedIndex = initialIndex.coerceIn(0, (sources.size - 1).coerceAtLeast(0))
    val openedKey = remember { pageKeys.getOrNull(openedIndex) }
    val pagerState = rememberPagerState(initialPage = openedIndex) { sources.size }
    val scope = rememberCoroutineScope()
    // Bumped when a page's card loads after a failure (a successful Retry), so strip tiles that failed reload.
    var stripRefreshToken by remember { mutableIntStateOf(0) }
    // The settled page, never `currentPage`: that flips mid-drag at the halfway point, even when the
    // drag is reversed and snaps back, which would reset zoom and move the original load too early.
    val settledPage = pagerState.settledPage
    val dismiss = remember { LightboxDismissState(scope) }
    val density = LocalDensity.current.density
    val reducedMotion = rememberReducedMotion()
    SideEffect {
        dismiss.density = density
        dismiss.reducedMotion = reducedMotion
        dismiss.onDismiss = onDismiss
    }

    Dialog(
        onDismissRequest = onDismiss,
        // Edge to edge: the backdrop fills the window behind both system bars; the chrome is inset below.
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        ConfigureDialogWindow()
        Column(
            modifier = Modifier
                .fillMaxSize()
                .onSizeChanged { dismiss.height = it.height.toFloat() }
                .drawBehind { drawRect(Color.Black.copy(alpha = dismiss.backdropAlpha)) }
                .windowInsetsPadding(WindowInsets.safeDrawing),
        ) {
            DismissFading(dismiss) {
                LightboxToolbar(
                    position = settledPage,
                    count = sources.size,
                    onDismiss = onDismiss,
                )
            }
            HorizontalPager(
                state = pagerState,
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .graphicsLayer {
                        val visuals = dismiss.visuals
                        translationY = dismiss.offset
                        scaleX = visuals.scale
                        scaleY = visuals.scale
                    },
                beyondViewportPageCount = 1,
                pageSpacing = 16.dp,
                flingBehavior = PagerDefaults.flingBehavior(
                    state = pagerState,
                    snapPositionalThreshold = LIGHTBOX_SNAP_THRESHOLD,
                ),
                key = { page -> pageKeys.getOrElse(page) { "page-$page" } },
            ) { page ->
                RichImageLightboxPage(
                    source = sources[page],
                    hostKey = hostKey,
                    runtime = runtime,
                    initialPreview = initialPreview,
                    isInitialSource = pageKeys.getOrNull(page) == openedKey,
                    isCurrent = page == settledPage,
                    onCardRecovered = { stripRefreshToken++ },
                    dismiss = dismiss,
                )
            }
            if (sources.size > 1) {
                DismissFading(dismiss) {
                    LightboxStrip(
                        sources = sources,
                        pageKeys = pageKeys,
                        selectedIndex = settledPage,
                        hostKey = hostKey,
                        runtime = runtime,
                        refreshToken = stripRefreshToken,
                        interactive = dismiss.isInteractive,
                        onSelect = { index -> scope.launch { pagerState.animateScrollToPage(index) } },
                    )
                }
            }
        }
    }
}

/**
 * The dialog window must neither dim nor paint behind the content, or the chat could not show
 * through the fading backdrop: Compose already themes the window background transparent, and the
 * platform dim (a Dialog default) is zeroed here. With the dim gone nothing darkens the system bars,
 * so the bars keep light icons over the black backdrop and no contrast scrim is drawn behind them.
 */
@Composable
private fun ConfigureDialogWindow() {
    val view = LocalView.current
    val window = (view.parent as? DialogWindowProvider)?.window
    SideEffect {
        if (window == null) return@SideEffect
        window.setDimAmount(0f)
        window.setBackgroundDrawableResource(android.R.color.transparent)
        window.isNavigationBarContrastEnforced = false
        WindowCompat.getInsetsController(window, view).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
    }
}

/**
 * Chrome outside the dragged image: fades with the swipe-down and, until the drag has settled, takes
 * no taps, is hidden from accessibility services and cannot be focused or activated from a hardware
 * keyboard (a faded close button must not stay reachable). A control that held focus when the drag
 * began gives it up.
 */
@Composable
private fun DismissFading(dismiss: LightboxDismissState, content: @Composable () -> Unit) {
    val interactive = dismiss.isInteractive
    val focusManager = LocalFocusManager.current
    var hasFocus by remember { mutableStateOf(false) }
    LaunchedEffect(interactive) {
        if (!interactive && hasFocus) focusManager.clearFocus()
    }
    Box(
        modifier = Modifier
            .graphicsLayer { alpha = dismiss.visuals.chromeAlpha }
            .onFocusChanged { hasFocus = it.hasFocus }
            .focusProperties { canFocus = interactive }
            .then(if (interactive) Modifier else Modifier.consumeAllPointerInput().clearAndSetSemantics {}),
    ) {
        content()
    }
}

private fun Modifier.consumeAllPointerInput(): Modifier = pointerInput(Unit) {
    awaitPointerEventScope {
        while (true) {
            awaitPointerEvent(PointerEventPass.Initial).changes.forEach { it.consume() }
        }
    }
}

@Composable
private fun LightboxToolbar(position: Int, count: Int, onDismiss: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        if (count > 1) {
            Text(
                stringResource(R.string.rich_chat_image_counter, position + 1, count),
                style = MaterialTheme.typography.labelLarge,
                color = Color.White.copy(alpha = 0.85f),
            )
        } else {
            Box(Modifier.size(1.dp))
        }
        IconButton(
            onClick = onDismiss,
            modifier = Modifier
                .size(44.dp)
                .clip(CircleShape)
                .background(Color.White.copy(alpha = 0.14f)),
        ) {
            Icon(
                imageVector = PoracodeIcons.Close,
                contentDescription = stringResource(R.string.thread_lifecycle_close),
                tint = Color.White,
            )
        }
    }
}

@Composable
private fun LightboxStrip(
    sources: List<RichImageSource>,
    pageKeys: List<String>,
    selectedIndex: Int,
    hostKey: RichChatHostKey?,
    runtime: RichChatSessionRuntime,
    refreshToken: Int,
    interactive: Boolean,
    onSelect: (Int) -> Unit,
) {
    // Opens with the selected tile at the strip's start edge, which the end inset below makes the center.
    val listState = rememberLazyListState(initialFirstVisibleItemIndex = selectedIndex)
    val density = LocalDensity.current
    val tilePx = with(density) { LIGHTBOX_TILE_SIZE.toPx() }
    // The strip width the tiles were last centered for; null until the first centering.
    var centeredForWidth by remember { mutableStateOf<Int?>(null) }
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val endInset = lightboxStripEndInset(maxWidth)
        val endInsetPx = with(density) { endInset.roundToPx() }
        LaunchedEffect(selectedIndex, endInsetPx) {
            // Centers (not merely reveals) the selected tile once the strip is measured: instantly on
            // open and when the width changes, animated for a selection change.
            val width = snapshotFlow { listState.layoutInfo.viewportSize.width }
                .first { it > 0 }
            val offset = lightboxStripCenterOffset(width.toFloat(), tilePx, endInsetPx.toFloat())
            if (centeredForWidth == width) {
                listState.animateScrollToItem(selectedIndex, offset)
            } else {
                listState.scrollToItem(selectedIndex, offset)
                centeredForWidth = width
            }
        }
        LazyRow(
            state = listState,
            modifier = Modifier
                .fillMaxWidth()
                .padding(vertical = 10.dp),
            contentPadding = PaddingValues(horizontal = endInset),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            itemsIndexed(sources, key = { index, _ -> pageKeys.getOrElse(index) { "tile-$index" } }) { index, itemSource ->
                LightboxThumbnailTile(
                    source = itemSource,
                    hostKey = hostKey,
                    runtime = runtime,
                    refreshToken = refreshToken,
                    selected = index == selectedIndex,
                    interactive = interactive,
                    label = stringResource(R.string.rich_chat_image_position, index + 1, sources.size),
                    onSelect = { onSelect(index) },
                )
            }
        }
    }
}

/**
 * Padding before the first and after the last thumbnail: half the strip minus half a tile, so
 * either end tile can scroll to the exact center of the strip (iOS `endInset(stripWidth:)`), never
 * less than [LIGHTBOX_STRIP_MIN_INSET].
 */
internal fun lightboxStripEndInset(stripWidth: Dp): Dp =
    max(LIGHTBOX_STRIP_MIN_INSET, (stripWidth - LIGHTBOX_TILE_SIZE) / 2)

/**
 * The `scrollToItem` offset, in px, that puts a tile's center at the strip's center. The list lays
 * item 0 out at the content padding ([endInsetPx]) at offset 0, and a positive offset scrolls the
 * item further toward the start, so the leading edge sits at `endInsetPx - offset`; the centered
 * leading edge is `(stripWidthPx - tilePx) / 2`. Zero whenever the inset is the centering inset.
 */
internal fun lightboxStripCenterOffset(stripWidthPx: Float, tilePx: Float, endInsetPx: Float): Int =
    (endInsetPx - (stripWidthPx - tilePx) / 2f).roundToInt()

@Composable
private fun LightboxThumbnailTile(
    source: RichImageSource,
    hostKey: RichChatHostKey?,
    runtime: RichChatSessionRuntime,
    refreshToken: Int,
    selected: Boolean,
    interactive: Boolean,
    label: String,
    onSelect: () -> Unit,
) {
    val cardKey = remember(source, hostKey) { imageCacheKey(hostKey, source, "card") }
    val thumbKey = remember(source, hostKey) { imageCacheKey(hostKey, source, "thumb") }
    var failed by remember(source, hostKey) { mutableStateOf(false) }
    val thumb by produceState<Bitmap?>(
        RichDecodedImageCache.get(cardKey) ?: RichDecodedImageCache.get(thumbKey),
        source,
        cardKey,
        thumbKey,
        refreshToken,
    ) {
        if (value != null) return@produceState
        // A page's successful Retry bumps refreshToken: reload a failed or empty tile, cache first.
        (RichDecodedImageCache.get(cardKey) ?: RichDecodedImageCache.get(thumbKey))?.let {
            value = it
            return@produceState
        }
        val bytes = fetchImageBytes(source, runtime, variant = "card")
        val decoded = bytes?.let {
            withContext(Dispatchers.Default) { decodeSampled(it, MAX_THUMB_BITMAP_DIMENSION) }
        }
        if (decoded == null) {
            failed = true
            return@produceState
        }
        // The 256px decode must never land under the card key: the card and stage read it as the preview.
        RichDecodedImageCache.put(thumbKey, decoded)
        value = decoded
    }
    val shape = RoundedCornerShape(8.dp)
    Box(
        modifier = Modifier
            .size(LIGHTBOX_TILE_SIZE)
            .clip(shape)
            .background(Color.White.copy(alpha = 0.08f))
            .border(
                width = if (selected) 2.dp else 1.dp,
                color = if (selected) Color.White else Color.White.copy(alpha = 0.25f),
                shape = shape,
            )
            .semantics(mergeDescendants = true) {
                contentDescription = label
                this.selected = selected
            }
            .focusProperties { canFocus = interactive }
            .clickable(enabled = interactive, onClick = onSelect),
        contentAlignment = Alignment.Center,
    ) {
        val bitmap = thumb
        if (bitmap != null) {
            Image(
                bitmap = bitmap.asImageBitmap(),
                contentDescription = null,
                modifier = Modifier.fillMaxSize(),
                contentScale = ContentScale.Crop,
            )
        } else if (failed) {
            // A static placeholder, never an endless spinner, once the tile's load has failed.
            Icon(
                imageVector = PoracodeIcons.Image,
                contentDescription = null,
                modifier = Modifier.size(20.dp),
                tint = Color.White.copy(alpha = 0.5f),
            )
        } else {
            CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 1.5.dp, color = Color.White.copy(alpha = 0.6f))
        }
    }
}

internal val LIGHTBOX_TILE_SIZE = 56.dp

/** The least padding at either end of the thumbnail strip. */
internal val LIGHTBOX_STRIP_MIN_INSET = 12.dp

/** Fraction of the page width a slow drag must pass to commit to the next page (the pager default is 0.5). */
private const val LIGHTBOX_SNAP_THRESHOLD = 0.25f
