package com.poracode.app.ui.components

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeTheme
import dev.chrisbanes.haze.HazeInput
import dev.chrisbanes.haze.blur.hazeBlur

/**
 * The PWA's floating "glass" material (`--m-glass-surface`, hairline border and
 * `--m-floating-control-shadow`) shared by phone floating circle buttons, the
 * bottom pill, and transient banners over scrolling content.
 */
@Composable
fun Modifier.poracodeFloatingSurface(shape: Shape = CircleShape, pressed: Boolean = false): Modifier {
    val colors = PoracodeTheme.colors
    val hazeState = LocalPoracodeHazeState.current
    val fallbackGlass = colors.glass.copy(alpha = poracodeGlassFallbackAlpha(colors.glass.alpha))
    val fill = if (pressed) colors.foreground.copy(alpha = 0.10f).compositeOver(fallbackGlass) else fallbackGlass
    var surface = this
        .shadow(
            elevation = if (colors.isDark) 10.dp else 3.dp,
            shape = shape,
            ambientColor = colors.floatingShadow,
            spotColor = colors.floatingShadow,
        )
        .clip(shape)
    surface = if (hazeState != null) {
        surface.hazeBlur(
            input = HazeInput.Sources(hazeState),
            style = poracodeGlassStyle(),
        )
    } else {
        surface.background(fill)
    }
    return surface.border(1.dp, colors.hairline.copy(alpha = colors.hairline.alpha * 0.55f), shape)
}

/** Shared 44 dp glass circle used by floating and bottom-row actions (`MobileCircleButton`). */
@Composable
fun PoracodeCircleButton(
    icon: ImageVector,
    contentDescription: String?,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    tint: Color = Color.Unspecified,
    size: Dp = PoracodeMetrics.tapTarget,
    onLongClick: (() -> Unit)? = null,
    badge: (@Composable () -> Unit)? = null,
) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    Box(
        modifier = modifier
            .size(size)
            .scale(rememberPressScale(interaction))
            .poracodeFloatingSurface(pressed = pressed)
            .poracodePressable(interaction, enabled, contentDescription, onClick, onLongClick = onLongClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            icon,
            contentDescription = contentDescription,
            modifier = Modifier.size(18.dp),
            tint = poracodeIconTint(enabled, tint),
        )
        badge?.invoke()
    }
}

/** Glass capsule matching the circle buttons beside it, e.g. the home "Plan, ask, build…" prompt. */
@Composable
fun PoracodeFloatingPill(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    contentDescription: String? = null,
    content: @Composable RowScope.() -> Unit,
) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    Row(
        modifier = modifier
            .height(PoracodeMetrics.tapTarget)
            .scale(rememberPressScale(interaction))
            .poracodeFloatingSurface(pressed = pressed)
            .poracodePressable(interaction, enabled, contentDescription, onClick)
            .padding(horizontal = 18.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        content = content,
    )
}

/**
 * Thumb-reachable bottom control row (`MobilePageBottomBar`): a leading action,
 * page-owned center content, and a trailing primary action, floating above the
 * navigation bar.
 */
@Composable
fun PoracodeBottomBar(
    modifier: Modifier = Modifier,
    leading: (@Composable () -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
    center: @Composable RowScope.() -> Unit = {},
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .navigationBarsPadding()
            .padding(
                start = PoracodeMetrics.pageInline,
                end = PoracodeMetrics.pageInline,
                bottom = PoracodeMetrics.floatingBottom,
                top = 8.dp,
            ),
        horizontalArrangement = Arrangement.spacedBy(PoracodeMetrics.floatingGap),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        leading?.invoke()
        Row(
            Modifier.weight(1f),
            horizontalArrangement = Arrangement.Center,
            verticalAlignment = Alignment.CenterVertically,
            content = center,
        )
        trailing?.invoke()
    }
}

@Composable
internal fun poracodeIconTint(enabled: Boolean, tint: Color): Color {
    val colors = PoracodeTheme.colors
    return when {
        !enabled -> colors.muted.copy(alpha = 0.5f)
        tint != Color.Unspecified -> tint
        else -> colors.foreground
    }
}

@OptIn(ExperimentalFoundationApi::class)
internal fun Modifier.poracodePressable(
    interaction: MutableInteractionSource,
    enabled: Boolean,
    label: String?,
    onClick: () -> Unit,
    role: Role = Role.Button,
    onLongClick: (() -> Unit)? = null,
): Modifier = combinedClickable(
    interactionSource = interaction,
    indication = null,
    enabled = enabled,
    role = role,
    onClickLabel = label,
    onClick = onClick,
    onLongClick = onLongClick,
)
