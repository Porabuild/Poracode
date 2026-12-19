package com.poracode.app.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTheme

enum class PoracodeButtonVariant {
    /** Neutral tonal container (`colors.paneControl`), standard Material 3 secondary/default action. */
    Tonal,
    /** Hairline-bordered transparent container for quiet secondary actions. */
    Outlined,
    /** High-contrast neutral primary (`colors.foreground` fill, `colors.background` label). */
    PrimaryNeutral,
    /** Quiet destructive outlined button with danger text. */
    DangerOutlined,
}

/**
 * Compact Android-proportioned Material 3 button (`38dp` visual height, `12dp` radius)
 * wrapped in a >= 48dp interactive hit target that stays balanced beside 12-14sp Geist typography.
 */
@Composable
fun PoracodeActionButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    variant: PoracodeButtonVariant = PoracodeButtonVariant.Tonal,
    enabled: Boolean = true,
) {
    val colors = PoracodeTheme.colors
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val hovered by interaction.collectIsHoveredAsState()
    val focused by interaction.collectIsFocusedAsState()
    val shape = RoundedCornerShape(PoracodeRadius.control)
    val baseFill = when (variant) {
        PoracodeButtonVariant.Tonal -> colors.paneControl
        PoracodeButtonVariant.Outlined, PoracodeButtonVariant.DangerOutlined -> Color.Transparent
        PoracodeButtonVariant.PrimaryNeutral -> colors.foreground
    }
    val fill = when {
        pressed && enabled -> when (variant) {
            PoracodeButtonVariant.PrimaryNeutral -> colors.foreground.copy(alpha = 0.88f)
            else -> colors.rowActive.compositeOver(baseFill)
        }
        hovered && enabled -> when (variant) {
            PoracodeButtonVariant.PrimaryNeutral -> colors.foreground.copy(alpha = 0.94f)
            else -> colors.rowActive.copy(alpha = 0.55f).compositeOver(baseFill)
        }
        else -> baseFill
    }
    val border = when {
        focused && enabled -> colors.foreground.copy(alpha = 0.65f)
        variant == PoracodeButtonVariant.Outlined -> colors.hairlineStrong
        variant == PoracodeButtonVariant.DangerOutlined -> colors.danger.copy(alpha = 0.35f)
        else -> Color.Transparent
    }
    val contentColor = when (variant) {
        PoracodeButtonVariant.PrimaryNeutral -> colors.background
        PoracodeButtonVariant.DangerOutlined -> colors.danger
        else -> colors.foreground
    }
    Row(
        modifier = modifier
            .clickable(
                interactionSource = interaction,
                indication = null,
                enabled = enabled,
                role = Role.Button,
                onClick = onClick,
            )
            .minimumInteractiveComponentSize()
            .heightIn(min = PoracodeMetrics.controlHeight)
            .scale(rememberPressScale(interaction))
            .alpha(if (enabled) 1f else 0.38f)
            .clip(shape)
            .background(fill)
            .then(
                if (border != Color.Transparent) {
                    Modifier.border(if (focused) 1.5.dp else 1.dp, border, shape)
                } else {
                    Modifier
                },
            )
            .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
    ) {
        if (icon != null) {
            Icon(
                icon,
                contentDescription = null,
                modifier = Modifier.size(16.dp),
                tint = contentColor,
            )
        }
        Text(
            label,
            style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.Medium),
            color = contentColor,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/** A plain 44 dp icon target without the glass material, for inline header and row actions. */
@Composable
fun PoracodeIconButton(
    icon: ImageVector,
    contentDescription: String?,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    tint: Color = Color.Unspecified,
    iconSize: Dp = 18.dp,
    role: Role = Role.Button,
    toggleableState: ToggleableState? = null,
) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    Box(
        modifier = modifier
            .semantics {
                if (toggleableState != null) this.toggleableState = toggleableState
            }
            .poracodePressable(interaction, enabled, contentDescription, onClick, role = role)
            .minimumInteractiveComponentSize(),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(PoracodeMetrics.tapTarget)
                .scale(rememberPressScale(interaction))
                .clip(RoundedCornerShape(PoracodeRadius.chip))
                .background(if (pressed) PoracodeTheme.colors.rowActive else Color.Transparent),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                icon,
                contentDescription = contentDescription,
                modifier = Modifier.size(iconSize),
                tint = poracodeIconTint(enabled, tint),
            )
        }
    }
}

/**
 * Compact square-rounded (`12dp` radius) Android Material 3 tonal icon button
 * matching `PoracodeInlineSearchField` height (`38dp`) with >= 48dp hit target.
 */
@Composable
fun PoracodeTonalIconButton(
    icon: ImageVector,
    contentDescription: String?,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    selected: Boolean = false,
) {
    val colors = PoracodeTheme.colors
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val hovered by interaction.collectIsHoveredAsState()
    val focused by interaction.collectIsFocusedAsState()
    val shape = RoundedCornerShape(PoracodeRadius.control)
    val base = if (selected) colors.rowActive else colors.paneControl
    val fill = when {
        pressed && enabled -> colors.rowActive.compositeOver(base)
        hovered && enabled -> colors.rowActive.copy(alpha = 0.5f).compositeOver(base)
        else -> base
    }
    Box(
        modifier = modifier
            .clickable(
                interactionSource = interaction,
                indication = null,
                enabled = enabled,
                role = Role.Button,
                onClickLabel = contentDescription,
                onClick = onClick,
            )
            .minimumInteractiveComponentSize(),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(PoracodeMetrics.controlHeight)
                .scale(rememberPressScale(interaction))
                .alpha(if (enabled) 1f else 0.38f)
                .clip(shape)
                .background(fill)
                .then(
                    if (focused && enabled) {
                        Modifier.border(1.5.dp, colors.foreground.copy(alpha = 0.65f), shape)
                    } else {
                        Modifier
                    },
                ),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                icon,
                contentDescription = contentDescription,
                modifier = Modifier.size(18.dp),
                tint = if (selected) colors.foreground else colors.foreground.copy(alpha = 0.85f),
            )
        }
    }
}

/** Accent-filled button reserved for the primary pairing/QR actions. */
@Composable
fun PoracodeAccentButton(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    shape: Shape = ButtonDefaults.shape,
    contentPadding: PaddingValues = ButtonDefaults.ContentPadding,
    content: @Composable RowScope.() -> Unit,
) {
    val colors = PoracodeTheme.colors
    Button(
        onClick = onClick,
        modifier = modifier,
        enabled = enabled,
        shape = shape,
        contentPadding = contentPadding,
        colors = ButtonDefaults.buttonColors(
            containerColor = colors.accent,
            contentColor = colors.accentForeground,
        ),
        content = content,
    )
}
