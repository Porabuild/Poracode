package com.poracode.app.ui.home

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.poracode.app.R
import com.poracode.app.model.GitSummaryTargetKey
import com.poracode.app.model.RemoteGitSummary
import com.poracode.app.model.RemoteThread
import com.poracode.app.session.HostPresentation
import com.poracode.app.session.threads.ThreadLifecycleController
import com.poracode.app.ui.GitSummaryResolver
import com.poracode.app.ui.GitSummaryText
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeProjectHostLine
import com.poracode.app.ui.repositories.rememberThreadRepositoryNames
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import java.time.Instant

private val RowPadding = PaddingValues(horizontal = 10.dp, vertical = 8.dp)

@Composable
internal fun HomeWorktreeGroup(
    group: HomeThreadListEntry.Worktree,
    collapsed: Boolean,
    onToggle: () -> Unit,
    onOpenThread: (String) -> Unit,
    lifecycleController: ThreadLifecycleController,
    canOperateThreads: Boolean,
    selectedThreadId: String? = null,
    selectedConnectionId: String? = null,
    hostOnline: Boolean = false,
    gitSummaries: Map<String, RemoteGitSummary> = emptyMap(),
    gitSummaryByTarget: Map<GitSummaryTargetKey, RemoteGitSummary> = emptyMap(),
    agentLabels: Map<String, String> = emptyMap(),
    draftKeys: Set<String> = emptySet(),
    actionCallbacks: HomeThreadActionCallbacks = HomeThreadActionCallbacks(),
) {
    val colors = PoracodeTheme.colors
    val sameHost = group.connectionId == selectedConnectionId
    val rotation by animateFloatAsState(if (collapsed) -90f else 0f, label = "worktree-chevron")
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        PoracodeListRow(
            onClick = onToggle,
            contentPadding = RowPadding,
            modifier = Modifier.heightIn(min = 54.dp),
        ) {
            Icon(
                PoracodeIcons.AccountTree,
                contentDescription = null,
                tint = colors.muted,
                modifier = Modifier.size(14.dp),
            )
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(Modifier.height(18.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        group.branch,
                        modifier = Modifier.weight(1f),
                        style = PoracodeTextStyles.rowTitle.copy(fontWeight = FontWeight.Medium),
                        color = colors.foreground.copy(alpha = 0.85f),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    HomeRelativeTime(group.updatedAt)
                    Icon(
                        PoracodeIcons.ExpandMore,
                        contentDescription = stringResource(
                            if (collapsed) R.string.home_expand_worktree
                            else R.string.home_collapse_worktree,
                        ),
                        modifier = Modifier
                            .padding(start = 6.dp)
                            .size(14.dp)
                            .rotate(rotation),
                        tint = colors.muted,
                    )
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    HomeProjectBadgeDot(group.project.name)
                    PoracodeProjectHostLine(
                        group.project.name,
                        group.hostName,
                        online = sameHost && hostOnline,
                    )
                }
            }
        }
        AnimatedVisibility(visible = !collapsed) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                group.threads.forEach { item ->
                    val childSameHost = item.connectionId.value == selectedConnectionId
                    Row(Modifier.height(IntrinsicSize.Min)) {
                        Box(
                            Modifier
                                .padding(start = 16.dp, end = 6.dp, bottom = 6.dp)
                                .width(1.dp)
                                .fillMaxHeight()
                                .background(colors.border),
                        )
                        HomeThreadRowWithActions(
                            item = item,
                            grouped = true,
                            gitSummary = if (childSameHost) {
                                GitSummaryResolver.forThread(item.thread, gitSummaries, gitSummaryByTarget)
                            } else {
                                null
                            },
                            selected = item.id == selectedThreadId,
                            agentLabel = if (childSameHost) agentLabels[item.thread.agentKind] else null,
                            online = childSameHost && hostOnline,
                            hasDraft = item.id in draftKeys,
                            lifecycleController = lifecycleController,
                            canOperateThreads = canOperateThreads && childSameHost,
                            sameHost = childSameHost,
                            actionCallbacks = actionCallbacks,
                            onClick = { onOpenThread(item.id) },
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
    }
}

/**
 * Compact thread row from the PWA sidebar: provider glyph, a single-line 12 sp
 * title with a mono relative time, and a 10 sp project/host line.
 */
@Composable
internal fun HomeThreadRow(
    item: HostPresentation.UnifiedThreadItem,
    grouped: Boolean,
    gitSummary: RemoteGitSummary?,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    agentLabel: String? = null,
    online: Boolean = false,
    hasDraft: Boolean = false,
    containerColor: Color? = null,
    onLongClick: (() -> Unit)? = null,
    onLongClickLabel: String? = null,
) {
    val colors = PoracodeTheme.colors
    val thread = item.thread
    val title = thread.title.ifBlank { stringResource(R.string.untitled_thread) }
    val description = stringResource(
        R.string.thread_content_description,
        title,
        thread.agentKind,
        thread.status,
    )
    val active = thread.isActiveStatus || thread.needsAttention
    PoracodeListRow(
        modifier = modifier
            .heightIn(min = 54.dp)
            .semantics(mergeDescendants = true) { contentDescription = description },
        onClick = onClick,
        onLongClick = onLongClick,
        onLongClickLabel = onLongClickLabel,
        selected = selected,
        containerColor = containerColor,
        contentPadding = RowPadding,
    ) {
        HomeProviderGlyph(thread, agentLabel)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(
                Modifier.heightIn(min = 18.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    title,
                    modifier = Modifier.weight(1f),
                    style = PoracodeTextStyles.rowTitle.copy(
                        textDecoration = if (thread.isDone) TextDecoration.LineThrough else TextDecoration.None,
                    ),
                    color = when {
                        thread.isDone -> colors.muted
                        active || selected -> colors.foreground
                        else -> colors.foreground.copy(alpha = 0.85f)
                    },
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (thread.presentationMode == "terminal") {
                    Icon(
                        PoracodeIcons.Terminal,
                        contentDescription = stringResource(R.string.terminal_title),
                        tint = colors.muted,
                        modifier = Modifier.size(11.dp),
                    )
                }
                if (hasDraft) {
                    Icon(
                        PoracodeIcons.Edit,
                        contentDescription = stringResource(R.string.home_thread_draft),
                        tint = colors.muted,
                        modifier = Modifier.size(11.dp),
                    )
                }
                if (thread.isStarred) {
                    Icon(
                        PoracodeIcons.Pin,
                        contentDescription = stringResource(R.string.starred),
                        tint = colors.muted,
                        modifier = Modifier.size(11.dp),
                    )
                }
                HomeRelativeTime(thread.updatedAt)
            }
            val worktreeBranch = thread.worktreeBranch?.takeIf(String::isNotBlank)
            val showStandaloneWorktreeChip = !grouped &&
                !thread.worktreePath.isNullOrBlank() &&
                worktreeBranch != null &&
                gitSummary?.hasSignal != true
            if (!grouped) {
                Row(
                    Modifier.heightIn(min = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    HomeProjectBadgeDot(item.project.name)
                    val repositoryNames = rememberThreadRepositoryNames(item.connectionId, item.thread)
                    PoracodeProjectHostLine(
                        listOfNotNull(item.project.name, repositoryNames).joinToString(" · "),
                        item.hostName,
                        modifier = Modifier.weight(1f),
                        online = online,
                    )
                    if (showStandaloneWorktreeChip && worktreeBranch != null) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(3.dp),
                        ) {
                            Icon(
                                PoracodeIcons.AccountTree,
                                contentDescription = null,
                                tint = colors.gitBranchTone,
                                modifier = Modifier.size(10.dp),
                            )
                            Text(
                                worktreeBranch,
                                style = PoracodeTextStyles.rowMeta,
                                color = colors.muted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    } else {
                        GitSummaryText.ThreadBadge(
                            summary = gitSummary,
                            showsBranch = !thread.worktreePath.isNullOrBlank(),
                            linkedPullRequests = thread.pullRequests,
                        )
                    }
                }
            } else if (gitSummary != null || !thread.pullRequests.isNullOrEmpty()) {
                Row(
                    Modifier.heightIn(min = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    GitSummaryText.ThreadBadge(
                        summary = gitSummary,
                        showsBranch = false,
                        linkedPullRequests = thread.pullRequests,
                    )
                }
            }
            if (thread.status == "error" && !thread.errorMessage.isNullOrBlank()) {
                Text(
                    thread.errorMessage,
                    style = PoracodeTextStyles.rowMeta,
                    color = colors.danger,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

private val RemoteThread.isActiveStatus: Boolean
    get() = homeThreadDisplayStatus(status, attention).let { it == "working" || it == "launching" }

private val RemoteThread.needsAttention: Boolean
    get() = homeThreadDisplayStatus(status, attention).let {
        it == "needs_approval" || it == "needs_reply" || it == "error"
    }

internal fun homeThreadDisplayStatus(status: String, attention: String): String = when {
    status == "error" || status == "inactive" || status == "launching" -> status
    status == "needs_approval" || attention == "needs_approval" -> "needs_approval"
    status == "needs_reply" || attention == "needs_reply" -> "needs_reply"
    else -> status
}

/**
 * Provider status glyph matching PWA/iOS: rounded provider badge with live
 * working spinner, attention dot, and green Done checkmark overlay.
 */
@Composable
private fun HomeProviderGlyph(thread: RemoteThread, agentLabel: String?) {
    val colors = PoracodeTheme.colors
    Box(Modifier.size(16.dp), contentAlignment = Alignment.Center) {
        if (thread.isDone) {
            Box(
                Modifier
                    .size(14.dp)
                    .background(colors.muted.copy(alpha = 0.08f), RoundedCornerShape(4.dp))
                    .border(1.dp, colors.muted.copy(alpha = 0.25f), RoundedCornerShape(4.dp)),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    providerInitial(agentLabel ?: thread.agentKind),
                    style = PoracodeTextStyles.rowMeta.copy(
                        fontSize = 6.7.sp,
                        lineHeight = 7.sp,
                        fontWeight = FontWeight.SemiBold,
                    ),
                    color = colors.muted.copy(alpha = 0.45f),
                )
            }
            Icon(
                PoracodeIcons.Check,
                contentDescription = stringResource(R.string.home_done_threads),
                tint = colors.success,
                modifier = Modifier.size(10.dp),
            )
        } else if (thread.isActiveStatus) {
            CircularProgressIndicator(
                modifier = Modifier.size(13.dp),
                strokeWidth = 1.6.dp,
                color = colors.success,
                trackColor = colors.success.copy(alpha = 0.2f),
            )
        } else {
            val tone = homeStatusColor(thread)
            Box(
                Modifier
                    .size(14.dp)
                    .background(tone.copy(alpha = 0.08f), RoundedCornerShape(4.dp))
                    .border(1.dp, tone.copy(alpha = 0.36f), RoundedCornerShape(4.dp)),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    providerInitial(agentLabel ?: thread.agentKind),
                    style = PoracodeTextStyles.rowMeta.copy(
                        fontSize = 7.sp,
                        lineHeight = 7.5.sp,
                        fontWeight = FontWeight.Bold,
                    ),
                    color = tone,
                )
            }
            if (thread.needsAttention) {
                Box(
                    Modifier
                        .align(Alignment.TopEnd)
                        .offset(x = 1.dp, y = (-1).dp)
                        .size(5.dp)
                        .background(tone, CircleShape),
                )
            }
        }
    }
}

@Composable
private fun homeStatusColor(thread: RemoteThread): Color {
    val colors = PoracodeTheme.colors
    return when (homeThreadDisplayStatus(thread.status, thread.attention)) {
        "needs_approval", "needs_reply" -> colors.warning
        "error" -> colors.danger
        "finished" -> colors.finishedTone
        "idle" -> colors.foreground
        else -> colors.muted
    }
}

internal fun providerInitial(label: String): String {
    val name = label.substringAfterLast(':').trim()
    return name.firstOrNull { it.isLetterOrDigit() }?.uppercaseChar()?.toString() ?: "•"
}

@Composable
private fun HomeRelativeTime(value: String) {
    compactRelativeTime(value)?.let {
        Text(
            it,
            style = PoracodeTextStyles.monoMeta,
            color = PoracodeTheme.colors.muted,
            maxLines = 1,
        )
    }
}

/** Same compact clock as the PWA's `formatRelativeTime`: minutes, hours, then days. */
internal fun compactRelativeTime(value: String, nowMillis: Long = System.currentTimeMillis()): String? {
    val timestamp = runCatching { Instant.parse(value).toEpochMilli() }.getOrNull() ?: return null
    val minutes = maxOf(1L, (nowMillis - timestamp) / 60_000L)
    if (minutes < 60) return "${minutes}m"
    val hours = minutes / 60
    if (hours < 24) return "${hours}h"
    return "${hours / 24}d"
}
