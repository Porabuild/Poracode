package com.poracode.app.ui.richchat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.RemoteGitSummary
import com.poracode.app.model.RemoteThread
import com.poracode.app.model.RemoteThreadPullRequestLink
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.projects.workspace.safeOpenExternalUri
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * Standalone right-panel Changes card mirroring Desktop `ThreadChangesDock`:
 * defaults expanded, showing workspace diff totals (clicking opens Git when
 * available) followed by linked pull requests with queue status, stack chip,
 * open diff stats, and optional unlink button.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun RichChatChangesCard(
    thread: RemoteThread?,
    projectName: String?,
    gitSummary: RemoteGitSummary?,
    modifier: Modifier = Modifier,
    onOpenGit: (() -> Unit)? = null,
    onUnlinkPullRequest: ((RemoteThreadPullRequestLink) -> Unit)? = null,
) {
    val insertions = gitSummary?.totalInsertions ?: 0
    val deletions = gitSummary?.totalDeletions ?: 0
    val hasChanges = insertions > 0 || deletions > 0
    val linkedPullRequests = thread?.pullRequests ?: gitSummary?.pullRequests.orEmpty()
    if (!hasChanges && linkedPullRequests.isEmpty()) return

    val colors = PoracodeTheme.colors
    val uriHandler = LocalUriHandler.current
    var expanded by rememberSaveable(thread?.id) { mutableStateOf(true) }
    val primaryPr = linkedPullRequests.firstOrNull()
    val primaryQueued = primaryPr != null &&
        primaryPr.isInMergeQueue == true &&
        (primaryPr.state ?: "open").equals("open", ignoreCase = true) &&
        primaryPr.isDraft != true
    val primaryIcon = when {
        primaryQueued -> PoracodeIcons.Schedule
        primaryPr?.state.equals("merged", ignoreCase = true) -> PoracodeIcons.Merge
        primaryPr?.state.equals("closed", ignoreCase = true) -> PoracodeIcons.Block
        else -> PoracodeIcons.GitPullRequest
    }
    val primaryTint = when {
        primaryQueued -> colors.warning
        primaryPr?.state.equals("merged", ignoreCase = true) -> colors.accentSoftForeground
        primaryPr?.state.equals("closed", ignoreCase = true) -> colors.danger
        primaryPr?.isDraft == true || primaryPr?.state.equals("draft", ignoreCase = true) -> colors.muted
        else -> colors.success
    }

    RichChatInspectorDockCard(
        title = stringResource(R.string.inspector_changes),
        icon = PoracodeIcons.AccountTree,
        expanded = expanded,
        onToggle = { expanded = !expanded },
        modifier = modifier,
        bodySpacing = 0.dp,
        bodyPadding = PaddingValues(horizontal = 6.dp, vertical = 6.dp),
        collapsedSummary = if (hasChanges || primaryPr != null) {
            {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (primaryPr != null) {
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(
                                primaryIcon,
                                contentDescription = null,
                                modifier = Modifier.size(12.dp),
                                tint = primaryTint,
                            )
                            if (linkedPullRequests.size > 1) {
                                Text(
                                    "${linkedPullRequests.size}",
                                    style = PoracodeTextStyles.monoMeta,
                                    color = colors.muted,
                                    maxLines = 1,
                                )
                            }
                        }
                    }
                    if (hasChanges) {
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text("+$insertions", style = PoracodeTextStyles.monoMeta, color = colors.success, maxLines = 1)
                            Text("−$deletions", style = PoracodeTextStyles.monoMeta, color = colors.danger, maxLines = 1)
                        }
                    }
                }
            }
        } else null,
    ) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (!projectName.isNullOrBlank() || hasChanges) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(6.dp))
                        .then(
                            if (onOpenGit != null) {
                                Modifier.clickable(role = Role.Button, onClick = onOpenGit)
                            } else {
                                Modifier
                            },
                        )
                        .padding(horizontal = 6.dp, vertical = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(
                        PoracodeIcons.AccountTree,
                        contentDescription = null,
                        modifier = Modifier.size(14.dp),
                        tint = colors.muted,
                    )
                    Text(
                        projectName?.takeIf(String::isNotBlank) ?: stringResource(R.string.inspector_changes),
                        style = PoracodeTextStyles.rowDescription.copy(fontWeight = FontWeight.Medium),
                        color = colors.foreground,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    if (hasChanges) {
                        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text("+$insertions", style = PoracodeTextStyles.monoMeta, color = colors.success, maxLines = 1)
                            Text("−$deletions", style = PoracodeTextStyles.monoMeta, color = colors.danger, maxLines = 1)
                        }
                    }
                }
            }
            if (linkedPullRequests.isNotEmpty()) {
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    linkedPullRequests.forEach { link ->
                        val isQueued = link.isInMergeQueue == true &&
                            (link.state ?: "open").equals("open", ignoreCase = true) &&
                            link.isDraft != true
                        val linkIcon = when {
                            isQueued -> PoracodeIcons.Schedule
                            link.state.equals("merged", ignoreCase = true) -> PoracodeIcons.Merge
                            link.state.equals("closed", ignoreCase = true) -> PoracodeIcons.Block
                            else -> PoracodeIcons.GitPullRequest
                        }
                        val linkTint = when {
                            isQueued -> colors.warning
                            link.state.equals("merged", ignoreCase = true) -> colors.accentSoftForeground
                            link.state.equals("closed", ignoreCase = true) -> colors.danger
                            link.isDraft == true || link.state.equals("draft", ignoreCase = true) -> colors.muted
                            else -> colors.success
                        }
                        val queuePosition = link.mergeQueue?.position?.takeIf { it > 0 }
                        val stackRef = link.stack?.takeIf { it.size > 1 }
                        val showDiff = !link.state.equals("merged", ignoreCase = true) &&
                            (link.additions != null || link.deletions != null)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(6.dp))
                                .clickable(role = Role.Button) {
                                    safeOpenExternalUri(uriHandler, link.url)
                                }
                                .padding(horizontal = 6.dp, vertical = 4.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.Top,
                        ) {
                            Icon(
                                linkIcon,
                                contentDescription = if (isQueued) stringResource(R.string.github_pr_queued) else link.state,
                                modifier = Modifier.padding(top = 2.dp).size(14.dp),
                                tint = linkTint,
                            )
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    link.title?.takeIf(String::isNotBlank) ?: "#${link.number}",
                                    style = PoracodeTextStyles.rowDescription,
                                    color = colors.foreground,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                FlowRow(
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    verticalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    Text(
                                        "#${link.number}",
                                        style = PoracodeTextStyles.monoMeta,
                                        color = colors.muted,
                                        maxLines = 1,
                                    )
                                    if (isQueued) {
                                        Text(
                                            text = if (queuePosition != null) {
                                                stringResource(R.string.github_pr_queued_position, queuePosition)
                                            } else {
                                                stringResource(R.string.github_pr_queued)
                                            },
                                            style = PoracodeTextStyles.rowMeta.copy(fontWeight = FontWeight.Medium),
                                            color = colors.warning,
                                            maxLines = 1,
                                        )
                                    }
                                    if (stackRef != null) {
                                        Row(
                                            modifier = Modifier
                                                .clip(RoundedCornerShape(4.dp))
                                                .background(colors.foreground.copy(alpha = 0.04f))
                                                .border(1.dp, colors.hairlineSoft, RoundedCornerShape(4.dp))
                                                .padding(horizontal = 4.dp, vertical = 1.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(2.dp),
                                        ) {
                                            Icon(
                                                PoracodeIcons.Layers,
                                                contentDescription = null,
                                                modifier = Modifier.size(10.dp),
                                                tint = colors.muted,
                                            )
                                            Text(
                                                stringResource(R.string.github_stack_pill, stackRef.position, stackRef.size),
                                                style = PoracodeTextStyles.monoMeta,
                                                color = colors.muted,
                                                maxLines = 1,
                                            )
                                        }
                                    }
                                    if (showDiff) {
                                        Row(horizontalArrangement = Arrangement.spacedBy(3.dp)) {
                                            Text(
                                                "+${link.additions ?: 0}",
                                                style = PoracodeTextStyles.monoMeta,
                                                color = colors.success,
                                                maxLines = 1,
                                            )
                                            Text(
                                                "−${link.deletions ?: 0}",
                                                style = PoracodeTextStyles.monoMeta,
                                                color = colors.danger,
                                                maxLines = 1,
                                            )
                                        }
                                    }
                                }
                            }
                            if (onUnlinkPullRequest != null) {
                                PoracodeIconButton(
                                    icon = PoracodeIcons.LinkOff,
                                    contentDescription = stringResource(R.string.github_unlink_from_thread),
                                    tint = colors.muted,
                                    iconSize = 14.dp,
                                    onClick = { onUnlinkPullRequest(link) },
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
