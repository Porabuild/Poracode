package com.poracode.app.ui.projects.workspace

import android.content.Context
import androidx.core.content.edit
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.session.projects.GithubOperationsController
import com.poracode.app.session.projects.GithubOperationsEntry
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeSectionLabel
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch

private const val WORKFLOW_PINS_PREFS = "poracode_pinned_workflows"

internal fun orderWorkflowsWithPins(
    workflows: List<WorkflowRow>,
    pinnedIds: Set<Long>,
): List<WorkflowRow> = workflows.sortedByDescending { it.id in pinnedIds }

@Composable
internal fun GithubActionsList(
    workflows: List<WorkflowRow>,
    runs: List<RunRow>,
    selectedWorkflowId: Long,
    selectedRunId: Long,
    loading: Boolean,
    canRead: Boolean,
    onRefresh: () -> Unit,
    onSelectWorkflow: (Long) -> Unit,
    onSelectRun: (Long) -> Unit,
    modifier: Modifier = Modifier,
    pinScopeKey: String = "default",
    bottomClearance: Dp = WorkspaceBottomBarClearance,
) {
    val colors = PoracodeTheme.colors
    val context = LocalContext.current
    val prefs = remember(context) {
        context.getSharedPreferences(WORKFLOW_PINS_PREFS, Context.MODE_PRIVATE)
    }
    var pinnedIds by remember(pinScopeKey) {
        mutableStateOf(
            prefs.getStringSet(pinScopeKey, emptySet())
                .orEmpty()
                .mapNotNull(String::toLongOrNull)
                .toSet(),
        )
    }
    val orderedWorkflows = remember(workflows, pinnedIds) {
        orderWorkflowsWithPins(workflows, pinnedIds)
    }

    fun togglePin(workflowId: Long) {
        val next = if (workflowId in pinnedIds) pinnedIds - workflowId else pinnedIds + workflowId
        pinnedIds = next
        prefs.edit { putStringSet(pinScopeKey, next.map(Long::toString).toSet()) }
    }

    LazyColumn(
        modifier = modifier.fillMaxSize(),
        contentPadding = PaddingValues(
            start = 12.dp,
            end = 12.dp,
            top = 10.dp,
            bottom = bottomClearance,
        ),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        item(key = "refresh") {
            PoracodeActionButton(
                label = stringResource(R.string.github_refresh),
                onClick = onRefresh,
                variant = PoracodeButtonVariant.Outlined,
                enabled = canRead && !loading,
                modifier = Modifier.fillMaxWidth().padding(bottom = 4.dp),
            )
        }
        if (orderedWorkflows.isNotEmpty()) {
            item(key = "header-workflows") {
                PoracodeSectionLabel(
                    text = stringResource(R.string.workspace_actions_workflows),
                    modifier = Modifier.padding(horizontal = 4.dp, vertical = 4.dp),
                )
            }
            items(orderedWorkflows.take(MAX_GITHUB_ROWS), key = { "w${it.id}" }) { workflow ->
                val pinned = workflow.id in pinnedIds
                PoracodeListRow(
                    selected = selectedWorkflowId == workflow.id,
                    enabled = canRead,
                    onClick = { onSelectWorkflow(workflow.id) },
                    contentPadding = PaddingValues(start = 12.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
                ) {
                    Text(
                        workflow.name,
                        modifier = Modifier.weight(1f),
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.foreground,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    PoracodeIconButton(
                        icon = if (pinned) PoracodeIcons.PinOff else PoracodeIcons.Pin,
                        contentDescription = stringResource(
                            if (pinned) R.string.workspace_workflow_unpin else R.string.workspace_workflow_pin,
                        ),
                        tint = if (pinned) colors.foreground else colors.muted,
                        onClick = { togglePin(workflow.id) },
                    )
                }
            }
        }
        if (runs.isNotEmpty()) {
            item(key = "header-runs") {
                PoracodeSectionLabel(
                    text = stringResource(R.string.workspace_actions_runs),
                    modifier = Modifier.padding(start = 4.dp, end = 4.dp, top = 8.dp, bottom = 4.dp),
                )
            }
            items(runs.take(MAX_GITHUB_ROWS), key = { "r${it.id}" }) { run ->
                PoracodeListRow(
                    selected = selectedRunId == run.id,
                    enabled = canRead,
                    onClick = { onSelectRun(run.id) },
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            run.title,
                            style = MaterialTheme.typography.bodyMedium,
                            color = colors.foreground,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            run.status,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                        )
                    }
                }
            }
        }
        if (orderedWorkflows.isEmpty() && runs.isEmpty() && !loading) {
            item(key = "actions-empty") {
                Text(
                    stringResource(R.string.workspace_actions_empty),
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.muted,
                    modifier = Modifier.padding(horizontal = 4.dp, vertical = 12.dp),
                )
            }
        }
    }
}

@Composable
internal fun GithubRepositoriesPane(
    entry: GithubOperationsEntry,
    target: ProjectWorkspaceTarget,
    controller: GithubOperationsController,
    canRead: Boolean,
    modifier: Modifier = Modifier,
    bottomClearance: Dp = WorkspaceBottomBarClearance,
) {
    val scope = rememberCoroutineScope()
    val colors = PoracodeTheme.colors
    val accounts = remember(entry.accounts) { entry.accounts.arrayObjects("accounts") }
    val repos = remember(entry.repos) { entry.repos.arrayObjects("repos") }
    LazyColumn(
        modifier = modifier.fillMaxSize(),
        contentPadding = PaddingValues(
            start = 12.dp,
            end = 12.dp,
            top = 10.dp,
            bottom = bottomClearance,
        ),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        item(key = "discover") {
            PoracodeActionButton(
                label = stringResource(R.string.github_discover_accounts),
                onClick = { scope.launch { controller.discoverAccounts(target) } },
                variant = PoracodeButtonVariant.Outlined,
                enabled = canRead && !entry.loading,
                modifier = Modifier.fillMaxWidth().padding(bottom = 4.dp),
            )
        }
        items(
            accounts.take(MAX_GITHUB_ROWS),
            key = { "${it.string("host")}:${it.string("login")}" },
        ) { account ->
            PoracodeListRow(
                enabled = canRead,
                onClick = { scope.launch { controller.discoverRepos(target, account) } },
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
            ) {
                Text(
                    stringResource(
                        R.string.github_account,
                        account.string("login"),
                        account.string("host"),
                    ),
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.foreground,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        items(repos.take(MAX_GITHUB_ROWS), key = { it.string("nameWithOwner") }) { repo ->
            PoracodeListRow(
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        repo.string("nameWithOwner"),
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.foreground,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    val description = repo.string("description")
                    if (description.isNotBlank()) {
                        Text(
                            description,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

@Composable
internal fun GithubActionButtons(
    enabled: Boolean,
    actions: List<Pair<Int, () -> Unit>>,
    validity: List<Boolean> = List(actions.size) { true },
) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        actions.chunked(2).forEachIndexed { rowIndex, row ->
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                row.forEachIndexed { columnIndex, (label, action) ->
                    val index = rowIndex * 2 + columnIndex
                    PoracodeActionButton(
                        label = stringResource(label),
                        onClick = action,
                        variant = PoracodeButtonVariant.Outlined,
                        enabled = enabled && validity[index],
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }
}
