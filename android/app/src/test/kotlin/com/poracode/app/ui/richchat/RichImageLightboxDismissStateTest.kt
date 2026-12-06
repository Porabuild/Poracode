package com.poracode.app.ui.richchat

import androidx.compose.runtime.MonotonicFrameClock
import androidx.compose.ui.geometry.Offset
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** A frame clock that ticks 16 ms per frame without waiting, so `animate` runs to its end inside the test. */
private class ImmediateFrameClock : MonotonicFrameClock {
    private var nanos = 0L

    override suspend fun <R> withFrameNanos(onFrame: (Long) -> R): R {
        nanos += 16_000_000L
        return onFrame(nanos)
    }
}

class RichImageLightboxDismissStateTest {
    // --- LightboxDismissState ----------------------------------------------------------------

    private class Harness(scope: TestScope, reducedMotion: Boolean = false) {
        var dismissed = 0
        val state = LightboxDismissState(
            CoroutineScope(scope.coroutineContext + ImmediateFrameClock()),
            reducedMotion,
        ).also {
            it.height = 2000f
            it.density = 1f
            it.onDismiss = { dismissed++ }
        }
    }

    @Test
    fun aShortDragSnapsBackAndNeverDismisses() = runTest {
        val h = Harness(this)

        h.state.onDismissDrag(100f)
        assertEquals(100f, h.state.offset, 0f)
        assertTrue(h.state.isDragging)
        assertFalse(h.state.isInteractive)
        h.state.onDismissEnd(100f, 0f)
        advanceUntilIdle()

        assertEquals(0f, h.state.offset, 0f)
        assertEquals(0, h.dismissed)
        assertFalse(h.state.isDragging)
        assertTrue(h.state.isInteractive)
        assertEquals(1f, h.state.backdropAlpha, 0f)
    }

    @Test
    fun aDragPastTheCommitDistanceClosesToTheHeightAndDismissesOnce() = runTest {
        val h = Harness(this)

        h.state.onDismissDrag(400f)
        h.state.onDismissEnd(400f, 0f)
        advanceUntilIdle()

        assertEquals(1, h.dismissed)
        assertEquals(2000f, h.state.offset, 1e-3f)
        assertEquals(0f, h.state.backdropAlpha, 1e-6f)
        // Late input after the close never re-dismisses or moves the page.
        h.state.onDismissDrag(10f)
        h.state.onDismissEnd(10f, 5000f)
        h.state.onDismissCancel()
        advanceUntilIdle()
        assertEquals(1, h.dismissed)
        assertEquals(2000f, h.state.offset, 1e-3f)
    }

    @Test
    fun aFlickFromTwentyFourDpClosesAndOneFromTwentyThreeSnapsBack() = runTest {
        val flicking = Harness(this)
        flicking.state.onDismissDrag(24f)
        flicking.state.onDismissEnd(24f, DISMISS_FLICK_VELOCITY_DP_PER_SEC)
        advanceUntilIdle()
        assertEquals(1, flicking.dismissed)

        val short = Harness(this)
        short.state.onDismissDrag(23f)
        short.state.onDismissEnd(23f, DISMISS_FLICK_VELOCITY_DP_PER_SEC * 4f)
        advanceUntilIdle()
        assertEquals(0, short.dismissed)
        assertEquals(0f, short.state.offset, 0f)
    }

    @Test
    fun aCancelSnapsBackEvenPastTheCommitDistance() = runTest {
        val h = Harness(this)

        h.state.onDismissDrag(900f)
        h.state.onDismissCancel()
        advanceUntilIdle()

        assertEquals(0, h.dismissed)
        assertEquals(0f, h.state.offset, 0f)
        assertTrue(h.state.isInteractive)
    }

    @Test
    fun upwardDragsStretchAndStopAtFortyEightDp() = runTest {
        val h = Harness(this)

        h.state.onDismissDrag(-5000f)

        assertEquals(-48f, h.state.offset, 0f)
        assertEquals(1f, h.state.visuals.scale, 0f)
        h.state.onDismissEnd(-5000f, -3000f)
        advanceUntilIdle()
        assertEquals(0, h.dismissed)
        assertEquals(0f, h.state.offset, 0f)
    }

    @Test
    fun aNewDragTakesOverFromARunningSnapBack() = runTest {
        val h = Harness(this)
        h.state.onDismissDrag(100f)
        h.state.onDismissEnd(100f, 0f)

        // The snap-back has not run yet: the next drag cancels it and owns the offset.
        h.state.onDismissDrag(250f)
        advanceUntilIdle()

        assertEquals(250f, h.state.offset, 0f)
        assertTrue(h.state.isDragging)
    }

    @Test
    fun visualsFollowTheOffsetAgainstTheMeasuredHeight() = runTest {
        val h = Harness(this)

        h.state.onDismissDrag(1000f)

        assertEquals(0.85f, h.state.visuals.scale, 1e-6f)
        assertEquals(0f, h.state.visuals.chromeAlpha, 0f)
        assertEquals(0.3f, h.state.backdropAlpha, 1e-6f)
    }

    // --- reduced motion ------------------------------------------------------------------------

    @Test
    fun reducedMotionCommitDismissesAtOnceWithoutAnimating() = runTest {
        val h = Harness(this, reducedMotion = true)

        h.state.onDismissDrag(400f)
        h.state.onDismissEnd(400f, 0f)

        // No animation to wait for: nothing was advanced.
        assertEquals(1, h.dismissed)
        assertEquals(2000f, h.state.offset, 0f)
        assertEquals(0f, h.state.backdropAlpha, 0f)
        advanceUntilIdle()
        h.state.onDismissEnd(400f, 5000f)
        assertEquals(1, h.dismissed)
    }

    @Test
    fun reducedMotionFlickDismissesAtOnce() = runTest {
        val h = Harness(this, reducedMotion = true)

        h.state.onDismissDrag(30f)
        h.state.onDismissEnd(30f, DISMISS_FLICK_VELOCITY_DP_PER_SEC)

        assertEquals(1, h.dismissed)
    }

    @Test
    fun reducedMotionSnapBackIsInstant() = runTest {
        val h = Harness(this, reducedMotion = true)

        h.state.onDismissDrag(100f)
        h.state.onDismissEnd(100f, 0f)

        assertEquals(0, h.dismissed)
        assertEquals(0f, h.state.offset, 0f)
        assertTrue(h.state.isInteractive)

        h.state.onDismissDrag(900f)
        h.state.onDismissCancel()

        assertEquals(0, h.dismissed)
        assertEquals(0f, h.state.offset, 0f)
        assertTrue(h.state.isInteractive)
    }

    @Test
    fun theReducedMotionPreferenceCanChangeBetweenGestures() = runTest {
        val h = Harness(this, reducedMotion = false)
        h.state.reducedMotion = true

        h.state.onDismissDrag(1000f)
        h.state.onDismissEnd(1000f, 0f)

        assertEquals(1, h.dismissed)
    }

    // --- release position ----------------------------------------------------------------------

    @Test
    fun releaseTravelComesFromTheUpEventWhenThereIsOne() {
        val start = Offset(540f, 800f)

        // The last move was at 23 px, the finger lifted at 24 px.
        assertEquals(Offset(0f, 24f), dismissReleaseTravel(start, Offset(540f, 823f), Offset(540f, 824f)))
        assertEquals(Offset(3f, -6f), dismissReleaseTravel(start, Offset(540f, 823f), Offset(543f, 794f)))
        // No up position (the gesture ended on a move): the last move decides.
        assertEquals(Offset(0f, 23f), dismissReleaseTravel(start, Offset(540f, 823f), null))
    }

    @Test
    fun aFlickThatLiftsAtTwentyFourDpCommitsEvenThoughTheLastMoveWasAtTwentyThree() = runTest {
        val h = Harness(this)
        val flick = 600f // above the 500 dp/s commit speed at density 1

        h.state.onDismissDrag(23f)
        h.state.onDismissEnd(dismissReleaseTravel(Offset.Zero, Offset(0f, 23f), Offset(0f, 24f)).y, flick)
        advanceUntilIdle()

        assertEquals(1, h.dismissed)
    }

    @Test
    fun aFlickThatLiftsBelowTwentyFourDpSnapsBackEvenThoughTheLastMoveWasAtTwentyFour() = runTest {
        val h = Harness(this)

        h.state.onDismissDrag(24f)
        h.state.onDismissEnd(dismissReleaseTravel(Offset.Zero, Offset(0f, 24f), Offset(0f, 23f)).y, 600f)
        advanceUntilIdle()

        assertEquals(0, h.dismissed)
        assertEquals(0f, h.state.offset, 0f)
    }

    @Test
    fun theReleasePositionAlsoDecidesTheDistanceCommit() = runTest {
        val h = Harness(this)

        // 299 px at the last move is below 15% of 2000; the up event at 300 px reaches it.
        h.state.onDismissDrag(299f)
        h.state.onDismissEnd(300f, 0f)
        advanceUntilIdle()

        assertEquals(1, h.dismissed)
    }

    @Test
    fun aReleaseWithoutAnyDragMoveStillUsesItsOwnTravel() = runTest {
        val h = Harness(this)

        h.state.onDismissEnd(500f, 0f)
        advanceUntilIdle()

        assertEquals(1, h.dismissed)
    }

    // --- chrome reach --------------------------------------------------------------------------

    @Test
    fun theChromeStaysOutOfReachUntilTheSettleEnds() = runTest {
        val h = Harness(this)
        assertTrue(h.state.isInteractive)

        h.state.onDismissDrag(100f)
        assertFalse("while dragging", h.state.isInteractive)
        h.state.onDismissEnd(100f, 0f)
        assertFalse("while the snap-back runs", h.state.isInteractive)
        advanceUntilIdle()
        assertTrue("once settled", h.state.isInteractive)
    }

    @Test
    fun theChromeStaysOutOfReachThroughTheCloseAnimation() = runTest {
        val h = Harness(this)

        h.state.onDismissDrag(400f)
        h.state.onDismissEnd(400f, 0f)
        assertFalse("while the close runs", h.state.isInteractive)
        advanceUntilIdle()
        assertEquals(1, h.dismissed)
        assertFalse("after the close", h.state.isInteractive)
    }

    @Test
    fun aCanceledDragReleasesTheChromeOnlyAfterItSnapsBack() = runTest {
        val h = Harness(this)

        h.state.onDismissDrag(300f)
        h.state.onDismissCancel()
        assertFalse(h.state.isInteractive)
        advanceUntilIdle()
        assertTrue(h.state.isInteractive)
    }
}
