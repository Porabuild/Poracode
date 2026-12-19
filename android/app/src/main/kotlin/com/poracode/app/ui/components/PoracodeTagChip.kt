package com.poracode.app.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.selected as selectedSemantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * Compact neutral-accent pill (`m-chip`) for metadata tags, filters, terminal tabs, and
 * removable attachments — replaces raw Material `FilterChip`, `InputChip`,
 * `AssistChip`, and `SuggestionChip`. Automatically adds `minimumInteractiveComponentSize()`
 * when [onClick] is set so clickable pills keep a >= 48dp touch target.
 */
@Composable
fun PoracodeTagChip(
    text: String,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    trailingIcon: ImageVector? = null,
    onClick: (() -> Unit)? = null,
    selected: Boolean = false,
    enabled: Boolean = true,
    contentDescription: String? = null,
) {
    val colors = PoracodeTheme.colors
    val interaction = remember { MutableInteractionSource() }
    val isSelectableUnselected = !selected && onClick != null && trailingIcon == null
    val tint = if (isSelectableUnselected) colors.muted else colors.foreground
    val background = when {
        selected -> colors.foreground.copy(alpha = 0.08f)
        isSelectableUnselected -> Color.Transparent
        else -> colors.paneCard
    }
    val borderColor = if (selected) colors.hairlineStrong else colors.hairline
    val visualPill: @Composable (Modifier) -> Unit = { pillModifier ->
        Row(
            modifier = pillModifier
                .alpha(if (enabled) 1f else 0.45f)
                .height(28.dp)
                .clip(CircleShape)
                .background(background)
                .border(1.dp, borderColor, CircleShape)
                .padding(horizontal = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            if (icon != null) {
                Icon(icon, contentDescription = null, modifier = Modifier.size(14.dp), tint = tint)
            }
            Text(
                text,
                style = MaterialTheme.typography.labelMedium.copy(
                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                ),
                color = tint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (trailingIcon != null) {
                Icon(
                    trailingIcon,
                    contentDescription = null,
                    modifier = Modifier.size(13.dp),
                    tint = if (selected) tint else colors.muted,
                )
            }
        }
    }
    if (onClick != null) {
        Box(
            modifier = modifier
                .semantics { selectedSemantics = selected }
                .poracodePressable(interaction, enabled, contentDescription ?: text, onClick)
                .minimumInteractiveComponentSize(),
            contentAlignment = Alignment.Center,
        ) {
            visualPill(Modifier.scale(rememberPressScale(interaction)))
        }
    } else {
        visualPill(modifier)
    }
}

/**
 * Compatibility forwarding overload for existing pill call sites while Wave 2B
 * migrates callers to [PoracodeTagChip] (disambiguating from quiet picker [PoracodeChip]).
 */
@Composable
fun PoracodeChip(
    text: String,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    onClick: (() -> Unit)? = null,
    selected: Boolean = false,
    contentDescription: String? = null,
) {
    PoracodeTagChip(
        text = text,
        modifier = modifier,
        icon = icon,
        onClick = onClick,
        selected = selected,
        contentDescription = contentDescription,
    )
}
