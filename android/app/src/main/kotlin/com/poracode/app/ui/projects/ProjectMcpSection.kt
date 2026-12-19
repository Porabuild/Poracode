package com.poracode.app.ui.projects

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.McpHttpTransport
import com.poracode.app.model.McpServer
import com.poracode.app.model.McpSseTransport
import com.poracode.app.model.McpStdioTransport
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeSwitch
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.settings.GlobalMcpSettingsController
import com.poracode.app.ui.settings.McpScopedMutationResult
import com.poracode.app.ui.settings.McpServerEditorSheet
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch

@Composable
internal fun ProjectMcpSection(
    runtime: ProjectSessionRuntime,
    identity: ProjectIdentity,
    access: ProjectUiAccess,
    commandBusy: Boolean,
    onDiscover: () -> Unit,
    mcpController: GlobalMcpSettingsController,
) {
    val state by runtime.settings.state.collectAsStateWithLifecycle()
    val entry = state.entries[identity]
    var localBusy by remember(identity) { mutableStateOf(false) }
    var mutationFailed by remember(identity) { mutableStateOf(false) }
    var mutationUncertain by remember(identity) { mutableStateOf(false) }
    var editor by remember(identity) { mutableStateOf<McpServer?>(null) }
    var adding by remember(identity) { mutableStateOf(false) }
    var deleting by remember(identity) { mutableStateOf<McpServer?>(null) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(identity, access.canManage) {
        if (access.canManage) runtime.settings.load(identity)
    }

    fun mutate(
        onApplied: () -> Unit = {},
        action: ((McpScopedMutationResult) -> Unit) -> Unit,
    ) {
        if (localBusy || commandBusy) return
        localBusy = true
        mutationFailed = false
        mutationUncertain = false
        action { result ->
            scope.launch {
                when (result) {
                    McpScopedMutationResult.Applied -> {
                        onApplied()
                        runtime.settings.load(identity)
                    }
                    McpScopedMutationResult.Uncertain -> {
                        mutationUncertain = true
                        onApplied()
                        runtime.settings.load(identity)
                    }
                    McpScopedMutationResult.Failed -> mutationFailed = true
                    McpScopedMutationResult.Stale -> Unit
                }
                localBusy = false
            }
        }
    }

    fun upsert(server: McpServer, onApplied: () -> Unit = {}) = mutate(onApplied = onApplied) { settled ->
        mcpController.upsertProject(identity, server, settled)
    }

    ProjectSection(stringResource(R.string.settings_global_mcp_title)) {
        Text(
            stringResource(R.string.projects_mcp_description),
            style = MaterialTheme.typography.bodySmall,
            color = PoracodeTheme.colors.muted,
        )
        if (!access.canManage) {
            Text(
                stringResource(R.string.projects_manage_denied),
                color = PoracodeTheme.colors.muted,
            )
            return@ProjectSection
        }
        if (entry == null || (entry.loading && entry.settings == null)) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                CircularProgressIndicator()
                Text(stringResource(R.string.projects_loading_integrations))
            }
            return@ProjectSection
        }
        if (entry.failure != null && entry.settings == null) {
            ProjectFailureText(entry.failure)
            PoracodeActionButton(
                label = stringResource(R.string.retry),
                variant = PoracodeButtonVariant.Outlined,
                onClick = { scope.launch { runtime.settings.load(identity) } },
            )
            return@ProjectSection
        }
        val servers = entry.settings?.mcpServers.orEmpty()
        val enabled = !commandBusy && !localBusy
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
        ) {
            PoracodeActionButton(
                label = stringResource(R.string.settings_integrations_discover_project),
                variant = PoracodeButtonVariant.Outlined,
                enabled = enabled,
                onClick = onDiscover,
            )
            PoracodeActionButton(
                label = stringResource(R.string.settings_global_mcp_add),
                icon = PoracodeIcons.Add,
                variant = PoracodeButtonVariant.Tonal,
                enabled = enabled,
                onClick = { adding = true },
                modifier = Modifier.testTag("project_mcp_add"),
            )
        }
        if (entry.loading || localBusy) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (servers.isEmpty() && !localBusy) {
            Text(
                stringResource(R.string.projects_no_integrations),
                color = PoracodeTheme.colors.muted,
            )
        }
        servers.forEach { server ->
            ProjectMcpServerCard(
                server = server,
                enabled = enabled,
                onEnabledChange = { upsert(server.copy(enabled = it)) },
                onEdit = { editor = server },
                onDelete = { deleting = server },
                onMove = {
                    mutate { settled ->
                        mcpController.moveProjectToGlobal(identity, server.id, settled)
                    }
                },
            )
        }
        if (mutationFailed) {
            PoracodeStatusBanner(
                message = stringResource(R.string.settings_request_failed),
                tone = PoracodeBannerTone.Danger,
            )
        }
        if (mutationUncertain) {
            PoracodeStatusBanner(
                message = stringResource(R.string.settings_global_mcp_uncertain),
                tone = PoracodeBannerTone.Warning,
            )
        }
        ProjectFailureText(entry.failure)

        if (adding || editor != null) {
            McpServerEditorSheet(
                server = editor,
                existingNames = servers.mapTo(linkedSetOf()) { it.name.lowercase() },
                onDismiss = { adding = false; editor = null },
                onSave = { server ->
                    upsert(server) {
                        adding = false
                        editor = null
                    }
                },
            )
        }
        deleting?.let { server ->
            AlertDialog(
                onDismissRequest = { deleting = null },
                title = { Text(stringResource(R.string.settings_global_mcp_delete_title)) },
                text = {
                    Text(stringResource(R.string.settings_global_mcp_delete_message, server.name))
                },
                confirmButton = {
                    PoracodeActionButton(
                        label = stringResource(R.string.settings_global_mcp_delete),
                        variant = PoracodeButtonVariant.DangerOutlined,
                        onClick = {
                            mutate { settled ->
                                mcpController.removeProject(identity, server.id, settled)
                            }
                            deleting = null
                        },
                    )
                },
                dismissButton = {
                    TextButton(onClick = { deleting = null }) {
                        Text(stringResource(R.string.settings_global_mcp_cancel))
                    }
                },
            )
        }
    }
}

@Composable
private fun ProjectMcpServerCard(
    server: McpServer,
    enabled: Boolean,
    onEnabledChange: (Boolean) -> Unit,
    onEdit: () -> Unit,
    onDelete: () -> Unit,
    onMove: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    PoracodeCard(
        modifier = Modifier.testTag("project_mcp_server_${server.id}"),
        containerColor = colors.surface,
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .toggleable(
                    value = server.enabled,
                    enabled = enabled,
                    role = Role.Switch,
                    onValueChange = onEnabledChange,
                ),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(server.name, style = MaterialTheme.typography.titleSmall, color = colors.foreground)
                PoracodeTagChip(text = transportLabel(server))
                if (server.description.isNotBlank()) {
                    Text(
                        server.description,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.muted,
                    )
                }
            }
            PoracodeSwitch(
                checked = server.enabled,
                enabled = enabled,
                onCheckedChange = null,
                modifier = Modifier.clearAndSetSemantics {},
            )
        }
        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            PoracodeIconButton(
                icon = PoracodeIcons.Edit,
                contentDescription = stringResource(R.string.settings_global_mcp_edit),
                enabled = enabled,
                onClick = onEdit,
            )
            PoracodeIconButton(
                icon = PoracodeIcons.Public,
                contentDescription = stringResource(R.string.settings_global_mcp_move_global),
                enabled = enabled,
                onClick = onMove,
            )
            PoracodeIconButton(
                icon = PoracodeIcons.Delete,
                contentDescription = stringResource(R.string.settings_global_mcp_delete),
                enabled = enabled,
                tint = colors.danger,
                onClick = onDelete,
            )
        }
    }
}

@Composable
private fun transportLabel(server: McpServer): String = when (server.transport) {
    is McpStdioTransport -> stringResource(R.string.projects_mcp_local_process)
    is McpHttpTransport -> stringResource(R.string.projects_mcp_http)
    is McpSseTransport -> stringResource(R.string.projects_mcp_sse)
}
