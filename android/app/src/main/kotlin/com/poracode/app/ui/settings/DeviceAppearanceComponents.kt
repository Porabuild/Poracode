package com.poracode.app.ui.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.storage.DeviceSettingsState
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeStepperRow
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import com.poracode.app.ui.theme.PoracodeThemePreset

@Composable
internal fun AppearanceTextSizeRow(value: Int, onChange: (Int) -> Unit) {
    val label = stringResource(R.string.settings_chat_text_size)
    PoracodeStepperRow(
        label = label,
        valueText = stringResource(R.string.settings_text_size_sp, value),
        canDecrement = value > DeviceSettingsState.MIN_TERMINAL_TEXT_SIZE_SP,
        canIncrement = value < DeviceSettingsState.MAX_TERMINAL_TEXT_SIZE_SP,
        onDecrement = { onChange(value - 1) },
        onIncrement = { onChange(value + 1) },
        decrementContentDescription = stringResource(R.string.settings_stepper_decrease, label),
        incrementContentDescription = stringResource(R.string.settings_stepper_increase, label),
    )
}

@Composable
internal fun ThemePresetRow(
    preset: PoracodeThemePreset,
    selected: Boolean,
    onSelect: () -> Unit,
    trailingChevron: Boolean = false,
) {
    val colors = PoracodeTheme.colors
    PoracodeListRow(
        onClick = onSelect,
        onClickLabel = preset.label,
        containerColor = if (trailingChevron) Color.Transparent else null,
        contentPadding = PaddingValues(horizontal = if (trailingChevron) 4.dp else 8.dp, vertical = 8.dp),
    ) {
        ThemeSwatch(preset)
        Text(
            preset.label,
            Modifier.weight(1f),
            style = PoracodeTextStyles.rowTitle,
            color = colors.foreground,
            maxLines = 1,
        )
        if (selected) {
            Icon(
                PoracodeIcons.Check,
                contentDescription = null,
                modifier = Modifier.size(18.dp),
                tint = colors.foreground,
            )
        } else if (trailingChevron) {
            Icon(
                PoracodeIcons.KeyboardArrowRight,
                contentDescription = null,
                modifier = Modifier.size(18.dp),
                tint = colors.muted,
            )
        }
    }
}

/** 3-stripe Poracode theme swatch (background | surface | accent), matching PWA and iOS. */
@Composable
internal fun ThemeSwatch(preset: PoracodeThemePreset) {
    val variant = if (PoracodeTheme.colors.isDark) preset.dark else preset.light
    val shape = RoundedCornerShape(7.dp)
    Row(
        modifier = Modifier
            .size(40.dp, 24.dp)
            .clip(shape)
            .border(1.dp, variant.border, shape),
    ) {
        Box(Modifier.weight(1f).fillMaxHeight().background(variant.background))
        Box(Modifier.weight(1f).fillMaxHeight().background(variant.surface))
        Box(Modifier.weight(1f).fillMaxHeight().background(variant.accent))
    }
}
