package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import com.poracode.app.PoracodeApplication
import com.poracode.app.R
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.GithubMutationOutcome
import com.poracode.app.model.GithubRequests
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.protocol.github.GithubProcedure
import com.poracode.app.session.projects.ForgeReviewEntry
import com.poracode.app.session.projects.GithubExecutionResult
import com.poracode.app.session.projects.GithubOperationsController
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeSegmentedControl
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeSwitch
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeIcons
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** The three review mutations that need structured input, mirroring the iOS review action sheet. */
internal enum class PullRequestActionSheet { Review, Comment, Merge }

private enum class ReviewDecision(val wireName: String, val label: Int) {
    Approve("approve", R.string.github_approve),
    RequestChanges("request-changes", R.string.github_request_changes),
    Comment("comment", R.string.github_comment_decision),
}

private enum class MergeMethod(val wireName: String, val label: Int) {
    Merge("merge", R.string.github_merge_method_merge),
    Squash("squash", R.string.github_merge_method_squash),
    Rebase("rebase", R.string.github_merge_method_rebase),
}

@Composable
internal fun PullRequestActionSheetHost(
    sheet: PullRequestActionSheet,
    enabled: Boolean,
    onDismiss: () -> Unit,
    onSubmit: suspend (GithubProcedure, Map<String, JsonElement>) -> Boolean,
    capabilities: JsonObject? = null,
    isMergeQueueEnabled: Boolean = false,
) {
    val scope = rememberCoroutineScope()
    var submitting by remember { mutableStateOf(false) }
    val decisions = remember(capabilities) {
        ReviewDecision.entries.filter {
            capabilities == null ||
                (capabilities["reviewDecisions"] as? JsonArray)?.contains(JsonPrimitive(it.wireName)) == true
        }
    }
    val methods = remember(capabilities) {
        MergeMethod.entries.filter {
            capabilities == null ||
                (capabilities["mergeMethods"] as? JsonArray)?.contains(JsonPrimitive(it.wireName)) == true
        }
    }
    val defaultDecision = decisions.firstOrNull { it == ReviewDecision.Comment }
        ?: decisions.firstOrNull()
        ?: ReviewDecision.Comment
    val defaultMethod = methods.firstOrNull() ?: MergeMethod.Merge
    var decisionName by rememberSaveable(sheet) { mutableStateOf(defaultDecision.name) }
    var methodName by rememberSaveable(sheet) { mutableStateOf(defaultMethod.name) }
    val decision = decisions.firstOrNull { it.name == decisionName } ?: defaultDecision
    val method = methods.firstOrNull { it.name == methodName } ?: defaultMethod
    var admin by rememberSaveable(sheet) { mutableStateOf(false) }
    var body by rememberSaveable(sheet) { mutableStateOf("") }
    val trimmedBody = body.trim()
    val valid = when (sheet) {
        PullRequestActionSheet.Review ->
            decision in decisions && (decision == ReviewDecision.Approve || trimmedBody.isNotEmpty())
        PullRequestActionSheet.Comment -> trimmedBody.isNotEmpty()
        PullRequestActionSheet.Merge -> method in methods
    }

    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(sheetTitle(sheet)),
        skipPartiallyExpanded = true,
    ) {
        Column(
            modifier = Modifier.fillMaxWidth().imePadding(),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            when (sheet) {
                PullRequestActionSheet.Review -> {
                    if (decisions.isNotEmpty()) {
                        PoracodeSegmentedControl(
                            options = decisions.map { stringResource(it.label) },
                            selectedIndex = decisions.indexOf(decision).coerceAtLeast(0),
                            onSelect = { index -> decisionName = decisions[index].name },
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                    BodyEditor(body) { body = it }
                }

                PullRequestActionSheet.Comment -> BodyEditor(body) { body = it }

                PullRequestActionSheet.Merge -> {
                    if (isMergeQueueEnabled && !admin) {
                        PoracodeStatusBanner(
                            message = stringResource(R.string.github_merge_queue_confirm_notice),
                            tone = PoracodeBannerTone.Info,
                        )
                    }
                    if (methods.isNotEmpty()) {
                        PoracodeSegmentedControl(
                            options = methods.map { stringResource(it.label) },
                            selectedIndex = methods.indexOf(method).coerceAtLeast(0),
                            onSelect = { index -> methodName = methods[index].name },
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                    if (capabilities == null || capabilities.boolean("adminMerge")) {
                        val adminLabel = stringResource(R.string.github_merge_admin)
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp)
                                .toggleable(admin, role = Role.Switch) { admin = it },
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(adminLabel)
                            PoracodeSwitch(admin, null, Modifier.clearAndSetSemantics {})
                        }
                    }
                }
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                PoracodeActionButton(
                    label = stringResource(R.string.git_cancel),
                    onClick = onDismiss,
                    variant = PoracodeButtonVariant.Outlined,
                    modifier = Modifier.weight(1f),
                )
                PoracodeActionButton(
                    label = stringResource(R.string.github_submit),
                    onClick = {
                        submitting = true
                        scope.launch {
                            val accepted = onSubmit(
                                procedure(sheet),
                                fields(sheet, decision, method, admin, trimmedBody),
                            )
                            submitting = false
                            if (accepted) onDismiss()
                        }
                    },
                    variant = PoracodeButtonVariant.PrimaryNeutral,
                    enabled = enabled && valid && !submitting,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
private fun BodyEditor(value: String, onValueChange: (String) -> Unit) {
    PoracodeTextField(
        value = value,
        onValueChange = onValueChange,
        label = { Text(stringResource(R.string.github_body)) },
        modifier = Modifier.fillMaxWidth().heightIn(min = 140.dp),
    )
}

private fun sheetTitle(sheet: PullRequestActionSheet) = when (sheet) {
    PullRequestActionSheet.Review -> R.string.github_submit_review
    PullRequestActionSheet.Comment -> R.string.github_post_comment
    PullRequestActionSheet.Merge -> R.string.github_merge
}

private fun procedure(sheet: PullRequestActionSheet) = when (sheet) {
    PullRequestActionSheet.Review -> GithubProcedure.SubmitPrReview
    PullRequestActionSheet.Comment -> GithubProcedure.PostPrComment
    PullRequestActionSheet.Merge -> GithubProcedure.MergePr
}

private fun fields(
    sheet: PullRequestActionSheet,
    decision: ReviewDecision,
    method: MergeMethod,
    admin: Boolean,
    body: String,
): Map<String, JsonElement> = when (sheet) {
    PullRequestActionSheet.Review -> buildMap {
        put("decision", JsonPrimitive(decision.wireName))
        if (body.isNotEmpty()) put("body", JsonPrimitive(body))
    }

    PullRequestActionSheet.Comment -> mapOf("body" to JsonPrimitive(body))

    PullRequestActionSheet.Merge -> mapOf(
        "method" to JsonPrimitive(method.wireName),
        "admin" to JsonPrimitive(admin),
    )
}

@Composable
internal fun GithubCreatePullRequest(
    target: ProjectWorkspaceTarget,
    controller: GithubOperationsController,
    enabled: Boolean,
    initialTitle: String = "",
    initialBranch: String = "",
    initialBase: String = "",
    guideWriters: List<AgentStatusEntry> = emptyList(),
    onCreated: (() -> Unit)? = null,
) {
    val scope = rememberCoroutineScope()
    val app = LocalContext.current.applicationContext as? PoracodeApplication
    var title by rememberSaveable(target.identity, initialTitle) { mutableStateOf(initialTitle) }
    var body by rememberSaveable(target.identity, initialBranch) { mutableStateOf("") }
    var branch by rememberSaveable(target.identity, initialBranch) { mutableStateOf(initialBranch) }
    var base by rememberSaveable(target.identity, initialBase) { mutableStateOf(initialBase) }
    var submitting by remember { mutableStateOf(false) }
    var generating by remember { mutableStateOf(false) }
    var generateError by remember { mutableStateOf<String?>(null) }

    Column(
        modifier = Modifier.fillMaxWidth().imePadding(),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (generateError != null) {
            PoracodeStatusBanner(
                message = generateError.orEmpty().ifBlank { stringResource(R.string.workspace_ai_generate_failed) },
                tone = PoracodeBannerTone.Warning,
                onDismiss = { generateError = null },
            )
        }
        PoracodeTextField(
            value = title,
            onValueChange = { title = it },
            label = { Text(stringResource(R.string.github_pr_title)) },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        PoracodeTextField(
            value = body,
            onValueChange = { body = it },
            label = { Text(stringResource(R.string.github_body)) },
            minLines = 2,
            maxLines = 5,
            modifier = Modifier.fillMaxWidth(),
        )
        PoracodeTextField(
            value = branch,
            onValueChange = { branch = it },
            label = { Text(stringResource(R.string.github_head_branch)) },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        PoracodeTextField(
            value = base,
            onValueChange = { base = it },
            label = { Text(stringResource(R.string.github_base_branch)) },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        PoracodeActionButton(
            label = stringResource(R.string.workspace_pr_generate_ai),
            icon = PoracodeIcons.AutoAwesome,
            variant = PoracodeButtonVariant.Outlined,
            enabled = enabled && !submitting && !generating && branch.isNotBlank() && base.isNotBlank(),
            onClick = {
                scope.launch {
                    val api = app?.settings?.createBoundApiClient()
                    if (api == null) {
                        generateError = ""
                        return@launch
                    }
                    generating = true
                    generateError = null
                    generatePrSummaryViaHost(
                        api = api,
                        location = target.location,
                        branch = branch.trim(),
                        baseBranch = base.trim(),
                        guideWriters = guideWriters,
                    ).onSuccess { (genTitle, genBody) ->
                        title = genTitle
                        if (genBody.isNotBlank()) body = genBody
                    }.onFailure { err ->
                        generateError = err.message ?: ""
                    }
                    generating = false
                }
            },
            modifier = Modifier.fillMaxWidth(),
        )
        PoracodeActionButton(
            label = stringResource(R.string.github_create_pr),
            onClick = {
                submitting = true
                scope.launch {
                    val fields = buildMap {
                        put("title", JsonPrimitive(title.trim()))
                        put("branch", JsonPrimitive(branch.trim()))
                        put("baseBranch", JsonPrimitive(base.trim()))
                        if (body.isNotBlank()) put("body", JsonPrimitive(body.trim()))
                    }
                    val result = controller.execute(
                        target,
                        GithubRequests.create(
                            GithubProcedure.CreatePr,
                            target.location,
                            fields,
                        ),
                    )
                    submitting = false
                    if (result is GithubExecutionResult.Completed &&
                        result.outcome is GithubMutationOutcome.Applied
                    ) {
                        title = ""
                        body = ""
                        branch = ""
                        base = ""
                        onCreated?.invoke()
                    }
                }
            },
            variant = PoracodeButtonVariant.PrimaryNeutral,
            enabled = enabled && !submitting && !generating &&
                title.isNotBlank() && branch.isNotBlank() && base.isNotBlank(),
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@Composable
internal fun ForgeCommentEditor(
    comment: PullRequestCommentRow,
    threadId: String?,
    forge: ForgeReviewEntry?,
    canMutate: Boolean,
    save: suspend (Map<String, JsonElement>) -> Boolean,
) {
    if (forge == null || !comment.author.equals(forge.viewerLogin, ignoreCase = true) ||
        (forge.capabilities["commentEditing"] as? JsonArray)?.contains(
            JsonPrimitive(if (threadId == null) "conversation" else "inline"),
        ) != true
    ) {
        return
    }
    var editing by rememberSaveable(forge.source, forge.number, threadId, comment.id) {
        mutableStateOf(false)
    }
    var draft by rememberSaveable(forge.source, forge.number, threadId, comment.id) {
        mutableStateOf("")
    }
    var expectedBody by rememberSaveable(forge.source, forge.number, threadId, comment.id) {
        mutableStateOf("")
    }
    var saving by remember(forge.source, forge.number, threadId, comment.id) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    if (editing) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.padding(top = 4.dp)) {
            PoracodeTextField(
                value = draft,
                onValueChange = { draft = it },
                enabled = !forge.mutating && !saving,
                label = { Text(stringResource(R.string.github_body)) },
                modifier = Modifier.fillMaxWidth(),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                PoracodeActionButton(
                    label = stringResource(R.string.remote_integrations_save),
                    onClick = {
                        saving = true
                        scope.launch {
                            try {
                                val accepted = save(
                                    buildMap {
                                        put("commentId", JsonPrimitive(comment.id))
                                        put("body", JsonPrimitive(draft))
                                        put("expectedBody", JsonPrimitive(expectedBody))
                                        if (threadId != null) put("threadId", JsonPrimitive(threadId))
                                    },
                                )
                                if (accepted) editing = false
                            } finally {
                                saving = false
                            }
                        }
                    },
                    variant = PoracodeButtonVariant.PrimaryNeutral,
                    enabled = canMutate && !saving && draft.isNotBlank(),
                )
                TextButton(
                    onClick = {
                        editing = false
                        draft = comment.body
                    },
                    enabled = !forge.mutating && !saving,
                ) { Text(stringResource(R.string.git_cancel)) }
            }
        }
    } else {
        TextButton(
            onClick = {
                draft = comment.body
                expectedBody = comment.body
                editing = true
            },
            enabled = canMutate,
        ) { Text(stringResource(R.string.forge_review_edit_comment)) }
    }
}
