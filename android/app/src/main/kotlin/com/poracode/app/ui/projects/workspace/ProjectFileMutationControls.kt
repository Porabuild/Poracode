package com.poracode.app.ui.projects.workspace

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import com.poracode.app.R
import com.poracode.app.model.ProjectFileEntry
import com.poracode.app.model.ProjectFileEntryType
import com.poracode.app.session.projects.ProjectEntryMutation
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetAction
import com.poracode.app.ui.components.PoracodeSheetDivider
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.components.PoracodeTone
import com.poracode.app.ui.theme.PoracodeIcons

private sealed interface MutationEditor {
    data class Create(val parent: String, val type: ProjectEntryMutation.Type) : MutationEditor
    data class Rename(val entry: ProjectFileEntry) : MutationEditor
    data class Move(val entry: ProjectFileEntry) : MutationEditor
    data class Delete(val entry: ProjectFileEntry) : MutationEditor
}

@Composable
internal fun ProjectDirectoryActions(
    directoryPath: String,
    enabled: Boolean,
    onMutation: (ProjectEntryMutation) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    var editor by remember { mutableStateOf<MutationEditor?>(null) }
    PoracodeIconButton(
        icon = PoracodeIcons.NoteAdd,
        contentDescription = stringResource(R.string.workspace_create_entry),
        enabled = enabled,
        onClick = { expanded = true },
    )
    if (expanded) {
        PoracodeSheet(
            onDismissRequest = { expanded = false },
            title = stringResource(R.string.workspace_create_entry),
        ) {
            PoracodeSheetAction(
                label = stringResource(R.string.workspace_create_file),
                icon = PoracodeIcons.NoteAdd,
                enabled = enabled,
                onClick = {
                    expanded = false
                    editor = MutationEditor.Create(directoryPath, ProjectEntryMutation.Type.File)
                },
            )
            PoracodeSheetAction(
                label = stringResource(R.string.workspace_create_folder),
                icon = PoracodeIcons.CreateNewFolder,
                enabled = enabled,
                onClick = {
                    expanded = false
                    editor = MutationEditor.Create(directoryPath, ProjectEntryMutation.Type.Directory)
                },
            )
        }
    }
    editor?.let { current ->
        ProjectEntryMutationDialog(current, { editor = null }) {
            editor = null
            onMutation(it)
        }
    }
}

@Composable
internal fun ProjectFileRowActions(
    expanded: Boolean,
    onDismiss: () -> Unit,
    entry: ProjectFileEntry,
    rootPath: String,
    enabled: Boolean,
    onMutation: (ProjectEntryMutation) -> Unit,
) {
    var editor by remember { mutableStateOf<MutationEditor?>(null) }
    val context = LocalContext.current
    if (expanded) {
        PoracodeSheet(
            onDismissRequest = onDismiss,
            title = entry.name,
        ) {
            // P0 fix: honor `enabled` on every mutating action so read-only / busy users
            // cannot trigger Rename, Move, or Delete.
            PoracodeSheetAction(
                label = stringResource(R.string.workspace_rename),
                icon = PoracodeIcons.Edit,
                enabled = enabled,
                onClick = {
                    onDismiss()
                    editor = MutationEditor.Rename(entry)
                },
            )
            PoracodeSheetAction(
                label = stringResource(R.string.workspace_move),
                icon = PoracodeIcons.DriveFileMove,
                enabled = enabled,
                onClick = {
                    onDismiss()
                    editor = MutationEditor.Move(entry)
                },
            )
            PoracodeSheetAction(
                label = stringResource(R.string.workspace_delete),
                icon = PoracodeIcons.Delete,
                enabled = enabled,
                tone = PoracodeTone.Danger,
                onClick = {
                    onDismiss()
                    editor = MutationEditor.Delete(entry)
                },
            )
            PoracodeSheetDivider()
            PoracodeSheetAction(
                label = stringResource(R.string.workspace_copy_relative_path),
                icon = PoracodeIcons.ContentCopy,
                onClick = {
                    onDismiss()
                    copyToClipboard(context, entry.name, entry.path)
                },
            )
            PoracodeSheetAction(
                label = stringResource(R.string.workspace_copy_absolute_path),
                icon = PoracodeIcons.ContentCopy,
                onClick = {
                    onDismiss()
                    copyToClipboard(context, entry.name, absoluteFilePath(rootPath, entry.path))
                },
            )
        }
    }
    editor?.let { current ->
        ProjectEntryMutationDialog(current, { editor = null }) {
            editor = null
            onMutation(it)
        }
    }
}

private fun copyToClipboard(context: Context, label: String, text: String) {
    val manager = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
    manager?.setPrimaryClip(ClipData.newPlainText(label, text))
}

@Composable
private fun ProjectEntryMutationDialog(
    editor: MutationEditor,
    onDismiss: () -> Unit,
    onConfirm: (ProjectEntryMutation) -> Unit,
) {
    var value by rememberSaveable(editor.toString()) {
        mutableStateOf(
            when (editor) {
                is MutationEditor.Rename -> editor.entry.name
                else -> ""
            },
        )
    }
    val title = when (editor) {
        is MutationEditor.Create -> if (editor.type == ProjectEntryMutation.Type.File) {
            R.string.workspace_create_file
        } else {
            R.string.workspace_create_folder
        }
        is MutationEditor.Rename -> R.string.workspace_rename
        is MutationEditor.Move -> R.string.workspace_move
        is MutationEditor.Delete -> R.string.workspace_delete
    }
    val valid = when (editor) {
        is MutationEditor.Create,
        is MutationEditor.Rename,
        -> value.isNotBlank() && '/' !in value && '\\' !in value
        is MutationEditor.Move -> true
        is MutationEditor.Delete -> true
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(title)) },
        text = {
            if (editor is MutationEditor.Delete) {
                Text(
                    stringResource(
                        if (editor.entry.type == ProjectFileEntryType.Directory) {
                            R.string.workspace_delete_folder_message
                        } else {
                            R.string.workspace_delete_message
                        },
                        editor.entry.path,
                    ),
                )
            } else {
                PoracodeTextField(
                    value = value,
                    onValueChange = { value = it },
                    label = {
                        Text(
                            stringResource(
                                if (editor is MutationEditor.Move) {
                                    R.string.workspace_parent_folder
                                } else {
                                    R.string.workspace_entry_name
                                },
                            ),
                        )
                    },
                    singleLine = true,
                )
            }
        },
        confirmButton = {
            PoracodeActionButton(
                label = stringResource(R.string.workspace_confirm),
                variant = if (editor is MutationEditor.Delete) {
                    PoracodeButtonVariant.DangerOutlined
                } else {
                    PoracodeButtonVariant.PrimaryNeutral
                },
                enabled = valid,
                onClick = {
                    onConfirm(
                        when (editor) {
                            is MutationEditor.Create -> ProjectEntryMutation.Create(
                                projectChildPath(editor.parent, value.trim()),
                                editor.type,
                            )
                            is MutationEditor.Rename ->
                                ProjectEntryMutation.Rename(editor.entry.path, value.trim())
                            is MutationEditor.Move -> ProjectEntryMutation.Move(
                                editor.entry.path,
                                value.trim().ifEmpty { null },
                            )
                            is MutationEditor.Delete ->
                                ProjectEntryMutation.Delete(editor.entry.path)
                        },
                    )
                },
            )
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.projects_cancel)) }
        },
    )
}

internal fun projectChildPath(parent: String, name: String): String =
    if (parent.isBlank()) name else "${parent.trimEnd('/', '\\')}/$name"
