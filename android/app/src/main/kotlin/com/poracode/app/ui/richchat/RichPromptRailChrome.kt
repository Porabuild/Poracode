package com.poracode.app.ui.richchat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.chat.RichItemTypes
import com.poracode.app.chat.RichThreadState
import com.poracode.app.chat.RichTimelineEntry
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

internal data class RichPromptIndexEntry(
    val id: String,
    val text: String,
    val index: Int,
)

@Composable
internal fun RichStickyPromptBar(
    activePrompt: RichPromptIndexEntry,
    totalPrompts: Int,
    onJumpToPrompt: () -> Unit,
    onOpenRail: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    val shape = RoundedCornerShape(PoracodeRadius.contentSurface)
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.listRow)
            .border(1.dp, colors.hairlineSoft, shape)
            .clickable(role = Role.Button, onClick = onJumpToPrompt)
            .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(
            PoracodeIcons.ArrowUpward,
            contentDescription = null,
            modifier = Modifier.size(14.dp),
            tint = colors.muted,
        )
        Text(
            activePrompt.text,
            style = PoracodeTextStyles.rowDescription,
            color = colors.foreground,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Text(
            "${activePrompt.index + 1}/${totalPrompts.coerceAtLeast(1)}",
            style = PoracodeTextStyles.monoMeta,
            color = colors.muted,
            modifier = Modifier
                .clip(RoundedCornerShape(6.dp))
                .background(colors.paneControl)
                .clickable(role = Role.Button, onClick = onOpenRail)
                .padding(horizontal = 6.dp, vertical = 2.dp),
        )
    }
}

@Composable
internal fun RichTimelinePromptRailChrome(
    transcript: RichThreadState,
    entries: List<RichTimelineEntry>,
    headerCount: Int,
    listState: LazyListState,
    scope: CoroutineScope,
    modifier: Modifier = Modifier,
    findBarOpen: Boolean = false,
    openPromptRailSeq: Int = 0,
    content: @Composable (Modifier) -> Unit,
) {
    val promptEntries = remember(transcript.itemsInOrder) {
        transcript.itemsInOrder
            .filter { it.type == RichItemTypes.USER_MESSAGE }
            .mapNotNull { item ->
                RichChatUiLogic.itemText(item).trim().takeIf(String::isNotEmpty)?.let { item.id to it }
            }
            .mapIndexed { idx, (id, text) -> RichPromptIndexEntry(id = id, text = text, index = idx) }
    }
    val promptEntryPositions = remember(entries, promptEntries, headerCount) {
        promptEntries.mapNotNull { prompt ->
            val idx = entries.indexOfFirst { entry -> prompt.id in timelineEntryItemIds(entry) }
            if (idx >= 0) (headerCount + idx) to prompt else null
        }
    }
    val scrolledPastPrompt by remember(promptEntryPositions, listState) {
        derivedStateOf {
            val firstVisible = listState.firstVisibleItemIndex
            promptEntryPositions.lastOrNull { (pos, _) -> pos < firstVisible }
        }
    }
    var showPromptRail by rememberSaveable(transcript.key.threadId) { mutableStateOf(false) }

    LaunchedEffect(openPromptRailSeq) {
        if (openPromptRailSeq > 0 && promptEntries.isNotEmpty()) {
            showPromptRail = true
        }
    }

    if (showPromptRail && promptEntries.isNotEmpty()) {
        RichPromptRailSheet(
            prompts = promptEntries,
            onSelect = { selected ->
                val targetIndex = entries.indexOfFirst { e -> selected.id in timelineEntryItemIds(e) }
                if (targetIndex >= 0) {
                    scope.launch { listState.animateScrollToItem(headerCount + targetIndex) }
                }
            },
            onDismiss = { showPromptRail = false },
        )
    }
    Column(modifier = modifier) {
        val scrolled = scrolledPastPrompt
        if (!findBarOpen && scrolled != null) {
            val (targetPos, prompt) = scrolled
            RichStickyPromptBar(
                activePrompt = prompt,
                totalPrompts = promptEntries.size,
                onJumpToPrompt = { scope.launch { listState.animateScrollToItem(targetPos) } },
                onOpenRail = { showPromptRail = true },
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
            )
        }
        content(Modifier.weight(1f).fillMaxWidth())
    }
}

@Composable
internal fun RichPromptRailSheet(
    prompts: List<RichPromptIndexEntry>,
    onSelect: (RichPromptIndexEntry) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.rich_chat_prompts_title),
    ) {
        LazyColumn(
            Modifier.fillMaxWidth().heightIn(max = 460.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            items(prompts, key = { it.id }) { entry ->
                PoracodeCard(modifier = Modifier.clickable { onDismiss(); onSelect(entry) }) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("#${entry.index + 1}", style = PoracodeTextStyles.monoMeta, color = colors.muted)
                        Text(
                            entry.text,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.foreground,
                            maxLines = 3,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
    }
}
