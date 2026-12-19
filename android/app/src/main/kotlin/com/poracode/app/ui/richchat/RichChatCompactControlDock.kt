package com.poracode.app.ui.richchat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.chat.RichContextUsage
import com.poracode.app.chat.RichOpenRequest
import com.poracode.app.chat.RichPendingSteer
import com.poracode.app.chat.RichRuntimeItem
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.RemoteGitSummary
import com.poracode.app.model.ThreadConfig
import com.poracode.app.protocol.BackgroundTask
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.richchat.RichChatThreadLease
import com.poracode.app.session.richchat.RichCheckpointState
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch

private data class CompactChipEntry(
    val label: String,
    val icon: ImageVector,
    val danger: Boolean = false,
    val warning: Boolean = false,
)

/**
 * Phone-width control surface: keeps urgent blocking requests and pending steer
 * inline above the composer, while consolidating git, plan, goal, background tasks,
 * agents, errors, context, and provider usage into ONE sleek floating horizontal chip strip.
 */
@Composable
internal fun RichChatCompactControlDock(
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
    modifier: Modifier = Modifier,
    fallbackConfig: ThreadConfig? = null,
    gitSummary: RemoteGitSummary? = null,
    contextUsage: RichContextUsage? = null,
    onGitClick: () -> Unit = {},
    threadKey: String = selection?.threadId.orEmpty(),
    providerUsageControl: @Composable () -> Unit = {},
) {
    val colors = PoracodeTheme.colors
    var showDetails by rememberSaveable(selection?.threadId) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val canResolve = selection?.host?.scopes?.contains("requests:resolve") == true
    val statusChips = compactStatusChips(items, agentStatus, backgroundTasks)

    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (requests.isNotEmpty() || pendingSteer != null) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .heightIn(max = 240.dp)
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 12.dp, vertical = 2.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                RichRequestCards(
                    requests = requests,
                    resolving = false,
                    enabled = canResolve && !busy,
                    onResolve = { resolution -> scope.launch { runtime.chat.resolveRequest(resolution) } },
                )
                pendingSteer?.let {
                    CompactPendingSteerRow(
                        pending = it,
                        enabled = canOperate && !busy,
                        onOpenDetails = { showDetails = true },
                        onClear = { scope.launch { runtime.chat.clearSteer() } },
                    )
                }
            }
        }
        RichChatCompactInfoRow(
            gitSummary = gitSummary,
            contextUsage = contextUsage,
            onGitClick = onGitClick,
            threadKey = threadKey,
            modifier = Modifier.padding(bottom = 4.dp),
            providerUsageControl = providerUsageControl,
            leadingChips = {
                statusChips.forEach { chip ->
                    CompactFloatingStatusChip(
                        label = chip.label,
                        icon = chip.icon,
                        tint = when {
                            chip.danger -> colors.danger
                            chip.warning -> colors.warning
                            else -> null
                        },
                        onClick = { showDetails = true },
                    )
                }
                if (projectLocation != null && selection != null && checkpointState.checkpoints.isNotEmpty()) {
                    CompactFloatingStatusChip(
                        label = stringResource(R.string.rich_chat_checkpoints),
                        icon = PoracodeIcons.History,
                        onClick = { showDetails = true },
                    )
                }
            },
        )
    }

    if (showDetails) {
        PoracodeSheet(
            onDismissRequest = { showDetails = false },
            title = stringResource(R.string.rich_chat_composer_controls),
        ) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
            ) {
                RichChatControlPanel(
                    runtime = runtime,
                    items = items,
                    agentStatus = agentStatus,
                    requests = requests,
                    pendingSteer = pendingSteer,
                    backgroundTasks = backgroundTasks,
                    sessionActionIds = sessionActionIds,
                    onOpenBackgroundTask = onOpenBackgroundTask,
                    showBackgroundTasks = true,
                    checkpointState = checkpointState,
                    projectLocation = projectLocation,
                    selection = selection,
                    config = config,
                    fallbackConfig = fallbackConfig,
                    canOperate = canOperate,
                    busy = busy,
                    onOpenAgentSettings = onOpenAgentSettings,
                    onDelegatedWatchStarted = { showDetails = false },
                    modifier = Modifier.padding(bottom = 16.dp),
                )
            }
        }
    }
}

@Composable
internal fun CompactPendingSteerRow(
    pending: RichPendingSteer,
    enabled: Boolean,
    onOpenDetails: () -> Unit,
    onClear: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    PoracodeCard(Modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    stringResource(R.string.rich_chat_pending_steer),
                    style = MaterialTheme.typography.labelLarge,
                    color = colors.foreground,
                )
                Text(
                    pending.prompt,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                    maxLines = 2,
                )
            }
            PoracodeActionButton(
                label = stringResource(R.string.rich_chat_edit_steer),
                variant = PoracodeButtonVariant.Tonal,
                enabled = enabled,
                onClick = onOpenDetails,
            )
            PoracodeActionButton(
                label = stringResource(R.string.rich_chat_clear_steer),
                variant = PoracodeButtonVariant.Outlined,
                enabled = enabled,
                onClick = onClear,
            )
        }
    }
}

@Composable
private fun compactStatusChips(
    items: List<RichRuntimeItem>,
    agentStatus: AgentStatusEntry?,
    backgroundTasks: List<BackgroundTask>,
): List<CompactChipEntry> = buildList {
    val errors = RichChatRuntimeInfo.recentErrors(items)
    if (RichChatRuntimeInfo.authenticationRequired(agentStatus, errors)) {
        add(CompactChipEntry(stringResource(R.string.rich_chat_sign_in_required), PoracodeIcons.WarningAmber, warning = true))
    }
    if (RichChatRuntimeInfo.visibleRecentErrors(errors, agentStatus).isNotEmpty()) {
        add(CompactChipEntry(stringResource(R.string.rich_chat_errors), PoracodeIcons.ErrorOutline, danger = true))
    }
    if (backgroundTasks.isNotEmpty()) {
        add(
            CompactChipEntry(
                "${stringResource(R.string.rich_chat_background_tasks)} (${backgroundTasks.size})",
                PoracodeIcons.Layers,
            ),
        )
    }
    val delegated = RichChatRuntimeInfo.liveDelegatedAgents(items)
    if (delegated.isNotEmpty()) {
        add(CompactChipEntry(stringResource(R.string.rich_chat_activity_count, delegated.size), PoracodeIcons.SmartToy))
    }
    if (RichChatUiLogic.latestGoal(items) != null) {
        add(CompactChipEntry(stringResource(R.string.rich_chat_goal), PoracodeIcons.AutoAwesome))
    }
    if (RichChatRuntimeInfo.latestActivePlan(items) != null) {
        add(CompactChipEntry(stringResource(R.string.rich_chat_plan), PoracodeIcons.Checklist))
    }
}
