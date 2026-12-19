package com.poracode.app.ui.settings

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SettingsSecondaryParityResourceTest {
    @Test
    fun secondaryParityResourcesMatchInEverySupportedLocale() {
        val root = projectFile("app/src/main/res")
        val source = values(root.resolve("values/settings_secondary_parity.xml"))
        assertEquals(163, source.size)
        LOCALES.forEach { locale ->
            val file = root.resolve("values-$locale/settings_secondary_parity.xml")
            assertTrue("Missing $locale settings_secondary_parity.xml", file.isFile)
            val localized = values(file)
            assertEquals("Incomplete $locale settings_secondary_parity.xml", source.keys, localized.keys)
            assertFalse(
                "Empty translation in $locale/settings_secondary_parity.xml",
                localized.values.any(String::isBlank),
            )
            PLACEHOLDERS.forEach { (name, tokens) ->
                tokens.forEach { placeholder ->
                    assertTrue(
                        "Missing $placeholder in $locale/$name",
                        localized.getValue(name).contains(placeholder),
                    )
                }
            }
        }
    }

    private fun values(file: File): Map<String, String> = STRING.findAll(file.readText())
        .associate { it.groupValues[1] to it.groupValues[2] }

    private fun projectFile(path: String): File {
        var cursor: File? = File(".").absoluteFile
        while (cursor != null) {
            if (cursor.resolve("settings.gradle.kts").isFile && cursor.resolve("app").isDirectory) {
                return cursor.resolve(path)
            }
            cursor = cursor.parentFile
        }
        error("Cannot locate Android root for $path")
    }

    companion object {
        private val LOCALES = listOf(
            "de", "es", "fr", "ja", "ko", "pl", "pt-rBR", "ru", "tr", "uk", "vi", "zh-rCN",
        )
        private val STRING = Regex("""<string\s+name="([^"]+)"[^>]*>(.*?)</string>""")
        private const val DOLLAR = '$'
        private val PLACEHOLDERS = mapOf(
            "settings_stepper_decrease" to listOf("%1${DOLLAR}s"),
            "settings_stepper_increase" to listOf("%1${DOLLAR}s"),
            "settings_acp_registry_remove_message" to listOf("%1${DOLLAR}s"),
            "settings_acp_registry_action_failed" to listOf("%1${DOLLAR}s"),
            "custom_theme_delete_message" to listOf("%1${DOLLAR}s"),
            "ports_stop_confirm_message" to listOf("%1${DOLLAR}d", "%2${DOLLAR}d"),
            "ports_row_actions_label" to listOf("%1${DOLLAR}d"),
            "diagnostics_exit_summary" to listOf("%1${DOLLAR}s", "%2${DOLLAR}d"),
            "settings_plugins_uninstall_confirm" to listOf("%1${DOLLAR}s"),
            "settings_plugins_toggle_failed" to listOf("%1${DOLLAR}s"),
            "settings_plugins_skills_count" to listOf("%1${DOLLAR}d"),
            "settings_plugins_mcp_count" to listOf("%1${DOLLAR}d"),
            "settings_usage_cost_estimate" to listOf("%1${DOLLAR}s"),
            "ports_port_title" to listOf("%1${DOLLAR}d"),
            "ports_desktop_subtitle" to listOf("%1${DOLLAR}d", "%2${DOLLAR}d"),
            "crews_delete_message" to listOf("%1${DOLLAR}s"),
        )
    }
}
