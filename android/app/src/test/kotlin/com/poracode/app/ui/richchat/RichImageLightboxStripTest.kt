package com.poracode.app.ui.richchat

import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Test

class RichImageLightboxStripTest {
    @Test
    fun endInsetIsHalfTheStripMinusHalfATile() {
        // (390 - 56) / 2: either end tile can reach the center of a phone-width strip.
        assertEquals(167f, lightboxStripEndInset(390.dp).value, 0f)
        assertEquals(172f, lightboxStripEndInset(400.dp).value, 0f)
        assertEquals(482f, lightboxStripEndInset(1020.dp).value, 0f)
    }

    @Test
    fun endInsetNeverDropsBelowTwelveDp() {
        assertEquals(12f, lightboxStripEndInset(60.dp).value, 0f)
        assertEquals(12f, lightboxStripEndInset(56.dp).value, 0f)
        assertEquals(12f, lightboxStripEndInset(0.dp).value, 0f)
        // The crossover: (80 - 56) / 2 is exactly the minimum, and the next dp is the first to exceed it.
        assertEquals(12f, lightboxStripEndInset(80.dp).value, 0f)
        assertEquals(12.5f, lightboxStripEndInset(81.dp).value, 0f)
    }

    @Test
    fun theInsetMatchesTheTileSizeConstants() {
        assertEquals(56f, LIGHTBOX_TILE_SIZE.value, 0f)
        assertEquals(12f, LIGHTBOX_STRIP_MIN_INSET.value, 0f)
    }

    @Test
    fun centeringOffsetIsZeroWhenThePaddingIsTheCenteringInset() {
        val density = 2.75f
        val width = 390f * density
        val tile = 56f * density
        val inset = lightboxStripEndInset(390.dp).value * density

        assertEquals(0, lightboxStripCenterOffset(width, tile, inset))
    }

    @Test
    fun centeringOffsetScrollsPastTheMinimumInsetOnANarrowStrip() {
        // A 60 dp strip is padded 12 dp but would center at 2 dp: the tile must sit 10 dp further left.
        assertEquals(10, lightboxStripCenterOffset(60f, 56f, 12f))
        // -1.5 px rounds up to -1, like Kotlin's roundToInt.
        assertEquals(-1, lightboxStripCenterOffset(11f, 2f, 3f))
    }
}
