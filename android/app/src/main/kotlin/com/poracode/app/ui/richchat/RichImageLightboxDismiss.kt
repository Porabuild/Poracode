package com.poracode.app.ui.richchat

import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.tween
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.unit.dp
import kotlin.math.abs
import kotlin.math.max
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/*
 * Swipe-down-to-close for the lightbox (PWA and iOS parity). Only a one-pointer vertical drag on
 * an unzoomed page takes part: [detectLightboxGestures] reports it through [LightboxDismissCallbacks]
 * and the dialog applies [dismissVisuals] to the pager, the backdrop and the chrome.
 */

/** Upward drags stretch at this fraction of the finger travel... */
internal const val DISMISS_UP_RESISTANCE = 0.25f

/** ...and never past this many dp. */
internal val DISMISS_MAX_UP = 48.dp

/** Progress reaches 1 when the offset is this fraction of the dialog height. */
internal const val DISMISS_PROGRESS_HEIGHT_FRACTION = 0.5f

/** A release commits at this fraction of the dialog height. */
internal const val DISMISS_COMMIT_HEIGHT_FRACTION = 0.15f

/** A flick commits at this downward speed (dp/s)... */
internal const val DISMISS_FLICK_VELOCITY_DP_PER_SEC = 500f

/** ...once the drag has travelled at least this many dp. */
internal val DISMISS_FLICK_MIN_OFFSET = 24.dp

internal const val DISMISS_CLOSE_MILLIS = 200
internal const val DISMISS_SNAP_BACK_MILLIS = 220
internal val DISMISS_CLOSE_EASING = CubicBezierEasing(0.22f, 0.61f, 0.36f, 1f)
internal val DISMISS_SNAP_BACK_EASING = CubicBezierEasing(0.25f, 1f, 0.5f, 1f)

private const val DISMISS_SCALE_LOSS = 0.15f
private const val DISMISS_BACKDROP_LOSS = 0.7f
private const val DISMISS_CHROME_FADE_FACTOR = 3f

/**
 * Finger travel from the press to now, both in window space. The page sits inside the layer the
 * dismiss drag translates and scales, so its own pointer positions move with that layer; window
 * positions ([androidx.compose.ui.layout.LayoutCoordinates.localToWindow]) do not, and neither
 * does this travel.
 */
internal fun dismissDragTravel(startWindow: Offset, currentWindow: Offset): Offset = currentWindow - startWindow

/**
 * Finger travel at the release. The up event carries its own position, which can differ from the
 * last move's (a drag at 23 dp lifts at 24 dp): when there is one ([upWindow]) the release is
 * decided from it, otherwise from the [lastMoveWindow]. All positions are in window space.
 */
internal fun dismissReleaseTravel(startWindow: Offset, lastMoveWindow: Offset, upWindow: Offset?): Offset =
    dismissDragTravel(startWindow, upWindow ?: lastMoveWindow)

/** Axis lock: a drag whose [travel] is vertical-dominant (`|dy| > |dx|`) belongs to dismiss. */
internal fun isDismissAxis(travel: Offset): Boolean = abs(travel.y) > abs(travel.x)

/** Offset in px for a finger travel of [rawDy]: 1:1 downward, damped and capped at [maxUpPx] upward. */
internal fun dismissOffset(rawDy: Float, maxUpPx: Float): Float =
    if (rawDy >= 0f) rawDy else max(rawDy * DISMISS_UP_RESISTANCE, 0f - maxUpPx)

/** Drag progress `0..1`: the offset over half the dialog [height]; zero for an unmeasured dialog. */
internal fun dismissProgress(offset: Float, height: Float): Float =
    if (height <= 0f) 0f else (offset / (DISMISS_PROGRESS_HEIGHT_FRACTION * height)).coerceIn(0f, 1f)

/** What a drag does to the pager [scale], the backdrop (a multiplier) and the chrome alpha. */
internal data class DismissVisuals(val scale: Float, val backdropAlpha: Float, val chromeAlpha: Float)

/** Pager scale `1 - 0.15p`, backdrop multiplier `1 - 0.7p`, chrome alpha `1 - 3p` clamped to `0..1`. */
internal fun dismissVisuals(progress: Float): DismissVisuals {
    val p = progress.coerceIn(0f, 1f)
    return DismissVisuals(
        scale = 1f - DISMISS_SCALE_LOSS * p,
        backdropAlpha = 1f - DISMISS_BACKDROP_LOSS * p,
        chromeAlpha = (1f - DISMISS_CHROME_FADE_FACTOR * p).coerceIn(0f, 1f),
    )
}

/**
 * Whether a release closes the lightbox: the [offset] reached [DISMISS_COMMIT_HEIGHT_FRACTION] of
 * [height], or a downward flick of at least [DISMISS_FLICK_VELOCITY_DP_PER_SEC] has travelled
 * [DISMISS_FLICK_MIN_OFFSET]. [velocityPxPerSec] is positive downward; [density] converts dp to px.
 */
internal fun shouldCommitDismiss(offset: Float, velocityPxPerSec: Float, height: Float, density: Float): Boolean {
    if (height > 0f && offset >= DISMISS_COMMIT_HEIGHT_FRACTION * height) return true
    return velocityPxPerSec >= DISMISS_FLICK_VELOCITY_DP_PER_SEC * density &&
        offset >= DISMISS_FLICK_MIN_OFFSET.value * density
}

/** Page-to-dialog events of one swipe-down drag, all at fit scale with one pointer down. */
internal interface LightboxDismissCallbacks {
    /** The drag locked to dismiss and moved: [dy] is the finger travel since the press (px). */
    fun onDismissDrag(dy: Float)

    /**
     * The finger lifted: [dy] is the travel at the release, from the up event's own position (see
     * [dismissReleaseTravel]), and [velocityY] is px/s, positive downward.
     */
    fun onDismissEnd(dy: Float, velocityY: Float)

    /** A second pointer or another handler took the gesture over: snap back. */
    fun onDismissCancel()
}

/**
 * The dialog's dismiss drag state: the animated [offset] in px, [isDragging], and the close
 * animation, which calls [onDismiss] exactly once. The dialog refreshes [height] (its measured
 * content height), [density] and [onDismiss]; [scope] runs the snap-back and close animations.
 * With [reducedMotion] (the app's remove-animations preference) a commit calls [onDismiss] at once
 * and a snap-back is instant: Compose follows only the animator duration scale, not the transition
 * scale that the preference also covers.
 */
@Stable
internal class LightboxDismissState(
    private val scope: CoroutineScope,
    var reducedMotion: Boolean = false,
) : LightboxDismissCallbacks {
    private var offsetPx by mutableFloatStateOf(0f)
    private var closeFraction by mutableFloatStateOf(0f)
    private var animation: Job? = null
    private var closing = false
    var height by mutableFloatStateOf(0f)
    var density: Float = 1f
    var onDismiss: () -> Unit = {}
    var isDragging by mutableStateOf(false)
        private set
    private var isAnimating by mutableStateOf(false)

    val offset: Float get() = offsetPx
    val visuals: DismissVisuals get() = dismissVisuals(dismissProgress(offsetPx, height))

    /** Opaque black at rest, dimmed by [dismissVisuals] while dragging, then to zero as the close runs. */
    val backdropAlpha: Float get() = visuals.backdropAlpha * (1f - closeFraction)

    /** Whether the chrome outside the drag may take taps: false from the first drag until it has settled. */
    val isInteractive: Boolean get() = !isDragging && !isAnimating

    override fun onDismissDrag(dy: Float) {
        if (closing) return
        animation?.cancel()
        isAnimating = false
        isDragging = true
        offsetPx = dismissOffset(dy, DISMISS_MAX_UP.value * density)
    }

    override fun onDismissEnd(dy: Float, velocityY: Float) {
        if (closing) return
        isDragging = false
        // The release is decided where the finger lifted, which can differ from the last move.
        offsetPx = dismissOffset(dy, DISMISS_MAX_UP.value * density)
        if (shouldCommitDismiss(offsetPx, velocityY, height, density)) close() else snapBack()
    }

    override fun onDismissCancel() {
        if (closing) return
        isDragging = false
        snapBack()
    }

    private fun snapBack() {
        animation?.cancel()
        val from = offsetPx
        if (reducedMotion) {
            offsetPx = 0f
            isAnimating = false
            return
        }
        if (from == 0f) return
        isAnimating = true
        animation = scope.launch {
            animate(from, 0f, animationSpec = tween(DISMISS_SNAP_BACK_MILLIS, easing = DISMISS_SNAP_BACK_EASING)) { value, _ ->
                offsetPx = value
            }
            isAnimating = false
        }
    }

    private fun close() {
        closing = true
        animation?.cancel()
        val from = offsetPx
        val to = max(height, from)
        if (reducedMotion) {
            offsetPx = to
            closeFraction = 1f
            onDismiss()
            return
        }
        isAnimating = true
        animation = scope.launch {
            animate(0f, 1f, animationSpec = tween(DISMISS_CLOSE_MILLIS, easing = DISMISS_CLOSE_EASING)) { fraction, _ ->
                offsetPx = from + (to - from) * fraction
                closeFraction = fraction
            }
            onDismiss()
        }
    }
}
