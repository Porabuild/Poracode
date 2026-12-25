package com.poracode.app.ui.richchat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.GithubRequests
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.model.RemoteGitSummary
import com.poracode.app.model.RemoteThread
import com.poracode.app.model.RemoteThreadPullRequestLink
import com.poracode.app.protocol.github.GithubProcedure
import com.poracode.app.session.projects.GithubExecutionResult
import com.poracode.app.session.projects.ProjectOperationFailure
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.projects.projectFailureMessage
import com.poracode.app.ui.projects.workspace.safeOpenExternalUri
import com.poracode.app.ui.theme.PoracodeColors
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonPrimitive

private const val COLLAPSED_PR_LIMIT = 4

internal enum class RichChatPullRequestAction {
    MarkReady,
    UpdateBranch,
    Close,
    Reopen,
}

private data class PrLinkVisuals(
    val isQueued: Boolean,
    val isMerged: Boolean,
    val icon: ImageVector,
    val tint: Color,
)

private fun prLinkVisuals(link: RemoteThreadPullRequestLink, colors: PoracodeColors): PrLinkVisuals {
    val lowerState = (link.state ?: "open").lowercase()
    val isClosed = lowerState == "closed"
    val isMerged = lowerState == "merged"
    val isDraft = !isClosed && !isMerged && (link.isDraft == true || lowerState == "draft")
    val isQueued = link.isInMergeQueue == true && lowerState == "open" && !isDraft
    val icon = when {
        isQueued -> PoracodeIcons.Schedule
        isMerged -> PoracodeIcons.Merge
        isClosed -> PoracodeIcons.Block
        else -> PoracodeIcons.GitPullRequest
    }
    val tint = when {
        isQueued -> colors.warning
        isMerged -> colors.accentSoftForeground
        isClosed -> colors.danger
        isDraft -> colors.muted
        else -> colors.success
    }
    return PrLinkVisuals(isQueued = isQueued, isMerged = isMerged, icon = icon, tint = tint)
}

internal fun availableRichChatPullRequestActions(
    link: RemoteThreadPullRequestLink,
    currentProjectId: String?,
): List<RichChatPullRequestAction> {
    if (currentProjectId == null || link.projectId != currentProjectId) return emptyList()
    val lowerState = (link.state ?: "open").lowercase()
    val isClosed = lowerState == "closed"
    val isMerged = lowerState == "merged"
    val isDraft = !isClosed && !isMerged && (link.isDraft == true || lowerState == "draft")
    val isOpen = lowerState == "open" && !isDraft
    val isQueued = link.isInMergeQueue == true && isOpen
    val isBehind = isOpen && !isQueued && link.mergeStateStatus.equals("BEHIND", ignoreCase = true)
    return buildList {
        if (isDraft) add(RichChatPullRequestAction.MarkReady)
        if (isBehind) add(RichChatPullRequestAction.UpdateBranch)
        if (isOpen || isDraft) add(RichChatPullRequestAction.Close)
        if (isClosed) add(RichChatPullRequestAction.Reopen)
    }
}

internal suspend fun executeRichChatPullRequestAction(
    projectRuntime: ProjectSessionRuntime,
    workspaceTarget: ProjectWorkspaceTarget,
    link: RemoteThreadPullRequestLink,
    action: RichChatPullRequestAction,
): ProjectOperationFailure? {
    val procedure = when (action) {
        RichChatPullRequestAction.MarkReady -> GithubProcedure.MarkPrReady
        RichChatPullRequestAction.UpdateBranch -> GithubProcedure.UpdatePrBranch
        RichChatPullRequestAction.Close -> GithubProcedure.ClosePr
        RichChatPullRequestAction.Reopen -> GithubProcedure.ReopenPr
    }
    val request = GithubRequests.create(
        procedure,
        workspaceTarget.location,
        mapOf("prNumber" to JsonPrimitive(link.number)),
    )
    return when (val result = projectRuntime.githubOperations.execute(workspaceTarget, request, confirmed = true)) {
        is GithubExecutionResult.Completed -> {
            projectRuntime.githubOperations.refreshPullRequestDetails(workspaceTarget, link.number.toLong())
            null
        }
        is GithubExecutionResult.Failed -> result.failure
        GithubExecutionResult.Stale -> ProjectOperationFailure.SessionNotReady
        GithubExecutionResult.ConfirmationRequired -> ProjectOperationFailure.InvalidResponse
    }
}

/**
 * Standalone right-panel Changes card mirroring Desktop `ThreadChangesDock`:
 * defaults expanded, showing workspace diff totals (clicking opens Git when
 * available) followed by linked pull requests with queue status, stack chip,
 * open diff stats, and lifecycle/unlink actions.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun RichChatChangesCard(
    thread: RemoteThread?,
    projectName: String?,
    gitSummary: RemoteGitSummary?,
    modifier: Modifier = Modifier,
    projectId: String? = thread?.projectId,
    onOpenGit: (() -> Unit)? = null,
    onPullRequestAction: (suspend (RemoteThreadPullRequestLink, RichChatPullRequestAction) -> ProjectOperationFailure?)? = null,
    onUnlinkPullRequest: ((RemoteThreadPullRequestLink) -> Unit)? = null,
) {
    val insertions = gitSummary?.totalInsertions ?: 0
    val deletions = gitSummary?.totalDeletions ?: 0
    val hasChanges = insertions > 0 || deletions > 0
    val linkedPullRequests = thread?.pullRequests ?: gitSummary?.pullRequests.orEmpty()
    if (!hasChanges && linkedPullRequests.isEmpty()) return

    val colors = PoracodeTheme.colors
    val uriHandler = LocalUriHandler.current
    val scope = rememberCoroutineScope()
    var expanded by rememberSaveable(thread?.id) { mutableStateOf(true) }
    var showAllPrs by rememberSaveable(thread?.id) { mutableStateOf(false) }
    var pendingPrKeys by remember(thread?.id) { mutableStateOf(emptySet<String>()) }
    var actionFailure by remember(thread?.id) { mutableStateOf<ProjectOperationFailure?>(null) }
    val showRepoLabels = linkedPullRequests.map { it.repository.trim().lowercase() }.filter { it.isNotEmpty() }.toSet().size > 1
    val primaryPr = linkedPullRequests.firstOrNull()
    val primaryVisuals = primaryPr?.let { prLinkVisuals(it, colors) }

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
                    if (primaryPr != null && primaryVisuals != null) {
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(
                                primaryVisuals.icon,
                                contentDescription = null,
                                modifier = Modifier.size(12.dp),
                                tint = primaryVisuals.tint,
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
                val hasOverflow = linkedPullRequests.size > COLLAPSED_PR_LIMIT
                val visiblePrs = if (showAllPrs || !hasOverflow) linkedPullRequests else linkedPullRequests.take(COLLAPSED_PR_LIMIT)
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    visiblePrs.forEach { link ->
                        val visuals = prLinkVisuals(link, colors)
                        val rowKey = "${link.projectId}:${link.repository}#${link.number}"
                        val isPending = rowKey in pendingPrKeys
                        val queuePosition = link.mergeQueue?.position?.takeIf { it > 0 }
                        val stackRef = link.stack?.takeIf { it.size > 1 }
                        val showDiff = !visuals.isMerged && (link.additions != null || link.deletions != null)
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
                            if (isPending) {
                                CircularProgressIndicator(
                                    modifier = Modifier.padding(top = 2.dp).size(14.dp),
                                    strokeWidth = 1.5.dp,
                                    color = colors.muted,
                                )
                            } else {
                                Icon(
                                    visuals.icon,
                                    contentDescription = if (visuals.isQueued) stringResource(R.string.github_pr_queued) else link.state,
                                    modifier = Modifier.padding(top = 2.dp).size(14.dp),
                                    tint = visuals.tint,
                                )
                            }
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
                                    if (showRepoLabels && link.repository.isNotBlank()) {
                                        Text(link.repository, style = PoracodeTextStyles.rowMeta, color = colors.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    }
                                    Text(
                                        "#${link.number}",
                                        style = PoracodeTextStyles.monoMeta,
                                        color = colors.muted,
                                        maxLines = 1,
                                    )
                                    if (visuals.isQueued) {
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
                            val prActions = if (onPullRequestAction != null) {
                                availableRichChatPullRequestActions(link, projectId)
                            } else {
                                emptyList()
                            }
                            if (prActions.isNotEmpty()) {
                                var menuOpen by remember(rowKey) { mutableStateOf(false) }
                                Box {
                                    PoracodeIconButton(
                                        icon = PoracodeIcons.MoreVert,
                                        contentDescription = stringResource(R.string.common_more_actions),
                                        tint = colors.muted,
                                        iconSize = 14.dp,
                                        enabled = !isPending,
                                        onClick = { menuOpen = true },
                                    )
                                    DropdownMenu(
                                        expanded = menuOpen,
                                        onDismissRequest = { menuOpen = false },
                                    ) {
                                        prActions.forEach { action ->
                                            val labelRes = when (action) {
                                                RichChatPullRequestAction.MarkReady -> R.string.github_ready
                                                RichChatPullRequestAction.UpdateBranch -> R.string.github_update_branch
                                                RichChatPullRequestAction.Close -> R.string.github_close
                                                RichChatPullRequestAction.Reopen -> R.string.github_reopen
                                            }
                                            val isDanger = action == RichChatPullRequestAction.Close
                                            DropdownMenuItem(
                                                text = {
                                                    Text(
                                                        stringResource(labelRes),
                                                        color = if (isDanger) colors.danger else colors.foreground,
                                                    )
                                                },
                                                onClick = {
                                                    menuOpen = false
                                                    if (rowKey in pendingPrKeys) return@DropdownMenuItem
                                                    pendingPrKeys = pendingPrKeys + rowKey
                                                    actionFailure = null
                                                    scope.launch {
                                                        try {
                                                            actionFailure = onPullRequestAction?.invoke(link, action)
                                                        } finally {
                                                            pendingPrKeys = pendingPrKeys - rowKey
                                                        }
                                                    }
                                                },
                                            )
                                        }
                                        if (onUnlinkPullRequest != null) {
                                            DropdownMenuItem(
                                                text = {
                                                    Text(
                                                        stringResource(R.string.github_unlink_from_thread),
                                                        color = colors.danger,
                                                    )
                                                },
                                                onClick = {
                                                    menuOpen = false
                                                    onUnlinkPullRequest(link)
                                                },
                                            )
                                        }
                                    }
                                }
                            } else if (onUnlinkPullRequest != null) {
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
                    if (hasOverflow) {
                        Text(
                            text = if (showAllPrs) stringResource(R.string.rich_chat_show_less) else stringResource(R.string.rich_chat_show_n_more, linkedPullRequests.size - COLLAPSED_PR_LIMIT),
                            style = PoracodeTextStyles.rowMeta.copy(fontWeight = FontWeight.Medium),
                            color = colors.muted,
                            modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable(role = Role.Button) { showAllPrs = !showAllPrs }.padding(horizontal = 6.dp, vertical = 4.dp),
                        )
                    }
                }
            }
            val failure = actionFailure
            if (failure != null) {
                Text(
                    text = projectFailureMessage(failure),
                    style = PoracodeTextStyles.rowMeta,
                    color = colors.danger,
                    modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                )
            }
        }
    }
}
