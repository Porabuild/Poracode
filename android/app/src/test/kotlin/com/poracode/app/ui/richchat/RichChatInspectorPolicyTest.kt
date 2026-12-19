package com.poracode.app.ui.richchat

import com.poracode.app.chat.RichItemState
import com.poracode.app.chat.RichRuntimeItem
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RichChatInspectorPolicyTest {
    @Test
    fun inspectorCapabilityAdaptsAcrossPhoneFoldableAndTablet() {
        val phone = RichChatInspectorCapability.resolve(widthDp = 412f, heightDp = 915f)
        assertFalse(phone.supportsInspector)
        assertFalse(phone.docksInspector)

        val foldable = RichChatInspectorCapability.resolve(widthDp = 673f, heightDp = 841f)
        assertTrue(foldable.supportsInspector)
        assertFalse(foldable.docksInspector)

        val tablet = RichChatInspectorCapability.resolve(widthDp = 1040f, heightDp = 800f)
        assertTrue(tablet.supportsInspector)
        assertTrue(tablet.docksInspector)

        // Large accessibility fontScale (>= 1.5x) degrades from docked to modal overlay
        // instead of removing inspector access completely.
        val largeFontTablet = RichChatInspectorCapability.resolve(
            widthDp = 1040f,
            heightDp = 800f,
            fontScale = 1.5f,
        )
        assertTrue(largeFontTablet.supportsInspector)
        assertFalse(largeFontTablet.docksInspector)

        assertEquals(840f, RichChatInspectorGeometry.MAX_READING_MEASURE_DP)
    }

    @Test
    fun tabLayoutSplitsOverflowWhenPanelIsNarrow() {
        val allTabs = RichChatRightPanelTab.entries
        val narrow = RichChatPanelTabLayout.split(allTabs, widthDp = 340f, reservesExpand = true)
        assertTrue(narrow.inline.size >= 2)
        assertEquals(allTabs.size, narrow.inline.size + narrow.overflow.size)

        val wide = RichChatPanelTabLayout.split(allTabs, widthDp = 440f, reservesExpand = false)
        assertTrue(wide.inline.size >= narrow.inline.size)
    }

    @Test
    fun composerDraftStorePersistsClearsAndTracksPresence() {
        val store = RichChatComposerDraftStore()
        assertFalse(store.hasDraft("conn:1"))
        store.set("conn:1", "hello world")
        assertTrue(store.hasDraft("conn:1"))
        assertEquals("hello world", store.get("conn:1"))
        store.set("conn:1", "   ")
        assertFalse(store.hasDraft("conn:1"))
        store.set("conn:2", "draft")
        store.clear("conn:2")
        assertFalse(store.hasDraft("conn:2"))
    }

    @Test
    fun findMatcherMatchesTextCaseInsensitivelyAndCountsAllOccurrences() {
        val items = listOf(
            RichRuntimeItem(
                id = "m1",
                type = "assistant_message",
                state = RichItemState.COMPLETED,
                streams = mapOf("assistant_text" to "Hello Poracode World poracode"),
            ),
            RichRuntimeItem(
                id = "m2",
                type = "assistant_message",
                state = RichItemState.COMPLETED,
                streams = mapOf("assistant_text" to "Unrelated line"),
            ),
        )
        assertEquals(listOf("m1"), RichChatFindMatcher.matchingItemIds(items, "poracode"))
        assertEquals(emptyList<String>(), RichChatFindMatcher.matchingItemIds(items, "   "))
        assertEquals(2, RichChatFindMatcher.matchingOccurrences(items, "poracode", matchCase = false).size)
        assertEquals(1, RichChatFindMatcher.matchingOccurrences(items, "Poracode", matchCase = true).size)
        assertEquals(0, RichChatFindMatcher.matchingOccurrences(items, "PORACODE", matchCase = true).size)
    }

    @Test
    fun mediaGalleryScrollPlanKeepsPinnedEndAndShiftsUnpinnedPrepends() {
        val base = listOf("a", "b", "c")
        assertEquals(
            RichChatMediaGalleryScrollAction.KeepPosition,
            RichChatMediaGalleryScrollPlan.resolve(
                previousKeys = base,
                nextKeys = base,
                pinnedToEnd = true,
                firstVisibleIndex = 1,
                firstVisibleOffset = 12,
            ),
        )
        assertEquals(
            RichChatMediaGalleryScrollAction.KeepPosition,
            RichChatMediaGalleryScrollPlan.resolve(
                previousKeys = base,
                nextKeys = emptyList(),
                pinnedToEnd = true,
                firstVisibleIndex = 0,
                firstVisibleOffset = 0,
            ),
        )
        assertEquals(
            RichChatMediaGalleryScrollAction.ScrollToEnd(targetIndex = 3),
            RichChatMediaGalleryScrollPlan.resolve(
                previousKeys = base,
                nextKeys = base + "d",
                pinnedToEnd = true,
                firstVisibleIndex = 1,
                firstVisibleOffset = 12,
            ),
        )
        assertEquals(
            RichChatMediaGalleryScrollAction.KeepPosition,
            RichChatMediaGalleryScrollPlan.resolve(
                previousKeys = base,
                nextKeys = base + "d",
                pinnedToEnd = false,
                firstVisibleIndex = 1,
                firstVisibleOffset = 12,
                anchorKey = "b",
            ),
        )
        assertEquals(
            RichChatMediaGalleryScrollAction.ShiftByPrepended(targetIndex = 3, targetOffset = 12),
            RichChatMediaGalleryScrollPlan.resolve(
                previousKeys = base,
                nextKeys = listOf("old1", "old2") + base,
                pinnedToEnd = false,
                firstVisibleIndex = 1,
                firstVisibleOffset = 12,
            ),
        )
        // When Compose's keyed LazyRow already shifted firstVisibleIndex to match anchorKey,
        // the plan must return KeepPosition instead of double-shifting.
        assertEquals(
            RichChatMediaGalleryScrollAction.KeepPosition,
            RichChatMediaGalleryScrollPlan.resolve(
                previousKeys = base,
                nextKeys = listOf("old1", "old2") + base + "d",
                pinnedToEnd = false,
                firstVisibleIndex = 3,
                firstVisibleOffset = 12,
                anchorKey = "b",
            ),
        )
        // When anchorKey is not yet shifted in firstVisibleIndex, align directly to anchorKey.
        assertEquals(
            RichChatMediaGalleryScrollAction.ShiftByPrepended(targetIndex = 3, targetOffset = 12),
            RichChatMediaGalleryScrollPlan.resolve(
                previousKeys = base,
                nextKeys = listOf("old1", "old2") + base + "d",
                pinnedToEnd = false,
                firstVisibleIndex = 1,
                firstVisibleOffset = 12,
                anchorKey = "b",
            ),
        )
        // Absent anchorKey (replaced gallery) leaves scroll position alone.
        assertEquals(
            RichChatMediaGalleryScrollAction.KeepPosition,
            RichChatMediaGalleryScrollPlan.resolve(
                previousKeys = base,
                nextKeys = listOf("x", "y"),
                pinnedToEnd = false,
                firstVisibleIndex = 1,
                firstVisibleOffset = 12,
                anchorKey = "b",
            ),
        )
        // Chronological deduplication keeps the latest occurrence of repeated items.
        assertEquals(
            listOf("b", "c", "a"),
            RichChatMediaGalleryScrollPlan.chronologicalUnique(listOf("a", "b", "c", "a")),
        )
    }
}
