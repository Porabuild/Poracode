package com.poracode.app.ui.remoteintegrations

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.poracode.app.R
import com.poracode.app.model.remoteintegrations.ScheduleRun
import com.poracode.app.model.remoteintegrations.ScheduleRunStatus
import com.poracode.app.session.remoteintegrations.AutomationsController
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.components.PoracodeTextField
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun AutomationResultsSheet(
    revision: Long,
    controller: AutomationsController,
    threads: List<ScheduleRunThreadTarget>,
    canOperate: Boolean,
    onOpenThread: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val state by controller.state.collectAsStateWithLifecycle()
    val lifecycleOwner = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()
    var filter by remember { mutableStateOf("unread") }
    var search by remember { mutableStateOf("") }
    var selected by remember { mutableStateOf<ScheduleRun?>(null) }

    LaunchedEffect(lifecycleOwner, filter, search, state.busy, revision) {
        if (state.busy) return@LaunchedEffect
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            delay(250)
            controller.load(filter, search)
        }
    }
    LaunchedEffect(lifecycleOwner, selected?.id, revision, state.busy) {
        val run = selected ?: return@LaunchedEffect
        if (state.busy || !run.canCancel) return@LaunchedEffect
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            delay(100)
            controller.refreshRun(run)
        }
    }

    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.automations_results),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.88f)
                .imePadding(),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            val current = selected?.let { state.latestRunStates[it.id] ?: it }
            if (current != null) {
                TextButton(onClick = { selected = null }) {
                    Text(stringResource(R.string.automations_results))
                }
                ScheduleResultDetails(
                    current,
                    threads.firstOrNull { it.threadId == current.threadId },
                    onOpenThread = onOpenThread,
                    modifier = Modifier.weight(1f).verticalScroll(rememberScrollState()),
                )
                if (canOperate) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        PoracodeActionButton(
                            label = stringResource(
                                if (current.unread) R.string.automations_mark_read
                                else R.string.automations_mark_unread,
                            ),
                            variant = PoracodeButtonVariant.Outlined,
                            enabled = !state.busy,
                            onClick = { scope.launch { controller.mark(current, unread = !current.unread) } },
                        )
                        PoracodeActionButton(
                            label = stringResource(
                                if (current.archived) R.string.automations_restore
                                else R.string.automations_archive,
                            ),
                            variant = PoracodeButtonVariant.Outlined,
                            enabled = !state.busy,
                            onClick = { scope.launch { controller.mark(current, archived = !current.archived) } },
                        )
                        if (current.canCancel) {
                            PoracodeActionButton(
                                label = stringResource(R.string.automations_cancel_run),
                                variant = PoracodeButtonVariant.DangerOutlined,
                                enabled = !state.busy,
                                onClick = { scope.launch { controller.cancel(current) } },
                            )
                        } else if (state.schedules.any {
                                it.id == current.scheduleId &&
                                    it.lastStatus !in setOf(ScheduleRunStatus.Running, ScheduleRunStatus.Waiting)
                            }
                        ) {
                            PoracodeActionButton(
                                label = stringResource(R.string.automations_run_again),
                                variant = PoracodeButtonVariant.Tonal,
                                enabled = !state.busy,
                                onClick = { scope.launch { controller.runAgain(current.scheduleId) } },
                            )
                        }
                    }
                }
            } else {
                PoracodeTextField(
                    value = search,
                    onValueChange = { search = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text(stringResource(R.string.automations_search_results)) },
                    singleLine = true,
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    listOf(
                        "unread" to R.string.automations_unread,
                        "all" to R.string.automations_all,
                        "archived" to R.string.automations_archived,
                    ).forEach { (id, label) ->
                        PoracodeTagChip(
                            text = stringResource(label),
                            selected = filter == id,
                            enabled = !state.busy,
                            onClick = { filter = id },
                        )
                    }
                }
                if (state.loading && state.runs.isEmpty()) IntegrationLoading()
                IntegrationFailureView(state.failure) { scope.launch { controller.load(filter, search) } }
                if (!state.loading && state.runs.isEmpty() && state.failure == null) {
                    Text(
                        stringResource(R.string.automations_no_results),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                LazyColumn(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    items(state.runs, key = ScheduleRun::id) { run ->
                        PoracodeListRow(
                            onClick = {
                                selected = run
                                if (run.unread && canOperate) {
                                    scope.launch { controller.mark(run, unread = false) }
                                }
                            },
                        ) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(
                                    state.schedules.firstOrNull { it.id == run.scheduleId }?.draft?.name
                                        ?: stringResource(R.string.automations_result),
                                    style = MaterialTheme.typography.titleMedium,
                                )
                                Text(
                                    historyStatusLabel(run.status),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                                if (run.unread) {
                                    Text(
                                        stringResource(R.string.automations_unread),
                                        style = MaterialTheme.typography.labelSmall,
                                    )
                                }
                                run.displaySummary?.let {
                                    Text(it, style = MaterialTheme.typography.bodySmall, maxLines = 3)
                                }
                                Text(
                                    run.startedAt,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                    }
                    if (state.hasMore) item {
                        TextButton(
                            enabled = !state.loading && !state.busy,
                            onClick = { scope.launch { controller.load(filter, search, more = true) } },
                        ) {
                            Text(stringResource(R.string.automations_load_more))
                        }
                    }
                }
            }
            IntegrationFailureView(state.mutationFailure) {
                scope.launch { controller.load(filter, search) }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                TextButton(onClick = onDismiss) {
                    Text(stringResource(R.string.remote_integrations_close))
                }
            }
        }
    }
}

@Composable
internal fun ScheduleResultDetails(
    run: ScheduleRun,
    thread: ScheduleRunThreadTarget?,
    onOpenThread: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(historyStatusLabel(run.status), style = MaterialTheme.typography.titleMedium)
        Text("${stringResource(R.string.automations_attempts)}: ${run.attempt} · ${stringResource(R.string.automations_iteration)}: ${run.iteration}")
        if (run.hasError) {
            Text(
                stringResource(
                    if (run.shell) R.string.automations_command_failed else R.string.automations_safe_error,
                ),
                color = MaterialTheme.colorScheme.error,
            )
        }
        if (run.shell) ScheduleCommandOutput(run) else run.displaySummary?.let { Text(it) }
        val reasonLabel = when (run.stopReason) {
            "completion-condition" -> R.string.automations_condition_met
            "retry-pending" -> R.string.automations_retry_pending
            "retry-cancelled" -> R.string.automations_retry_cancelled
            "time-limit" -> R.string.automations_time_limit_reached
            "cancelled" -> R.string.automations_cancelled
            "command-stopped" -> R.string.automations_command_stopped
            "interrupted", "supervisor-reset", "host-shutdown" -> R.string.automations_host_restarted
            "misfire-policy" -> R.string.automations_skipped
            "iteration-limit" -> R.string.automations_run_limit_reached
            else -> null
        }
        reasonLabel?.let { Text(stringResource(it)) }
        val evaluation = run.result?.get("completionEvaluation") as? JsonObject
        if (evaluation != null) {
            Text(stringResource(R.string.automations_stop_condition), style = MaterialTheme.typography.titleSmall)
            evaluation.text("condition")?.let { Text(it) }
            evaluation.text("reason")?.let { Text(it) }
            evaluation.text("confidence")?.let { Text("${stringResource(R.string.automations_confidence)}: $it") }
        }
        val files = (run.result?.get("changedFiles") as? JsonArray)
            ?.mapNotNull { (it as? JsonPrimitive)?.content }
            .orEmpty()
        if (files.isNotEmpty()) {
            Text(stringResource(R.string.automations_changed_files), style = MaterialTheme.typography.titleSmall)
            files.forEach { Text(it, style = MaterialTheme.typography.bodySmall) }
        }
        if (thread != null) {
            PoracodeActionButton(
                label = stringResource(R.string.automations_open_conversation),
                variant = PoracodeButtonVariant.Tonal,
                onClick = { onOpenThread(thread.presentedId) },
            )
        }
    }
}

/** The inbox summary is shortened; a command's output is worth reading in full. */
private val ScheduleRun.displaySummary: String?
    get() = if (shell) summary?.trim()?.ifEmpty { null } else result.text("summary") ?: summary

private fun JsonObject?.text(key: String): String? =
    (this?.get(key) as? JsonPrimitive)?.takeUnless { it.content == "null" }?.content
