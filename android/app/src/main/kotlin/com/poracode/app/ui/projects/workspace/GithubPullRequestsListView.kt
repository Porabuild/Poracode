package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.session.projects.GithubOperationsController
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeInlineSearchField
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

internal enum class PullRequestListFilter { All, Open, Queued, Draft, Merged, Closed }

internal fun filterPullRequestRows(
    rows: List<PullRequestRow>,
    filter: PullRequestListFilter,
    query: String,
): List<PullRequestRow> {
    val needle = query.trim().lowercase()
    return rows.filter { row ->
        val stateLower = row.state.lowercase()
        val matchesState = when (filter) {
            PullRequestListFilter.All -> true
            PullRequestListFilter.Open -> stateLower == "open" && !row.isDraft
            PullRequestListFilter.Queued -> row.isInMergeQueue && stateLower == "open" && !row.isDraft
            PullRequestListFilter.Draft -> row.isDraft || stateLower == "draft"
            PullRequestListFilter.Merged -> stateLower == "merged"
            PullRequestListFilter.Closed -> stateLower == "closed"
        }
        if (!matchesState) return@filter false
        if (needle.isEmpty()) true
        else listOfNotNull(row.title, row.branch, row.author, "#${row.number}")
            .any { it.lowercase().contains(needle) }
    }
}

@Composable
internal fun GithubPullRequestsList(
    rows: List<PullRequestRow>,
    selectedNumber: Long,
    loading: Boolean,
    canRead: Boolean,
    canOperate: Boolean,
    target: ProjectWorkspaceTarget,
    controller: GithubOperationsController,
    onRefresh: () -> Unit,
    onSelect: (PullRequestRow) -> Unit,
    modifier: Modifier = Modifier,
    bottomClearance: Dp = WorkspaceBottomBarClearance,
) {
    var creatingPr by rememberSaveable(target.identity) { mutableStateOf(false) }
    var searchQuery by rememberSaveable(target.identity) { mutableStateOf("") }
    var filterName by rememberSaveable(target.identity) { mutableStateOf(PullRequestListFilter.All.name) }
    val filter = PullRequestListFilter.entries.firstOrNull { it.name == filterName }
        ?: PullRequestListFilter.All
    val visibleRows = remember(rows, filter, searchQuery) {
        filterPullRequestRows(rows, filter, searchQuery)
    }
    val colors = PoracodeTheme.colors

    LazyColumn(
        modifier = modifier.fillMaxSize(),
        contentPadding = PaddingValues(
            start = 12.dp,
            end = 12.dp,
            top = 10.dp,
            bottom = bottomClearance,
        ),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        item(key = "pr-actions") {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                PoracodeActionButton(
                    label = stringResource(R.string.github_refresh),
                    onClick = onRefresh,
                    variant = PoracodeButtonVariant.Outlined,
                    enabled = canRead && !loading,
                    modifier = Modifier.weight(1f),
                )
                PoracodeActionButton(
                    label = stringResource(R.string.workspace_create_pr_open),
                    onClick = { creatingPr = true },
                    variant = PoracodeButtonVariant.Tonal,
                    enabled = canOperate,
                    modifier = Modifier.weight(1f),
                )
            }
        }
        item(key = "pr-search") {
            PoracodeInlineSearchField(
                value = searchQuery,
                onValueChange = { searchQuery = it },
                placeholder = stringResource(R.string.workspace_pr_search_placeholder),
                modifier = Modifier.fillMaxWidth(),
            )
        }
        item(key = "pr-filters") {
            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                PullRequestListFilter.entries.forEach { candidate ->
                    PoracodeTagChip(
                        text = stringResource(candidate.labelRes()),
                        selected = filter == candidate,
                        onClick = { filterName = candidate.name },
                    )
                }
            }
        }
        if (visibleRows.isEmpty()) {
            item(key = "empty") {
                Text(
                    stringResource(R.string.github_no_pull_requests),
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.muted,
                    modifier = Modifier.padding(horizontal = 4.dp, vertical = 12.dp),
                )
            }
        }
        items(visibleRows.take(MAX_GITHUB_ROWS), key = { it.number }) { row ->
            GithubPullRequestListRow(
                row = row,
                selected = selectedNumber == row.number,
                enabled = canRead,
                onSelect = { onSelect(row) },
            )
        }
    }

    if (creatingPr) {
        PoracodeSheet(
            onDismissRequest = { creatingPr = false },
            title = stringResource(R.string.github_create_pr),
            skipPartiallyExpanded = true,
        ) {
            GithubCreatePullRequest(
                target = target,
                controller = controller,
                enabled = canOperate,
                onCreated = { creatingPr = false },
            )
        }
    }
}

@Composable
private fun GithubPullRequestListRow(
    row: PullRequestRow,
    selected: Boolean,
    enabled: Boolean,
    onSelect: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    val authorInitial = row.author?.trim()?.firstOrNull()?.uppercase()
    val relativeTime = remember(row.updatedAt) { formatCompactRelativeTime(row.updatedAt) }
    val stateLower = row.state.lowercase()
    val isQueued = row.isInMergeQueue && stateLower == "open" && !row.isDraft
    val stateIcon = when {
        isQueued -> PoracodeIcons.Schedule
        stateLower == "merged" -> PoracodeIcons.Merge
        stateLower == "closed" -> PoracodeIcons.Block
        else -> PoracodeIcons.CallSplit
    }
    val stateTint = when {
        isQueued -> colors.warning
        stateLower == "merged" -> colors.foreground
        stateLower == "closed" -> colors.danger
        row.isDraft || stateLower == "draft" -> colors.muted
        else -> colors.success
    }
    PoracodeListRow(
        selected = selected,
        enabled = enabled,
        onClick = onSelect,
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
    ) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(
                    stateIcon,
                    contentDescription = if (isQueued) stringResource(R.string.github_pr_queued) else row.state,
                    modifier = Modifier.size(16.dp),
                    tint = stateTint,
                )
                Text(
                    row.title,
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.foreground,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                if (relativeTime != null) {
                    Text(
                        relativeTime,
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.muted,
                    )
                }
            }
            if (isQueued || (row.stackPosition != null && row.stackSize != null && row.stackSize > 1L)) {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (isQueued) {
                        val pos = row.mergeQueuePosition?.takeIf { it > 0L }
                        PoracodeTagChip(
                            text = if (pos != null) {
                                stringResource(R.string.github_pr_queued_position, pos)
                            } else {
                                stringResource(R.string.github_pr_queued)
                            },
                            selected = true,
                        )
                    }
                    if (row.stackPosition != null && row.stackSize != null && row.stackSize > 1L) {
                        PoracodeTagChip(
                            text = stringResource(R.string.github_stack_pill, row.stackPosition, row.stackSize),
                        )
                    }
                }
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (authorInitial != null) {
                    Box(
                        Modifier
                            .size(20.dp)
                            .clip(CircleShape)
                            .background(colors.default),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            authorInitial,
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.muted,
                        )
                    }
                }
                Text(
                    if (!row.author.isNullOrBlank()) {
                        stringResource(
                            R.string.github_pr_row_summary,
                            row.author,
                            row.number,
                            row.branch,
                            row.state,
                        )
                    } else {
                        stringResource(R.string.github_pr_summary, row.number, row.branch, row.state)
                    },
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (row.additions != 0L || row.deletions != 0L) {
                    DiffCounts(row.additions, row.deletions)
                }
                when (row.checksStatus) {
                    "SUCCESS" -> GithubStatusIcon("completed", "success", stringResource(R.string.github_checks))
                    "FAILURE" -> GithubStatusIcon("completed", "failure", stringResource(R.string.github_checks))
                    "PENDING" -> GithubStatusIcon("in_progress", "", stringResource(R.string.github_checks))
                }
                when (row.reviewDecision?.uppercase()) {
                    "APPROVED" -> Icon(
                        PoracodeIcons.CheckCircle,
                        contentDescription = stringResource(R.string.workspace_pr_approved),
                        modifier = Modifier.size(16.dp),
                        tint = colors.success,
                    )
                    "CHANGES_REQUESTED" -> Icon(
                        PoracodeIcons.WarningAmber,
                        contentDescription = stringResource(R.string.workspace_pr_changes_requested),
                        modifier = Modifier.size(16.dp),
                        tint = colors.danger,
                    )
                    else -> if (row.reviewRequested) {
                        Icon(
                            PoracodeIcons.RateReview,
                            contentDescription = stringResource(R.string.github_review_requested),
                            modifier = Modifier.size(16.dp),
                            tint = colors.foreground,
                        )
                    }
                }
            }
            PullRequestLabelChips(row.labels)
        }
    }
}

private fun PullRequestListFilter.labelRes(): Int = when (this) {
    PullRequestListFilter.All -> R.string.hub_filter_all
    PullRequestListFilter.Open -> R.string.hub_filter_open
    PullRequestListFilter.Queued -> R.string.workspace_pr_filter_queued
    PullRequestListFilter.Draft -> R.string.hub_filter_draft
    PullRequestListFilter.Merged -> R.string.workspace_pr_filter_merged
    PullRequestListFilter.Closed -> R.string.workspace_pr_filter_closed
}
