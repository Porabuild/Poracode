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
 * Theme-accent switch matching the PWA: accent track/thumb when checked.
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
            checkedThumbColor = colors.accentForeground,
            checkedTrackColor = colors.accent,
            checkedBorderColor = Color.Transparent,
            uncheckedThumbColor = colors.muted,
            uncheckedTrackColor = colors.default,
            uncheckedBorderColor = colors.border,
        ),
    )
}
