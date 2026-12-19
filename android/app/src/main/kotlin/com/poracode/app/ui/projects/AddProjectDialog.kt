package com.poracode.app.ui.projects

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.poracode.app.R
import com.poracode.app.model.AddExistingProject
import com.poracode.app.model.CloneProject
import com.poracode.app.model.CloneUrlProblem
import com.poracode.app.model.CloneUrlSource
import com.poracode.app.model.CreateProject
import com.poracode.app.model.ProjectCommand
import com.poracode.app.model.ProjectNameProblem
import com.poracode.app.model.cloneUrlProblem
import com.poracode.app.model.projectNameProblem
import com.poracode.app.model.trimJsWhitespace
import com.poracode.app.session.projects.ProjectCommandOutcome
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.ProjectOperationFailure
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeSegmentedControl
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch

private enum class ProjectAddMode { EXISTING, CREATE, CLONE }

@Composable
internal fun AddProjectDialog(
    runtime: ProjectSessionRuntime,
    lease: ProjectHostLease,
    enabled: Boolean,
    onDismiss: () -> Unit,
) {
    var modeName by rememberSaveable { mutableStateOf(ProjectAddMode.EXISTING.name) }
    val mode = ProjectAddMode.entries.firstOrNull { it.name == modeName } ?: ProjectAddMode.EXISTING
    var path by rememberSaveable { mutableStateOf("") }
    var name by rememberSaveable { mutableStateOf("") }
    var cloneUrl by rememberSaveable { mutableStateOf("") }
    var nameEditedByUser by rememberSaveable { mutableStateOf(false) }
    var submitting by remember { mutableStateOf(false) }
    var failure by remember { mutableStateOf<ProjectOperationFailure?>(null) }
    var validationMessage by rememberSaveable { mutableStateOf<Int?>(null) }
    var showFolders by rememberSaveable { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(mode, cloneUrl) {
        if (mode == ProjectAddMode.CLONE && !nameEditedByUser) {
            name = projectNameFromCloneUrl(cloneUrl)
        }
    }

    fun validateAndBuild(): ProjectCommand? {
        val nameProblem = projectNameProblem(name)
        val urlProblem = cloneUrlProblem(cloneUrl)
        validationMessage = when {
            path.isBlank() -> R.string.projects_path_required
            mode != ProjectAddMode.EXISTING && nameProblem != null ->
                projectNameMessage(nameProblem)
            mode == ProjectAddMode.EXISTING && name.isNotBlank() && nameProblem != null ->
                projectNameMessage(nameProblem)
            mode == ProjectAddMode.CLONE && urlProblem != null ->
                cloneUrlMessage(urlProblem)
            else -> null
        }
        if (validationMessage != null) return null
        val cleanName = name.trimJsWhitespace()
        return when (mode) {
            ProjectAddMode.EXISTING -> AddExistingProject(
                path = path,
                name = cleanName.ifEmpty { null },
            )
            ProjectAddMode.CREATE -> CreateProject(parentPath = path, name = cleanName)
            ProjectAddMode.CLONE -> CloneProject(
                parentPath = path,
                name = cleanName,
                source = CloneUrlSource(cloneUrl),
            )
        }
    }

    Dialog(
        onDismissRequest = { if (!submitting) onDismiss() },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            shape = MaterialTheme.shapes.extraLarge,
            color = PoracodeTheme.colors.surface,
            tonalElevation = 0.dp,
            modifier = Modifier
                .fillMaxWidth(0.94f)
                .widthIn(max = 640.dp)
                .heightIn(max = 720.dp)
                .imePadding(),
        ) {
            Column(
                Modifier.padding(20.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Text(
                    stringResource(R.string.projects_add_title),
                    style = MaterialTheme.typography.headlineSmall,
                    color = PoracodeTheme.colors.foreground,
                )
                PoracodeSegmentedControl(
                    options = listOf(
                        stringResource(R.string.projects_add_existing),
                        stringResource(R.string.projects_create_new),
                        stringResource(R.string.projects_clone_repository),
                    ),
                    selectedIndex = mode.ordinal,
                    onSelect = {
                        modeName = ProjectAddMode.entries[it].name
                        validationMessage = null
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                PoracodeTextField(
                    value = path,
                    onValueChange = { path = it; validationMessage = null },
                    label = {
                        Text(
                            stringResource(
                                if (mode == ProjectAddMode.EXISTING) {
                                    R.string.projects_project_folder
                                } else {
                                    R.string.projects_parent_folder
                                },
                            ),
                        )
                    },
                    supportingText = { Text(stringResource(R.string.projects_host_path_hint)) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                PoracodeActionButton(
                    label = stringResource(R.string.projects_browse),
                    icon = PoracodeIcons.FolderOpen,
                    variant = PoracodeButtonVariant.Outlined,
                    enabled = enabled && !submitting,
                    onClick = { showFolders = true },
                )
                PoracodeTextField(
                    value = name,
                    onValueChange = { name = it; nameEditedByUser = true; validationMessage = null },
                    label = {
                        Text(
                            stringResource(
                                if (mode == ProjectAddMode.EXISTING) {
                                    R.string.projects_name_optional
                                } else {
                                    R.string.projects_name
                                },
                            ),
                        )
                    },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                if (mode == ProjectAddMode.CLONE) {
                    PoracodeTextField(
                        value = cloneUrl,
                        onValueChange = { cloneUrl = it; validationMessage = null },
                        label = { Text(stringResource(R.string.projects_repository_url)) },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                validationMessage?.let {
                    PoracodeStatusBanner(
                        message = stringResource(it),
                        tone = PoracodeBannerTone.Danger,
                    )
                }
                ProjectFailureText(failure)
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, androidx.compose.ui.Alignment.End),
                ) {
                    TextButton(onClick = onDismiss, enabled = !submitting) {
                        Text(stringResource(R.string.projects_cancel))
                    }
                    PoracodeActionButton(
                        label = stringResource(
                            if (submitting) R.string.projects_working else R.string.projects_add,
                        ),
                        variant = PoracodeButtonVariant.PrimaryNeutral,
                        enabled = enabled && !submitting,
                        onClick = {
                            val command = validateAndBuild() ?: return@PoracodeActionButton
                            submitting = true
                            failure = null
                            scope.launch {
                                when (val outcome = runtime.catalog.execute(command)) {
                                    is ProjectCommandOutcome.Applied -> onDismiss()
                                    is ProjectCommandOutcome.Rejected -> failure = outcome.failure
                                    ProjectCommandOutcome.Stale -> onDismiss()
                                }
                                submitting = false
                            }
                        },
                    )
                }
            }
        }
    }

    if (showFolders) {
        HostDirectoryPicker(
            runtime = runtime,
            lease = lease,
            title = stringResource(R.string.projects_choose_folder),
            initialPath = path,
            onDismiss = { showFolders = false },
            onSelect = { path = it; showFolders = false },
        )
    }
}

internal fun projectNameMessage(problem: ProjectNameProblem): Int = when (problem) {
    ProjectNameProblem.EMPTY -> R.string.projects_name_required
    ProjectNameProblem.RESERVED -> R.string.projects_name_reserved
    ProjectNameProblem.ILLEGAL_CHARACTER -> R.string.projects_name_illegal
    ProjectNameProblem.TOO_LONG -> R.string.projects_name_too_long
}

private fun cloneUrlMessage(problem: CloneUrlProblem): Int = when (problem) {
    CloneUrlProblem.EMPTY -> R.string.projects_url_required
    CloneUrlProblem.LEADING_DASH,
    CloneUrlProblem.REMOTE_HELPER,
    CloneUrlProblem.DISALLOWED_SCHEME,
    CloneUrlProblem.INVALID_SYNTAX,
    -> R.string.projects_url_invalid
}
