package com.poracode.app.ui.richchat

import com.poracode.app.chat.RichContentBlock
import com.poracode.app.chat.RichContentDecoder
import com.poracode.app.chat.RichImagePolicy
import com.poracode.app.chat.RichItemTypes
import com.poracode.app.chat.RichPendingSteer
import com.poracode.app.chat.RichRemoteImageRef
import com.poracode.app.chat.RichRuntimeItem
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.RemoteJson
import com.poracode.app.model.RemoteThread
import com.poracode.app.model.ThreadConfig
import com.poracode.app.transport.richchat.RequestResolution
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

data class RichGoalUiState(
    val objective: String,
    val status: String,
    val availableActions: Set<String>,
)

data class UploadedAttachment(
    val name: String,
    val mimeType: String,
    val remotePath: String,
)

sealed interface RichImageSource {
    data class Inline(val value: String, val mimeType: String) : RichImageSource
    data class Local(val path: String) : RichImageSource
    data class Runtime(val ref: RichRemoteImageRef) : RichImageSource
}

/**
 * Stable `beforeId` anchors for queue reordering: the id of the item that
 * will sit AFTER the moved one, or the tail. None means the move is a
 * boundary no-op the caller can skip.
 */
internal sealed interface QueueReorderTarget {
    data class Before(val id: String) : QueueReorderTarget
    data object Tail : QueueReorderTarget
    data object None : QueueReorderTarget
}

internal fun queueMoveUpTarget(
    items: List<RichPendingSteer>,
    index: Int,
): QueueReorderTarget {
    if (index <= 0 || index >= items.size) return QueueReorderTarget.None
    return QueueReorderTarget.Before(items[index - 1].id)
}

internal fun queueMoveDownTarget(
    items: List<RichPendingSteer>,
    index: Int,
): QueueReorderTarget {
    if (index < 0 || index >= items.size - 1) return QueueReorderTarget.None
    val after = index + 2
    return if (after < items.size) QueueReorderTarget.Before(items[after].id) else QueueReorderTarget.Tail
}


object RichChatUiLogic {
    private val preferredStreams = listOf(
        "assistant_text",
        "reasoning_text",
        "plan_text",
        "command_output",
        "file_change_output",
    )

    /** Host-authored source for a background task settled without a report. */
    private const val BACKGROUND_TASK_REPORT_MISSING_MESSAGE =
        "The task ended without a completion report."

    fun generationActive(activeOperations: Set<String>, hasOpenTurn: Boolean): Boolean =
        "send" in activeOperations || hasOpenTurn

    fun itemText(item: RichRuntimeItem): String {
        if (item.type == RichItemTypes.QUESTION_ANSWER) {
            return RichQuestionAnswerPresentation.text(item)
        }
        val streamed = preferredStreams.mapNotNull(item.streams::get)
            .filter(String::isNotBlank)
            .joinToString("\n")
        if (streamed.isNotBlank()) return streamed
        val blocks = RichContentDecoder.decodeMessageContent(item.payload).orEmpty()
        val blockText = blocks.mapNotNull(::blockText).filter(String::isNotBlank)
            .joinToString("\n")
        if (blockText.isNotBlank()) return blockText
        val payload = item.payload as? JsonObject ?: return ""
        return listOf("title", "name", "summary", "message", "command", "path", "result")
            .firstNotNullOfOrNull { key -> payload[key].displayScalar() }
            .orEmpty()
    }

    /**
     * One-line label for a compact activity row: the host-provided title,
     * name, or command when present, otherwise the first line of [itemText].
     */
    fun activityTitle(item: RichRuntimeItem): String {
        val payload = item.payload as? JsonObject
        val named = payload?.let {
            listOf("title", "name", "command", "path", "summary")
                .firstNotNullOfOrNull { key -> it[key].displayScalar()?.takeIf(String::isNotBlank) }
        }
        return (named ?: itemText(item)).lineSequence().firstOrNull { it.isNotBlank() }?.trim().orEmpty()
    }

    /**
     * The host settles a sub-agent task whose run ended without its terminal
     * report by completing the tool row with this exact app-authored error.
     * Generic [itemText] prefers the row's title/name, which would hide it, so
     * the timeline surfaces the localized equivalent for this one canonical
     * payload only. Actual output and provider-authored errors are untouched.
     */
    fun backgroundTaskReportMissing(item: RichRuntimeItem): Boolean {
        if (item.type != RichItemTypes.TOOL_CALL) return false
        val payload = item.payload as? JsonObject ?: return false
        if (payload["status"].displayScalar() != "error") return false
        val result = payload["result"] as? JsonObject ?: return false
        if (result.size != 1) return false
        return result["error"].displayScalar() == BACKGROUND_TASK_REPORT_MISSING_MESSAGE
    }

    /**
     * Display body for a message — streams live text while streaming,
     * otherwise joins TEXT blocks only so typed file paths never duplicate
     * inside the visible prose (they render as cards via [chatFiles]).
     */
    fun messageBody(item: RichRuntimeItem): String {
        val streamed = preferredStreams.mapNotNull(item.streams::get)
            .filter(String::isNotBlank)
            .joinToString("\n")
        if (streamed.isNotBlank()) return streamed
        val cards = chatFiles(item)
        if (cards.isEmpty()) return itemText(item)
        // Only the typed local File blocks rendered as cards leave the prose;
        // every other structured block keeps its existing text form.
        val cardPaths = cards.mapTo(HashSet()) { it.path }
        return RichContentDecoder.decodeMessageContent(item.payload).orEmpty()
            .filter { block ->
                block !is RichContentBlock.File ||
                    block.path !in cardPaths ||
                    block.mimeType?.startsWith("image/", ignoreCase = true) == true
            }
            .mapNotNull(::blockText)
            .filter(String::isNotBlank)
            .joinToString("\n")
    }

    /**
     * Typed `kind:"file"` payloads as download-card refs for ASSISTANT items;
     * user file references keep their existing attachment/prose treatment.
     */
    fun chatFiles(item: RichRuntimeItem): List<com.poracode.app.chat.RichChatFileRef> {
        if (item.type != RichItemTypes.ASSISTANT_MESSAGE) return emptyList()
        return RichContentDecoder.decodeMessageContent(item.payload).orEmpty()
            .filterIsInstance<RichContentBlock.File>()
            .filter { it.mimeType?.startsWith("image/", ignoreCase = true) != true }
            .mapNotNull { block ->
                com.poracode.app.chat.RichChatFilePolicy.typedFileRef(
                    path = block.path,
                    name = block.name,
                )
            }
    }

    fun images(item: RichRuntimeItem): List<RichImageSource> {
        val result = mutableListOf<RichImageSource>()
        for (block in RichContentDecoder.decodeMessageContent(item.payload).orEmpty()) {
            when (block) {
                is RichContentBlock.Image -> {
                    val classification = RichImagePolicy.classify(block.dataUrl)
                    if (classification != null) {
                        result += RichImageSource.Inline(block.dataUrl, classification.mimeType)
                    } else if (!block.path.isNullOrEmpty()) {
                        result += RichImageSource.Local(block.path)
                    }
                }
                is RichContentBlock.File -> if (
                    block.mimeType?.startsWith("image/", ignoreCase = true) == true
                ) {
                    result += RichImageSource.Local(block.path)
                }
                else -> Unit
            }
        }
        collectRemoteRefs(item.payload, result, depth = 0)
        return result.distinctBy(::imageIdentity).take(MAX_IMAGES_PER_ITEM)
    }

    fun latestGoal(items: List<RichRuntimeItem>): RichGoalUiState? {
        val payload = items.asReversed().firstNotNullOfOrNull { item ->
            if (item.type == "goal") item.payload as? JsonObject else null
        } ?: return null
        if (payload.string("action") == "cleared") return null
        val objective = payload.string("objective")
            ?.replace(Regex("\\s+"), " ")
            ?.trim()
            ?.takeIf(String::isNotEmpty)
            ?: return null
        val actions = (payload["availableActions"] as? JsonArray)
            .orEmpty()
            .mapNotNull { it.stringValue() }
            .filter { it in GOAL_ACTIONS }
            .toSet()
        return RichGoalUiState(
            objective = objective,
            status = payload.string("status")?.takeIf(GOAL_STATUSES::contains) ?: "active",
            availableActions = actions,
        )
    }

    fun requestResolution(requestId: JsonPrimitive, optionId: String): RequestResolution =
        requestResolution(requestId, listOf(optionId))

    fun requestResolution(
        requestId: JsonPrimitive,
        optionIds: List<String>,
    ): RequestResolution {
        val selected = optionIds.filter(String::isNotEmpty).distinct()
        require(selected.isNotEmpty()) { "At least one request option is required." }
        return RequestResolution(
            requestId = requestId,
            method = "requestPermission",
            response = buildJsonObject {
                put("optionId", selected.first())
                if (selected.size > 1) {
                    put("optionIds", JsonArray(selected.map(::JsonPrimitive)))
                }
            },
        )
    }

    fun attachmentSegments(attachments: List<UploadedAttachment>): JsonArray? =
        attachments.takeIf(List<UploadedAttachment>::isNotEmpty)?.let { values ->
            JsonArray(
                values.map { attachment ->
                    buildJsonObject {
                        put("kind", "attachment")
                        put("path", attachment.remotePath)
                        put("mimeType", attachment.mimeType)
                    }
                },
            )
        }

    fun checkpointListPayload(threadId: String, location: ProjectLocation): JsonObject =
        buildJsonObject {
            put("threadId", threadId)
            put("projectLocation", projectLocation(location))
        }

    fun checkpointRestorePayload(
        threadId: String,
        checkpointItemId: String,
        location: ProjectLocation,
    ): JsonObject = buildJsonObject {
        put("threadId", threadId)
        put("checkpointItemId", checkpointItemId)
        put("projectLocation", projectLocation(location))
    }

    fun rollbackPayload(
        threadId: String,
        turns: Int,
        config: ThreadConfig?,
    ): JsonObject = buildJsonObject {
        put("threadId", threadId)
        put("numTurns", turns.coerceAtLeast(0))
        config?.let { put("config", it.toJsonObject()) }
    }

    /**
     * The checkpoint anchor for reverting at [userItemId]: the closest
     * assistant item before it, whatever its nesting. Byte-identical to the
     * desktop `findCheckpointBeforeUserMessage` rule (any user message that
     * is not the first item qualifies) and the iOS planner.
     */
    fun revertCheckpointItemId(items: List<RichRuntimeItem>, userItemId: String): String? {
        val userIndex = items.indexOfFirst { it.id == userItemId }
        if (userIndex <= 0) return null
        if (items[userIndex].type != RichItemTypes.USER_MESSAGE) return null
        return items.subList(0, userIndex)
            .lastOrNull { it.type == RichItemTypes.ASSISTANT_MESSAGE }
            ?.id
    }

    /** One-pass eligibility set so per-item rendering never rescans the transcript. */
    fun revertableUserItemIds(items: List<RichRuntimeItem>): Set<String> {
        var lastAssistantId: String? = null
        val ids = mutableSetOf<String>()
        for (item in items) {
            if (item.type == RichItemTypes.ASSISTANT_MESSAGE) {
                lastAssistantId = item.id
            } else if (item.type == RichItemTypes.USER_MESSAGE && lastAssistantId != null) {
                ids += item.id
            }
        }
        return ids
    }

    fun checkpointRevertPayload(threadId: String, checkpointItemId: String): JsonObject =
        buildJsonObject {
            put("threadId", threadId)
            put("checkpointItemId", checkpointItemId)
            put("operationKey", checkpointRevertOperationKey(threadId, checkpointItemId))
        }

    fun checkpointRevertOperationKey(threadId: String, checkpointItemId: String): String =
        "checkpoint-revert.$threadId.$checkpointItemId"

    private fun projectLocation(location: ProjectLocation): JsonObject =
        RemoteJson.encodeToJsonElement(ProjectLocation.serializer(), location).jsonObject

    private fun blockText(block: RichContentBlock): String? = when (block) {
        is RichContentBlock.Text -> block.text
        is RichContentBlock.Skill -> block.invocation
        is RichContentBlock.Mcp -> block.name
        is RichContentBlock.Thread -> "@${block.title}"
        is RichContentBlock.DiffComment -> "${block.path}:${block.lineNumber}\n${block.body}"
        is RichContentBlock.File -> block.name ?: block.path
        is RichContentBlock.Image -> block.name ?: block.path
    }

    private fun collectRemoteRefs(
        value: JsonElement?,
        output: MutableList<RichImageSource>,
        depth: Int,
    ) {
        if (value == null || depth > MAX_IMAGE_DEPTH || output.size >= MAX_IMAGES_PER_ITEM) return
        RichImagePolicy.decodeRemoteRef(value)?.let {
            output += RichImageSource.Runtime(it)
            return
        }
        when (value) {
            is JsonObject -> value.values.forEach { collectRemoteRefs(it, output, depth + 1) }
            is JsonArray -> value.forEach { collectRemoteRefs(it, output, depth + 1) }
            else -> Unit
        }
    }

    private fun imageIdentity(source: RichImageSource): String = when (source) {
        is RichImageSource.Inline -> "inline:${source.value.hashCode()}"
        is RichImageSource.Local -> "local:${source.path}"
        is RichImageSource.Runtime -> "runtime:${source.ref.itemId}:${source.ref.path}"
    }

    private fun JsonObject.string(key: String): String? = get(key).stringValue()

    private fun JsonElement?.stringValue(): String? =
        (this as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.content

    private fun JsonElement?.displayScalar(): String? = when (this) {
        is JsonPrimitive -> content.takeIf(String::isNotBlank)
        else -> null
    }

    private val GOAL_ACTIONS = setOf("edit", "pause", "resume", "clear")
    private val GOAL_STATUSES = setOf(
        "active",
        "paused",
        "budget_limited",
        "complete",
        "failed",
        "cancelled",
    )
    private const val MAX_IMAGES_PER_ITEM = 8
    private const val MAX_IMAGE_DEPTH = 8

    /**
     * Owner identity for live session-action UI: every field that distinguishes
     * "the same live session this thread is showing" — thread row id, provider
     * kind and instance, presentation mode, and the supervisor's `SessionRef`
     * (provider session id + execution identity). A change in any axis means a
     * new owner: local panel state resets and in-flight results are dropped.
     * `status` is deliberately absent — working→idle is the same session.
     */
    fun sessionActionOwnerKey(thread: RemoteThread?): String = listOf(
        thread?.id.orEmpty(),
        thread?.agentKind.orEmpty(),
        thread?.agentInstanceId.orEmpty(),
        thread?.presentationMode.orEmpty(),
        thread?.sessionRef?.providerSessionId.orEmpty(),
        thread?.sessionRef?.executionIdentity.orEmpty(),
    ).joinToString("|")

    /** Units a completed-turn duration may report, coarsest first. */
    enum class RichDurationUnit { Hour, Minute, Second }

    /**
     * iOS `completedTurnDuration` parity: under an hour reports minutes and
     * seconds, an hour or more reports hours and minutes, at most two units,
     * leading zero units dropped. Null below the one-second display floor.
     */
    fun completedTurnDurationParts(milliseconds: Long): List<Pair<Int, RichDurationUnit>>? {
        if (milliseconds < 1_000L) return null
        val totalSeconds = milliseconds / 1_000L
        if (milliseconds >= 3_600_000L) {
            val hours = (totalSeconds / 3_600L).toInt()
            val minutes = ((totalSeconds % 3_600L) / 60L).toInt()
            return buildList {
                add(hours to RichDurationUnit.Hour)
                if (minutes > 0) add(minutes to RichDurationUnit.Minute)
            }
        }
        val minutes = (totalSeconds / 60L).toInt()
        val seconds = (totalSeconds % 60L).toInt()
        return buildList {
            if (minutes > 0) add(minutes to RichDurationUnit.Minute)
            if (seconds > 0 || minutes == 0) add(seconds to RichDurationUnit.Second)
        }
    }

    /**
     * `thread-runtime-truncate` removes everything after the chosen item, so a
     * blank id or the last visible item is never offered (iOS parity).
     */
    fun canTruncate(itemId: String, lastVisibleItemId: String?): Boolean {
        val trimmed = itemId.trim()
        if (trimmed.isEmpty()) return false
        return trimmed != lastVisibleItemId?.trim()
    }

    /** Extract markdown body, secondary args, and result from canonical plan tool calls. */
    fun planToolBody(item: RichRuntimeItem): PlanToolBody? = extractPlanToolBody(item)

    /** Extract markdown body from canonical plan-handoff / plan-review / plan-mode tool calls. */
    fun planToolMarkdown(item: RichRuntimeItem): String? = planToolBody(item)?.markdown
}
