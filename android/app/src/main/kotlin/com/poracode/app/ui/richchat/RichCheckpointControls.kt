package com.poracode.app.ui.richchat

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.chat.RichCheckpoint
import com.poracode.app.session.richchat.RichCheckpointState
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.repositories.LocalRewindRepositories
import com.poracode.app.ui.repositories.RepositoryText
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

private sealed interface PendingCheckpointAction {
    data class Restore(val checkpoint: RichCheckpoint) : PendingCheckpointAction
    data object Rollback : PendingCheckpointAction
}

@Composable
fun RichCheckpointControls(
    state: RichCheckpointState,
    canOperate: Boolean,
    interactionBusy: Boolean,
    onRefresh: () -> Unit,
    onRestore: (RichCheckpoint) -> Unit,
    onRollback: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    var open by rememberSaveable { mutableStateOf(false) }
    var pending by remember { mutableStateOf<PendingCheckpointAction?>(null) }
    val busy = state.activeOperations.isNotEmpty()
    PoracodeListRow(
        modifier = modifier,
        enabled = !busy,
        containerColor = colors.paneCard,
        onClick = { open = true; onRefresh() },
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 12.dp),
    ) {
        Icon(
            PoracodeIcons.History,
            contentDescription = null,
            modifier = Modifier.size(16.dp),
            tint = colors.muted,
        )
        Text(
            stringResource(R.string.rich_chat_checkpoints),
            style = PoracodeTextStyles.sheetTitle,
            color = colors.foreground,
            modifier = Modifier.weight(1f),
        )
        Icon(
            PoracodeIcons.KeyboardArrowRight,
            contentDescription = null,
            modifier = Modifier.size(15.dp),
            tint = colors.muted,
        )
    }
    if (open) {
        PoracodeSheet(
            onDismissRequest = { if (!busy) open = false },
            title = stringResource(R.string.rich_chat_checkpoints),
        ) {
            Column(
                Modifier.padding(bottom = 12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.End,
                ) {
                    PoracodeActionButton(
                        label = stringResource(R.string.rich_chat_refresh_checkpoints),
                        icon = PoracodeIcons.Refresh,
                        variant = PoracodeButtonVariant.Tonal,
                        enabled = !busy,
                        onClick = onRefresh,
                    )
                }
                state.failure?.let { failure ->
                    PoracodeStatusBanner(
                        message = richChatFailureText(failure) ?: stringResource(R.string.rich_chat_request_failed),
                        tone = PoracodeBannerTone.Danger,
                    )
                }
                val values = (state.turns + state.checkpoints)
                    .distinctBy(RichCheckpoint::checkpointItemId)
                    .sortedByDescending(RichCheckpoint::capturedAt)
                if (values.isEmpty()) {
                    Text(
                        stringResource(
                            if (busy) R.string.rich_chat_loading_checkpoints
                            else R.string.rich_chat_no_checkpoints,
                        ),
                        modifier = Modifier.padding(vertical = 12.dp),
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.muted,
                    )
                } else {
                    LazyColumn(Modifier.heightIn(max = 420.dp)) {
                        items(values, key = RichCheckpoint::checkpointItemId) { checkpoint ->
                            CheckpointRow(
                                checkpoint = checkpoint,
                                enabled = canOperate && !busy && !interactionBusy,
                                onRestore = { pending = PendingCheckpointAction.Restore(checkpoint) },
                            )
                            HorizontalDivider(color = colors.hairlineSoft)
                        }
                    }
                }
                PoracodeActionButton(
                    label = stringResource(R.string.rich_chat_rollback_one_turn),
                    variant = PoracodeButtonVariant.Tonal,
                    enabled = canOperate && !busy && !interactionBusy,
                    onClick = { pending = PendingCheckpointAction.Rollback },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }
    pending?.let { action ->
        val restoring = action is PendingCheckpointAction.Restore
        AlertDialog(
            onDismissRequest = { if (!busy) pending = null },
            title = {
                Text(
                    stringResource(
                        if (restoring) R.string.rich_chat_restore_checkpoint_title
                        else R.string.rich_chat_rollback_title,
                    ),
                )
            },
            text = {
                val message = stringResource(
                    if (restoring) R.string.rich_chat_restore_checkpoint_message
                    else R.string.rich_chat_rollback_message,
                )
                val repositories = LocalRewindRepositories.current
                    ?.takeIf { restoring }
                    ?.after((action as PendingCheckpointAction.Restore).checkpoint, state.turns)
                    ?.let { RepositoryText.rewind(LocalResources.current, it) }
                Text(
                    listOfNotNull(message, repositories).joinToString("\n\n"),
                    Modifier.verticalScroll(rememberScrollState()),
                )
            },
            confirmButton = {
                PoracodeActionButton(
                    label = stringResource(
                        if (restoring) R.string.rich_chat_restore_files
                        else R.string.rich_chat_rollback,
                    ),
                    variant = PoracodeButtonVariant.PrimaryNeutral,
                    enabled = !busy,
                    onClick = {
                        pending = null
                        when (action) {
                            is PendingCheckpointAction.Restore -> onRestore(action.checkpoint)
                            PendingCheckpointAction.Rollback -> onRollback()
                        }
                    },
                )
            },
            dismissButton = {
                TextButton(onClick = { pending = null }, enabled = !busy) {
                    Text(stringResource(R.string.rich_chat_cancel))
                }
            },
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun CheckpointRow(
    checkpoint: RichCheckpoint,
    enabled: Boolean,
    onRestore: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    val restoreLabel = stringResource(R.string.rich_chat_restore_files)
    val dismissState = rememberSwipeToDismissBoxState(
        confirmValueChange = { value ->
            if (value == SwipeToDismissBoxValue.StartToEnd && enabled) onRestore()
            false
        },
    )
    SwipeToDismissBox(
        state = dismissState,
        enableDismissFromStartToEnd = enabled,
        enableDismissFromEndToStart = false,
        backgroundContent = {
            Row(
                Modifier
                    .fillMaxSize()
                    .background(colors.default)
                    .padding(horizontal = 20.dp)
                    .semantics { contentDescription = restoreLabel },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(PoracodeIcons.History, contentDescription = null, tint = colors.foreground)
                Text(restoreLabel, color = colors.foreground, style = PoracodeTextStyles.rowTitle)
            }
        },
    ) {
        PoracodeListRow(
            enabled = enabled,
            onClick = onRestore,
            containerColor = colors.paneSurface,
            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 10.dp),
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    stringResource(
                        if (checkpoint.isTurn) R.string.rich_chat_turn_checkpoint
                        else R.string.rich_chat_file_checkpoint,
                    ),
                    style = PoracodeTextStyles.rowTitle,
                    color = colors.foreground,
                )
                Text(
                    stringResource(
                        R.string.rich_chat_checkpoint_summary,
                        checkpoint.capturedAt,
                        checkpoint.changedFiles?.size ?: 0,
                    ),
                    style = PoracodeTextStyles.rowDescription,
                    color = colors.muted,
                )
            }
            PoracodeActionButton(
                label = restoreLabel,
                variant = PoracodeButtonVariant.Outlined,
                enabled = enabled,
                onClick = onRestore,
            )
        }
    }
}
