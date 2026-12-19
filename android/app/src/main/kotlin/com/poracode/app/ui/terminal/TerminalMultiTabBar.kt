package com.poracode.app.ui.terminal

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

data class TerminalTabEntry(
    val id: String,
    val number: Int,
)

/**
 * Pure state machine for concurrent multi-tab project terminals: tracks active tab,
 * monotonic tab numbering, and which tab IDs already own a live PTY on the host so
 * switching tabs re-attaches (`watch`) instead of destroying running shells.
 */
data class TerminalMultiTabState(
    val tabs: List<TerminalTabEntry>,
    val activeTabId: String,
    val nextNumber: Int,
    val startedTabIds: Set<String> = emptySet(),
) {
    val activeTab: TerminalTabEntry
        get() = tabs.firstOrNull { it.id == activeTabId } ?: tabs.first()

    fun select(tabId: String): TerminalMultiTabState =
        if (tabs.any { it.id == tabId }) copy(activeTabId = tabId) else this

    fun markStarted(tabId: String): TerminalMultiTabState =
        if (tabs.any { it.id == tabId }) copy(startedTabIds = startedTabIds + tabId) else this

    fun addTab(newId: String): TerminalMultiTabState {
        val entry = TerminalTabEntry(id = newId, number = nextNumber)
        return copy(
            tabs = tabs + entry,
            activeTabId = entry.id,
            nextNumber = nextNumber + 1,
        )
    }

    fun closeTab(tabId: String): TerminalMultiTabState {
        if (tabs.size <= 1) return this
        val removedIndex = tabs.indexOfFirst { it.id == tabId }
        if (removedIndex < 0) return this
        val remaining = tabs.filterNot { it.id == tabId }
        val nextActive = if (activeTabId == tabId) {
            remaining[(removedIndex - 1).coerceAtLeast(0)].id
        } else {
            activeTabId
        }
        return copy(
            tabs = remaining,
            activeTabId = nextActive,
            startedTabIds = startedTabIds - tabId,
        )
    }

    companion object {
        fun initial(firstId: String = "shell-1"): TerminalMultiTabState = TerminalMultiTabState(
            tabs = listOf(TerminalTabEntry(id = firstId, number = 1)),
            activeTabId = firstId,
            nextNumber = 2,
        )

        val Saver = listSaver<TerminalMultiTabState, Any>(
            save = { state ->
                buildList {
                    add(state.activeTabId)
                    add(state.nextNumber)
                    add(state.tabs.size)
                    state.tabs.forEach { tab ->
                        add(tab.id)
                        add(tab.number)
                    }
                    state.startedTabIds.forEach(::add)
                }
            },
            restore = { raw ->
                if (raw.size < 5) return@listSaver initial()
                val activeId = raw[0] as? String ?: return@listSaver initial()
                val nextNum = raw[1] as? Int ?: 2
                val count = raw[2] as? Int ?: return@listSaver initial()
                val entries = mutableListOf<TerminalTabEntry>()
                var i = 3
                repeat(count) {
                    if (i + 1 < raw.size) {
                        val id = raw[i] as? String
                        val num = raw[i + 1] as? Int
                        if (id != null && num != null) entries += TerminalTabEntry(id, num)
                    }
                    i += 2
                }
                val started = buildSet {
                    while (i < raw.size) {
                        (raw[i] as? String)?.let(::add)
                        i += 1
                    }
                }
                if (entries.isEmpty()) initial() else TerminalMultiTabState(entries, activeId, nextNum, started)
            },
        )
    }
}

@Composable
internal fun TerminalMultiTabBar(
    tabs: List<TerminalTabEntry>,
    activeTabId: String,
    canOperate: Boolean,
    onSelect: (String) -> Unit,
    onAdd: () -> Unit,
    onClose: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 8.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier
                .weight(1f)
                .horizontalScroll(rememberScrollState()),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            tabs.forEach { tab ->
                val selected = tab.id == activeTabId
                PoracodeTagChip(
                    text = stringResource(R.string.terminal_tab_label, tab.number),
                    icon = PoracodeIcons.Terminal,
                    selected = selected,
                    onClick = { onSelect(tab.id) },
                )
            }
        }
        if (tabs.size > 1) {
            PoracodeIconButton(
                icon = PoracodeIcons.Close,
                contentDescription = stringResource(R.string.terminal_tab_close),
                enabled = canOperate,
                tint = colors.muted,
                onClick = { onClose(activeTabId) },
            )
        }
        PoracodeIconButton(
            icon = PoracodeIcons.Add,
            contentDescription = stringResource(R.string.terminal_tab_new),
            enabled = canOperate,
            tint = colors.foreground,
            onClick = onAdd,
        )
    }
}
