package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.width
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.GitFileChange
import com.poracode.app.model.GitStatusResult
import com.poracode.app.session.projects.ProjectOperationFailure
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.ErrorStateView
import com.poracode.app.ui.components.LoadingStateView
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodePaneHeader
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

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
    bottomClearance: Dp = WorkspaceBottomBarClearance,
    modifier: Modifier = Modifier,
) {
    val list: @Composable (Modifier) -> Unit = { listModifier ->
        GitChangeListPane(
            status = status,
            snapshotLoaded = snapshotLoaded,
            loading = loading,
            failure = failure,
            selectedPath = selectedPath,
            selectedStaged = selectedStaged,
            canLoadDiff = canLoadDiff,
            onSelectChange = onSelectChange,
            canOperate = canOperate,
            onStage = onStage,
            onUnstage = onUnstage,
            onRevert = onRevert,
            actions = actions,
            onRetry = onRetry,
            bottomClearance = bottomClearance,
            modifier = listModifier,
        )
    }
    if (expanded) {
        Row(modifier.fillMaxSize()) {
            list(Modifier.width(360.dp).fillMaxSize())
            VerticalDivider(color = PoracodeTheme.colors.hairline)
            GitDiffViewerPane(
                selectedPath = selectedPath,
                state = diffState,
                bottomClearance = bottomClearance,
                modifier = Modifier.weight(1f).fillMaxSize(),
            )
        }
    } else if (selectedPath != null) {
        GitDiffViewerPane(
            selectedPath = selectedPath,
            state = diffState,
            showBackBar = true,
            onClearSelection = onClearSelection,
            bottomClearance = bottomClearance,
            modifier = modifier.fillMaxSize(),
        )
    } else {
        list(modifier.fillMaxSize())
    }
}

@Composable
internal fun GitDiffViewerPane(
    selectedPath: String?,
    state: ProjectGitDiffUiState,
    showBackBar: Boolean = false,
    onClearSelection: (() -> Unit)? = null,
    bottomClearance: Dp = WorkspaceBottomBarClearance,
    modifier: Modifier = Modifier,
) {
    Column(modifier.fillMaxSize()) {
        if (showBackBar && onClearSelection != null && selectedPath != null) {
            PoracodePaneHeader(
                title = selectedPath,
                leading = {
                    PoracodeIconButton(
                        icon = PoracodeIcons.ArrowBack,
                        contentDescription = stringResource(R.string.back),
                        onClick = onClearSelection,
                    )
                },
            )
        }
        val bodyModifier = Modifier.weight(1f).fillMaxWidth()
        if (selectedPath == null || state == ProjectGitDiffUiState.Idle) {
            EmptyStateView(
                stringResource(R.string.workspace_select_change_title),
                stringResource(R.string.workspace_select_change_message),
                bodyModifier,
            )
            return
        }
        when (state) {
            ProjectGitDiffUiState.Idle -> Unit
            ProjectGitDiffUiState.Loading ->
                LoadingStateView(stringResource(R.string.workspace_loading_diff), bodyModifier)
            ProjectGitDiffUiState.Failed ->
                ErrorStateView(stringResource(R.string.workspace_diff_failed), modifier = bodyModifier)
            is ProjectGitDiffUiState.Loaded -> UnifiedDiffView(
                title = selectedPath,
                diff = state.diff,
                emptyMessage = stringResource(R.string.workspace_diff_empty),
                bottomClearance = bottomClearance,
                modifier = bodyModifier,
            )
        }
    }
}
