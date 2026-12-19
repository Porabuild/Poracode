package com.poracode.app.ui.projects.workspace

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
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
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonPrimitive

/**
 * Collapsible inline commit composer + AI action bar inside the Git change list pane,
 * matching Desktop `CommitSyncPanel.tsx`. Starts collapsed when no commit message is
 * drafted and no merge conflicts exist so changed files remain immediately visible
 * above the fold on Phone; preserves draft message on failure and clears only when
 * [appliedEpoch] advances after a commit initiated here.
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
    val colors = PoracodeTheme.colors
    val app = LocalContext.current.applicationContext as? PoracodeApplication
    var message by rememberSaveable(location.path) { mutableStateOf("") }
    var userExpanded by rememberSaveable(location.path) { mutableStateOf(false) }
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
    val isExpanded = userExpanded || message.isNotBlank() || hasConflicts || aiError != null

    PoracodeCard(
        modifier = modifier,
        contentPadding = PaddingValues(0.dp),
        verticalSpacing = 0.dp,
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 44.dp)
                .clickable(role = Role.Button) { userExpanded = !isExpanded }
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                PoracodeIcons.Commit,
                contentDescription = null,
                modifier = Modifier.size(15.dp),
                tint = colors.muted,
            )
            Text(
                stringResource(R.string.git_commit_section),
                style = PoracodeTextStyles.sheetTitle,
                color = colors.foreground,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (!isExpanded && hasChanges) {
                Text(
                    stringResource(
                        R.string.workspace_change_totals,
                        status.totalInsertions,
                        status.totalDeletions,
                    ),
                    style = PoracodeTextStyles.monoMeta,
                    color = colors.muted,
                    maxLines = 1,
                )
            }
            Icon(
                if (isExpanded) PoracodeIcons.ExpandLess else PoracodeIcons.ExpandMore,
                contentDescription = null,
                modifier = Modifier.size(16.dp),
                tint = colors.muted,
            )
        }
        AnimatedVisibility(visible = isExpanded) {
            Column(Modifier.fillMaxWidth()) {
                HorizontalDivider(color = colors.hairlineSoft)
                Column(
                    modifier = Modifier.fillMaxWidth().padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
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
                            message = aiError.orEmpty()
                                .ifBlank { stringResource(R.string.workspace_ai_generate_failed) },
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
        }
    }
}
