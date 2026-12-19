package com.poracode.app.ui.browsermirror

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.browsermirror.BrowserTab
import com.poracode.app.session.browsermirror.BrowserMirrorController
import com.poracode.app.session.browsermirror.BrowserMirrorUiState
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun BrowserTabList(
    state: BrowserMirrorUiState,
    controller: BrowserMirrorController,
    modifier: Modifier,
    vertical: Boolean,
) {
    val tabs = state.browser.tabs
    if (vertical) {
        Column(
            modifier.verticalScroll(rememberScrollState()).padding(8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            tabs.forEachIndexed { index, tab ->
                BrowserTabChip(tab, index, tabs, state, controller, vertical = true)
            }
        }
    } else {
        Row(
            modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 8.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            tabs.forEachIndexed { index, tab ->
                BrowserTabChip(tab, index, tabs, state, controller, vertical = false)
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun BrowserTabChip(
    tab: BrowserTab,
    index: Int,
    tabs: List<BrowserTab>,
    state: BrowserMirrorUiState,
    controller: BrowserMirrorController,
    vertical: Boolean,
) {
    val selected = tab.tabId == state.browser.activeTabId
    val selectedText = stringResource(R.string.browser_mirror_selected_tab)
    val colors = PoracodeTheme.colors
    var menuExpanded by remember(tab.tabId) { mutableStateOf(false) }
    val previousTab = tabs.getOrNull(index - 1)
    val nextTab = tabs.getOrNull(index + 1)
    val tabDescription = if (selected) {
        tab.title.ifBlank { tab.url } + " ($selectedText)"
    } else {
        tab.title.ifBlank { tab.url }
    }
    val onActivate = {
        controller.launchCommand(BrowserMirrorUiAction.Activate(tab.tabId).toCommand())
    }
    val onLongPress: (() -> Unit)? = if (previousTab != null || nextTab != null) {
        { menuExpanded = true }
    } else {
        null
    }

    Box {
        if (vertical) {
            PoracodeListRow(
                selected = selected,
                onClick = onActivate,
                onLongClick = onLongPress,
                modifier = Modifier.semantics { contentDescription = tabDescription },
            ) {
                Text(
                    tab.title.ifBlank { stringResource(R.string.browser_mirror_untitled_tab) },
                    style = MaterialTheme.typography.labelLarge,
                    color = if (selected) colors.foreground else colors.muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                IconButton(
                    onClick = {
                        controller.launchCommand(BrowserMirrorUiAction.Close(tab.tabId).toCommand())
                    },
                    modifier = Modifier.size(36.dp),
                ) {
                    Icon(
                        PoracodeIcons.Close,
                        contentDescription = stringResource(R.string.browser_mirror_close_tab),
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
        } else {
            val shape = RoundedCornerShape(PoracodeRadius.contentSurface)
            Row(
                modifier = Modifier
                    .heightIn(min = 40.dp)
                    .widthIn(max = 220.dp)
                    .clip(shape)
                    .background(if (selected) colors.rowActive else colors.listRow)
                    .border(1.dp, colors.hairline, shape)
                    .combinedClickable(
                        onClick = onActivate,
                        onLongClick = onLongPress,
                    )
                    .semantics { contentDescription = tabDescription }
                    .padding(start = 12.dp, end = 2.dp, top = 4.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    tab.title.ifBlank { stringResource(R.string.browser_mirror_untitled_tab) },
                    style = MaterialTheme.typography.labelMedium,
                    color = if (selected) colors.foreground else colors.muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                IconButton(
                    onClick = {
                        controller.launchCommand(BrowserMirrorUiAction.Close(tab.tabId).toCommand())
                    },
                    modifier = Modifier.size(36.dp),
                ) {
                    Icon(
                        PoracodeIcons.Close,
                        contentDescription = stringResource(R.string.browser_mirror_close_tab),
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
        }
        DropdownMenu(expanded = menuExpanded, onDismissRequest = { menuExpanded = false }) {
            if (previousTab != null) {
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.browser_mirror_move_left)) },
                    onClick = {
                        menuExpanded = false
                        controller.launchCommand(
                            BrowserMirrorUiAction.Move(tab.tabId, previousTab.tabId, before = true).toCommand(),
                        )
                    },
                )
            }
            if (nextTab != null) {
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.browser_mirror_move_right)) },
                    onClick = {
                        menuExpanded = false
                        controller.launchCommand(
                            BrowserMirrorUiAction.Move(tab.tabId, nextTab.tabId, before = false).toCommand(),
                        )
                    },
                )
            }
        }
    }
}
