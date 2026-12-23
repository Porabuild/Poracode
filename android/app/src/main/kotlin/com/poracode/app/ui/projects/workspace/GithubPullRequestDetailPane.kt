package com.poracode.app.ui.projects.workspace

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SecondaryScrollableTabRow
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.protocol.forge.ForgeReviewOperation
import com.poracode.app.session.projects.ForgeReviewEntry
import com.poracode.app.session.projects.GithubOperationsEntry
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodePaneHeader
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement

internal enum class PullRequestReviewTab { Overview, Files, Checks, Conversation, Guide }

/**
 * Structured pull-request review surface: the Android counterpart of the iOS
 * `PullRequestReviewPageView` sections, rendered with native Poracode lists and diff views.
 */
@Composable
internal fun GithubPullRequestDetailPane(
    entry: GithubOperationsEntry,
    number: Long,
    branch: String,
    modifier: Modifier = Modifier,
    forge: ForgeReviewEntry? = null,
    canMutate: Boolean = false,
    guideWriters: List<AgentStatusEntry> = emptyList(),
    mutate: (ForgeReviewOperation, Map<String, JsonElement>) -> Unit = { _, _ -> },
    refreshGuide: suspend () -> Unit = {},
    finishReview: () -> Unit = {},
    editComment: suspend (Map<String, JsonElement>) -> Boolean = { false },
    postLineComment: (suspend (path: String, line: Int, body: String) -> Boolean)? = null,
    metadata: ReviewMetadataActions = ReviewMetadataActions.None,
    onSelectPr: ((Long) -> Unit)? = null,
    openFile: String? = null,
    onOpenFileChange: ((String) -> Unit)? = null,
    bottomClearance: Dp = 16.dp,
) {
    if (number <= 0) {
        EmptyStateView(
            stringResource(R.string.github_pull_requests),
            stringResource(R.string.github_select_pr),
            modifier,
        )
        return
    }
    val details = remember(entry.prDetails) { entry.prDetails.pullRequestDetails() }
    val activeStack = remember(forge?.documents?.get(ForgeReviewOperation.GetPrStack), details?.stack) {
        forge?.documents?.get(ForgeReviewOperation.GetPrStack).pullRequestStack() ?: details?.stack
    }
    val files = remember(entry.prFiles) { entry.prFiles.pullRequestFiles() }
    val diff = remember(entry.prDiff) { entry.prDiff.pullRequestDiff() }
    val conversation = remember(entry.prReviews, details) {
        val value = entry.prReviews.pullRequestConversation()
        val inlineIds = value.threads.flatMap { it.comments }.map { it.id }.toSet()
        value.copy(
            comments = (details?.comments.orEmpty() + value.comments)
                .filterNot { it.id in inlineIds }
                .distinctBy { it.id },
        )
    }
    val checks = remember(entry.prChecks, details) {
        entry.prChecks.pullRequestChecks().ifEmpty { details?.checks.orEmpty() }
    }

    var tabName by rememberSaveable(number) { mutableStateOf(PullRequestReviewTab.Overview.name) }
    var localOpenFile by rememberSaveable(number) { mutableStateOf("") }
    val activeOpenFile = openFile ?: localOpenFile
    val setOpenFile: (String) -> Unit = { next ->
        if (onOpenFileChange != null) onOpenFileChange(next) else localOpenFile = next
    }
    var metadataSheet by rememberSaveable(number) { mutableStateOf("") }
    val openMetadataSheet: (ReviewMetadataSheet) -> Unit = { metadataSheet = it.name }
    var lineCommentTarget by remember(number, activeOpenFile) {
        mutableStateOf<Triple<String, Int, String>?>(null)
    }
    val scope = rememberCoroutineScope()
    val tabs = PullRequestReviewTab.entries.filter {
        it != PullRequestReviewTab.Guide || forge?.capabilities?.boolean("reviewGuides") == true
    }
    val tab = tabs.firstOrNull { it.name == tabName } ?: PullRequestReviewTab.Overview
    val colors = PoracodeTheme.colors

    Column(modifier.fillMaxSize()) {
        PullRequestHeader(details, number, branch)
        SecondaryScrollableTabRow(
            selectedTabIndex = tabs.indexOf(tab),
            edgePadding = 12.dp,
            containerColor = colors.surface,
            contentColor = colors.foreground,
        ) {
            tabs.forEach { candidate ->
                Tab(
                    selected = tab == candidate,
                    onClick = {
                        tabName = candidate.name
                        setOpenFile("")
                    },
                    text = { Text(stringResource(reviewTabLabel(candidate))) },
                )
            }
        }
        AnimatedContent(
            targetState = tab to activeOpenFile,
            transitionSpec = { fadeIn() togetherWith fadeOut() },
            label = "pull-request-review-section",
        ) { (section, path) ->
            when {
                section == PullRequestReviewTab.Files && path.isNotEmpty() -> Column(Modifier.fillMaxSize()) {
                    PoracodePaneHeader(
                        title = stringResource(R.string.github_files),
                        leading = {
                            PoracodeIconButton(
                                icon = PoracodeIcons.ArrowBack,
                                contentDescription = stringResource(R.string.github_back_to_files),
                                onClick = { setOpenFile("") },
                            )
                        },
                    )
                    val lineCounts = remember(path, conversation.threads) {
                        conversation.threads
                            .filter { it.path == path }
                            .mapNotNull { thread -> thread.line?.let { it.toInt() to thread.comments.size } }
                            .groupingBy { it.first }
                            .fold(0) { acc, pair -> acc + pair.second }
                    }
                    UnifiedDiffView(
                        title = path,
                        diff = remember(path, diff) { unifiedDiffChunk(path, diff) },
                        emptyMessage = stringResource(R.string.github_no_diff),
                        lineCommentCounts = lineCounts,
                        onSelectLine = if (canMutate && postLineComment != null) {
                            { line, _, text -> lineCommentTarget = Triple(path, line, text) }
                        } else {
                            null
                        },
                        bottomClearance = bottomClearance,
                        modifier = Modifier.fillMaxSize(),
                    )
                }

                section == PullRequestReviewTab.Overview -> PullRequestOverviewSection(
                    details = details,
                    modifier = Modifier.fillMaxSize(),
                    metadata = metadata,
                    openSheet = openMetadataSheet,
                    stack = activeStack,
                    supportsStacks = forge?.capabilities?.boolean("stacks") == true,
                    supportsStackActions = forge?.capabilities?.boolean("stackActions") == true,
                    canMutate = canMutate,
                    onSelectPr = onSelectPr,
                    onLinkStack = if (forge != null) {
                        { mutate(ForgeReviewOperation.LinkPrStack, emptyMap()) }
                    } else {
                        null
                    },
                    onRestack = if (forge != null) {
                        { pins ->
                            mutate(
                                ForgeReviewOperation.RestackPr,
                                mapOf("expectedLayers" to kotlinx.serialization.json.JsonArray(pins)),
                            )
                        }
                    } else {
                        null
                    },
                    onMergeStack = if (forge != null) {
                        { pins, stackNumber ->
                            val method = (forge.capabilities["mergeMethods"] as? kotlinx.serialization.json.JsonArray)
                                ?.firstOrNull()?.let { (it as? kotlinx.serialization.json.JsonPrimitive)?.content }
                                ?: "squash"
                            val fields = buildMap<String, JsonElement> {
                                put("expectedLayers", kotlinx.serialization.json.JsonArray(pins))
                                put("method", kotlinx.serialization.json.JsonPrimitive(method))
                                if (stackNumber != null) put("stackNumber", kotlinx.serialization.json.JsonPrimitive(stackNumber))
                            }
                            mutate(ForgeReviewOperation.MergePrStack, fields)
                        }
                    } else {
                        null
                    },
                    bottomClearance = bottomClearance,
                )

                section == PullRequestReviewTab.Files -> PullRequestFilesSection(
                    files = files,
                    modifier = Modifier.fillMaxSize(),
                    forge = forge,
                    canMutate = canMutate,
                    mutate = mutate,
                    onOpen = setOpenFile,
                    bottomClearance = bottomClearance,
                )

                section == PullRequestReviewTab.Checks -> PullRequestChecksSection(
                    checks = checks,
                    modifier = Modifier.fillMaxSize(),
                    bottomClearance = bottomClearance,
                )

                section == PullRequestReviewTab.Guide && forge != null -> ForgeReviewGuidePane(
                    entry = forge,
                    writers = guideWriters,
                    canMutate = canMutate,
                    mutate = mutate,
                    refresh = refreshGuide,
                    openFile = {
                        setOpenFile(it)
                        tabName = PullRequestReviewTab.Files.name
                    },
                    finish = finishReview,
                    bottomClearance = bottomClearance,
                )

                else -> PullRequestConversationSection(
                    conversation = conversation,
                    reviews = details?.reviews.orEmpty(),
                    modifier = Modifier.fillMaxSize(),
                    forge = forge,
                    canMutate = canMutate,
                    editComment = editComment,
                    requestedReviewers = details?.requestedReviewers.orEmpty(),
                    timeline = details?.timeline.orEmpty(),
                    metadata = metadata,
                    openSheet = openMetadataSheet,
                    bottomClearance = bottomClearance,
                )
            }
        }
    }
    when (metadataSheet) {
        ReviewMetadataSheet.Labels.name -> if (metadata.editing.labels) {
            LabelEditorSheet(details?.labels.orEmpty(), metadata) { metadataSheet = "" }
        }
        ReviewMetadataSheet.Reviewers.name -> if (metadata.editing.reviewRequests) {
            ReviewerEditorSheet(details?.requestedReviewers.orEmpty(), metadata) { metadataSheet = "" }
        }
    }
    val pendingLine = lineCommentTarget
    if (pendingLine != null && postLineComment != null) {
        var commentBody by rememberSaveable(pendingLine.first, pendingLine.second) { mutableStateOf("") }
        var posting by remember { mutableStateOf(false) }
        PoracodeSheet(
            onDismissRequest = { lineCommentTarget = null },
            title = stringResource(R.string.workspace_diff_comment_title, pendingLine.second),
        ) {
            Column(
                Modifier.fillMaxWidth().imePadding(),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    "${pendingLine.first}:${pendingLine.second}",
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                PoracodeTextField(
                    value = commentBody,
                    onValueChange = { commentBody = it },
                    placeholder = { Text(stringResource(R.string.github_body)) },
                    minLines = 2,
                    maxLines = 5,
                    enabled = !posting,
                    modifier = Modifier.fillMaxWidth(),
                )
                PoracodeActionButton(
                    label = stringResource(R.string.github_post_comment),
                    variant = PoracodeButtonVariant.PrimaryNeutral,
                    enabled = !posting && commentBody.trim().isNotEmpty(),
                    onClick = {
                        posting = true
                        scope.launch {
                            val ok = postLineComment(pendingLine.first, pendingLine.second, commentBody.trim())
                            posting = false
                            if (ok) lineCommentTarget = null
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }
}

private fun reviewTabLabel(tab: PullRequestReviewTab) = when (tab) {
    PullRequestReviewTab.Overview -> R.string.github_overview
    PullRequestReviewTab.Files -> R.string.github_files
    PullRequestReviewTab.Checks -> R.string.github_checks
    PullRequestReviewTab.Conversation -> R.string.github_conversation
    PullRequestReviewTab.Guide -> R.string.forge_review_guide
}
