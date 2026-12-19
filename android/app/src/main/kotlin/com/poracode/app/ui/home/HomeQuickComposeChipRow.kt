package com.poracode.app.ui.home

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.RemoteProject
import com.poracode.app.ui.components.PoracodeChip
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.ProviderInitialTile
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * First row: project/provider chips plus the close button. Presentation
 * (Chat/Terminal) lives in Launch settings with the other launch options, as
 * on desktop, instead of a dedicated top chip.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun HomeQuickComposeChipRow(
    project: RemoteProject,
    projects: List<RemoteProject>,
    agentOptions: List<HomeQuickComposeOption>,
    selectedAgentKind: String?,
    defaultAgentKind: String,
    onProjectSelected: (String) -> Unit,
    onAgentSelected: (String) -> Unit,
    onDismiss: () -> Unit,
    runtimes: List<HomeQuickComposeRuntime> = emptyList(),
    selectedRuntime: HomeQuickComposeRuntime? = null,
    onRuntimeSelected: (HomeQuickComposeRuntime) -> Unit = {},
) {
    val agentLabel = agentOptions.firstOrNull { it.id == selectedAgentKind }?.label
        ?: defaultAgentKind
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        FlowRow(
            modifier = Modifier.weight(1f),
            horizontalArrangement = Arrangement.spacedBy(2.dp),
            verticalArrangement = Arrangement.spacedBy(0.dp),
        ) {
            HomeQuickComposeChipMenu(
                label = stringResource(R.string.home_project),
                value = project.name,
                options = projects.map { HomeQuickComposeOption(it.id, it.name) },
                selection = project.id,
                onSelect = onProjectSelected,
                leading = {
                    HomeProjectBadgeIcon(
                        projectName = project.name,
                        icon = PoracodeIcons.FolderOpen,
                        iconSize = 14.dp,
                    )
                },
            )
            if (agentOptions.isNotEmpty() || defaultAgentKind.isNotBlank()) {
                HomeQuickComposeChipMenu(
                    label = stringResource(R.string.home_quick_compose_agent),
                    value = agentLabel,
                    options = agentOptions,
                    selection = selectedAgentKind.orEmpty(),
                    onSelect = onAgentSelected,
                    enabled = agentOptions.isNotEmpty(),
                    leading = { ProviderInitialTile(agentLabel) },
                )
            }
            if (runtimes.isNotEmpty()) {
                HomeQuickComposeChipMenu(
                    label = stringResource(R.string.home_quick_compose_agent),
                    value = selectedRuntime?.id?.uppercase().orEmpty(),
                    options = runtimes.map { HomeQuickComposeOption(it.id, it.id.uppercase()) },
                    selection = selectedRuntime?.id.orEmpty(),
                    onSelect = { id -> runtimes.firstOrNull { it.id == id }?.let(onRuntimeSelected) },
                )
            }
        }
        PoracodeIconButton(
            icon = PoracodeIcons.Close,
            contentDescription = stringResource(R.string.cancel_pair_button),
            onClick = onDismiss,
            tint = PoracodeTheme.colors.muted,
            iconSize = 16.dp,
        )
    }
}

@Composable
private fun HomeQuickComposeChipMenu(
    label: String,
    value: String,
    options: List<HomeQuickComposeOption>,
    selection: String,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    leading: (@Composable () -> Unit)? = null,
) {
    if (options.isEmpty()) return
    var expanded by remember { mutableStateOf(false) }
    Box(modifier) {
        PoracodeChip(
            label = value,
            onClick = { expanded = true },
            enabled = enabled,
            leading = leading,
            contentDescription = "$label: $value",
        )
        DropdownMenu(
            expanded = expanded,
            onDismissRequest = { expanded = false },
        ) {
            options.forEach { option ->
                DropdownMenuItem(
                    text = { Text(option.label) },
                    modifier = Modifier.semantics { selected = option.id == selection },
                    leadingIcon = if (option.id == selection) {
                        { Icon(PoracodeIcons.Check, contentDescription = null) }
                    } else {
                        null
                    },
                    onClick = {
                        onSelect(option.id)
                        expanded = false
                    },
                )
            }
        }
    }
}
