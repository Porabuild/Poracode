package com.poracode.app

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.poracode.app.model.settings.HostSettingsPatch
import com.poracode.app.model.settings.HostSettingsSnapshot
import com.poracode.app.session.settings.SettingsHostInformationEntry
import com.poracode.app.session.settings.SettingsOperationFailure
import com.poracode.app.ui.settings.SettingsExperimentalPane
import com.poracode.app.ui.settings.SettingsMutationOutcome
import com.poracode.app.ui.settings.SettingsMutationState
import com.poracode.app.ui.settings.SettingsUiAccess
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class SettingsExperimentalInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    @Test
    fun viewerSeesWhyTheSwitchIsDisabled() {
        show(canWrite = false)
        compose.onNodeWithText(context.getString(R.string.settings_experimental_backend)).assertIsNotEnabled()
        compose.onNodeWithText(context.getString(R.string.settings_write_denied)).assertIsDisplayed()
    }

    @Test
    fun refreshedValueKeepsTheUnconfirmedSaveWarning() {
        show(outcome = SettingsMutationOutcome.Failed(
            SettingsOperationFailure.Remote(null, null, requestMayHaveCommitted = true),
            refreshedAfterAmbiguousResult = true,
        ))
        compose.onNodeWithText(context.getString(R.string.settings_change_uncertain)).assertIsDisplayed()
    }

    @Test
    fun operatorOnlyChangesTheBackend() {
        val patches = mutableListOf<HostSettingsPatch>()
        show(onSave = { patches += it })
        compose.onNodeWithText(context.getString(R.string.settings_experimental_frontend)).assertIsNotEnabled()
        compose.onNodeWithText(context.getString(R.string.settings_experimental_backend)).performClick()
        val expected = HostSettingsPatch.from(buildJsonObject { put("bloodHelpersBackend", "blood") })
        compose.runOnIdle { assertEquals(listOf(expected), patches) }
    }

    private fun show(
        canWrite: Boolean = true,
        outcome: SettingsMutationOutcome? = null,
        onSave: (HostSettingsPatch) -> Unit = { error("Unexpected mutation") },
    ) {
        val access = SettingsUiAccess(
            hasSelection = true,
            compatible = true,
            ready = true,
            online = true,
            canRead = true,
            canWrite = canWrite,
            canManageProjects = false,
        )
        val settings = HostSettingsSnapshot(buildJsonObject {
            put("settings", buildJsonObject {
                put("bloodHelpersBackend", "rust")
                put("bloodFrontend", false)
                put("experimentalRuntime", buildJsonObject {
                    put("requestedBackend", "rust")
                    put("activeBackend", "rust")
                    put("available", true)
                    put("environmentOverride", false)
                    put("frontendAvailable", false)
                })
            })
        })
        compose.setContent {
            PoracodeTheme {
                SettingsExperimentalPane(
                    SettingsHostInformationEntry(settings = settings),
                    access,
                    SettingsMutationState(settingsOutcome = outcome),
                    onSave = onSave,
                    onRetry = {},
                )
            }
        }
    }
}
