package com.poracode.app.ui.richchat

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import com.poracode.app.chat.RichItemState
import com.poracode.app.chat.RichItemTypes
import com.poracode.app.chat.RichRuntimeItem
import com.poracode.app.chat.RichVisibleTimelineNode
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RichTimelineActivityGroupingTest {
    @Test
    fun mergesConsecutiveSameFileEditsAndKeepsDistinctFilesSeparate() {
        fun fileNode(id: String, path: String) = RichVisibleTimelineNode(
            item = RichRuntimeItem(
                id = id,
                type = RichItemTypes.FILE_CHANGE,
                state = RichItemState.COMPLETED,
                payload = buildJsonObject { put("path", path) },
            ),
            children = emptyList(),
        )
        val merged = collapseConsecutiveFileEdits(
            listOf(
                fileNode("1", "src/App.kt"),
                fileNode("2", "src/App.kt"),
                fileNode("3", "src/Other.kt"),
            ),
        )
        assertEquals(2, merged.size)
        val first = merged[0] as RichActivityGroupEntry.MergedFileEdits
        assertEquals("src/App.kt", first.path)
        assertEquals(2, first.nodes.size)
        assertTrue(merged[1] is RichActivityGroupEntry.Single)
    }

    @Test
    fun extractsDiffPreviewDurationAndTouchedArtifactPaths() {
        val item = RichRuntimeItem(
            id = "fc1",
            type = RichItemTypes.FILE_CHANGE,
            state = RichItemState.COMPLETED,
            payload = buildJsonObject {
                put("filePath", "android/App.kt")
                put("diff", "@@ -1,1 +1,2 @@\n-old\n+new")
                put("durationMs", 1450L)
            },
        )
        val diff = extractToolDiffPreview(item)
        assertNotNull(diff)
        assertEquals("android/App.kt", diff!!.first)
        assertEquals("1.5s", extractActivityDurationLabel(item))
        assertEquals(listOf("android/App.kt"), extractThreadTouchedArtifactPaths(listOf(item)))
    }

    @Test
    fun highlightsAllFindOccurrencesWithCaseSensitivity() {
        val base = AnnotatedString("Foo bar foo FOO")
        val insensitive = applyFindHighlight(base, "foo", matchCase = false, highlightColor = Color.Yellow)
        assertEquals(3, insensitive.spanStyles.size)

        val sensitive = applyFindHighlight(base, "foo", matchCase = true, highlightColor = Color.Yellow)
        assertEquals(1, sensitive.spanStyles.size)
        assertEquals(8, sensitive.spanStyles.first().start)
        assertEquals(11, sensitive.spanStyles.first().end)
    }
}
