package com.poracode.app.ui.components

import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Test

class PoracodeHazeTest {

    @Test
    fun frostedGlassUsesStrongerBlurAndOpaqueFloorForTintAndFallback() {
        assertEquals(26.dp, PoracodeGlassBlurRadius)

        assertEquals(0.92f, poracodeGlassTintAlpha(1.0f), 1e-4f)
        assertEquals(0.86f, poracodeGlassTintAlpha(0.92f), 1e-4f)
        assertEquals(0.86f, poracodeGlassTintAlpha(0.80f), 1e-4f)

        assertEquals(1.0f, poracodeGlassFallbackAlpha(1.0f), 1e-4f)
        assertEquals(0.94f, poracodeGlassFallbackAlpha(0.92f), 1e-4f)
        assertEquals(0.94f, poracodeGlassFallbackAlpha(0.80f), 1e-4f)
    }
}
