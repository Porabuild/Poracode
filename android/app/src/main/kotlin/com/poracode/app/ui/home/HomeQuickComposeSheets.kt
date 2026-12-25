package com.poracode.app.ui.home

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.RemoteProject
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeRowText
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetDivider
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch

@Composable
internal fun HomeQuickComposeWorktreeSheet(
    worktrees: List<HomeQuickComposeWorktree>,
    currentBranch: String?,
    selected: HomeQuickComposeWorktree?,
    canCreate: Boolean,
    onDismiss: () -> Unit,
    onSelect: (HomeQuickComposeWorktree) -> Unit,
    onCreate: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.home_quick_compose_worktree_title),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(PoracodeMetrics.rowGap),
        ) {
            PoracodeActionButton(
                label = stringResource(R.string.git_add_worktree),
                icon = PoracodeIcons.Add,
                variant = PoracodeButtonVariant.Outlined,
                enabled = canCreate,
                onClick = onCreate,
                modifier = Modifier.fillMaxWidth(),
            )
            HomeQuickComposeWorktreeRow(
                option = HomeQuickComposeWorktree(path = null, branch = currentBranch),
                title = stringResource(R.string.home_quick_compose_current_branch),
                detail = currentBranch ?: stringResource(R.string.home_quick_compose_project_default),
                selected = selected?.path == null,
                icon = PoracodeIcons.Code,
                onClick = onSelect,
            )
            if (worktrees.isEmpty()) {
                Text(
                    stringResource(R.string.home_quick_compose_no_worktrees),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                    modifier = Modifier.padding(horizontal = 4.dp, vertical = 10.dp),
                )
            } else {
                PoracodeSheetDivider()
                worktrees.forEach { worktree ->
                    HomeQuickComposeWorktreeRow(
                        option = worktree,
                        title = worktree.branch
                            ?: stringResource(R.string.home_quick_compose_existing_worktree),
                        detail = worktree.path,
                        selected = selected?.path == worktree.path,
                        icon = PoracodeIcons.AccountTree,
                        onClick = onSelect,
                    )
                }
            }
        }
    }
}

@Composable
internal fun HomeQuickComposeNewWorktreeSheet(
    branch: String,
    busy: Boolean,
    onBranchChange: (String) -> Unit,
    onDismiss: () -> Unit,
    onCreate: () -> Unit,
) {
    PoracodeSheet(
        onDismissRequest = { if (!busy) onDismiss() },
        title = stringResource(R.string.git_add_worktree),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .imePadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            PoracodeTextField(
                value = branch,
                onValueChange = onBranchChange,
                enabled = !busy,
                singleLine = true,
                label = { Text(stringResource(R.string.git_branch_name)) },
                modifier = Modifier.fillMaxWidth(),
            )
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                TextButton(
                    onClick = onDismiss,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                ) { Text(stringResource(R.string.git_cancel)) }
                if (busy) {
                    Row(
                        modifier = Modifier.weight(1f).padding(vertical = 10.dp),
                        horizontalArrangement = Arrangement.Center,
                    ) {
                        CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                    }
                } else {
                    PoracodeActionButton(
                        label = stringResource(R.string.git_create_branch),
                        variant = PoracodeButtonVariant.PrimaryNeutral,
                        enabled = branch.isNotBlank(),
                        onClick = onCreate,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }
}

@Composable
internal fun HomeQuickComposeWorktreePicker(
    open: Boolean,
    worktrees: List<HomeQuickComposeWorktree>,
    currentBranch: String?,
    selected: HomeQuickComposeWorktree?,
    project: RemoteProject?,
    connectionId: ClientConnectionId?,
    projectRuntime: ProjectSessionRuntime,
    canCreate: Boolean,
    onDismiss: () -> Unit,
    onSelect: (HomeQuickComposeWorktree) -> Unit,
    onFailure: () -> Unit,
    onCreated: (HomeQuickComposeWorktree) -> Unit,
    /** False when the project may hold several repositories, which need their own worktrees. */
    allowsCreation: suspend () -> Boolean = { true },
) {
    var creating by remember(project?.id) { mutableStateOf(false) }
    var createOpen by rememberSaveable(project?.id) { mutableStateOf(false) }
    var branch by rememberSaveable(project?.id) { mutableStateOf("") }
    val scope = rememberCoroutineScope()
    if (open) {
        HomeQuickComposeWorktreeSheet(
            worktrees = worktrees,
            currentBranch = currentBranch,
            selected = selected,
            canCreate = canCreate,
            onDismiss = onDismiss,
            onSelect = onSelect,
            onCreate = {
                onDismiss()
                createOpen = true
            },
        )
    }
    if (createOpen) {
        HomeQuickComposeNewWorktreeSheet(
            branch = branch,
            busy = creating,
            onBranchChange = { branch = it },
            onDismiss = { if (!creating) createOpen = false },
            onCreate = {
                val selectedProject = project
                val selectedConnection = connectionId
                if (selectedProject != null && selectedConnection != null && !creating) {
                    creating = true
                    scope.launch {
                        if (!allowsCreation()) {
                            creating = false
                            createOpen = false
                            return@launch
                        }
                        createHomeQuickComposeWorktree(
                            scope = scope,
                            projectRuntime = projectRuntime,
                            connectionId = selectedConnection,
                            project = selectedProject,
                            branch = branch,
                            onFailure = {
                                creating = false
                                onFailure()
                            },
                            onCreated = {
                                creating = false
                                createOpen = false
                                branch = ""
                                onCreated(it)
                            },
                        )
                    }
                }
            },
        )
    }
}

@Composable
internal fun HomeQuickComposeWorktreeRow(
    option: HomeQuickComposeWorktree,
    title: String,
    detail: String?,
    selected: Boolean,
    icon: ImageVector,
    onClick: (HomeQuickComposeWorktree) -> Unit,
) {
    val colors = PoracodeTheme.colors
    PoracodeListRow(
        selected = selected,
        onClick = { onClick(option) },
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            modifier = Modifier.size(16.dp),
            tint = if (selected) colors.foreground else colors.muted,
        )
        PoracodeRowText(
            title = title,
            description = detail,
        )
        if (selected) {
            Icon(
                imageVector = PoracodeIcons.Check,
                contentDescription = null,
                modifier = Modifier.size(16.dp),
                tint = colors.foreground,
            )
        }
    }
}

@Composable
internal fun HomeQuickComposeSlashCommandSheet(
    commands: List<HomeQuickComposeSlashCommand>,
    onDismiss: () -> Unit,
    onSelect: (HomeQuickComposeSlashCommand) -> Unit,
) {
    val colors = PoracodeTheme.colors
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.home_quick_compose_commands),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(PoracodeMetrics.rowGap),
        ) {
            if (commands.isEmpty()) {
                Text(
                    stringResource(R.string.home_quick_compose_no_commands),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                    modifier = Modifier.padding(horizontal = 4.dp, vertical = 10.dp),
                )
            } else {
                commands.forEach { command ->
                    val subtitle = listOfNotNull(command.label, command.description, command.argumentHint)
                        .joinToString(" · ")
                        .takeIf(String::isNotBlank)
                    PoracodeListRow(onClick = { onSelect(command) }) {
                        Icon(
                            imageVector = PoracodeIcons.Terminal,
                            contentDescription = null,
                            modifier = Modifier.size(16.dp),
                            tint = colors.muted,
                        )
                        PoracodeRowText(
                            title = command.invocation,
                            description = subtitle,
                            maxDescriptionLines = 2,
                        )
                    }
                }
            }
        }
    }
}
