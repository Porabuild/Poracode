package com.poracode.app.ui.richchat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.chat.RichOpenRequest
import com.poracode.app.chat.RichRequestOption
import com.poracode.app.transport.richchat.RequestResolution
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal data class RichPlanApprovalDetails(
    val planMarkdown: String,
    val planFilePath: String?,
    val approveOptionId: String,
    val revisionOptionId: String?,
) {
    companion object {
        fun extract(
            request: RichOpenRequest,
            options: List<RichRequestOption>,
        ): RichPlanApprovalDetails? {
            val details = request.payload.details as? JsonObject ?: return null
            val toolName = (details["toolName"] as? JsonPrimitive)?.content.orEmpty()
            val input = details["input"] as? JsonObject
            val planText = ((input?.get("plan") as? JsonPrimitive)?.content
                ?: (details["plan"] as? JsonPrimitive)?.content)
                ?.trim()
                ?.takeIf(String::isNotEmpty)
            val planPath = listOf(
                input?.get("planFilePath"),
                input?.get("plan_filename"),
                details["planFilePath"],
                details["plan_filename"],
            ).firstNotNullOfOrNull { (it as? JsonPrimitive)?.content?.trim()?.takeIf(String::isNotEmpty) }
            val isPlanTool = toolName.equals("ExitPlanMode", ignoreCase = true) ||
                toolName.equals("exit_plan_mode", ignoreCase = true)
            if (!isPlanTool && planText == null && planPath == null) return null

            val approveOption = options.firstOrNull { option ->
                val text = "${option.optionId} ${option.label}".lowercase()
                listOf("allow", "approve", "accept", "yes", "proceed").any(text::contains)
            } ?: options.firstOrNull() ?: RichRequestOption("allow", "Allow")
            val revisionOption = options.firstOrNull { option ->
                val text = "${option.optionId} ${option.label}".lowercase()
                listOf("keep", "revise", "revision", "deny", "denied", "decline", "reject", "no").any(text::contains)
            }
            return RichPlanApprovalDetails(
                planMarkdown = planText ?: request.payload.summary,
                planFilePath = planPath,
                approveOptionId = approveOption.optionId,
                revisionOptionId = revisionOption?.optionId,
            )
        }
    }
}

/**
 * Modal sheet for reviewing a thread plan — either inspecting the current plan steps
 * from the Plan card, or approving/requesting changes on an active ExitPlanMode request.
 */
@Composable
internal fun RichPlanReviewSheet(
    title: String,
    planMarkdown: String,
    planFilePath: String? = null,
    busy: Boolean = false,
    onApprove: (() -> Unit)? = null,
    onRequestChanges: ((String) -> Unit)? = null,
    onDismiss: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    var notes by rememberSaveable(title, planMarkdown.hashCode()) { mutableStateOf("") }
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = title,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .imePadding()
                .heightIn(max = 540.dp)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (!planFilePath.isNullOrBlank()) {
                Text(
                    planFilePath,
                    style = PoracodeTextStyles.monoMeta,
                    color = colors.muted,
                )
            }
            RichMarkdownView(planMarkdown)
            if (onApprove != null || onRequestChanges != null) {
                if (onRequestChanges != null) {
                    PoracodeTextField(
                        value = notes,
                        onValueChange = { notes = it },
                        placeholder = { Text(stringResource(R.string.rich_chat_plan_notes_placeholder)) },
                        minLines = 2,
                        maxLines = 5,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (onRequestChanges != null) {
                        PoracodeActionButton(
                            label = stringResource(R.string.rich_chat_request_changes),
                            variant = PoracodeButtonVariant.Outlined,
                            enabled = !busy,
                            onClick = {
                                onRequestChanges(notes.trim())
                                onDismiss()
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                    if (onApprove != null) {
                        PoracodeActionButton(
                            label = stringResource(R.string.rich_chat_approve_plan),
                            variant = PoracodeButtonVariant.PrimaryNeutral,
                            enabled = !busy,
                            onClick = {
                                onApprove()
                                onDismiss()
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
    }
}

internal fun buildPlanRevisionResolution(
    request: RichOpenRequest,
    optionId: String,
    feedback: String,
): RequestResolution = RequestResolution(
    requestId = request.id.jsonValue,
    method = "requestPermission",
    response = buildJsonObject {
        put("optionId", optionId)
        if (feedback.isNotBlank()) {
            put("feedback", feedback)
            put("message", feedback)
        }
    },
)
