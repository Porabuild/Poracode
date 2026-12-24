package com.poracode.app.ui.thread

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.RemoteThread
import com.poracode.app.model.threads.ThreadCommandId
import com.poracode.app.model.threads.ThreadLifecycleCommand
import com.poracode.app.session.threads.ThreadLifecycleController
import com.poracode.app.session.threads.ThreadOperationFailure
import com.poracode.app.session.threads.ThreadOperationResult
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetAction
import com.poracode.app.ui.components.PoracodeSheetDivider
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.components.PoracodeTone
import com.poracode.app.ui.theme.PoracodeIcons
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/** A screen-owned entry shown above the lifecycle actions in the thread actions drawer. */
data class ThreadSheetAction(
    val label: String,
    val icon: ImageVector,
    val enabled: Boolean = true,
    val tone: PoracodeTone = PoracodeTone.Neutral,
    val onClick: () -> Unit,
)

/**
 * Thread actions drawer (the PWA's long-press / "Thread actions" sheet): rename,
 * relaunch, pin, done, acknowledge, archive, and delete, plus any screen actions.
 * Confirmation and text-entry dialogs outlive the drawer that opened them.
 */
@Composable
fun ThreadLifecycleActionsSheet(
    thread: RemoteThread,
    projectLocation: ProjectLocation,
    controller: ThreadLifecycleController,
    enabled: Boolean,
    visible: Boolean,
    onDismiss: () -> Unit,
    onThreadRemoved: () -> Unit,
    contextActions: List<ThreadSheetAction> = emptyList(),
    nativeActions: List<ThreadSheetAction> = emptyList(),
    transferDestinations: List<ThreadTransferHostOption> = emptyList(),
    onTransfer: (suspend (hostId: String, projectId: String) -> Result<Unit>)? = null,
) {
    val controllerState by controller.state.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    var dialogKind by rememberSaveable(thread.id) { mutableStateOf<String?>(null) }
    var transferSheetOpen by rememberSaveable(thread.id) { mutableStateOf(false) }
    var failure by remember(thread.id) { mutableStateOf<ThreadOperationFailure?>(null) }
    val dialog = when (dialogKind) {
        DIALOG_RENAME -> ThreadActionDialog.Rename(thread.title)
        DIALOG_RELAUNCH -> ThreadActionDialog.Relaunch("")
        DIALOG_ARCHIVE -> ThreadActionDialog.Archive
        DIALOG_DELETE -> ThreadActionDialog.Delete
        else -> null
    }
    fun openDialog(kind: String) { dialogKind = kind }
    fun closeDialog() { dialogKind = null }
    val actionsEnabled = enabled && controllerState.active == null
    fun select(action: () -> Unit) {
        onDismiss()
        action()
    }

    if (visible) {
        PoracodeSheet(
            onDismissRequest = onDismiss,
            title = thread.title.ifBlank { stringResource(R.string.untitled_thread) },
        ) {
            PoracodeSheetAction(
                label = stringResource(R.string.thread_lifecycle_rename),
                icon = PoracodeIcons.Edit,
                enabled = actionsEnabled,
                onClick = { select { openDialog(DIALOG_RENAME) } },
            )
            contextActions.forEach { action ->
                PoracodeSheetAction(
                    label = action.label,
                    icon = action.icon,
                    enabled = action.enabled,
                    tone = action.tone,
                    onClick = { select(action.onClick) },
                )
            }
            if (!thread.groupId.isNullOrBlank()) {
                PoracodeSheetAction(
                    label = stringResource(R.string.thread_lifecycle_ungroup),
                    icon = PoracodeIcons.CallSplit,
                    enabled = actionsEnabled,
                    onClick = {
                        select {
                            launch(scope, { failure = it }) {
                                controller.execute(ThreadLifecycleCommand.ClearGroup(thread.id))
                            }
                        }
                    },
                )
            }
            PoracodeSheetAction(
                label = stringResource(
                    if (thread.isDone) R.string.thread_lifecycle_not_done else R.string.thread_lifecycle_done,
                ),
                icon = PoracodeIcons.CheckCircle,
                enabled = actionsEnabled,
                onClick = {
                    select {
                        launch(scope, { failure = it }) {
                            controller.execute(ThreadLifecycleCommand.SetDone(thread.id, !thread.isDone))
                        }
                    }
                },
            )
            PoracodeSheetAction(
                label = stringResource(
                    if (thread.isStarred) {
                        R.string.thread_lifecycle_unpin
                    } else {
                        R.string.thread_lifecycle_pin_top
                    },
                ),
                icon = if (thread.isStarred) PoracodeIcons.PinOff else PoracodeIcons.Pin,
                enabled = actionsEnabled,
                onClick = {
                    select {
                        launch(scope, { failure = it }) {
                            controller.execute(
                                ThreadLifecycleCommand.SetStarred(thread.id, !thread.isStarred),
                            )
                        }
                    }
                },
            )
            nativeActions.forEach { action ->
                PoracodeSheetAction(
                    label = action.label,
                    icon = action.icon,
                    enabled = action.enabled,
                    tone = action.tone,
                    onClick = { select(action.onClick) },
                )
            }
            PoracodeSheetAction(
                label = stringResource(R.string.thread_lifecycle_relaunch),
                icon = PoracodeIcons.PlayArrow,
                enabled = actionsEnabled,
                onClick = { select { openDialog(DIALOG_RELAUNCH) } },
            )
            PoracodeSheetAction(
                label = stringResource(R.string.thread_lifecycle_acknowledge),
                icon = PoracodeIcons.Check,
                enabled = actionsEnabled,
                onClick = {
                    select {
                        launch(scope, { failure = it }) {
                            controller.execute(ThreadLifecycleCommand.Acknowledge(thread.id))
                        }
                    }
                },
            )
            if (transferDestinations.isNotEmpty() && onTransfer != null) {
                PoracodeSheetAction(
                    label = stringResource(R.string.home_thread_move_to_machine),
                    icon = PoracodeIcons.SwapHoriz,
                    enabled = actionsEnabled,
                    onClick = { select { transferSheetOpen = true } },
                )
            }
            PoracodeSheetDivider()
            PoracodeSheetAction(
                label = stringResource(
                    if (thread.isArchived) {
                        R.string.thread_lifecycle_unarchive
                    } else {
                        R.string.thread_lifecycle_archive_thread
                    },
                ),
                icon = PoracodeIcons.Archive,
                tone = PoracodeTone.Warning,
                enabled = actionsEnabled,
                onClick = {
                    select {
                        if (thread.isArchived) {
                            launch(scope, { failure = it }) {
                                controller.execute(ThreadLifecycleCommand.Unarchive(thread.id))
                            }
                        } else {
                            openDialog(DIALOG_ARCHIVE)
                        }
                    }
                },
            )
            PoracodeSheetAction(
                label = stringResource(R.string.thread_lifecycle_delete_thread),
                icon = PoracodeIcons.Delete,
                tone = PoracodeTone.Danger,
                enabled = actionsEnabled,
                onClick = { select { openDialog(DIALOG_DELETE) } },
            )
        }
    }

    when (val current = dialog) {
        is ThreadActionDialog.Rename -> TextEntryDialog(
            title = stringResource(R.string.thread_lifecycle_rename),
            label = stringResource(R.string.thread_lifecycle_rename_prompt),
            initialValue = current.title,
            onDismiss = ::closeDialog,
            onSubmit = { title ->
                closeDialog()
                launch(scope, { failure = it }) {
                    controller.execute(ThreadLifecycleCommand.Rename(thread.id, title))
                }
            },
        )
        is ThreadActionDialog.Relaunch -> TextEntryDialog(
            title = stringResource(R.string.thread_lifecycle_relaunch),
            label = stringResource(R.string.thread_lifecycle_relaunch_prompt),
            initialValue = current.prompt,
            onDismiss = ::closeDialog,
            onSubmit = { prompt ->
                closeDialog()
                launch(scope, { failure = it }) {
                    controller.startExisting(
                        ThreadLifecycleUiLogic.startExistingRequest(
                            thread,
                            projectLocation,
                            prompt,
                            ThreadCommandId(UUID.randomUUID().toString()),
                        ),
                    )
                }
            },
        )
        ThreadActionDialog.Archive -> ConfirmationDialog(
            title = stringResource(R.string.thread_lifecycle_archive_confirmation),
            action = stringResource(R.string.thread_lifecycle_archive),
            onDismiss = ::closeDialog,
            onConfirm = {
                closeDialog()
                launch(scope, { failure = it }, onThreadRemoved) {
                    controller.execute(ThreadLifecycleCommand.Archive(thread.id))
                }
            },
        )
        ThreadActionDialog.Delete -> ConfirmationDialog(
            title = stringResource(R.string.thread_lifecycle_delete_confirmation),
            action = stringResource(R.string.thread_lifecycle_delete),
            destructive = true,
            onDismiss = ::closeDialog,
            onConfirm = {
                closeDialog()
                controller.requestDestructive(ThreadLifecycleCommand.Delete(thread.id))
                launch(scope, { failure = it }, onThreadRemoved) {
                    controller.confirmDestructive()
                }
            },
        )
        null -> Unit
    }

    if (transferSheetOpen && transferDestinations.isNotEmpty() && onTransfer != null) {
        ThreadTransferSheet(
            threadTitle = thread.title.ifBlank { stringResource(R.string.untitled_thread) },
            destinations = transferDestinations,
            onTransfer = onTransfer,
            onDismiss = { transferSheetOpen = false },
        )
    }

    failure?.let { problem ->
        AlertDialog(
            onDismissRequest = { failure = null },
            title = { Text(stringResource(R.string.thread_lifecycle_failed)) },
            text = { Text(stringResource(ThreadLifecycleUiLogic.failureMessage(problem))) },
            confirmButton = {
                PoracodeActionButton(
                    label = stringResource(R.string.thread_lifecycle_close),
                    onClick = { failure = null },
                    variant = PoracodeButtonVariant.Tonal,
                )
            },
        )
    }
}

@Composable
private fun TextEntryDialog(
    title: String,
    label: String,
    initialValue: String,
    onDismiss: () -> Unit,
    onSubmit: (String) -> Unit,
) {
    var value by rememberSaveable(title) { mutableStateOf(initialValue) }
    val normalized = value.trim()
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            Column {
                PoracodeTextField(
                    value = value,
                    onValueChange = { value = it },
                    label = { Text(label) },
                )
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.thread_lifecycle_cancel)) }
        },
        confirmButton = {
            PoracodeActionButton(
                label = stringResource(R.string.thread_lifecycle_submit),
                onClick = { onSubmit(normalized) },
                enabled = normalized.isNotEmpty(),
                variant = PoracodeButtonVariant.PrimaryNeutral,
            )
        },
    )
}

@Composable
private fun ConfirmationDialog(
    title: String,
    action: String,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
    destructive: Boolean = false,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.thread_lifecycle_cancel)) }
        },
        confirmButton = {
            PoracodeActionButton(
                label = action,
                onClick = onConfirm,
                variant = if (destructive) {
                    PoracodeButtonVariant.DangerOutlined
                } else {
                    PoracodeButtonVariant.PrimaryNeutral
                },
            )
        },
    )
}

private const val DIALOG_RENAME = "rename"
private const val DIALOG_RELAUNCH = "relaunch"
private const val DIALOG_ARCHIVE = "archive"
private const val DIALOG_DELETE = "delete"

private fun launch(
    scope: CoroutineScope,
    onFailure: (ThreadOperationFailure) -> Unit,
    onSuccess: () -> Unit = {},
    action: suspend () -> ThreadOperationResult<*>,
) {
    scope.launch {
        when (val result = action()) {
            is ThreadOperationResult.Failed -> onFailure(result.failure)
            is ThreadOperationResult.Success -> onSuccess()
            else -> Unit
        }
    }
}

private sealed interface ThreadActionDialog {
    data class Rename(val title: String) : ThreadActionDialog
    data class Relaunch(val prompt: String) : ThreadActionDialog
    data object Archive : ThreadActionDialog
    data object Delete : ThreadActionDialog
}
