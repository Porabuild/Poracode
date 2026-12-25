package com.poracode.app.ui.repositories

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.chat.RichCheckpoint
import com.poracode.app.chat.RichCheckpointChangedFile
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.repositories.AddRepositoryRequest
import com.poracode.app.model.repositories.ProjectRepository
import com.poracode.app.model.repositories.RepositoryChangedFiles
import com.poracode.app.model.repositories.RepositoryRewind
import com.poracode.app.model.repositories.RepositorySelectionRules
import com.poracode.app.model.repositories.ScopedRepository
import com.poracode.app.session.repositories.RepositoryAddition
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch

/** Adds repositories to a running thread. The ones it has stay. */
@Composable
internal fun ThreadRepositoriesSheet(
    access: RepositoriesAccess,
    connectionId: ClientConnectionId,
    projectId: String,
    worktreePath: String,
    onDismiss: () -> Unit,
) {
    val store = access.store
    val addition = remember(store, connectionId, projectId, worktreePath) { RepositoryAddition(store, connectionId) }
    val additionState by addition.state.collectAsStateWithLifecycle()
    val state by store.state.collectAsStateWithLifecycle()
    val lease by store.hostLease.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    LaunchedEffect(store, lease?.key, state.changeCount) { store.loadScope(projectId, worktreePath) }
    val entry = state.entry(connectionId, projectId)
    val checkouts = state.worktree(connectionId, projectId, worktreePath)
    val list = entry?.value
    val current = checkouts?.value
    val resources = LocalResources.current
    if (list != null && current != null) {
        RepositoryPickerSheet(
            choices = addition.choices,
            configuration = RepositoryPickerConfiguration(list, inUse = current, preselects = false),
            isBusy = additionState.isAdding,
            message = additionState.problem?.let { RepositoryText.problem(resources, it) },
            confirmTitle = { selected ->
                if (selected.isEmpty()) {
                    stringResource(R.string.repositories_choose_repositories)
                } else {
                    stringResource(
                        R.string.repositories_add_names,
                        RepositorySelectionRules.namesLabel(selected.map { it.name }),
                    )
                }
            },
            onConfirm = { scope.launch { if (addition.add(list, worktreePath, current)) onDismiss() } },
            onDismiss = onDismiss,
        )
        return
    }
    PoracodeSheet(onDismiss, title = stringResource(R.string.repositories_repositories)) {
        if (entry?.failure != null || checkouts?.failure != null) {
            RepositoryNote(stringResource(R.string.repositories_search_failed))
            PoracodeActionButton(
                stringResource(R.string.repositories_try_again),
                { scope.launch { store.loadScope(projectId, worktreePath) } },
                Modifier.fillMaxWidth(),
            )
        } else {
            CircularProgressIndicator(
                Modifier.padding(24.dp).size(24.dp).align(Alignment.CenterHorizontally),
                color = PoracodeTheme.colors.muted,
            )
        }
    }
}

/** The agent asks to work in one more repository. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun AddRepositoryRequestContent(
    request: AddRepositoryRequest,
    enabled: Boolean,
    onResolve: (optionId: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(
            stringResource(R.string.repositories_add_to_thread, request.name),
            style = MaterialTheme.typography.titleSmall,
            color = colors.foreground,
        )
        request.reason?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = colors.muted) }
        FlowRow(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
        ) {
            PoracodeActionButton(
                stringResource(R.string.repositories_not_now),
                { onResolve(request.denyOptionId) },
                Modifier.testTag("repositories.request.deny"),
                variant = PoracodeButtonVariant.Outlined,
                enabled = enabled,
            )
            PoracodeActionButton(
                stringResource(R.string.repositories_add_names, request.name),
                { onResolve(request.allowOptionId) },
                Modifier.testTag("repositories.request.allow"),
                variant = PoracodeButtonVariant.PrimaryNeutral,
                enabled = enabled,
            )
        }
    }
}

/** Names the repositories whose files a rewind puts back. */
internal data class RewindRepositories(
    val repositories: List<ProjectRepository>,
    val current: List<ScopedRepository>,
    val projectName: String,
) {
    fun after(checkpoint: RichCheckpoint, turns: List<RichCheckpoint>) =
        rewind(checkpoint.checkpointItemId, RepositoryChangedFiles.after(checkpoint, turns), listOf(checkpoint))

    fun since(checkpointItemId: String, itemIds: List<String>, checkpoints: List<RichCheckpoint>) =
        rewind(
            checkpointItemId,
            RepositoryChangedFiles.since(checkpointItemId, itemIds, checkpoints),
            checkpoints,
        )

    private fun rewind(
        checkpointItemId: String,
        files: List<RichCheckpointChangedFile>,
        checkpoints: List<RichCheckpoint>,
    ) = RepositoryRewind.to(checkpointItemId, files, checkpoints, repositories, current, projectName)
}

/** Null for a thread with one repository. */
internal val LocalRewindRepositories = staticCompositionLocalOf<RewindRepositories?> { null }
