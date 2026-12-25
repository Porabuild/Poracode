package com.poracode.app.push

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
fun PushPermissionCard(state: PushUiState, onAction: () -> Unit) {
    val content = when (state.availability) {
        PushAvailability.NotConfigured -> Triple(
            R.string.push_not_configured_title,
            R.string.push_not_configured_message,
            null,
        )
        PushAvailability.StorageUnavailable -> Triple(
            R.string.push_unavailable_title,
            R.string.push_unavailable_message,
            null,
        )
        PushAvailability.PermissionRequired -> Triple(
            R.string.push_permission_title,
            R.string.push_permission_message,
            R.string.push_permission_enable,
        )
        PushAvailability.PermissionDenied -> Triple(
            R.string.push_permission_denied_title,
            R.string.push_permission_denied_message,
            R.string.push_permission_open_settings,
        )
        PushAvailability.TokenPending, PushAvailability.Available -> return
    }
    PoracodeCard(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
        contentPadding = PaddingValues(12.dp),
    ) {
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    stringResource(content.first),
                    style = MaterialTheme.typography.titleSmall,
                    color = PoracodeTheme.colors.foreground,
                )
                Text(
                    stringResource(content.second),
                    style = MaterialTheme.typography.bodySmall,
                    color = PoracodeTheme.colors.muted,
                )
            }
            content.third?.let { label ->
                PoracodeActionButton(
                    label = stringResource(label),
                    variant = PoracodeButtonVariant.Tonal,
                    onClick = onAction,
                )
            }
        }
    }
}
