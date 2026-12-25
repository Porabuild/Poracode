package com.poracode.app.ui.remoteintegrations

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.poracode.app.R
import com.poracode.app.model.remoteintegrations.ScheduleRecurrence
import com.poracode.app.model.remoteintegrations.ScheduleRunStatus
import com.poracode.app.model.remoteintegrations.ScheduledTask
import com.poracode.app.session.remoteintegrations.IntegrationSlot
import com.poracode.app.session.remoteintegrations.RemoteIntegrationsState
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.theme.PoracodeIcons
import kotlinx.coroutines.delay

private sealed interface ScheduleConfirmation {
    data class Run(val task: ScheduledTask) : ScheduleConfirmation
    data class Delete(val task: ScheduledTask) : ScheduleConfirmation
}

@Composable
internal fun RemoteSchedulesPane(
    state: RemoteIntegrationsState,
    access: RemoteIntegrationsAccess,
    composition: RemoteIntegrationsComposition,
    threads: List<ScheduleRunThreadTarget>,
    completionAgentKinds: Set<String>,
    supportsAutomationOptions: Boolean,
    onOpenThread: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val hostLease by composition.hostLease.collectAsStateWithLifecycle()
    val lifecycleOwner = LocalLifecycleOwner.current
    var showResults by remember(hostLease?.key) { mutableStateOf(false) }
    val automations by composition.automations.state.collectAsStateWithLifecycle()
    val revision by composition.scheduleRevision.collectAsStateWithLifecycle()
    LaunchedEffect(lifecycleOwner, access.canRead, hostLease?.key, revision) {
        if (!access.canRead) return@LaunchedEffect
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            delay(100) // Collapse bursts from the same write or reconnect.
            composition.controller.refreshSchedules()
            if (!showResults) composition.automations.load()
        }
    }
    var editor by remember(hostLease?.key) { mutableStateOf<ScheduleEditorDraft?>(null) }
    var confirmation by remember(hostLease?.key) { mutableStateOf<ScheduleConfirmation?>(null) }
    var history by remember(hostLease?.key) { mutableStateOf<ScheduledTask?>(null) }
    val loading = IntegrationSlot.Schedules in state.loading
    LazyColumn(
        modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                PoracodeActionButton(
                    label = "${stringResource(R.string.automations_results)} (${automations.unreadCount})",
                    icon = PoracodeIcons.Inbox,
                    variant = PoracodeButtonVariant.Outlined,
                    enabled = access.canRead,
                    onClick = { showResults = true },
                )
                if (access.canOperate) {
                    PoracodeActionButton(
                        label = stringResource(R.string.remote_integrations_create_schedule),
                        icon = PoracodeIcons.Add,
                        variant = PoracodeButtonVariant.Tonal,
                        onClick = { editor = ScheduleEditorDraft() },
                    )
                }
            }
        }
        if (loading && state.schedules.isEmpty()) item { IntegrationLoading() }
        if (!loading && state.schedules.isEmpty() && state.failures[IntegrationSlot.Schedules] == null) {
            item {
                IntegrationSectionCard(stringResource(R.string.remote_integrations_no_schedules)) {
                    Text(stringResource(R.string.remote_integrations_no_schedules_message))
                }
            }
        }
        items(state.schedules, key = ScheduledTask::id) { task ->
            ScheduleCard(
                task,
                actionsEnabled = access.canOperate && !loading,
                historyEnabled = access.canRead && !loading,
                onEdit = { editor = ScheduleEditorDraft.from(task) },
                onRun = { confirmation = ScheduleConfirmation.Run(task) },
                onDelete = { confirmation = ScheduleConfirmation.Delete(task) },
                onHistory = { history = task },
            )
        }
        item {
            IntegrationFailureView(state.failures[IntegrationSlot.Schedules]) {
                composition.refresh(RemoteIntegrationsSection.Schedules)
            }
            IntegrationMutationMessage(state.mutation)
        }
    }

    if (showResults) {
        AutomationResultsSheet(
            revision = revision,
            controller = composition.automations,
            threads = threads,
            canOperate = access.canOperate,
            onOpenThread = onOpenThread,
            onDismiss = { showResults = false },
        )
    }
    editor?.let { draft ->
        ScheduleEditorDialog(
            initial = draft,
            threads = threads,
            completionAgentKinds = completionAgentKinds,
            supportsAutomationOptions = supportsAutomationOptions,
            onDismiss = { editor = null },
            onConfirm = { completed ->
                editor = null
                if (completed.id == null) composition.createSchedule(checkNotNull(completed.domain()))
                else composition.updateSchedule(completed.id, checkNotNull(completed.domain()))
            },
        )
    }
    confirmation?.let { pending ->
        val delete = pending is ScheduleConfirmation.Delete
        val task = when (pending) {
            is ScheduleConfirmation.Run -> pending.task
            is ScheduleConfirmation.Delete -> pending.task
        }
        AlertDialog(
            onDismissRequest = { confirmation = null },
            title = {
                Text(
                    stringResource(
                        if (delete) R.string.remote_integrations_delete_schedule_title
                        else R.string.remote_integrations_run_schedule_title,
                    ),
                )
            },
            text = {
                Text(
                    stringResource(
                        if (delete) R.string.remote_integrations_delete_schedule_message
                        else R.string.remote_integrations_run_schedule_message,
                        task.draft.name,
                    ),
                )
            },
            confirmButton = {
                PoracodeActionButton(
                    label = stringResource(
                        if (delete) R.string.remote_integrations_delete
                        else R.string.remote_integrations_run_now,
                    ),
                    variant = if (delete) {
                        PoracodeButtonVariant.DangerOutlined
                    } else {
                        PoracodeButtonVariant.Tonal
                    },
                    onClick = {
                        confirmation = null
                        if (delete) composition.deleteSchedule(task.id) else composition.runSchedule(task.id)
                    },
                )
            },
            dismissButton = {
                TextButton(onClick = { confirmation = null }) {
                    Text(stringResource(R.string.remote_integrations_cancel))
                }
            },
        )
    }
    history?.let { task ->
        RemoteScheduleRunsSheet(
            revision = revision,
            task = task,
            controller = composition.scheduleRuns,
            threads = threads,
            onOpenThread = onOpenThread,
            onDismiss = {
                history = null
                composition.scheduleRuns.clear()
            },
        )
    }
}

@Composable
private fun ScheduleCard(
    task: ScheduledTask,
    actionsEnabled: Boolean,
    historyEnabled: Boolean,
    onEdit: () -> Unit,
    onRun: () -> Unit,
    onDelete: () -> Unit,
    onHistory: () -> Unit,
) {
    IntegrationSectionCard(task.draft.name) {
        Text(scheduleRecurrenceLabel(task.draft.recurrence))
        Text(scheduleStatusLabel(task.lastStatus), color = MaterialTheme.colorScheme.onSurfaceVariant)
        val automation = ScheduleAutomationDraft.from(task.draft.automation)
        if (automation.shell) Text(stringResource(R.string.automations_shell_command))
        automation.endsAt?.let { Text(stringResource(R.string.automations_ends_value, scheduleEndLabel(it))) }
        if (!task.draft.enabled) Text(stringResource(R.string.remote_integrations_disabled))
        if (task.hasLastError) {
            Text(
                stringResource(R.string.remote_integrations_schedule_failed_safe),
                color = MaterialTheme.colorScheme.error,
            )
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            IconButton(onClick = onHistory, enabled = historyEnabled) {
                Icon(PoracodeIcons.History, stringResource(R.string.remote_integrations_run_history))
            }
            IconButton(onClick = onEdit, enabled = actionsEnabled) {
                Icon(PoracodeIcons.Edit, stringResource(R.string.remote_integrations_edit_schedule))
            }
            IconButton(onClick = onRun, enabled = actionsEnabled) {
                Icon(PoracodeIcons.PlayArrow, stringResource(R.string.remote_integrations_run_now))
            }
            IconButton(onClick = onDelete, enabled = actionsEnabled) {
                Icon(PoracodeIcons.Delete, stringResource(R.string.remote_integrations_delete_schedule))
            }
        }
    }
}

@Composable
private fun scheduleRecurrenceLabel(recurrence: ScheduleRecurrence): String = when (recurrence) {
    is ScheduleRecurrence.Hourly -> stringResource(
        R.string.remote_integrations_recurrence_hourly_value,
        recurrence.minute,
    )
    is ScheduleRecurrence.Weekly -> stringResource(
        R.string.remote_integrations_recurrence_weekly_value,
        recurrence.days.sorted().joinToString(),
        recurrence.time,
    )
    is ScheduleRecurrence.Interval -> "${stringResource(R.string.automations_every)} ${recurrence.every} ${
        when (recurrence.unit) {
            "minutes" -> stringResource(R.string.automations_minutes)
            "hours" -> stringResource(R.string.automations_hours)
            else -> stringResource(R.string.automations_days)
        }
    }"
    is ScheduleRecurrence.Cron -> "${recurrence.expression} · ${recurrence.timeZone}"
    is ScheduleRecurrence.Once -> stringResource(
        R.string.remote_integrations_recurrence_once_value,
        recurrence.runAt,
    )
}

@Composable
private fun scheduleStatusLabel(status: ScheduleRunStatus): String = stringResource(
    when (status) {
        ScheduleRunStatus.Never -> R.string.remote_integrations_status_never
        ScheduleRunStatus.Running -> R.string.remote_integrations_status_running
        ScheduleRunStatus.Succeeded -> R.string.remote_integrations_status_succeeded
        ScheduleRunStatus.Failed -> R.string.remote_integrations_status_failed
        ScheduleRunStatus.Waiting -> R.string.automations_waiting
        ScheduleRunStatus.Cancelled -> R.string.automations_cancelled
        ScheduleRunStatus.Interrupted -> R.string.automations_interrupted
        ScheduleRunStatus.Skipped -> R.string.automations_skipped
    },
)
