package com.poracode.app.ui.projects.workspace

import androidx.annotation.VisibleForTesting
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.GitFileChange
import com.poracode.app.model.GitStatusResult
import com.poracode.app.model.showsFetchProblem
import com.poracode.app.session.projects.ProjectOperationFailure
import com.poracode.app.ui.GitFetchProblemIcon
import com.poracode.app.ui.components.ErrorStateView
import com.poracode.app.ui.components.LoadingStateView
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeSectionLabel
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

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
    val muted = PoracodeTheme.colors.muted
    if (problem == null) {
        Text(
            counts,
            style = MaterialTheme.typography.bodySmall,
            color = muted,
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
                color = muted,
            )
            GitFetchProblemIcon(Modifier.size(14.dp))
        }
        val message = problem.displayMessage()
        if (message.isNotEmpty()) {
            Text(
                message,
                style = MaterialTheme.typography.labelSmall,
                color = muted,
            )
        }
    }
}

@Composable
internal fun GitChangeListPane(
    status: GitStatusResult?,
    snapshotLoaded: Boolean,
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
    modifier: Modifier = Modifier,
    inlineCommit: (@Composable () -> Unit)? = null,
    onResolveConflict: ((GitFileChange, MergeConflictChoice) -> Unit)? = null,
    onRetry: (() -> Unit)? = null,
    bottomClearance: Dp = WorkspaceBottomBarClearance,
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
    val conflictFiles = status.conflictFiles.orEmpty()
    val conflictsTitle = stringResource(R.string.workspace_conflicts, conflictFiles.size)
    val stagedTitle = stringResource(R.string.workspace_staged)
    val unstagedTitle = stringResource(R.string.workspace_unstaged)
    LazyColumn(
        modifier = modifier.fillMaxSize(),
        contentPadding = PaddingValues(
            start = 12.dp,
            end = 12.dp,
            top = 12.dp,
            bottom = bottomClearance,
        ),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        item(key = "summary") { GitStatusSummaryCard(status) }
        if (inlineCommit != null) {
            item(key = "inline-commit") { inlineCommit() }
        }
        item(key = "actions") { actions() }
        if (failure != null) {
            item(key = "failure") { ProjectWorkspaceFailureCard(failure) }
        }
        if (conflictFiles.isEmpty() && status.staged.isEmpty() && status.unstaged.isEmpty()) {
            item(key = "clean") {
                Text(
                    stringResource(R.string.workspace_no_changes),
                    modifier = Modifier.padding(horizontal = 4.dp, vertical = 12.dp),
                    style = MaterialTheme.typography.bodyMedium,
                    color = PoracodeTheme.colors.muted,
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
                onResolveConflict,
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
                null,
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
                null,
            )
        }
    }
}

@Composable
private fun GitStatusSummaryCard(status: GitStatusResult) {
    val colors = PoracodeTheme.colors
    PoracodeCard(verticalSpacing = 4.dp) {
        Text(
            stringResource(R.string.workspace_branch, status.branch),
            style = MaterialTheme.typography.titleSmall,
            color = colors.foreground,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                GitAheadBehindLine(status)
            }
            Text(
                stringResource(
                    R.string.workspace_change_totals,
                    status.totalInsertions,
                    status.totalDeletions,
                ),
                style = PoracodeTextStyles.monoMeta,
                color = colors.muted,
                maxLines = 1,
            )
        }
        if (status.mergeInProgress == true) {
            PoracodeStatusBanner(
                title = stringResource(R.string.workspace_merge_in_progress),
                message = stringResource(
                    R.string.workspace_conflicts,
                    status.conflictFiles?.size ?: 0,
                ),
                tone = PoracodeBannerTone.Warning,
                icon = PoracodeIcons.Merge,
            )
        }
    }
}

private fun LazyListScope.changeSection(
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
    onResolveConflict: ((GitFileChange, MergeConflictChoice) -> Unit)? = null,
) {
    if (changes.isEmpty()) return
    item(key = "header-$keyPrefix") {
        PoracodeSectionLabel(
            text = title,
            modifier = Modifier.padding(horizontal = 4.dp, vertical = 4.dp),
        )
    }
    items(changes, key = { "$keyPrefix:${it.path}:${it.oldPath.orEmpty()}" }) { change ->
        GitChangeRow(
            change = change,
            selected = selectedPath == change.path && selectedStaged == change.staged,
            enabled = enabled,
            onSelect = onSelect,
            canOperate = canOperate,
            onStage = onStage,
            onUnstage = onUnstage,
            onRevert = onRevert,
            onResolveConflict = if (keyPrefix == "conflict") onResolveConflict else null,
        )
    }
}

@Composable
internal fun GitChangeRow(
    change: GitFileChange,
    selected: Boolean,
    enabled: Boolean,
    onSelect: (GitFileChange) -> Unit,
    canOperate: Boolean,
    onStage: (GitFileChange) -> Unit,
    onUnstage: (GitFileChange) -> Unit,
    onRevert: (GitFileChange) -> Unit,
    onResolveConflict: ((GitFileChange, MergeConflictChoice) -> Unit)? = null,
) {
    val colors = PoracodeTheme.colors
    val status = gitChangeLabel(change.kind())
    val totals = stringResource(R.string.workspace_change_totals, change.insertions, change.deletions)
    val description = stringResource(
        R.string.workspace_change_description,
        change.path,
        status,
        totals,
    )
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        PoracodeListRow(
            selected = selected,
            enabled = enabled,
            onClick = { onSelect(change) },
            onClickLabel = description,
            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
        ) {
            Icon(
                PoracodeIcons.Code,
                contentDescription = null,
                tint = colors.muted,
                modifier = Modifier.size(18.dp),
            )
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    change.path,
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.foreground,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    if (change.oldPath != null) "$status · ${change.oldPath}" else status,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Text(
                totals,
                style = MaterialTheme.typography.labelSmall,
                color = colors.muted,
            )
            PoracodeIconButton(
                icon = if (change.staged) {
                    PoracodeIcons.RemoveCircleOutline
                } else {
                    PoracodeIcons.AddCircleOutline
                },
                contentDescription = stringResource(
                    if (change.staged) R.string.git_unstage_file else R.string.git_stage_file,
                    change.path,
                ),
                onClick = { if (change.staged) onUnstage(change) else onStage(change) },
                enabled = canOperate,
                tint = colors.foreground,
            )
            if (!change.staged) {
                PoracodeIconButton(
                    icon = PoracodeIcons.DeleteSweep,
                    contentDescription = stringResource(R.string.git_revert_file, change.path),
                    onClick = { onRevert(change) },
                    enabled = canOperate,
                    tint = colors.danger,
                )
            }
        }
        if (onResolveConflict != null && canOperate) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                PoracodeTagChip(
                    text = stringResource(R.string.workspace_conflict_current),
                    selected = false,
                    onClick = { onResolveConflict(change, MergeConflictChoice.Current) },
                )
                PoracodeTagChip(
                    text = stringResource(R.string.workspace_conflict_incoming),
                    selected = false,
                    onClick = { onResolveConflict(change, MergeConflictChoice.Incoming) },
                )
                PoracodeTagChip(
                    text = stringResource(R.string.workspace_conflict_both),
                    selected = false,
                    onClick = { onResolveConflict(change, MergeConflictChoice.Both) },
                )
            }
        }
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
