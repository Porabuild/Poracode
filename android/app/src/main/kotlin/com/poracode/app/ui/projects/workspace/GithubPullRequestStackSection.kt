package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

@OptIn(ExperimentalLayoutApi::class)
internal fun LazyListScope.pullRequestStackItems(
    stack: PullRequestStackRow,
    currentPrNumber: Long,
    supportsStacks: Boolean,
    supportsStackActions: Boolean,
    canMutate: Boolean,
    onSelectPr: ((Long) -> Unit)?,
    onLinkStack: (() -> Unit)?,
    onRestack: ((List<JsonObject>) -> Unit)?,
    onConfirmRestack: (List<JsonObject>) -> Unit,
    onMergeStack: ((List<JsonObject>, Long?) -> Unit)?,
) {
    val openLayers = stack.layers.filter { it.state == "open" || it.state == "draft" }
    val restackPins = openLayers.mapNotNull { layer ->
        layer.headSha?.takeIf(String::isNotBlank)?.let { sha ->
            buildJsonObject {
                put("number", layer.number)
                put("headBranch", layer.headBranch)
                put("headSha", sha)
            }
        }
    }
    val currentIndex = stack.layers.indexOfFirst { it.number == currentPrNumber }
        .takeIf { it >= 0 } ?: (stack.layers.size - 1)
    val lowerLayers = stack.layers.take(currentIndex + 1).filter { it.state != "merged" }
    val mergePins = lowerLayers.mapNotNull { layer ->
        layer.headSha?.takeIf(String::isNotBlank)?.let { sha ->
            buildJsonObject {
                put("number", layer.number)
                put("headBranch", layer.headBranch)
                put("headSha", sha)
            }
        }
    }
    val mergeBlockerRes = when {
        lowerLayers.any { it.isDraft || it.state == "draft" } -> R.string.github_stack_draft_blocker
        lowerLayers.any { it.state == "closed" } -> R.string.github_stack_closed_blocker
        mergePins.size != lowerLayers.size -> R.string.github_stack_missing_sha_blocker
        else -> null
    }
    item("stack-header") {
        val title = if (stack.kind == "native" && stack.number != null) {
            "${stringResource(R.string.github_stack_title)} · ${stringResource(R.string.github_stack_number, stack.number)}"
        } else {
            stringResource(R.string.github_stack_title)
        }
        SectionHeader(title)
    }
    items(stack.layers.size, key = { "stack-layer-${stack.layers[it].number}" }) { index ->
        val colors = PoracodeTheme.colors
        val layer = stack.layers[index]
        val isQueued = layer.isInMergeQueue && layer.state == "open"
        val layerIcon = when {
            isQueued -> PoracodeIcons.Schedule
            layer.state == "merged" -> PoracodeIcons.Merge
            layer.state == "closed" -> PoracodeIcons.Block
            else -> PoracodeIcons.CallSplit
        }
        val layerTint = when {
            isQueued -> colors.warning
            layer.state == "merged" -> colors.foreground
            layer.state == "closed" -> colors.danger
            layer.isDraft || layer.state == "draft" -> colors.muted
            else -> colors.success
        }
        PoracodeListRow(
            selected = layer.number == currentPrNumber,
            onClick = if (onSelectPr != null && layer.number != currentPrNumber) {
                { onSelectPr(layer.number) }
            } else {
                null
            },
            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
        ) {
            Text(
                "${index + 1}/${stack.layers.size}",
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = colors.muted,
            )
            Icon(
                layerIcon,
                contentDescription = if (isQueued) stringResource(R.string.github_pr_queued) else layer.state,
                modifier = Modifier.size(16.dp),
                tint = layerTint,
            )
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    "#${layer.number} ${layer.title}",
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = if (layer.number == currentPrNumber) FontWeight.SemiBold else FontWeight.Normal,
                    color = colors.foreground,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    "${layer.baseBranch ?: stack.base} ← ${layer.headBranch}",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = colors.muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
    item("stack-actions") {
        val colors = PoracodeTheme.colors
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (supportsStacks && stack.kind == "derived" && onLinkStack != null) {
                    PoracodeActionButton(
                        label = stringResource(R.string.github_stack_link),
                        onClick = onLinkStack,
                        variant = PoracodeButtonVariant.Outlined,
                        enabled = canMutate,
                    )
                }
                if (supportsStackActions && restackPins.isNotEmpty() && restackPins.size == openLayers.size && onRestack != null) {
                    PoracodeActionButton(
                        label = stringResource(R.string.github_stack_restack),
                        onClick = {
                            if (restackPins.size > 1) {
                                onConfirmRestack(restackPins)
                            } else {
                                onRestack(restackPins)
                            }
                        },
                        variant = PoracodeButtonVariant.Outlined,
                        enabled = canMutate,
                    )
                }
                if (supportsStackActions && onMergeStack != null) {
                    PoracodeActionButton(
                        label = stringResource(R.string.github_stack_merge),
                        onClick = { onMergeStack(mergePins, stack.number) },
                        variant = PoracodeButtonVariant.Outlined,
                        enabled = canMutate && mergeBlockerRes == null && mergePins.isNotEmpty(),
                    )
                }
            }
            if (supportsStackActions && mergeBlockerRes != null) {
                Text(
                    stringResource(mergeBlockerRes),
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.muted,
                )
            }
        }
    }
}

@Composable
internal fun RestackConfirmDialog(
    restackPins: List<JsonObject>,
    canMutate: Boolean,
    onDismiss: () -> Unit,
    onConfirm: (List<JsonObject>) -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.github_stack_restack_confirm_title, restackPins.size)) },
        text = { Text(stringResource(R.string.github_stack_restack_confirm_message)) },
        confirmButton = {
            TextButton(
                onClick = {
                    onDismiss()
                    onConfirm(restackPins)
                },
                enabled = canMutate,
            ) { Text(stringResource(R.string.github_stack_restack)) }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text(stringResource(R.string.git_cancel))
            }
        },
    )
}
