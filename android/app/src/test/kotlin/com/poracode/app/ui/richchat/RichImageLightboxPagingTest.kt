package com.poracode.app.ui.richchat

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import com.poracode.app.chat.RichImagePathPart
import com.poracode.app.chat.RichRemoteImageRef
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.session.richchat.RichChatHostKey
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class RichImageLightboxPagingTest {
    private val host = RichChatHostKey(ClientConnectionId("00000000-0000-4000-8000-000000000001"), 3L)

    // A 1080x1800 px viewport showing a 1056x704 fitted landscape image (12 px padding each side).
    private val geometry = LightboxZoomGeometry(
        viewport = Size(1080f, 1800f),
        fitted = Size(1056f, 704f),
        maxZoom = 8f,
    )

    private fun assertOffset(expectedX: Float, expectedY: Float, actual: Offset, delta: Float = 1e-3f) {
        assertEquals("x", expectedX, actual.x, delta)
        assertEquals("y", expectedY, actual.y, delta)
    }

    // --- centroid zoom --------------------------------------------------------------------

    @Test
    fun zoomingInAboutTheCentroidMovesTheContentSoThePointStaysUnderIt() {
        val centroid = Offset(100f, 50f)

        val offset = zoomAboutCentroid(Offset.Zero, centroid, oldScale = 1f, newScale = 2f)

        assertOffset(-100f, -50f, offset)
    }

    @Test
    fun theContentPointUnderTheCentroidIsPreservedForArbitraryTransforms() {
        val oldScale = 1.7f
        val newScale = 3.2f
        val offset = Offset(30f, -45f)
        val centroid = Offset(-120f, 80f)

        val next = zoomAboutCentroid(offset, centroid, oldScale, newScale)

        // Content point (relative to the viewport center) that sat under the centroid before and after.
        val before = (centroid - offset) / oldScale
        val after = (centroid - next) / newScale
        assertOffset(before.x, before.y, after)
    }

    @Test
    fun panningWhileZoomingMovesTheContentPointWithTheCentroid() {
        val oldScale = 2f
        val newScale = 2.5f
        val offset = Offset(-40f, 25f)
        val centroid = Offset(60f, -30f)
        val pan = Offset(12f, -8f)

        val next = zoomAboutCentroid(offset, centroid, oldScale, newScale, pan)

        val before = (centroid - offset) / oldScale
        val after = (centroid + pan - next) / newScale
        assertOffset(before.x, before.y, after)
    }

    @Test
    fun zoomingOutBackToOneLandsAtOffsetZero() {
        val centroid = Offset(100f, 50f)
        val zoomedIn = transformLightbox(LightboxTransform(), centroid, 2f, Offset.Zero, geometry)
        assertEquals(2f, zoomedIn.scale, 1e-6f)

        val zoomedOut = transformLightbox(zoomedIn, centroid, 0.5f, Offset.Zero, geometry)

        assertEquals(1f, zoomedOut.scale, 0f)
        assertEquals(Offset.Zero, zoomedOut.offset)
    }

    @Test
    fun zoomingOutBelowOneStillSettlesAtFitWithNoOffset() {
        val start = LightboxTransform(scale = 1.5f, offset = Offset(50f, 0f))

        val next = transformLightbox(start, Offset(30f, 30f), 0.2f, Offset.Zero, geometry)

        assertEquals(LightboxTransform(), next)
    }

    @Test
    fun pinchScaleIsClampedToOneAndTheMaxZoom() {
        val zoomedPastMax = transformLightbox(LightboxTransform(), Offset.Zero, 100f, Offset.Zero, geometry)
        assertEquals(geometry.maxZoom, zoomedPastMax.scale, 0f)

        val belowFit = transformLightbox(LightboxTransform(), Offset.Zero, 0.1f, Offset.Zero, geometry)
        assertEquals(1f, belowFit.scale, 0f)
    }

    @Test
    fun aMaxZoomBelowOneNeverThrowsAndKeepsFitScale() {
        val tiny = geometry.copy(maxZoom = 0.5f)

        assertEquals(1f, transformLightbox(LightboxTransform(), Offset.Zero, 3f, Offset.Zero, tiny).scale, 0f)
    }

    // --- pan clamp ------------------------------------------------------------------------

    @Test
    fun panLimitIsZeroAtFitScale() {
        assertEquals(Offset.Zero, lightboxPanLimit(geometry.fitted, geometry.viewport, 1f))
    }

    @Test
    fun panLimitGrowsWithScaleOnTheAxesThatOverflowTheViewport() {
        // Landscape image: width overflows from 1.03x, height only once 704 * s exceeds 1800.
        val twice = lightboxPanLimit(geometry.fitted, geometry.viewport, 2f)
        assertOffset((1056f * 2f - 1080f) / 2f, 0f, twice)

        val eightTimes = lightboxPanLimit(geometry.fitted, geometry.viewport, 8f)
        assertOffset((1056f * 8f - 1080f) / 2f, (704f * 8f - 1800f) / 2f, eightTimes)
    }

    @Test
    fun panLimitFollowsThePortraitAspectRatio() {
        val portrait = Size(600f, 1056f)

        val limit = lightboxPanLimit(portrait, Size(1080f, 1800f), 4f)

        assertOffset((600f * 4f - 1080f) / 2f, (1056f * 4f - 1800f) / 2f, limit)
    }

    @Test
    fun panIsClampedToTheContentBoundsAndDoesNotDriftPastThem() {
        val zoomed = transformLightbox(LightboxTransform(), Offset.Zero, 2f, Offset.Zero, geometry)

        val dragged = transformLightbox(zoomed, Offset.Zero, 1f, Offset(10_000f, -10_000f), geometry)

        val limit = lightboxPanLimit(geometry.fitted, geometry.viewport, 2f)
        assertOffset(limit.x, 0f, dragged.offset)
        assertEquals(2f, dragged.scale, 1e-6f)
    }

    @Test
    fun clampKeepsOffsetsInsideTheLimitUntouched() {
        assertEquals(Offset(5f, -7f), clampLightboxPan(Offset(5f, -7f), Offset(10f, 10f)))
        assertEquals(Offset(10f, -10f), clampLightboxPan(Offset(50f, -50f), Offset(10f, 10f)))
        assertEquals(Offset.Zero, clampLightboxPan(Offset(50f, -50f), Offset.Zero))
    }

    // --- double tap and geometry ----------------------------------------------------------

    @Test
    fun doubleTapZoomsToTwoAndAHalfFromFitAndBackToFitWhenZoomed() {
        assertEquals(2.5f, lightboxDoubleTapScale(1f, 8f), 0f)
        assertEquals(1f, lightboxDoubleTapScale(2.5f, 8f), 0f)
        assertEquals(1f, lightboxDoubleTapScale(1.02f, 8f), 0f)
    }

    @Test
    fun doubleTapIsCappedByTheMaxZoomAndNearFitCountsAsFit() {
        assertEquals(2f, lightboxDoubleTapScale(1f, 2f), 0f)
        assertEquals(2.5f, lightboxDoubleTapScale(1.005f, 8f), 0f)
        assertFalse(isLightboxZoomed(1.01f))
        assertTrue(isLightboxZoomed(1.011f))
    }

    @Test
    fun fittedSizeScalesByTheBindingAxisAndKeepsAspect() {
        val wide = fittedImageSize(2000, 1000, 1056f, 1776f)
        assertEquals(1056f, wide.width, 1e-3f)
        assertEquals(528f, wide.height, 1e-3f)

        val tall = fittedImageSize(1000, 4000, 1056f, 1000f)
        assertEquals(250f, tall.width, 1e-3f)
        assertEquals(1000f, tall.height, 1e-3f)

        assertEquals(Size.Zero, fittedImageSize(0, 100, 100f, 100f))
    }

    // --- cache keys and page identity -----------------------------------------------------

    @Test
    fun cacheKeysDifferForSourcesWhoseJavaStringHashesCollide() {
        val first = RichImageSource.Local("/tmp/Aa.png")
        val second = RichImageSource.Local("/tmp/BB.png")
        // The old hashCode-based key could not tell these apart.
        assertEquals(first.path.hashCode(), second.path.hashCode())

        assertNotEquals(imageCacheKey(host, first, "full"), imageCacheKey(host, second, "full"))
        assertNotEquals(richImageSourceKey(first), richImageSourceKey(second))
    }

    @Test
    fun cacheKeysAreStableForEqualSourcesAndFollowTheDocumentedFormat() {
        val key = imageCacheKey(host, RichImageSource.Local("/tmp/a.png"), "card")

        assertEquals(key, imageCacheKey(host, RichImageSource.Local("/tmp/a.png"), "card"))
        assertEquals("00000000-0000-4000-8000-000000000001:3:card:local:/tmp/a.png", key)
        assertEquals("null:null:card:local:/tmp/a.png", imageCacheKey(null, RichImageSource.Local("/tmp/a.png"), "card"))
    }

    @Test
    fun cacheKeysSeparateVariantsHostsAndGenerations() {
        val source = RichImageSource.Local("/tmp/a.png")
        val otherGeneration = RichChatHostKey(host.connectionId, host.generation + 1)
        val otherHost = RichChatHostKey(ClientConnectionId("00000000-0000-4000-8000-000000000002"), host.generation)

        val keys = setOf(
            imageCacheKey(host, source, "card"),
            imageCacheKey(host, source, "full"),
            imageCacheKey(host, source, "thumb"),
            imageCacheKey(otherGeneration, source, "card"),
            imageCacheKey(otherHost, source, "card"),
        )
        assertEquals(5, keys.size)
    }

    @Test
    fun inlineSourcesAreIdentifiedByADigestOfTheirValueNotTheValueItself() {
        val value = "data:image/png;base64," + "A".repeat(4_000)
        val key = richImageSourceKey(RichImageSource.Inline(value, "image/png"))

        assertTrue(key.startsWith("inline:"))
        assertEquals("inline:".length + 64, key.length)
        assertEquals(key, richImageSourceKey(RichImageSource.Inline(value, "image/png")))
        assertNotEquals(key, richImageSourceKey(RichImageSource.Inline(value + "A", "image/png")))
    }

    @Test
    fun runtimeSourcesAreIdentifiedByEveryRefFieldWithUnforgeableBoundaries() {
        fun runtime(thread: String, item: String, vararg path: RichImagePathPart) = RichImageSource.Runtime(
            RichRemoteImageRef(thread, item, path.toList(), "image/png", bytes = 10),
        )

        val base = runtime("t", "i", RichImagePathPart.Key("a"), RichImagePathPart.Index(0))
        assertEquals(richImageSourceKey(base), richImageSourceKey(runtime("t", "i", RichImagePathPart.Key("a"), RichImagePathPart.Index(0))))
        assertNotEquals(richImageSourceKey(base), richImageSourceKey(runtime("t", "i", RichImagePathPart.Key("a"), RichImagePathPart.Index(1))))
        assertNotEquals(richImageSourceKey(base), richImageSourceKey(runtime("t", "i", RichImagePathPart.Key("0"), RichImagePathPart.Index(0))))
        assertNotEquals(richImageSourceKey(runtime("a", "bc")), richImageSourceKey(runtime("ab", "c")))
        assertNotEquals(richImageSourceKey(runtime("t", "i", RichImagePathPart.Key("1"))), richImageSourceKey(runtime("t", "i", RichImagePathPart.Index(1))))
    }

    @Test
    fun sourceKindsNeverShareAKeyEvenWithTheSameText() {
        val local = RichImageSource.Local("abc")
        val inline = RichImageSource.Inline("abc", "image/png")

        assertNotEquals(richImageSourceKey(local), richImageSourceKey(inline))
    }

    @Test
    fun pageKeysAreUniqueEvenWhenTheGalleryRepeatsASource() {
        val a = RichImageSource.Local("/tmp/a.png")
        val b = RichImageSource.Local("/tmp/b.png")

        val keys = lightboxPageKeys(listOf(a, b, a, a))

        assertEquals(4, keys.toSet().size)
        assertEquals("0:" + richImageSourceKey(a), keys[0])
        assertEquals("0:" + richImageSourceKey(b), keys[1])
        assertEquals("1:" + richImageSourceKey(a), keys[2])
        assertEquals("2:" + richImageSourceKey(a), keys[3])
        assertEquals(keys, lightboxPageKeys(listOf(a, b, a, a)))
    }

    @Test
    fun pageKeysStayDistinctWhenAnIdentityAlreadyEndsInAnOccurrenceSuffix() {
        // Identities "local:a", "local:a" and "local:a#1": no suffix scheme may merge any two of them.
        val sources = listOf(
            RichImageSource.Local("a"),
            RichImageSource.Local("a"),
            RichImageSource.Local("a#1"),
        )

        val keys = lightboxPageKeys(sources)

        assertEquals(3, keys.toSet().size)
        assertEquals(listOf("0:local:a", "1:local:a", "0:local:a#1"), keys)
        assertEquals(keys, lightboxPageKeys(sources))
        // The collision the old "#occurrence" suffix scheme produced: the second "a" became "a#2".
        val collidingKeys = lightboxPageKeys(
            listOf(RichImageSource.Local("a"), RichImageSource.Local("a"), RichImageSource.Local("a#2")),
        )
        assertEquals(3, collidingKeys.toSet().size)
    }

    // --- page state -----------------------------------------------------------------------

    @Test
    fun startStatePrefersTheFullVariantThenTheCardThenTheInitialPreview() {
        assertEquals(
            LightboxPageState.Showing("full", isOriginal = true),
            lightboxPageStartState("full", "card", "preview", isInitialSource = true),
        )
        assertEquals(
            LightboxPageState.Showing("card", isOriginal = false),
            lightboxPageStartState(null, "card", "preview", isInitialSource = true),
        )
        assertEquals(
            LightboxPageState.Showing("preview", isOriginal = false),
            lightboxPageStartState(null, null, "preview", isInitialSource = true),
        )
        assertSame(LightboxPageState.Loading, lightboxPageStartState<String>(null, null, null, isInitialSource = true))
    }

    @Test
    fun startStateNeverBorrowsTheInitialPreviewForAnotherSource() {
        // Selecting any other image must start at Loading, not at the opened image's bitmap.
        assertSame(
            LightboxPageState.Loading,
            lightboxPageStartState(null, null, "openedCardBitmap", isInitialSource = false),
        )
        // Its own cached card still wins over the missing preview.
        assertEquals(
            LightboxPageState.Showing("ownCard", isOriginal = false),
            lightboxPageStartState(null, "ownCard", "openedCardBitmap", isInitialSource = false),
        )
    }

    @Test
    fun onlyTheCurrentPageLoadsItsOriginalAndEveryOtherPageStaysOnItsCard() {
        assertEquals(LightboxLoadTarget.Original, lightboxLoadTarget(isCurrent = true))
        assertEquals(LightboxLoadTarget.Card, lightboxLoadTarget(isCurrent = false))
    }

    @Test
    fun aPageThatLeavesTheCurrentPositionDropsBackToTheCardTarget() {
        // The page effect is keyed by this target, so the flip cancels an unfinished original load.
        val targets = listOf(true, false, true).map(::lightboxLoadTarget)

        assertEquals(
            listOf(LightboxLoadTarget.Original, LightboxLoadTarget.Card, LightboxLoadTarget.Original),
            targets,
        )
    }

    // A page selected before its card loaded runs the card and the original side by side.

    @Test
    fun theCardShowsWhenItArrivesFirstAndTheOriginalThenReplacesIt() {
        val withCard = lightboxStateAfterCard(LightboxPageState.Loading, "card")
        assertEquals(LightboxPageState.Showing("card", isOriginal = false), withCard)

        assertEquals(
            LightboxPageState.Showing("full", isOriginal = true),
            lightboxStateAfterOriginal(withCard, "full"),
        )
    }

    @Test
    fun aCardThatArrivesAfterTheOriginalIsIgnored() {
        val withOriginal = lightboxStateAfterOriginal(LightboxPageState.Loading, "full")
        assertEquals(LightboxPageState.Showing("full", isOriginal = true), withOriginal)

        assertEquals(withOriginal, lightboxStateAfterCard(withOriginal, "card"))
    }

    @Test
    fun aFailedOriginalKeepsTheCardUnderTheFailureChip() {
        val withCard = lightboxStateAfterCard(LightboxPageState.Loading, "card")

        assertEquals(LightboxPageState.OriginalFailed("card"), lightboxStateAfterOriginal(withCard, null))
    }

    @Test
    fun aCardThatLandsAfterAFailedOriginalStillBecomesTheFallback() {
        val failed = lightboxStateAfterOriginal(LightboxPageState.Loading, null)
        assertEquals(LightboxPageState.OriginalFailed(null), failed)

        assertEquals(LightboxPageState.OriginalFailed("card"), lightboxStateAfterCard(failed, "card"))
    }

    @Test
    fun whenBothTheCardAndTheOriginalFailThePageIsUnavailable() {
        val cardFailed = lightboxStateAfterCard<String>(LightboxPageState.Loading, null)
        assertSame(LightboxPageState.Loading, cardFailed)

        assertEquals(LightboxPageState.OriginalFailed(null), lightboxStateAfterOriginal(cardFailed, null))
    }

    // A neighbor has no original load to settle it, so a failed card must not leave it spinning.

    @Test
    fun aFailedCardOnANonCurrentPageIsUnavailableInsteadOfSpinning() {
        assertSame(
            LightboxPageState.CardFailed,
            lightboxStateAfterCardFailed<String>(LightboxPageState.Loading, isCurrent = false),
        )
    }

    @Test
    fun aFailedCardOnTheCurrentPageWaitsForItsOriginal() {
        val state = lightboxStateAfterCardFailed<String>(LightboxPageState.Loading, isCurrent = true)

        assertSame(LightboxPageState.Loading, state)
        assertEquals(LightboxPageState.OriginalFailed(null), lightboxStateAfterOriginal(state, null))
    }

    @Test
    fun aFailedCardNeverReplacesABitmapThePageAlreadyShows() {
        val showing = LightboxPageState.Showing("card", isOriginal = false)
        val originalFailed = LightboxPageState.OriginalFailed("card")

        assertEquals(showing, lightboxStateAfterCardFailed(showing, isCurrent = false))
        assertEquals(originalFailed, lightboxStateAfterCardFailed(originalFailed, isCurrent = false))
    }

    @Test
    fun aCardFailedPageThatBecomesCurrentStillSettlesOnItsOriginal() {
        val failed = lightboxStateAfterCardFailed<String>(LightboxPageState.Loading, isCurrent = false)

        assertEquals(
            LightboxPageState.Showing("full", isOriginal = true),
            lightboxStateAfterOriginal(failed, "full"),
        )
        assertEquals(LightboxPageState.OriginalFailed(null), lightboxStateAfterOriginal(failed, null))
    }

    @Test
    fun aLoadedCardNotifiesTheStripOnlyWhenARetryRecoveredAFailure() {
        assertTrue(shouldNotifyCardRecovered(LightboxPageState.CardFailed, cardLoaded = true))
        assertTrue(shouldNotifyCardRecovered(LightboxPageState.OriginalFailed<String>(null), cardLoaded = true))
        assertFalse(shouldNotifyCardRecovered(LightboxPageState.Loading, cardLoaded = true))
        assertFalse(shouldNotifyCardRecovered(LightboxPageState.CardFailed, cardLoaded = false))
    }

    // --- zoomed edge handoff --------------------------------------------------------------

    // Pan limit 100 px on x: the content offset ranges over -100 (right edge showing) .. +100 (left edge showing).
    private val limitX = 100f

    @Test
    fun anOutwardLeftwardDragAtTheRightBoundHandsOffToThePager() {
        assertTrue(lightboxDragHandsOffToPager(offsetX = -limitX, limitX = limitX, dragX = -12f, dragY = 3f))
    }

    @Test
    fun anOutwardRightwardDragAtTheLeftBoundHandsOffToThePager() {
        assertTrue(lightboxDragHandsOffToPager(offsetX = limitX, limitX = limitX, dragX = 12f, dragY = -3f))
    }

    @Test
    fun anInwardDragAtABoundPansTheImage() {
        // At the right bound a rightward drag moves the content back into range.
        assertFalse(lightboxDragHandsOffToPager(offsetX = -limitX, limitX = limitX, dragX = 12f, dragY = 3f))
        // At the left bound a leftward drag does.
        assertFalse(lightboxDragHandsOffToPager(offsetX = limitX, limitX = limitX, dragX = -12f, dragY = 3f))
    }

    @Test
    fun aDragAwayFromTheBoundsPansTheImageInBothDirections() {
        assertFalse(lightboxDragHandsOffToPager(offsetX = -40f, limitX = limitX, dragX = -12f, dragY = 3f))
        assertFalse(lightboxDragHandsOffToPager(offsetX = -40f, limitX = limitX, dragX = 12f, dragY = 3f))
        assertFalse(lightboxDragHandsOffToPager(offsetX = 0f, limitX = limitX, dragX = -12f, dragY = 3f))
    }

    @Test
    fun aVerticalDominantOrDiagonalDragAtTheBoundStillPans() {
        assertFalse(lightboxDragHandsOffToPager(offsetX = -limitX, limitX = limitX, dragX = -8f, dragY = 12f))
        assertFalse(lightboxDragHandsOffToPager(offsetX = -limitX, limitX = limitX, dragX = -10f, dragY = 10f))
        assertFalse(lightboxDragHandsOffToPager(offsetX = -limitX, limitX = limitX, dragX = 0f, dragY = 0f))
    }

    @Test
    fun theBoundToleratesAPixelOfFloatingPointDriftButNoMore() {
        assertTrue(lightboxDragHandsOffToPager(offsetX = -limitX + 0.5f, limitX = limitX, dragX = -12f, dragY = 0f))
        assertFalse(lightboxDragHandsOffToPager(offsetX = -limitX + 2f, limitX = limitX, dragX = -12f, dragY = 0f))
    }

    @Test
    fun anImageThatFitsTheWidthHandsEveryHorizontalDragOffAndStillPansVerticalOnes() {
        // Zoomed only vertically (e.g. a tall image): no horizontal room, so sideways drags page.
        assertTrue(lightboxDragHandsOffToPager(offsetX = 0f, limitX = 0f, dragX = -12f, dragY = 2f))
        assertTrue(lightboxDragHandsOffToPager(offsetX = 0f, limitX = 0f, dragX = 12f, dragY = 2f))
        assertFalse(lightboxDragHandsOffToPager(offsetX = 0f, limitX = 0f, dragX = 2f, dragY = 12f))
    }

    @Test
    fun theZoomStateDecidesHandoffFromItsOwnOffsetAndPanLimit() {
        val zoom = LightboxZoomState()
        // At 2x the 1056 px wide image overflows the 1080 px viewport, so the pan limit is 516 px.
        zoom.transformBy(Offset.Zero, Offset.Zero, 2f, geometry)
        val limit = lightboxPanLimit(geometry.fitted, geometry.viewport, 2f).x
        assertEquals(516f, limit, 1e-3f)

        // Centered: panning works in both directions.
        assertFalse(zoom.handsOffToPager(dragX = -12f, dragY = 0f, geometry = geometry))
        assertFalse(zoom.handsOffToPager(dragX = 12f, dragY = 0f, geometry = geometry))

        // Pan to the right bound (the right edge shows): a leftward drag now pages, a rightward one pans.
        zoom.transformBy(Offset.Zero, Offset(-10_000f, 0f), 1f, geometry)
        assertEquals(-limit, zoom.offset.x, 1e-3f)
        assertTrue(zoom.handsOffToPager(dragX = -12f, dragY = 0f, geometry = geometry))
        assertFalse(zoom.handsOffToPager(dragX = 12f, dragY = 0f, geometry = geometry))
    }
}
