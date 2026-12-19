package com.poracode.app.ui.richchat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.chat.RichPromptSegment
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.theme.PoracodeIcons

@Composable
internal fun RichChatComposerAttachmentsRow(
    attachments: List<UploadedAttachment>,
    onRemoveAttachment: (UploadedAttachment) -> Unit,
) {
    if (attachments.isEmpty()) return
    FlowRow(
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        attachments.forEach { attachment ->
            PoracodeTagChip(
                text = attachment.name,
                trailingIcon = PoracodeIcons.Close,
                selected = true,
                onClick = { onRemoveAttachment(attachment) },
                contentDescription = stringResource(R.string.rich_chat_remove_attachment, attachment.name),
            )
        }
    }
}

@Composable
internal fun RichChatComposerQueuedSegmentsRow(
    queuedSegments: List<RichPromptSegment>,
    onRemoveSegment: (RichPromptSegment) -> Unit,
) {
    if (queuedSegments.isEmpty()) return
    FlowRow(
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        queuedSegments.forEach { segment ->
            RichChatMentionCatalog.segmentLabel(segment)?.let { label ->
                PoracodeTagChip(
                    text = label,
                    trailingIcon = PoracodeIcons.Close,
                    selected = true,
                    onClick = { onRemoveSegment(segment) },
                    contentDescription = stringResource(R.string.rich_chat_remove_context, label),
                )
            }
        }
    }
}
