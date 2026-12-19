package com.poracode.app.ui.home

import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.HOME_PROJECT_ID
import com.poracode.app.model.RemoteGitSummary
import com.poracode.app.session.HostPresentation
import com.poracode.app.session.threads.ThreadLifecycleController
import com.poracode.app.storage.HomeWorkspace
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetAction
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import com.poracode.app.ui.thread.ThreadLifecycleActionsSheet
import com.poracode.app.ui.thread.ThreadSheetAction
import com.poracode.app.ui.thread.ThreadTransferHostOption

internal data class HomeThreadActionCallbacks(
    val onCloseUnload: ((HostPresentation.UnifiedThreadItem) -> Unit)? = null,
    val onOpenProject: ((HostPresentation.UnifiedThreadItem) -> Unit)? = null,
    val onMoveToWorktree: ((HostPresentation.UnifiedThreadItem, Boolean) -> Unit)? = null,
    val onNewThreadInWorktree: ((HostPresentation.UnifiedThreadItem) -> Unit)? = null,
    val onMoveToWorkspace: ((HostPresentation.UnifiedThreadItem, String?) -> Unit)? = null,
    val onTransferToHost: (suspend (HostPresentation.UnifiedThreadItem, String, String) -> Result<Unit>)? = null,
    val transferDestinations: List<ThreadTransferHostOption> = emptyList(),
    val workspaces: List<HomeWorkspace> = emptyList(),
    val activeThreadWorkspaceId: (HostPresentation.UnifiedThreadItem) -> String? = { null },
)

/**
 * Home thread row plus its full Desktop/PWA-aligned lifecycle actions sheet.
 * Mutations are strictly gated on [sameHost] so cached rows from a non-selected
 * desktop can never target the wrong host's controller.
 */
@Composable
internal fun HomeThreadRowWithActions(
    item: HostPresentation.UnifiedThreadItem,
    grouped: Boolean,
    selected: Boolean,
    gitSummary: RemoteGitSummary?,
    lifecycleController: ThreadLifecycleController,
    canOperateThreads: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    agentLabel: String? = null,
    online: Boolean = false,
    hasDraft: Boolean = false,
    containerColor: Color? = null,
    sameHost: Boolean = true,
    actionCallbacks: HomeThreadActionCallbacks = HomeThreadActionCallbacks(),
) {
    var actionsOpen by rememberSaveable(item.id) { mutableStateOf(false) }
    var worktreeChoiceOpen by rememberSaveable(item.id) { mutableStateOf(false) }
    var workspacePickerOpen by rememberSaveable(item.id) { mutableStateOf(false) }
    val effectiveCanOperate = canOperateThreads && sameHost
    val hasAnyAction = effectiveCanOperate ||
        (item.project.id != HOME_PROJECT_ID && actionCallbacks.onOpenProject != null) ||
        (item.project.id == HOME_PROJECT_ID && actionCallbacks.workspaces.size >= 2 && actionCallbacks.onMoveToWorkspace != null)

    val contextActions = buildList {
        if (effectiveCanOperate &&
            !item.thread.worktreePath.isNullOrBlank() &&
            actionCallbacks.onNewThreadInWorktree != null
        ) {
            add(
                ThreadSheetAction(
                    label = stringResource(R.string.home_thread_new_in_worktree),
                    icon = PoracodeIcons.SquarePen,
                    onClick = { actionCallbacks.onNewThreadInWorktree.invoke(item) },
                ),
            )
        }
        if (effectiveCanOperate &&
            canMoveThreadToWorktree(item.thread) &&
            actionCallbacks.onMoveToWorktree != null
        ) {
            add(
                ThreadSheetAction(
                    label = stringResource(R.string.home_thread_move_to_worktree),
                    icon = PoracodeIcons.AccountTree,
                    onClick = { worktreeChoiceOpen = true },
                ),
            )
        }
        if (effectiveCanOperate &&
            item.thread.status != "inactive" &&
            item.thread.status != "launching" &&
            actionCallbacks.onCloseUnload != null
        ) {
            add(
                ThreadSheetAction(
                    label = stringResource(R.string.home_thread_close_unload),
                    icon = PoracodeIcons.PowerSettingsNew,
                    onClick = { actionCallbacks.onCloseUnload.invoke(item) },
                ),
            )
        }
        if (item.project.id == HOME_PROJECT_ID &&
            actionCallbacks.workspaces.size >= 2 &&
            actionCallbacks.onMoveToWorkspace != null
        ) {
            add(
                ThreadSheetAction(
                    label = stringResource(R.string.home_thread_move_to_workspace),
                    icon = PoracodeIcons.Layers,
                    onClick = { workspacePickerOpen = true },
                ),
            )
        }
        if (item.project.id != HOME_PROJECT_ID && actionCallbacks.onOpenProject != null) {
            add(
                ThreadSheetAction(
                    label = stringResource(R.string.home_thread_open_project),
                    icon = PoracodeIcons.Folder,
                    onClick = { actionCallbacks.onOpenProject.invoke(item) },
                ),
            )
        }
    }

    HomeThreadRow(
        item = item,
        grouped = grouped,
        gitSummary = gitSummary,
        selected = selected,
        onClick = onClick,
        modifier = modifier,
        agentLabel = agentLabel,
        online = online,
        hasDraft = hasDraft,
        containerColor = containerColor,
        onLongClick = if (hasAnyAction) ({ actionsOpen = true }) else null,
        onLongClickLabel = stringResource(R.string.thread_lifecycle_actions),
    )

    ThreadLifecycleActionsSheet(
        thread = item.thread,
        projectLocation = item.project.location,
        controller = lifecycleController,
        enabled = effectiveCanOperate,
        visible = actionsOpen,
        onDismiss = { actionsOpen = false },
        onThreadRemoved = {},
        contextActions = contextActions,
        transferDestinations = if (effectiveCanOperate) actionCallbacks.transferDestinations else emptyList(),
        onTransfer = actionCallbacks.onTransferToHost?.let { transfer ->
            { hostId, projectId -> transfer(item, hostId, projectId) }
        },
    )

    if (worktreeChoiceOpen) {
        PoracodeSheet(
            onDismissRequest = { worktreeChoiceOpen = false },
            title = stringResource(R.string.home_thread_move_to_worktree),
        ) {
            PoracodeSheetAction(
                label = stringResource(R.string.home_thread_move_worktree_bring),
                icon = PoracodeIcons.DriveFileMove,
                onClick = {
                    worktreeChoiceOpen = false
                    actionCallbacks.onMoveToWorktree?.invoke(item, true)
                },
            )
            PoracodeSheetAction(
                label = stringResource(R.string.home_thread_move_worktree_clean),
                icon = PoracodeIcons.AccountTree,
                onClick = {
                    worktreeChoiceOpen = false
                    actionCallbacks.onMoveToWorktree?.invoke(item, false)
                },
            )
        }
    }

    if (workspacePickerOpen) {
        val currentWorkspaceId = actionCallbacks.activeThreadWorkspaceId(item)
        val colors = PoracodeTheme.colors
        PoracodeSheet(
            onDismissRequest = { workspacePickerOpen = false },
            title = stringResource(R.string.home_thread_move_to_workspace),
        ) {
            actionCallbacks.workspaces.forEach { workspace ->
                PoracodeSheetAction(
                    label = workspace.name,
                    icon = workspaceIcon(workspace.icon),
                    onClick = {
                        workspacePickerOpen = false
                        actionCallbacks.onMoveToWorkspace?.invoke(item, workspace.id)
                    },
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
}
