package com.poracode.app.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.McpServer
import com.poracode.app.ui.components.PoracodeIconTile
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeRowText
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.theme.PoracodeIcons

@Composable
internal fun GlobalMcpMoveSheet(
    server: McpServer,
    projects: List<GlobalMcpProject>,
    enabled: Boolean,
    onDismiss: () -> Unit,
    onMove: (String) -> Unit,
) {
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.settings_global_mcp_move_title, server.name),
    ) {
        LazyColumn(
            modifier = Modifier.fillMaxWidth().heightIn(max = 420.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            items(projects, key = GlobalMcpProject::id) { project ->
                PoracodeListRow(
                    enabled = enabled,
                    onClick = { onMove(project.id) },
                ) {
                    PoracodeIconTile(PoracodeIcons.FolderOpen)
                    PoracodeRowText(title = project.name)
                }
            }
        }
    }
}

@Composable
internal fun GlobalMcpToolsSheet(
    server: McpServer,
    tools: List<String>,
    enabled: Boolean,
    onDismiss: () -> Unit,
    onToggle: (String, Boolean) -> Unit,
) {
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.settings_global_mcp_tools_title, server.name),
    ) {
        LazyColumn(
            modifier = Modifier.fillMaxWidth().heightIn(max = 420.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            items(tools.distinct(), key = { it }) { tool ->
                val checked = tool !in server.disabledTools.orEmpty()
                SettingsSwitchRow(
                    label = tool,
                    checked = checked,
                    enabled = enabled,
                    onChange = { onToggle(tool, it) },
                )
            }
        }
    }
}
