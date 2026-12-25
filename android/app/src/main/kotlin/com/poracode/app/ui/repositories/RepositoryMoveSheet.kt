package com.poracode.app.ui.repositories

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.repositories.ProjectRepositories
import com.poracode.app.session.repositories.RepositoryMove
import com.poracode.app.session.repositories.RepositoryReviewUnit
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch

/**
 * Confirms moving a thread of a project with several repositories. After the move the
 * sheet stays only while it has something to say about it.
 */
@Composable
internal fun RepositoryMoveSheet(
    move: RepositoryMove,
    threadId: String,
    list: ProjectRepositories,
    onMoved: () -> Unit,
    onDismiss: () -> Unit,
) {
    val state by move.state.collectAsStateWithLifecycle()
    val resources = LocalResources.current
    val scope = rememberCoroutineScope()
    LaunchedEffect(move) { move.read(list) }
    val submit: () -> Unit = {
        scope.launch {
            if (move.move(threadId, list)) {
                onMoved()
                val moved = move.state.value
                if (!moved.hasSetupFailed && moved.keptIn.isEmpty()) onDismiss()
            }
        }
    }
    val warning = state.unreadable.takeIf { it.isNotEmpty() }
        ?.let { stringResource(R.string.repositories_changes_unreadable, it.joinToString(", ")) }
    val failure = state.problem?.let { RepositoryText.problem(resources, it) }
    when {
        state.isReading || (state.moved != null && !state.isMoving && !state.hasSetupFailed && state.keptIn.isEmpty()) ->
            PoracodeSheet(onDismiss, title = stringResource(R.string.repositories_move_title)) {
                CircularProgressIndicator(
                    Modifier.padding(24.dp).size(24.dp).align(Alignment.CenterHorizontally),
                    color = PoracodeTheme.colors.muted,
                )
            }
        state.moved != null && !state.isMoving -> PoracodeSheet(onDismiss) {
            RepositorySheetScaffold(
                title = stringResource(R.string.home_thread_move_to_worktree),
                confirmLabel = stringResource(R.string.forge_review_done),
                canConfirm = true,
                isBusy = false,
                onConfirm = onDismiss,
            ) {
                if (state.hasSetupFailed) {
                    item("setup") {
                        RepositoryNote(stringResource(R.string.repositories_setup_failed), PoracodeTheme.colors.warning)
                    }
                }
                if (state.keptIn.isNotEmpty()) {
                    item("kept") {
                        RepositoryNote(
                            stringResource(R.string.repositories_changes_kept, state.keptIn.joinToString(", ")),
                        )
                    }
                }
            }
        }
        state.isChoosing -> RepositoryPickerSheet(
            choices = move.choices,
            configuration = RepositoryPickerConfiguration(list, withChanges = move.withChanges),
            isBusy = state.isMoving,
            message = failure ?: warning,
            isFailure = failure != null,
            confirmTitle = { stringResource(R.string.repositories_move_thread) },
            onConfirm = submit,
            onDismiss = onDismiss,
        )
        else -> PoracodeSheet({ if (!state.isMoving) onDismiss() }) {
            RepositorySheetScaffold(
                title = stringResource(R.string.repositories_move_title),
                confirmLabel = stringResource(R.string.repositories_move_thread),
                canConfirm = true,
                isBusy = state.isMoving,
                onConfirm = submit,
            ) {
                item("summary") { RepositoryNote(stringResource(R.string.repositories_changes_move)) }
                items(state.changed, key = { it.id }) { ChangedRepositoryRow(it) }
                (failure ?: warning)?.let { text ->
                    item("message") {
                        RepositoryNote(
                            text,
                            if (failure != null) PoracodeTheme.colors.danger else PoracodeTheme.colors.warning,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ChangedRepositoryRow(unit: RepositoryReviewUnit) {
    val paths = unit.status?.let { (it.staged + it.unstaged).mapTo(HashSet()) { change -> change.path } }.orEmpty()
    val count = RepositoryText.changedFiles(LocalResources.current, paths.size)
    val colors = PoracodeTheme.colors
    PoracodeListRow {
        if (usesLargeRepositoryText()) {
            Column(Modifier.fillMaxWidth()) {
                Text(unit.repository.name, style = MaterialTheme.typography.labelLarge, color = colors.foreground)
                Text(count, style = MaterialTheme.typography.bodySmall, color = colors.muted)
            }
        } else {
            Text(
                unit.repository.name,
                Modifier.weight(1f),
                style = MaterialTheme.typography.labelLarge,
                color = colors.foreground,
            )
            Text(count, style = MaterialTheme.typography.bodySmall, color = colors.muted)
        }
    }
}
