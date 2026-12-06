package com.poracode.app.ui.projects.workspace

import androidx.annotation.VisibleForTesting
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.GitFileChange
import com.poracode.app.model.GitStatusResult
import com.poracode.app.model.showsFetchProblem
import com.poracode.app.session.projects.ProjectOperationFailure
import com.poracode.app.ui.GitFetchProblemIcon
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.ErrorStateView
import com.poracode.app.ui.components.LoadingStateView
import com.poracode.app.ui.theme.PoracodeIcons

internal sealed interface ProjectGitDiffUiState {
    data object Idle : ProjectGitDiffUiState
    data object Loading : ProjectGitDiffUiState
    data class Loaded(val diff: String) : ProjectGitDiffUiState
    data object Failed : ProjectGitDiffUiState
}

@Composable
internal fun ProjectGitPane(
    status: GitStatusResult?,
    snapshotLoaded: Boolean,
    loading: Boolean,
    failure: ProjectOperationFailure?,
    selectedPath: String?,
    selectedStaged: Boolean,
    diffState: ProjectGitDiffUiState,
    canLoadDiff: Boolean,
    canOperate: Boolean,
    expanded: Boolean,
    onSelectChange: (GitFileChange) -> Unit,
    onClearSelection: () -> Unit,
    onStage: (GitFileChange) -> Unit,
    onUnstage: (GitFileChange) -> Unit,
    onRevert: (GitFileChange) -> Unit,
    actions: @Composable () -> Unit,
    onRetry: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    if (!snapshotLoaded && loading) {
        LoadingStateView(stringResource(R.string.workspace_loading_git), modifier)
        return
    }
    if (!snapshotLoaded || status == null) {
        ErrorStateView(
            stringResource(R.string.workspace_git_unavailable) +
                " " +
                stringResource(R.string.workspace_request_failed),
            onRetry = onRetry,
            modifier = modifier,
        )
        return
    }
    val list: @Composable (Modifier) -> Unit = { listModifier ->
        GitChangeList(
            status,
            loading,
            failure,
            selectedPath,
            selectedStaged,
            canLoadDiff,
            onSelectChange,
            canOperate,
            onStage,
            onUnstage,
            onRevert,
            actions,
            listModifier,
        )
    }
    val diff: @Composable (Modifier) -> Unit = { diffModifier ->
        GitDiffViewer(selectedPath, diffState, diffModifier)
    }
    if (expanded) {
        Row(modifier.fillMaxSize()) {
            list(Modifier.width(360.dp).fillMaxSize())
            VerticalDivider()
            diff(Modifier.weight(1f).fillMaxSize())
        }
    } else if (selectedPath != null) {
        Column(modifier.fillMaxSize()) {
            IconButton(onClick = onClearSelection) {
                Icon(
                    PoracodeIcons.ArrowBack,
                    contentDescription = stringResource(R.string.back),
                )
            }
            diff(Modifier.weight(1f).fillMaxWidth())
        }
    } else {
        list(Modifier.fillMaxSize())
    }
}

/**
 * Ahead/behind count; while the host's last fetch failed on a repo with a
 * remote, adds a warning mark and the redacted message. With 0/0 counts the
 * remote may still have advanced, so the mark carries the explanatory sentence
 * in place of the counts.
 */
@Composable
@VisibleForTesting(otherwise = VisibleForTesting.PRIVATE)
internal fun GitAheadBehindLine(status: GitStatusResult) {
    val counts = stringResource(R.string.workspace_ahead_behind, status.ahead, status.behind)
    val problem = status.remoteFetchProblem?.takeIf { status.showsFetchProblem }
    if (problem == null) {
        Text(
            counts,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        return
    }
    val spoken = stringResource(R.string.git_summary_fetch_problem, problem.remote)
    val hasCounts = status.ahead != 0L || status.behind != 0L
    Column(
        Modifier.semantics(mergeDescendants = true) {
            contentDescription = if (hasCounts) "$counts. $spoken" else spoken
        },
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Row(
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                if (hasCounts) counts else spoken,
                modifier = Modifier.weight(1f, fill = false),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            GitFetchProblemIcon(Modifier.size(14.dp))
        }
        val message = problem.displayMessage()
        if (message.isNotEmpty()) {
            Text(
                message,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun GitChangeList(
    status: GitStatusResult,
    loading: Boolean,
    failure: ProjectOperationFailure?,
    selectedPath: String?,
    selectedStaged: Boolean,
    canLoadDiff: Boolean,
    onSelectChange: (GitFileChange) -> Unit,
    canOperate: Boolean,
    onStage: (GitFileChange) -> Unit,
    onUnstage: (GitFileChange) -> Unit,
    onRevert: (GitFileChange) -> Unit,
    actions: @Composable () -> Unit,
    modifier: Modifier,
) {
    val conflictFiles = status.conflictFiles.orEmpty()
    val conflictsTitle = stringResource(R.string.workspace_conflicts, conflictFiles.size)
    val stagedTitle = stringResource(R.string.workspace_staged)
    val unstagedTitle = stringResource(R.string.workspace_unstaged)
    Column(modifier) {
        if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
        LazyColumn(
            Modifier.fillMaxSize(),
            contentPadding = androidx.compose.foundation.layout.PaddingValues(
                bottom = WorkspaceBottomBarClearance,
            ),
        ) {
            item(key = "summary") {
                Column(
                    Modifier.fillMaxWidth().padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        stringResource(R.string.workspace_branch, status.branch),
                        style = MaterialTheme.typography.titleMedium,
                    )
                    GitAheadBehindLine(status)
                    Text(
                        stringResource(
                            R.string.workspace_change_totals,
                            status.totalInsertions,
                            status.totalDeletions,
                        ),
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    if (status.mergeInProgress == true) {
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(PoracodeIcons.Merge, contentDescription = null)
                            Column {
                                Text(stringResource(R.string.workspace_merge_in_progress))
                                Text(
                                    stringResource(
                                        R.string.workspace_conflicts,
                                        status.conflictFiles?.size ?: 0,
                                    ),
                                    style = MaterialTheme.typography.bodySmall,
                                )
                            }
                        }
                    }
                }
            }
            item(key = "actions") { actions() }
            if (failure != null) {
                item(key = "failure") {
                    ProjectWorkspaceFailureCard(failure, modifier = Modifier.padding(12.dp))
                }
            }
            if (conflictFiles.isEmpty() && status.staged.isEmpty() && status.unstaged.isEmpty()) {
                item(key = "clean") {
                    Text(
                        stringResource(R.string.workspace_no_changes),
                        modifier = Modifier.padding(24.dp),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            } else {
                changeSection(
                    "conflict",
                    conflictsTitle,
                    conflictFiles,
                    selectedPath,
                    selectedStaged,
                    canLoadDiff,
                    onSelectChange,
                    canOperate,
                    onStage,
                    onUnstage,
                    onRevert,
                )
                changeSection(
                    "staged",
                    stagedTitle,
                    status.staged,
                    selectedPath,
                    selectedStaged,
                    canLoadDiff,
                    onSelectChange,
                    canOperate,
                    onStage,
                    onUnstage,
                    onRevert,
                )
                changeSection(
                    "unstaged",
                    unstagedTitle,
                    status.unstaged,
                    selectedPath,
                    selectedStaged,
                    canLoadDiff,
                    onSelectChange,
                    canOperate,
                    onStage,
                    onUnstage,
                    onRevert,
                )
            }
        }
    }
}

private fun androidx.compose.foundation.lazy.LazyListScope.changeSection(
    keyPrefix: String,
    title: String,
    changes: List<GitFileChange>,
    selectedPath: String?,
    selectedStaged: Boolean,
    enabled: Boolean,
    onSelect: (GitFileChange) -> Unit,
    canOperate: Boolean,
    onStage: (GitFileChange) -> Unit,
    onUnstage: (GitFileChange) -> Unit,
    onRevert: (GitFileChange) -> Unit,
) {
    if (changes.isEmpty()) return
    item(key = "header-$keyPrefix") {
        Text(
            title,
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.primary,
        )
    }
    items(changes, key = { "$keyPrefix:${it.path}:${it.oldPath.orEmpty()}" }) { change ->
        GitChangeRow(
            change,
            selected = selectedPath == change.path && selectedStaged == change.staged,
            enabled = enabled,
            onSelect = onSelect,
            canOperate = canOperate,
            onStage = onStage,
            onUnstage = onUnstage,
            onRevert = onRevert,
        )
        HorizontalDivider(Modifier.padding(start = 16.dp))
    }
}

@Composable
private fun GitChangeRow(
    change: GitFileChange,
    selected: Boolean,
    enabled: Boolean,
    onSelect: (GitFileChange) -> Unit,
    canOperate: Boolean,
    onStage: (GitFileChange) -> Unit,
    onUnstage: (GitFileChange) -> Unit,
    onRevert: (GitFileChange) -> Unit,
) {
    val status = gitChangeLabel(change.kind())
    val totals = stringResource(R.string.workspace_change_totals, change.insertions, change.deletions)
    val description = stringResource(
        R.string.workspace_change_description,
        change.path,
        status,
        totals,
    )
    Surface(
        color = if (selected) {
            MaterialTheme.colorScheme.secondaryContainer
        } else {
            MaterialTheme.colorScheme.surface
        },
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .clickable(enabled = enabled) { onSelect(change) }
            .semantics {
                role = Role.Button
                contentDescription = description
            },
    ) {
        Row(
            Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(PoracodeIcons.Code, contentDescription = null)
            Column(Modifier.weight(1f)) {
                Text(change.path, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    if (change.oldPath != null) "$status · ${change.oldPath}" else status,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Text(totals, style = MaterialTheme.typography.labelSmall)
            IconButton(
                onClick = { if (change.staged) onUnstage(change) else onStage(change) },
                enabled = canOperate,
            ) {
                Icon(
                    if (change.staged) {
                        PoracodeIcons.RemoveCircleOutline
                    } else {
                        PoracodeIcons.AddCircleOutline
                    },
                    contentDescription = stringResource(
                        if (change.staged) R.string.git_unstage_file else R.string.git_stage_file,
                        change.path,
                    ),
                )
            }
            if (!change.staged) {
                IconButton(onClick = { onRevert(change) }, enabled = canOperate) {
                    Icon(
                        PoracodeIcons.DeleteSweep,
                        contentDescription = stringResource(R.string.git_revert_file, change.path),
                    )
                }
            }
        }
    }
}

@Composable
private fun GitDiffViewer(
    selectedPath: String?,
    state: ProjectGitDiffUiState,
    modifier: Modifier,
) {
    if (selectedPath == null || state == ProjectGitDiffUiState.Idle) {
        EmptyStateView(
            stringResource(R.string.workspace_select_change_title),
            stringResource(R.string.workspace_select_change_message),
            modifier,
        )
        return
    }
    when (state) {
        ProjectGitDiffUiState.Idle -> Unit
        ProjectGitDiffUiState.Loading ->
            LoadingStateView(stringResource(R.string.workspace_loading_diff), modifier)
        ProjectGitDiffUiState.Failed ->
            ErrorStateView(stringResource(R.string.workspace_diff_failed), modifier = modifier)
        is ProjectGitDiffUiState.Loaded -> UnifiedDiffView(
            title = selectedPath,
            diff = state.diff,
            emptyMessage = stringResource(R.string.workspace_diff_empty),
            modifier = modifier,
        )
    }
}

@Composable
private fun gitChangeLabel(kind: GitChangeKind): String = stringResource(
    when (kind) {
        GitChangeKind.Added -> R.string.workspace_status_added
        GitChangeKind.Modified -> R.string.workspace_status_modified
        GitChangeKind.Deleted -> R.string.workspace_status_deleted
        GitChangeKind.Renamed -> R.string.workspace_status_renamed
        GitChangeKind.Untracked -> R.string.workspace_status_untracked
        GitChangeKind.Conflicted -> R.string.workspace_status_conflicted
        GitChangeKind.Changed -> R.string.workspace_status_changed
    },
)


