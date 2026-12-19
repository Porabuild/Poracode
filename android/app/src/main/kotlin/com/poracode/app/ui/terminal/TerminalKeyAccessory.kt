package com.poracode.app.ui.terminal

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import com.poracode.remote.v3.generated.TerminalHardwareKey

/** A touch-accessible virtual key with no dedicated physical-keyboard equivalent on-screen. */
enum class TerminalVirtualKey {
    Tab,
    Escape,
    Enter,
    Backspace,
    Up,
    Down,
    Left,
    Right,
    T,
    C,
    D,
    L,
}

/**
 * Encodes a virtual key press into the byte sequence the PTY expects, honoring toggled
 * Ctrl, Shift, and Alt modifiers (arrows -> xterm CSI 1;mod, Shift+Tab -> CSI Z,
 * Ctrl+letter -> C0 control codes, Alt+key -> ESC-prefixed chord).
 */
internal fun terminalVirtualKeySequence(
    key: TerminalVirtualKey,
    ctrlActive: Boolean,
    shiftActive: Boolean = false,
    altActive: Boolean = false,
): String {
    val arrow = arrowSuffix(key)
    if (arrow != null) {
        val mod = 1 + (if (shiftActive) 1 else 0) + (if (altActive) 2 else 0) + (if (ctrlActive) 4 else 0)
        return if (mod > 1) "\u001b[1;${mod}$arrow" else "\u001b[$arrow"
    }
    if (key == TerminalVirtualKey.Tab) {
        return if (shiftActive) "\u001b[Z" else "\t"
    }
    if (ctrlActive) {
        controlCode(key)?.let { code ->
            return if (altActive) "\u001b$code" else code
        }
    }
    val base = when (key) {
        TerminalVirtualKey.Tab -> "\t"
        TerminalVirtualKey.Escape -> "\u001b"
        TerminalVirtualKey.Enter -> "\r"
        TerminalVirtualKey.Backspace -> "\u007f"
        TerminalVirtualKey.Up -> "\u001b[A"
        TerminalVirtualKey.Down -> "\u001b[B"
        TerminalVirtualKey.Right -> "\u001b[C"
        TerminalVirtualKey.Left -> "\u001b[D"
        TerminalVirtualKey.T -> if (shiftActive) "T" else "t"
        TerminalVirtualKey.C -> if (shiftActive) "C" else "c"
        TerminalVirtualKey.D -> if (shiftActive) "D" else "d"
        TerminalVirtualKey.L -> if (shiftActive) "L" else "l"
    }
    return if (altActive && key != TerminalVirtualKey.Escape) "\u001b$base" else base
}

private fun arrowSuffix(key: TerminalVirtualKey): String? = when (key) {
    TerminalVirtualKey.Up -> "A"
    TerminalVirtualKey.Down -> "B"
    TerminalVirtualKey.Right -> "C"
    TerminalVirtualKey.Left -> "D"
    else -> null
}

/** C0 control byte for a Ctrl+letter virtual key, matching the shared C0 fold band. */
private fun controlCode(key: TerminalVirtualKey): String? = when (key) {
    TerminalVirtualKey.C -> c0(0x03)
    TerminalVirtualKey.D -> c0(0x04)
    TerminalVirtualKey.L -> c0(0x0C)
    TerminalVirtualKey.T -> c0(0x14)
    else -> null
}

/** Renders one C0 control byte without ever producing a broken UTF-16 char. */
internal fun c0(code: Int): String = String(byteArrayOf(code.toByte()), Charsets.ISO_8859_1)

/** Maps a Compose [Key] onto the normalized generated hardware key, or null. */
internal fun terminalHardwareKey(key: Key): TerminalHardwareKey? = when (key) {
    Key.Escape -> TerminalHardwareKey.Escape
    Key.Tab -> TerminalHardwareKey.Tab
    Key.Enter -> TerminalHardwareKey.Enter
    Key.Backspace -> TerminalHardwareKey.Backspace
    Key.DirectionUp -> TerminalHardwareKey.Up
    Key.DirectionDown -> TerminalHardwareKey.Down
    Key.DirectionLeft -> TerminalHardwareKey.Left
    Key.DirectionRight -> TerminalHardwareKey.Right
    Key.MoveHome -> TerminalHardwareKey.Home
    Key.MoveEnd -> TerminalHardwareKey.End
    Key.PageUp -> TerminalHardwareKey.PageUp
    Key.PageDown -> TerminalHardwareKey.PageDown
    else -> null
}

/**
 * Compact Poracode-styled virtual key cap meeting 48dp touch target ergonomics while keeping
 * the terminal accessory row slim on phones, foldables, and tablets.
 */
@Composable
internal fun TerminalKeyButton(
    enabled: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    label: String? = null,
    icon: ImageVector? = null,
    contentDescription: String? = null,
) {
    val colors = PoracodeTheme.colors
    val contentColor = if (enabled) colors.foreground else colors.muted.copy(alpha = 0.5f)
    Surface(
        onClick = onClick,
        enabled = enabled,
        shape = RoundedCornerShape(8.dp),
        color = colors.surfaceSecondary,
        contentColor = contentColor,
        border = BorderStroke(1.dp, colors.separator),
        modifier = modifier
            .minimumInteractiveComponentSize()
            .heightIn(min = 34.dp),
    ) {
        Box(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
            contentAlignment = Alignment.Center,
        ) {
            when {
                icon != null -> Icon(
                    imageVector = icon,
                    contentDescription = contentDescription,
                    modifier = Modifier.size(16.dp),
                    tint = contentColor,
                )
                label != null -> Text(
                    text = label,
                    style = MaterialTheme.typography.labelMedium,
                    color = contentColor,
                )
            }
        }
    }
}

/**
 * PWA/iOS-parity virtual terminal key accessory row: Ctrl, Shift (`⇧`), Alt (`⌥`),
 * Tab, Esc, Backspace, Enter, arrows, T, C, D, L, and optional keyboard toggle.
 */
@Composable
fun TerminalKeyAccessory(
    isEnabled: Boolean,
    ctrlActive: Boolean,
    onCtrlToggle: () -> Unit,
    onKey: (TerminalVirtualKey) -> Unit,
    modifier: Modifier = Modifier,
    shiftActive: Boolean = false,
    onShiftToggle: (() -> Unit)? = null,
    altActive: Boolean = false,
    onAltToggle: (() -> Unit)? = null,
    onToggleKeyboard: (() -> Unit)? = null,
    trailingContent: (@Composable RowScope.() -> Unit)? = null,
) {
    Row(
        modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (onToggleKeyboard != null) {
            TerminalKeyButton(
                enabled = true,
                icon = PoracodeIcons.KeyboardArrowDown,
                contentDescription = stringResource(R.string.terminal_key_keyboard),
                onClick = onToggleKeyboard,
            )
        }
        PoracodeTagChip(
            text = stringResource(R.string.terminal_control_modifier),
            selected = ctrlActive,
            enabled = isEnabled,
            onClick = onCtrlToggle,
        )
        if (onShiftToggle != null) {
            PoracodeTagChip(
                text = "⇧",
                selected = shiftActive,
                enabled = isEnabled,
                onClick = onShiftToggle,
                contentDescription = stringResource(R.string.terminal_key_shift),
            )
        }
        if (onAltToggle != null) {
            PoracodeTagChip(
                text = stringResource(R.string.terminal_key_alt),
                selected = altActive,
                enabled = isEnabled,
                onClick = onAltToggle,
            )
        }
        TerminalKeyButton(
            enabled = isEnabled,
            label = stringResource(R.string.terminal_tab),
            onClick = { onKey(TerminalVirtualKey.Tab) },
        )
        TerminalKeyButton(
            enabled = isEnabled,
            label = stringResource(R.string.terminal_key_escape),
            onClick = { onKey(TerminalVirtualKey.Escape) },
        )
        TerminalKeyButton(
            enabled = isEnabled,
            label = stringResource(R.string.terminal_key_backspace),
            onClick = { onKey(TerminalVirtualKey.Backspace) },
        )
        TerminalKeyButton(
            enabled = isEnabled,
            label = stringResource(R.string.terminal_key_enter),
            onClick = { onKey(TerminalVirtualKey.Enter) },
        )
        TerminalKeyButton(
            enabled = isEnabled,
            icon = PoracodeIcons.KeyboardArrowLeft,
            contentDescription = stringResource(R.string.terminal_key_arrow_left),
            onClick = { onKey(TerminalVirtualKey.Left) },
        )
        TerminalKeyButton(
            enabled = isEnabled,
            icon = PoracodeIcons.KeyboardArrowUp,
            contentDescription = stringResource(R.string.terminal_key_arrow_up),
            onClick = { onKey(TerminalVirtualKey.Up) },
        )
        TerminalKeyButton(
            enabled = isEnabled,
            icon = PoracodeIcons.KeyboardArrowDown,
            contentDescription = stringResource(R.string.terminal_key_arrow_down),
            onClick = { onKey(TerminalVirtualKey.Down) },
        )
        TerminalKeyButton(
            enabled = isEnabled,
            icon = PoracodeIcons.KeyboardArrowRight,
            contentDescription = stringResource(R.string.terminal_key_arrow_right),
            onClick = { onKey(TerminalVirtualKey.Right) },
        )
        TerminalKeyButton(enabled = isEnabled, label = "T", onClick = { onKey(TerminalVirtualKey.T) })
        TerminalKeyButton(enabled = isEnabled, label = "C", onClick = { onKey(TerminalVirtualKey.C) })
        TerminalKeyButton(enabled = isEnabled, label = "D", onClick = { onKey(TerminalVirtualKey.D) })
        TerminalKeyButton(enabled = isEnabled, label = "L", onClick = { onKey(TerminalVirtualKey.L) })
        trailingContent?.invoke(this)
    }
}
