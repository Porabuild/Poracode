package com.poracode.app.ui.richchat

import android.icu.text.MeasureFormat
import android.icu.text.NumberFormat
import android.icu.util.Measure
import android.icu.util.MeasureUnit
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import com.poracode.app.R
import com.poracode.app.chat.RichCompletedTurn
import com.poracode.app.chat.RichItemTypes
import com.poracode.app.chat.RichRuntimeItem
import com.poracode.app.chat.RichTimelineEntry
import com.poracode.app.chat.RichVisibleTimelineNode
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull
import java.text.DateFormat
import java.util.Date
import java.util.Locale

internal fun timelineEntryItemIds(entry: RichTimelineEntry): List<String> = when (entry) {
    is RichTimelineEntry.Item -> listOf(entry.node.item.id)
    is RichTimelineEntry.Group -> entry.members.map { it.item.id }
}

internal fun timelineEntryAllItemIds(entry: RichTimelineEntry): Set<String> = buildSet {
    fun collectNode(node: RichVisibleTimelineNode) {
        add(node.item.id)
        node.children.forEach { child ->
            when (child) {
                is RichTimelineEntry.Item -> collectNode(child.node)
                is RichTimelineEntry.Group -> child.members.forEach(::collectNode)
            }
        }
    }
    when (entry) {
        is RichTimelineEntry.Item -> collectNode(entry.node)
        is RichTimelineEntry.Group -> entry.members.forEach(::collectNode)
    }
}

internal fun completedTurnTimestamp(
    entry: RichTimelineEntry,
    displayedTurns: List<RichCompletedTurn>,
    formatter: DateFormat,
): String? {
    val itemIds = timelineEntryItemIds(entry)
    val turn = displayedTurns.firstOrNull { it.anchorItemId in itemIds } ?: return null
    val epochMs: Long = (turn.endedAtEpochMs.takeIf { it > 0L } ?: turn.startedAtEpochMs).takeIf { it > 0L } ?: return null
    return formatter.format(Date(epochMs))
}

@Composable
internal fun workedForLabel(
    entry: RichTimelineEntry,
    displayedTurns: List<RichCompletedTurn>,
): String? {
    val itemIds = timelineEntryItemIds(entry)
    val turn = displayedTurns.firstOrNull { it.isDisplayable && it.anchorItemId in itemIds } ?: return null
    val parts = RichChatUiLogic.completedTurnDurationParts(turn.durationMs) ?: return null
    val locale = LocalConfiguration.current.locales[0]
    val formatted = MeasureFormat.getInstance(
        locale,
        MeasureFormat.FormatWidth.NARROW,
        NumberFormat.getIntegerInstance(locale),
    ).formatMeasures(
        *parts.map { (value, unit) ->
            Measure(
                value,
                when (unit) {
                    RichChatUiLogic.RichDurationUnit.Hour -> MeasureUnit.HOUR
                    RichChatUiLogic.RichDurationUnit.Minute -> MeasureUnit.MINUTE
                    RichChatUiLogic.RichDurationUnit.Second -> MeasureUnit.SECOND
                },
            )
        }.toTypedArray(),
    )
    return stringResource(R.string.rich_chat_worked_for, formatted)
}

internal sealed interface RichActivityGroupEntry {
    data class Single(val node: RichVisibleTimelineNode) : RichActivityGroupEntry
    data class MergedFileEdits(
        val path: String,
        val nodes: List<RichVisibleTimelineNode>,
    ) : RichActivityGroupEntry
}

internal const val ACTIVITY_GROUP_PREVIEW_LIMIT = 8

/**
 * Collapses 2+ consecutive leaf `FILE_CHANGE` rows targeting the same path
 * into a single summary entry (`N edits: path`), matching Desktop's timeline
 * activity grouping while preserving every underlying node for expansion.
 */
internal fun collapseConsecutiveFileEdits(
    members: List<RichVisibleTimelineNode>,
): List<RichActivityGroupEntry> {
    if (members.size < 2) return members.map(RichActivityGroupEntry::Single)
    val result = mutableListOf<RichActivityGroupEntry>()
    var index = 0
    while (index < members.size) {
        val current = members[index]
        val path = mergeableFileChangePath(current)
        if (path == null) {
            result += RichActivityGroupEntry.Single(current)
            index += 1
            continue
        }
        val run = mutableListOf(current)
        var next = index + 1
        while (next < members.size && mergeableFileChangePath(members[next]) == path) {
            run += members[next]
            next += 1
        }
        if (run.size >= 2) {
            result += RichActivityGroupEntry.MergedFileEdits(path, run)
        } else {
            result += RichActivityGroupEntry.Single(current)
        }
        index = next
    }
    return result
}

private fun mergeableFileChangePath(node: RichVisibleTimelineNode): String? {
    if (node.children.isNotEmpty() || node.item.type != RichItemTypes.FILE_CHANGE) return null
    val payload = node.item.payload as? JsonObject ?: return null
    return extractFilePath(payload)?.takeIf(String::isNotBlank)
}

internal fun extractToolDiffPreview(item: RichRuntimeItem): Pair<String, String>? {
    if (item.type != RichItemTypes.FILE_CHANGE && item.type != RichItemTypes.TOOL_CALL) return null
    val payload = item.payload as? JsonObject
    val path = payload?.let(::extractFilePath)
        ?: RichChatUiLogic.activityTitle(item).takeIf(String::isNotBlank)
        ?: return null
    val rawDiff = payload?.let { obj ->
        listOf("diff", "unifiedDiff", "patch").firstNotNullOfOrNull { key ->
            obj[key].stringContent()?.takeIf(String::isNotBlank)
        } ?: (obj["result"] as? JsonObject)?.let { res ->
            listOf("diff", "unifiedDiff", "patch").firstNotNullOfOrNull { key ->
                res[key].stringContent()?.takeIf(String::isNotBlank)
            }
        }
    } ?: item.streams["file_change_output"]?.takeIf(::looksLikeUnifiedDiff)
    val diff = rawDiff?.trimEnd()?.takeIf(String::isNotBlank) ?: return null
    return path to diff
}

private fun looksLikeUnifiedDiff(text: String): Boolean {
    if (text.isBlank()) return false
    return text.contains("\n@@ ") || text.startsWith("@@ ") ||
        (text.contains("\n--- ") && text.contains("\n+++ "))
}

internal fun extractActivityDurationLabel(item: RichRuntimeItem): String? {
    val payload = item.payload as? JsonObject ?: return null
    val directMs = listOf("durationMs", "elapsedMs", "duration_ms").firstNotNullOfOrNull { key ->
        (payload[key] as? JsonPrimitive)?.longOrNull
            ?: (payload[key] as? JsonPrimitive)?.doubleOrNull?.toLong()
    }
    val computedMs = directMs ?: run {
        val start = (payload["startedAt"] as? JsonPrimitive)?.longOrNull
            ?: (payload["startedAtMs"] as? JsonPrimitive)?.longOrNull
        val end = (payload["completedAt"] as? JsonPrimitive)?.longOrNull
            ?: (payload["completedAtMs"] as? JsonPrimitive)?.longOrNull
        if (start != null && end != null && end >= start) end - start else null
    }
    val ms = computedMs?.takeIf { it > 0L } ?: return null
    return formatCompactDurationMs(ms)
}

internal fun formatCompactDurationMs(ms: Long): String = when {
    ms < 1_000L -> "${ms}ms"
    ms < 10_000L -> String.format(Locale.US, "%.1fs", ms / 1_000.0)
    ms < 60_000L -> "${ms / 1_000L}s"
    else -> {
        val totalSeconds = ms / 1_000L
        val minutes = totalSeconds / 60L
        val seconds = totalSeconds % 60L
        if (seconds == 0L) "${minutes}m" else "${minutes}m ${seconds}s"
    }
}

/**
 * Extracts unanswered interactive prompts from a `QUESTION_ANSWER` payload so
 * users can submit structured answers inline via [RichAsyncQuestionReplyForm].
 */
internal fun extractInteractiveQuestions(item: RichRuntimeItem): List<AsyncQuestionPrompt> {
    if (item.type != RichItemTypes.QUESTION_ANSWER) return emptyList()
    if (RichQuestionAnswerPresentation.entries(item).isNotEmpty()) return emptyList()
    val payload = item.payload as? JsonObject ?: return emptyList()
    val rawQuestions = payload["questions"] as? JsonArray ?: return emptyList()
    return rawQuestions.mapNotNull { entry ->
        val obj = entry as? JsonObject ?: return@mapNotNull null
        val question = obj["question"].stringContent()?.takeIf(String::isNotBlank) ?: return@mapNotNull null
        val header = obj["header"].stringContent().orEmpty()
        val options = (obj["options"] as? JsonArray).orEmpty().mapNotNull { option ->
            when (option) {
                is JsonPrimitive -> option.content.takeIf(String::isNotBlank)
                is JsonObject -> option["label"].stringContent()?.takeIf(String::isNotBlank)
                    ?: option["title"].stringContent()?.takeIf(String::isNotBlank)
                else -> null
            }
        }
        val multiSelect = (obj["multiSelect"] as? JsonPrimitive)?.booleanOrNull == true
        AsyncQuestionPrompt(
            header = header,
            question = question,
            options = options,
            multiSelect = multiSelect,
        )
    }
}

internal fun applyFindHighlight(
    source: AnnotatedString,
    query: String,
    matchCase: Boolean,
    highlightColor: Color,
): AnnotatedString {
    val needle = query.trim()
    if (needle.isEmpty() || source.text.isEmpty()) return source
    val haystack = source.text
    val ranges = mutableListOf<IntRange>()
    var start = 0
    while (start <= haystack.length - needle.length) {
        val found = haystack.indexOf(needle, startIndex = start, ignoreCase = !matchCase)
        if (found < 0) break
        ranges += found until (found + needle.length)
        start = found + needle.length
    }
    if (ranges.isEmpty()) return source
    return buildAnnotatedString {
        append(source)
        val style = SpanStyle(background = highlightColor)
        ranges.forEach { range ->
            addStyle(style, range.first, range.last + 1)
        }
    }
}

private fun extractFilePath(payload: JsonObject): String? {
    val direct = listOf("path", "filePath", "file_path", "targetPath").firstNotNullOfOrNull { key ->
        payload[key].stringContent()?.takeIf(String::isNotBlank)
    }
    if (direct != null) return direct
    val args = payload["arguments"] as? JsonObject ?: payload["args"] as? JsonObject
    return args?.let { obj ->
        listOf("path", "filePath", "file_path", "target_file").firstNotNullOfOrNull { key ->
            obj[key].stringContent()?.takeIf(String::isNotBlank)
        }
    }
}

private fun JsonElement?.stringContent(): String? =
    (this as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.content
