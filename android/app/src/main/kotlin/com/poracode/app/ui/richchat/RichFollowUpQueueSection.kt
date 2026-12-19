package com.poracode.app.ui.richchat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.chat.RichFollowUpQueue
import com.poracode.app.chat.RichPendingSteer
import com.poracode.app.chat.toJsonArrayOrNull
import com.poracode.app.session.richchat.RichChatOperationResult
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.richchat.editQueuedFollowUp
import com.poracode.app.session.richchat.pauseFollowUps
import com.poracode.app.session.richchat.removeQueuedFollowUp
import com.poracode.app.session.richchat.reorderQueuedFollowUp
import com.poracode.app.session.richchat.resumeFollowUps
import com.poracode.app.session.richchat.steerQueuedFollowUp
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Follow-up queue section docked above the composer. All mutations go through
 * the chat controller and settle on the authoritative `thread-follow-up-queue`
 * broadcast — no optimistic removals or reorders.
 */
@Composable
internal fun RichFollowUpQueueSection(
    runtime: RichChatSessionRuntime,
    queue: RichFollowUpQueue,
    enabled: Boolean,
    modifier: Modifier = Modifier,
) {
    if (queue.items.isEmpty() && !queue.paused) return
    val colors = PoracodeTheme.colors
    val scope = rememberCoroutineScope()
    val editFailedMessage = stringResource(R.string.rich_chat_queue_edit_failed)
    var editing by remember { mutableStateOf<RichPendingSteer?>(null) }
    var pausedByEditor by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }

    fun dismissEditorAndResume() {
        editing = null
        if (pausedByEditor) {
            pausedByEditor = false
            scope.launch { runtime.chat.resumeFollowUps() }
        }
    }

    PoracodeCard(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 4.dp),
        title = stringResource(R.string.rich_chat_queue_title, queue.items.size),
        trailing = {
            if (queue.paused) {
                PoracodeActionButton(
                    label = stringResource(R.string.rich_chat_queue_resume),
                    variant = PoracodeButtonVariant.Tonal,
                    enabled = enabled,
                    onClick = {
                        pausedByEditor = false
                        scope.launch { runtime.chat.resumeFollowUps() }
                    },
                )
            }
        },
    ) {
        errorMessage?.let { err ->
            PoracodeStatusBanner(
                message = err,
                tone = PoracodeBannerTone.Danger,
                onDismiss = { errorMessage = null },
            )
        }
        queue.items.forEachIndexed { index, item ->
            if (index > 0) HorizontalDivider(color = colors.hairlineSoft)
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    item.prompt,
                    maxLines = 3,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.foreground,
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    PoracodeIconButton(
                        icon = PoracodeIcons.KeyboardArrowUp,
                        contentDescription = stringResource(R.string.rich_chat_queue_move_up),
                        enabled = enabled && index > 0,
                        tint = colors.muted,
                        iconSize = 16.dp,
                        onClick = { reorder(scope, runtime, queue, index, up = true) },
                    )
                    PoracodeIconButton(
                        icon = PoracodeIcons.KeyboardArrowDown,
                        contentDescription = stringResource(R.string.rich_chat_queue_move_down),
                        enabled = enabled && index < queue.items.lastIndex,
                        tint = colors.muted,
                        iconSize = 16.dp,
                        onClick = { reorder(scope, runtime, queue, index, up = false) },
                    )
                    Spacer(Modifier.weight(1f))
                    PoracodeIconButton(
                        icon = PoracodeIcons.Edit,
                        contentDescription = stringResource(R.string.rich_chat_queue_edit),
                        enabled = enabled,
                        tint = colors.muted,
                        iconSize = 16.dp,
                        onClick = {
                            val captured = item
                            val wasAlreadyPaused = queue.paused
                            errorMessage = null
                            scope.launch {
                                if (
                                    runtime.chat.pauseFollowUps(captured.id) is
                                    RichChatOperationResult.Success
                                ) {
                                    pausedByEditor = !wasAlreadyPaused
                                    editing = captured
                                } else {
                                    errorMessage = editFailedMessage
                                }
                            }
                        },
                    )
                    PoracodeIconButton(
                        icon = PoracodeIcons.PlayArrow,
                        contentDescription = stringResource(R.string.rich_chat_queue_steer_now),
                        enabled = enabled,
                        tint = colors.foreground,
                        iconSize = 16.dp,
                        onClick = {
                            scope.launch { runtime.chat.steerQueuedFollowUp(item.id) }
                        },
                    )
                    PoracodeIconButton(
                        icon = PoracodeIcons.Close,
                        contentDescription = stringResource(R.string.rich_chat_queue_remove),
                        enabled = enabled,
                        tint = colors.muted,
                        iconSize = 16.dp,
                        onClick = {
                            scope.launch { runtime.chat.removeQueuedFollowUp(item.id) }
                        },
                    )
                }
            }
        }
        if (queue.paused && queue.items.isNotEmpty()) {
            Text(
                stringResource(R.string.rich_chat_queue_paused),
                style = PoracodeTextStyles.rowMeta,
                color = colors.warning,
            )
        }
    }

    editing?.let { item ->
        var draft by rememberSaveable(item.id) { mutableStateOf(item.prompt) }
        AlertDialog(
            onDismissRequest = ::dismissEditorAndResume,
            title = { Text(stringResource(R.string.rich_chat_queue_edit_title)) },
            text = {
                PoracodeTextField(
                    value = draft,
                    onValueChange = { draft = it },
                    modifier = Modifier.fillMaxWidth(),
                    maxLines = 6,
                )
            },
            dismissButton = {
                TextButton(onClick = ::dismissEditorAndResume) {
                    Text(stringResource(R.string.rich_chat_cancel))
                }
            },
            confirmButton = {
                PoracodeActionButton(
                    label = stringResource(R.string.rich_chat_queue_save),
                    variant = PoracodeButtonVariant.PrimaryNeutral,
                    enabled = enabled && draft.isNotBlank(),
                    onClick = {
                        val captured = item
                        val trimmed = draft.trim()
                        val shouldResume = pausedByEditor
                        pausedByEditor = false
                        editing = null
                        scope.launch {
                            val result = runtime.chat.editQueuedFollowUp(
                                buildJsonObject {
                                    put("id", captured.id)
                                    put("expectedStagedAt", captured.stagedAtEpochMs.toLong())
                                    put("prompt", trimmed)
                                    captured.segments?.toJsonArrayOrNull()?.let {
                                        put("segments", it)
                                    }
                                },
                            )
                            if (result !is RichChatOperationResult.Success) {
                                errorMessage = editFailedMessage
                            }
                            if (shouldResume) {
                                runtime.chat.resumeFollowUps()
                            }
                        }
                    },
                )
            },
        )
    }
}

private fun reorder(
    scope: kotlinx.coroutines.CoroutineScope,
    runtime: RichChatSessionRuntime,
    queue: RichFollowUpQueue,
    index: Int,
    up: Boolean,
) {
    val items = queue.items
    val target = if (up) queueMoveUpTarget(items, index) else queueMoveDownTarget(items, index)
    val beforeId = when (target) {
        is QueueReorderTarget.Before -> target.id
        QueueReorderTarget.Tail -> null
        QueueReorderTarget.None -> return
    }
    scope.launch { runtime.chat.reorderQueuedFollowUp(items[index].id, beforeId) }
}
