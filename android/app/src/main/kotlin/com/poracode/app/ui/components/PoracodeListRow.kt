package com.poracode.app.ui.components

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

/** Resting list row surface shared by threads, connections, projects, and ports (`m-thread-row`). */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun PoracodeListRow(
    modifier: Modifier = Modifier,
    onClick: (() -> Unit)? = null,
    onLongClick: (() -> Unit)? = null,
    onLongClickLabel: String? = null,
    onClickLabel: String? = null,
    selected: Boolean = false,
    enabled: Boolean = true,
    containerColor: Color? = null,
    contentPadding: PaddingValues = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
    content: @Composable RowScope.() -> Unit,
) {
    val colors = PoracodeTheme.colors
    val haptics = LocalHapticFeedback.current
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val shape = RoundedCornerShape(PoracodeRadius.contentSurface)
    val baseFill = containerColor ?: colors.paneCard
    val clickable = if (onClick != null || onLongClick != null) {
        Modifier.combinedClickable(
            interactionSource = interaction,
            indication = null,
            enabled = enabled,
            role = Role.Button,
            onLongClickLabel = onLongClickLabel,
            onClickLabel = onClickLabel,
            onClick = onClick ?: {},
            onLongClick = onLongClick?.let { action ->
                {
                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                    action()
                }
            },
        )
    } else {
        Modifier
    }
    Row(
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = PoracodeMetrics.tapTarget)
            .clip(shape)
            .background(
                when {
                    pressed || selected -> if (baseFill == Color.Transparent) {
                        colors.rowActive
                    } else {
                        colors.rowActive.compositeOver(baseFill)
                    }
                    else -> baseFill
                },
            )
            .then(
                if (baseFill != Color.Transparent) {
                    Modifier.border(1.dp, colors.hairlineSoft, shape)
                } else {
                    Modifier
                },
            )
            .then(clickable)
            .padding(contentPadding),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically,
        content = content,
    )
}

/** Title and optional muted description stacked inside a [PoracodeListRow]. */
@Composable
fun RowScope.PoracodeRowText(
    title: String,
    modifier: Modifier = Modifier,
    description: String? = null,
    titleColor: Color = PoracodeTheme.colors.foreground,
    maxDescriptionLines: Int = 1,
) {
    Column(modifier.weight(1f)) {
        Text(
            title,
            style = MaterialTheme.typography.labelLarge,
            color = titleColor,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (!description.isNullOrBlank()) {
            Text(
                description,
                style = PoracodeTextStyles.rowDescription,
                color = PoracodeTheme.colors.muted,
                maxLines = maxDescriptionLines,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/** 28 dp icon tile with a hairline border, as in the PWA settings and more lists. */
@Composable
fun PoracodeIconTile(
    icon: ImageVector,
    modifier: Modifier = Modifier,
    tint: Color = PoracodeTheme.colors.muted,
) {
    Box(
        modifier
            .size(28.dp)
            .border(1.dp, PoracodeTheme.colors.hairline, RoundedCornerShape(PoracodeRadius.chip)),
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, contentDescription = null, modifier = Modifier.size(16.dp), tint = tint)
    }
}
