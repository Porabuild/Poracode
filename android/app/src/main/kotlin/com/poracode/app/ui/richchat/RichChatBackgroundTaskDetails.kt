package com.poracode.app.ui.richchat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.protocol.BackgroundTask
import com.poracode.app.session.richchat.RichChatBackgroundTaskOutput
import com.poracode.app.session.richchat.RichChatControllerState
import com.poracode.app.session.richchat.RichChatOperationFailure
import com.poracode.app.session.richchat.RichChatOperationResult
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.richchat.RichChatThreadLease
import com.poracode.app.session.richchat.richChatBackgroundTaskReadKey
import com.poracode.app.session.richchat.richChatBackgroundTaskStopKey
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.theme.GeistMono
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import java.text.NumberFormat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Single selected-task detail surface. Output polls only while this sheet is
 * composed, the lifecycle is foreground, and the live inventory advertises the
 * read action; every read is serialized and identity-fenced by the controller.
 */
@Composable
internal fun RichChatBackgroundTaskDetailsSheet(
    runtime: RichChatSessionRuntime,
    task: BackgroundTask,
    selection: RichChatThreadLease?,
    actionIds: List<String>?,
    canOperate: Boolean,
    onStopTask: (BackgroundTask) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    val foreground by runtime.foreground.collectAsStateWithLifecycle()
    val hostLease by runtime.hostLease.collectAsStateWithLifecycle()
    val outputState by runtime.backgroundTasks.output.collectAsStateWithLifecycle()
    val stopState by runtime.backgroundTasks.stop.collectAsStateWithLifecycle()
    val presentation = RichChatBackgroundTaskLogic.presentation(task)
    val label = presentation.label ?: stringResource(R.string.rich_chat_background_task)
    val typeLabel = taskCategoryLabel(presentation.category)
    val taskCommand = task.command?.trim()?.takeIf(String::isNotEmpty)
    val commandIsLabel = taskCommand != null && taskCommand == presentation.label
    val outputAction = task.outputAction
    val outputKey = remember(selection, task) {
        selection?.let { richChatBackgroundTaskReadKey(it, task) }
    }
    val outputListed = outputAction?.let { it.id in (actionIds ?: emptyList()) } == true
    val hostCurrent = outputKey != null &&
        hostLease?.key == outputKey.host &&
        hostLease?.online == true &&
        hostLease?.ready == true
    val readEnabled = canOperate && foreground && hostCurrent && outputListed
    val readBlockedFailure = when {
        outputKey == null -> RichChatOperationFailure.NoThread
        hostLease == null || hostLease?.key != outputKey.host -> RichChatOperationFailure.NoSession
        hostLease?.online != true -> RichChatOperationFailure.Offline
        hostLease?.ready != true -> RichChatOperationFailure.SessionNotReady
        !foreground -> RichChatOperationFailure.Backgrounded
        else -> null
    }
    val visibleOutput = outputKey
        ?.takeIf { it.host == hostLease?.key }
        ?.let { key -> outputState.takeIf { it.key == key }?.output }
    var retryVersion by rememberSaveable(task.taskId, outputAction?.id) { mutableIntStateOf(0) }

    LaunchedEffect(outputKey, readEnabled, retryVersion) {
        if (!readEnabled) return@LaunchedEffect
        while (true) {
            val result = runtime.backgroundTasks.readOutput(task)
            if (result !is RichChatOperationResult.Success) break
            delay(2_000L)
        }
    }

    PoracodeSheet(onDismissRequest = onDismiss) {
        Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(bottom = 16.dp)
                .testTag("background-task-details"),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(
                    taskCategoryIcon(presentation.category),
                    contentDescription = null,
                    modifier = Modifier.size(20.dp),
                    tint = colors.muted,
                )
                Column(
                    Modifier
                        .weight(1f)
                        .padding(horizontal = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    if (commandIsLabel) {
                        SelectionContainer {
                            Text(
                                label,
                                style = MaterialTheme.typography.titleMedium.copy(fontFamily = GeistMono),
                                color = colors.foreground,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(max = 200.dp)
                                    .verticalScroll(rememberScrollState())
                                    .testTag("background-task-command"),
                            )
                        }
                    } else {
                        Text(label, style = MaterialTheme.typography.titleMedium, color = colors.foreground)
                    }
                    Text(typeLabel, style = MaterialTheme.typography.labelSmall, color = colors.accent)
                }
                PoracodeIconButton(
                    icon = PoracodeIcons.Close,
                    contentDescription = stringResource(R.string.rich_chat_background_task_close),
                    onClick = onDismiss,
                    tint = colors.muted,
                    modifier = Modifier.testTag("background-task-close"),
                )
            }

            taskAgeLabel(task.startedAt)?.let {
                Text(it, style = MaterialTheme.typography.bodySmall, color = colors.muted)
            }
            presentation.progress?.let { progress ->
                Text(progress, style = MaterialTheme.typography.bodySmall, color = colors.foreground)
                taskAgeLabel(task.lastProgressAt, progress = true)?.let {
                    Text(it, style = MaterialTheme.typography.bodySmall, color = colors.muted)
                }
            }

            val stopAction = task.stopAction
            if (stopAction != null && stopAction.id in (actionIds ?: emptyList())) {
                val stopKey = selection?.let { richChatBackgroundTaskStopKey(it, task) }
                val pending = stopKey != null && stopState.key == stopKey && stopState.pending
                val failure = stopState.failure.takeIf { stopState.key == stopKey }
                PoracodeActionButton(
                    label = stringResource(
                        if (pending) R.string.rich_chat_background_task_stopping
                        else R.string.rich_chat_background_task_stop,
                    ),
                    variant = PoracodeButtonVariant.DangerOutlined,
                    enabled = canOperate && !pending,
                    onClick = { onStopTask(task) },
                    modifier = Modifier.fillMaxWidth().testTag("background-task-stop"),
                )
                failure?.let {
                    PoracodeStatusBanner(
                        message = backgroundTaskStopFailureText(it),
                        tone = PoracodeBannerTone.Danger,
                    )
                }
            }

            presentation.command?.let { command ->
                Text(stringResource(R.string.rich_chat_command), style = MaterialTheme.typography.labelMedium, color = colors.muted)
                SelectionContainer {
                    Text(
                        command,
                        style = MaterialTheme.typography.bodySmall.copy(fontFamily = GeistMono),
                        color = colors.foreground,
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 200.dp)
                            .verticalScroll(rememberScrollState())
                            .testTag("background-task-command"),
                    )
                }
            }

            Text(stringResource(R.string.rich_chat_background_task_output), style = MaterialTheme.typography.labelMedium, color = colors.muted)
            when {
                outputAction == null || !outputListed || !canOperate ->
                    Text(
                        stringResource(R.string.rich_chat_background_task_output_unavailable),
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.muted,
                    )
                readBlockedFailure != null ->
                    Text(
                        richChatFailureText(readBlockedFailure)
                            ?: stringResource(R.string.rich_chat_background_task_output_unavailable),
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.muted,
                    )
                visibleOutput == null || visibleOutput is RichChatBackgroundTaskOutput.Loading ->
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp, color = colors.accent)
                        Text(
                            stringResource(R.string.rich_chat_background_task_output_loading),
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                        )
                    }
                visibleOutput is RichChatBackgroundTaskOutput.Failed ->
                    BackgroundTaskOutputFailure(
                        failure = visibleOutput.failure,
                        onRetry = { retryVersion += 1 },
                    )
                visibleOutput is RichChatBackgroundTaskOutput.Ready ->
                    BackgroundTaskOutputTail(visibleOutput)
            }
        }
    }
}

@Composable
private fun BackgroundTaskOutputFailure(
    failure: RichChatOperationFailure,
    onRetry: () -> Unit,
) {
    val message = if (failure == RichChatOperationFailure.InvalidResponse) {
        stringResource(R.string.rich_chat_background_task_output_read_failed)
    } else {
        richChatFailureText(failure)
            ?: stringResource(R.string.rich_chat_background_task_output_read_failed)
    }
    PoracodeStatusBanner(
        message = message,
        tone = PoracodeBannerTone.Danger,
        actionLabel = stringResource(R.string.rich_chat_retry),
        onAction = onRetry,
        modifier = Modifier.testTag("background-task-output-retry"),
    )
}

@Composable
private fun BackgroundTaskOutputTail(output: RichChatBackgroundTaskOutput.Ready) {
    val colors = PoracodeTheme.colors
    if (output.truncated) {
        val bytes = remember(output.totalBytes) {
            NumberFormat.getIntegerInstance().format(output.totalBytes)
        }
        Text(
            stringResource(R.string.rich_chat_background_task_output_truncated, bytes),
            style = MaterialTheme.typography.bodySmall,
            color = colors.muted,
        )
    }
    if (output.output.isEmpty()) {
        Text(
            stringResource(R.string.rich_chat_background_task_no_output),
            style = MaterialTheme.typography.bodySmall,
            color = colors.muted,
        )
        return
    }
    SelectionContainer {
        Text(
            output.output,
            style = MaterialTheme.typography.bodySmall.copy(fontFamily = GeistMono),
            color = colors.foreground,
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 240.dp)
                .verticalScroll(rememberScrollState())
                .testTag("background-task-output"),
        )
    }
}

@Composable
internal fun rememberRichChatBackgroundTaskDetails(
    runtime: RichChatSessionRuntime,
    state: RichChatControllerState,
    actionIds: List<String>?,
    canOperate: Boolean,
    screenScope: CoroutineScope,
): (BackgroundTask) -> Unit {
    var selectedId by rememberSaveable(state.selection?.threadId, state.selection?.host?.key) {
        mutableStateOf<String?>(null)
    }
    val selected = state.backgroundTasks?.firstOrNull { it.taskId == selectedId }
    LaunchedEffect(selectedId, state.backgroundTasks) {
        if (selectedId != null && selected == null) selectedId = null
    }
    selected?.let { task ->
        RichChatBackgroundTaskDetailsSheet(
            runtime = runtime, task = task, selection = state.selection,
            actionIds = actionIds, canOperate = canOperate,
            onStopTask = { screenScope.launch { runtime.backgroundTasks.stop(it) } },
            onDismiss = { selectedId = null },
        )
    }
    return { selectedId = it.taskId }
}
