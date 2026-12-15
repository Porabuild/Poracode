package com.poracode.app.ui.richchat

import androidx.compose.ui.graphics.vector.ImageVector
import com.poracode.app.chat.RichItemTypes
import com.poracode.app.chat.RichRuntimeItem
import com.poracode.app.model.RemoteJson
import com.poracode.app.ui.theme.PoracodeIcons
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull

data class PlanToolBody(
    val markdown: String,
    val extraArgsJson: String? = null,
    val resultText: String? = null,
)

private val prettyPlanJson: Json = Json(RemoteJson) {
    prettyPrint = true
}

internal val PLAN_TOOL_NAMES = setOf(
    "plan_handoff",
    "plan_review",
    "EnterPlanMode",
    "enter_plan_mode",
    "ExitPlanMode",
    "exit_plan_mode",
)

/** Consume canonical tool hints, never provider names or vendor argument payloads. */
internal fun activityIconKey(item: RichRuntimeItem): String {
    if (item.type !in setOf(RichItemTypes.TOOL_CALL, RichItemTypes.DYNAMIC_TOOL_CALL, RichItemTypes.MCP_TOOL_CALL)) {
        return item.type
    }
    val payload = item.payload as? JsonObject
    fun flag(key: String) = (payload?.get(key) as? JsonPrimitive)
        ?.takeUnless { it.isString }?.booleanOrNull == true
    val serverId = (payload?.get("serverId") as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    if (item.type == RichItemTypes.MCP_TOOL_CALL || !serverId.isNullOrEmpty()) return RichItemTypes.MCP_TOOL_CALL
    if (flag("isSubAgent") || flag("isCrossagent")) return RichItemTypes.COMMAND_EXECUTION
    val name = (payload?.get("name") as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()
    if (name in PLAN_TOOL_NAMES) return RichItemTypes.PLAN
    return when ((payload?.get("kind") as? JsonPrimitive)?.contentOrNull) {
        "read" -> RichItemTypes.IMAGE_VIEW
        "search", "fetch" -> RichItemTypes.WEB_SEARCH
        "edit", "delete", "move" -> RichItemTypes.FILE_CHANGE
        "execute" -> RichItemTypes.COMMAND_EXECUTION
        else -> RichItemTypes.TOOL_CALL
    }
}

internal fun activityIcon(key: String): ImageVector = when (key) {
    RichItemTypes.REASONING -> PoracodeIcons.Brain
    RichItemTypes.COMMAND_EXECUTION -> PoracodeIcons.Terminal
    RichItemTypes.FILE_CHANGE -> PoracodeIcons.Edit
    RichItemTypes.WEB_SEARCH -> PoracodeIcons.SearchCode
    RichItemTypes.IMAGE_VIEW -> PoracodeIcons.Eye
    RichItemTypes.MCP_TOOL_CALL -> PoracodeIcons.SettingsEthernet
    RichItemTypes.PLAN, RichItemTypes.GOAL -> PoracodeIcons.Checklist
    RichItemTypes.ERROR -> PoracodeIcons.ErrorOutline
    RichItemTypes.USER_MESSAGE, RichItemTypes.QUESTION_ANSWER -> PoracodeIcons.MarkChatUnread
    RichItemTypes.ASSISTANT_MESSAGE -> PoracodeIcons.AutoAwesome
    else -> PoracodeIcons.Wrench
}

internal fun extractPlanToolBody(item: RichRuntimeItem): PlanToolBody? {
    if (item.type != RichItemTypes.TOOL_CALL && item.type != RichItemTypes.DYNAMIC_TOOL_CALL) {
        return null
    }
    val payload = item.payload as? JsonObject ?: return null
    val serverId = (payload["serverId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    if (!serverId.isNullOrEmpty()) return null
    fun boolFlag(key: String) = (payload[key] as? JsonPrimitive)?.takeUnless { it.isString }?.content == "true"
    if (boolFlag("isSubAgent") || boolFlag("isCrossagent")) return null
    val name = (payload["name"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim() ?: return null
    if (name !in PLAN_TOOL_NAMES) return null
    val args = payload["args"] ?: return null
    val resultText = formatPlanResult(payload["result"])
    val direct = (args as? JsonPrimitive)?.takeIf { it.isString }?.content
    if (direct != null) {
        val trimmed = direct.takeIf(String::isNotBlank) ?: return null
        return PlanToolBody(markdown = trimmed, extraArgsJson = null, resultText = resultText)
    }
    val argsObj = args as? JsonObject ?: return null
    val keys = if (name in setOf("plan_handoff", "ExitPlanMode", "exit_plan_mode")) {
        listOf("plan", "reason")
    } else {
        listOf("reason", "plan")
    }
    val matchedKey = keys.firstOrNull { key ->
        (argsObj[key] as? JsonPrimitive)?.takeIf { it.isString }?.content?.isNotBlank() == true
    } ?: return null
    val markdown = (argsObj[matchedKey] as? JsonPrimitive)?.content ?: return null
    val rest = argsObj.filterKeys { it != matchedKey }.toSortedMap()
    val extraArgsJson = if (rest.isEmpty()) {
        null
    } else {
        prettyPlanJson.encodeToString(JsonObject.serializer(), JsonObject(rest))
    }
    return PlanToolBody(markdown = markdown, extraArgsJson = extraArgsJson, resultText = resultText)
}

private fun formatPlanResult(result: JsonElement?): String? = when (result) {
    null, is JsonNull -> null
    is JsonPrimitive -> result.content.takeIf(String::isNotBlank)
    else -> prettyPlanJson.encodeToString(JsonElement.serializer(), result).takeIf(String::isNotBlank)
}
