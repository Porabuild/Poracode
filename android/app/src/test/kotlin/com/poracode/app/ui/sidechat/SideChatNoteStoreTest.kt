package com.poracode.app.ui.sidechat

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SideChatNoteStoreTest {
    @After
    fun tearDown() {
        SideChatNoteStore.clearAllForTests()
    }

    @Test
    fun persistsAndScopesNotesPerThread() {
        assertNull(SideChatNoteStore.add("t1", "   "))
        val first = SideChatNoteStore.add("t1", "  Check migration  ")
        SideChatNoteStore.add("t2", "Other thread note")

        assertEquals(listOf("Check migration"), SideChatNoteStore.notesFor("t1").map { it.prompt })
        assertEquals(listOf("Other thread note"), SideChatNoteStore.notesFor("t2").map { it.prompt })

        SideChatNoteStore.remove("t1", requireNotNull(first).id)
        assertEquals(emptyList<SideChatNote>(), SideChatNoteStore.notesFor("t1").toList())
        assertEquals(1, SideChatNoteStore.notesFor("t2").size)
    }
}
