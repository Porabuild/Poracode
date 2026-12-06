package com.poracode.app.chat

import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RichHandoffSummaryTest {
    @Test
    fun formatsTopLevelItemsAndSkipsChildren() {
        val summary = RichHandoffSummary.transcriptSummary(
            listOf(
                message("u1", RichItemTypes.USER_MESSAGE, "Fix the crash"),
                message("a1", RichItemTypes.ASSISTANT_MESSAGE, "Found it"),
                message("child", RichItemTypes.ASSISTANT_MESSAGE, "nested", parent = "a1"),
                RichRuntimeItem(
                    id = "f1",
                    type = "file_change",
                    state = RichItemState.COMPLETED,
                    payload = buildJsonObject {
                        put("path", JsonPrimitive("src/App.kt"))
                        put("changeKind", JsonPrimitive("update"))
                    },
                ),
            ),
            sourceLabel = "Claude Code",
        )
        requireNotNull(summary)
        assertTrue(summary.startsWith("Context captured from the Claude Code transcript"))
        assertTrue(summary.contains("User:\nFix the crash"))
        assertTrue(summary.contains("Assistant:\nFound it"))
        assertTrue(summary.contains("File update: src/App.kt"))
        assertFalseContains(summary, "nested")
    }

    @Test
    fun emptyTranscriptHasNoSummary() {
        assertNull(RichHandoffSummary.transcriptSummary(emptyList(), "Codex"))
    }

    @Test
    fun promptPrefixWrapsTheSummary() {
        assertEquals(
            "[Context from previous claude session]\n\nSUMMARY\n\n",
            RichHandoffSummary.promptPrefix("claude", "SUMMARY"),
        )
        assertNull(RichHandoffSummary.promptPrefix("claude", null))
    }

    @Test
    fun blankNoteLaunchesTheHiddenDefaultPromptAfterTheContext() {
        for (blank in listOf("", "   ", "\n\t ")) {
            val launch = RichHandoffSummary.launchPrompt("claude", "SUMMARY", blank)
            assertEquals(
                "[Context from previous claude session]\n\nSUMMARY\n\n" +
                    RichHandoffSummary.DEFAULT_PROMPT,
                launch.prompt,
            )
            assertTrue("blank note '$blank' must be automatic", launch.automatic)
        }
        assertEquals(
            RichHandoffSummary.DEFAULT_PROMPT,
            RichHandoffSummary.launchPrompt("claude", null, "").prompt,
        )
    }

    @Test
    fun typedNoteIsTrimmedAndStaysVisible() {
        val launch = RichHandoffSummary.launchPrompt("claude", "SUMMARY", "  fix the tests \n")
        assertEquals("[Context from previous claude session]\n\nSUMMARY\n\nfix the tests", launch.prompt)
        assertFalse(launch.automatic)
        assertEquals("fix the tests", RichHandoffSummary.launchPrompt("claude", null, " fix the tests ").prompt)
    }

    @Test
    fun automaticUserMessagesStayInTheContext() {
        // An automatic prompt can embed transferred context, so a repeat handoff must keep it.
        val summary = RichHandoffSummary.transcriptSummary(
            listOf(
                message("u1", RichItemTypes.USER_MESSAGE, "Fix the crash"),
                message("auto", RichItemTypes.USER_MESSAGE, RichHandoffSummary.DEFAULT_PROMPT, automatic = true),
                message("a1", RichItemTypes.ASSISTANT_MESSAGE, "Found it", automatic = true),
            ),
            sourceLabel = "Claude Code",
        )
        requireNotNull(summary)
        assertTrue(summary.contains("User:\nFix the crash"))
        assertTrue(summary.contains("User:\n${RichHandoffSummary.DEFAULT_PROMPT}"))
        assertTrue(summary.contains("Assistant:\nFound it"))
        val kept = RichHandoffSummary.transcriptSummary(
            listOf(message("u2", RichItemTypes.USER_MESSAGE, "Keep me", automatic = false)),
            sourceLabel = "Codex",
        )
        assertTrue(requireNotNull(kept).contains("User:\nKeep me"))
        val only = RichHandoffSummary.transcriptSummary(
            listOf(message("auto", RichItemTypes.USER_MESSAGE, "carried context", automatic = true)),
            sourceLabel = "Codex",
        )
        assertTrue(requireNotNull(only).contains("User:\ncarried context"))
    }

    private fun assertFalseContains(haystack: String, needle: String) {
        assertTrue("expected no '$needle' in summary", !haystack.contains(needle))
    }

    private fun message(
        id: String,
        type: String,
        text: String,
        parent: String? = null,
        automatic: Boolean? = null,
    ): RichRuntimeItem = RichRuntimeItem(
        id = id,
        type = type,
        state = RichItemState.COMPLETED,
        payload = buildJsonObject {
            automatic?.let { put("automatic", JsonPrimitive(it)) }
            put(
                "content",
                buildJsonArray {
                    add(buildJsonObject {
                        put("kind", JsonPrimitive("text"))
                        put("text", JsonPrimitive(text))
                    })
                },
            )
        },
        parentItemId = parent,
    )
}
