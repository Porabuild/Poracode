package com.poracode.app.ui.settings

import com.poracode.app.model.settings.HostSettingsSnapshot
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SettingsSearchExclusionsDraftTest {
    @Test
    fun projectsIgnoreFlagAndExcludePatternsFromHostSettings() {
        val snapshot = HostSettingsSnapshot(
            buildJsonObject {
                put("settings", buildJsonObject {
                    put("searchUseIgnoreFiles", false)
                    put("searchExclude", buildJsonObject {
                        put("**/dist/**", true)
                        put("node_modules", false)
                    })
                })
            },
        )
        val draft = projectSearchExclusions(snapshot)!!
        assertEquals(false, draft.useIgnoreFiles)
        assertEquals(mapOf("**/dist/**" to true, "node_modules" to false), draft.exclude)
        assertNull(draft.patchFrom(draft))
    }

    @Test
    fun returnsNullWhenHostDoesNotAdvertiseSearchSettings() {
        val snapshot = HostSettingsSnapshot(
            buildJsonObject {
                put("settings", buildJsonObject {
                    put("titleGenFast", true)
                })
            },
        )
        assertNull(projectSearchExclusions(snapshot))
    }

    @Test
    fun patchIncludesOnlyChangedSearchFields() {
        val baseline = SettingsSearchExclusionsDraft(
            useIgnoreFiles = true,
            exclude = mapOf("**/build/**" to true),
        )
        val onlyIgnore = baseline.copy(useIgnoreFiles = false).patchFrom(baseline)!!
        assertEquals("HostSettingsPatch(fields=[searchUseIgnoreFiles])", onlyIgnore.toString())

        val onlyExclude = baseline.copy(
            exclude = baseline.exclude + ("**/dist/**" to true),
        ).patchFrom(baseline)!!
        assertEquals("HostSettingsPatch(fields=[searchExclude])", onlyExclude.toString())
    }
}
