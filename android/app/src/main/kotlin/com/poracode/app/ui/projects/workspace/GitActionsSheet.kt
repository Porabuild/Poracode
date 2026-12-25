package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.GitOperationRequest
import com.poracode.app.model.GitRequests
import com.poracode.app.model.GitStatusResult
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.RemoteJson
import com.poracode.app.protocol.git.GitProcedure
import com.poracode.app.session.projects.ProjectOperationFailure
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeMutationFeedback
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive

private enum class GitSheetFormKind { Quick, Commit, Branch, Remote, Worktree }

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun GitActionsSheet(
    location: ProjectLocation,
    status: GitStatusResult,
    activeWorktreePaths: List<String>,
    enabled: Boolean,
    busy: Boolean,
    failure: ProjectOperationFailure?,
    appliedEpoch: Int,
    onRequest: (GitOperationRequest) -> Unit,
    onClose: () -> Unit,
    /** False while the folder may hold repositories of its own. */
    allowsInit: Boolean = true,
    /** False for one repository of several: its checkouts belong to whole thread folders. */
    allowsWorktreeRemoval: Boolean = true,
    title: String = stringResource(R.string.git_actions),
) {
    var commitMessage by rememberSaveable { mutableStateOf("") }
    var branch by rememberSaveable { mutableStateOf("") }
    var remoteName by rememberSaveable { mutableStateOf("origin") }
    var remoteUrl by rememberSaveable { mutableStateOf("") }
    var worktreePath by rememberSaveable { mutableStateOf("") }
    var sourceBranch by rememberSaveable { mutableStateOf("") }
    var lastSubmittedKind by remember { mutableStateOf<GitSheetFormKind?>(null) }
    var lastSeenApplied by remember { mutableIntStateOf(appliedEpoch) }

    LaunchedEffect(appliedEpoch) {
        if (appliedEpoch > lastSeenApplied) {
            when (lastSubmittedKind) {
                GitSheetFormKind.Commit -> commitMessage = ""
                GitSheetFormKind.Branch -> branch = ""
                GitSheetFormKind.Remote -> remoteUrl = ""
                GitSheetFormKind.Worktree -> worktreePath = ""
                GitSheetFormKind.Quick, null -> Unit
            }
            lastSubmittedKind = null
            lastSeenApplied = appliedEpoch
            onClose()
        }
    }

    val submit: (GitSheetFormKind, GitProcedure, Map<String, JsonElement>) -> Unit =
        { kind, procedure, fields ->
            lastSubmittedKind = kind
            onRequest(GitRequests.create(procedure, location, fields))
        }
    val effectiveWorktreeBranch = branch.trim().ifBlank { status.branch }

    PoracodeSheet(
        onDismissRequest = onClose,
        title = title,
        skipPartiallyExpanded = true,
    ) {
        if (busy || failure != null) {
            PoracodeMutationFeedback(
                inFlight = busy,
                errorMessage = failure?.let { workspaceFailureText(it) },
                successMessage = null,
                inFlightMessage = stringResource(R.string.workspace_loading_git),
            )
        }
        LazyColumn(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f, fill = false)
                .imePadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item {
                GitActionGroupCard(stringResource(R.string.git_quick_actions)) {
                    GitActionButton(R.string.git_fetch, enabled) {
                        submit(GitSheetFormKind.Quick, GitProcedure.Fetch, emptyMap())
                    }
                    GitActionButton(R.string.git_pull, enabled) {
                        submit(GitSheetFormKind.Quick, GitProcedure.Pull, emptyMap())
                    }
                    GitActionButton(R.string.git_pull_rebase, enabled) {
                        submit(GitSheetFormKind.Quick, GitProcedure.PullRebase, emptyMap())
                    }
                    GitActionButton(R.string.git_push, enabled) {
                        submit(GitSheetFormKind.Quick, GitProcedure.Push, emptyMap())
                    }
                    GitActionButton(R.string.git_sync, enabled) {
                        submit(GitSheetFormKind.Quick, GitProcedure.Sync, emptyMap())
                    }
                    GitActionButton(R.string.git_sync_rebase, enabled) {
                        submit(GitSheetFormKind.Quick, GitProcedure.SyncRebase, emptyMap())
                    }
                }
            }
            item {
                GitActionGroupCard(stringResource(R.string.git_staging)) {
                    GitActionButton(R.string.git_stage_all, enabled) {
                        submit(GitSheetFormKind.Quick, GitProcedure.StageAll, emptyMap())
                    }
                    GitActionButton(R.string.git_unstage_all, enabled) {
                        submit(GitSheetFormKind.Quick, GitProcedure.UnstageAll, emptyMap())
                    }
                    GitActionButton(
                        R.string.git_revert_all,
                        enabled,
                        variant = PoracodeButtonVariant.DangerOutlined,
                    ) {
                        submit(GitSheetFormKind.Quick, GitProcedure.RevertAll, emptyMap())
                    }
                }
            }
            item {
                PoracodeCard(title = stringResource(R.string.git_commit_section)) {
                    PoracodeTextField(
                        value = commitMessage,
                        onValueChange = { commitMessage = it },
                        label = { Text(stringResource(R.string.git_commit_message)) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    PoracodeActionButton(
                        label = stringResource(R.string.git_commit),
                        onClick = {
                            submit(
                                GitSheetFormKind.Commit,
                                GitProcedure.Commit,
                                mapOf("message" to JsonPrimitive(commitMessage.trim())),
                            )
                        },
                        variant = PoracodeButtonVariant.PrimaryNeutral,
                        enabled = enabled && commitMessage.isNotBlank(),
                    )
                }
            }
            item {
                PoracodeCard(title = stringResource(R.string.git_branch_section)) {
                    PoracodeTextField(
                        value = branch,
                        onValueChange = { branch = it },
                        label = { Text(stringResource(R.string.git_branch_name)) },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        PoracodeActionButton(
                            label = stringResource(R.string.git_switch_branch),
                            onClick = {
                                submit(
                                    GitSheetFormKind.Branch,
                                    GitProcedure.SwitchBranch,
                                    mapOf("branch" to JsonPrimitive(branch.trim())),
                                )
                            },
                            variant = PoracodeButtonVariant.Tonal,
                            enabled = enabled && branch.isNotBlank(),
                        )
                        PoracodeActionButton(
                            label = stringResource(R.string.git_create_branch),
                            onClick = {
                                submit(
                                    GitSheetFormKind.Branch,
                                    GitProcedure.SwitchBranch,
                                    mapOf(
                                        "branch" to JsonPrimitive(branch.trim()),
                                        "createNew" to JsonPrimitive(true),
                                    ),
                                )
                            },
                            variant = PoracodeButtonVariant.Outlined,
                            enabled = enabled && branch.isNotBlank(),
                        )
                        PoracodeActionButton(
                            label = stringResource(R.string.git_delete_branch),
                            onClick = {
                                submit(
                                    GitSheetFormKind.Branch,
                                    GitProcedure.DeleteBranch,
                                    mapOf("branch" to JsonPrimitive(branch.trim())),
                                )
                            },
                            variant = PoracodeButtonVariant.DangerOutlined,
                            enabled = enabled && branch.isNotBlank(),
                        )
                    }
                }
            }
            item {
                PoracodeCard(title = stringResource(R.string.git_remote_section)) {
                    PoracodeTextField(
                        value = remoteName,
                        onValueChange = { remoteName = it },
                        label = { Text(stringResource(R.string.git_remote_name)) },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    PoracodeTextField(
                        value = remoteUrl,
                        onValueChange = { remoteUrl = it },
                        label = { Text(stringResource(R.string.git_remote_url)) },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    PoracodeActionButton(
                        label = stringResource(R.string.git_add_remote),
                        onClick = {
                            submit(
                                GitSheetFormKind.Remote,
                                GitProcedure.AddRemote,
                                mapOf(
                                    "remote" to JsonPrimitive(remoteName.trim()),
                                    "url" to JsonPrimitive(remoteUrl.trim()),
                                ),
                            )
                        },
                        variant = PoracodeButtonVariant.Tonal,
                        enabled = enabled && remoteName.isNotBlank() && remoteUrl.isNotBlank(),
                    )
                }
            }
            item {
                PoracodeCard(title = stringResource(R.string.git_worktree_section)) {
                    PoracodeTextField(
                        value = worktreePath,
                        onValueChange = { worktreePath = it },
                        label = { Text(stringResource(R.string.git_worktree_path)) },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    PoracodeTextField(
                        value = sourceBranch,
                        onValueChange = { sourceBranch = it },
                        label = { Text(stringResource(R.string.git_source_branch)) },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        GitActionButton(R.string.git_add_worktree, enabled && worktreePath.isNotBlank()) {
                            submit(
                                GitSheetFormKind.Worktree,
                                GitProcedure.AddWorktree,
                                buildMap {
                                    put("path", JsonPrimitive(worktreePath.trim()))
                                    if (branch.isNotBlank()) put("branch", JsonPrimitive(branch.trim()))
                                },
                            )
                        }
                        if (allowsWorktreeRemoval) {
                            GitActionButton(
                                R.string.git_remove_worktree,
                                enabled && worktreePath.isNotBlank(),
                                variant = PoracodeButtonVariant.DangerOutlined,
                            ) {
                                submit(
                                    GitSheetFormKind.Worktree,
                                    GitProcedure.RemoveWorktree,
                                    mapOf("path" to JsonPrimitive(worktreePath.trim())),
                                )
                            }
                            GitActionButton(R.string.git_prune_worktrees, enabled) {
                                submit(
                                    GitSheetFormKind.Worktree,
                                    GitProcedure.PruneWorktrees,
                                    mapOf(
                                        "activeWorktreePaths" to JsonArray(
                                            activeWorktreePaths.map(::JsonPrimitive),
                                        ),
                                    ),
                                )
                            }
                        }
                    }
                    if (sourceBranch.isNotBlank()) {
                        if (effectiveWorktreeBranch.isNotBlank()) {
                            Text(
                                stringResource(
                                    R.string.workspace_git_merge_source_hint,
                                    effectiveWorktreeBranch,
                                ),
                                style = MaterialTheme.typography.bodySmall,
                                color = PoracodeTheme.colors.muted,
                            )
                        }
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            PoracodeActionButton(
                                label = stringResource(R.string.git_pull_from_source),
                                onClick = {
                                    submit(
                                        GitSheetFormKind.Worktree,
                                        GitProcedure.PullFromSource,
                                        mapOf("sourceBranch" to JsonPrimitive(sourceBranch.trim())),
                                    )
                                },
                                variant = PoracodeButtonVariant.Tonal,
                                enabled = enabled,
                            )
                            PoracodeActionButton(
                                label = stringResource(R.string.git_merge_to_source),
                                onClick = {
                                    submit(
                                        GitSheetFormKind.Worktree,
                                        GitProcedure.MergeToSource,
                                        mapOf(
                                            "worktreeLocation" to RemoteJson.encodeToJsonElement(
                                                ProjectLocation.serializer(),
                                                location,
                                            ),
                                            "worktreeBranch" to JsonPrimitive(effectiveWorktreeBranch),
                                            "sourceBranch" to JsonPrimitive(sourceBranch.trim()),
                                        ),
                                    )
                                },
                                variant = PoracodeButtonVariant.Outlined,
                                enabled = enabled && effectiveWorktreeBranch.isNotBlank(),
                            )
                        }
                    }
                    if (status.mergeInProgress == true) {
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            GitActionButton(
                                R.string.git_abort_merge,
                                enabled,
                                variant = PoracodeButtonVariant.DangerOutlined,
                            ) {
                                submit(GitSheetFormKind.Quick, GitProcedure.AbortMerge, emptyMap())
                            }
                            GitActionButton(R.string.git_finish_merge, enabled) {
                                submit(GitSheetFormKind.Quick, GitProcedure.FinishMerge, emptyMap())
                            }
                        }
                    }
                }
            }
            if (!status.isRepo && allowsInit) {
                item {
                    PoracodeActionButton(
                        label = stringResource(R.string.git_init),
                        onClick = { submit(GitSheetFormKind.Quick, GitProcedure.Init, emptyMap()) },
                        variant = PoracodeButtonVariant.PrimaryNeutral,
                        enabled = enabled,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }
        PoracodeActionButton(
            label = stringResource(R.string.git_actions_close),
            onClick = onClose,
            variant = PoracodeButtonVariant.Outlined,
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun GitActionGroupCard(title: String, content: @Composable () -> Unit) {
    PoracodeCard(title = title) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            content()
        }
    }
}

@Composable
private fun GitActionButton(
    label: Int,
    enabled: Boolean,
    variant: PoracodeButtonVariant = PoracodeButtonVariant.Outlined,
    onClick: () -> Unit,
) {
    PoracodeActionButton(
        label = stringResource(label),
        onClick = onClick,
        variant = variant,
        enabled = enabled,
        modifier = Modifier.testTag(
            if (label == R.string.git_stage_all) "git_stage_all" else "git_action",
        ),
    )
}
