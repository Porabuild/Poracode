package com.poracode.app.ui.projects

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.PatchValue
import com.poracode.app.model.ProjectCommand
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.model.ProjectPatch
import com.poracode.app.model.RelocateProject
import com.poracode.app.model.RemoteProject
import com.poracode.app.model.RemoveProject
import com.poracode.app.model.UpdateProject
import com.poracode.app.model.hostPath
import com.poracode.app.model.projectNameProblem
import com.poracode.app.model.trimJsWhitespace
import com.poracode.app.session.projects.ProjectCommandOutcome
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.ProjectOperationFailure
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeSwitch
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch

@Composable
internal fun ProjectGeneralSection(
    runtime: ProjectSessionRuntime,
    lease: ProjectHostLease,
    project: RemoteProject,
    identity: ProjectIdentity,
    access: ProjectUiAccess,
    commandBusy: Boolean,
    synced: Boolean,
    onSetSynced: (Boolean) -> Unit,
    onRemoved: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    var name by rememberSaveable(identity.connectionId.value, identity.projectId, project.name) {
        mutableStateOf(project.name)
    }
    var localBusy by remember(identity) { mutableStateOf(false) }
    var failure by remember(identity) { mutableStateOf<ProjectOperationFailure?>(null) }
    var showFolders by rememberSaveable(identity.connectionId.value, identity.projectId) {
        mutableStateOf(false)
    }
    var relocatePath by rememberSaveable(
        identity.connectionId.value,
        identity.projectId,
        project.location.hostPath(),
    ) {
        mutableStateOf(project.location.hostPath())
    }
    var pendingRelocation by remember(identity) { mutableStateOf<String?>(null) }
    var confirmRemove by remember(identity) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val enabled = access.canManage && !commandBusy && !localBusy
    val nameProblem = if (name != project.name) projectNameProblem(name) else null

    fun execute(command: ProjectCommand, applied: () -> Unit = {}) {
        localBusy = true
        failure = null
        scope.launch {
            when (val outcome = runtime.catalog.execute(identity, command)) {
                is ProjectCommandOutcome.Applied -> applied()
                is ProjectCommandOutcome.Rejected -> failure = outcome.failure
                ProjectCommandOutcome.Stale -> Unit
            }
            localBusy = false
        }
    }

    ProjectSection(stringResource(R.string.projects_general)) {
        PoracodeTextField(
            value = name,
            onValueChange = { name = it },
            label = { Text(stringResource(R.string.projects_name)) },
            isError = nameProblem != null,
            supportingText = nameProblem?.let { problem ->
                { Text(stringResource(projectNameMessage(problem)), color = colors.danger) }
            },
            singleLine = true,
            enabled = enabled,
            modifier = Modifier.fillMaxWidth(),
        )
        PoracodeActionButton(
            label = stringResource(R.string.projects_save_name),
            variant = PoracodeButtonVariant.Tonal,
            enabled = enabled && name != project.name && nameProblem == null,
            onClick = {
                execute(
                    UpdateProject(
                        identity.projectId,
                        ProjectPatch(name = PatchValue.Set(name.trimJsWhitespace())),
                    ),
                )
            },
        )
        PoracodeTextField(
            value = relocatePath,
            onValueChange = { relocatePath = it },
            label = { Text(stringResource(R.string.projects_location)) },
            singleLine = true,
            enabled = enabled,
            modifier = Modifier.fillMaxWidth(),
        )
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            PoracodeActionButton(
                label = stringResource(R.string.projects_browse),
                variant = PoracodeButtonVariant.Outlined,
                enabled = enabled,
                onClick = { showFolders = true },
            )
            PoracodeActionButton(
                label = stringResource(R.string.projects_relocate),
                variant = PoracodeButtonVariant.Tonal,
                enabled = enabled &&
                    relocatePath.trim().isNotEmpty() &&
                    relocatePath.trim() != project.location.hostPath(),
                onClick = { pendingRelocation = relocatePath.trim() },
            )
        }
        Row(
            Modifier
                .fillMaxWidth()
                .toggleable(
                    value = synced,
                    role = Role.Switch,
                    onValueChange = onSetSynced,
                )
                .padding(vertical = 4.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(
                    stringResource(R.string.projects_sync_on_device),
                    style = MaterialTheme.typography.titleSmall,
                )
                Text(
                    stringResource(R.string.projects_sync_on_device_description),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                )
            }
            PoracodeSwitch(
                checked = synced,
                onCheckedChange = null,
                modifier = Modifier.clearAndSetSemantics {},
            )
        }
        ProjectFailureText(failure)
        PoracodeActionButton(
            label = stringResource(R.string.projects_remove),
            variant = PoracodeButtonVariant.DangerOutlined,
            enabled = enabled,
            onClick = { confirmRemove = true },
        )
    }

    if (showFolders && lease.connectionId == identity.connectionId) {
        HostDirectoryPicker(
            runtime = runtime,
            lease = lease,
            title = stringResource(R.string.projects_choose_new_location),
            initialPath = project.location.hostPath(),
            onDismiss = { showFolders = false },
            onSelect = {
                showFolders = false
                relocatePath = it
                pendingRelocation = it
            },
        )
    }
    pendingRelocation?.let { path ->
        ConfirmationDialog(
            title = stringResource(R.string.projects_relocate_confirm_title),
            message = stringResource(R.string.projects_relocate_confirm_message, path),
            action = stringResource(R.string.projects_relocate),
            destructive = false,
            onDismiss = { pendingRelocation = null },
            onConfirm = {
                pendingRelocation = null
                execute(RelocateProject(identity.projectId, path))
            },
        )
    }
    if (confirmRemove) {
        ConfirmationDialog(
            title = stringResource(R.string.projects_remove_confirm_title, project.name),
            message = stringResource(R.string.projects_remove_confirm_message),
            action = stringResource(R.string.projects_remove),
            destructive = true,
            onDismiss = { confirmRemove = false },
            onConfirm = {
                confirmRemove = false
                execute(RemoveProject(identity.projectId), onRemoved)
            },
        )
    }
}

@Composable
private fun ConfirmationDialog(
    title: String,
    message: String,
    action: String,
    destructive: Boolean,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = { Text(message) },
        confirmButton = {
            PoracodeActionButton(
                label = action,
                variant = if (destructive) PoracodeButtonVariant.DangerOutlined else PoracodeButtonVariant.Tonal,
                onClick = onConfirm,
            )
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.projects_cancel)) }
        },
    )
}
