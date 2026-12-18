package com.poracode.app.ui.settings

import com.poracode.app.model.AgentStatusEntry
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Test

class SettingsAgentsControlsSectionTest {

    private fun sampleAgent(
        kind: String = "claude",
        guiVariant: String? = null,
    ): AgentStatusEntry {
        val raw = buildJsonObject {
            put("capabilities", buildJsonObject {
                put("models", buildJsonArray {
                    add(buildJsonObject { put("id", "visible-a"); put("label", "Visible A") })
                    add(buildJsonObject { put("id", "retired-a"); put("label", "Retired A") })
                })
                put("defaultHiddenModels", buildJsonArray { add(JsonPrimitive("retired-a")) })
                if (guiVariant != null) {
                    put("runtimeLabel", guiVariant.uppercase())
                }
            })
            if (guiVariant != null) {
                put("runtimeVariants", buildJsonObject {
                    put(guiVariant, buildJsonObject {
                        put("presentationMode", "gui")
                        put("capabilities", buildJsonObject {
                            put("models", buildJsonArray {
                                add(buildJsonObject { put("id", "visible-a"); put("label", "Visible A") })
                                add(buildJsonObject { put("id", "retired-a"); put("label", "Retired A") })
                            })
                            put("defaultHiddenModels", buildJsonArray { add(JsonPrimitive("retired-a")) })
                        })
                    })
                })
            }
        }
        return AgentStatusEntry("$kind|posix|", kind, kind, true, null, "authenticated", "posix", "", raw)
    }

    @Test
    fun togglingVisibilityRespectsDefaultHiddenModelsAndRetainsEmptyArrayOnShowAll() {
        val claude = sampleAgent()
        assertEquals(setOf("retired-a"), effectiveHiddenModelsForAgent(claude, null))

        // Hiding another model while unset seeds from defaultHiddenModels.
        val afterHide = toggleModelVisibilityJson(null, claude, "visible-a", visible = false)
        assertEquals(
            setOf("retired-a", "visible-a"),
            (afterHide["claude"] as JsonArray).map { (it as JsonPrimitive).content }.toSet(),
        )

        // Unhiding the last hidden model keeps explicit `"claude": []` so defaults don't return.
        val afterShowAll = toggleModelVisibilityJson(
            buildJsonObject { put("claude", buildJsonArray { add(JsonPrimitive("retired-a")) }) },
            claude,
            "retired-a",
            visible = true,
        )
        assertEquals(JsonArray(emptyList()), afterShowAll["claude"])
        assertEquals(emptySet<String>(), effectiveHiddenModelsForAgent(claude, afterShowAll))
    }

    @Test
    fun togglingDeclaredGuiVariantTargetsScopedVisibilityKey() {
        val grok = sampleAgent(kind = "grok", guiVariant = "acp")
        val afterHide = toggleModelVisibilityJson(null, grok, "visible-a", visible = false)
        assertEquals(
            setOf("retired-a", "visible-a"),
            (afterHide["grok-acp"] as JsonArray).map { (it as JsonPrimitive).content }.toSet(),
        )
    }
}
