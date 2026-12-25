package com.poracode.app.ui.repositories

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.repositories.ConfirmedRepositoryWork
import com.poracode.app.session.repositories.WorktreeRemovalFindings
import com.poracode.app.session.repositories.WorktreeRemovalState
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * Confirms removing a worktree of several repositories. [onConfirm] gets exactly the work
 * this dialog shows, or null when nothing would be lost.
 */
@Composable
internal fun RepositoryRemovalDialog(
    state: WorktreeRemovalState,
    onConfirm: (confirmedWork: List<ConfirmedRepositoryWork>?) -> Unit,
    onRetry: () -> Unit,
    onDismiss: () -> Unit,
) {
    val resources = LocalResources.current
    val colors = PoracodeTheme.colors
    val isUnchecked = state.findings is WorktreeRemovalFindings.Unchecked
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = colors.surface,
        titleContentColor = colors.foreground,
        textContentColor = colors.foreground,
        title = { Text(stringResource(R.string.repositories_delete_worktree)) },
        text = {
            Column(
                Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(state.path, style = MaterialTheme.typography.bodySmall, color = colors.muted)
                if (state.isChecking) {
                    CircularProgressIndicator(Modifier.size(20.dp), color = colors.muted, strokeWidth = 2.dp)
                } else {
                    RepositoryText.removal(resources, state)?.let {
                        Text(it, style = MaterialTheme.typography.bodyMedium)
                    }
                    (state.findings as? WorktreeRemovalFindings.Checked)?.listed?.forEach {
                        Text(
                            RepositoryText.removalLine(resources, it),
                            style = MaterialTheme.typography.bodyMedium,
                        )
                    }
                }
            }
        },
        confirmButton = {
            if (isUnchecked && !state.isChecking) {
                PoracodeActionButton(stringResource(R.string.repositories_try_again), onRetry)
            } else {
                PoracodeActionButton(
                    stringResource(R.string.repositories_delete_worktree),
                    { onConfirm(state.confirmedWork) },
                    Modifier.testTag("repositories.removal.confirm"),
                    variant = PoracodeButtonVariant.DangerOutlined,
                    enabled = state.canConfirm,
                )
            }
        },
        dismissButton = {
            PoracodeActionButton(
                stringResource(R.string.git_cancel),
                onDismiss,
                variant = PoracodeButtonVariant.Outlined,
            )
        },
    )
}
