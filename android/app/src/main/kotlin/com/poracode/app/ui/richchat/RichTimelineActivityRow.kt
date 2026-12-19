package com.poracode.app.ui.richchat

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.material3.HorizontalDivider
import com.poracode.app.ui.theme.PoracodeRadius
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.chat.McpAppPresentation
import com.poracode.app.chat.RichItemState
import com.poracode.app.chat.RichItemTypes
import com.poracode.app.chat.RichRuntimeItem
import com.poracode.app.chat.RichVisibleTimelineNode
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.ui.theme.GeistMono
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * One quiet activity line (icon, single-line title, duration badge, spinner while running)
 * that expands to structured diffs, full tool output, images, or an embedded MCP app.
 */
@Composable
internal fun RichActivityRow(item: RichRuntimeItem, text: String, runtime: RichChatSessionRuntime) {
    val colors = PoracodeTheme.colors
    val advisoryState by runtime.advisory.state.collectAsStateWithLifecycle()
    val resolvedItem = advisoryState.fullItemsByItemId[item.id] ?: item
    val resolvedText = if (resolvedItem === item) text else RichChatUiLogic.itemText(resolvedItem)
    val isDeferred = resolvedItem.detailsDeferred == true ||
        (resolvedItem.payload as? JsonObject)?.get("detailsDeferred") == JsonPrimitive(true)
    val needsDeferredFetch = isDeferred && resolvedItem.id !in advisoryState.fullItemsByItemId
    val mcpApp = if (resolvedItem.parentItemId == null) McpAppPresentation.from(resolvedItem) else null
    val images = RichChatUiLogic.images(resolvedItem)
    val planBody = RichChatUiLogic.planToolBody(resolvedItem)
    val diffPreview = remember(resolvedItem) { extractToolDiffPreview(resolvedItem) }
    val durationLabel = remember(resolvedItem) { extractActivityDurationLabel(resolvedItem) }
    val isError = resolvedItem.type == RichItemTypes.ERROR
    val isReasoning = resolvedItem.type == RichItemTypes.REASONING
    val expandedByDefault = isError || resolvedItem.type == RichItemTypes.PLAN || resolvedItem.type == RichItemTypes.GOAL
    var expanded by rememberSaveable(resolvedItem.id) { mutableStateOf(expandedByDefault) }
    val threadId = runtime.chat.state.collectAsStateWithLifecycle().value.selection?.threadId
    val scope = rememberCoroutineScope()
    LaunchedEffect(expanded, needsDeferredFetch, threadId, resolvedItem.id) {
        if (expanded && needsDeferredFetch && !threadId.isNullOrEmpty() &&
            resolvedItem.id !in advisoryState.loadingItemIds &&
            resolvedItem.id !in advisoryState.failedItemIds
        ) {
            runtime.advisory.loadDeferredHistoryItem(threadId, resolvedItem.id)
        }
    }
    val typeLabel = itemTypeLabel(resolvedItem.type)
    val title = RichChatUiLogic.activityTitle(resolvedItem).ifBlank { typeLabel }
    val typePrefix = typeLabel.takeIf { resolvedItem.type in TYPE_PREFIXED_ACTIVITIES && title != typeLabel }
    val hasDetails = needsDeferredFetch || mcpApp != null || images.isNotEmpty() || planBody != null ||
        diffPreview != null || resolvedText.trim() != title.trim()
    val tint = if (isError) colors.danger else colors.muted
    val titleStyle = when (resolvedItem.type) {
        RichItemTypes.COMMAND_EXECUTION -> PoracodeTextStyles.monoSummary.copy(fontSize = 12.sp)
        RichItemTypes.REASONING -> MaterialTheme.typography.bodySmall.copy(fontSize = 13.sp, fontStyle = FontStyle.Italic)
        else -> MaterialTheme.typography.bodySmall.copy(fontSize = 13.sp)
    }
    val displayTitle: AnnotatedString = if (typePrefix != null) {
        buildAnnotatedString {
            withStyle(
                SpanStyle(
                    color = colors.foreground.copy(alpha = if (isReasoning) 0.72f else 0.85f),
                    fontSize = 13.sp,
                    fontStyle = if (isReasoning) FontStyle.Italic else FontStyle.Normal,
                ),
            ) { append(typePrefix) }
            withStyle(SpanStyle(color = tint, fontStyle = if (isReasoning) FontStyle.Italic else FontStyle.Normal)) {
                append(" · $title")
            }
        }
    } else {
        AnnotatedString(title)
    }

    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier
                .clip(RoundedCornerShape(8.dp))
                .then(if (hasDetails) Modifier.clickable(role = Role.Button) { expanded = !expanded } else Modifier)
                .heightIn(min = 32.dp)
                .padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(activityIcon(activityIconKey(resolvedItem)), null, Modifier.size(13.dp), tint)
            Text(
                displayTitle,
                modifier = Modifier.weight(1f, fill = false),
                style = titleStyle,
                color = tint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (durationLabel != null) {
                Text(
                    durationLabel,
                    style = PoracodeTextStyles.monoMeta,
                    color = colors.muted.copy(alpha = 0.8f),
                )
            }
            if (resolvedItem.state != RichItemState.COMPLETED) {
                CircularProgressIndicator(
                    Modifier.size(11.dp),
                    strokeWidth = 1.5.dp,
                    color = colors.muted,
                    trackColor = Color.Transparent,
                )
            }
            if (hasDetails) {
                Icon(
                    if (expanded) PoracodeIcons.ExpandLess else PoracodeIcons.ExpandMore,
                    contentDescription = stringResource(
                        if (expanded) R.string.rich_chat_collapse_activity else R.string.rich_chat_expand_activity,
                    ),
                    modifier = Modifier.size(14.dp),
                    tint = colors.muted,
                )
            }
        }
        AnimatedVisibility(expanded && hasDetails) {
            Column(
                Modifier
                    .padding(start = 10.dp, top = 2.dp, bottom = 4.dp)
                    .fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                HorizontalDivider(color = colors.hairlineSoft)
                when {
                    mcpApp != null -> RichMcpAppView(mcpApp, runtime, resolvedText)
                    planBody != null -> RichPlanToolBodyView(planBody)
                    diffPreview != null -> RichToolDiffPreviewCard(path = diffPreview.first, diff = diffPreview.second)
                    resolvedItem.type == RichItemTypes.PLAN || resolvedItem.type == RichItemTypes.GOAL ->
                        RichMarkdownView(resolvedText)
                    resolvedText.isNotBlank() && (isReasoning || isError) -> SelectionContainer {
                        Text(
                            resolvedText,
                            style = textStyleForActivity(resolvedItem),
                            color = if (isError) colors.danger else colors.foreground.copy(alpha = 0.78f),
                            modifier = Modifier.padding(top = 2.dp),
                        )
                    }
                    resolvedText.isNotBlank() -> SelectionContainer {
                        val wellShape = RoundedCornerShape(PoracodeRadius.chip)
                        Text(
                            resolvedText,
                            style = textStyleForActivity(resolvedItem),
                            color = colors.foreground.copy(alpha = 0.85f),
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(wellShape)
                                .background(colors.surfaceSecondary.copy(alpha = 0.55f))
                                .border(1.dp, colors.hairlineSoft, wellShape)
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                        )
                    }
                }
                if (needsDeferredFetch && !threadId.isNullOrEmpty()) {
                    RichDeferredItemRow(
                        loading = resolvedItem.id in advisoryState.loadingItemIds,
                        failed = resolvedItem.id in advisoryState.failedItemIds,
                        onLoadFull = { scope.launch { runtime.advisory.loadDeferredHistoryItem(threadId, resolvedItem.id) } },
                    )
                }
                images.forEach { RichRemoteImage(it, runtime) }
            }
        }
    }
}

/** Merged row for consecutive edits to the same file (`N edits: path`), expanding to per-edit details. */
@Composable
internal fun RichMergedFileEditsRow(
    path: String,
    nodes: List<RichVisibleTimelineNode>,
    runtime: RichChatSessionRuntime,
    highlightedItemId: String?,
) {
    val colors = PoracodeTheme.colors
    val containsMatch = highlightedItemId != null && nodes.any { it.item.id == highlightedItemId }
    var expanded by rememberSaveable(nodes.first().item.id, path) { mutableStateOf(false) }
    LaunchedEffect(containsMatch) {
        if (containsMatch) expanded = true
    }
    val hasRunning = nodes.any { it.item.state != RichItemState.COMPLETED }
    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier
                .clip(RoundedCornerShape(8.dp))
                .clickable(role = Role.Button) { expanded = !expanded }
                .heightIn(min = 32.dp)
                .padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(PoracodeIcons.Edit, contentDescription = null, modifier = Modifier.size(13.dp), tint = colors.muted)
            Text(
                stringResource(R.string.rich_chat_edits_merged, nodes.size, path),
                style = MaterialTheme.typography.bodySmall.copy(fontSize = 13.sp),
                color = colors.muted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            if (hasRunning) {
                CircularProgressIndicator(
                    Modifier.size(11.dp),
                    strokeWidth = 1.5.dp,
                    color = colors.muted,
                    trackColor = Color.Transparent,
                )
            }
            Icon(
                if (expanded) PoracodeIcons.ExpandLess else PoracodeIcons.ExpandMore,
                contentDescription = stringResource(
                    if (expanded) R.string.rich_chat_collapse_activity else R.string.rich_chat_expand_activity,
                ),
                modifier = Modifier.size(14.dp),
                tint = colors.muted,
            )
        }
        AnimatedVisibility(expanded) {
            Column(
                Modifier.padding(start = 12.dp, top = 2.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                nodes.forEach { node ->
                    RichActivityRow(node.item, RichChatUiLogic.itemText(node.item), runtime)
                }
            }
        }
    }
}

@Composable
private fun textStyleForActivity(item: RichRuntimeItem) = when (item.type) {
    RichItemTypes.REASONING ->
        MaterialTheme.typography.bodySmall.copy(fontSize = 13.sp, lineHeight = 18.sp, fontStyle = FontStyle.Italic)
    RichItemTypes.ERROR ->
        MaterialTheme.typography.bodySmall.copy(fontSize = 13.sp, lineHeight = 18.sp)
    else -> MaterialTheme.typography.bodySmall.copy(fontFamily = GeistMono, fontSize = 12.sp, lineHeight = 17.sp)
}

private val TYPE_PREFIXED_ACTIVITIES = setOf(
    RichItemTypes.REASONING,
    RichItemTypes.COMMAND_EXECUTION,
    RichItemTypes.FILE_CHANGE,
    RichItemTypes.WEB_SEARCH,
)
