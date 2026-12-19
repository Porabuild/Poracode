package com.poracode.app.ui.projects

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.PoracodeApplication
import com.poracode.app.R
import com.poracode.app.model.PatchValue
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.model.ProjectPatch
import com.poracode.app.model.ProjectScripts
import com.poracode.app.model.ProjectWorktreeLocation
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.model.RemoteProject
import com.poracode.app.model.UpdateProject
import com.poracode.app.model.WorktreeStorageMode
import com.poracode.app.protocol.ProtocolConstants
import com.poracode.app.session.projects.ProjectCommandOutcome
import com.poracode.app.session.projects.ProjectOperationFailure
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeNavRow
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.projects.workspace.decodeGitBranchList
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

internal enum class ProjectWorktreeChoice { DesktopDefault, Custom, ProjectRelative }

@Composable
internal fun ProjectWorktreeSettingsSection(
    runtime: ProjectSessionRuntime,
    project: RemoteProject,
    identity: ProjectIdentity,
    access: ProjectUiAccess,
    commandBusy: Boolean,
    inheritedSettings: ProjectInheritedSettings,
) {
    val initialChoice = project.worktreeLocation.choice()
    val locationKey = "${identity.connectionId.value}:${identity.projectId}:${project.worktreeLocation?.mode}:${project.worktreeLocation?.basePath}"
    val scriptsKey = "${identity.connectionId.value}:${identity.projectId}:${project.scripts?.hashCode()}"
    var choiceName by rememberSaveable(locationKey) { mutableStateOf(initialChoice.name) }
    val choice = ProjectWorktreeChoice.entries.firstOrNull { it.name == choiceName } ?: initialChoice
    var basePath by rememberSaveable(locationKey) {
        mutableStateOf(project.worktreeLocation?.basePath.orEmpty())
    }
    var setupScript by rememberSaveable(scriptsKey) {
        mutableStateOf(project.scripts?.setupScript.orEmpty())
    }
    var cleanupScript by rememberSaveable(scriptsKey) {
        mutableStateOf(project.scripts?.cleanupScript.orEmpty())
    }
    var copyPatterns by rememberSaveable(scriptsKey) {
        mutableStateOf(project.scripts?.worktreeCopyPatterns.orEmpty().joinToString("\n"))
    }
    var localBusy by remember(identity) { mutableStateOf(false) }
    var failure by remember(identity) { mutableStateOf<ProjectOperationFailure?>(null) }
    val app = LocalContext.current.applicationContext as? PoracodeApplication
    val gitState by runtime.gitOperations.state.collectAsStateWithLifecycle()
    val branchList = remember(gitState.entries[identity]?.branches) {
        decodeGitBranchList(gitState.entries[identity]?.branches)
    }
    var worktreeBaseBranch by rememberSaveable(identity.connectionId.value, identity.projectId) {
        mutableStateOf<String?>(null)
    }
    var baseBranchError by remember(identity) { mutableStateOf<String?>(null) }
    var baseBranchBusy by remember(identity) { mutableStateOf(false) }
    var showBaseBranchSheet by rememberSaveable(identity.connectionId.value, identity.projectId) {
        mutableStateOf(false)
    }
    val scope = rememberCoroutineScope()
    val enabled = access.canManage && !commandBusy && !localBusy

    LaunchedEffect(identity, project.location, access.canRead) {
        if (!access.canRead) return@LaunchedEffect
        launch {
            runtime.gitOperations.refresh(ProjectWorkspaceTarget(identity, project.location))
        }
        launch {
            val api = app?.settings?.createBoundApiClient() ?: return@launch
            val raw = runCatching {
                api.requestText(ProtocolConstants.SNAPSHOT_PATH, retryableRead = true)
            }.getOrNull() ?: return@launch
            worktreeBaseBranch = parseProjectWorktreeBaseBranch(raw, identity.projectId)
        }
    }

    fun updateWorktreeBaseBranch(next: String?) {
        val normalized = next?.trim()?.ifEmpty { null }
        scope.launch {
            val api = app?.settings?.createBoundApiClient()
            if (api == null) {
                baseBranchError = ""
                return@launch
            }
            baseBranchBusy = true
            baseBranchError = null
            val body = buildJsonObject {
                put("kind", "update")
                put("projectId", identity.projectId)
                put(
                    "patch",
                    buildJsonObject {
                        if (normalized == null) put("worktreeBaseBranch", JsonNull)
                        else put("worktreeBaseBranch", normalized)
                    },
                )
            }.toString()
            runCatching {
                api.requestText(path = "/api/projects/command", method = "POST", jsonBody = body)
            }.onSuccess {
                worktreeBaseBranch = normalized
                showBaseBranchSheet = false
            }.onFailure { err ->
                baseBranchError = err.message ?: ""
            }
            baseBranchBusy = false
        }
    }
    val nextScripts = (project.scripts ?: ProjectScripts()).copy(
        setupScript = normalizedSetting(setupScript),
        cleanupScript = normalizedSetting(cleanupScript),
        worktreeCopyPatterns = copyPatterns.lineSequence()
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .toList()
            .ifEmpty { null },
    )
    val nextLocation = when (choice) {
        ProjectWorktreeChoice.DesktopDefault -> null
        ProjectWorktreeChoice.Custom -> if (
            project.worktreeLocation != null &&
            project.worktreeLocation.mode == null &&
            project.worktreeLocation?.basePath == normalizedSetting(basePath)
        ) {
            project.worktreeLocation
        } else {
            ProjectWorktreeLocation(
                mode = WorktreeStorageMode.GLOBAL,
                basePath = normalizedSetting(basePath),
            )
        }
        ProjectWorktreeChoice.ProjectRelative -> ProjectWorktreeLocation(
            mode = WorktreeStorageMode.PROJECT_RELATIVE,
        )
    }
    val hasChanges = nextScripts != (project.scripts ?: ProjectScripts()) ||
        nextLocation != project.worktreeLocation

    ProjectSection(stringResource(R.string.projects_worktrees)) {
        Text(
            stringResource(R.string.projects_worktree_location_description),
            style = MaterialTheme.typography.bodySmall,
            color = PoracodeTheme.colors.muted,
        )
        Text(
            stringResource(
                R.string.projects_worktree_inherited_value,
                if (inheritedSettings.worktreeStorageMode == "project-relative") {
                    stringResource(R.string.projects_worktree_project_relative)
                } else {
                    inheritedSettings.basePath(project.location)
                },
            ),
            style = MaterialTheme.typography.bodySmall,
            color = PoracodeTheme.colors.muted,
        )
        ProjectWorktreeChoice.entries.forEach { option ->
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .selectable(
                        selected = choice == option,
                        enabled = enabled,
                        role = Role.RadioButton,
                        onClick = { choiceName = option.name },
                    )
                    .padding(vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                RadioButton(
                    selected = choice == option,
                    onClick = null,
                    enabled = enabled,
                )
                Column {
                    Text(stringResource(option.label()))
                    if (option == ProjectWorktreeChoice.DesktopDefault) {
                        Text(
                            stringResource(R.string.projects_worktree_default_hint),
                            style = MaterialTheme.typography.bodySmall,
                            color = PoracodeTheme.colors.muted,
                        )
                    }
                }
            }
        }
        if (choice == ProjectWorktreeChoice.Custom) {
            PoracodeTextField(
                value = basePath,
                onValueChange = { basePath = it },
                label = { Text(stringResource(R.string.projects_worktree_base_folder)) },
                enabled = enabled,
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        PoracodeNavRow(
            title = stringResource(R.string.projects_worktree_base_branch_title),
            subtitle = worktreeBaseBranch ?: stringResource(R.string.projects_worktree_base_branch_default),
            icon = PoracodeIcons.AccountTree,
            enabled = enabled && !baseBranchBusy,
            onClick = { showBaseBranchSheet = true },
        )
        Text(
            stringResource(R.string.projects_worktree_base_branch_description),
            style = MaterialTheme.typography.bodySmall,
            color = PoracodeTheme.colors.muted,
        )
        if (baseBranchError != null) {
            PoracodeStatusBanner(
                message = baseBranchError.orEmpty()
                    .ifBlank { stringResource(R.string.projects_worktree_base_branch_save_failed) },
                tone = PoracodeBannerTone.Danger,
                onDismiss = { baseBranchError = null },
            )
        }
        ScriptField(R.string.projects_setup_script, setupScript, { setupScript = it }, enabled)
        ScriptField(R.string.projects_cleanup_script, cleanupScript, { cleanupScript = it }, enabled)
        ScriptField(R.string.projects_copy_patterns, copyPatterns, { copyPatterns = it }, enabled)
        ProjectFailureText(failure)
        PoracodeActionButton(
            label = stringResource(R.string.rich_chat_save),
            variant = PoracodeButtonVariant.PrimaryNeutral,
            enabled = enabled && hasChanges,
            onClick = {
                localBusy = true
                failure = null
                scope.launch {
                    val locationPatch = when {
                        nextLocation == project.worktreeLocation -> PatchValue.Unchanged
                        nextLocation == null -> PatchValue.Clear
                        else -> PatchValue.Set(nextLocation)
                    }
                    when (val outcome = runtime.catalog.execute(
                        identity,
                        UpdateProject(
                            identity.projectId,
                            ProjectPatch(
                                scripts = if (nextScripts == (project.scripts ?: ProjectScripts())) {
                                    PatchValue.Unchanged
                                } else {
                                    PatchValue.Set(nextScripts)
                                },
                                worktreeLocation = locationPatch,
                            ),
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
    if (showBaseBranchSheet) {
        WorktreeBaseBranchSheet(
            currentBranch = worktreeBaseBranch,
            branches = branchList?.branches.orEmpty().map { it.name }.distinct(),
            busy = baseBranchBusy,
            onSelect = ::updateWorktreeBaseBranch,
            onDismiss = { showBaseBranchSheet = false },
        )
    }
}

@Composable
private fun WorktreeBaseBranchSheet(
    currentBranch: String?,
    branches: List<String>,
    busy: Boolean,
    onSelect: (String?) -> Unit,
    onDismiss: () -> Unit,
) {
    var customBranch by rememberSaveable { mutableStateOf(currentBranch.orEmpty()) }
    val options = remember(branches, currentBranch) {
        buildList {
            if (!currentBranch.isNullOrBlank() && currentBranch !in branches) add(currentBranch)
            addAll(branches)
        }
    }
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.projects_worktree_base_branch_title),
        skipPartiallyExpanded = true,
    ) {
        Column(
            Modifier.fillMaxWidth().imePadding(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            PoracodeListRow(
                selected = currentBranch == null,
                enabled = !busy,
                onClick = { onSelect(null) },
            ) {
                Text(
                    stringResource(R.string.projects_worktree_base_branch_default),
                    style = MaterialTheme.typography.bodyMedium,
                    color = PoracodeTheme.colors.foreground,
                )
            }
            if (options.isNotEmpty()) {
                LazyColumn(
                    modifier = Modifier.fillMaxWidth().heightIn(max = 260.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    items(options, key = { it }) { name ->
                        PoracodeListRow(
                            selected = currentBranch == name,
                            enabled = !busy,
                            onClick = { onSelect(name) },
                        ) {
                            Text(
                                name,
                                style = MaterialTheme.typography.bodyMedium,
                                color = PoracodeTheme.colors.foreground,
                            )
                        }
                    }
                }
            }
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                PoracodeTextField(
                    value = customBranch,
                    onValueChange = { customBranch = it },
                    placeholder = { Text(stringResource(R.string.projects_worktree_base_branch_custom_hint)) },
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                )
                PoracodeActionButton(
                    label = stringResource(R.string.rich_chat_save),
                    variant = PoracodeButtonVariant.Tonal,
                    enabled = !busy && customBranch.trim().isNotEmpty(),
                    onClick = { onSelect(customBranch.trim()) },
                )
            }
        }
    }
}

private val WorktreeSnapshotJson = Json { ignoreUnknownKeys = true }

internal fun parseProjectWorktreeBaseBranch(rawSnapshot: String, projectId: String): String? = runCatching {
    val root = WorktreeSnapshotJson.parseToJsonElement(rawSnapshot) as? JsonObject ?: return null
    val projects = root["projects"] as? JsonArray ?: return null
    val project = projects.mapNotNull { it as? JsonObject }
        .firstOrNull { it["id"]?.jsonPrimitive?.contentOrNull == projectId }
        ?: return null
    project["worktreeBaseBranch"]?.jsonPrimitive?.contentOrNull?.trim()?.ifEmpty { null }
}.getOrNull()

@Composable
private fun ScriptField(
    label: Int,
    value: String,
    onValueChange: (String) -> Unit,
    enabled: Boolean,
) {
    PoracodeTextField(
        value = value,
        onValueChange = onValueChange,
        label = { Text(stringResource(label)) },
        enabled = enabled,
        minLines = 3,
        maxLines = 7,
        modifier = Modifier.fillMaxWidth(),
    )
}

internal fun ProjectWorktreeLocation?.choice(): ProjectWorktreeChoice = when {
    this == null -> ProjectWorktreeChoice.DesktopDefault
    mode == WorktreeStorageMode.PROJECT_RELATIVE -> ProjectWorktreeChoice.ProjectRelative
    else -> ProjectWorktreeChoice.Custom
}

private fun ProjectWorktreeChoice.label(): Int = when (this) {
    ProjectWorktreeChoice.DesktopDefault -> R.string.projects_worktree_desktop_default
    ProjectWorktreeChoice.Custom -> R.string.projects_worktree_custom
    ProjectWorktreeChoice.ProjectRelative -> R.string.projects_worktree_project_relative
}

internal fun normalizedSetting(value: String): String? = value.trim().ifEmpty { null }
