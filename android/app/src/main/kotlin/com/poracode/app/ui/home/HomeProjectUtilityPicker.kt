package com.poracode.app.ui.home

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.HOME_PROJECT_ID
import com.poracode.app.model.RemoteProject
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeRowText
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

internal enum class HomeProjectUtility { Terminal, Notes, PullRequests, GithubActions, Workspace }

internal val HomeProjectUtility.clearsThreadSelection: Boolean
    get() = this == HomeProjectUtility.Terminal

internal fun HomeProjectUtility.supports(project: RemoteProject): Boolean =
    this == HomeProjectUtility.Terminal || project.id != HOME_PROJECT_ID

@Composable
internal fun HomeProjectUtilityPicker(
    utility: HomeProjectUtility,
    projects: List<HomeProjectFilterOption>,
    onDismiss: () -> Unit,
    onSelect: (HomeProjectFilterOption) -> Unit,
) {
    val colors = PoracodeTheme.colors
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.projects_select_title),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(PoracodeMetrics.rowGap),
        ) {
            Text(
                text = utilityLabel(utility),
                style = PoracodeTextStyles.rowDescription,
                color = colors.muted,
                modifier = Modifier.padding(start = 4.dp, bottom = 4.dp),
            )
            if (projects.isEmpty()) {
                Text(
                    text = stringResource(R.string.projects_empty_message),
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.muted,
                    modifier = Modifier.padding(vertical = 12.dp, horizontal = 4.dp),
                )
            } else {
                projects.forEach { option ->
                    PoracodeListRow(
                        onClick = { onSelect(option) },
                        modifier = Modifier.testTag("home_utility_project_${option.project.id}"),
                    ) {
                        Icon(
                            imageVector = utilityIcon(utility),
                            contentDescription = null,
                            modifier = Modifier.size(16.dp),
                            tint = colors.muted,
                        )
                        PoracodeRowText(
                            title = option.project.name,
                            description = option.hostName,
                        )
                    }
                }
            }
            Spacer(Modifier.height(4.dp))
        }
    }
}

@Composable
internal fun utilityLabel(utility: HomeProjectUtility): String = stringResource(
    when (utility) {
        HomeProjectUtility.Terminal -> R.string.terminal_title
        HomeProjectUtility.Notes -> R.string.projects_notes
        HomeProjectUtility.PullRequests -> R.string.github_pull_requests
        HomeProjectUtility.GithubActions -> R.string.github_actions
        HomeProjectUtility.Workspace -> R.string.workspace_title
    },
)

internal fun utilityIcon(utility: HomeProjectUtility): ImageVector = when (utility) {
    HomeProjectUtility.Terminal -> PoracodeIcons.Terminal
    HomeProjectUtility.Notes -> PoracodeIcons.NoteAlt
    HomeProjectUtility.PullRequests -> PoracodeIcons.GitPullRequest
    HomeProjectUtility.GithubActions -> PoracodeIcons.PlayCircleOutline
    HomeProjectUtility.Workspace -> PoracodeIcons.AccountTree
}
