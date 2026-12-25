package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.GitMutationOutcome
import com.poracode.app.model.GitOperationRequest
import com.poracode.app.model.GitStatusResult
import com.poracode.app.model.ProjectLocation
import com.poracode.app.session.projects.ProjectOperationFailure
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun ProjectGitActions(
    location: ProjectLocation,
    status: GitStatusResult,
    activeWorktreePaths: List<String>,
    enabled: Boolean,
    busy: Boolean,
    outcome: GitMutationOutcome?,
    onRequest: (GitOperationRequest) -> Unit,
    failure: ProjectOperationFailure? = null,
    appliedEpoch: Int = 0,
    onAutoCreatePr: (() -> Unit)? = null,
    onOpenReviewDetails: (() -> Unit)? = null,
    allowsInit: Boolean = true,
) {
    var expanded by rememberSaveable { mutableStateOf(false) }
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            PoracodeActionButton(
                label = stringResource(R.string.git_actions),
                onClick = { expanded = true },
                variant = PoracodeButtonVariant.Outlined,
                enabled = enabled && !busy,
                modifier = Modifier.weight(1f).testTag("git_actions_open"),
            )
            if (onAutoCreatePr != null) {
                PoracodeActionButton(
                    label = stringResource(R.string.git_auto_create_pr),
                    onClick = onAutoCreatePr,
                    variant = PoracodeButtonVariant.Tonal,
                    enabled = enabled && !busy,
                    modifier = Modifier.weight(1f),
                )
            }
            if (onOpenReviewDetails != null) {
                PoracodeIconButton(
                    icon = PoracodeIcons.Info,
                    contentDescription = stringResource(R.string.review_details_title),
                    onClick = onOpenReviewDetails,
                    enabled = !busy,
                    tint = PoracodeTheme.colors.muted,
                )
            }
        }
        when (outcome) {
            is GitMutationOutcome.Applied -> PoracodeStatusBanner(
                message = stringResource(R.string.git_change_applied),
                tone = PoracodeBannerTone.Success,
            )
            is GitMutationOutcome.Reconciled -> PoracodeStatusBanner(
                message = stringResource(
                    if (outcome.authoritativeStatus != null) {
                        R.string.git_change_reconciled
                    } else {
                        R.string.git_change_unknown
                    },
                ),
                tone = if (outcome.authoritativeStatus != null) {
                    PoracodeBannerTone.Info
                } else {
                    PoracodeBannerTone.Warning
                },
            )
            null -> Unit
        }
    }
    if (expanded) {
        GitActionsSheet(
            location = location,
            status = status,
            activeWorktreePaths = activeWorktreePaths,
            enabled = enabled && !busy,
            busy = busy,
            failure = failure,
            appliedEpoch = appliedEpoch,
            onRequest = onRequest,
            onClose = { expanded = false },
            allowsInit = allowsInit,
        )
    }
}

@Composable
internal fun GitConfirmationDialog(
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
    /** Named when the action reaches one repository of several. */
    repositoryName: String? = null,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.git_confirmation_title)) },
        text = {
            val message = stringResource(R.string.git_confirmation_message)
            Text(if (repositoryName == null) message else "$repositoryName\n\n$message")
        },
        confirmButton = {
            TextButton(onClick = onConfirm) { Text(stringResource(R.string.git_confirm)) }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.git_cancel)) }
        },
    )
}
