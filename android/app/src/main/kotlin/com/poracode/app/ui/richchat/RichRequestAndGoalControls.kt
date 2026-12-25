package com.poracode.app.ui.richchat

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.poracode.app.R
import com.poracode.app.chat.RichOpenRequest
import com.poracode.app.chat.RichPendingSteer
import com.poracode.app.chat.RichRequestOption
import com.poracode.app.chat.RichRequestType
import com.poracode.app.chat.RichRuntimeItem
import com.poracode.app.transport.richchat.RequestResolution
import com.poracode.app.transport.richchat.ThreadGoalUpdate
import com.poracode.app.model.repositories.AddRepositoryRequest
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.repositories.AddRepositoryRequestContent
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
fun RichRequestCards(
    requests: List<RichOpenRequest>,
    resolving: Boolean,
    enabled: Boolean,
    onResolve: (RequestResolution) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (requests.isEmpty()) return
    val colors = PoracodeTheme.colors
    Column(modifier, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (!enabled) {
            Text(
                stringResource(R.string.rich_chat_permission_denied),
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
            )
        }
        requests.forEach { request ->
            RichRequestCard(request, resolving || !enabled, onResolve)
        }
    }
}

private fun isNegativeRequestOption(option: RichRequestOption): Boolean {
    val value = "${option.optionId} ${option.label}".lowercase()
    return NEGATIVE_OPTION_TOKENS.any(value::contains)
}

@Composable
private fun RichRequestCard(
    request: RichOpenRequest,
    resolving: Boolean,
    onResolve: (RequestResolution) -> Unit,
) {
    val addRepository = remember(request) { AddRepositoryRequest.parse(request) }
    if (addRepository != null) {
        PoracodeCard {
            AddRepositoryRequestContent(addRepository, enabled = !resolving, onResolve = { optionId ->
                onResolve(RichChatUiLogic.requestResolution(request.id.jsonValue, optionId))
            })
        }
        return
    }
    val colors = PoracodeTheme.colors
    var showDetails by rememberSaveable(request.id.identityKey) { mutableStateOf(false) }
    var showFormSheet by rememberSaveable(request.id.identityKey) { mutableStateOf(false) }
    var showPlanSheet by rememberSaveable(request.id.identityKey) { mutableStateOf(false) }
    val options = request.payload.options ?: listOf(
        RichRequestOption("allow", stringResource(R.string.rich_chat_allow)),
        RichRequestOption("deny", stringResource(R.string.rich_chat_deny)),
    )
    val formModel = remember(request) { RichRequestFormModel.parse(request) }
    val planApproval = remember(request, options) { RichPlanApprovalDetails.extract(request, options) }
    val detailFields = remember(request.payload.details) { PermissionDetailsSummary.parse(request.payload.details) }
    val multiSelect = request.payload.multiSelect == true
    val isQuestion = request.type == RichRequestType.TOOL_USER_INPUT && planApproval == null
    var selectedOptionIds by rememberSaveable(
        request.id.identityKey,
        options.map(RichRequestOption::optionId),
        stateSaver = requestOptionSetSaver,
    ) { mutableStateOf(emptySet()) }

    if (showFormSheet && formModel != null) {
        RichRequestFormSheet(
            request = request,
            model = formModel,
            busy = resolving,
            onResolve = onResolve,
            onDismiss = { showFormSheet = false },
        )
    }
    if (showPlanSheet && planApproval != null) {
        RichPlanReviewSheet(
            title = stringResource(R.string.rich_chat_review_plan),
            planMarkdown = planApproval.planMarkdown,
            planFilePath = planApproval.planFilePath,
            busy = resolving,
            onApprove = {
                onResolve(RichChatUiLogic.requestResolution(request.id.jsonValue, planApproval.approveOptionId))
            },
            onRequestChanges = planApproval.revisionOptionId?.let { revOption ->
                { feedback -> onResolve(buildPlanRevisionResolution(request, revOption, feedback)) }
            },
            onDismiss = { showPlanSheet = false },
        )
    }

    val headerIcon = when {
        planApproval != null -> PoracodeIcons.Checklist
        isQuestion -> PoracodeIcons.Info
        else -> PoracodeIcons.WarningAmber
    }
    val headerIconTint = if (planApproval != null || isQuestion) colors.muted else colors.warning

    PoracodeCard(modifier = Modifier.fillMaxWidth(), verticalSpacing = 8.dp) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = headerIcon,
                contentDescription = stringResource(R.string.rich_chat_requests_title),
                tint = headerIconTint,
                modifier = Modifier.padding(top = 2.dp).size(15.dp),
            )
            Box(
                modifier = Modifier
                    .weight(1f)
                    .heightIn(max = MAX_SUMMARY_HEIGHT_DP.dp)
                    .verticalScroll(rememberScrollState()),
            ) {
                Text(
                    request.payload.summary,
                    style = MaterialTheme.typography.bodyMedium.copy(
                        fontSize = 13.sp,
                        lineHeight = 18.sp,
                        fontWeight = FontWeight.SemiBold,
                    ),
                    color = colors.foreground,
                )
            }
        }
        if (detailFields.isNotEmpty()) {
            Row(
                modifier = Modifier
                    .clip(RoundedCornerShape(PoracodeRadius.chip))
                    .clickable(role = Role.Button) { showDetails = !showDetails }
                    .heightIn(min = 32.dp)
                    .padding(horizontal = 4.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Icon(
                    imageVector = if (showDetails) PoracodeIcons.ExpandMore else PoracodeIcons.KeyboardArrowRight,
                    contentDescription = null,
                    tint = colors.muted,
                    modifier = Modifier.size(14.dp),
                )
                Text(
                    text = stringResource(
                        if (showDetails) R.string.rich_chat_hide_details
                        else R.string.rich_chat_show_details,
                    ),
                    style = PoracodeTextStyles.rowMeta.copy(fontWeight = FontWeight.Medium),
                    color = colors.muted,
                )
            }
            if (showDetails) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(PoracodeRadius.chip))
                        .background(colors.foreground.copy(alpha = 0.04f))
                        .padding(horizontal = 10.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    detailFields.forEach { field ->
                        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                field.label,
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.muted,
                            )
                            Text(
                                field.value,
                                style = if (field.monospace) PoracodeTextStyles.monoMeta else MaterialTheme.typography.bodySmall,
                                color = colors.foreground,
                            )
                        }
                    }
                }
            }
        }
        if (formModel == null && multiSelect) {
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                options.forEach { option ->
                    PoracodeTagChip(
                        text = option.label,
                        selected = option.optionId in selectedOptionIds,
                        enabled = !resolving,
                        onClick = {
                            selectedOptionIds = if (option.optionId in selectedOptionIds) {
                                selectedOptionIds - option.optionId
                            } else {
                                selectedOptionIds + option.optionId
                            }
                        },
                    )
                }
            }
        }
        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (planApproval != null) {
                PoracodeActionButton(
                    label = stringResource(R.string.rich_chat_review_plan),
                    icon = PoracodeIcons.Checklist,
                    variant = PoracodeButtonVariant.Outlined,
                    enabled = !resolving,
                    onClick = { showPlanSheet = true },
                )
            }
            if (formModel != null) {
                PoracodeActionButton(
                    label = stringResource(R.string.rich_chat_form_decline),
                    variant = PoracodeButtonVariant.Outlined,
                    enabled = !resolving,
                    onClick = { onResolve(formModel.buildDeclineResolution(request)) },
                )
                PoracodeActionButton(
                    label = stringResource(R.string.rich_chat_form_open),
                    icon = PoracodeIcons.Edit,
                    variant = PoracodeButtonVariant.Tonal,
                    enabled = !resolving,
                    onClick = { showFormSheet = true },
                )
            } else if (multiSelect) {
                PoracodeActionButton(
                    label = stringResource(R.string.rich_chat_submit),
                    variant = PoracodeButtonVariant.Tonal,
                    enabled = !resolving && selectedOptionIds.isNotEmpty(),
                    onClick = {
                        onResolve(
                            RichChatUiLogic.requestResolution(
                                request.id.jsonValue,
                                options.map(RichRequestOption::optionId)
                                    .filter(selectedOptionIds::contains),
                            ),
                        )
                    },
                )
            } else {
                // Desktop ApprovalActions parity: negative actions sit left (quiet outlined),
                // positive actions sit right (calm tonal pill).
                val orderedOptions = options.filter(::isNegativeRequestOption) +
                    options.filterNot(::isNegativeRequestOption)
                orderedOptions.forEach { option ->
                    val negative = isNegativeRequestOption(option)
                    PoracodeActionButton(
                        label = option.label,
                        variant = if (negative) PoracodeButtonVariant.Outlined else PoracodeButtonVariant.Tonal,
                        enabled = !resolving,
                        onClick = {
                            onResolve(
                                RichChatUiLogic.requestResolution(
                                    request.id.jsonValue,
                                    option.optionId,
                                ),
                            )
                        },
                        modifier = Modifier.testTag("request_option_${option.optionId}"),
                    )
                }
            }
        }
    }
}

@Composable
fun RichGoalCard(
    items: List<RichRuntimeItem>,
    busy: Boolean,
    onUpdate: (ThreadGoalUpdate) -> Unit,
    modifier: Modifier = Modifier,
) {
    val goal = RichChatUiLogic.latestGoal(items) ?: return
    val colors = PoracodeTheme.colors
    var editing by rememberSaveable(goal.objective) { mutableStateOf(false) }
    var draft by rememberSaveable(goal.objective) { mutableStateOf(goal.objective) }
    PoracodeCard(
        modifier = modifier,
        title = stringResource(R.string.rich_chat_goal),
        trailing = {
            Text(
                goalStatusLabel(goal.status),
                style = MaterialTheme.typography.labelSmall,
                color = colors.muted,
            )
        },
    ) {
        Text(goal.objective, style = MaterialTheme.typography.bodyMedium, color = colors.foreground)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            if ("edit" in goal.availableActions) {
                TextButton(onClick = { draft = goal.objective; editing = true }, enabled = !busy) {
                    Text(stringResource(R.string.rich_chat_edit_goal))
                }
            }
            if ("pause" in goal.availableActions) {
                TextButton(onClick = { onUpdate(ThreadGoalUpdate.Pause) }, enabled = !busy) {
                    Text(stringResource(R.string.rich_chat_pause_goal))
                }
            }
            if ("resume" in goal.availableActions) {
                TextButton(onClick = { onUpdate(ThreadGoalUpdate.Resume) }, enabled = !busy) {
                    Text(stringResource(R.string.rich_chat_resume_goal))
                }
            }
            if ("clear" in goal.availableActions) {
                TextButton(onClick = { onUpdate(ThreadGoalUpdate.Clear) }, enabled = !busy) {
                    Text(stringResource(R.string.rich_chat_clear_goal))
                }
            }
        }
    }
    if (editing) {
        AlertDialog(
            onDismissRequest = { if (!busy) editing = false },
            title = { Text(stringResource(R.string.rich_chat_edit_goal)) },
            text = {
                PoracodeTextField(
                    value = draft,
                    onValueChange = { if (it.length <= MAX_GOAL_LENGTH) draft = it },
                    label = { Text(stringResource(R.string.rich_chat_goal_objective)) },
                    minLines = 3,
                    maxLines = 8,
                )
            },
            confirmButton = {
                PoracodeActionButton(
                    label = stringResource(R.string.rich_chat_save),
                    variant = PoracodeButtonVariant.PrimaryNeutral,
                    enabled = !busy && draft.isNotBlank() && draft.trim() != goal.objective,
                    onClick = {
                        editing = false
                        onUpdate(ThreadGoalUpdate.Edit(draft.trim()))
                    },
                )
            },
            dismissButton = {
                TextButton(onClick = { editing = false }, enabled = !busy) {
                    Text(stringResource(R.string.rich_chat_cancel))
                }
            },
        )
    }
}

@Composable
fun RichPendingSteerCard(
    pending: RichPendingSteer?,
    busy: Boolean,
    onSet: (String) -> Unit,
    onClear: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    var editing by rememberSaveable(pending?.id) { mutableStateOf(false) }
    var draft by rememberSaveable(pending?.id) { mutableStateOf(pending?.prompt.orEmpty()) }
    PoracodeCard(
        modifier = modifier,
        title = stringResource(R.string.rich_chat_pending_steer),
    ) {
        if (pending == null) {
            Text(
                stringResource(R.string.rich_chat_no_pending_steer),
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
            )
        } else {
            Text(pending.prompt, style = MaterialTheme.typography.bodyMedium, color = colors.foreground)
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            PoracodeActionButton(
                label = stringResource(
                    if (pending == null) R.string.rich_chat_add_steer
                    else R.string.rich_chat_edit_steer,
                ),
                variant = PoracodeButtonVariant.Tonal,
                enabled = !busy,
                onClick = { draft = pending?.prompt.orEmpty(); editing = true },
            )
            if (pending != null) {
                PoracodeActionButton(
                    label = stringResource(R.string.rich_chat_clear_steer),
                    variant = PoracodeButtonVariant.Outlined,
                    enabled = !busy,
                    onClick = onClear,
                )
            }
        }
    }
    if (editing) {
        AlertDialog(
            onDismissRequest = { if (!busy) editing = false },
            title = { Text(stringResource(R.string.rich_chat_edit_steer)) },
            text = {
                PoracodeTextField(
                    value = draft,
                    onValueChange = { draft = it },
                    label = { Text(stringResource(R.string.rich_chat_steer_message)) },
                    minLines = 3,
                    maxLines = 8,
                )
            },
            confirmButton = {
                PoracodeActionButton(
                    label = stringResource(R.string.rich_chat_save),
                    variant = PoracodeButtonVariant.PrimaryNeutral,
                    enabled = !busy && draft.isNotBlank(),
                    onClick = {
                        editing = false
                        onSet(draft.trim())
                    },
                )
            },
            dismissButton = {
                TextButton(onClick = { editing = false }, enabled = !busy) {
                    Text(stringResource(R.string.rich_chat_cancel))
                }
            },
        )
    }
}

private const val MAX_SUMMARY_HEIGHT_DP = 160
private const val MAX_GOAL_LENGTH = 4_000
private val NEGATIVE_OPTION_TOKENS = listOf("deny", "denied", "decline", "reject", "abort", "cancel", "keep")
private val requestOptionSetSaver = listSaver<Set<String>, String>(
    save = { values -> values.toList() },
    restore = { values -> values.toSet() },
)

@Composable
private fun goalStatusLabel(status: String): String = stringResource(
    when (status) {
        "paused" -> R.string.rich_chat_goal_status_paused
        "budget_limited" -> R.string.rich_chat_goal_status_budget_limited
        "complete" -> R.string.rich_chat_goal_status_complete
        "failed" -> R.string.rich_chat_goal_status_failed
        "cancelled" -> R.string.rich_chat_goal_status_cancelled
        else -> R.string.rich_chat_goal_status_active
    },
)
