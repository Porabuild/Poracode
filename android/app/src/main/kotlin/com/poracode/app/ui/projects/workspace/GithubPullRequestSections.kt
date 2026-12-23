package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.Checkbox
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.protocol.forge.ForgeReviewOperation
import com.poracode.app.session.projects.ForgeReviewEntry
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeSectionLabel
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import java.net.URI
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

internal fun isSafeExternalUri(rawUrl: String?): Boolean {
    val trimmed = rawUrl?.trim().orEmpty()
    if (trimmed.isEmpty()) return false
    val uri = runCatching { URI(trimmed) }.getOrNull() ?: return false
    val scheme = uri.scheme?.lowercase() ?: return false
    return (scheme == "https" || scheme == "http") && !uri.host.isNullOrBlank()
}

internal fun safeOpenExternalUri(uriHandler: UriHandler, rawUrl: String?): Boolean {
    val trimmed = rawUrl?.trim() ?: return false
    if (!isSafeExternalUri(trimmed)) return false
    return runCatching { uriHandler.openUri(trimmed) }.isSuccess
}

@Composable
internal fun PullRequestHeader(
    details: PullRequestDetailsRow?,
    number: Long,
    branch: String,
) {
    val colors = PoracodeTheme.colors
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            details?.title.orEmpty().ifEmpty { stringResource(R.string.github_pr_number, number) },
            style = MaterialTheme.typography.titleMedium,
            color = colors.foreground,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        if (details?.isInMergeQueue == true) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(
                    PoracodeIcons.Schedule,
                    contentDescription = stringResource(R.string.github_pr_queued),
                    modifier = Modifier.size(14.dp),
                    tint = colors.warning,
                )
                val position = details.mergeQueue?.position?.takeIf { it > 0L }
                Text(
                    if (position != null) {
                        stringResource(R.string.github_pr_queued_position, position)
                    } else {
                        stringResource(R.string.github_pr_queued)
                    },
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.warning,
                )
                details.mergeQueue?.state?.takeIf(String::isNotBlank)?.let { queueState ->
                    Text(
                        "· $queueState",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.muted,
                    )
                }
            }
        }
        Text(
            stringResource(
                R.string.github_pr_branches,
                number,
                details?.headBranch.orEmpty().ifEmpty { branch },
                details?.baseBranch.orEmpty(),
            ),
            style = MaterialTheme.typography.bodySmall,
            color = colors.muted,
        )
        if (details != null) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                details.author?.login?.takeIf(String::isNotBlank)?.let {
                    Text(it, style = MaterialTheme.typography.bodySmall, color = colors.foreground)
                }
                DiffCounts(details.additions, details.deletions)
                Text(
                    stringResource(R.string.github_changed_files, details.changedFiles),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                )
            }
        }
    }
    HorizontalDivider(color = colors.hairline)
}

@Composable
internal fun DiffCounts(additions: Long, deletions: Long) {
    val colors = PoracodeTheme.colors
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(
            stringResource(R.string.github_additions, additions),
            style = MaterialTheme.typography.bodySmall,
            color = colors.success,
        )
        Text(
            stringResource(R.string.github_deletions, deletions),
            style = MaterialTheme.typography.bodySmall,
            color = colors.danger,
        )
    }
}

@Composable
internal fun PullRequestOverviewSection(
    details: PullRequestDetailsRow?,
    modifier: Modifier,
    metadata: ReviewMetadataActions,
    openSheet: (ReviewMetadataSheet) -> Unit,
    stack: PullRequestStackRow? = null,
    supportsStacks: Boolean = false,
    supportsStackActions: Boolean = false,
    canMutate: Boolean = false,
    onSelectPr: ((Long) -> Unit)? = null,
    onLinkStack: (() -> Unit)? = null,
    onRestack: ((List<JsonObject>) -> Unit)? = null,
    onMergeStack: ((List<JsonObject>, Long?) -> Unit)? = null,
    bottomClearance: Dp = 16.dp,
) {
    if (details == null) {
        EmptyStateView(
            stringResource(R.string.github_details),
            stringResource(R.string.github_loading_details),
            modifier,
        )
        return
    }
    val colors = PoracodeTheme.colors
    var pendingRestackPins by remember(details.number, stack) { mutableStateOf<List<JsonObject>?>(null) }
    LazyColumn(
        modifier,
        contentPadding = PaddingValues(
            start = 16.dp,
            end = 16.dp,
            top = 12.dp,
            bottom = bottomClearance,
        ),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        val removal = details.mergeQueueRemoval
        if (removal != null && !details.isInMergeQueue) {
            item("merge-queue-removal") {
                val normalizedReason = removal.reason?.trim()?.lowercase()?.replace('_', '-')
                val messageRes = when (normalizedReason) {
                    "checks-failed" -> R.string.github_merge_queue_removed_checks_failed
                    "merge-conflict" -> R.string.github_merge_queue_removed_conflict
                    else -> R.string.github_merge_queue_removed
                }
                PoracodeStatusBanner(
                    message = stringResource(messageRes),
                    tone = PoracodeBannerTone.Warning,
                )
            }
        }
        if (stack != null && stack.layers.size > 1) {
            pullRequestStackItems(
                stack = stack,
                currentPrNumber = details.number,
                supportsStacks = supportsStacks,
                supportsStackActions = supportsStackActions,
                canMutate = canMutate,
                onSelectPr = onSelectPr,
                onLinkStack = onLinkStack,
                onRestack = onRestack,
                onConfirmRestack = { pendingRestackPins = it },
                onMergeStack = onMergeStack,
            )
        }
        pullRequestLabelItems(details.labels, metadata, openSheet)
        if (details.body.isNotBlank()) {
            item("description") {
                SectionHeader(stringResource(R.string.github_description))
                Text(
                    details.body.take(MAX_GITHUB_TEXT),
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.foreground,
                )
            }
        }
        if (details.commits.isNotEmpty()) {
            item("commits-header") { SectionHeader(stringResource(R.string.github_commits)) }
            items(details.commits.size, key = { details.commits[it].oid }) { index ->
                val commit = details.commits[index]
                Column(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
                    Text(
                        commit.headline,
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.foreground,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        commit.abbreviatedOid,
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = colors.muted,
                    )
                }
            }
        }
    }
    val restackConfirm = pendingRestackPins
    if (restackConfirm != null && onRestack != null) {
        RestackConfirmDialog(
            restackPins = restackConfirm,
            canMutate = canMutate,
            onDismiss = { pendingRestackPins = null },
            onConfirm = onRestack,
        )
    }
}

@Composable
internal fun PullRequestFilesSection(
    files: List<PullRequestFileRow>,
    modifier: Modifier,
    forge: ForgeReviewEntry?,
    canMutate: Boolean,
    mutate: (ForgeReviewOperation, Map<String, JsonElement>) -> Unit,
    onOpen: (String) -> Unit,
    bottomClearance: Dp = 16.dp,
) {
    if (files.isEmpty()) {
        EmptyStateView(
            stringResource(R.string.github_files),
            stringResource(R.string.github_no_files),
            modifier,
        )
        return
    }
    val colors = PoracodeTheme.colors
    LazyColumn(
        modifier = modifier,
        contentPadding = PaddingValues(
            start = 12.dp,
            end = 12.dp,
            top = 10.dp,
            bottom = bottomClearance,
        ),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        items(files.size, key = { files[it].path }) { index ->
            val file = files[index]
            PoracodeListRow(
                onClick = { onOpen(file.path) },
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
            ) {
                Text(
                    file.path,
                    Modifier.weight(1f),
                    style = MaterialTheme.typography.bodySmall,
                    fontFamily = FontFamily.Monospace,
                    color = colors.foreground,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                DiffCounts(file.additions, file.deletions)
                if (forge?.capabilities?.get("viewedFiles") is JsonPrimitive) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        Checkbox(
                            checked = forge.viewedState(file.path) == "viewed",
                            onCheckedChange = {
                                forge.fingerprint(file.path)?.let { fingerprint ->
                                    mutate(
                                        ForgeReviewOperation.SetPrFileViewed,
                                        mapOf(
                                            "path" to JsonPrimitive(file.path),
                                            "fingerprint" to if (it) JsonPrimitive(fingerprint) else JsonNull,
                                        ),
                                    )
                                }
                            },
                            enabled = canMutate && forge.fingerprint(file.path) != null,
                        )
                        Text(
                            stringResource(
                                if (forge.viewedState(file.path) == "changed") {
                                    R.string.forge_review_changed
                                } else if (forge.capabilities["viewedFiles"] == JsonPrimitive("forge")) {
                                    R.string.forge_review_viewed_source
                                } else {
                                    R.string.forge_review_viewed_host
                                },
                            ),
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.muted,
                        )
                    }
                }
            }
        }
    }
}

@Composable
internal fun PullRequestChecksSection(
    checks: List<PullRequestCheckRow>,
    modifier: Modifier,
    bottomClearance: Dp = 16.dp,
) {
    if (checks.isEmpty()) {
        EmptyStateView(
            stringResource(R.string.github_checks),
            stringResource(R.string.github_no_checks),
            modifier,
        )
        return
    }
    val colors = PoracodeTheme.colors
    val uriHandler = LocalUriHandler.current
    var linkError by remember { mutableStateOf(false) }
    LazyColumn(
        modifier = modifier,
        contentPadding = PaddingValues(
            start = 12.dp,
            end = 12.dp,
            top = 10.dp,
            bottom = bottomClearance,
        ),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (linkError) {
            item(key = "link-error") {
                PoracodeStatusBanner(
                    message = stringResource(R.string.workspace_pr_open_link_failed),
                    tone = PoracodeBannerTone.Danger,
                    onDismiss = { linkError = false },
                )
            }
        }
        items(checks.size, key = { checks[it].key }) { index ->
            val check = checks[index]
            val url = check.url?.takeIf(::isSafeExternalUri)
            PoracodeListRow(
                onClick = url?.let { targetUrl ->
                    {
                        if (!safeOpenExternalUri(uriHandler, targetUrl)) {
                            linkError = true
                        }
                    }
                },
                onClickLabel = if (url != null) stringResource(R.string.github_open_externally) else null,
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
            ) {
                val tone = githubStatusTone(check.state, check.conclusion)
                Icon(
                    statusIcon(tone),
                    contentDescription = null,
                    tint = statusTint(tone),
                    modifier = Modifier.size(18.dp),
                )
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        check.name,
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.foreground,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    check.workflowName?.let {
                        Text(
                            it,
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.muted,
                        )
                    }
                }
                Text(
                    check.conclusion.ifBlank { check.state },
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.muted,
                )
                if (url != null) {
                    Icon(
                        PoracodeIcons.NorthEast,
                        contentDescription = stringResource(R.string.github_open_externally),
                        modifier = Modifier.padding(start = 2.dp).size(16.dp),
                        tint = colors.muted,
                    )
                }
            }
        }
    }
}

@Composable
internal fun SectionHeader(title: String) {
    PoracodeSectionLabel(
        text = title,
        modifier = Modifier.padding(top = 8.dp, bottom = 4.dp),
    )
}

private fun statusIcon(tone: GithubStatusTone): ImageVector = when (tone) {
    GithubStatusTone.Success -> PoracodeIcons.CheckCircle
    GithubStatusTone.Failure -> PoracodeIcons.Error
    GithubStatusTone.Pending -> PoracodeIcons.Schedule
    GithubStatusTone.Neutral -> PoracodeIcons.RadioButtonUnchecked
}

@Composable
internal fun statusTint(tone: GithubStatusTone): Color {
    val colors = PoracodeTheme.colors
    return when (tone) {
        GithubStatusTone.Success -> colors.success
        GithubStatusTone.Failure -> colors.danger
        GithubStatusTone.Pending -> colors.warning
        GithubStatusTone.Neutral -> colors.muted
    }
}

@Composable
internal fun GithubStatusIcon(status: String, conclusion: String, description: String?) {
    val tone = githubStatusTone(status, conclusion)
    Icon(
        statusIcon(tone),
        contentDescription = description,
        tint = statusTint(tone),
        modifier = Modifier.size(18.dp),
    )
}
