package com.poracode.app.ui.richchat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.chat.RichOpenRequest
import com.poracode.app.chat.RichPendingSteer
import com.poracode.app.chat.RichRuntimeItem
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.ThreadConfig
import com.poracode.app.protocol.BackgroundTask
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.richchat.RichChatThreadLease
import com.poracode.app.session.richchat.RichCheckpointState
import com.poracode.app.transport.richchat.ThreadSteerInput
import kotlinx.coroutines.launch

/**
 * Runtime decision and activity cards for an open rich-chat thread, ordered to match
 * Desktop `ThreadDocksPanel`: urgent alerts (Auth Required, Open Requests, Recent Errors),
 * then active runtime cards (Goal, Plan, Delegated Agents, Background Tasks).
 *
 * Pending Steer and Checkpoints are gated behind [showSteerAndCheckpoints] so the Right
 * Panel Thread Info tab matches Desktop/PWA (which omits both), while the compact phone
 * control sheet can still expose them.
 */
@Composable
internal fun RichChatControlPanel(
    runtime: RichChatSessionRuntime,
    items: List<RichRuntimeItem>,
    agentStatus: AgentStatusEntry?,
    requests: List<RichOpenRequest>,
    pendingSteer: RichPendingSteer?,
    backgroundTasks: List<BackgroundTask>,
    sessionActionIds: List<String>?,
    onOpenBackgroundTask: (BackgroundTask) -> Unit,
    checkpointState: RichCheckpointState,
    projectLocation: ProjectLocation?,
    selection: RichChatThreadLease?,
    config: ThreadConfig?,
    canOperate: Boolean,
    busy: Boolean,
    onOpenAgentSettings: () -> Unit,
    modifier: Modifier,
    /** Fallback config (e.g. composer configuration) when controller config is null. */
    fallbackConfig: ThreadConfig? = null,
    /** The phone dock renders the task section inline; its sheet omits the duplicate. */
    showBackgroundTasks: Boolean = true,
    /** Right Panel Thread Info tab passes false to match Desktop/PWA parity. */
    showSteerAndCheckpoints: Boolean = true,
    /** Center composer already docks blocking requests on Desktop/Tablet; inspector passes false. */
    showOpenRequests: Boolean = true,
    /** Compact sheets dismiss after Watch live so the chat is immediately visible. */
    onDelegatedWatchStarted: () -> Unit = {},
) {
    val scope = rememberCoroutineScope()
    val backgroundTaskStop by runtime.backgroundTasks.stop.collectAsStateWithLifecycle()
    val watchForeground by runtime.foreground.collectAsStateWithLifecycle()
    val watchHost by runtime.hostLease.collectAsStateWithLifecycle()
    val watchSelection by runtime.chat.selection.collectAsStateWithLifecycle()
    val canStartWatch = com.poracode.app.session.richchat.delegatedWatchCanStart(
        foreground = watchForeground,
        selection = watchSelection,
        host = watchHost,
    )
    val effectiveConfig = config ?: fallbackConfig
    val delegatedAgents = RichChatRuntimeInfo.liveDelegatedAgents(items)
    val recentErrors = RichChatRuntimeInfo.recentErrors(items)
    val authenticationRequired = RichChatRuntimeInfo.authenticationRequired(agentStatus, recentErrors)
    val visibleErrors = RichChatRuntimeInfo.visibleRecentErrors(recentErrors, agentStatus)
    val plan = RichChatRuntimeInfo.latestActivePlan(items)
    val hasGoal = RichChatUiLogic.latestGoal(items) != null
    val hasAnyContent = (authenticationRequired && agentStatus != null) ||
        (showOpenRequests && requests.isNotEmpty()) ||
        visibleErrors.isNotEmpty() ||
        hasGoal ||
        plan != null ||
        delegatedAgents.isNotEmpty() ||
        (showBackgroundTasks && backgroundTasks.isNotEmpty()) ||
        showSteerAndCheckpoints
    if (!hasAnyContent) return

    Column(modifier, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (authenticationRequired && agentStatus != null) {
            RichAuthenticationRequiredCard(agentStatus, onOpenAgentSettings)
        }
        if (showOpenRequests) {
            RichRequestCards(
                requests = requests,
                resolving = busy,
                enabled = canOperate && selection?.host?.scopes?.contains("requests:resolve") == true,
                onResolve = { resolution ->
                    scope.launch { runtime.chat.resolveRequest(resolution) }
                },
            )
        }
        RichErrorsCard(visibleErrors)
        RichGoalCard(
            items = items,
            busy = busy || !canOperate,
            onUpdate = { update -> scope.launch { runtime.chat.updateGoal(update) } },
        )
        if (plan != null) RichPlanCard(plan)
        RichDelegatedAgentsCard(
            agents = delegatedAgents,
            watchController = runtime.delegatedWatch,
            canStartWatch = canStartWatch,
            onWatchStarted = onDelegatedWatchStarted,
        )
        if (showBackgroundTasks) {
            RichBackgroundTasksCard(
                tasks = backgroundTasks,
                actionIds = sessionActionIds,
                stopState = backgroundTaskStop,
                selection = selection,
                canOperate = canOperate,
                busy = busy,
                onOpenTask = onOpenBackgroundTask,
                onStopTask = { task -> scope.launch { runtime.backgroundTasks.stop(task) } },
            )
        }
        if (showSteerAndCheckpoints) {
            RichPendingSteerCard(
                pending = pendingSteer,
                busy = busy || !canOperate,
                onSet = { prompt ->
                    (effectiveConfig ?: ThreadConfig()).let { resolved ->
                        scope.launch {
                            runtime.chat.setSteer(ThreadSteerInput(prompt, resolved.toJsonObject()))
                        }
                    }
                },
                onClear = { scope.launch { runtime.chat.clearSteer() } },
            )
            if (projectLocation != null && selection != null) {
                RichCheckpointControls(
                    state = checkpointState,
                    canOperate = canOperate,
                    interactionBusy = busy,
                    onRefresh = {
                        scope.launch {
                            runtime.checkpoints.refresh(
                                RichChatUiLogic.checkpointListPayload(
                                    selection.threadId,
                                    projectLocation,
                                ),
                            )
                        }
                    },
                    onRestore = { checkpoint ->
                        scope.launch {
                            runtime.checkpoints.restore(
                                RichChatUiLogic.checkpointRestorePayload(
                                    selection.threadId,
                                    checkpoint.checkpointItemId,
                                    projectLocation,
                                ),
                            )
                        }
                    },
                    onRollback = {
                        scope.launch {
                            runtime.checkpoints.rollback(
                                RichChatUiLogic.rollbackPayload(selection.threadId, 1, config),
                            )
                        }
                    },
                )
            }
        }
    }
}
