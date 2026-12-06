package com.poracode.app.ui.richchat

import androidx.compose.ui.geometry.Offset
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RichImageLightboxDismissTest {
    private val density = 2.75f
    private val maxUpPx = DISMISS_MAX_UP.value * density // 48dp
    private val height = 2000f

    // --- dismissOffset -----------------------------------------------------------------------

    @Test
    fun downwardDragsFollowTheFingerOneToOne() {
        assertEquals(0f, dismissOffset(0f, maxUpPx), 0f)
        assertEquals(1f, dismissOffset(1f, maxUpPx), 0f)
        assertEquals(640f, dismissOffset(640f, maxUpPx), 0f)
        assertEquals(5000f, dismissOffset(5000f, maxUpPx), 0f)
    }

    @Test
    fun upwardDragsStretchAtAQuarterOfTheTravel() {
        assertEquals(-25f, dismissOffset(-100f, maxUpPx), 1e-4f)
        assertEquals(-0.25f, dismissOffset(-1f, maxUpPx), 1e-6f)
    }

    @Test
    fun upwardStretchStopsAtFortyEightDp() {
        assertEquals(-maxUpPx, dismissOffset(-10_000f, maxUpPx), 0f)
        assertEquals(-132f, dismissOffset(-10_000f, maxUpPx), 1e-3f)
        // Exactly at the cap: -528 px of travel is -132 px of stretch, which equals 48 dp at 2.75.
        assertEquals(-maxUpPx, dismissOffset(-528f, maxUpPx), 1e-3f)
        assertTrue(dismissOffset(-527f, maxUpPx) > -maxUpPx)
    }

    // --- dismissProgress ---------------------------------------------------------------------

    @Test
    fun progressIsTheOffsetOverHalfTheHeightClampedToUnit() {
        assertEquals(0f, dismissProgress(0f, height), 0f)
        assertEquals(0.5f, dismissProgress(500f, height), 1e-6f)
        assertEquals(1f, dismissProgress(1000f, height), 1e-6f)
        assertEquals(1f, dismissProgress(2000f, height), 0f)
    }

    @Test
    fun progressIsZeroWhenStretchedUpwardOrUnmeasured() {
        assertEquals(0f, dismissProgress(-48f, height), 0f)
        assertEquals(0f, dismissProgress(300f, 0f), 0f)
        assertEquals(0f, dismissProgress(300f, -10f), 0f)
    }

    // --- window-space drag --------------------------------------------------------------------

    @Test
    fun dragTravelIsTheWindowDeltaFromThePress() {
        assertEquals(Offset(30f, 250f), dismissDragTravel(Offset(100f, 400f), Offset(130f, 650f)))
        assertEquals(Offset(-5f, -12f), dismissDragTravel(Offset(100f, 400f), Offset(95f, 388f)))
        assertEquals(Offset.Zero, dismissDragTravel(Offset(7f, 9f), Offset(7f, 9f)))
    }

    @Test
    fun aMovingLayerDoesNotChangeTheMeasuredTravel() {
        // The page lives in the layer the drag translates down and shrinks about its center; its
        // pointer positions are the finger's window position mapped through that layer.
        val pivotY = 900f
        val startWindow = Offset(540f, 800f)
        var layerOffset = 0f
        var layerScale = 1f
        fun toLocal(window: Offset) = Offset(
            540f + (window.x - 540f) / layerScale,
            pivotY + (window.y - layerOffset - pivotY) / layerScale,
        )
        fun toWindow(local: Offset) = Offset(
            540f + (local.x - 540f) * layerScale,
            pivotY + (local.y - pivotY) * layerScale + layerOffset,
        )
        val startLocal = toLocal(startWindow)
        var naiveDyAtTheEnd = 0f

        for (step in 0..40) {
            val fingerDy = step * 25f
            val finger = Offset(startWindow.x + step * 0.5f, startWindow.y + fingerDy)
            // The sample is hit-tested against the layer as the previous drag event left it.
            val local = toLocal(finger)
            val travel = dismissDragTravel(startWindow, toWindow(local))
            assertEquals("travel y at step $step", fingerDy, travel.y, 1e-2f)
            assertEquals("travel x at step $step", step * 0.5f, travel.x, 1e-2f)
            layerOffset = dismissOffset(travel.y, maxUpPx)
            layerScale = dismissVisuals(dismissProgress(layerOffset, height)).scale
            naiveDyAtTheEnd = local.y - startLocal.y
        }

        // Measured against page-local positions the same drag would have fed the transform back.
        assertTrue("local dy $naiveDyAtTheEnd must not equal the 1000 px of finger travel", naiveDyAtTheEnd < 950f)
    }

    @Test
    fun axisLockIsVerticalDominantOnly() {
        assertTrue(isDismissAxis(Offset(5f, 20f)))
        assertTrue(isDismissAxis(Offset(3f, -9f)))
        assertFalse(isDismissAxis(Offset(20f, 5f)))
        assertFalse(isDismissAxis(Offset(10f, 10f)))
        assertFalse(isDismissAxis(Offset.Zero))
    }

    // --- dismissVisuals ----------------------------------------------------------------------

    @Test
    fun visualsAtRestAreUntouched() {
        val visuals = dismissVisuals(0f)

        assertEquals(1f, visuals.scale, 0f)
        assertEquals(1f, visuals.backdropAlpha, 0f)
        assertEquals(1f, visuals.chromeAlpha, 0f)
    }

    @Test
    fun visualsAtHalfProgressShrinkTheImageAndHideTheChrome() {
        val visuals = dismissVisuals(0.5f)

        assertEquals(0.925f, visuals.scale, 1e-6f)
        assertEquals(0.65f, visuals.backdropAlpha, 1e-6f)
        assertEquals(0f, visuals.chromeAlpha, 0f)
    }

    @Test
    fun visualsAtFullProgressReachTheirFloors() {
        val visuals = dismissVisuals(1f)

        assertEquals(0.85f, visuals.scale, 1e-6f)
        assertEquals(0.3f, visuals.backdropAlpha, 1e-6f)
        assertEquals(0f, visuals.chromeAlpha, 0f)
    }

    @Test
    fun chromeFadesLinearlyAndIsGoneAtAThirdOfTheProgress() {
        assertEquals(0.7f, dismissVisuals(0.1f).chromeAlpha, 1e-6f)
        assertEquals(0f, dismissVisuals(1f / 3f).chromeAlpha, 1e-6f)
    }

    @Test
    fun visualsClampProgressOutsideTheUnitRange() {
        assertEquals(dismissVisuals(0f), dismissVisuals(-0.5f))
        assertEquals(dismissVisuals(1f), dismissVisuals(3f))
    }

    // --- shouldCommitDismiss -----------------------------------------------------------------

    @Test
    fun dragCommitsAtExactlyFifteenPercentOfTheHeight() {
        val threshold = 0.15f * height

        assertTrue(shouldCommitDismiss(threshold, 0f, height, density))
        assertFalse(shouldCommitDismiss(Math.nextDown(threshold), 0f, height, density))
        assertTrue(shouldCommitDismiss(threshold + 1f, 0f, height, density))
    }

    @Test
    fun flickBelowTwentyFourDpDoesNotCommit() {
        val flick = DISMISS_FLICK_VELOCITY_DP_PER_SEC * density

        assertFalse(shouldCommitDismiss(23f * density, flick, height, density))
        assertFalse(shouldCommitDismiss(23f * density, flick * 4f, height, density))
    }

    @Test
    fun flickAtFiveHundredDpPerSecondFromTwentyFourDpCommits() {
        val flick = DISMISS_FLICK_VELOCITY_DP_PER_SEC * density

        assertTrue(shouldCommitDismiss(24f * density, flick, height, density))
        assertTrue(shouldCommitDismiss(24f * density, flick * 2f, height, density))
    }

    @Test
    fun slowerThanFiveHundredDpPerSecondDoesNotCommitBelowTheDistanceThreshold() {
        val flick = DISMISS_FLICK_VELOCITY_DP_PER_SEC * density

        assertFalse(shouldCommitDismiss(100f * density, Math.nextDown(flick), height, density))
        assertFalse(shouldCommitDismiss(100f * density, 0f, height, density))
    }

    @Test
    fun upwardFlicksNeverCommit() {
        assertFalse(shouldCommitDismiss(-10f, -3000f * density, height, density))
        assertFalse(shouldCommitDismiss(0f, 3000f * density, height, density))
    }

    @Test
    fun unmeasuredHeightLeavesOnlyTheFlickPath() {
        val flick = DISMISS_FLICK_VELOCITY_DP_PER_SEC * density

        assertFalse(shouldCommitDismiss(500f, 0f, 0f, density))
        assertTrue(shouldCommitDismiss(500f, flick, 0f, density))
    }

    // --- constants ---------------------------------------------------------------------------

    @Test
    fun animationTimingsMatchTheSharedSpec() {
        assertEquals(200, DISMISS_CLOSE_MILLIS)
        assertEquals(220, DISMISS_SNAP_BACK_MILLIS)
        assertEquals(0.25f, DISMISS_UP_RESISTANCE, 0f)
        assertEquals(0.5f, DISMISS_PROGRESS_HEIGHT_FRACTION, 0f)
        assertEquals(0.15f, DISMISS_COMMIT_HEIGHT_FRACTION, 0f)
        assertEquals(500f, DISMISS_FLICK_VELOCITY_DP_PER_SEC, 0f)
        assertEquals(24f, DISMISS_FLICK_MIN_OFFSET.value, 0f)
        assertEquals(48f, DISMISS_MAX_UP.value, 0f)
    }

    @Test
    fun easingsStartAtZeroAndEndAtOne() {
        assertEquals(0f, DISMISS_CLOSE_EASING.transform(0f), 1e-6f)
        assertEquals(1f, DISMISS_CLOSE_EASING.transform(1f), 1e-6f)
        assertEquals(0f, DISMISS_SNAP_BACK_EASING.transform(0f), 1e-6f)
        assertEquals(1f, DISMISS_SNAP_BACK_EASING.transform(1f), 1e-6f)
    }
}
