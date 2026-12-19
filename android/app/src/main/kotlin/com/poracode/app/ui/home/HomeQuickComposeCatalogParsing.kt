package com.poracode.app.ui.home

import com.poracode.app.chat.RichPromptSegment
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.RemoteJson
import com.poracode.app.model.RemoteSlashCommand
import com.poracode.app.model.asObjectOrNull
import com.poracode.app.model.stringOrNull
import com.poracode.app.model.threads.ThreadPresentationMode
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** A capability option with a stable host-provided id and a human label. */
internal data class HomeQuickComposeOption(
    val id: String,
    val label: String,
    /** Provider-content pricing text, surfaced verbatim as a muted row hint. */
    val modelDescription: String? = null,
)

/** A host-advertised slash command that can optionally carry a skill segment. */
internal data class HomeQuickComposeSlashCommand(
    val id: String,
    val label: String,
    val description: String?,
    val argumentHint: String?,
    val invocation: String,
    val skill: RichPromptSegment.Skill?,
)

/** A known worktree from the selected project's existing thread history. */
internal data class HomeQuickComposeWorktree(
    val path: String?,
    val branch: String?,
    val isNew: Boolean = false,
)

internal object HomeQuickComposeCatalogParsing {
    private val scopedKeys = setOf(
        "models",
        "efforts",
        "modelEfforts",
        "defaultEffort",
        "modelDefaultEfforts",
        "defaultHiddenModels",
        "contextSizes",
        "modelContextSizes",
        "defaultContextSize",
        "fastModels",
        "thinkingModels",
        "workflowModels",
        "workflowLabel",
        "subProviders",
        "modelSubProvider",
        // Surface-scoped family relations: an override re-declares its own
        // relation, and the root relation never leaks across a surface.
        "modelFamilies",
    )

    fun resolveCapabilities(
        status: AgentStatusEntry,
        presentationMode: ThreadPresentationMode,
        selectedVariant: String?,
    ): JsonObject {
        if (presentationMode == ThreadPresentationMode.Gui && selectedVariant != null) {
            val variants = status.raw["runtimeVariants"] as? JsonObject
            val variant = variants?.get(selectedVariant) as? JsonObject
            return variant?.takeIf { it["presentationMode"]?.stringOrNull() == "gui" }
                ?.get("capabilities") as? JsonObject ?: JsonObject(emptyMap())
        }
        val resolved = status.capabilities.toMutableMap()
        val presentation = resolved["presentationCapabilities"] as? JsonObject
        val scoped = presentation?.get(presentationMode.wireValue) as? JsonObject
        if (scoped != null) {
            scopedKeys.forEach(resolved::remove)
            resolved.putAll(scoped)
            resolved.putIfAbsent("models", JsonArray(emptyList()))
            resolved.putIfAbsent("efforts", JsonArray(emptyList()))
            resolved.putIfAbsent("modelEfforts", JsonObject(emptyMap()))
        }
        val runtimeLabel = resolved["runtimeLabel"]?.stringOrNull()?.lowercase()
        val variants = status.raw["runtimeVariants"] as? JsonObject
        val variant = runtimeLabel?.let { variants?.get(it) as? JsonObject }
        val runtimeCapabilities = variant?.takeIf {
            it["presentationMode"]?.stringOrNull() == presentationMode.wireValue
        }?.get("capabilities") as? JsonObject
        return runtimeCapabilities ?: JsonObject(resolved)
    }

    fun options(
        value: JsonElement?,
        formatId: (String) -> String = ::humanized,
    ): List<HomeQuickComposeOption> =
        (value as? JsonArray).orEmpty().mapNotNull { element ->
            val direct = element.stringOrNull()
            if (!direct.isNullOrBlank()) {
                HomeQuickComposeOption(direct, formatId(direct))
            } else {
                val objectValue = element.asObjectOrNull() ?: return@mapNotNull null
                val id = objectValue["id"]?.stringOrNull()?.takeIf(String::isNotBlank)
                    ?: return@mapNotNull null
                val label = objectValue["label"]?.stringOrNull()?.takeIf(String::isNotBlank)
                    ?: formatId(id)
                HomeQuickComposeOption(
                    id,
                    label,
                    objectValue["description"]?.stringOrNull(),
                )
            }
        }.distinctBy(HomeQuickComposeOption::id)

    fun formatEffortLabel(value: String): String =
        if (value.equals("xhigh", ignoreCase = true)) "Extra High" else humanized(value)

    fun slashCommands(value: JsonElement?): List<HomeQuickComposeSlashCommand> =
        (value as? JsonArray).orEmpty().mapNotNull { element ->
            val objectValue = element.asObjectOrNull() ?: return@mapNotNull null
            val command = runCatching {
                RemoteJson.decodeFromJsonElement(
                    RemoteSlashCommand.serializer(),
                    objectValue,
                )
            }.getOrNull() ?: return@mapNotNull null
            val id = command.id.trim().takeIf(String::isNotEmpty) ?: return@mapNotNull null
            val label = command.label.trim().takeIf(String::isNotEmpty)
                ?: return@mapNotNull null
            val invocation = command.skillInvocation?.trim()?.takeIf(String::isNotEmpty)
                ?: "/$id"
            val skill = command.toSkill()
            HomeQuickComposeSlashCommand(
                id = id,
                label = label,
                description = command.description,
                argumentHint = command.argumentHint,
                invocation = invocation,
                skill = skill,
            )
        }.distinctBy { it.invocation.lowercase() }

    fun RemoteSlashCommand.toSkill(): RichPromptSegment.Skill? {
        val name = skillName?.takeIf(String::isNotEmpty) ?: return null
        val invocation = skillInvocation?.takeIf(String::isNotEmpty) ?: return null
        val provider = skillProvider?.takeIf(String::isNotEmpty) ?: return null
        val scope = skillScope?.takeIf { it == "global" || it == "project" } ?: return null
        return RichPromptSegment.Skill(
            name = name,
            path = skillPath,
            invocation = invocation,
            provider = provider,
            scope = scope,
            pluginId = pluginId,
            pluginName = pluginName,
        )
    }

    fun humanized(value: String): String {
        val parts = value.split('-', '_', '/').filter(String::isNotBlank)
        val versionedAcronym = parts.size > 1 &&
            parts.first().length <= 4 &&
            parts.drop(1).any { it.firstOrNull()?.isDigit() == true }
        return parts.mapIndexed { index, part ->
            if (index == 0 && versionedAcronym) part.uppercase()
            else part.replaceFirstChar(Char::uppercase)
        }.joinToString(" ").ifBlank { value }
    }
}
