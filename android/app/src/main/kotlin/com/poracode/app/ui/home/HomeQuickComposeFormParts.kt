package com.poracode.app.ui.home

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.richchat.AttachmentUiError
import com.poracode.app.ui.richchat.UploadedAttachment
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun HomeQuickComposeAttachmentChips(
    attachments: List<UploadedAttachment>,
    onRemove: (UploadedAttachment) -> Unit,
) {
    FlowRow(
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        attachments.forEach { attachment ->
            PoracodeTagChip(
                text = attachment.name,
                trailingIcon = PoracodeIcons.Close,
                selected = true,
                contentDescription = stringResource(
                    R.string.rich_chat_remove_attachment,
                    attachment.name,
                ),
                onClick = { onRemove(attachment) },
            )
        }
    }
}

@Composable
internal fun HomeQuickComposeErrors(
    failed: Boolean,
    attachmentError: AttachmentUiError?,
    launchError: Int = R.string.home_new_thread_failed,
) {
    val colors = PoracodeTheme.colors
    if (failed) {
        Text(
            stringResource(launchError),
            color = colors.danger,
            style = MaterialTheme.typography.bodySmall,
        )
    }
    attachmentError?.let { error ->
        val messageRes = when (error) {
            AttachmentUiError.Invalid -> R.string.rich_chat_attachment_invalid
            AttachmentUiError.CameraUnavailable -> R.string.rich_chat_camera_unavailable
            AttachmentUiError.UploadFailed -> R.string.rich_chat_attachment_upload_failed
        }
        Text(
            stringResource(messageRes),
            color = colors.danger,
            style = MaterialTheme.typography.bodySmall,
        )
    }
}

@Composable
internal fun HomeQuickComposeUnavailable(onDismiss: () -> Unit) {
    val colors = PoracodeTheme.colors
    Row(
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(
            stringResource(R.string.home_quick_compose_unavailable),
            modifier = Modifier.weight(1f),
            color = colors.muted,
            style = MaterialTheme.typography.bodyMedium,
        )
        PoracodeIconButton(
            icon = PoracodeIcons.Close,
            contentDescription = stringResource(R.string.cancel_pair_button),
            onClick = onDismiss,
            tint = colors.muted,
        )
    }
}
