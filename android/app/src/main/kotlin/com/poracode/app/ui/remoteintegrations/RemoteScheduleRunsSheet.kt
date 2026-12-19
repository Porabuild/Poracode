package com.poracode.app.ui.remoteintegrations

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.poracode.app.R
import com.poracode.app.model.remoteintegrations.ScheduleHistoryStatus
import com.poracode.app.model.remoteintegrations.ScheduleRun
import com.poracode.app.model.remoteintegrations.ScheduledTask
import com.poracode.app.session.remoteintegrations.ScheduleRunsController
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
internal fun RemoteScheduleRunsSheet(
    task: ScheduledTask,
    controller: ScheduleRunsController,
    threads: List<ScheduleRunThreadTarget>,
    onOpenThread: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    var selected by remember { mutableStateOf<ScheduleRun?>(null) }
    val state by controller.state.collectAsStateWithLifecycle()
    val lifecycleOwner = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()
    LaunchedEffect(lifecycleOwner, task.id) {
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            do {
                controller.load(task.id)
                val running = controller.state.value.runs.any {
                    it.status == ScheduleHistoryStatus.Running || it.status == ScheduleHistoryStatus.Waiting
                }
                if (running) delay(2_000)
            } while (running)
        }
    }
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = task.draft.name,
    ) {
        Column(
            Modifier.fillMaxWidth().heightIn(max = 520.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    stringResource(R.string.remote_integrations_run_history),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                TextButton(onClick = onDismiss) {
                    Text(stringResource(R.string.remote_integrations_close))
                }
            }
            val selectedRun = selected
            if (selectedRun != null) {
                TextButton(onClick = { selected = null }) {
                    Text(stringResource(R.string.remote_integrations_run_history))
                }
                ScheduleResultDetails(
                    selectedRun,
                    threads.firstOrNull { it.threadId == selectedRun.threadId },
                    onOpenThread = onOpenThread,
                    modifier = Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()),
                )
            } else when {
                state.loading && state.runs.isEmpty() -> IntegrationLoading()
                state.failure != null -> IntegrationFailureView(state.failure) {
                    scope.launch { controller.load(task.id) }
                }
                state.runs.isEmpty() -> IntegrationSectionCard(
                    stringResource(R.string.remote_integrations_no_runs),
                ) {
                    Text(stringResource(R.string.remote_integrations_no_runs_message))
                }
                else -> LazyColumn(
                    modifier = Modifier.weight(1f, fill = false),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    items(state.runs, key = ScheduleRun::id) { run ->
                        val thread = threads.firstOrNull { it.threadId == run.threadId }
                        ScheduleRunRow(run, thread) {
                            selected = run
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ScheduleRunRow(
    run: ScheduleRun,
    thread: ScheduleRunThreadTarget?,
    onSelect: () -> Unit,
) {
    PoracodeListRow(onClick = onSelect) {
        Icon(run.status.icon(), contentDescription = null, tint = run.status.color())
        Column(Modifier.weight(1f)) {
            if (thread != null) {
                Text(thread.title, maxLines = 1)
                Text(
                    thread.model,
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Text(
                historyStatusLabel(run.status),
                style = MaterialTheme.typography.labelMedium,
                color = if (run.hasError) {
                    MaterialTheme.colorScheme.error
                } else {
                    MaterialTheme.colorScheme.onSurfaceVariant
                },
            )
            Text(
                run.startedAt,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        if (thread != null) {
            Icon(
                PoracodeIcons.KeyboardArrowRight,
                stringResource(R.string.remote_integrations_open_thread),
            )
        }
    }
}

@Composable
internal fun historyStatusLabel(status: ScheduleHistoryStatus): String = stringResource(
    when (status) {
        ScheduleHistoryStatus.Running -> R.string.remote_integrations_status_running
        ScheduleHistoryStatus.Succeeded -> R.string.remote_integrations_status_succeeded
        ScheduleHistoryStatus.Failed -> R.string.remote_integrations_status_failed
        ScheduleHistoryStatus.Interrupted -> R.string.remote_integrations_status_interrupted
        ScheduleHistoryStatus.Waiting -> R.string.automations_waiting
        ScheduleHistoryStatus.Cancelled -> R.string.automations_cancelled
        ScheduleHistoryStatus.Skipped -> R.string.automations_skipped
    },
)

private fun ScheduleHistoryStatus.icon(): ImageVector = when (this) {
    ScheduleHistoryStatus.Running, ScheduleHistoryStatus.Waiting -> PoracodeIcons.HourglassTop
    ScheduleHistoryStatus.Succeeded -> PoracodeIcons.CheckCircle
    ScheduleHistoryStatus.Failed -> PoracodeIcons.Error
    ScheduleHistoryStatus.Interrupted, ScheduleHistoryStatus.Cancelled, ScheduleHistoryStatus.Skipped ->
        PoracodeIcons.PauseCircle
}

@Composable
private fun ScheduleHistoryStatus.color() = when (this) {
    ScheduleHistoryStatus.Running, ScheduleHistoryStatus.Waiting -> MaterialTheme.colorScheme.primary
    ScheduleHistoryStatus.Succeeded -> PoracodeTheme.colors.success
    ScheduleHistoryStatus.Failed -> MaterialTheme.colorScheme.error
    ScheduleHistoryStatus.Interrupted, ScheduleHistoryStatus.Cancelled, ScheduleHistoryStatus.Skipped ->
        MaterialTheme.colorScheme.onSurfaceVariant
}
