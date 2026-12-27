package com.poracode.app.ui.settings

import com.poracode.app.model.settings.HostSettingsSnapshot
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SettingsExperimentalTest {
    private fun status(override: Boolean = false, failed: Boolean = false) = HostSettingsSnapshot(
        buildJsonObject {
            put("settings", buildJsonObject {
                put("bloodHelpersBackend", "blood")
                put("experimentalRuntime", buildJsonObject {
                    put("activeBackend", "rust")
                    put("available", true)
                    put("frontendAvailable", false)
                    put("environmentOverride", override)
                    if (failed) put("fallbackReason", "timeout")
                })
            })
        },
    ).experimentalRuntime()!!

    @Test
    fun separatesSavedChoiceFromRuntimeAndHonorsOverrides() {
        assertTrue(status().needsRestart)
        assertFalse(status().frontendAvailable)
        assertFalse(status(override = true).needsRestart)
        assertFalse(status(failed = true).needsRestart)
        assertEquals("timeout", status(failed = true).fallback)
        assertNull(HostSettingsSnapshot(buildJsonObject { put("settings", buildJsonObject {}) }).experimentalRuntime())
    }

    @Test
    fun exposesExperimentalOnlyWhenOfferedByHost() {
        assertEquals(SettingsRoute.DesktopIndex, SettingsRoute.Experimental.parent())
        assertEquals(SettingsRoute.Experimental, SettingsPane.Experimental.route())
        assertTrue(SettingsSearchIndex.search("blood", false) { "" }.isEmpty())
        assertEquals(
            SettingsSearchTarget.Route(SettingsRoute.Experimental),
            SettingsSearchIndex.search("blood", false, true) { "" }.single().target,
        )
    }
}
