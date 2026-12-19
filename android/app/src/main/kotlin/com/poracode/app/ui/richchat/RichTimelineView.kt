package com.poracode.app.ui.richchat

import android.icu.text.MeasureFormat
import android.icu.text.NumberFormat
import android.icu.util.Measure
import android.icu.util.MeasureUnit
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.chat.RichCompletedTurn
import com.poracode.app.chat.RichItemState
import com.poracode.app.chat.RichThreadState
import com.poracode.app.chat.RichTimeline
import com.poracode.app.chat.RichTimelineEntry
import com.poracode.app.chat.RichTimelineProjectionCache
import com.poracode.app.chat.RichVisibleTimelineNode
import com.poracode.app.protocol.richchat.WorkflowViewPlan
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.richchat.RichImagePrefetchTarget
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

/**
 * Conversation transcript in the PWA's chat language: user prompts in a bordered
 * bubble, assistant prose without chrome, tool activity as quiet one-line rows,
 * find-match scrolling & highlighting, and per-thread scroll state.
 */
@Composable
fun RichTimelineView(
    transcript: RichThreadState,
    olderCursor: Int?,
    olderTurnsCursor: String?,
    loadingOlder: Boolean,
    runtime: RichChatSessionRuntime,
    onLoadOlder: () -> Unit,
    canMutate: Boolean,
    onTruncateItem: (String) -> Unit,
    revertableItemIds: Set<String>,
    onRevertItem: (String) -> Unit,
    onForkItem: ((String) -> Unit)? = null,
    forkBoundaryItemId: String? = null,
    modifier: Modifier = Modifier,
    backdrop: Modifier = Modifier,
    bottomOverlayClearance: Dp = 0.dp,
    contentPadding: PaddingValues = PaddingValues(start = 12.dp, top = 8.dp, end = 12.dp, bottom = 16.dp),
    threadKey: String = transcript.key.threadId,
    activeFindMatchItemId: String? = null,
    findQuery: String = "",
    findMatchCase: Boolean = false,
    findBarOpen: Boolean = false,
    openPromptRailSeq: Int = 0,
    onAskInSideChat: ((String) -> Unit)? = null,
) {
    val projectionCache = remember(transcript.key) { RichTimelineProjectionCache() }
    val projection = remember(transcript.itemsInOrder) { projectionCache.project(transcript.itemsInOrder) }
    val entries = projection.visibleEntries
    val displayedTurns = remember(transcript.completedTurns, projection) {
        RichTimeline.resolveCompletedTurnAnchors(transcript.completedTurns, projection)
    }
    val timeFormatter = remember { DateFormat.getTimeInstance(DateFormat.SHORT) }
    val lastVisibleItemId = entries.lastOrNull()?.let { entry ->
        when (entry) {
            is RichTimelineEntry.Item -> entry.node.item.id
            is RichTimelineEntry.Group -> entry.members.lastOrNull()?.item?.id
        }
    }
    val canTruncateItem: (String) -> Boolean = { itemId ->
        RichChatUiLogic.canTruncate(itemId, lastVisibleItemId)
    }
    val colors = PoracodeTheme.colors
    val boundaryTurnIndex = transcript.completedTurns.indexOfFirst { it.anchorItemId == forkBoundaryItemId }
    val displayedBoundary = displayedTurns.getOrNull(boundaryTurnIndex)?.anchorItemId ?: forkBoundaryItemId
    val boundaryIndex = transcript.itemsInOrder.indexOfFirst { it.id == forkBoundaryItemId }
    val inheritedIds = if (forkBoundaryItemId == null) emptySet() else {
        transcript.itemsInOrder.take(if (boundaryIndex < 0) transcript.itemsInOrder.size else boundaryIndex + 1)
            .map { it.id }.toSet()
    }
    val listState = rememberSaveable(threadKey, saver = LazyListState.Saver) { LazyListState() }
    val timelineDescription = stringResource(R.string.rich_chat_timeline_description)
    var initialScrollComplete by rememberSaveable(threadKey) { mutableStateOf(false) }
    val hasOlder = olderCursor != null || olderTurnsCursor != null
    val headerCount = if (hasOlder || loadingOlder) 1 else 0

    LaunchedEffect(threadKey, entries.size, headerCount, initialScrollComplete) {
        if (!initialScrollComplete && entries.isNotEmpty()) {
            listState.scrollToItem(headerCount + entries.size)
            initialScrollComplete = true
        }
    }
    LaunchedEffect(activeFindMatchItemId, entries, headerCount) {
        val targetId = activeFindMatchItemId ?: return@LaunchedEffect
        val entryIndex = entries.indexOfFirst { entry -> targetId in timelineEntryAllItemIds(entry) }
        if (entryIndex >= 0) {
            listState.animateScrollToItem(headerCount + entryIndex)
        }
    }
    LaunchedEffect(listState, olderCursor, olderTurnsCursor, loadingOlder) {
        snapshotFlow { listState.firstVisibleItemIndex }
            .distinctUntilChanged()
            .collect { index ->
                if (index <= 1 && hasOlder && !loadingOlder) onLoadOlder()
            }
    }

    val forkFooter: @Composable (RichTimelineEntry) -> Unit = { entry ->
        val rootIds = timelineEntryItemIds(entry)
        val displayedTurn = displayedTurns.firstOrNull { it.anchorItemId in rootIds }
        val rawAnchor = displayedTurn?.let { displayed ->
            transcript.completedTurns.firstOrNull {
                it.startedAtEpochMs == displayed.startedAtEpochMs
            }?.anchorItemId
        }
        if (rawAnchor != null && onForkItem != null) {
            MessageActionButton(
                icon = PoracodeIcons.CallSplit,
                label = stringResource(R.string.rich_chat_fork_action),
                onClick = { onForkItem(rawAnchor) },
            )
        }
        if (displayedBoundary != null && displayedBoundary in rootIds) {
            Row(
                Modifier.padding(vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                HorizontalDivider(Modifier.weight(1f), color = colors.separator)
                Text(
                    stringResource(R.string.rich_chat_fork_boundary),
                    style = PoracodeTextStyles.rowDescription,
                    color = colors.muted,
                )
                HorizontalDivider(Modifier.weight(1f), color = colors.separator)
            }
        }
    }

    val advisoryState by runtime.advisory.state.collectAsStateWithLifecycle()
    val advisoryScope = rememberCoroutineScope()
    var activeWorkflowPlan by remember(threadKey) { mutableStateOf<WorkflowViewPlan?>(null) }
    val activeThreadId = transcript.key.threadId
    val galleryImages = remember(transcript.itemsInOrder) {
        transcript.itemsInOrder.flatMap { RichChatUiLogic.images(it) }
    }
    LaunchedEffect(transcript.key, galleryImages.size) {
        runtime.media.prefetchNewestImages(
            galleryImages.mapNotNull {
                when (it) {
                    is RichImageSource.Local -> RichImagePrefetchTarget.Local(it.path)
                    is RichImageSource.Runtime -> RichImagePrefetchTarget.Runtime(it.ref)
                    is RichImageSource.Inline -> null
                }
            },
        )
    }
    activeWorkflowPlan?.let { RichWorkflowViewerSheet(plan = it, onDismiss = { activeWorkflowPlan = null }) }
    RichTimelinePromptRailChrome(
        transcript = transcript,
        entries = entries,
        headerCount = headerCount,
        listState = listState,
        scope = advisoryScope,
        modifier = modifier,
        findBarOpen = findBarOpen,
        openPromptRailSeq = openPromptRailSeq,
    ) { innerModifier ->
        CompositionLocalProvider(
            LocalRichChatImageGallery provides galleryImages,
            LocalRichChatFindHighlight provides RichChatFindHighlight(findQuery, findMatchCase),
        ) {
            RichTimelineScrollContainer(listState, initialScrollComplete, innerModifier, bottomOverlayClearance) {
                LazyColumn(
                    modifier = backdrop.fillMaxSize().semantics { contentDescription = timelineDescription },
                    state = listState,
                    contentPadding = contentPadding,
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (hasOlder || loadingOlder) {
                        item(key = "older") {
                            TextButton(onClick = onLoadOlder, enabled = !loadingOlder, modifier = Modifier.fillMaxWidth()) {
                                Text(
                                    stringResource(if (loadingOlder) R.string.rich_chat_loading_older else R.string.rich_chat_load_older),
                                    color = colors.muted,
                                )
                            }
                        }
                    }
                    entries.forEach { entry ->
                        when (entry) {
                            is RichTimelineEntry.Item -> item(key = entry.node.item.id) {
                                val turnTimestamp = completedTurnTimestamp(entry, displayedTurns, timeFormatter)
                                Column {
                                    RichTimelineAdvisoryChrome(
                                        item = entry.node.item,
                                        advisoryState = advisoryState,
                                        onOpenWorkflow = { activeWorkflowPlan = it },
                                        onLoadFull = {
                                            advisoryScope.launch {
                                                runtime.advisory.loadDeferredHistoryItem(activeThreadId, entry.node.item.id)
                                            }
                                        },
                                    ) { resolvedItem ->
                                        val node = if (resolvedItem === entry.node.item) entry.node else entry.node.copy(item = resolvedItem)
                                        RichTimelineNode(
                                            node = node,
                                            runtime = runtime,
                                            canMutate = canMutate && entry.node.item.id !in inheritedIds,
                                            onTruncateItem = onTruncateItem,
                                            revertableItemIds = revertableItemIds,
                                            onRevertItem = onRevertItem,
                                            canTruncateItem = canTruncateItem,
                                            depth = 0,
                                            highlightedItemId = activeFindMatchItemId,
                                            onAskInSideChat = onAskInSideChat,
                                            timestampLabel = turnTimestamp,
                                            trailingActions = { forkFooter(entry) },
                                        )
                                    }
                                    workedForLabel(entry, displayedTurns)?.let { label ->
                                        Text(label, Modifier.padding(top = 2.dp), style = PoracodeTextStyles.rowDescription, color = colors.muted)
                                    }
                                }
                            }
                            is RichTimelineEntry.Group -> item(key = entry.stableId) {
                                Column {
                                    RichTimelineGroup(
                                        group = entry,
                                        runtime = runtime,
                                        canMutate = canMutate && entry.members.all { it.item.id !in inheritedIds },
                                        onTruncateItem = onTruncateItem,
                                        revertableItemIds = revertableItemIds,
                                        onRevertItem = onRevertItem,
                                        canTruncateItem = canTruncateItem,
                                        highlightedItemId = activeFindMatchItemId,
                                        onAskInSideChat = onAskInSideChat,
                                    )
                                    Row(verticalAlignment = Alignment.CenterVertically) { forkFooter(entry) }
                                    workedForLabel(entry, displayedTurns)?.let { label ->
                                        Text(label, Modifier.padding(top = 2.dp), style = PoracodeTextStyles.rowDescription, color = colors.muted)
                                    }
                                }
                            }
                        }
                    }
                    item(key = "bottom-space") { Spacer(Modifier.height(8.dp)) }
                }
            }
        }
    }
}

/** Collapsed activity summary with live-tail auto-expand, same-file edit merging, and 8-row preview cap. */
@Composable
private fun RichTimelineGroup(
    group: RichTimelineEntry.Group,
    runtime: RichChatSessionRuntime,
    canMutate: Boolean,
    onTruncateItem: (String) -> Unit,
    revertableItemIds: Set<String>,
    onRevertItem: (String) -> Unit,
    canTruncateItem: (String) -> Boolean,
    highlightedItemId: String?,
    onAskInSideChat: ((String) -> Unit)? = null,
) {
    val colors = PoracodeTheme.colors
    val hasRunningMembers = group.members.any { it.item.state != RichItemState.COMPLETED }
    var userOverride by rememberSaveable(group.stableId) { mutableStateOf<Boolean?>(null) }
    var showAllRows by rememberSaveable(group.stableId) { mutableStateOf(false) }
    val containsMatch = highlightedItemId != null && highlightedItemId in timelineEntryAllItemIds(group)
    LaunchedEffect(containsMatch) {
        if (containsMatch) {
            userOverride = true
            showAllRows = true
        }
    }
    val expanded = userOverride ?: hasRunningMembers
    val summary = remember(group.members) { activitySummarySegments(group.members) }
    val groupedRows = remember(group.members) { collapseConsecutiveFileEdits(group.members) }
    val visibleRows = if (showAllRows || groupedRows.size <= ACTIVITY_GROUP_PREVIEW_LIMIT) {
        groupedRows
    } else {
        groupedRows.take(ACTIVITY_GROUP_PREVIEW_LIMIT)
    }
    val description = stringResource(R.string.rich_chat_activity_group, group.members.size)
    val toggleLabel = stringResource(
        if (expanded) R.string.rich_chat_collapse_activity else R.string.rich_chat_expand_activity,
    )
    Column(Modifier.fillMaxWidth()) {
        RichActivitySummaryHeader(
            summary = summary,
            hasRunningMembers = hasRunningMembers,
            expanded = expanded,
            description = description,
            toggleLabel = toggleLabel,
            onClick = { userOverride = !expanded },
        )
        AnimatedVisibility(expanded) {
            Row(Modifier.padding(start = 8.dp, top = 2.dp).height(IntrinsicSize.Min)) {
                Box(Modifier.padding(start = 6.dp, end = 10.dp).width(1.dp).fillMaxHeight().background(colors.separator))
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    visibleRows.forEach { row ->
                        when (row) {
                            is RichActivityGroupEntry.Single -> RichTimelineNode(
                                node = row.node, runtime = runtime, canMutate = canMutate,
                                onTruncateItem = onTruncateItem, revertableItemIds = revertableItemIds,
                                onRevertItem = onRevertItem, canTruncateItem = canTruncateItem,
                                depth = 0, highlightedItemId = highlightedItemId,
                                onAskInSideChat = onAskInSideChat,
                            )
                            is RichActivityGroupEntry.MergedFileEdits -> RichMergedFileEditsRow(
                                path = row.path,
                                nodes = row.nodes,
                                runtime = runtime,
                                highlightedItemId = highlightedItemId,
                            )
                        }
                    }
                    if (!showAllRows && groupedRows.size > ACTIVITY_GROUP_PREVIEW_LIMIT) {
                        Text(
                            text = stringResource(R.string.rich_chat_show_all_rows, groupedRows.size),
                            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Medium),
                            color = colors.muted,
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .clickable(role = Role.Button) { showAllRows = true }
                                .padding(horizontal = 8.dp, vertical = 4.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun RichTimelineNode(
    node: RichVisibleTimelineNode,
    runtime: RichChatSessionRuntime,
    canMutate: Boolean,
    onTruncateItem: (String) -> Unit,
    revertableItemIds: Set<String>,
    onRevertItem: (String) -> Unit,
    canTruncateItem: (String) -> Boolean,
    depth: Int,
    highlightedItemId: String? = null,
    onAskInSideChat: ((String) -> Unit)? = null,
    timestampLabel: String? = null,
    trailingActions: (@Composable () -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier.fillMaxWidth().padding(start = (depth * 12).dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        RichTimelineItem(
            item = node.item, runtime = runtime, canMutate = canMutate,
            onTruncateItem = onTruncateItem, revertableItemIds = revertableItemIds,
            onRevertItem = onRevertItem, trailingActions = trailingActions,
            canTruncateItem = canTruncateItem,
            isFindMatch = highlightedItemId != null && highlightedItemId == node.item.id,
            onAskInSideChat = onAskInSideChat,
            timestampLabel = timestampLabel,
        )
        node.children.forEach { entry ->
            when (entry) {
                is RichTimelineEntry.Item -> RichTimelineNode(
                    entry.node, runtime, canMutate, onTruncateItem, revertableItemIds,
                    onRevertItem, canTruncateItem, depth + 1, highlightedItemId, onAskInSideChat,
                )
                is RichTimelineEntry.Group -> RichTimelineGroup(
                    entry, runtime, canMutate, onTruncateItem, revertableItemIds,
                    onRevertItem, canTruncateItem, highlightedItemId, onAskInSideChat,
                )
            }
        }
    }
}

internal fun timelineEntryItemIds(entry: RichTimelineEntry): List<String> = when (entry) {
    is RichTimelineEntry.Item -> listOf(entry.node.item.id)
    is RichTimelineEntry.Group -> entry.members.map { it.item.id }
}

private fun timelineEntryAllItemIds(entry: RichTimelineEntry): Set<String> = buildSet {
    fun collectNode(node: RichVisibleTimelineNode) {
        add(node.item.id)
        node.children.forEach { child ->
            when (child) {
                is RichTimelineEntry.Item -> collectNode(child.node)
                is RichTimelineEntry.Group -> child.members.forEach(::collectNode)
            }
        }
    }
    when (entry) {
        is RichTimelineEntry.Item -> collectNode(entry.node)
        is RichTimelineEntry.Group -> entry.members.forEach(::collectNode)
    }
}

private fun completedTurnTimestamp(
    entry: RichTimelineEntry,
    displayedTurns: List<RichCompletedTurn>,
    formatter: DateFormat,
): String? {
    val itemIds = timelineEntryItemIds(entry)
    val turn = displayedTurns.firstOrNull { it.anchorItemId in itemIds } ?: return null
    val epochMs: Long = (turn.endedAtEpochMs.takeIf { it > 0L } ?: turn.startedAtEpochMs).takeIf { it > 0L } ?: return null
    return formatter.format(Date(epochMs))
}

@Composable
private fun workedForLabel(
    entry: RichTimelineEntry,
    displayedTurns: List<RichCompletedTurn>,
): String? {
    val itemIds = timelineEntryItemIds(entry)
    val turn = displayedTurns.firstOrNull { it.isDisplayable && it.anchorItemId in itemIds } ?: return null
    val parts = RichChatUiLogic.completedTurnDurationParts(turn.durationMs) ?: return null
    val locale = LocalConfiguration.current.locales[0]
    val formatted = MeasureFormat.getInstance(
        locale,
        MeasureFormat.FormatWidth.NARROW,
        NumberFormat.getIntegerInstance(locale),
    ).formatMeasures(
        *parts.map { (value, unit) ->
            Measure(
                value,
                when (unit) {
                    RichChatUiLogic.RichDurationUnit.Hour -> MeasureUnit.HOUR
                    RichChatUiLogic.RichDurationUnit.Minute -> MeasureUnit.MINUTE
                    RichChatUiLogic.RichDurationUnit.Second -> MeasureUnit.SECOND
                },
            )
        }.toTypedArray(),
    )
    return stringResource(R.string.rich_chat_worked_for, formatted)
}
