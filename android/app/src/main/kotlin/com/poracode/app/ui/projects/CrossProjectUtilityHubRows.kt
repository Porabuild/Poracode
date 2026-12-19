package com.poracode.app.ui.projects

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.RemoteGitPrSummary
import com.poracode.app.model.RemoteProject
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.home.HomeProjectUtility
import com.poracode.app.ui.home.utilityLabel
import com.poracode.app.ui.projects.workspace.DiffCounts
import com.poracode.app.ui.projects.workspace.GithubStatusIcon
import com.poracode.app.ui.projects.workspace.formatCompactRelativeTime
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

internal data class CrossProjectPrRow(
    val connectionId: String,
    val project: RemoteProject,
    val branch: String,
    val pr: RemoteGitPrSummary,
    val author: String? = null,
    val additions: Long = 0L,
    val deletions: Long = 0L,
    val reviewRequested: Boolean = false,
    val reviewDecision: String? = null,
    val updatedAt: String? = null,
) {
    val uniqueKey: String get() = "$connectionId:${project.id}:${pr.number}"
}

internal enum class CrossProjectPrCategory { All, Open, Draft, ReviewRequested }

internal fun filterCrossProjectPrRows(
    rows: List<CrossProjectPrRow>,
    category: CrossProjectPrCategory,
    selectedProjectId: String?,
    query: String,
): List<CrossProjectPrRow> {
    val needle = query.trim().lowercase()
    return rows.filter { row ->
        if (selectedProjectId != null && row.project.id != selectedProjectId) return@filter false
        val matchesCategory = when (category) {
            CrossProjectPrCategory.All -> true
            CrossProjectPrCategory.Open -> !row.pr.isDraft && row.pr.state.equals("OPEN", ignoreCase = true)
            CrossProjectPrCategory.Draft -> row.pr.isDraft || row.pr.state.equals("DRAFT", ignoreCase = true)
            CrossProjectPrCategory.ReviewRequested -> row.reviewRequested
        }
        if (!matchesCategory) return@filter false
        if (needle.isEmpty()) true
        else listOfNotNull(row.project.name, row.branch, row.author, row.pr.title, "#${row.pr.number}")
            .any { it.lowercase().contains(needle) }
    }
}

@Composable
internal fun CrossProjectPrListRow(
    row: CrossProjectPrRow,
    onClick: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    val relativeTime = remember(row.updatedAt) { formatCompactRelativeTime(row.updatedAt) }
    val stateLower = row.pr.state.lowercase()
    val stateIcon = when {
        stateLower == "merged" -> PoracodeIcons.Merge
        stateLower == "closed" -> PoracodeIcons.Block
        else -> PoracodeIcons.CallSplit
    }
    val stateTint = when {
        stateLower == "merged" -> colors.foreground
        stateLower == "closed" -> colors.danger
        row.pr.isDraft || stateLower == "draft" -> colors.muted
        else -> colors.success
    }
    PoracodeListRow(onClick = onClick) {
        Icon(
            stateIcon,
            contentDescription = row.pr.state,
            modifier = Modifier.size(16.dp),
            tint = stateTint,
        )
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    "#${row.pr.number} ${row.pr.title}",
                    modifier = Modifier.weight(1f),
                    style = PoracodeTextStyles.rowTitle,
                    color = colors.foreground,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                if (relativeTime != null) {
                    Text(relativeTime, style = MaterialTheme.typography.labelSmall, color = colors.muted)
                }
            }
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    listOfNotNull(row.project.name, row.author, row.branch).joinToString(" · "),
                    modifier = Modifier.weight(1f),
                    style = PoracodeTextStyles.rowDescription,
                    color = colors.muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (row.additions != 0L || row.deletions != 0L) {
                    DiffCounts(row.additions, row.deletions)
                }
                when (row.pr.checksStatus?.uppercase()) {
                    "SUCCESS" -> GithubStatusIcon("completed", "success", stringResource(R.string.github_checks))
                    "FAILURE" -> GithubStatusIcon("completed", "failure", stringResource(R.string.github_checks))
                    "PENDING" -> GithubStatusIcon("in_progress", "", stringResource(R.string.github_checks))
                }
                if (row.reviewRequested) {
                    Icon(
                        PoracodeIcons.RateReview,
                        contentDescription = stringResource(R.string.github_review_requested),
                        modifier = Modifier.size(14.dp),
                        tint = colors.foreground,
                    )
                }
            }
        }
        Icon(PoracodeIcons.KeyboardArrowRight, contentDescription = null, tint = colors.muted)
    }
}

@Composable
internal fun HubProjectList(
    projects: List<RemoteProject>,
    utility: HomeProjectUtility,
    onOpen: (RemoteProject) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    if (projects.isEmpty()) {
        EmptyStateView(
            stringResource(R.string.projects_empty_title),
            stringResource(R.string.projects_empty_message),
            modifier = modifier,
        )
        return
    }
    LazyColumn(
        modifier = modifier,
        contentPadding = PaddingValues(bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        items(projects, key = { it.id }) { project ->
            PoracodeListRow(onClick = { onOpen(project) }) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        project.name,
                        style = PoracodeTextStyles.rowTitle,
                        color = colors.foreground,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        utilityLabel(utility),
                        style = PoracodeTextStyles.rowDescription,
                        color = colors.muted,
                    )
                }
                Icon(PoracodeIcons.KeyboardArrowRight, contentDescription = null, tint = colors.muted)
            }
        }
    }
}

internal fun CrossProjectPrCategory.labelRes(): Int = when (this) {
    CrossProjectPrCategory.All -> R.string.hub_filter_all
    CrossProjectPrCategory.Open -> R.string.hub_filter_open
    CrossProjectPrCategory.Draft -> R.string.hub_filter_draft
    CrossProjectPrCategory.ReviewRequested -> R.string.github_review_requested
}
