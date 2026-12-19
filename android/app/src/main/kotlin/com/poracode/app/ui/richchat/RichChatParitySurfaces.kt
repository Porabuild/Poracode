package com.poracode.app.ui.richchat

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.GeistMono
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

// MARK: - Interactive Async Question-Answer Reply Form (sourceItemId)

data class AsyncQuestionPrompt(
    val header: String,
    val question: String,
    val options: List<String>,
    val multiSelect: Boolean = false,
)

data class AsyncQuestionReplySubmission(
    val sourceItemId: String,
    val answers: Map<String, List<String>>,
    val customText: String,
) {
    fun formattedReplyText(): String = buildList {
        answers.entries.sortedBy { it.key }.forEach { (q, choices) ->
            if (choices.isNotEmpty()) add("- $q: ${choices.joinToString(", ")}")
        }
        customText.trim().takeIf(String::isNotEmpty)?.let(::add)
    }.joinToString("\n")
}

@Composable
internal fun RichAsyncQuestionReplyForm(
    sourceItemId: String,
    questions: List<AsyncQuestionPrompt>,
    onSubmit: (AsyncQuestionReplySubmission) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    val selections = remember(sourceItemId) { mutableStateMapOf<String, Set<String>>() }
    var customText by remember(sourceItemId) { mutableStateOf("") }
    val canSubmit = selections.values.any { it.isNotEmpty() } || customText.isNotBlank()

    PoracodeCard(modifier = modifier.fillMaxWidth()) {
        questions.forEach { q ->
            if (q.header.isNotBlank()) {
                Text(q.header.uppercase(), style = MaterialTheme.typography.labelSmall, color = colors.muted)
            }
            Text(q.question, style = PoracodeTextStyles.rowTitle, fontWeight = FontWeight.Medium, color = colors.foreground)
            q.options.forEach { opt ->
                val current = selections[q.question].orEmpty()
                val checked = opt in current
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clickable {
                            selections[q.question] = if (q.multiSelect) {
                                if (checked) current - opt else current + opt
                            } else {
                                if (checked) emptySet() else setOf(opt)
                            }
                        },
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (q.multiSelect) {
                        Checkbox(checked = checked, onCheckedChange = {
                            selections[q.question] = if (it) current + opt else current - opt
                        })
                    } else {
                        RadioButton(selected = checked, onClick = {
                            selections[q.question] = if (checked) emptySet() else setOf(opt)
                        })
                    }
                    Text(opt, style = MaterialTheme.typography.bodySmall, color = colors.foreground)
                }
            }
        }
        PoracodeTextField(
            value = customText,
            onValueChange = { customText = it },
            placeholder = { Text(stringResource(R.string.rich_chat_async_reply_placeholder)) },
            modifier = Modifier.fillMaxWidth(),
        )
        PoracodeActionButton(
            label = stringResource(R.string.rich_chat_async_reply_send),
            variant = PoracodeButtonVariant.PrimaryNeutral,
            enabled = canSubmit,
            onClick = {
                onSubmit(
                    AsyncQuestionReplySubmission(
                        sourceItemId = sourceItemId,
                        answers = selections.mapValues { it.value.sorted() },
                        customText = customText,
                    ),
                )
            },
        )
    }
}

// MARK: - Tool Presentation Parity Cards (Diff / Command)

@Composable
internal fun RichToolDiffPreviewCard(
    path: String,
    diff: String,
    modifier: Modifier = Modifier,
) {
    var expanded by remember(path) { mutableStateOf(false) }
    val colors = PoracodeTheme.colors
    PoracodeCard(modifier = modifier.fillMaxWidth().clickable { expanded = !expanded }) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                path,
                style = MaterialTheme.typography.labelMedium,
                fontFamily = GeistMono,
                color = colors.foreground,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Icon(
                if (expanded) PoracodeIcons.KeyboardArrowUp else PoracodeIcons.KeyboardArrowDown,
                contentDescription = null,
                tint = colors.muted,
            )
        }
        if (expanded) {
            Column(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
                diff.lines().take(120).forEach { line ->
                    val tint = when {
                        line.startsWith("+") && !line.startsWith("+++") -> colors.success
                        line.startsWith("-") && !line.startsWith("---") -> colors.danger
                        line.startsWith("@@") -> colors.accent
                        else -> colors.foreground
                    }
                    Text(line, style = MaterialTheme.typography.bodySmall, fontFamily = GeistMono, color = tint)
                }
            }
        }
    }
}
