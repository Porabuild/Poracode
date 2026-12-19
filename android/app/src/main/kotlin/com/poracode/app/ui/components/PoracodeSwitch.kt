package com.poracode.app.ui.components

import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.scale
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * Neutral-accent Poracode switch: monochrome foreground/background track & thumb
 * when checked so settings and forms stay calm without indigo/purple M3 tinting.
 * Raw Material `Switch(` is confined here (enforced by `NeutralAccentGateTest`).
 */
@Composable
fun PoracodeSwitch(
    checked: Boolean,
    onCheckedChange: ((Boolean) -> Unit)?,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    val colors = PoracodeTheme.colors
    val haptics = LocalHapticFeedback.current
    Switch(
        checked = checked,
        onCheckedChange = onCheckedChange?.let { change ->
            { value: Boolean ->
                haptics.performHapticFeedback(
                    if (value) HapticFeedbackType.ToggleOn else HapticFeedbackType.ToggleOff,
                )
                change(value)
            }
        },
        modifier = modifier.scale(0.84f),
        enabled = enabled,
        colors = SwitchDefaults.colors(
            checkedThumbColor = colors.background,
            checkedTrackColor = colors.foreground,
            checkedBorderColor = Color.Transparent,
            uncheckedThumbColor = colors.muted,
            uncheckedTrackColor = colors.default,
            uncheckedBorderColor = colors.hairline,
            disabledCheckedThumbColor = colors.background.copy(alpha = 0.7f),
            disabledCheckedTrackColor = colors.foreground.copy(alpha = 0.35f),
            disabledCheckedBorderColor = Color.Transparent,
            disabledUncheckedThumbColor = colors.muted.copy(alpha = 0.5f),
            disabledUncheckedTrackColor = colors.default.copy(alpha = 0.5f),
            disabledUncheckedBorderColor = colors.hairline.copy(alpha = 0.5f),
        ),
    )
}
