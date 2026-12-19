package com.poracode.app.ui.onboarding

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.session.AppSession
import com.poracode.app.ui.components.PoracodeAccentButton
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * BROWSABLE deep-link / scanned-link confirmation gate.
 *
 * Shows the sanitized host only — never the token. This gate always owns the
 * whole screen so a link can never silently replace an existing desktop.
 */
@Composable
internal fun PendingPairConfirmCard(
    pending: AppSession.PendingPairConfirmUi,
    replacesExisting: Boolean,
    isPairing: Boolean,
    onConfirmPendingPair: (() -> Unit)?,
    onCancelPendingPair: (() -> Unit)?,
) {
    val colors = PoracodeTheme.colors
    val confirmCd = stringResource(R.string.confirm_pair_button)
    val cancelCd = stringResource(R.string.cancel_pair_button)
    val hostDescription = stringResource(R.string.confirm_pair_host_description, pending.sanitizedHost)
    PoracodeCard(
        modifier = Modifier.fillMaxWidth().padding(top = 24.dp),
        containerColor = colors.paneCard,
        borderColor = colors.hairline,
        contentPadding = PaddingValues(20.dp),
        verticalSpacing = 12.dp,
    ) {
        Icon(
            PoracodeIcons.VerifiedUser,
            contentDescription = null,
            modifier = Modifier.size(32.dp),
            tint = colors.accent,
        )
        Text(
            stringResource(R.string.confirm_pair_title),
            style = MaterialTheme.typography.titleLarge,
            color = colors.foreground,
            modifier = Modifier.semantics { heading() },
        )
        Text(
            stringResource(R.string.confirm_pair_message, pending.sanitizedHost),
            style = MaterialTheme.typography.bodyMedium,
            color = colors.muted,
            modifier = Modifier.semantics { contentDescription = hostDescription },
        )
        if (replacesExisting) {
            Text(
                stringResource(R.string.confirm_pair_replace_warning),
                style = MaterialTheme.typography.bodySmall,
                color = colors.danger,
            )
        }
        Row(
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            PoracodeAccentButton(
                onClick = { onConfirmPendingPair?.invoke() },
                enabled = !isPairing && onConfirmPendingPair != null,
                modifier = Modifier.semantics { contentDescription = confirmCd },
            ) {
                Text(stringResource(R.string.confirm_pair_button))
            }
            TextButton(
                onClick = { onCancelPendingPair?.invoke() },
                enabled = onCancelPendingPair != null,
                modifier = Modifier.semantics { contentDescription = cancelCd },
            ) {
                Text(stringResource(R.string.cancel_pair_button), color = colors.foreground)
            }
        }
    }
}
