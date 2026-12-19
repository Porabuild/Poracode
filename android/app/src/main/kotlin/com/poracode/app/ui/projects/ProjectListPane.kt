package com.poracode.app.ui.projects

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.session.projects.CatalogProject
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetAction
import com.poracode.app.ui.components.PoracodeSheetDivider
import com.poracode.app.ui.components.PoracodeTone
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun ProjectListPane(
    projects: List<CatalogProject>,
    selectedProjectId: String?,
    onSelect: (String) -> Unit,
    onOpenSettings: (String) -> Unit,
    isSynced: (CatalogProject) -> Boolean,
    onSetSynced: (CatalogProject, Boolean) -> Unit,
    onOpenWorkspace: (CatalogProject) -> Unit,
    onOpenTerminal: (CatalogProject, String?) -> Unit,
    onToggleEnabled: (CatalogProject) -> Unit,
    onRemove: (CatalogProject) -> Unit,
    manageEnabled: Boolean,
    workspaceEnabled: Boolean,
    terminalEnabled: Boolean,
    inSidebar: Boolean = false,
    modifier: Modifier = Modifier,
    hostName: String? = null,
) {
    if (projects.isEmpty()) {
        EmptyStateView(
            title = stringResource(R.string.projects_empty_title),
            message = stringResource(R.string.projects_empty_message),
            modifier = modifier,
        )
        return
    }
    var actionTarget by remember { mutableStateOf<CatalogProject?>(null) }
    var confirmRemoveTarget by remember { mutableStateOf<CatalogProject?>(null) }

    LazyColumn(
        modifier = modifier.padding(horizontal = if (inSidebar) 8.dp else 16.dp),
        contentPadding = PaddingValues(top = 6.dp, bottom = if (inSidebar) 16.dp else 96.dp),
        verticalArrangement = Arrangement.spacedBy(if (inSidebar) 2.dp else 6.dp),
    ) {
        items(projects, key = { "${it.identity.connectionId.value}:${it.identity.projectId}" }) { item ->
            val project = item.project
            val description = stringResource(
                R.string.projects_project_row_description,
                project.name,
                project.location.path,
            )
            val colors = PoracodeTheme.colors
            PoracodeListRow(
                onClick = { onSelect(item.identity.projectId) },
                onLongClick = { actionTarget = item },
                onLongClickLabel = stringResource(R.string.common_more_actions),
                selected = item.identity.projectId == selectedProjectId,
                containerColor = if (inSidebar) Color.Transparent else null,
                modifier = Modifier
                    .fillMaxWidth()
                    .semantics { contentDescription = description },
            ) {
                Icon(
                    if (project.disabled == true) PoracodeIcons.Block else PoracodeIcons.Folder,
                    contentDescription = null,
                    modifier = Modifier.size(16.dp),
                    tint = colors.muted,
                )
                Column(Modifier.weight(1f)) {
                    Text(
                        project.name,
                        style = MaterialTheme.typography.labelLarge.copy(
                            fontWeight = FontWeight.SemiBold,
                        ),
                        color = colors.foreground,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        project.location.path,
                        style = PoracodeTextStyles.rowDescription,
                        color = colors.muted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (!inSidebar && !hostName.isNullOrBlank()) {
                    Text(
                        hostName,
                        style = PoracodeTextStyles.rowDescription,
                        color = colors.muted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.widthIn(max = 120.dp),
                    )
                }
            }
        }
    }

    actionTarget?.let { item ->
        val synced = isSynced(item)
        PoracodeSheet(
            onDismissRequest = { actionTarget = null },
            title = item.project.name,
        ) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .heightIn(max = 460.dp)
                    .verticalScroll(rememberScrollState()),
            ) {
            PoracodeSheetAction(
                label = stringResource(R.string.projects_settings),
                icon = PoracodeIcons.Settings,
                onClick = {
                    actionTarget = null
                    onOpenSettings(item.identity.projectId)
                },
            )
            PoracodeSheetAction(
                label = stringResource(R.string.workspace_title),
                icon = PoracodeIcons.FolderOpen,
                enabled = workspaceEnabled,
                onClick = {
                    actionTarget = null
                    onOpenWorkspace(item)
                },
            )
            PoracodeSheetAction(
                label = stringResource(R.string.terminal_title),
                icon = PoracodeIcons.Terminal,
                enabled = terminalEnabled,
                onClick = {
                    actionTarget = null
                    onOpenTerminal(item, null)
                },
            )
            item.project.scripts?.actions.orEmpty().forEach { action ->
                PoracodeSheetAction(
                    label = stringResource(R.string.projects_run_action, action.name),
                    icon = PoracodeIcons.PlayArrow,
                    enabled = terminalEnabled,
                    onClick = {
                        actionTarget = null
                        onOpenTerminal(item, action.command)
                    },
                )
            }
            PoracodeSheetDivider()
            PoracodeSheetAction(
                label = stringResource(
                    if (synced) R.string.projects_stop_syncing
                    else R.string.projects_include_in_sync,
                ),
                icon = PoracodeIcons.Sync,
                onClick = {
                    actionTarget = null
                    onSetSynced(item, !synced)
                },
            )
            PoracodeSheetAction(
                label = stringResource(
                    if (item.project.disabled == true) R.string.projects_enable
                    else R.string.projects_disable,
                ),
                icon = PoracodeIcons.Block,
                enabled = manageEnabled,
                tone = if (item.project.disabled == true) PoracodeTone.Neutral else PoracodeTone.Warning,
                onClick = {
                    actionTarget = null
                    onToggleEnabled(item)
                },
            )
            PoracodeSheetAction(
                label = stringResource(R.string.projects_remove),
                icon = PoracodeIcons.Delete,
                enabled = manageEnabled,
                tone = PoracodeTone.Danger,
                onClick = {
                    actionTarget = null
                    confirmRemoveTarget = item
                },
            )
            }
        }
    }

    confirmRemoveTarget?.let { item ->
        AlertDialog(
            onDismissRequest = { confirmRemoveTarget = null },
            title = { Text(stringResource(R.string.projects_remove_confirm_title, item.project.name)) },
            text = { Text(stringResource(R.string.projects_remove_confirm_message)) },
            confirmButton = {
                PoracodeActionButton(
                    label = stringResource(R.string.projects_remove),
                    variant = PoracodeButtonVariant.DangerOutlined,
                    onClick = {
                        confirmRemoveTarget = null
                        onRemove(item)
                    },
                )
            },
            dismissButton = {
                TextButton(onClick = { confirmRemoveTarget = null }) {
                    Text(stringResource(R.string.projects_cancel))
                }
            },
        )
    }
}

@Composable
internal fun ProjectEmptyDetail(modifier: Modifier = Modifier) {
    EmptyStateView(
        title = stringResource(R.string.projects_select_title),
        message = stringResource(R.string.projects_select_message),
        modifier = modifier,
    )
}
