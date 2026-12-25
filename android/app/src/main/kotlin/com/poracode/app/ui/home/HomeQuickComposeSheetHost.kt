package com.poracode.app.ui.home

import androidx.compose.runtime.Composable
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.RemoteProject
import com.poracode.app.model.ThreadConfig
import com.poracode.app.model.threads.ThreadPresentationMode
import com.poracode.app.session.projects.ProjectSessionRuntime

@Composable
internal fun HomeQuickComposeSheetHost(
    showControls: Boolean,
    showWorktrees: Boolean,
    showCommands: Boolean,
    catalog: HomeQuickComposeCatalog?,
    configuration: ThreadConfig,
    availableModes: List<ThreadPresentationMode> = emptyList(),
    selectedMode: ThreadPresentationMode = ThreadPresentationMode.Gui,
    onModeSelected: (String) -> Unit = {},
    availableMcpServers: List<Pair<String, Boolean>> = emptyList(),
    worktrees: List<HomeQuickComposeWorktree>,
    currentBranch: String?,
    selectedWorktree: HomeQuickComposeWorktree?,
    project: RemoteProject?,
    connectionId: ClientConnectionId?,
    projectRuntime: ProjectSessionRuntime,
    slashCommands: List<HomeQuickComposeSlashCommand>,
    enabled: Boolean,
    onDismissControls: () -> Unit,
    onDismissWorktrees: () -> Unit,
    onDismissCommands: () -> Unit,
    onSaveConfiguration: (ThreadConfig) -> Unit,
    onSelectWorktree: (HomeQuickComposeWorktree) -> Unit,
    onWorktreeFailure: () -> Unit,
    onWorktreeCreated: (HomeQuickComposeWorktree) -> Unit,
    onCommandSelected: (HomeQuickComposeSlashCommand) -> Unit,
    allowsWorktreeCreation: suspend () -> Boolean = { true },
) {
    if (showControls && catalog != null) {
        HomeQuickComposeControlsSheet(
            configuration = configuration,
            catalog = catalog,
            enabled = enabled,
            onDismiss = onDismissControls,
            onSave = onSaveConfiguration,
            availableModes = availableModes,
            selectedMode = selectedMode,
            onModeSelected = onModeSelected,
            availableMcpServers = availableMcpServers,
        )
    }
    HomeQuickComposeWorktreePicker(
        open = showWorktrees,
        worktrees = worktrees,
        currentBranch = currentBranch,
        selected = selectedWorktree,
        project = project,
        connectionId = connectionId,
        projectRuntime = projectRuntime,
        canCreate = enabled,
        onDismiss = onDismissWorktrees,
        onSelect = onSelectWorktree,
        onFailure = onWorktreeFailure,
        onCreated = onWorktreeCreated,
        allowsCreation = allowsWorktreeCreation,
    )
    if (showCommands) {
        HomeQuickComposeSlashCommandSheet(
            commands = slashCommands,
            onDismiss = onDismissCommands,
            onSelect = onCommandSelected,
        )
    }
}
