package com.poracode.app.ui.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.CustomThemeColorMath
import com.poracode.app.ui.theme.CustomThemePalette
import com.poracode.app.ui.theme.PoracodeColors
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import java.util.Locale

@Composable
internal fun CustomThemeHexFieldRow(
    label: String,
    value: String,
    placeholder: String,
    onValueChange: (String) -> Unit,
) {
    val parsedColor = remember(value) {
        CustomThemePalette.normalizedHex(value)?.let { CustomThemeColorMath.parseColor(it) }
    }
    val colors = PoracodeTheme.colors
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .size(28.dp)
                .clip(RoundedCornerShape(6.dp))
                .background(parsedColor ?: colors.default)
                .border(1.dp, colors.border, RoundedCornerShape(6.dp)),
        )
        PoracodeTextField(
            value = value,
            onValueChange = onValueChange,
            label = { Text(label) },
            placeholder = { Text(placeholder) },
            singleLine = true,
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
internal fun CustomThemePreviewCard(
    colors: PoracodeColors,
    themeName: String,
) {
    val shape = RoundedCornerShape(PoracodeRadius.contentSurface)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(IntrinsicSize.Min)
            .heightIn(min = 120.dp)
            .clip(shape)
            .background(colors.background)
            .border(1.dp, colors.border, shape),
    ) {
        Column(
            modifier = Modifier
                .width(110.dp)
                .fillMaxHeight()
                .background(colors.sidebarBackground ?: colors.surface)
                .padding(8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    themeName,
                    style = PoracodeTextStyles.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.foreground,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                Box(Modifier.size(5.dp).clip(CircleShape).background(colors.accent))
            }
            Box(
                Modifier
                    .fillMaxWidth()
                    .height(22.dp)
                    .clip(RoundedCornerShape(6.dp))
                    .background(colors.sidebarRowActive ?: colors.rowActive),
            )
            Box(
                Modifier
                    .fillMaxWidth()
                    .height(18.dp)
                    .clip(RoundedCornerShape(6.dp))
                    .background(colors.listRow),
            )
        }
        Box(Modifier.width(1.dp).fillMaxHeight().background(colors.hairline))
        Column(
            modifier = Modifier.weight(1f).fillMaxHeight().padding(10.dp),
            verticalArrangement = Arrangement.SpaceBetween,
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    stringResource(R.string.custom_theme_preview_title),
                    style = PoracodeTextStyles.rowTitle.copy(fontWeight = FontWeight.Medium),
                    color = colors.foreground,
                    maxLines = 1,
                )
                Text(
                    stringResource(R.string.custom_theme_preview_subtitle),
                    style = PoracodeTextStyles.rowMeta,
                    color = colors.muted,
                    maxLines = 1,
                )
            }
            Spacer(Modifier.height(12.dp))
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(32.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(colors.composerSurface)
                    .border(1.dp, colors.hairline, RoundedCornerShape(10.dp))
                    .padding(horizontal = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Spacer(Modifier.weight(1f))
                Box(
                    Modifier
                        .size(20.dp)
                        .clip(CircleShape)
                        .background(colors.accentSoft),
                    contentAlignment = Alignment.Center,
                ) {
                    Box(Modifier.size(6.dp).clip(CircleShape).background(colors.accent))
                }
            }
        }
    }
}

@Composable
internal fun CustomThemeContrastCard(ratios: Map<String, Double>) {
    val colors = PoracodeTheme.colors
    SettingsCard {
        Text(
            stringResource(R.string.custom_theme_contrast_title),
            style = PoracodeTextStyles.sheetTitle,
            color = colors.foreground,
        )
        listOf(
            "content" to R.string.custom_theme_field_content,
            "surface" to R.string.custom_theme_field_surface,
            "muted" to R.string.custom_theme_secondary_text,
            "accent" to R.string.custom_theme_field_accent,
        ).forEach { (key, labelRes) ->
            val ratio = ratios[key]
            val good = ratio != null && ratio >= 4.5
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    stringResource(labelRes),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.foreground,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    ratio?.let { String.format(Locale.US, "%.1f:1", it) } ?: "—",
                    style = PoracodeTextStyles.monoMeta,
                    color = colors.muted,
                )
                if (ratio != null) {
                    Text(
                        stringResource(
                            if (good) R.string.custom_theme_good_contrast
                            else R.string.custom_theme_low_contrast,
                        ),
                        style = PoracodeTextStyles.rowMeta.copy(fontWeight = FontWeight.SemiBold),
                        color = if (good) colors.success else colors.warning,
                    )
                }
            }
        }
    }
}

internal fun CustomThemePalette.Field.labelRes(): Int = when (this) {
    CustomThemePalette.Field.Bg -> R.string.custom_theme_field_bg
    CustomThemePalette.Field.Surface -> R.string.custom_theme_field_surface
    CustomThemePalette.Field.Fg -> R.string.custom_theme_field_fg
    CustomThemePalette.Field.Accent -> R.string.custom_theme_field_accent
    CustomThemePalette.Field.AccentFg -> R.string.custom_theme_field_accent_fg
    CustomThemePalette.Field.Border -> R.string.custom_theme_field_border
    CustomThemePalette.Field.Sidebar -> R.string.custom_theme_field_sidebar
    CustomThemePalette.Field.Content -> R.string.custom_theme_field_content
    CustomThemePalette.Field.Composer -> R.string.custom_theme_field_composer
    CustomThemePalette.Field.SidebarRowActive -> R.string.custom_theme_field_sidebar_active
}
