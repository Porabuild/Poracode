package com.poracode.app.ui.home

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.poracode.app.R
import com.poracode.app.model.HOME_PROJECT_ID
import com.poracode.app.storage.HomeWorkspace
import com.poracode.app.ui.components.PoracodeSectionLabel
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetAction
import com.poracode.app.ui.components.PoracodeSheetDivider
import com.poracode.app.ui.components.PoracodeTone
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * Filter sheet matching PWA `SidebarProjectFilter.tsx`:
 * 1. Active / Done status (compact only)
 * 2. Workspace section ONLY when `workspaces.size >= 2`, including "All workspaces" (`null`)
 * 3. Projects section: "All projects", multi-select rows (sheet stays open on toggle)
 *    with long-press project actions sheet and dimmed unavailable rows.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun HomeProjectFilterMenu(
    expanded: Boolean,
    options: List<HomeProjectFilterOption>,
    selectedProjects: Set<String>,
    onDismiss: () -> Unit,
    onSelectAll: () -> Unit,
    onToggle: (String) -> Unit,
    statusFilter: HomeThreadStatusFilter? = null,
    doneCount: Int = 0,
    onSelectStatus: ((HomeThreadStatusFilter) -> Unit)? = null,
    workspaces: List<HomeWorkspace> = emptyList(),
    activeWorkspaceId: String? = null,
    onSelectWorkspace: ((String?) -> Unit)? = null,
    unavailableOptions: List<HomeProjectFilterOption> = emptyList(),
    onProjectSettings: ((HomeProjectFilterOption) -> Unit)? = null,
    onProjectTerminal: ((HomeProjectFilterOption) -> Unit)? = null,
    onProjectGit: ((HomeProjectFilterOption) -> Unit)? = null,
    onProjectRemove: ((HomeProjectFilterOption) -> Unit)? = null,
) {
    if (!expanded) return
    val colors = PoracodeTheme.colors
    val hasWorkspaceSection = workspaces.size >= 2 && onSelectWorkspace != null
    var overflowProject by remember { mutableStateOf<HomeProjectFilterOption?>(null) }

    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(
            if (statusFilter != null) R.string.home_filter_threads else R.string.home_filter_by_project,
        ),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState()),
        ) {
            if (statusFilter != null && onSelectStatus != null) {
                HomeProjectFilterRow(
                    label = stringResource(R.string.home_active_threads),
                    selected = statusFilter == HomeThreadStatusFilter.Active,
                    onClick = { onSelectStatus(HomeThreadStatusFilter.Active) },
                )
                HomeProjectFilterRow(
                    label = stringResource(R.string.home_done_threads),
                    selected = statusFilter == HomeThreadStatusFilter.Done,
                    onClick = { onSelectStatus(HomeThreadStatusFilter.Done) },
                    meta = {
                        Text(
                            doneCount.toString(),
                            style = PoracodeTextStyles.monoMeta.copy(fontSize = 11.sp),
                            color = colors.muted,
                            maxLines = 1,
                        )
                    },
                )
                PoracodeSheetDivider()
            }
            if (hasWorkspaceSection) {
                PoracodeSectionLabel(
                    text = stringResource(R.string.home_filter_workspace_section),
                    modifier = Modifier.padding(top = 2.dp, bottom = 4.dp),
                )
                HomeProjectFilterRow(
                    label = stringResource(R.string.home_all_workspaces),
                    selected = activeWorkspaceId == null,
                    onClick = { onSelectWorkspace?.invoke(null) },
                    leading = {
                        Icon(
                            PoracodeIcons.Layers,
                            contentDescription = null,
                            modifier = Modifier.size(15.dp),
                            tint = colors.muted,
                        )
                    },
                )
                workspaces.forEach { workspace ->
                    HomeProjectFilterRow(
                        label = workspace.name,
                        selected = workspace.id == activeWorkspaceId,
                        onClick = { onSelectWorkspace?.invoke(workspace.id) },
                        leading = {
                            Icon(
                                workspaceIcon(workspace.icon),
                                contentDescription = null,
                                modifier = Modifier.size(15.dp),
                                tint = colors.muted,
                            )
                        },
                    )
                }
                PoracodeSheetDivider()
                PoracodeSectionLabel(
                    text = stringResource(R.string.home_filter_projects_section),
                    modifier = Modifier.padding(top = 2.dp, bottom = 4.dp),
                )
            }
            HomeProjectFilterRow(
                label = stringResource(R.string.home_all_projects),
                selected = selectedProjects.isEmpty(),
                onClick = onSelectAll,
            )
            options.forEach { option ->
                val selected = selectedProjects.isEmpty() || option.id in selectedProjects
                val hasActions = option.project.id != HOME_PROJECT_ID &&
                    (onProjectSettings != null || onProjectTerminal != null || onProjectGit != null || onProjectRemove != null)
                HomeProjectFilterRow(
                    label = option.project.name,
                    selected = selected,
                    onClick = { onToggle(option.id) },
                    onLongClick = if (hasActions) {
                        { overflowProject = option }
                    } else {
                        null
                    },
                    onLongClickLabel = if (hasActions) {
                        stringResource(R.string.projects_more_actions)
                    } else {
                        null
                    },
                    leading = { HomeProjectBadgeIcon(projectName = option.project.name) },
                    meta = {
                        Text(
                            option.hostName,
                            style = PoracodeTextStyles.rowDescription,
                            color = colors.muted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.widthIn(max = 100.dp),
                        )
                        Text(
                            option.threadCount.toString(),
                            style = PoracodeTextStyles.monoMeta.copy(fontSize = 11.sp),
                            color = colors.muted,
                            maxLines = 1,
                        )
                    },
                )
            }
            if (unavailableOptions.isNotEmpty()) {
                PoracodeSheetDivider()
                PoracodeSectionLabel(
                    text = stringResource(R.string.home_filter_unavailable_projects),
                    modifier = Modifier.padding(top = 2.dp, bottom = 4.dp),
                )
                unavailableOptions.forEach { option ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = PoracodeMetrics.tapTarget)
                            .alpha(0.5f)
                            .padding(horizontal = 8.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        HomeProjectBadgeIcon(projectName = option.project.name)
                        Text(
                            option.project.name,
                            style = MaterialTheme.typography.labelLarge,
                            color = colors.foreground,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        Text(
                            option.hostName,
                            style = PoracodeTextStyles.rowDescription,
                            color = colors.muted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.widthIn(max = 100.dp),
                        )
                    }
                }
            }
        }
    }

    overflowProject?.let { option ->
        HomeProjectOverflowSheet(
            option = option,
            onDismiss = { overflowProject = null },
            onCloseParent = onDismiss,
            onProjectSettings = onProjectSettings,
            onProjectTerminal = onProjectTerminal,
            onProjectGit = onProjectGit,
            onProjectRemove = onProjectRemove,
        )
    }
}

@Composable
private fun HomeProjectOverflowSheet(
    option: HomeProjectFilterOption,
    onDismiss: () -> Unit,
    onCloseParent: () -> Unit,
    onProjectSettings: ((HomeProjectFilterOption) -> Unit)?,
    onProjectTerminal: ((HomeProjectFilterOption) -> Unit)?,
    onProjectGit: ((HomeProjectFilterOption) -> Unit)?,
    onProjectRemove: ((HomeProjectFilterOption) -> Unit)?,
) {
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = option.project.name,
    ) {
        onProjectSettings?.let { openSettings ->
            PoracodeSheetAction(
                label = stringResource(R.string.projects_settings),
                icon = PoracodeIcons.Settings,
                onClick = {
                    onDismiss()
                    onCloseParent()
                    openSettings(option)
                },
            )
        }
        onProjectTerminal?.let { openTerminal ->
            PoracodeSheetAction(
                label = stringResource(R.string.terminal_title),
                icon = PoracodeIcons.Terminal,
                onClick = {
                    onDismiss()
                    onCloseParent()
                    openTerminal(option)
                },
            )
        }
        onProjectGit?.let { openGit ->
            PoracodeSheetAction(
                label = stringResource(R.string.git_actions),
                icon = PoracodeIcons.AccountTree,
                onClick = {
                    onDismiss()
                    onCloseParent()
                    openGit(option)
                },
            )
        }
        onProjectRemove?.let { removeProject ->
            PoracodeSheetDivider()
            PoracodeSheetAction(
                label = stringResource(R.string.projects_stop_syncing),
                icon = PoracodeIcons.VisibilityOff,
                tone = PoracodeTone.Danger,
                onClick = {
                    onDismiss()
                    onCloseParent()
                    removeProject(option)
                },
            )
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun HomeProjectFilterRow(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    onLongClick: (() -> Unit)? = null,
    onLongClickLabel: String? = null,
    leading: (@Composable () -> Unit)? = null,
    meta: (@Composable RowScope.() -> Unit)? = null,
) {
    val colors = PoracodeTheme.colors
    val haptics = LocalHapticFeedback.current
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = PoracodeMetrics.tapTarget)
            .clip(RoundedCornerShape(PoracodeRadius.small))
            .background(if (pressed) colors.rowActive else Color.Transparent)
            .combinedClickable(
                interactionSource = interaction,
                indication = null,
                enabled = true,
                role = Role.Button,
                onClick = onClick,
                onLongClick = onLongClick?.let { action ->
                    {
                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                        action()
                    }
                },
                onLongClickLabel = onLongClickLabel,
            )
            .semantics { this.selected = selected }
            .padding(horizontal = 8.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        leading?.invoke()
        Text(
            label,
            style = MaterialTheme.typography.labelLarge,
            color = colors.foreground,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        meta?.invoke(this)
        Box(
            modifier = Modifier.size(16.dp),
            contentAlignment = Alignment.Center,
        ) {
            if (selected) {
                Icon(
                    PoracodeIcons.Check,
                    contentDescription = null,
                    modifier = Modifier.size(16.dp),
                    tint = colors.foreground,
                )
            }
        }
    }
}
