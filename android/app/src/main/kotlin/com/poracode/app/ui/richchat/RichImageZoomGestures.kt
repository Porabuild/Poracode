package com.poracode.app.ui.richchat

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculateCentroidSize
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.isSpecified
import androidx.compose.ui.input.pointer.PointerInputScope
import androidx.compose.ui.input.pointer.changedToUp
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.unit.dp
import androidx.compose.ui.util.fastAny
import androidx.compose.ui.util.fastFirstOrNull
import androidx.compose.ui.util.fastForEach
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/** Scale above which a lightbox page counts as zoomed, so panning wins over paging. */
internal const val LIGHTBOX_ZOOMED_THRESHOLD = 1.01f

/** Scale a double tap zooms to from fit, before it is capped by the page's own maximum. */
internal const val LIGHTBOX_DOUBLE_TAP_ZOOM = 2.5f
private const val LIGHTBOX_DOUBLE_TAP_ANIMATION_MILLIS = 200
private val LIGHTBOX_DOUBLE_TAP_SLOP = 48.dp

/** Slack, in px, when deciding that the image already sits at a horizontal pan bound. */
private const val LIGHTBOX_EDGE_EPSILON_PX = 1f

internal fun isLightboxZoomed(scale: Float): Boolean = scale > LIGHTBOX_ZOOMED_THRESHOLD

/**
 * Whether a one-pointer drag on a zoomed page belongs to the pager instead of panning: the drag is
 * horizontal-dominant (`|dragX| > |dragY|`) and the image already sits at its horizontal pan bound
 * in the drag's direction, so panning could not move it any further (outward).
 * [offsetX] is the content's x offset and [limitX] the largest |offset| on that axis
 * ([lightboxPanLimit]); [dragX] and [dragY] are the finger movement up to touch slop. Dragging
 * left (negative [dragX]) pushes the content left, which is blocked at `-limitX` (the image's right
 * edge is showing); dragging right is blocked at `+limitX`. A zero [limitX] (the image fits the
 * width at this zoom) hands every horizontal drag off.
 */
internal fun lightboxDragHandsOffToPager(offsetX: Float, limitX: Float, dragX: Float, dragY: Float): Boolean {
    if (abs(dragX) <= abs(dragY)) return false
    return if (dragX < 0f) {
        offsetX <= 0f - limitX + LIGHTBOX_EDGE_EPSILON_PX
    } else {
        offsetX >= limitX - LIGHTBOX_EDGE_EPSILON_PX
    }
}

/** Scale, then translation of the content in px from the viewport center (the layer's pivot). */
internal data class LightboxTransform(val scale: Float = 1f, val offset: Offset = Offset.Zero)

/**
 * Page geometry in px: the [viewport] the gestures run in, the [fitted] size the bitmap occupies
 * at scale 1, and the highest scale ([maxZoom]) a pinch may reach.
 */
internal data class LightboxZoomGeometry(val viewport: Size, val fitted: Size, val maxZoom: Float)

/** Size of a bitmap fitted inside an [areaWidth] x [areaHeight] area (ContentScale.Fit, which also scales up). */
internal fun fittedImageSize(bitmapWidth: Int, bitmapHeight: Int, areaWidth: Float, areaHeight: Float): Size {
    if (bitmapWidth <= 0 || bitmapHeight <= 0 || areaWidth <= 0f || areaHeight <= 0f) return Size.Zero
    val scale = min(areaWidth / bitmapWidth, areaHeight / bitmapHeight)
    return Size(bitmapWidth * scale, bitmapHeight * scale)
}

/** Geometry for a page whose bitmap is shown inside a viewport with [paddingPx] around the image. */
internal fun lightboxZoomGeometry(
    bitmapWidth: Int,
    bitmapHeight: Int,
    viewport: Size,
    paddingPx: Float,
    density: Float,
): LightboxZoomGeometry {
    val areaWidth = (viewport.width - 2f * paddingPx).coerceAtLeast(0f)
    val areaHeight = (viewport.height - 2f * paddingPx).coerceAtLeast(0f)
    return LightboxZoomGeometry(
        viewport = viewport,
        fitted = fittedImageSize(bitmapWidth, bitmapHeight, areaWidth, areaHeight),
        maxZoom = lightboxMaxZoom(bitmapWidth, bitmapHeight, areaWidth, areaHeight, density),
    )
}

/**
 * Offset after scaling from [oldScale] to [newScale] about [centroid] (relative to the viewport
 * center) while the centroid also moves by [pan]. The content point under the centroid stays
 * under it: `(offset - c) * (newScale / oldScale) + c + pan`.
 */
internal fun zoomAboutCentroid(
    offset: Offset,
    centroid: Offset,
    oldScale: Float,
    newScale: Float,
    pan: Offset = Offset.Zero,
): Offset {
    if (oldScale <= 0f) return offset + pan
    return (offset - centroid) * (newScale / oldScale) + centroid + pan
}

/** Largest |offset| per axis at [scale]: `max(0, (fitted * scale - viewport) / 2)`; zero at scale 1 and below. */
internal fun lightboxPanLimit(fitted: Size, viewport: Size, scale: Float): Offset = Offset(
    max(0f, (fitted.width * scale - viewport.width) / 2f),
    max(0f, (fitted.height * scale - viewport.height) / 2f),
)

internal fun clampLightboxPan(offset: Offset, limit: Offset): Offset = Offset(
    // `0f - limit` rather than `-limit`, so a zero limit gives +0f and never a negative zero.
    offset.x.coerceIn(0f - limit.x, limit.x),
    offset.y.coerceIn(0f - limit.y, limit.y),
)

/** Scale and offset after clamping the pan to the content bounds; scale 1 always settles at offset zero. */
internal fun settleLightboxTransform(scale: Float, offset: Offset, geometry: LightboxZoomGeometry): LightboxTransform {
    if (scale <= 1f) return LightboxTransform()
    val limit = lightboxPanLimit(geometry.fitted, geometry.viewport, scale)
    return LightboxTransform(scale, clampLightboxPan(offset, limit))
}

/** Applies one pinch/pan step about [centroid]: the scale stays within `1..maxZoom` and the pan within bounds. */
internal fun transformLightbox(
    current: LightboxTransform,
    centroid: Offset,
    zoomChange: Float,
    pan: Offset,
    geometry: LightboxZoomGeometry,
): LightboxTransform {
    val newScale = (current.scale * zoomChange).coerceIn(1f, geometry.maxZoom.coerceAtLeast(1f))
    val offset = zoomAboutCentroid(current.offset, centroid, current.scale, newScale, pan)
    return settleLightboxTransform(newScale, offset, geometry)
}

/** Double tap target: back to fit when zoomed, otherwise [LIGHTBOX_DOUBLE_TAP_ZOOM] capped by [maxZoom]. */
internal fun lightboxDoubleTapScale(currentScale: Float, maxZoom: Float): Float =
    if (isLightboxZoomed(currentScale)) 1f else min(LIGHTBOX_DOUBLE_TAP_ZOOM, maxZoom).coerceAtLeast(1f)

/** Per-page zoom state; each pager page owns one, so zoom never leaks between images. */
@Stable
internal class LightboxZoomState {
    var scale by mutableFloatStateOf(1f)
        private set
    var offset by mutableStateOf(Offset.Zero)
        private set
    private var animation: Job? = null

    fun reset() {
        animation?.cancel()
        applyTransform(LightboxTransform())
    }

    fun cancelAnimation() {
        animation?.cancel()
    }

    /** Whether a one-pointer drag of ([dragX], [dragY]) hands off to the pager from the current transform. */
    fun handsOffToPager(dragX: Float, dragY: Float, geometry: LightboxZoomGeometry): Boolean =
        lightboxDragHandsOffToPager(
            offsetX = offset.x,
            limitX = lightboxPanLimit(geometry.fitted, geometry.viewport, scale).x,
            dragX = dragX,
            dragY = dragY,
        )

    /** One pinch/pan step; [centroid] is relative to the viewport center. */
    fun transformBy(centroid: Offset, pan: Offset, zoomChange: Float, geometry: LightboxZoomGeometry) {
        animation?.cancel()
        applyTransform(transformLightbox(LightboxTransform(scale, offset), centroid, zoomChange, pan, geometry))
    }

    /** Double tap at [tap] (relative to the viewport center): animates between fit and the tap zoom. */
    fun animateDoubleTap(scope: CoroutineScope, tap: Offset, geometry: LightboxZoomGeometry) {
        animation?.cancel()
        val start = LightboxTransform(scale, offset)
        val target = lightboxDoubleTapScale(start.scale, geometry.maxZoom)
        animation = scope.launch {
            fun settleAt(nextScale: Float) = applyTransform(
                settleLightboxTransform(
                    nextScale,
                    zoomAboutCentroid(start.offset, tap, start.scale, nextScale),
                    geometry,
                ),
            )
            Animatable(0f).animateTo(1f, tween(LIGHTBOX_DOUBLE_TAP_ANIMATION_MILLIS)) {
                settleAt(start.scale + (target - start.scale) * value)
            }
            settleAt(target)
        }
    }

    private fun applyTransform(transform: LightboxTransform) {
        scale = transform.scale
        offset = transform.offset
    }
}

/**
 * Pinch, pan and double-tap handling for one lightbox page.
 *
 * Gesture ownership: events are consumed only when this page owns them, so the pager above
 * (which sees each event after this child) pages on everything else. Ownership is decided once
 * per gesture, at the first movement past touch slop, and then kept.
 * - Two or more pointers: pinch about the centroid; consumed once past touch slop.
 * - One pointer while [isZoomed]: pan and consume, unless [handsOffToPager] says that first movement
 *   leaves the image at its horizontal pan bound (see [lightboxDragHandsOffToPager]). Then nothing
 *   is consumed for the rest of the gesture, so the pager takes the drag.
 * - One pointer at fit scale: a drag whose first movement past slop is vertical-dominant (`|dy| > |dx|`)
 *   locks to dismiss and is consumed, reported through [dismiss] (see [LightboxDismissCallbacks]);
 *   a second pointer or another handler taking over cancels it. Any other drag is never consumed,
 *   so a horizontal drag reaches the pager. The axis lock, the drag distance and the release
 *   velocity are measured in window space ([toWindow]): the dismiss drag moves and scales this
 *   page's own layer, so page-local positions would feed the transform back into the drag.
 * - A pointer the pager already consumed cancels the gesture.
 * A quick second tap near the first (neither moved nor consumed) reports [onDoubleTap].
 * Positions passed to [onTransform] and [onDoubleTap] are in the page's own coordinates.
 */
internal suspend fun PointerInputScope.detectLightboxGestures(
    isZoomed: () -> Boolean,
    handsOffToPager: (dragX: Float, dragY: Float) -> Boolean,
    onGestureStart: () -> Unit,
    onTransform: (centroid: Offset, pan: Offset, zoomChange: Float) -> Unit,
    onDoubleTap: (position: Offset) -> Unit,
    dismiss: LightboxDismissCallbacks? = null,
    toWindow: (local: Offset) -> Offset = { it },
) {
    val doubleTapSlopPx = LIGHTBOX_DOUBLE_TAP_SLOP.toPx()
    var lastTapUptime = 0L
    var lastTapPosition = Offset.Unspecified
    awaitEachGesture {
        val down = awaitFirstDown(requireUnconsumed = false)
        onGestureStart()
        val touchSlop = viewConfiguration.touchSlop
        val isSecondTap = lastTapPosition.isSpecified &&
            down.uptimeMillis - lastTapUptime in
            viewConfiguration.doubleTapMinTimeMillis..viewConfiguration.doubleTapTimeoutMillis &&
            (down.position - lastTapPosition).getDistance() <= doubleTapSlopPx
        var zoom = 1f
        var pan = Offset.Zero
        var pastTouchSlop = false
        var multiTouch = false
        var handedOff = false
        var canceled = false
        var dismissing = false
        var dismissDone = false
        val velocity = VelocityTracker()
        val startWindow = toWindow(down.position)
        var lastMoveWindow = startWindow
        var upWindow: Offset? = null
        var upUptime = down.uptimeMillis
        try {
            velocity.addPosition(down.uptimeMillis, startWindow)
            do {
                val event = awaitPointerEvent()
                canceled = event.changes.fastAny { it.isConsumed }
                if (canceled) break
                if (event.changes.count { it.pressed } > 1) multiTouch = true
                event.changes.fastForEach { if (it.changedToUp()) upUptime = it.uptimeMillis }
                val dragChange = event.changes.fastFirstOrNull { it.id == down.id }
                val dragTravel = dragChange?.let {
                    val window = toWindow(it.position)
                    velocity.addPosition(it.uptimeMillis, window)
                    if (it.pressed) lastMoveWindow = window else upWindow = window
                    dismissDragTravel(startWindow, window)
                } ?: Offset.Zero
                if (!handedOff) {
                    if (!pastTouchSlop) {
                        zoom *= event.calculateZoom()
                        pan += event.calculatePan()
                        val zoomMotion = abs(1f - zoom) * event.calculateCentroidSize(useCurrent = false)
                        if (zoomMotion > touchSlop || pan.getDistance() > touchSlop) {
                            pastTouchSlop = true
                            // Decided once, on the first movement past slop: later events never reclaim it.
                            handedOff = !multiTouch && isZoomed() && handsOffToPager(pan.x, pan.y)
                            dismissing = dismiss != null && !multiTouch && !isZoomed() && isDismissAxis(dragTravel)
                        }
                    }
                    if (dismissing && dismiss != null) {
                        if (multiTouch) {
                            // A second finger: the dismiss drag snaps back and the pinch below takes over.
                            dismissing = false
                            dismissDone = true
                            dismiss.onDismissCancel()
                        } else if (dragChange != null && dragChange.pressed) {
                            dismiss.onDismissDrag(dragTravel.y)
                            event.changes.fastForEach { if (it.positionChanged()) it.consume() }
                        }
                    }
                    if (pastTouchSlop && !handedOff && (multiTouch || isZoomed())) {
                        val zoomChange = event.calculateZoom()
                        val panChange = event.calculatePan()
                        if (zoomChange != 1f || panChange != Offset.Zero) {
                            onTransform(event.calculateCentroid(useCurrent = false), panChange, zoomChange)
                        }
                        event.changes.fastForEach { if (it.positionChanged()) it.consume() }
                    }
                }
            } while (event.changes.fastAny { it.pressed })
            if (dismissing && dismiss != null) {
                dismissDone = true
                if (canceled) {
                    dismiss.onDismissCancel()
                } else {
                    // Decided from the up event's own position and velocity, not the last move's.
                    val release = dismissReleaseTravel(startWindow, lastMoveWindow, upWindow)
                    dismiss.onDismissEnd(release.y, velocity.calculateVelocity().y)
                }
            }
        } finally {
            // The gesture's coroutine was cancelled mid-drag (the page left composition): settle the drag.
            if (dismissing && !dismissDone) dismiss?.onDismissCancel()
        }
        val isTap = !canceled && !pastTouchSlop && !multiTouch &&
            upUptime - down.uptimeMillis < viewConfiguration.longPressTimeoutMillis
        when {
            isTap && isSecondTap -> {
                lastTapPosition = Offset.Unspecified
                onDoubleTap(down.position)
            }
            isTap -> {
                lastTapUptime = upUptime
                lastTapPosition = down.position
            }
            else -> lastTapPosition = Offset.Unspecified
        }
    }
}
