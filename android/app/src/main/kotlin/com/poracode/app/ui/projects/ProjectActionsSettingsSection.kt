package com.poracode.app.ui.projects

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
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
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.PatchValue
import com.poracode.app.model.ProjectAction
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.model.ProjectPatch
import com.poracode.app.model.ProjectScripts
import com.poracode.app.model.RemoteProject
import com.poracode.app.model.UpdateProject
import com.poracode.app.session.projects.ProjectCommandOutcome
import com.poracode.app.session.projects.ProjectOperationFailure
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetAction
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import java.util.UUID
import kotlinx.coroutines.launch

internal val PROJECT_ACTION_ICON_TOKENS = listOf(
    "play", "terminal", "rocket", "hammer", "wrench", "cog", "zap", "bug",
    "test-tube", "gauge", "package", "upload", "server", "database", "globe",
    "file-code", "file-text", "braces",
)

@Composable
internal fun ProjectActionsSettingsSection(
    runtime: ProjectSessionRuntime,
    project: RemoteProject,
    identity: ProjectIdentity,
    access: ProjectUiAccess,
    commandBusy: Boolean,
) {
    val original = project.scripts?.actions.orEmpty()
    val idKey = "${identity.connectionId.value}:${identity.projectId}"
    var actions by remember(identity, original) { mutableStateOf(original) }
    var newName by rememberSaveable(idKey) { mutableStateOf("") }
    var newCommand by rememberSaveable(idKey) { mutableStateOf("") }
    var newIcon by rememberSaveable(idKey) { mutableStateOf("play") }
    var localBusy by remember(identity) { mutableStateOf(false) }
    var failure by remember(identity) { mutableStateOf<ProjectOperationFailure?>(null) }
    val scope = rememberCoroutineScope()
    val enabled = access.canManage && !commandBusy && !localBusy
    val normalizedActions = actions.map(ProjectAction::normalized)
    val valid = normalizedActions.all { it.name.isNotEmpty() && it.command.isNotEmpty() }

    ProjectSection(stringResource(R.string.projects_actions)) {
        Text(
            stringResource(R.string.projects_actions_description),
            style = MaterialTheme.typography.bodySmall,
            color = PoracodeTheme.colors.muted,
        )
        actions.forEachIndexed { index, action ->
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        action.name.ifBlank { stringResource(R.string.projects_action_untitled) },
                        modifier = Modifier.weight(1f),
                        style = MaterialTheme.typography.titleSmall,
                    )
                    PoracodeIconButton(
                        icon = PoracodeIcons.Delete,
                        contentDescription = stringResource(R.string.projects_delete_action),
                        enabled = enabled,
                        tint = PoracodeTheme.colors.danger,
                        onClick = { actions = actions.toMutableList().also { it.removeAt(index) } },
                    )
                }
                PoracodeTextField(
                    value = action.name,
                    onValueChange = { value ->
                        actions = actions.updated(index, action.copy(name = value))
                    },
                    label = { Text(stringResource(R.string.projects_action_name)) },
                    isError = action.name.isBlank(),
                    singleLine = true,
                    enabled = enabled,
                    modifier = Modifier.fillMaxWidth(),
                )
                PoracodeTextField(
                    value = action.command,
                    onValueChange = { value ->
                        actions = actions.updated(index, action.copy(command = value))
                    },
                    label = { Text(stringResource(R.string.projects_action_command)) },
                    isError = action.command.isBlank(),
                    minLines = 2,
                    maxLines = 5,
                    enabled = enabled,
                    modifier = Modifier.fillMaxWidth(),
                )
                ProjectActionIconPicker(
                    value = action.icon ?: "play",
                    enabled = enabled,
                    onChange = { value ->
                        actions = actions.updated(index, action.copy(icon = value))
                    },
                )
            }
        }
        if (actions.isNotEmpty()) {
            Text(
                stringResource(R.string.projects_add_action),
                style = MaterialTheme.typography.titleSmall,
            )
        }
        PoracodeTextField(
            value = newName,
            onValueChange = { newName = it },
            label = { Text(stringResource(R.string.projects_action_name)) },
            singleLine = true,
            enabled = enabled,
            modifier = Modifier.fillMaxWidth(),
        )
        PoracodeTextField(
            value = newCommand,
            onValueChange = { newCommand = it },
            label = { Text(stringResource(R.string.projects_action_command)) },
            minLines = 2,
            maxLines = 5,
            enabled = enabled,
            modifier = Modifier.fillMaxWidth(),
        )
        ProjectActionIconPicker(newIcon, enabled) { newIcon = it }
        PoracodeActionButton(
            label = stringResource(R.string.projects_add_action),
            icon = PoracodeIcons.Add,
            variant = PoracodeButtonVariant.Outlined,
            enabled = enabled && newName.isNotBlank() && newCommand.isNotBlank(),
            onClick = {
                actions = actions + ProjectAction(
                    id = UUID.randomUUID().toString().lowercase(),
                    name = newName.trim(),
                    command = newCommand.trim(),
                    icon = newIcon,
                )
                newName = ""
                newCommand = ""
                newIcon = "play"
            },
        )
        if (!valid) {
            PoracodeStatusBanner(
                message = stringResource(R.string.projects_action_invalid_hint),
                tone = PoracodeBannerTone.Warning,
            )
        }
        ProjectFailureText(failure)
        PoracodeActionButton(
            label = stringResource(R.string.rich_chat_save),
            variant = PoracodeButtonVariant.PrimaryNeutral,
            enabled = enabled && valid && normalizedActions != original,
            onClick = {
                localBusy = true
                failure = null
                scope.launch {
                    val scripts = (project.scripts ?: ProjectScripts()).copy(
                        actions = normalizedActions,
                    )
                    when (val outcome = runtime.catalog.execute(
                        identity,
                        UpdateProject(
                            identity.projectId,
                            ProjectPatch(scripts = PatchValue.Set(scripts)),
                        ),
                    )) {
                        is ProjectCommandOutcome.Rejected -> failure = outcome.failure
                        else -> Unit
                    }
                    localBusy = false
                }
            },
        )
    }
}

@Composable
private fun ProjectActionIconPicker(
    value: String,
    enabled: Boolean,
    onChange: (String) -> Unit,
) {
    var open by remember { mutableStateOf(false) }
    PoracodeActionButton(
        label = stringResource(R.string.projects_action_icon_value, value),
        icon = PoracodeIcons.ExpandMore,
        variant = PoracodeButtonVariant.Outlined,
        enabled = enabled,
        onClick = { open = true },
    )
    if (open) {
        PoracodeSheet(
            onDismissRequest = { open = false },
            title = stringResource(R.string.workspace_select_icon),
        ) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .heightIn(max = 360.dp)
                    .verticalScroll(rememberScrollState()),
            ) {
                PROJECT_ACTION_ICON_TOKENS.forEach { token ->
                    PoracodeSheetAction(
                        label = token,
                        selected = token == value,
                        onClick = {
                            open = false
                            onChange(token)
                        },
                    )
                }
            }
        }
    }
}

internal fun ProjectAction.normalized(): ProjectAction = copy(
    name = name.trim(),
    command = command.trim(),
    icon = icon?.trim()?.ifEmpty { null },
)

private fun List<ProjectAction>.updated(index: Int, value: ProjectAction): List<ProjectAction> =
    toMutableList().also { it[index] = value }
