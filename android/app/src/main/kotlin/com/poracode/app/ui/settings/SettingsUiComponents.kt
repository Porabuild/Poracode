package com.poracode.app.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuAnchorType
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.session.settings.SettingsOperationFailure
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeMutationFeedback
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun SettingsAccessBanner(
    access: SettingsUiAccess,
    needsRead: Boolean,
    needsProjectsManage: Boolean = false,
) {
    val message = when {
        !access.hasSelection -> stringResource(R.string.settings_no_host)
        !access.compatible -> stringResource(R.string.settings_protocol_mismatch)
        !access.ready -> stringResource(R.string.settings_not_ready)
        !access.online -> stringResource(R.string.settings_offline)
        needsRead && !access.canRead -> stringResource(R.string.settings_read_denied)
        needsProjectsManage && !access.canManageProjects ->
            stringResource(R.string.settings_manage_projects_denied)
        else -> null
    } ?: return
    PoracodeStatusBanner(
        message = message,
        tone = if (!access.online || !access.compatible) PoracodeBannerTone.Warning else PoracodeBannerTone.Info,
        icon = if (!access.online) PoracodeIcons.CloudOff else PoracodeIcons.Lock,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
    )
}

@Composable
internal fun SettingsSection(
    title: String,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    PoracodeCard(
        modifier = modifier,
        title = title,
        verticalSpacing = 10.dp,
        content = content,
    )
}

@Composable
internal fun SettingsCard(
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    PoracodeCard(
        modifier = modifier,
        verticalSpacing = 10.dp,
        content = content,
    )
}

@Composable
internal fun SettingsValueRow(label: String, value: String) {
    Row(
        Modifier.fillMaxWidth().semantics(mergeDescendants = true) {},
        horizontalArrangement = Arrangement.spacedBy(16.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Text(
            label,
            style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.weight(1f),
        )
        Text(
            value,
            style = MaterialTheme.typography.bodyMedium,
            color = PoracodeTheme.colors.muted,
        )
    }
}

@Composable
internal fun SettingsLoading(message: String) {
    Row(
        Modifier.fillMaxWidth().padding(16.dp)
            .semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
        Text(message, style = MaterialTheme.typography.bodyMedium, color = PoracodeTheme.colors.muted)
    }
}

@Composable
internal fun SettingsFailure(
    failure: SettingsOperationFailure?,
    onRetry: (() -> Unit)? = null,
) {
    if (failure == null) return
    PoracodeStatusBanner(
        message = settingsFailureMessage(failure),
        tone = PoracodeBannerTone.Danger,
        actionLabel = if (onRetry != null) stringResource(R.string.settings_retry) else null,
        onAction = onRetry,
    )
}

@Composable
internal fun SettingsMutationMessage(outcome: SettingsMutationOutcome?) {
    val errorMessage = when (outcome) {
        SettingsMutationOutcome.Stale -> stringResource(R.string.settings_host_changed)
        is SettingsMutationOutcome.Failed -> if (outcome.refreshedAfterAmbiguousResult) {
            stringResource(R.string.settings_change_uncertain)
        } else {
            settingsFailureMessage(outcome.failure)
        }
        else -> null
    }
    val successMessage = if (outcome == SettingsMutationOutcome.Applied) {
        stringResource(R.string.settings_saved)
    } else {
        null
    }
    if (errorMessage == null && successMessage == null) return
    PoracodeMutationFeedback(
        inFlight = false,
        errorMessage = errorMessage,
        successMessage = successMessage,
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SettingsDropdownRow(
    label: String?,
    value: String,
    options: List<Pair<String, String>>,
    enabled: Boolean = true,
    onSelect: (String) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    val selectedLabel = options.firstOrNull { it.first == value }?.second ?: value
    ExposedDropdownMenuBox(
        expanded = expanded && enabled,
        onExpandedChange = { if (enabled) expanded = it },
        modifier = Modifier.fillMaxWidth(),
    ) {
        PoracodeTextField(
            value = selectedLabel,
            onValueChange = {},
            readOnly = true,
            enabled = enabled,
            label = label?.let { text -> { Text(text) } },
            trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded && enabled) },
            modifier = Modifier
                .menuAnchor(ExposedDropdownMenuAnchorType.PrimaryNotEditable)
                .fillMaxWidth(),
        )
        ExposedDropdownMenu(expanded = expanded && enabled, onDismissRequest = { expanded = false }) {
            options.forEach { (optionValue, optionLabel) ->
                DropdownMenuItem(
                    text = { Text(optionLabel) },
                    onClick = {
                        onSelect(optionValue)
                        expanded = false
                    },
                )
            }
        }
    }
}

@Composable
internal fun settingsFailureMessage(failure: SettingsOperationFailure): String = when (failure) {
    SettingsOperationFailure.NoSession -> stringResource(R.string.settings_no_host)
    SettingsOperationFailure.Offline -> stringResource(R.string.settings_offline)
    SettingsOperationFailure.SessionNotReady -> stringResource(R.string.settings_not_ready)
    SettingsOperationFailure.ProtocolMismatch ->
        stringResource(R.string.settings_protocol_mismatch)
    SettingsOperationFailure.AuthenticationRequired ->
        stringResource(R.string.settings_authentication_required)
    is SettingsOperationFailure.AuthorizationDenied ->
        stringResource(R.string.settings_permission_denied)
    is SettingsOperationFailure.Remote -> if (failure.requestMayHaveCommitted) {
        stringResource(R.string.settings_change_uncertain)
    } else {
        stringResource(R.string.settings_request_failed)
    }
}
