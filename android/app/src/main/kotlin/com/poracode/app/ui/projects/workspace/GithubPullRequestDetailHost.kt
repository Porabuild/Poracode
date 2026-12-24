package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.GithubRequests
import com.poracode.app.model.PosixProjectLocation
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.model.WindowsProjectLocation
import com.poracode.app.model.WslProjectLocation
import com.poracode.app.protocol.forge.ForgeReviewOperation
import com.poracode.app.protocol.github.GithubProcedure
import com.poracode.app.session.projects.GithubExecutionResult
import com.poracode.app.session.projects.GithubOperationsController
import com.poracode.app.session.projects.GithubOperationsEntry
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

@Composable
internal fun GithubPullRequestDetail(
    entry: GithubOperationsEntry,
    target: ProjectWorkspaceTarget,
    controller: GithubOperationsController,
    number: Long,
    branch: String,
    state: String,
    source: JsonObject?,
    guideWriters: List<AgentStatusEntry>,
    enabled: Boolean,
    modifier: Modifier,
    onSelectPr: ((Long) -> Unit)? = null,
    openFile: String? = null,
    onOpenFileChange: ((String) -> Unit)? = null,
    bottomClearance: Dp = WorkspaceBottomBarClearance,
) {
    val scope = rememberCoroutineScope()
    val forgeState by controller.forgeReview.state.collectAsStateWithLifecycle()
    val forge = forgeState[target.identity]?.takeIf { it.number == number && it.source == source }
    val displayEntry = if (source == null) {
        entry
    } else {
        entry.copy(
            prDetails = forge?.documents?.get(ForgeReviewOperation.GetPrDetails),
            prFiles = forge?.documents?.get(ForgeReviewOperation.GetPrFiles),
            prDiff = forge?.documents?.get(ForgeReviewOperation.GetPrDiff),
            prReviews = forge?.documents?.get(ForgeReviewOperation.GetPrReviewComments),
            prChecks = null,
        )
    }
    val mayMutate = enabled &&
        (source == null || (forge != null && !forge.isCached && !forge.loading && !forge.mutating))
    var sheetName by rememberSaveable(target.identity, number) { mutableStateOf("") }
    var showingAskAi by rememberSaveable(target.identity, number) { mutableStateOf(false) }
    var pending by remember(target.identity, number, source) {
        mutableStateOf<Pair<ForgeReviewOperation, Map<String, JsonElement>>?>(null)
    }

    suspend fun submit(procedure: GithubProcedure, fields: Map<String, JsonElement>): Boolean {
        if (source != null) {
            if (forge == null) return false
            val targetWireName = "forge" + procedure.wireName.removePrefix("gh")
            var operation = ForgeReviewOperation.entries.firstOrNull { it.wireName == targetWireName }
                ?: return false
            var scopedFields = fields
            if (operation == ForgeReviewOperation.MergePr && forge.capabilities.boolean("expectedHeadMerge")) {
                val sha = (forge.documents[ForgeReviewOperation.GetPrDetails] as? JsonObject)?.get("pr")
                    ?.let { it as? JsonObject }?.get("headSha") ?: return false
                operation = ForgeReviewOperation.MergePrAtHead
                scopedFields = fields + ("expectedHeadSha" to sha)
            }
            if (GithubRequests.create(procedure, target.location, fields).requiresConfirmation) {
                pending = operation to scopedFields
                return true
            }
            return controller.forgeReview.mutate(target, forge, operation, scopedFields)
        }
        val request = GithubRequests.create(
            procedure,
            target.location,
            mapOf("prNumber" to JsonPrimitive(number)) + fields,
        )
        return when (controller.execute(target, request)) {
            is GithubExecutionResult.Completed,
            GithubExecutionResult.ConfirmationRequired,
            -> true
            else -> false
        }
    }

    val metadata = if (forge == null) {
        ReviewMetadataActions.None
    } else {
        ReviewMetadataActions(
            editing = reviewMetadataEditing(forge),
            enabled = mayMutate,
            candidates = { operation, fields ->
                controller.forgeReview.readCandidates(target, forge, operation, fields)
            },
            write = { operation, fields ->
                controller.forgeReview.mutate(target, forge, operation, fields)
            },
        )
    }
    val detailsPr = (displayEntry.prDetails as? JsonObject)?.child("pr")
    val detailsObj = (displayEntry.prDetails as? JsonObject)?.child("details")
    val effectiveState = detailsPr?.string("state")?.takeIf(String::isNotBlank) ?: state
    val effectiveIsInMergeQueue = if (detailsObj?.containsKey("isInMergeQueue") == true) {
        detailsObj.boolean("isInMergeQueue")
    } else {
        detailsPr?.boolean("isInMergeQueue") == true
    }
    val effectiveIsMergeQueueEnabled = if (detailsObj?.containsKey("isMergeQueueEnabled") == true) {
        detailsObj.boolean("isMergeQueueEnabled")
    } else {
        detailsPr?.boolean("isMergeQueueEnabled") == true
    }
    val effectiveHeadSha = (detailsPr?.stringOrNull("headSha") ?: detailsObj?.stringOrNull("headSha"))
        ?.takeIf { EXPECTED_SHA_REGEX.matches(it) }
    val availability = pullRequestActionAvailability(
        effectiveState,
        detailsPr?.boolean("isDraft") ?: (effectiveState == "draft"),
    )
    val mutate: (GithubProcedure, Map<String, JsonElement>) -> Unit = { procedure, fields ->
        scope.launch { submit(procedure, fields) }
    }
    val matchingWriters = remember(guideWriters, target.location) {
        guideWriters.filter { status ->
            when (val location = target.location) {
                is WslProjectLocation -> status.envKind == "wsl" && status.envDistro == location.distro
                is WindowsProjectLocation -> status.envKind == "windows" || status.envKind.isEmpty()
                is PosixProjectLocation -> status.envKind == "posix" || status.envKind.isEmpty()
            }
        }
    }

    Column(modifier.fillMaxSize()) {
        if (forge?.loading == true || forge?.mutating == true) {
            LinearProgressIndicator(Modifier.fillMaxWidth())
        }
        if (forge?.isCached == true) {
            PoracodeStatusBanner(
                message = stringResource(R.string.settings_status_offline),
                tone = PoracodeBannerTone.Info,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
            )
        }
        forge?.failure?.let {
            ProjectWorkspaceFailureCard(
                it,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
            )
        }
        GithubPullRequestDetailPane(
            entry = displayEntry,
            number = number,
            branch = branch,
            modifier = Modifier.weight(1f).fillMaxWidth(),
            forge = forge,
            canMutate = mayMutate,
            guideWriters = matchingWriters,
            mutate = { operation, fields ->
                if (forge != null) scope.launch { controller.forgeReview.mutate(target, forge, operation, fields) }
            },
            refreshGuide = { controller.forgeReview.refreshGuide(target) },
            finishReview = { sheetName = PullRequestActionSheet.Review.name },
            editComment = { fields ->
                forge != null && controller.forgeReview.mutate(target, forge, ForgeReviewOperation.EditPrComment, fields)
            },
            postLineComment = { filePath, lineNumber, body ->
                submit(
                    GithubProcedure.PostPrComment,
                    mapOf("body" to JsonPrimitive("`$filePath:$lineNumber`\n\n$body")),
                )
            },
            metadata = metadata,
            onSelectPr = onSelectPr,
            openFile = openFile,
            onOpenFileChange = onOpenFileChange,
            bottomClearance = if (number > 0) 16.dp else bottomClearance,
        )
        if (number > 0) {
            val supportsMergeQueue = source != null && forge?.capabilities?.boolean("mergeQueue") == true
            val canEnqueue = supportsMergeQueue && effectiveState == "open" && !effectiveIsInMergeQueue
            val canDequeue = supportsMergeQueue && effectiveState == "open" && effectiveIsInMergeQueue
            val enqueueAction: Pair<Int, () -> Unit> = R.string.github_merge_queue_add to {
                if (forge != null) {
                    val fields = buildMap<String, JsonElement> {
                        if (effectiveHeadSha != null) put("expectedHeadSha", JsonPrimitive(effectiveHeadSha))
                    }
                    scope.launch { controller.forgeReview.mutate(target, forge, ForgeReviewOperation.EnqueuePr, fields) }
                }
            }
            HorizontalDivider(color = PoracodeTheme.colors.hairline)
            Column(
                Modifier
                    .fillMaxWidth()
                    .padding(start = 12.dp, end = 12.dp, top = 10.dp, bottom = bottomClearance),
            ) {
                GithubActionButtons(
                    enabled = mayMutate,
                    actions = listOfNotNull(
                        if (!availability.review ||
                            (source != null && forge?.capabilities?.objectsOrValues("reviewDecisions")?.isEmpty() != false)
                        ) {
                            null
                        } else {
                            R.string.github_submit_review to { sheetName = PullRequestActionSheet.Review.name }
                        },
                        R.string.github_post_comment to { sheetName = PullRequestActionSheet.Comment.name },
                        R.string.workspace_ask_ai_button to { showingAskAi = true },
                        if (!canDequeue) {
                            null
                        } else {
                            R.string.github_merge_queue_remove to {
                                if (forge != null) {
                                    scope.launch { controller.forgeReview.mutate(target, forge, ForgeReviewOperation.DequeuePr, emptyMap()) }
                                }
                                Unit
                            }
                        },
                        if (canEnqueue && effectiveIsMergeQueueEnabled) enqueueAction else null,
                        if (!availability.merge ||
                            (source != null && forge?.capabilities?.objectsOrValues("mergeMethods")?.isEmpty() != false)
                        ) {
                            null
                        } else {
                            R.string.github_merge to { sheetName = PullRequestActionSheet.Merge.name }
                        },
                        if (canEnqueue && !effectiveIsMergeQueueEnabled) enqueueAction else null,
                        if (!availability.ready || (source != null && forge?.capabilities?.boolean("draft") != true)) {
                            null
                        } else {
                            R.string.github_ready to { mutate(GithubProcedure.MarkPrReady, emptyMap()) }
                        },
                        if (!availability.updateBranch ||
                            effectiveIsInMergeQueue ||
                            (source != null &&
                                forge?.capabilities?.boolean("updateBranch") != true &&
                                forge?.capabilities?.boolean("rebaseBranch") != true)
                        ) {
                            null
                        } else {
                            R.string.github_update_branch to {
                                mutate(
                                    GithubProcedure.UpdatePrBranch,
                                    mapOf(
                                        "rebase" to JsonPrimitive(
                                            source != null && forge?.capabilities?.boolean("updateBranch") != true,
                                        ),
                                    ),
                                )
                            }
                        },
                        if (!availability.reopen || (source != null && forge?.capabilities?.boolean("reopen") != true)) {
                            null
                        } else {
                            R.string.github_reopen to { mutate(GithubProcedure.ReopenPr, emptyMap()) }
                        },
                        if (!availability.convertToDraft || !metadata.editing.convertToDraft) {
                            null
                        } else {
                            R.string.forge_review_convert_to_draft to {
                                scope.launch { metadata.write(ForgeReviewOperation.ConvertPrToDraft, emptyMap()) }
                                Unit
                            }
                        },
                        if (!availability.close) {
                            null
                        } else {
                            R.string.github_close to { mutate(GithubProcedure.ClosePr, emptyMap()) }
                        },
                    ),
                )
            }
        }
    }
    if (sheetName.isNotEmpty()) {
        PullRequestActionSheetHost(
            sheet = PullRequestActionSheet.valueOf(sheetName),
            enabled = mayMutate,
            capabilities = if (source == null) null else forge?.capabilities,
            isMergeQueueEnabled = effectiveIsMergeQueueEnabled,
            onDismiss = { sheetName = "" },
            onSubmit = { procedure, fields -> submit(procedure, fields) },
        )
    }
    if (showingAskAi && number > 0) {
        val details = remember(displayEntry.prDetails) { displayEntry.prDetails.pullRequestDetails() }
        val files = remember(displayEntry.prFiles) { displayEntry.prFiles.pullRequestFiles() }
        val checks = remember(displayEntry.prChecks, details) {
            displayEntry.prChecks.pullRequestChecks().ifEmpty { details?.checks.orEmpty() }
        }
        val conversation = remember(displayEntry.prReviews, details) {
            displayEntry.prReviews.pullRequestConversation()
        }
        PullRequestAskAiSheet(
            prNumber = number.toInt(),
            onAsk = { question ->
                buildLocalPrAnswer(question, details, files, checks, conversation)
                    .ifBlank { null }
            },
            onDismiss = { showingAskAi = false },
        )
    }
    if (pending != null) {
        AlertDialog(
            onDismissRequest = { pending = null },
            title = { Text(stringResource(R.string.github_confirm_title)) },
            text = { Text(stringResource(R.string.github_confirm_message)) },
            confirmButton = {
                TextButton(
                    onClick = {
                        val request = pending ?: return@TextButton
                        pending = null
                        if (forge != null) {
                            scope.launch {
                                controller.forgeReview.mutate(target, forge, request.first, request.second)
                            }
                        }
                    },
                    enabled = mayMutate,
                ) { Text(stringResource(R.string.github_confirm)) }
            },
            dismissButton = {
                TextButton(onClick = { pending = null }) {
                    Text(stringResource(R.string.git_cancel))
                }
            },
        )
    }
}

private fun JsonObject.objectsOrValues(key: String) = (this[key] as? JsonArray).orEmpty()

private val EXPECTED_SHA_REGEX = Regex("^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$")
