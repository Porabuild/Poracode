package com.poracode.app.ui.richchat

import java.util.Locale
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RichActivitySummaryHeaderTest {
    @Test
    fun fullSummaryNeedsItsWidthPlusGapAndTrailingChrome() {
        assertTrue(
            fullActivitySummaryFits(
                availableWidthPx = 350,
                fullSummaryWidthPx = 300,
                trailingWidthPx = 44,
                gapPx = 6,
            ),
        )
        assertFalse(
            fullActivitySummaryFits(
                availableWidthPx = 349,
                fullSummaryWidthPx = 300,
                trailingWidthPx = 44,
                gapPx = 6,
            ),
        )
    }

    @Test
    fun narrowWidthFallsBackToTheCompactSummary() {
        assertFalse(
            fullActivitySummaryFits(
                availableWidthPx = 240,
                fullSummaryWidthPx = 420,
                trailingWidthPx = 20,
                gapPx = 6,
            ),
        )
    }

    @Test
    fun compactCountsUseTheResourceLocaleDigitsWithoutGrouping() {
        // ar-EG pins the Arabic-Indic digit set; generic `ar` resolves to
        // Latin digits in this host JVM's locale data.
        val arabic = Locale.forLanguageTag("ar-EG")
        assertEquals("١٢٣٤", formatActivitySummaryCount(1234, arabic))
        assertEquals("٤", formatActivitySummaryCount(4, arabic))
        assertFalse(formatActivitySummaryCount(1234, arabic).contains("٬"))

        assertEquals("1234", formatActivitySummaryCount(1234, Locale.US))
        assertFalse(formatActivitySummaryCount(1234, Locale.US).contains(","))
    }
}
