package com.poracode.app.ui.richchat

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.chat.RichItemState
import com.poracode.app.chat.RichItemTypes
import com.poracode.app.chat.RichRuntimeItem
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetAction
import com.poracode.app.ui.components.PoracodeTone
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

/** Icon-only message actions (`poracode-message-action-strip`): copy, ask in side chat, revert, truncate, fork, timestamp. */
@Composable
internal fun MessageActions(
    item: RichRuntimeItem,
    copyText: String,
    canMutate: Boolean,
    revertable: Boolean,
    onRevertItem: (String) -> Unit,
    onTruncateItem: (String) -> Unit,
    trailingActions: (@Composable () -> Unit)?,
    canTruncateItem: (String) -> Boolean,
    onAskInSideChat: ((String) -> Unit)? = null,
    timestampLabel: String? = null,
) {
    val context = LocalContext.current
    val colors = PoracodeTheme.colors
    val isMessage = item.type == RichItemTypes.USER_MESSAGE || item.type == RichItemTypes.ASSISTANT_MESSAGE
    Row(
        Modifier.fillMaxWidth().padding(top = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (isMessage && copyText.isNotBlank() && item.state == RichItemState.COMPLETED) {
            val label = stringResource(R.string.rich_chat_copy_message)
            MessageActionButton(PoracodeIcons.ContentCopy, label) { copyToClipboard(context, label, copyText) }
            if (onAskInSideChat != null) {
                MessageActionButton(
                    PoracodeIcons.MarkChatUnread,
                    stringResource(R.string.rich_chat_ask_in_side_chat),
                ) { onAskInSideChat(copyText) }
            }
        }
        if (revertable && canMutate) {
            MessageActionButton(
                PoracodeIcons.History,
                stringResource(R.string.rich_chat_revert_to_checkpoint),
            ) { onRevertItem(item.id) }
        }
        if (canMutate && isMessage && canTruncateItem(item.id)) {
            MessageActionButton(
                PoracodeIcons.DeleteSweep,
                stringResource(R.string.rich_chat_truncate_from_here),
            ) { onTruncateItem(item.id) }
        }
        trailingActions?.invoke()
        if (!timestampLabel.isNullOrBlank()) {
            Spacer(Modifier.weight(1f))
            Text(
                text = timestampLabel,
                style = PoracodeTextStyles.rowMeta,
                color = colors.muted,
                modifier = Modifier.padding(end = 4.dp),
            )
        }
    }
}

@Composable
internal fun UserMessageMenu(
    expanded: Boolean,
    onDismiss: () -> Unit,
    item: RichRuntimeItem,
    copyText: String,
    canMutate: Boolean,
    revertable: Boolean,
    onRevertItem: (String) -> Unit,
    onTruncateItem: (String) -> Unit,
    canTruncateItem: (String) -> Boolean,
    onAskInSideChat: ((String) -> Unit)? = null,
) {
    if (!expanded) return
    val context = LocalContext.current
    val copyLabel = stringResource(R.string.rich_chat_copy_message)
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.thread_lifecycle_actions),
    ) {
        if (copyText.isNotBlank()) {
            PoracodeSheetAction(
                label = copyLabel,
                icon = PoracodeIcons.ContentCopy,
                onClick = {
                    onDismiss()
                    copyToClipboard(context, copyLabel, copyText)
                },
            )
            if (onAskInSideChat != null) {
                PoracodeSheetAction(
                    label = stringResource(R.string.rich_chat_ask_in_side_chat),
                    icon = PoracodeIcons.MarkChatUnread,
                    onClick = {
                        onDismiss()
                        onAskInSideChat(copyText)
                    },
                )
            }
        }
        if (revertable && canMutate) {
            PoracodeSheetAction(
                label = stringResource(R.string.rich_chat_revert_to_checkpoint),
                icon = PoracodeIcons.History,
                onClick = {
                    onDismiss()
                    onRevertItem(item.id)
                },
            )
        }
        if (canMutate && canTruncateItem(item.id)) {
            PoracodeSheetAction(
                label = stringResource(R.string.rich_chat_truncate_from_here),
                icon = PoracodeIcons.DeleteSweep,
                tone = PoracodeTone.Danger,
                onClick = {
                    onDismiss()
                    onTruncateItem(item.id)
                },
            )
        }
    }
}

@Composable
internal fun MessageActionButton(icon: ImageVector, label: String, onClick: () -> Unit) {
    PoracodeIconButton(
        icon = icon,
        contentDescription = label,
        onClick = onClick,
        iconSize = 14.dp,
        tint = PoracodeTheme.colors.muted,
        modifier = Modifier.minimumInteractiveComponentSize().size(32.dp),
    )
}

internal fun copyToClipboard(context: Context, label: String, text: String) {
    val manager = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
    manager.setPrimaryClip(ClipData.newPlainText(label, text))
}
