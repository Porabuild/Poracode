package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetAction
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.components.PoracodeTone
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

private enum class GitWorktreeSourceAction { PullFromSource, MergeToSource }

/**
 * Browsable worktree list reached from the workspace Git tab, with per-worktree actions. The
 * host already returns this data via `gitListWorktrees`; this sheet renders it directly instead
 * of requiring a free-text worktree path.
 */
@Composable
internal fun GitWorktreeListSheet(
    worktrees: List<GitWorktreeInfo>?,
    enabled: Boolean,
    onPullFromSource: (GitWorktreeInfo, String) -> Unit,
    onMergeToSource: (GitWorktreeInfo, String) -> Unit,
    onAbortMerge: (GitWorktreeInfo) -> Unit,
    onFinishMerge: (GitWorktreeInfo) -> Unit,
    onRemove: (GitWorktreeInfo) -> Unit,
    onDismiss: () -> Unit,
) {
    var actionTarget by remember { mutableStateOf<GitWorktreeInfo?>(null) }
    var sourceActionTarget by remember {
        mutableStateOf<Pair<GitWorktreeInfo, GitWorktreeSourceAction>?>(null)
    }

    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.git_worktrees_title),
        skipPartiallyExpanded = true,
    ) {
        val list = worktrees.orEmpty()
        if (list.isEmpty()) {
            Text(
                stringResource(R.string.git_worktree_list_empty),
                style = MaterialTheme.typography.bodyMedium,
                color = PoracodeTheme.colors.muted,
                modifier = Modifier.padding(vertical = 12.dp),
            )
        } else {
            LazyColumn(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 420.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
                contentPadding = PaddingValues(vertical = 4.dp),
            ) {
                items(list, key = { it.path }) { worktree ->
                    GitWorktreeRow(
                        worktree = worktree,
                        enabled = enabled,
                        onOpenActions = { if (enabled) actionTarget = worktree },
                    )
                }
            }
        }
        PoracodeActionButton(
            label = stringResource(R.string.git_close_sheet),
            onClick = onDismiss,
            variant = PoracodeButtonVariant.Outlined,
            modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
        )
    }

    actionTarget?.let { worktree ->
        GitWorktreeActionsSheet(
            worktree = worktree,
            enabled = enabled,
            onPullFromSource = {
                actionTarget = null
                sourceActionTarget = worktree to GitWorktreeSourceAction.PullFromSource
            },
            onMergeToSource = {
                actionTarget = null
                sourceActionTarget = worktree to GitWorktreeSourceAction.MergeToSource
            },
            onAbortMerge = {
                actionTarget = null
                onAbortMerge(worktree)
            },
            onFinishMerge = {
                actionTarget = null
                onFinishMerge(worktree)
            },
            onRemove = {
                actionTarget = null
                onRemove(worktree)
            },
            onDismiss = { actionTarget = null },
        )
    }

    sourceActionTarget?.let { (worktree, action) ->
        GitWorktreeSourceBranchDialog(
            onDismiss = { sourceActionTarget = null },
            onConfirm = { sourceBranch ->
                sourceActionTarget = null
                when (action) {
                    GitWorktreeSourceAction.PullFromSource -> onPullFromSource(worktree, sourceBranch)
                    GitWorktreeSourceAction.MergeToSource -> onMergeToSource(worktree, sourceBranch)
                }
            },
        )
    }
}

@Composable
private fun GitWorktreeRow(
    worktree: GitWorktreeInfo,
    enabled: Boolean,
    onOpenActions: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    val actionsLabel = stringResource(R.string.git_worktree_actions_description, worktree.path)
    PoracodeListRow(
        enabled = enabled,
        onClick = onOpenActions,
        onLongClick = onOpenActions,
        onClickLabel = actionsLabel,
        onLongClickLabel = actionsLabel,
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    worktree.branch,
                    modifier = Modifier.weight(1f, fill = false),
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.foreground,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (worktree.isMain) {
                    PoracodeTagChip(
                        text = stringResource(R.string.git_worktree_main_badge),
                        selected = true,
                    )
                }
            }
            Text(
                worktree.path,
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun GitWorktreeActionsSheet(
    worktree: GitWorktreeInfo,
    enabled: Boolean,
    onPullFromSource: () -> Unit,
    onMergeToSource: () -> Unit,
    onAbortMerge: () -> Unit,
    onFinishMerge: () -> Unit,
    onRemove: () -> Unit,
    onDismiss: () -> Unit,
) {
    PoracodeSheet(onDismissRequest = onDismiss, title = worktree.branch) {
        // Pull-from-source/abort/finish-merge are always applied to the main checkout by
        // the host contract (GitOwner.WorktreeLocation must equal the open project's own
        // location), so they are only offered here on the main worktree row to avoid
        // implying a per-worktree effect the protocol cannot deliver.
        if (worktree.isMain) {
            PoracodeSheetAction(
                label = stringResource(R.string.git_pull_from_source),
                icon = PoracodeIcons.Sync,
                enabled = enabled,
                onClick = onPullFromSource,
            )
        }
        PoracodeSheetAction(
            label = stringResource(R.string.git_merge_to_source),
            icon = PoracodeIcons.Merge,
            enabled = enabled,
            onClick = onMergeToSource,
        )
        if (worktree.isMain) {
            PoracodeSheetAction(
                label = stringResource(R.string.git_abort_merge),
                icon = PoracodeIcons.Close,
                tone = PoracodeTone.Danger,
                enabled = enabled,
                onClick = onAbortMerge,
            )
            PoracodeSheetAction(
                label = stringResource(R.string.git_finish_merge),
                icon = PoracodeIcons.CheckCircle,
                enabled = enabled,
                onClick = onFinishMerge,
            )
        }
        if (!worktree.isMain) {
            PoracodeSheetAction(
                label = stringResource(R.string.git_remove_worktree),
                icon = PoracodeIcons.DeleteOutline,
                tone = PoracodeTone.Danger,
                enabled = enabled,
                onClick = onRemove,
            )
        }
    }
}

@Composable
private fun GitWorktreeSourceBranchDialog(onDismiss: () -> Unit, onConfirm: (String) -> Unit) {
    var sourceBranch by rememberSaveable { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.git_worktree_source_branch_dialog_title)) },
        text = {
            PoracodeTextField(
                value = sourceBranch,
                onValueChange = { sourceBranch = it },
                placeholder = { Text(stringResource(R.string.git_worktree_source_branch_dialog_hint)) },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
        },
        confirmButton = {
            PoracodeActionButton(
                label = stringResource(R.string.git_confirm),
                onClick = { onConfirm(sourceBranch.trim()) },
                variant = PoracodeButtonVariant.PrimaryNeutral,
                enabled = sourceBranch.isNotBlank(),
            )
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.git_cancel)) }
        },
    )
}
