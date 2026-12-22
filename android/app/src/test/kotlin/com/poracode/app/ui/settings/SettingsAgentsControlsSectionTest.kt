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

    @Test
    fun collapsesModelFamiliesAndTogglesAllMemberIds() {
        val raw = buildJsonObject {
            put("capabilities", buildJsonObject {
                put("models", buildJsonArray {
                    add(buildJsonObject { put("id", "pair-a"); put("label", "Fusion (A)") })
                    add(buildJsonObject { put("id", "pair-b"); put("label", "Fusion (B)") })
                    add(buildJsonObject { put("id", "solo"); put("label", "Solo") })
                })
                put("modelFamilies", buildJsonArray {
                    add(buildJsonObject {
                        put("model", "pair-a")
                        put("label", "Fusion")
                        put("selectors", buildJsonArray {
                            add(buildJsonObject {
                                put("id", "sidekick")
                                put("labelKey", "modelSelection.sidekick")
                                put("options", buildJsonArray {
                                    add(buildJsonObject { put("id", "a"); put("label", "A") })
                                    add(buildJsonObject { put("id", "b"); put("label", "B") })
                                })
                            })
                        })
                        put("bindings", buildJsonObject {
                            put("effort", "config")
                            put("fast", "config")
                        })
                        put("members", buildJsonArray {
                            add(buildJsonObject {
                                put("model", "pair-a")
                                put("selections", buildJsonObject { put("sidekick", "a") })
                            })
                            add(buildJsonObject {
                                put("model", "pair-b")
                                put("selections", buildJsonObject { put("sidekick", "b") })
                            })
                        })
                    })
                })
            })
        }
        val agent = AgentStatusEntry("devin|posix|", "devin", "Devin", true, null, "authenticated", "posix", "", raw)

        assertEquals(listOf("pair-a" to "Fusion", "solo" to "Solo"), visibilityModelsForAgent(agent))

        val hidden = toggleModelVisibilityJson(null, agent, "pair-a", visible = false)
        assertEquals(
            setOf("pair-a", "pair-b"),
            (hidden["devin"] as JsonArray).map { (it as JsonPrimitive).content }.toSet(),
        )

        val shown = toggleModelVisibilityJson(hidden, agent, "pair-a", visible = true)
        assertEquals(JsonArray(emptyList()), shown["devin"])
    }

    @Test
    fun collapsesZeroSelectorFamiliesAndTogglesAllMemberIds() {
        val raw = buildJsonObject {
            put("capabilities", buildJsonObject {
                put("models", buildJsonArray {
                    add(buildJsonObject { put("id", "variant-reg"); put("label", "Variant Medium") })
                    add(buildJsonObject { put("id", "variant-prio"); put("label", "Variant Priority") })
                    add(buildJsonObject { put("id", "solo"); put("label", "Solo") })
                })
                put("modelFamilies", buildJsonArray {
                    add(buildJsonObject {
                        put("model", "variant-reg")
                        put("label", "Variant")
                        put("selectors", buildJsonArray {})
                        put("bindings", buildJsonObject {
                            put("effort", "config")
                            put("fast", "model")
                        })
                        put("members", buildJsonArray {
                            add(buildJsonObject {
                                put("model", "variant-reg")
                                put("selections", buildJsonObject {})
                                put("fast", false)
                            })
                            add(buildJsonObject {
                                put("model", "variant-prio")
                                put("selections", buildJsonObject {})
                                put("fast", true)
                            })
                        })
                    })
                })
            })
        }
        val agent = AgentStatusEntry("fixture|posix|", "fixture", "Fixture", true, null, "authenticated", "posix", "", raw)

        assertEquals(listOf("variant-reg" to "Variant", "solo" to "Solo"), visibilityModelsForAgent(agent))

        val hidden = toggleModelVisibilityJson(null, agent, "variant-reg", visible = false)
        assertEquals(
            setOf("variant-reg", "variant-prio"),
            (hidden["fixture"] as JsonArray).map { (it as JsonPrimitive).content }.toSet(),
        )

        val shown = toggleModelVisibilityJson(hidden, agent, "variant-reg", visible = true)
        assertEquals(JsonArray(emptyList()), shown["fixture"])
    }

    @Test
    fun excludesAutoDeduplicatesIdsAndUnionsDualSurfaceSharedKey() {
        val raw = buildJsonObject {
            put("capabilities", buildJsonObject {
                put("models", buildJsonArray {
                    add(buildJsonObject { put("id", "auto"); put("label", "Auto") })
                    add(buildJsonObject { put("id", "term-reg"); put("label", "SWE-2.1 Medium") })
                    add(buildJsonObject { put("id", "term-prio"); put("label", "SWE-2.1 Priority") })
                    add(buildJsonObject { put("id", "term-old"); put("label", "Old Terminal") })
                    add(buildJsonObject { put("id", "term-old"); put("label", "Old Terminal Dup") })
                })
                put("defaultHiddenModels", buildJsonArray { add(JsonPrimitive("term-old")) })
                put("modelFamilies", buildJsonArray {
                    add(buildJsonObject {
                        put("model", "term-reg")
                        put("label", "SWE-2.1")
                        put("selectors", buildJsonArray {})
                        put("bindings", buildJsonObject {
                            put("effort", "config")
                            put("fast", "model")
                        })
                        put("members", buildJsonArray {
                            add(buildJsonObject { put("model", "term-reg"); put("selections", buildJsonObject {}); put("fast", false) })
                            add(buildJsonObject { put("model", "term-prio"); put("selections", buildJsonObject {}); put("fast", true) })
                        })
                    })
                })
                put("presentationCapabilities", buildJsonObject {
                    put("gui", buildJsonObject {
                        put("models", buildJsonArray {
                            add(buildJsonObject { put("id", "auto"); put("label", "Auto") })
                            add(buildJsonObject { put("id", "gui-reg"); put("label", "SWE-2.1 Medium") })
                            add(buildJsonObject { put("id", "gui-prio"); put("label", "SWE-2.1 Priority") })
                            add(buildJsonObject { put("id", "gui-reg"); put("label", "SWE-2.1 Medium Dup") })
                        })
                        put("modelFamilies", buildJsonArray {
                            add(buildJsonObject {
                                put("model", "gui-reg")
                                put("label", "SWE-2.1")
                                put("selectors", buildJsonArray {})
                                put("bindings", buildJsonObject {
                                    put("effort", "config")
                                    put("fast", "model")
                                })
                                put("members", buildJsonArray {
                                    add(buildJsonObject { put("model", "gui-reg"); put("selections", buildJsonObject {}); put("fast", false) })
                                    add(buildJsonObject { put("model", "gui-prio"); put("selections", buildJsonObject {}); put("fast", true) })
                                })
                            })
                        })
                    })
                })
            })
        }
        val agent = AgentStatusEntry("dual|posix|", "dual", "Dual", true, null, "authenticated", "posix", "", raw)

        assertEquals(listOf("gui-reg" to "SWE-2.1", "term-old" to "Old Terminal"), visibilityModelsForAgent(agent))
        assertEquals(setOf("term-old"), effectiveHiddenModelsForAgent(agent, null))

        val hidden = toggleModelVisibilityJson(null, agent, "gui-reg", visible = false)
        assertEquals(
            setOf("term-old", "gui-reg", "gui-prio", "term-reg", "term-prio"),
            (hidden["dual"] as JsonArray).map { (it as JsonPrimitive).content }.toSet(),
        )
    }
}
