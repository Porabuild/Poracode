package com.poracode.app.ui.richchat

import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.ThreadConfig
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Capability-resolution and configuration-synchronization helpers extracted from
 * [RichChatComposerControlCatalog].
 */
internal object RichChatComposerCapabilities {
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
        "modelFamilies",
    )

    fun resolvedGuiCapabilities(status: AgentStatusEntry, selectedVariant: String? = null): JsonObject {
        if (selectedVariant != null) {
            val variant = ((status.raw["runtimeVariants"] as? JsonObject)?.get(selectedVariant) as? JsonObject)
            return variant?.takeIf { it["presentationMode"].composerStringValue() == "gui" }
                ?.get("capabilities") as? JsonObject ?: JsonObject(emptyMap())
        }
        val resolved = status.capabilities.toMutableMap()
        val presentation = resolved["presentationCapabilities"] as? JsonObject
        val gui = presentation?.get("gui") as? JsonObject
        if (gui != null) {
            scopedKeys.forEach(resolved::remove)
            resolved.putAll(gui)
            resolved.putIfAbsent("models", JsonArray(emptyList()))
            resolved.putIfAbsent("efforts", JsonArray(emptyList()))
            resolved.putIfAbsent("modelEfforts", JsonObject(emptyMap()))
        }
        val runtimeLabel = resolved["runtimeLabel"].composerStringValue()?.lowercase()
        val variants = status.raw["runtimeVariants"] as? JsonObject
        val variant = runtimeLabel?.let { variants?.get(it) as? JsonObject }
        val runtimeCapabilities = variant?.takeIf {
            it["presentationMode"].composerStringValue() == "gui"
        }?.get("capabilities") as? JsonObject
        return runtimeCapabilities ?: JsonObject(resolved)
    }

    fun normalizeOptional(
        current: String?,
        options: List<RichChatComposerOption>,
        preferred: String? = null,
    ): String? {
        if (current == null || options.isEmpty() || options.any { it.id == current }) return current
        return preferred?.takeIf { value -> options.any { it.id == value } }
            ?: options.first().id
    }

    fun stringArray(capabilities: JsonObject, key: String): Set<String> =
        (capabilities[key] as? JsonArray)
            .orEmpty()
            .mapNotNull(JsonElement::composerStringValue)
            .toSet()
}

internal fun synchronizeComposerConfiguration(
    draft: ThreadConfig,
    previousBase: ThreadConfig,
    currentBase: ThreadConfig,
): ThreadConfig = if (draft == previousBase) currentBase else draft

internal fun JsonElement?.composerStringValue(): String? =
    (this as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.content
