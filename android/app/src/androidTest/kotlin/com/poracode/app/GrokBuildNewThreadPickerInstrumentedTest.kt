package com.poracode.app

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isSelected
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.poracode.app.model.GitStateJsonAdapter
import com.poracode.app.model.PosixProjectLocation
import com.poracode.app.model.RemoteJson
import com.poracode.app.model.RemoteProject
import com.poracode.app.model.threads.ThreadPresentationMode
import com.poracode.app.ui.home.HomeQuickComposeChipRow
import com.poracode.app.ui.home.homeQuickComposeAgentOptions
import com.poracode.app.ui.home.HomeQuickComposeRuntime
import com.poracode.app.ui.home.homeQuickComposeRuntimes
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class GrokBuildNewThreadPickerInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun eachVisibleLaneKeepsTheSameProfileAndItsOwnLaunchConfiguration() {
        val grok = status(
            """{
              "kind":"grok:work","label":"Grok Build Work","installed":true,"authState":"authenticated",
              "capabilities":{"presentationModes":["terminal","gui"]},
              "runtimeVariants":{
                "acp":{"installed":true,"authState":"authenticated","presentationMode":"gui"},
                "sdk":{"installed":true,"authState":"authenticated","presentationMode":"gui"}
              }
            }""",
        )
        val project = RemoteProject(
            id = "fixture",
            name = "Fixture project",
            location = PosixProjectLocation("/fixture"),
            createdAt = "2026-01-01T00:00:00Z",
        )
        val runtimes = homeQuickComposeRuntimes(grok)
        var selected by mutableStateOf(runtimes.first())
        val picks = mutableListOf<HomeQuickComposeRuntime>()
        compose.setContent {
            PoracodeTheme {
                HomeQuickComposeChipRow(
                    project = project,
                    projects = listOf(project),
                    agentOptions = homeQuickComposeAgentOptions(listOf(grok), selected.mode),
                    selectedAgentKind = grok.kind,
                    defaultAgentKind = grok.kind,
                    onProjectSelected = {},
                    onAgentSelected = {},
                    onDismiss = {},
                    runtimes = runtimes,
                    selectedRuntime = selected,
                    onRuntimeSelected = {
                        selected = it
                        picks += it
                    },
                )
            }
        }

        compose.onNodeWithText("Grok Build Work").performClick()
        compose.onNodeWithText("Grok Build Work SDK").assertDoesNotExist()
        compose.onNode(hasText("Grok Build Work") and isSelected()).performClick()
        compose.onNodeWithText("CLI").performClick()
        compose.onNode(hasText("ACP") and hasClickAction()).performClick()
        compose.onNodeWithText("ACP").performClick()
        compose.onNode(hasText("SDK") and hasClickAction()).performClick()
        compose.onNodeWithText("SDK").performClick()
        compose.onNode(hasText("CLI") and hasClickAction()).performClick()
        compose.onNodeWithText("Grok Build Work").assertExists()
        compose.runOnIdle {
            assertEquals(listOf("acp", "sdk", null), picks.map { it.variant })
            assertEquals(listOf(ThreadPresentationMode.Gui, ThreadPresentationMode.Gui, ThreadPresentationMode.Terminal),
                picks.map { it.mode })
        }
    }

    private fun status(raw: String) = checkNotNull(
        GitStateJsonAdapter.decodeAgentStatus(RemoteJson.parseToJsonElement(raw).jsonObject),
    )
}
