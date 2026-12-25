package com.poracode.app.ui.home

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.repositories.ProjectRepositories
import com.poracode.app.model.repositories.RepositoryControlKind
import com.poracode.app.model.repositories.RepositorySelectionRules
import com.poracode.app.model.repositories.RepositoryWorktreeMode
import com.poracode.app.session.repositories.PreparedLaunch
import com.poracode.app.session.repositories.RepositoryComposer
import com.poracode.app.session.repositories.RepositoryComposerState
import com.poracode.app.session.repositories.RepositorySummary
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeChip
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.repositories.LocalRepositories
import com.poracode.app.ui.repositories.RepositoryPickerConfiguration
import com.poracode.app.ui.repositories.RepositoryPickerSheet
import com.poracode.app.ui.repositories.RepositoryText
import com.poracode.app.ui.repositories.rememberRepositoryScope
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeTheme

/** The repositories of the thread in the composer. A project with one repository offers none. */
internal class HomeComposerRepositories(
    private val composer: RepositoryComposer?,
    val state: RepositoryComposerState,
    val list: ProjectRepositories?,
) {
    val choices get() = composer?.choices
    val kind: RepositoryControlKind get() = RepositorySelectionRules.controlKind(list)
    val offersRepositories: Boolean get() = composer != null && kind != RepositoryControlKind.None
    val mode: RepositoryWorktreeMode get() = RepositorySelectionRules.worktreeMode(state.mode, list)

    fun setMode(mode: RepositoryWorktreeMode) {
        composer?.setMode(mode)
    }

    fun clearProblem() {
        composer?.clearProblem()
    }

    fun reset() {
        composer?.reset()
    }

    suspend fun allowsSingleWorktree(): Boolean = composer?.allowsSingleWorktree() != false

    /** Runs [launch] with the folder the thread starts in, once that folder exists. */
    suspend fun prepare(selected: HomeQuickComposeWorktree?, launch: (HomeQuickComposeWorktree?) -> Unit) {
        // Another thread's worktree has its repositories already.
        if (composer == null || selected?.path != null) return launch(selected)
        when (val prepared = composer.prepare()) {
            null -> Unit
            PreparedLaunch.AsSelected -> launch(selected)
            PreparedLaunch.MainCheckout -> launch(null)
            is PreparedLaunch.Worktree -> launch(
                HomeQuickComposeWorktree(prepared.worktree.worktreePath, prepared.worktree.branch, isNew = true),
            )
        }
    }
}

@Composable
internal fun rememberHomeComposerRepositories(
    connectionId: ClientConnectionId?,
    projectId: String?,
    projectBase: String? = null,
): HomeComposerRepositories {
    val store = LocalRepositories.current?.store
    if (store == null || projectId == null) {
        return remember { HomeComposerRepositories(null, RepositoryComposerState(), null) }
    }
    val list = rememberRepositoryScope(connectionId, projectId, worktreePath = null).list
    val composer = remember(store, connectionId, projectId) {
        RepositoryComposer(store, connectionId, projectId, ::generateWorktreeBranch)
    }
    val state by composer.state.collectAsStateWithLifecycle()
    val repositories = HomeComposerRepositories(composer, state, list)
    LaunchedEffect(composer, projectBase) { composer.choices.setProjectBase(projectBase) }
    LaunchedEffect(composer, list, repositories.mode) {
        if (repositories.kind == RepositoryControlKind.Choose && repositories.mode == RepositoryWorktreeMode.Worktree) {
            composer.choices.load(RepositorySelectionRules.launchable(list))
        }
    }
    return repositories
}

/** Under-card row of a project with several repositories: where the thread runs, and with what. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun HomeQuickComposeRepositoryRow(
    repositories: HomeComposerRepositories,
    canStart: Boolean,
    onPickMode: () -> Unit,
    onRetry: () -> Unit,
) {
    val list = repositories.list
    val choices = repositories.choices ?: return
    if (list == null || !repositories.offersRepositories) {
        RepositoryLaunchProblem(repositories, canStart, onChangeRepositories = null, onRetry)
        return
    }
    val colors = PoracodeTheme.colors
    val resources = LocalResources.current
    val chosen by choices.state.collectAsStateWithLifecycle()
    var isPicking by rememberSaveable(list.projectId) { mutableStateOf(false) }
    val summary = RepositorySummary.launch(list, chosen, repositories.mode)
    val summaryText = RepositoryText.summary(resources, summary)
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            PoracodeChip(
                label = stringResource(RepositoryText.mode(repositories.mode)),
                onClick = onPickMode,
                enabled = !repositories.state.isPreparing,
                modifier = Modifier.testTag("repositories.composer.mode"),
                leading = { ChipIcon(repositories.mode.icon) },
            )
            PoracodeChip(
                label = summaryText,
                onClick = {
                    repositories.clearProblem()
                    isPicking = true
                },
                enabled = !repositories.state.isPreparing,
                modifier = Modifier.testTag("repositories.composer"),
                contentDescription = "${stringResource(R.string.repositories_repositories)}: $summaryText",
                maxLabelWidth = 280.dp,
                maxLines = 2,
                labelColor = if (summary is RepositorySummary.NeedsBranch) colors.warning else colors.foreground,
                leading = { ChipIcon(PoracodeIcons.Inventory2) },
            )
        }
        RepositoryLaunchProblem(repositories, canStart, { isPicking = true }, onRetry)
    }
    if (isPicking) {
        RepositoryPickerSheet(
            choices = choices,
            configuration = RepositoryPickerConfiguration(
                list,
                withChanges = repositories.mode == RepositoryWorktreeMode.WorktreeWithChanges,
                branchOnly = repositories.mode == RepositoryWorktreeMode.Branch,
            ),
            confirmTitle = { stringResource(R.string.forge_review_done) },
            onConfirm = {
                repositories.clearProblem()
                isPicking = false
            },
            onDismiss = { isPicking = false },
        )
    }
}

/** Why the thread did not start. The prompt is still there. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RepositoryLaunchProblem(
    repositories: HomeComposerRepositories,
    canStart: Boolean,
    onChangeRepositories: (() -> Unit)?,
    onRetry: () -> Unit,
) {
    val problem = repositories.state.problem ?: return
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            RepositoryText.problem(LocalResources.current, problem),
            style = MaterialTheme.typography.bodySmall,
            color = PoracodeTheme.colors.danger,
        )
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            onChangeRepositories?.let {
                PoracodeActionButton(stringResource(R.string.repositories_change_repos), it)
            }
            PoracodeActionButton(stringResource(R.string.repositories_try_again), onRetry, enabled = canStart)
        }
    }
}

@Composable
private fun ChipIcon(icon: androidx.compose.ui.graphics.vector.ImageVector) =
    Icon(icon, contentDescription = null, Modifier.size(14.dp), tint = PoracodeTheme.colors.muted)

private val RepositoryWorktreeMode.icon
    get() = if (this == RepositoryWorktreeMode.Branch) PoracodeIcons.Code else PoracodeIcons.AccountTree

/** Chooses between the main folders, new worktrees and the worktree of an earlier thread. */
@Composable
internal fun HomeQuickComposeModeSheet(
    repositories: HomeComposerRepositories,
    worktrees: List<HomeQuickComposeWorktree>,
    selected: HomeQuickComposeWorktree?,
    onSelectMode: (RepositoryWorktreeMode) -> Unit,
    onSelectWorktree: (HomeQuickComposeWorktree) -> Unit,
    onDismiss: () -> Unit,
) {
    PoracodeSheet(onDismiss, title = stringResource(R.string.home_quick_compose_worktree_title)) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(PoracodeMetrics.rowGap),
        ) {
            RepositorySelectionRules.modes(repositories.list).forEach { mode ->
                HomeQuickComposeWorktreeRow(
                    option = HomeQuickComposeWorktree(path = null, branch = null),
                    title = stringResource(RepositoryText.mode(mode)),
                    detail = null,
                    selected = selected?.path == null && mode == repositories.mode,
                    icon = mode.icon,
                    onClick = { onSelectMode(mode) },
                )
            }
            worktrees.forEach { worktree ->
                HomeQuickComposeWorktreeRow(
                    option = worktree,
                    title = worktree.branch ?: stringResource(R.string.home_quick_compose_existing_worktree),
                    detail = worktree.path,
                    selected = selected?.path == worktree.path,
                    icon = PoracodeIcons.AccountTree,
                    onClick = onSelectWorktree,
                )
            }
        }
    }
}
