package com.poracode.app.ui.terminal

import org.junit.Assert.assertEquals
import org.junit.Test

class TerminalMultiTabStateTest {
    @Test
    fun addsSelectsAndClosesTabsKeepingStableNumbersAndActiveTab() {
        var state = TerminalMultiTabState.initial("t1")
        assertEquals(1, state.tabs.size)
        assertEquals("t1", state.activeTabId)
        assertEquals(1, state.activeTab.number)

        // Closing the only remaining tab is a no-op.
        assertEquals(state, state.closeTab("t1"))

        state = state.addTab("t2").addTab("t3")
        assertEquals(listOf(1, 2, 3), state.tabs.map { it.number })
        assertEquals("t3", state.activeTabId)

        state = state.select("t2")
        assertEquals("t2", state.activeTabId)

        // Closing active tab selects the preceding tab cleanly.
        state = state.closeTab("t2")
        assertEquals(listOf("t1", "t3"), state.tabs.map { it.id })
        assertEquals("t1", state.activeTabId)

        // Adding another tab continues monotonically incrementing numbers.
        state = state.addTab("t4")
        assertEquals(4, state.activeTab.number)
    }

    @Test
    fun tracksStartedTabsAcrossSwitchesAndDropsOnClose() {
        var state = TerminalMultiTabState.initial("t1").markStarted("t1")
        assertEquals(setOf("t1"), state.startedTabIds)

        state = state.addTab("t2").markStarted("t2")
        assertEquals(setOf("t1", "t2"), state.startedTabIds)

        // Switching tabs preserves started PTYs so switching back re-attaches without closing.
        state = state.select("t1")
        assertEquals("t1", state.activeTabId)
        assertEquals(setOf("t1", "t2"), state.startedTabIds)

        // Closing a tab drops its started tracking.
        state = state.closeTab("t2")
        assertEquals(setOf("t1"), state.startedTabIds)
    }
}
