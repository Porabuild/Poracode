package com.poracode.app.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.ui.theme.GeistMono
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * Accessible Material 3 stepper row for numeric settings (font sizes, intervals,
 * limits) with >= 48dp `-` / `+` touch targets via [PoracodeTonalIconButton],
 * field-scoped TalkBack labels, and tabular `GeistMono` value readout.
 */
@Composable
fun PoracodeStepperRow(
    label: String,
    valueText: String,
    canDecrement: Boolean,
    canIncrement: Boolean,
    onDecrement: () -> Unit,
    onIncrement: () -> Unit,
    decrementContentDescription: String,
    incrementContentDescription: String,
    modifier: Modifier = Modifier,
    description: String? = null,
    enabled: Boolean = true,
) {
    val colors = PoracodeTheme.colors
    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(
            modifier = Modifier
                .weight(1f)
                .semantics(mergeDescendants = true) {},
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                label,
                style = MaterialTheme.typography.labelLarge,
                color = if (enabled) colors.foreground else colors.muted,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            if (!description.isNullOrBlank()) {
                Text(
                    description,
                    style = PoracodeTextStyles.rowDescription,
                    color = colors.muted,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            PoracodeTonalIconButton(
                icon = PoracodeIcons.Remove,
                contentDescription = decrementContentDescription,
                onClick = onDecrement,
                enabled = enabled && canDecrement,
            )
            Text(
                valueText,
                modifier = Modifier.widthIn(min = 44.dp),
                style = MaterialTheme.typography.labelLarge.copy(
                    fontFamily = GeistMono,
                    fontWeight = FontWeight.Medium,
                ),
                color = if (enabled) colors.foreground else colors.muted,
                textAlign = TextAlign.Center,
                maxLines = 1,
            )
            PoracodeTonalIconButton(
                icon = PoracodeIcons.Add,
                contentDescription = incrementContentDescription,
                onClick = onIncrement,
                enabled = enabled && canIncrement,
            )
        }
    }
}
