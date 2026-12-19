package com.poracode.app.ui.projects

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.model.ProjectTodo
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.ui.components.ErrorStateView
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.launch

private val ProjectTodoListSaver = listSaver<List<ProjectTodo>, Any>(
    save = { list ->
        list.flatMap { todo -> listOf(todo.id, todo.text, todo.done, todo.createdAt) }
    },
    restore = { values ->
        values.chunked(4).mapNotNull { chunk ->
            if (chunk.size < 4) null
            else ProjectTodo(
                id = chunk[0] as String,
                text = chunk[1] as String,
                done = chunk[2] as Boolean,
                createdAt = chunk[3] as String,
            )
        }
    },
)

@Composable
internal fun ProjectNotesSection(
    runtime: ProjectSessionRuntime,
    identity: ProjectIdentity,
    access: ProjectUiAccess,
    onStartThreadFromTodo: ((String) -> Unit)? = null,
) {
    val state by runtime.notes.state.collectAsStateWithLifecycle()
    val entry = state.entries[identity]
    val scope = rememberCoroutineScope()
    val idKey = "${identity.connectionId.value}:${identity.projectId}"
    var noteText by rememberSaveable(idKey) { mutableStateOf("") }
    var todos by rememberSaveable(idKey, stateSaver = ProjectTodoListSaver) {
        mutableStateOf(emptyList())
    }
    var initializedEpoch by rememberSaveable(idKey) { mutableLongStateOf(-1L) }
    var newTodo by rememberSaveable(idKey) { mutableStateOf("") }
    var renamingTodo by remember(idKey) { mutableStateOf<ProjectTodo?>(null) }

    val latestNoteText by rememberUpdatedState(noteText)
    val latestTodos by rememberUpdatedState(todos)
    val latestInitializedEpoch by rememberUpdatedState(initializedEpoch)
    val latestCanOperate by rememberUpdatedState(access.canOperate)
    val latestEntry by rememberUpdatedState(entry)

    LaunchedEffect(identity, access.canRead) {
        if (access.canRead) runtime.notes.load(identity)
    }
    LaunchedEffect(entry?.changeEpoch, entry?.loading) {
        val current = entry ?: return@LaunchedEffect
        if (!current.loading && current.localRevision > 0 && current.changeEpoch != initializedEpoch) {
            noteText = ProjectNoteDocument.text(current.notes?.doc)
            todos = current.notes?.todos.orEmpty()
            initializedEpoch = current.changeEpoch
        }
    }
    DisposableEffect(runtime, identity) {
        onDispose {
            val current = latestEntry
            if (latestCanOperate && latestInitializedEpoch >= 0 && current?.conflict != true) {
                val persistedText = ProjectNoteDocument.text(current?.notes?.doc)
                val persistedTodos = current?.notes?.todos.orEmpty()
                if (latestNoteText != persistedText || latestTodos != persistedTodos) {
                    runtime.notes.edit(
                        identity,
                        ProjectNoteDocument.fromText(latestNoteText),
                        latestTodos,
                    )
                }
            }
        }
    }

    fun commit(text: String = noteText, nextTodos: List<ProjectTodo> = todos) {
        noteText = text
        todos = nextTodos
        runtime.notes.edit(identity, ProjectNoteDocument.fromText(text), nextTodos)
    }

    ProjectSection(stringResource(R.string.projects_notes_and_tasks)) {
        if (!access.canRead) {
            Text(
                stringResource(R.string.projects_notes_read_denied),
                color = PoracodeTheme.colors.muted,
            )
            return@ProjectSection
        }
        // P0 fix: if initial load fails, show ErrorStateView with Retry instead of an
        // infinite loading spinner when initializedEpoch is still -1.
        if (entry != null && !entry.loading && entry.failure != null && initializedEpoch < 0) {
            ErrorStateView(
                message = stringResource(R.string.projects_notes_load_failed) +
                    " " + projectFailureMessage(entry.failure),
                onRetry = { scope.launch { runtime.notes.load(identity) } },
            )
            return@ProjectSection
        }
        if (entry == null || entry.loading || initializedEpoch < 0) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                CircularProgressIndicator(Modifier.padding(4.dp))
                Text(stringResource(R.string.projects_loading_notes))
            }
            return@ProjectSection
        }
        if (entry.conflict) {
            PoracodeStatusBanner(
                message = stringResource(R.string.projects_notes_conflict),
                tone = PoracodeBannerTone.Warning,
                actionLabel = stringResource(R.string.projects_notes_load_saved),
                onAction = { scope.launch { runtime.notes.load(identity, discardDraft = true) } },
            )
        }
        // P0 fix: never wipe user edits on transient autosave failure; surface a
        // non-destructive retryable banner while preserving the current buffer.
        entry.failure?.let { saveFailure ->
            PoracodeStatusBanner(
                message = projectFailureMessage(saveFailure),
                tone = PoracodeBannerTone.Danger,
                actionLabel = stringResource(R.string.retry),
                onAction = { commit() },
            )
        }
        PoracodeTextField(
            value = noteText,
            onValueChange = { commit(text = it) },
            label = { Text(stringResource(R.string.projects_notes)) },
            supportingText = { Text(stringResource(R.string.projects_notes_save_hint)) },
            minLines = 4,
            enabled = access.canOperate,
            modifier = Modifier.fillMaxWidth(),
        )
        Text(stringResource(R.string.projects_tasks), style = MaterialTheme.typography.titleSmall)
        todos.forEach { todo ->
            key(todo.id) {
                TodoEditorRow(
                    todo = todo,
                    enabled = access.canOperate,
                    onToggle = {
                        commit(
                            nextTodos = todos.map {
                                if (it.id == todo.id) it.copy(done = !it.done) else it
                            },
                        )
                    },
                    onText = { text ->
                        commit(
                            nextTodos = todos.map {
                                if (it.id == todo.id) it.copy(text = text) else it
                            },
                        )
                    },
                    onRename = { renamingTodo = todo },
                    onStartThread = if (onStartThreadFromTodo != null && todo.text.isNotBlank()) {
                        { onStartThreadFromTodo(todo.text.trim()) }
                    } else {
                        null
                    },
                    onDelete = { commit(nextTodos = todos.filterNot { it.id == todo.id }) },
                )
            }
        }
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            PoracodeTextField(
                value = newTodo,
                onValueChange = { newTodo = it },
                label = { Text(stringResource(R.string.projects_new_task)) },
                singleLine = true,
                enabled = access.canOperate,
                modifier = Modifier.weight(1f),
            )
            PoracodeActionButton(
                label = stringResource(R.string.projects_add_task),
                icon = PoracodeIcons.Add,
                variant = PoracodeButtonVariant.Tonal,
                enabled = access.canOperate && newTodo.isNotBlank(),
                onClick = {
                    val text = newTodo.trim()
                    if (text.isNotEmpty()) {
                        commit(
                            nextTodos = todos + ProjectTodo(
                                id = UUID.randomUUID().toString(),
                                text = text,
                                done = false,
                                createdAt = Instant.now().toString(),
                            ),
                        )
                        newTodo = ""
                    }
                },
            )
        }
        if (!access.canOperate) {
            Text(
                stringResource(R.string.projects_notes_write_denied),
                color = PoracodeTheme.colors.muted,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        SavingStatus(
            pending = entry.pendingSave,
            saving = entry.saving,
            failed = entry.failure != null,
        )
    }
    renamingTodo?.let { targetTodo ->
        RenameTodoSheet(
            todo = targetTodo,
            onDismiss = { renamingTodo = null },
            onSave = { updatedText ->
                commit(
                    nextTodos = todos.map {
                        if (it.id == targetTodo.id) it.copy(text = updatedText) else it
                    },
                )
                renamingTodo = null
            },
        )
    }
}

@Composable
private fun RenameTodoSheet(
    todo: ProjectTodo,
    onDismiss: () -> Unit,
    onSave: (String) -> Unit,
) {
    var draft by rememberSaveable(todo.id) { mutableStateOf(todo.text) }
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.projects_rename_task),
    ) {
        Column(
            Modifier.fillMaxWidth().imePadding(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            PoracodeTextField(
                value = draft,
                onValueChange = { draft = it },
                placeholder = { Text(stringResource(R.string.projects_new_task)) },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            PoracodeActionButton(
                label = stringResource(R.string.rich_chat_save),
                variant = PoracodeButtonVariant.PrimaryNeutral,
                enabled = draft.trim().isNotEmpty() && draft.trim() != todo.text,
                onClick = { onSave(draft.trim()) },
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

@Composable
private fun TodoEditorRow(
    todo: ProjectTodo,
    enabled: Boolean,
    onToggle: () -> Unit,
    onText: (String) -> Unit,
    onRename: () -> Unit,
    onStartThread: (() -> Unit)?,
    onDelete: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Checkbox(
            checked = todo.done,
            onCheckedChange = { onToggle() },
            enabled = enabled,
            modifier = Modifier.semantics { contentDescription = todo.text },
        )
        PoracodeTextField(
            value = todo.text,
            onValueChange = onText,
            singleLine = true,
            enabled = enabled,
            modifier = Modifier.weight(1f),
        )
        if (onStartThread != null) {
            PoracodeIconButton(
                icon = PoracodeIcons.PlayArrow,
                contentDescription = stringResource(R.string.projects_start_thread_from_task),
                enabled = enabled,
                tint = PoracodeTheme.colors.foreground,
                onClick = onStartThread,
            )
        }
        PoracodeIconButton(
            icon = PoracodeIcons.Edit,
            contentDescription = stringResource(R.string.projects_rename_task),
            enabled = enabled,
            tint = PoracodeTheme.colors.muted,
            onClick = onRename,
        )
        PoracodeIconButton(
            icon = PoracodeIcons.Delete,
            contentDescription = stringResource(R.string.projects_delete_task),
            enabled = enabled,
            tint = PoracodeTheme.colors.muted,
            onClick = onDelete,
        )
    }
}
