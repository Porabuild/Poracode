package com.poracode.app.ui.hosts

import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.res.stringResource
import com.poracode.app.R
import com.poracode.app.model.HostRecord
import com.poracode.app.storage.HostCatalog
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeTextField

/**
 * Local removal confirmation. A host-owned environment names its own removal;
 * removing the paired parent that still has dependent environment records warns
 * that the cascade forgets those local records and their child credentials.
 */
@Composable
internal fun HostRemovalDialog(
    host: HostRecord,
    dependents: Int,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.hosts_remove_confirm_title, host.label)) },
        text = {
            Text(
                when {
                    host.environment != null -> stringResource(
                        R.string.environments_remove_local_message,
                    )
                    dependents > 0 -> stringResource(
                        R.string.environments_remove_parent_message,
                        host.label,
                        dependents,
                    )
                    else -> stringResource(R.string.hosts_remove_confirm_message)
                },
            )
        },
        confirmButton = {
            PoracodeActionButton(
                label = stringResource(R.string.hosts_remove_action),
                onClick = onConfirm,
                variant = PoracodeButtonVariant.DangerOutlined,
            )
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text(stringResource(R.string.cancel_pair_button))
            }
        },
    )
}

@Composable
internal fun RenameHostDialog(
    host: HostRecord,
    onDismiss: () -> Unit,
    onRename: (String) -> Unit,
) {
    var label by rememberSaveable(host.connectionId.value) { mutableStateOf(host.label) }
    val normalized = label.trim()
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.hosts_rename_title)) },
        text = {
            PoracodeTextField(
                value = label,
                onValueChange = { if (it.length <= HostCatalog.MAX_HOST_LABEL_LENGTH) label = it },
                label = { Text(stringResource(R.string.hosts_name_label)) },
                singleLine = true,
            )
        },
        confirmButton = {
            PoracodeActionButton(
                label = stringResource(R.string.hosts_rename_action),
                onClick = { onRename(normalized) },
                enabled = normalized.isNotEmpty() && normalized != host.label,
                variant = PoracodeButtonVariant.PrimaryNeutral,
            )
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text(stringResource(R.string.cancel_pair_button))
            }
        },
    )
}
