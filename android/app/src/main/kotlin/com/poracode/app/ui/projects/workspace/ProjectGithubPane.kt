package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.session.projects.GithubOperationsController
import com.poracode.app.session.projects.GithubOperationsEntry
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodePaneHeader
import com.poracode.app.ui.components.PoracodeSegmentedControl
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch

@Composable
internal fun ProjectGithubStatusHeader(
    entry: GithubOperationsEntry,
    section: ProjectGithubSection,
    canRead: Boolean,
    onSelectSection: (ProjectGithubSection) -> Unit,
) {
    if (entry.isCached) {
        PoracodeStatusBanner(
            message = stringResource(R.string.settings_status_offline),
            tone = PoracodeBannerTone.Info,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
        )
    }
    if (entry.loading || entry.activeMutation != null) {
        LinearProgressIndicator(Modifier.fillMaxWidth())
    }
    if (entry.available == false) {
        PoracodeStatusBanner(
            message = stringResource(R.string.github_unavailable),
            tone = PoracodeBannerTone.Danger,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
        )
    }
    GithubOutcomeBanner(entry.lastOutcome)
    if (entry.failure != null) {
        ProjectWorkspaceFailureCard(
            entry.failure,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
        )
    }
    PoracodeSegmentedControl(
        options = ProjectGithubSection.entries.map { githubSectionLabel(it) },
        selectedIndex = section.ordinal,
        onSelect = { index ->
            if (canRead) onSelectSection(ProjectGithubSection.entries[index])
        },
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 8.dp),
    )
}

@Composable
internal fun ProjectGithubListPane(
    hostState: ProjectGithubHostState,
    entry: GithubOperationsEntry,
    controller: GithubOperationsController,
    target: ProjectWorkspaceTarget,
    canRead: Boolean,
    canOperate: Boolean,
    bottomClearance: Dp = WorkspaceBottomBarClearance,
    modifier: Modifier = Modifier,
) {
    val scope = rememberCoroutineScope()
    val gate = githubUiGate(
        canRead || entry.isCached,
        canOperate && !entry.isCached,
        entry.available,
        entry.loading,
        entry.activeMutation != null,
    )
    val rows = remember(entry.pullRequests) { entry.pullRequests.pullRequestRows() }
    val workflows = remember(entry.workflows) { entry.workflows.workflowRows() }
    val runs = remember(entry.workflowRuns) { entry.workflowRuns.runRows() }
    val source = remember(hostState.selectedPrSource) { hostState.parsedSource }

    Column(modifier.fillMaxSize()) {
        ProjectGithubStatusHeader(
            entry = entry,
            section = hostState.section,
            canRead = gate.canRead,
            onSelectSection = { hostState.section = it },
        )
        when (hostState.section) {
            ProjectGithubSection.PullRequests -> GithubPullRequestsList(
                rows = rows,
                selectedNumber = hostState.selectedPrNumber,
                loading = entry.loading,
                canRead = gate.canRead,
                canOperate = gate.canMutate && entry.activeMutation == null,
                target = target,
                controller = controller,
                onRefresh = {
                    scope.launch {
                        controller.refresh(target)
                        if (source != null && hostState.selectedPrNumber > 0L) {
                            controller.forgeReview.refresh(target)
                        }
                    }
                },
                onSelect = { row ->
                    hostState.selectPullRequest(row.number, row)
                    if (row.source == null) {
                        scope.launch { controller.selectPullRequest(target, row.number, row.branch) }
                    }
                },
                bottomClearance = bottomClearance,
                modifier = Modifier.weight(1f).fillMaxWidth(),
            )
            ProjectGithubSection.Actions -> GithubActionsList(
                workflows = workflows,
                runs = runs,
                selectedWorkflowId = hostState.selectedWorkflowId,
                selectedRunId = hostState.selectedRunId,
                loading = entry.loading,
                canRead = gate.canRead,
                onRefresh = { scope.launch { controller.refreshActions(target) } },
                onSelectWorkflow = { workflowId ->
                    hostState.selectedWorkflowId = workflowId
                    scope.launch { controller.selectWorkflow(target, workflowId) }
                },
                onSelectRun = { runId ->
                    hostState.selectedRunId = runId
                    scope.launch { controller.selectWorkflowRun(target, runId) }
                },
                pinScopeKey = "${target.identity.connectionId.value}:${target.identity.projectId}",
                bottomClearance = bottomClearance,
                modifier = Modifier.weight(1f).fillMaxWidth(),
            )
            ProjectGithubSection.Repositories -> GithubRepositoriesPane(
                entry = entry,
                target = target,
                controller = controller,
                canRead = gate.canRead,
                bottomClearance = bottomClearance,
                modifier = Modifier.weight(1f).fillMaxWidth(),
            )
        }
    }
}

@Composable
internal fun ProjectGithubDetailPane(
    hostState: ProjectGithubHostState,
    entry: GithubOperationsEntry,
    controller: GithubOperationsController,
    target: ProjectWorkspaceTarget,
    canOperate: Boolean,
    guideWriters: List<AgentStatusEntry>,
    showBackBar: Boolean = false,
    bottomClearance: Dp = WorkspaceBottomBarClearance,
    modifier: Modifier = Modifier,
) {
    val gate = githubUiGate(
        true,
        canOperate && !entry.isCached,
        entry.available,
        entry.loading,
        entry.activeMutation != null,
    )
    val source = remember(hostState.selectedPrSource) { hostState.parsedSource }
    val rows = remember(entry.pullRequests) { entry.pullRequests.pullRequestRows() }
    Column(modifier.fillMaxSize()) {
        if (showBackBar && hostState.hasCompactSelection) {
            PoracodePaneHeader(
                title = when (hostState.section) {
                    ProjectGithubSection.PullRequests ->
                        stringResource(R.string.github_pr_number, hostState.selectedPrNumber)
                    ProjectGithubSection.Actions -> stringResource(R.string.github_actions)
                    ProjectGithubSection.Repositories -> stringResource(R.string.github_repositories)
                },
                leading = {
                    PoracodeIconButton(
                        icon = PoracodeIcons.ArrowBack,
                        contentDescription = stringResource(R.string.github_back_to_list),
                        onClick = { hostState.popCompactSelection() },
                    )
                },
            )
        }
        val bodyModifier = Modifier.weight(1f).fillMaxWidth()
        when (hostState.section) {
            ProjectGithubSection.PullRequests -> GithubPullRequestDetail(
                entry = entry,
                target = target,
                controller = controller,
                number = hostState.selectedPrNumber,
                branch = hostState.selectedPrBranch,
                state = hostState.selectedPrState,
                source = source,
                guideWriters = guideWriters,
                enabled = gate.canMutate && entry.activeMutation == null,
                onSelectPr = { prNumber ->
                    val matching = rows.firstOrNull { it.number == prNumber }
                    val previousSource = hostState.selectedPrSource
                    hostState.selectPullRequest(prNumber, matching)
                    if (matching == null && previousSource.isNotEmpty()) {
                        hostState.selectedPrSource = previousSource
                    }
                },
                openFile = hostState.openPrFile,
                onOpenFileChange = { hostState.openPrFile = it },
                bottomClearance = bottomClearance,
                modifier = bodyModifier,
            )
            ProjectGithubSection.Actions -> GithubWorkflowDetail(
                entry = entry,
                target = target,
                controller = controller,
                workflowId = hostState.selectedWorkflowId,
                runId = hostState.selectedRunId,
                enabled = gate.canMutate && entry.activeMutation == null,
                bottomClearance = bottomClearance,
                modifier = bodyModifier,
            )
            ProjectGithubSection.Repositories -> EmptyStateView(
                title = stringResource(R.string.github_repositories),
                message = stringResource(R.string.github_discover_accounts),
                modifier = bodyModifier,
            )
        }
    }
}

@Composable
internal fun ProjectGithubConfirmationOverlay(
    entry: GithubOperationsEntry,
    controller: GithubOperationsController,
    target: ProjectWorkspaceTarget,
) {
    if (entry.pendingConfirmation == null) return
    val scope = rememberCoroutineScope()
    AlertDialog(
        onDismissRequest = { controller.dismissConfirmation(target.identity) },
        title = { Text(stringResource(R.string.github_confirm_title)) },
        text = { Text(stringResource(R.string.github_confirm_message)) },
        confirmButton = {
            TextButton(onClick = { scope.launch { controller.confirm(target) } }) {
                Text(stringResource(R.string.github_confirm))
            }
        },
        dismissButton = {
            TextButton(onClick = { controller.dismissConfirmation(target.identity) }) {
                Text(stringResource(R.string.git_cancel))
            }
        },
    )
}

@Composable
internal fun ProjectGithubPane(
    controller: GithubOperationsController,
    target: ProjectWorkspaceTarget,
    canRead: Boolean,
    canOperate: Boolean,
    expanded: Boolean,
    guideWriters: List<AgentStatusEntry> = emptyList(),
    lease: ProjectHostLease? = null,
    initialSection: ProjectGithubSection = ProjectGithubSection.PullRequests,
    initialPullRequestNumber: Long? = null,
    hostState: ProjectGithubHostState = rememberProjectGithubHostState(
        target.identity,
        initialSection,
        initialPullRequestNumber,
    ),
    bottomClearance: Dp = WorkspaceBottomBarClearance,
    modifier: Modifier = Modifier,
) {
    val state by controller.state.collectAsStateWithLifecycle()
    val entry = state.entries[target.identity] ?: GithubOperationsEntry()
    ProjectGithubEffects(hostState, entry, controller, target, canRead, lease)

    if (expanded) {
        Row(modifier.fillMaxSize()) {
            ProjectGithubListPane(
                hostState = hostState,
                entry = entry,
                controller = controller,
                target = target,
                canRead = canRead,
                canOperate = canOperate,
                bottomClearance = bottomClearance,
                modifier = Modifier.width(360.dp).fillMaxSize(),
            )
            VerticalDivider(color = PoracodeTheme.colors.hairline)
            ProjectGithubDetailPane(
                hostState = hostState,
                entry = entry,
                controller = controller,
                target = target,
                canOperate = canOperate,
                guideWriters = guideWriters,
                bottomClearance = bottomClearance,
                modifier = Modifier.weight(1f).fillMaxSize(),
            )
        }
    } else if (hostState.hasCompactSelection) {
        ProjectGithubDetailPane(
            hostState = hostState,
            entry = entry,
            controller = controller,
            target = target,
            canOperate = canOperate,
            guideWriters = guideWriters,
            showBackBar = true,
            bottomClearance = bottomClearance,
            modifier = modifier.fillMaxSize(),
        )
    } else {
        ProjectGithubListPane(
            hostState = hostState,
            entry = entry,
            controller = controller,
            target = target,
            canRead = canRead,
            canOperate = canOperate,
            bottomClearance = bottomClearance,
            modifier = modifier.fillMaxSize(),
        )
    }
    ProjectGithubConfirmationOverlay(entry, controller, target)
}

@Composable
private fun githubSectionLabel(section: ProjectGithubSection) = stringResource(
    when (section) {
        ProjectGithubSection.PullRequests -> R.string.github_pull_requests
        ProjectGithubSection.Actions -> R.string.github_actions
        ProjectGithubSection.Repositories -> R.string.github_repositories
    },
)
