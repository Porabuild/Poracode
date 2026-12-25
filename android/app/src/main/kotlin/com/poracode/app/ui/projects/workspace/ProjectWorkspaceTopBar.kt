package com.poracode.app.ui.projects.workspace

import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeTopAppBar
import com.poracode.app.ui.theme.PoracodeIcons

/**
 * Top app bar for compact [ProjectWorkspaceScreen]: back navigation, branch/worktree entry
 * points ([showsBranchActions]), and the section-aware refresh action.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ProjectWorkspaceTopBar(
    projectName: String,
    section: ProjectWorkspaceSection,
    access: ProjectWorkspaceAccess,
    actions: ProjectWorkspaceActions,
    showsBranchActions: Boolean,
    onBack: () -> Unit,
    onShowBranches: () -> Unit,
    onShowWorktrees: () -> Unit,
    onRefresh: () -> Unit,
) {
    PoracodeTopAppBar(
        title = {
            Text(
                projectName,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        },
        navigationIcon = {
            PoracodeIconButton(
                icon = PoracodeIcons.ArrowBack,
                contentDescription = stringResource(R.string.back),
                onClick = onBack,
            )
        },
        actions = {
            if (showsBranchActions) {
                PoracodeIconButton(
                    icon = PoracodeIcons.CallSplit,
                    contentDescription = stringResource(R.string.git_view_branches),
                    onClick = onShowBranches,
                    enabled = access.canRead,
                )
                PoracodeIconButton(
                    icon = PoracodeIcons.AccountTree,
                    contentDescription = stringResource(R.string.git_view_worktrees),
                    onClick = onShowWorktrees,
                    enabled = access.canRead,
                )
            }
            PoracodeIconButton(
                icon = PoracodeIcons.Refresh,
                contentDescription = stringResource(R.string.workspace_refresh),
                onClick = onRefresh,
                enabled = when (section) {
                    ProjectWorkspaceSection.Files -> actions.canBrowse
                    ProjectWorkspaceSection.Git -> actions.canRefreshGit
                    ProjectWorkspaceSection.Github -> access.canRead
                },
            )
        },
    )
}
