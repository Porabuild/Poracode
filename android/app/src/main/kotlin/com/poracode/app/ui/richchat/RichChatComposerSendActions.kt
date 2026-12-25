package com.poracode.app.ui.richchat

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun RichChatComposerPrimaryAction(
    sending: Boolean,
    isTurnActive: Boolean,
    canInterruptSettledWork: Boolean,
    hasSendableContent: Boolean,
    resumePlan: RichChatResumePlan?,
    compact: Boolean,
    enabled: Boolean,
    uploading: Boolean,
    onInterrupt: () -> Unit,
    onResume: () -> Unit,
    onSend: () -> Unit,
    onQueueSend: (() -> Unit)?,
) {
    val colors = PoracodeTheme.colors
    when {
        sending || ((isTurnActive || canInterruptSettledWork) && !hasSendableContent) -> {
            ComposerCircleAction(
                icon = PoracodeIcons.Stop,
                label = stringResource(R.string.rich_chat_stop_generation),
                enabled = enabled,
                onClick = onInterrupt,
                modifier = Modifier.testTag("rich_chat_stop_generation"),
            )
        }
        resumePlan != null && !hasSendableContent -> {
            ComposerCircleAction(
                icon = PoracodeIcons.PlayArrow,
                label = stringResource(
                    when (resumePlan) {
                        is RichChatResumePlan.Resend -> R.string.rich_chat_resend_last_message
                        RichChatResumePlan.Continue -> R.string.rich_chat_resume_response
                    },
                ),
                enabled = enabled && !uploading,
                onClick = onResume,
                modifier = Modifier.testTag("rich_chat_resume_turn"),
            )
        }
        !compact -> {
            val canSend = enabled && hasSendableContent && !uploading
            val queueLabel = if (isTurnActive && onQueueSend != null) {
                stringResource(R.string.rich_chat_queue_long_press_label)
            } else {
                null
            }
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .testTag("rich_chat_send_message")
                    .minimumInteractiveComponentSize()
                    .combinedClickable(
                        enabled = canSend,
                        onClick = onSend,
                        onLongClick = if (isTurnActive) onQueueSend else null,
                        onLongClickLabel = queueLabel,
                    ),
            ) {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(36.dp)
                        .clip(CircleShape)
                        .background(if (canSend) colors.foreground else colors.default.copy(alpha = 0.6f)),
                ) {
                    Icon(
                        PoracodeIcons.Send,
                        tint = if (canSend) colors.background else colors.muted.copy(alpha = 0.6f),
                        contentDescription = stringResource(
                            if (isTurnActive) R.string.rich_chat_send_steer
                            else R.string.rich_chat_send_message,
                        ),
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }
    }
}
