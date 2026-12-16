package com.poracode.app.ui.home

import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.scale
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.push.RemoteUserNotificationBanner
import com.poracode.app.push.RemoteUserNotificationCategory
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.poracodeFloatingSurface
import com.poracode.app.ui.components.rememberPressScale
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun RemoteUserNotificationBannerView(
    banner: RemoteUserNotificationBanner,
    onOpen: () -> Unit,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val notification = banner.notification
    val colors = PoracodeTheme.colors
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val trimmedThread = notification.threadTitle.trim()
    val trimmedProject = notification.projectName.trim()
    val statusLabel = notification.category.label()
    val primaryTitle = trimmedThread.ifEmpty { trimmedProject }.ifEmpty { statusLabel }
    val secondaryLine = when {
        trimmedThread.isNotEmpty() && trimmedProject.isNotEmpty() -> "$statusLabel · $trimmedProject"
        trimmedThread.isNotEmpty() || trimmedProject.isNotEmpty() -> statusLabel
        else -> null
    }

    Row(
        modifier = modifier
            .fillMaxWidth()
            .scale(rememberPressScale(interaction))
            .poracodeFloatingSurface(shape = RoundedCornerShape(14.dp), pressed = pressed)
            .clickable(
                interactionSource = interaction,
                indication = null,
                role = Role.Button,
                onClick = onOpen,
            )
            .padding(start = 12.dp, end = 4.dp, top = 8.dp, bottom = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            notification.category.icon(),
            contentDescription = null,
            modifier = Modifier.size(16.dp),
            tint = notification.category.color(),
        )
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(1.dp),
        ) {
            Text(
                primaryTitle,
                style = PoracodeTextStyles.rowTitle.copy(fontWeight = FontWeight.Medium),
                color = colors.foreground,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (secondaryLine != null) {
                Text(
                    secondaryLine,
                    style = PoracodeTextStyles.rowDescription,
                    color = colors.muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        PoracodeIconButton(
            icon = PoracodeIcons.Close,
            contentDescription = stringResource(R.string.remote_notification_dismiss),
            onClick = onDismiss,
            tint = colors.muted,
            iconSize = 14.dp,
        )
    }
}

private fun RemoteUserNotificationCategory.icon(): ImageVector = when (this) {
    RemoteUserNotificationCategory.Done -> PoracodeIcons.CheckCircle
    RemoteUserNotificationCategory.NeedsAttention -> PoracodeIcons.MarkChatUnread
    RemoteUserNotificationCategory.Error -> PoracodeIcons.Error
}

@Composable
private fun RemoteUserNotificationCategory.color() = when (this) {
    RemoteUserNotificationCategory.Done -> PoracodeTheme.colors.success
    RemoteUserNotificationCategory.NeedsAttention -> PoracodeTheme.colors.warning
    RemoteUserNotificationCategory.Error -> PoracodeTheme.colors.danger
}

@Composable
private fun RemoteUserNotificationCategory.label(): String = stringResource(
    when (this) {
        RemoteUserNotificationCategory.Done -> R.string.remote_notification_done
        RemoteUserNotificationCategory.NeedsAttention ->
            R.string.remote_notification_needs_attention
        RemoteUserNotificationCategory.Error -> R.string.remote_notification_error
    },
)
