package com.poracode.app.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

enum class PoracodeBannerTone { Info, Warning, Danger, Success }

/**
 * Unified `PoracodeCard`-based inline status banner (offline/read-only access,
 * warnings, errors, confirmations). Always consumes explicit `PoracodeTheme.colors`
 * semantic tokens (`warning`, `danger`, `success`, `muted`) instead of Material
 * `colorScheme.tertiary`.
 */
@Composable
fun PoracodeStatusBanner(
    message: String,
    modifier: Modifier = Modifier,
    title: String? = null,
    tone: PoracodeBannerTone = PoracodeBannerTone.Info,
    icon: ImageVector? = null,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
    onDismiss: (() -> Unit)? = null,
    dismissContentDescription: String? = null,
) {
    val colors = PoracodeTheme.colors
    val toneColor = when (tone) {
        PoracodeBannerTone.Info -> colors.muted
        PoracodeBannerTone.Warning -> colors.warning
        PoracodeBannerTone.Danger -> colors.danger
        PoracodeBannerTone.Success -> colors.success
    }
    val resolvedIcon = icon ?: when (tone) {
        PoracodeBannerTone.Info -> PoracodeIcons.Info
        PoracodeBannerTone.Warning -> PoracodeIcons.WarningAmber
        PoracodeBannerTone.Danger -> PoracodeIcons.ErrorOutline
        PoracodeBannerTone.Success -> PoracodeIcons.CheckCircle
    }
    val containerColor = if (tone == PoracodeBannerTone.Info) {
        colors.paneCard
    } else {
        toneColor.copy(alpha = if (colors.isDark) 0.12f else 0.08f).compositeOver(colors.paneCard)
    }
    val borderColor = if (tone == PoracodeBannerTone.Info) {
        colors.hairlineSoft
    } else {
        toneColor.copy(alpha = if (colors.isDark) 0.34f else 0.28f)
    }

    PoracodeCard(
        modifier = modifier.semantics {
            if (tone == PoracodeBannerTone.Danger || tone == PoracodeBannerTone.Warning) {
                liveRegion = LiveRegionMode.Polite
            }
        },
        containerColor = containerColor,
        borderColor = borderColor,
        contentPadding = PaddingValues(12.dp),
        verticalSpacing = 8.dp,
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                resolvedIcon,
                contentDescription = null,
                modifier = Modifier.size(16.dp),
                tint = toneColor,
            )
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                if (!title.isNullOrBlank()) {
                    Text(
                        title,
                        style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                        color = if (tone == PoracodeBannerTone.Info) colors.foreground else toneColor,
                    )
                }
                Text(
                    message,
                    style = if (title.isNullOrBlank()) {
                        MaterialTheme.typography.bodySmall
                    } else {
                        PoracodeTextStyles.rowDescription
                    },
                    color = colors.foreground,
                )
            }
            if (onDismiss != null) {
                PoracodeIconButton(
                    icon = PoracodeIcons.Close,
                    contentDescription = dismissContentDescription,
                    onClick = onDismiss,
                    tint = colors.muted,
                    iconSize = 15.dp,
                )
            }
        }
        if (!actionLabel.isNullOrBlank() && onAction != null) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
            ) {
                PoracodeActionButton(
                    label = actionLabel,
                    onClick = onAction,
                    variant = if (tone == PoracodeBannerTone.Danger) {
                        PoracodeButtonVariant.DangerOutlined
                    } else {
                        PoracodeButtonVariant.Tonal
                    },
                )
            }
        }
    }
}

/**
 * Shared inline mutation feedback surface (in-flight progress, error with optional
 * retry/dismiss, or success confirmation) replacing duplicated mutation feedback
 * banners across Projects, Workspace, Settings, and Remote Integrations.
 */
@Composable
fun PoracodeMutationFeedback(
    inFlight: Boolean,
    errorMessage: String?,
    successMessage: String?,
    modifier: Modifier = Modifier,
    inFlightMessage: String? = null,
    onRetry: (() -> Unit)? = null,
    retryLabel: String? = null,
    onDismissError: (() -> Unit)? = null,
    dismissContentDescription: String? = null,
) {
    val colors = PoracodeTheme.colors
    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (inFlight && !inFlightMessage.isNullOrBlank()) {
            PoracodeCard(
                contentPadding = PaddingValues(12.dp),
                verticalSpacing = 0.dp,
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = colors.foreground,
                    )
                    Text(
                        inFlightMessage,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.muted,
                    )
                }
            }
        }
        if (!errorMessage.isNullOrBlank()) {
            PoracodeStatusBanner(
                message = errorMessage,
                tone = PoracodeBannerTone.Danger,
                actionLabel = retryLabel,
                onAction = onRetry,
                onDismiss = onDismissError,
                dismissContentDescription = dismissContentDescription,
            )
        }
        if (!successMessage.isNullOrBlank()) {
            PoracodeStatusBanner(
                message = successMessage,
                tone = PoracodeBannerTone.Success,
            )
        }
    }
}
