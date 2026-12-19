package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.PoracodeApplication
import com.poracode.app.R
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.GitOperationRequest
import com.poracode.app.model.GitRequests
import com.poracode.app.model.GitStatusResult
import com.poracode.app.model.ProjectLocation
import com.poracode.app.protocol.git.GitProcedure
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTextField
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonPrimitive

/**
 * Inline commit composer + AI action bar inside the Git change list pane,
 * matching Desktop `CommitSyncPanel.tsx`. Preserves draft message on failure
 * and clears only when [appliedEpoch] advances after a commit initiated here.
 */
@Composable
internal fun GitInlineCommitCard(
    location: ProjectLocation,
    status: GitStatusResult,
    guideWriters: List<AgentStatusEntry>,
    enabled: Boolean,
    busy: Boolean,
    appliedEpoch: Int,
    onSubmitGit: (GitOperationRequest) -> Unit,
    onCommitAndPush: (String) -> Unit,
    onCommitPushAndPr: (String) -> Unit,
    onFixConflicts: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val scope = rememberCoroutineScope()
    val app = LocalContext.current.applicationContext as? PoracodeApplication
    var message by rememberSaveable(location.path) { mutableStateOf("") }
    var generating by remember { mutableStateOf(false) }
    var aiError by remember { mutableStateOf<String?>(null) }
    var awaitingCommit by remember { mutableStateOf(false) }
    var lastEpoch by remember { mutableIntStateOf(appliedEpoch) }

    LaunchedEffect(appliedEpoch) {
        if (appliedEpoch > lastEpoch) {
            if (awaitingCommit) {
                message = ""
                awaitingCommit = false
            }
            lastEpoch = appliedEpoch
        }
    }

    val hasChanges = status.staged.isNotEmpty() || status.unstaged.isNotEmpty()
    val hasConflicts = !status.conflictFiles.isNullOrEmpty()
    val effectiveBusy = busy || generating

    PoracodeCard(
        modifier = modifier,
        title = stringResource(R.string.git_commit_section),
        verticalSpacing = 8.dp,
    ) {
        PoracodeTextField(
            value = message,
            onValueChange = {
                message = it
                aiError = null
            },
            placeholder = { Text(stringResource(R.string.git_commit_message)) },
            enabled = enabled && !effectiveBusy,
            minLines = 2,
            maxLines = 4,
            modifier = Modifier.fillMaxWidth(),
        )
        if (aiError != null) {
            PoracodeStatusBanner(
                message = aiError.orEmpty().ifBlank { stringResource(R.string.workspace_ai_generate_failed) },
                tone = PoracodeBannerTone.Warning,
                onDismiss = { aiError = null },
            )
        }
        PoracodeActionButton(
            label = stringResource(R.string.git_commit),
            variant = PoracodeButtonVariant.PrimaryNeutral,
            enabled = enabled && !effectiveBusy && message.trim().isNotEmpty() && hasChanges,
            onClick = {
                awaitingCommit = true
                onSubmitGit(
                    GitRequests.create(
                        GitProcedure.Commit,
                        location,
                        mapOf("message" to JsonPrimitive(message.trim())),
                    ),
                )
            },
            modifier = Modifier.fillMaxWidth(),
        )
        GitReviewAiActionBar(
            hasConflicts = hasConflicts,
            busy = !enabled || effectiveBusy,
            onGenerateCommitMessage = {
                scope.launch {
                    val api = app?.settings?.createBoundApiClient()
                    if (api == null) {
                        aiError = ""
                        return@launch
                    }
                    generating = true
                    aiError = null
                    generateCommitMessageViaHost(api, location, guideWriters)
                        .onSuccess { generated -> message = generated }
                        .onFailure { err -> aiError = err.message ?: "" }
                    generating = false
                }
            },
            onCommitAndPush = {
                val trimmed = message.trim()
                if (trimmed.isNotEmpty()) awaitingCommit = true
                onCommitAndPush(trimmed)
            },
            onCommitPushAndPr = {
                val trimmed = message.trim()
                if (trimmed.isNotEmpty()) awaitingCommit = true
                onCommitPushAndPr(trimmed)
            },
            onFixConflictsInAgent = onFixConflicts,
        )
    }
}
