package com.poracode.app.ui.home

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.HOME_PROJECT_ID
import com.poracode.app.session.HostPresentation
import com.poracode.app.storage.HomeWorkspace
import com.poracode.app.storage.HomeWorkspacePreferences
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetAction
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

internal data class WorkspaceFilingSnapshot(
    val projects: List<HomeProjectFilterOption> = emptyList(),
    val homeThreads: List<HostPresentation.UnifiedThreadItem> = emptyList(),
)

/**
 * In-memory snapshot of cross-host projects & Home threads updated by
 * `HomeScreen` so `HomeWorkspaceSettingsScreen` can file projects and Home
 * threads into workspaces without widening `PoracodeApp.kt`.
 */
internal object HomeWorkspaceFilingCatalog {
    private val mutableSnapshot = MutableStateFlow(WorkspaceFilingSnapshot())
    val snapshot = mutableSnapshot.asStateFlow()

    fun update(
        projects: List<HomeProjectFilterOption>,
        homeThreads: List<HostPresentation.UnifiedThreadItem>,
    ) {
        val filteredProjects = projects.filterNot { it.project.id == HOME_PROJECT_ID }
        val filteredThreads = homeThreads.filter { it.project.id == HOME_PROJECT_ID }
        mutableSnapshot.value = WorkspaceFilingSnapshot(
            projects = filteredProjects,
            homeThreads = filteredThreads,
        )
    }
}

internal fun workspaceIcon(icon: String): ImageVector = when (icon) {
    "rocket" -> PoracodeIcons.Rocket
    "palette" -> PoracodeIcons.ColorLens
    "code" -> PoracodeIcons.Code
    "building" -> PoracodeIcons.Building2
    "graduation" -> PoracodeIcons.GraduationCap
    "heart" -> PoracodeIcons.Heart
    "sprout" -> PoracodeIcons.Sprout
    "globe" -> PoracodeIcons.Public
    "lightbulb" -> PoracodeIcons.Lightbulb
    "music" -> PoracodeIcons.Music
    "gamepad" -> PoracodeIcons.Gamepad2
    else -> PoracodeIcons.Briefcase
}

/**
 * Compact workspace selector row in the split sidebar footer, matching Desktop
 * `SidebarWorkspaceSwitcher.tsx`:
 * - hidden when `< 2` workspaces exist,
 * - 1-tap toggles directly to the other workspace when `== 2`,
 * - opens a clean switcher sheet (without a Manage Workspaces row) when `>= 3`.
 */
@Composable
internal fun HomeWorkspacePicker(
    workspaces: List<HomeWorkspace>,
    activeWorkspaceId: String?,
    onSelectWorkspace: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (workspaces.size < 2) return
    val active = workspaces.firstOrNull { it.id == activeWorkspaceId } ?: workspaces.first()
    val colors = PoracodeTheme.colors
    var sheetOpen by rememberSaveable { mutableStateOf(false) }
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val shape = RoundedCornerShape(PoracodeRadius.control)
    val onRowClick: () -> Unit = {
        if (workspaces.size == 2) {
            val other = workspaces.first { it.id != active.id }
            onSelectWorkspace(other.id)
        } else {
            sheetOpen = true
        }
    }
    Row(
        modifier = modifier
            .fillMaxWidth()
            .minimumInteractiveComponentSize()
            .heightIn(min = 44.dp)
            .clip(shape)
            .background(if (pressed) colors.rowActive else Color.Transparent)
            .clickable(
                interactionSource = interaction,
                indication = null,
                role = Role.Button,
                onClick = onRowClick,
            )
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(
            workspaceIcon(active.icon),
            contentDescription = null,
            modifier = Modifier.size(15.dp),
            tint = colors.muted,
        )
        Text(
            active.name,
            modifier = Modifier.weight(1f),
            style = PoracodeTextStyles.rowTitle,
            color = colors.foreground,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Icon(
            if (workspaces.size == 2) PoracodeIcons.SwapHoriz else PoracodeIcons.ChevronsUpDown,
            contentDescription = stringResource(R.string.home_switch_workspace),
            modifier = Modifier.size(14.dp),
            tint = colors.muted,
        )
    }

    if (sheetOpen && workspaces.size >= 3) {
        PoracodeSheet(
            onDismissRequest = { sheetOpen = false },
            title = stringResource(R.string.home_workspaces_title),
        ) {
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState())) {
                workspaces.forEach { workspace ->
                    val isSelected = workspace.id == active.id
                    PoracodeSheetAction(
                        label = workspace.name,
                        icon = workspaceIcon(workspace.icon),
                        onClick = {
                            onSelectWorkspace(workspace.id)
                            sheetOpen = false
                        },
                        trailing = if (isSelected) {
                            {
                                Icon(
                                    PoracodeIcons.Check,
                                    contentDescription = null,
                                    modifier = Modifier.size(16.dp),
                                    tint = colors.foreground,
                                )
                            }
                        } else {
                            null
                        },
                    )
                }
            }
        }
    }
}

@Composable
internal fun WorkspaceFilingPickerSheet(
    title: String,
    workspaces: List<HomeWorkspace>,
    currentWorkspaceId: String?,
    onSelect: (String?) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    PoracodeSheet(onDismissRequest = onDismiss, title = title) {
        PoracodeSheetAction(
            label = stringResource(R.string.home_workspace_unfiled),
            icon = PoracodeIcons.Layers,
            onClick = { onSelect(null) },
            trailing = if (currentWorkspaceId == null) {
                {
                    Icon(
                        PoracodeIcons.Check,
                        contentDescription = null,
                        modifier = Modifier.size(16.dp),
                        tint = colors.foreground,
                    )
                }
            } else {
                null
            },
        )
        workspaces.forEach { workspace ->
            PoracodeSheetAction(
                label = workspace.name,
                icon = workspaceIcon(workspace.icon),
                onClick = { onSelect(workspace.id) },
                trailing = if (workspace.id == currentWorkspaceId) {
                    {
                        Icon(
                            PoracodeIcons.Check,
                            contentDescription = null,
                            modifier = Modifier.size(16.dp),
                            tint = colors.foreground,
                        )
                    }
                } else {
                    null
                },
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun WorkspaceEditDialog(
    editName: String,
    onEditNameChange: (String) -> Unit,
    editIcon: String,
    onEditIconChange: (String) -> Unit,
    canDelete: Boolean,
    onRequestDelete: () -> Unit,
    onSave: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.home_edit_workspace)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                PoracodeTextField(
                    value = editName,
                    onValueChange = onEditNameChange,
                    label = { Text(stringResource(R.string.home_workspace_name_placeholder)) },
                    singleLine = true,
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    HomeWorkspacePreferences.AVAILABLE_ICONS.forEach { iconName ->
                        val selected = iconName == editIcon
                        Box(
                            modifier = Modifier
                                .minimumInteractiveComponentSize()
                                .size(44.dp)
                                .clip(RoundedCornerShape(8.dp))
                                .background(if (selected) colors.rowActive else colors.listRow)
                                .border(
                                    1.dp,
                                    if (selected) colors.foreground else colors.hairline,
                                    RoundedCornerShape(8.dp),
                                )
                                .clickable(role = Role.Button, onClick = { onEditIconChange(iconName) }),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                workspaceIcon(iconName),
                                contentDescription = iconName,
                                modifier = Modifier.size(18.dp),
                                tint = if (selected) colors.foreground else colors.muted,
                            )
                        }
                    }
                }
            }
        },
        confirmButton = {
            PoracodeActionButton(
                label = stringResource(R.string.save),
                variant = PoracodeButtonVariant.PrimaryNeutral,
                enabled = editName.isNotBlank(),
                onClick = onSave,
            )
        },
        dismissButton = {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (canDelete) {
                    PoracodeActionButton(
                        label = stringResource(R.string.delete),
                        variant = PoracodeButtonVariant.DangerOutlined,
                        onClick = onRequestDelete,
                    )
                }
                TextButton(onClick = onDismiss) {
                    Text(stringResource(android.R.string.cancel))
                }
            }
        },
    )
}
