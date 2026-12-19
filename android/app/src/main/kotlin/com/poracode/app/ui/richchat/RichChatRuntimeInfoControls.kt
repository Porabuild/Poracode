package com.poracode.app.ui.richchat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.session.richchat.RichChatDelegatedWatchController
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun RichDelegatedAgentsCard(
    agents: List<RichDelegatedAgentPresentation>,
    watchController: RichChatDelegatedWatchController,
    canStartWatch: Boolean,
    onWatchStarted: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    if (agents.isEmpty()) return
    val colors = PoracodeTheme.colors
    val watchState by watchController.state.collectAsStateWithLifecycle()
    PoracodeCard(modifier = modifier.fillMaxWidth(), verticalSpacing = 10.dp) {
        agents.forEach { agent ->
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                CircularProgressIndicator(
                    Modifier.size(18.dp),
                    strokeWidth = 2.dp,
                    color = colors.accent,
                )
                Column(Modifier.weight(1f)) {
                    Text(agent.title, style = MaterialTheme.typography.titleSmall, color = colors.foreground)
                    Text(
                        delegatedAgentLabel(agent.kind),
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.accent,
                    )
                    if (agent.activityCount > 0) {
                        Text(
                            stringResource(R.string.rich_chat_activity_count, agent.activityCount),
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                        )
                    }
                }
                if (agent.kind != RichDelegatedAgentKind.Workflow) {
                    val watching = watchState.parentItemId == agent.id && watchState.watching
                    val busy = watchState.parentItemId == agent.id &&
                        (watchState.phase == RichChatDelegatedWatchController.Phase.Starting ||
                            watchState.phase == RichChatDelegatedWatchController.Phase.Retrying)
                    PoracodeActionButton(
                        label = stringResource(
                            if (watching) R.string.rich_chat_stop_watching
                            else R.string.rich_chat_watch_live,
                        ),
                        variant = if (watching) PoracodeButtonVariant.Outlined else PoracodeButtonVariant.Tonal,
                        enabled = watching || (!busy && canStartWatch),
                        onClick = {
                            watchController.toggle(agent.id)
                            if (!watching) onWatchStarted()
                        },
                    )
                }
            }
        }
    }
}

@Composable
internal fun RichAuthenticationRequiredCard(
    agentStatus: AgentStatusEntry,
    onOpenAgentSettings: () -> Unit,
    modifier: Modifier = Modifier,
) {
    PoracodeStatusBanner(
        title = stringResource(R.string.rich_chat_sign_in_required),
        message = agentStatus.label.ifBlank { agentStatus.kind },
        tone = PoracodeBannerTone.Warning,
        actionLabel = stringResource(R.string.rich_chat_agent_settings),
        onAction = onOpenAgentSettings,
        modifier = modifier,
    )
}

@Composable
internal fun RichPlanCard(
    plan: RichPlanPresentation,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    var showPlanModal by rememberSaveable { mutableStateOf(false) }
    val planMarkdown = remember(plan.steps) {
        plan.steps.joinToString("\n") { step ->
            val mark = when (step.status) {
                RichPlanStepStatus.Completed -> "x"
                RichPlanStepStatus.InProgress, RichPlanStepStatus.Pending -> " "
            }
            "- [$mark] ${step.text}"
        }
    }
    if (showPlanModal) {
        RichPlanReviewSheet(
            title = stringResource(R.string.rich_chat_plan),
            planMarkdown = planMarkdown,
            onDismiss = { showPlanModal = false },
        )
    }
    PoracodeCard(
        modifier = modifier.fillMaxWidth(),
        title = stringResource(R.string.rich_chat_plan),
        trailing = {
            PoracodeActionButton(
                label = stringResource(R.string.rich_chat_open_plan),
                variant = PoracodeButtonVariant.Outlined,
                onClick = { showPlanModal = true },
            )
        },
    ) {
        plan.steps.forEach { step ->
            val status = planStepStatusLabel(step.status)
            val stepDescription = stringResource(
                R.string.rich_chat_plan_step_description,
                step.text,
                status,
            )
            Row(
                Modifier
                    .fillMaxWidth()
                    .clearAndSetSemantics {
                        contentDescription = stepDescription
                    },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                when (step.status) {
                    RichPlanStepStatus.Completed -> Icon(
                        PoracodeIcons.CheckCircle,
                        contentDescription = null,
                        tint = colors.muted,
                        modifier = Modifier.size(18.dp),
                    )
                    RichPlanStepStatus.InProgress -> CircularProgressIndicator(
                        Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = colors.accent,
                    )
                    RichPlanStepStatus.Pending -> Icon(
                        PoracodeIcons.RadioButtonUnchecked,
                        contentDescription = null,
                        tint = colors.muted,
                        modifier = Modifier.size(18.dp),
                    )
                }
                Text(
                    step.text,
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.bodySmall,
                    color = if (step.status == RichPlanStepStatus.Completed) colors.muted else colors.foreground,
                    textDecoration = if (step.status == RichPlanStepStatus.Completed) {
                        TextDecoration.LineThrough
                    } else {
                        TextDecoration.None
                    },
                )
            }
        }
    }
}

@Composable
internal fun RichErrorsCard(
    errors: List<RichRuntimeErrorPresentation>,
    modifier: Modifier = Modifier,
) {
    if (errors.isEmpty()) return
    val colors = PoracodeTheme.colors
    PoracodeCard(
        modifier = modifier.fillMaxWidth(),
        title = stringResource(R.string.rich_chat_errors),
        icon = PoracodeIcons.ErrorOutline,
        containerColor = colors.danger.copy(alpha = 0.10f),
        borderColor = colors.danger.copy(alpha = 0.28f),
    ) {
        SelectionContainer {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                errors.forEach { error ->
                    Text(
                        error.message,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.foreground,
                    )
                }
            }
        }
    }
}

@Composable
private fun delegatedAgentLabel(kind: RichDelegatedAgentKind): String = stringResource(
    when (kind) {
        RichDelegatedAgentKind.Subagent -> R.string.rich_chat_subagent
        RichDelegatedAgentKind.Crossagent -> R.string.rich_chat_crossagent
        RichDelegatedAgentKind.Workflow -> R.string.rich_chat_workflow
    },
)

@Composable
private fun planStepStatusLabel(status: RichPlanStepStatus): String = stringResource(
    when (status) {
        RichPlanStepStatus.Pending -> R.string.rich_chat_plan_pending
        RichPlanStepStatus.InProgress -> R.string.rich_chat_plan_in_progress
        RichPlanStepStatus.Completed -> R.string.rich_chat_plan_completed
    },
)
