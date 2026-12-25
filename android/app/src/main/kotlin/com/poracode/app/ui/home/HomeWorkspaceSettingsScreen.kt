package com.poracode.app.ui.home

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.session.HostPresentation
import com.poracode.app.storage.HomeWorkspacePreferences
import com.poracode.app.storage.HomeWorkspaceState
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCenteredDetail
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeRowText
import com.poracode.app.ui.components.PoracodeSectionLabel
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.components.PoracodeTopAppBar
import com.poracode.app.ui.components.rememberPredictiveBackModifier
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

private data class FilingTarget(
    val title: String,
    val currentWorkspaceId: String?,
    val onSelect: (String?) -> Unit,
)

@Composable
internal fun HomeWorkspaceSettingsScreen(
    workspaces: HomeWorkspacePreferences,
    onBack: () -> Unit,
    projects: List<HomeProjectFilterOption>? = null,
    homeThreads: List<HostPresentation.UnifiedThreadItem>? = null,
) {
    val state by workspaces.state.collectAsStateWithLifecycle()
    val catalog by HomeWorkspaceFilingCatalog.snapshot.collectAsStateWithLifecycle()
    val effectiveProjects = projects ?: catalog.projects
    val effectiveHomeThreads = homeThreads ?: catalog.homeThreads
    val colors = PoracodeTheme.colors
    var newName by rememberSaveable { mutableStateOf("") }
    var editingWorkspaceId by rememberSaveable { mutableStateOf<String?>(null) }
    var editName by rememberSaveable { mutableStateOf("") }
    var editIcon by rememberSaveable { mutableStateOf("briefcase") }
    var pendingDeleteWorkspaceId by rememberSaveable { mutableStateOf<String?>(null) }
    var filingTarget by rememberSaveable { mutableStateOf<String?>(null) }
    val editingWorkspace = state.workspaces.firstOrNull { it.id == editingWorkspaceId }
    val pendingDeleteWorkspace = state.workspaces.firstOrNull { it.id == pendingDeleteWorkspaceId }
    val backModifier = rememberPredictiveBackModifier(onBack = onBack)

    val workspaceNameById = state.workspaces.associate { it.id to it.name }
    val unfiledLabel = stringResource(R.string.home_workspace_unfiled)
    val activeFilingTarget: FilingTarget? = filingTarget?.let { key ->
        when {
            key.startsWith("project:") -> {
                val id = key.removePrefix("project:")
                effectiveProjects.firstOrNull { it.id == id }?.let { option ->
                    val projectKey = HomeWorkspaceState.projectKey(option.connectionId, option.project.id)
                    FilingTarget(
                        title = option.project.name,
                        currentWorkspaceId = state.workspaceForProject(projectKey),
                        onSelect = { wsId -> workspaces.assignProject(projectKey, wsId) },
                    )
                }
            }
            key.startsWith("thread:") -> {
                val id = key.removePrefix("thread:")
                effectiveHomeThreads.firstOrNull { it.id == id }?.let { item ->
                    FilingTarget(
                        title = item.thread.title.ifBlank { stringResource(R.string.untitled_thread) },
                        currentWorkspaceId = state.workspaceForThread(item.id),
                        onSelect = { wsId -> workspaces.assignThread(item.id, wsId) },
                    )
                }
            }
            else -> null
        }
    }

    Scaffold(
        modifier = backModifier,
        topBar = {
            PoracodeTopAppBar(
                title = { Text(stringResource(R.string.home_workspaces_title)) },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(PoracodeIcons.ArrowBack, stringResource(R.string.back))
                    }
                },
            )
        },
    ) { padding ->
        PoracodeCenteredDetail(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .consumeWindowInsets(padding)
                .imePadding(),
            maxWidth = 720.dp,
        ) {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                item("create") {
                    val stackControls = LocalDensity.current.fontScale >= 1.3f
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        PoracodeSectionLabel(stringResource(R.string.home_add_workspace))
                        val addWorkspaceAction: () -> Unit = {
                            val created = workspaces.addWorkspace(newName)
                            if (created != null) {
                                newName = ""
                                workspaces.selectWorkspace(created)
                            }
                        }
                        if (stackControls) {
                            PoracodeTextField(
                                value = newName,
                                onValueChange = { newName = it },
                                placeholder = { Text(stringResource(R.string.home_workspace_name_placeholder)) },
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth(),
                            )
                            PoracodeActionButton(
                                label = stringResource(R.string.home_add_workspace_action),
                                variant = PoracodeButtonVariant.Tonal,
                                enabled = state.canEdit && newName.isNotBlank(),
                                onClick = addWorkspaceAction,
                            )
                        } else {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                PoracodeTextField(
                                    value = newName,
                                    onValueChange = { newName = it },
                                    placeholder = { Text(stringResource(R.string.home_workspace_name_placeholder)) },
                                    singleLine = true,
                                    modifier = Modifier.weight(1f),
                                )
                                PoracodeActionButton(
                                    label = stringResource(R.string.home_add_workspace_action),
                                    variant = PoracodeButtonVariant.Tonal,
                                    enabled = state.canEdit && newName.isNotBlank(),
                                    onClick = addWorkspaceAction,
                                )
                            }
                        }
                    }
                }

                item("list-header") {
                    PoracodeSectionLabel(
                        stringResource(R.string.home_workspaces_title),
                        Modifier.padding(top = 8.dp),
                    )
                }

                items(state.workspaces, key = { it.id }) { workspace ->
                    val isActive = workspace.id == state.resolvedActiveId()
                    PoracodeListRow(
                        selected = isActive,
                        onClick = { workspaces.selectWorkspace(workspace.id) },
                        onLongClick = if (state.canEdit) {
                            {
                                editingWorkspaceId = workspace.id
                                editName = workspace.name
                                editIcon = workspace.icon
                            }
                        } else {
                            null
                        },
                        onLongClickLabel = if (state.canEdit) {
                            stringResource(R.string.home_edit_workspace)
                        } else {
                            null
                        },
                    ) {
                        Icon(
                            workspaceIcon(workspace.icon),
                            contentDescription = null,
                            modifier = Modifier.size(18.dp),
                            tint = if (isActive) colors.foreground else colors.muted,
                        )
                        PoracodeRowText(title = workspace.name)
                        if (isActive) {
                            Icon(
                                PoracodeIcons.Check,
                                contentDescription = null,
                                modifier = Modifier.size(16.dp),
                                tint = colors.foreground,
                            )
                        }
                    }
                }

                if (effectiveProjects.isNotEmpty()) {
                    item("projects-header") {
                        PoracodeSectionLabel(
                            stringResource(R.string.home_workspace_projects_section),
                            Modifier.padding(top = 12.dp),
                        )
                    }
                    items(effectiveProjects, key = { "file-proj:${it.id}" }) { option ->
                        val projectKey = HomeWorkspaceState.projectKey(option.connectionId, option.project.id)
                        val assignedName = state.workspaceForProject(projectKey)?.let(workspaceNameById::get)
                            ?: unfiledLabel
                        PoracodeListRow(
                            enabled = state.canEdit,
                            onClick = { filingTarget = "project:${option.id}" },
                        ) {
                            HomeProjectBadgeIcon(projectName = option.project.name, iconSize = 16.dp)
                            PoracodeRowText(
                                title = option.project.name,
                                description = option.hostName,
                            )
                            PoracodeTagChip(text = assignedName)
                        }
                    }
                }

                if (effectiveHomeThreads.isNotEmpty()) {
                    item("threads-header") {
                        PoracodeSectionLabel(
                            stringResource(R.string.home_workspace_threads_section),
                            Modifier.padding(top = 12.dp),
                        )
                    }
                    items(effectiveHomeThreads, key = { "file-thread:${it.id}" }) { item ->
                        val assignedName = state.workspaceForThread(item.id)?.let(workspaceNameById::get)
                            ?: unfiledLabel
                        PoracodeListRow(
                            enabled = state.canEdit,
                            onClick = { filingTarget = "thread:${item.id}" },
                        ) {
                            Icon(
                                PoracodeIcons.MarkChatUnread,
                                contentDescription = null,
                                modifier = Modifier.size(16.dp),
                                tint = colors.muted,
                            )
                            PoracodeRowText(
                                title = item.thread.title.ifBlank { stringResource(R.string.untitled_thread) },
                                description = item.hostName,
                            )
                            PoracodeTagChip(text = assignedName)
                        }
                    }
                }
            }
        }
    }

    activeFilingTarget?.let { target ->
        WorkspaceFilingPickerSheet(
            title = target.title,
            workspaces = state.workspaces,
            currentWorkspaceId = target.currentWorkspaceId,
            onSelect = { wsId ->
                target.onSelect(wsId)
                filingTarget = null
            },
            onDismiss = { filingTarget = null },
        )
    }

    editingWorkspace?.let { target ->
        WorkspaceEditDialog(
            editName = editName,
            onEditNameChange = { editName = it },
            editIcon = editIcon,
            onEditIconChange = { editIcon = it },
            canDelete = state.workspaces.size > 1,
            onRequestDelete = {
                editingWorkspaceId = null
                pendingDeleteWorkspaceId = target.id
            },
            onSave = {
                workspaces.renameWorkspace(target.id, editName)
                workspaces.setWorkspaceIcon(target.id, editIcon)
                editingWorkspaceId = null
            },
            onDismiss = { editingWorkspaceId = null },
        )
    }

    pendingDeleteWorkspace?.let { target ->
        AlertDialog(
            onDismissRequest = { pendingDeleteWorkspaceId = null },
            title = { Text(stringResource(R.string.home_workspace_delete_confirm_title)) },
            text = { Text(stringResource(R.string.home_workspace_delete_confirm_message)) },
            confirmButton = {
                PoracodeActionButton(
                    label = stringResource(R.string.delete),
                    variant = PoracodeButtonVariant.DangerOutlined,
                    onClick = {
                        workspaces.removeWorkspace(target.id)
                        pendingDeleteWorkspaceId = null
                    },
                )
            },
            dismissButton = {
                TextButton(onClick = { pendingDeleteWorkspaceId = null }) {
                    Text(stringResource(android.R.string.cancel))
                }
            },
        )
    }
}
