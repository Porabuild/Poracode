package com.poracode.app.ui.richchat

import kotlin.math.abs
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class RichImageLightboxLogicTest {
    @Test
    fun decodeTargetKeepsImagesInsideTheBudgetAtNativeSize() {
        assertEquals(3744 to 594, lightboxDecodeTargetSize(3744, 594))
        assertEquals(1 to 1, lightboxDecodeTargetSize(1, 1))
    }

    @Test
    fun decodeTargetScalesOversizedPixelCountsWithinBothLimitsAndKeepsAspect() {
        val (width, height) = lightboxDecodeTargetSize(6000, 4000)

        assertTrue(maxOf(width, height) <= MAX_LIGHTBOX_BITMAP_EDGE)
        assertTrue(width.toLong() * height <= MAX_LIGHTBOX_BITMAP_PIXELS)
        assertTrue(width < 6000 && height < 4000)
        // The 16.7 MP budget is the binding limit here, so most of it is used rather than a smaller edge.
        assertTrue(width.toLong() * height > MAX_LIGHTBOX_BITMAP_PIXELS * 99 / 100)
        assertTrue(abs(height - width * 4000.0 / 6000.0) <= 1.0)
    }

    @Test
    fun decodeTargetCapsTheLongestEdge() {
        val (width, height) = lightboxDecodeTargetSize(20_000, 1_000)

        assertEquals(MAX_LIGHTBOX_BITMAP_EDGE, width)
        assertTrue(abs(height - 1_000 * MAX_LIGHTBOX_BITMAP_EDGE / 20_000.0) <= 1.0)
        assertTrue(width.toLong() * height <= MAX_LIGHTBOX_BITMAP_PIXELS)
    }

    @Test
    fun decodeTargetNeverCollapsesAThinSideToZero() {
        val (width, height) = lightboxDecodeTargetSize(40_000, 1)

        assertEquals(MAX_LIGHTBOX_BITMAP_EDGE, width)
        assertEquals(1, height)
    }

    @Test
    fun pixelBudgetKeepsTheFullPixelCountForEightBitFourChannelBitmaps() {
        assertEquals(16_777_216L, lightboxPixelBudget(4))
        assertEquals(MAX_LIGHTBOX_BITMAP_PIXELS, lightboxPixelBudget(4))
        assertEquals(MAX_LIGHTBOX_BITMAP_PIXELS, lightboxPixelBudget(1))
    }

    @Test
    fun pixelBudgetHalvesForHalfFloatBitmaps() {
        assertEquals(8_388_608L, lightboxPixelBudget(8))
        assertTrue(lightboxPixelBudget(8) * 8 <= MAX_LIGHTBOX_BITMAP_BYTES)
    }

    @Test
    fun pixelBudgetNeverThrowsOrExceedsTheCeilingForNonPositiveBytesPerPixel() {
        assertTrue(lightboxPixelBudget(0) <= MAX_LIGHTBOX_BITMAP_PIXELS)
        assertTrue(lightboxPixelBudget(-4) <= MAX_LIGHTBOX_BITMAP_PIXELS)
    }

    @Test
    fun maxZoomStaysAtTheDefaultForBitmapsSmallerThanTheStage() {
        assertEquals(4f, lightboxMaxZoom(200, 100, 1080f, 1800f, 2.75f), 0f)
    }

    @Test
    fun maxZoomReachesTheCeilingForHugeBitmaps() {
        assertEquals(32f, lightboxMaxZoom(8_192, 4_096, 1080f, 1800f, 2.75f), 0f)
    }

    @Test
    fun maxZoomMatchesTheNativePixelFormulaForMidSizedBitmaps() {
        val bitmapWidth = 3_744
        val bitmapHeight = 594
        val stageWidthPx = 1_032f
        val stageHeightPx = 1_700f
        val density = 2.75f

        val fittedWidthPx = minOf(stageWidthPx, stageHeightPx * bitmapWidth / bitmapHeight)
        val expected = (bitmapWidth / (fittedWidthPx / density) * 2f)

        assertTrue(expected in 4f..32f)
        assertEquals(
            expected,
            lightboxMaxZoom(bitmapWidth, bitmapHeight, stageWidthPx, stageHeightPx, density),
            1e-4f,
        )
    }

    @Test
    fun maxZoomFitsAPortraitBitmapByStageHeight() {
        val bitmapWidth = 1_000
        val bitmapHeight = 4_000
        val stageWidthPx = 1_000f
        val stageHeightPx = 1_000f
        val density = 2f

        // Height binds: fitted width is 1000 * 1000 / 4000 = 250 px = 125 dp.
        val expected = bitmapWidth / (250f / density) * 2f

        assertEquals(
            expected,
            lightboxMaxZoom(bitmapWidth, bitmapHeight, stageWidthPx, stageHeightPx, density),
            1e-4f,
        )
    }

    @Test
    fun maxZoomFallsBackToTheDefaultForNonPositiveInput() {
        assertEquals(4f, lightboxMaxZoom(0, 100, 1080f, 1800f, 2.75f), 0f)
        assertEquals(4f, lightboxMaxZoom(100, 0, 1080f, 1800f, 2.75f), 0f)
        assertEquals(4f, lightboxMaxZoom(4_000, 3_000, 0f, 1800f, 2.75f), 0f)
        assertEquals(4f, lightboxMaxZoom(4_000, 3_000, 1080f, -1f, 2.75f), 0f)
        assertEquals(4f, lightboxMaxZoom(4_000, 3_000, 1080f, 1800f, 0f), 0f)
    }
}
