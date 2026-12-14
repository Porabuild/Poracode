package com.poracode.app.ui.settings

import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.HostRecord
import com.poracode.app.model.settings.AgentStatusesSnapshot
import com.poracode.app.model.settings.HostSettingsSnapshot
import com.poracode.app.model.settings.ProviderUsageSnapshot
import com.poracode.app.protocol.ProtocolConstants
import com.poracode.app.session.AppSession
import com.poracode.app.session.HostUiCatalog
import com.poracode.app.session.settings.SettingsHostLease
import com.poracode.app.transport.RemoteWebSocketClient
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SettingsUiLogicTest {
    @Test
    fun usageCardsPreferOneSignedInReadingPerProfileFromOlderHosts() {
        fun row(id: String, status: String) =
            SettingsProviderUsageRow(id, SettingsUsagePresentation.providerLabel(id), status, null, emptyList())
        val cards = SettingsUsagePresentation.cards(listOf(
            row("grok:work", "auth-missing"),
            row("grok:work@native", "ok"),
            row("cursor:work", "ok"),
            row("grok", "ok"),
            row("cursor", "ok"),
        ))
        assertEquals(listOf("cursor:work", "grok"), cards.map { it.providerId })
        assertEquals(listOf("Grok Build - work", "Grok Build"), cards.map { it.displayName })
    }

    @Test
    fun usageLabelsDistinguishTheGrokBuildProviders() {
        assertEquals("Grok Build", SettingsUsagePresentation.providerLabel("cursor"))
        assertEquals("Grok Build - work", SettingsUsagePresentation.providerLabel("cursor:work"))
        assertEquals("Grok Build", SettingsUsagePresentation.providerLabel("grok"))
        assertEquals("Grok Build - work", SettingsUsagePresentation.providerLabel("grok:work"))
        assertEquals("Grok Build - work (Windows)", SettingsUsagePresentation.providerLabel("grok:work@native"))
    }

    @Test
    fun accessRequiresExactProtocolReadinessAndScopes() {
        assertFalse(SettingsUiAccess.from(null).hasSelection)
        val lease = SettingsHostLease(
            connectionId = HOST_A,
            generation = 7,
            protocolVersion = ProtocolConstants.REMOTE_PROTOCOL_VERSION,
            scopes = setOf("session:read", "session:operate"),
            online = true,
            ready = true,
        )
        assertTrue(SettingsUiAccess.from(lease).canRead)
        assertTrue(SettingsUiAccess.from(lease).canWrite)
        assertFalse(SettingsUiAccess.from(lease.copy(protocolVersion = 2)).canRead)
        assertFalse(SettingsUiAccess.from(lease.copy(online = false)).canRead)
        assertFalse(SettingsUiAccess.from(lease.copy(ready = false)).canWrite)
        assertFalse(SettingsUiAccess.from(lease.copy(scopes = setOf("session:read"))).canWrite)
    }

    @Test
    fun bindingUsesOnlyTheExactlySelectedHostAndSelectedSessionState() {
        val hostA = host(HOST_A, "A", "1.0")
        val hostB = host(HOST_B, "B", "2.0")
        val state = AppSession.UiState(
            phase = AppSession.Phase.Ready,
            socketState = RemoteWebSocketClient.ConnectionState.Online,
            hostCatalog = HostUiCatalog(listOf(hostA, hostB), HOST_B, listOf(HOST_B, HOST_A)),
        )

        val binding = settingsBindingOf(state)!!
        assertEquals(HOST_B, binding.connectionId)
        assertEquals("https://b.example", binding.endpoint)
        assertTrue(binding.online)
        assertEquals("B", settingsMetadataOf(state)?.label)
        assertNull(settingsBindingOf(state.copy(hostCatalog = HostUiCatalog(listOf(hostA)))))
        assertFalse(settingsBindingOf(state.copy(sessionExpired = true))!!.ready)
    }

    @Test
    fun projectionsWhitelistDisplayFieldsAndNeverSurfaceSecrets() {
        val statuses = AgentStatusesSnapshot(
            buildJsonObject {
                put("updatedAt", "now")
                put("windows", buildJsonArray {
                    add(buildJsonObject {
                        put("kind", "codex")
                        put("label", "Codex")
                        put("installed", true)
                        put("authState", "authenticated")
                        put("executablePath", "/private/secret/path")
                        put("loginCommand", "login --token secret-token")
                    })
                })
                put("wsl", buildJsonArray {})
            },
        )
        val usage = ProviderUsageSnapshot(
            buildJsonObject {
                put("fromCache", false)
                put("snapshots", buildJsonArray {
                    add(buildJsonObject {
                        put("providerId", "codex")
                        put("status", "ok")
                        put("authenticatedAs", "private@example.test")
                        put("error", "Bearer secret-token")
                        put("windows", buildJsonArray {})
                    })
                })
            },
        )
        val projection = projectAgents(statuses, usage)
        val rendered = projection.toString()
        assertEquals("Codex", projection.agents.single().label)
        assertFalse(rendered.contains("/private/secret/path"))
        assertFalse(rendered.contains("private@example.test"))
        assertFalse(rendered.contains("secret-token"))

        val settings = HostSettingsSnapshot(
            buildJsonObject {
                put("settings", buildJsonObject {
                    put("titleGenFast", true)
                    put("commitGenFast", false)
                    put("conflictResolverFast", true)
                    put("privateToken", "never-display")
                })
            },
        )
        assertFalse(projectPreferences(settings).toString().contains("never-display"))
    }

    @Test
    fun generationModelPickUsesTheAdvertisedEffortAndFastAvailability() {
        val statuses = AgentStatusesSnapshot(buildJsonObject {
            put("updatedAt", "now")
            put("wsl", buildJsonArray {})
            put("windows", buildJsonArray {
                add(buildJsonObject {
                    put("kind", "fixture")
                    put("label", "Fixture")
                    put("installed", true)
                    put("capabilities", buildJsonObject {
                        put("supportsOneShot", true)
                        put("efforts", buildJsonArray {
                            add("low")
                            add("high")
                        })
                        put("defaultEffort", "low")
                        put("modelEfforts", buildJsonObject {
                            put("quick", buildJsonArray { add("low") })
                            put("no-effort", buildJsonArray {})
                        })
                        put("fastModels", buildJsonArray { add("thorough") })
                    })
                })
            })
        })
        val agent = projectGenerationAgents(statuses, wsl = false, requireOneShot = true).single()
        val draft = SettingsGenerationSlotDraft("fixture", "thorough", "high", fast = true)
        assertEquals(listOf("low", "high"), agent.effortsFor(draft.model))
        assertEquals(draft, draft.selectModel("thorough", agent))
        assertEquals(
            draft.copy(model = "quick", effort = "low", fast = false),
            draft.selectModel("quick", agent),
        )
        assertEquals(
            draft.copy(model = "no-effort", effort = "", fast = false),
            draft.selectModel("no-effort", agent),
        )
    }

    @Test
    fun settingsWritesAreSparseAndProfileColorMatchesRemoteContract() {
        val defaultSlot = SettingsGenerationSlotDraft(
            provider = SettingsGenerationSlotDraft.PROVIDER_AUTO,
            model = "",
            effort = "",
            fast = false,
        )
        val defaultConflict = defaultSlot.copy(
            presentationMode = SettingsGenerationSlotDraft.PRESENTATION_TERMINAL,
        )
        val defaultEnvironment = SettingsGenerationEnvironmentDraft(
            title = defaultSlot,
            commit = defaultSlot,
            conflict = defaultConflict,
        )
        val baseline = SettingsPreferencesDraft(windows = defaultEnvironment, wsl = defaultEnvironment)
        assertNull(baseline.patchFrom(baseline))
        val patch = baseline.copy(
            windows = baseline.windows.copy(commit = defaultSlot.copy(fast = true)),
        ).patchFrom(baseline)!!
        assertEquals("HostSettingsPatch(fields=[commitGenFast])", patch.toString())
        assertTrue(SettingsIdentityDraft("Name", "handle", "#6750A4").isValid)
        assertTrue(SettingsIdentityDraft("Name", "handle", "oklch(0.6 0.14 295)").isValid)
        assertTrue(SettingsIdentityDraft("Name", "@${"h".repeat(40)}", "red").isValid)
        assertFalse(SettingsIdentityDraft("Name", "handle", "x".repeat(65)).isValid)
    }

    @Test
    fun usagePresentationRemainingModeInvertsValuesAndRetainsSeverityTone() {
        val mode = com.poracode.app.storage.UsageDisplayMode.Remaining
        assertEquals(60.0, SettingsUsagePresentation.displayPercent(60.0, com.poracode.app.storage.UsageDisplayMode.Used), 0.001)
        assertEquals(40.0, SettingsUsagePresentation.displayPercent(60.0, mode), 0.001)
        assertEquals(0.0, SettingsUsagePresentation.displayPercent(110.0, mode), 0.001)

        // Severity tone stays tied to consumed percentage even in remaining display mode.
        assertEquals(SettingsUsageTone.Warning, SettingsUsagePresentation.tone(75.0))
        assertEquals(SettingsUsageTone.Danger, SettingsUsagePresentation.tone(95.0))

        val reqWindow = SettingsUsageMeter(
            id = "session-5h",
            label = "Requests",
            usedPercent = 75.0,
            resetsAt = null,
            used = 3.0,
            limit = 5.0,
            unit = "requests",
            currency = null,
        )
        assertEquals("25% · 2 / 5", SettingsUsagePresentation.windowValue(reqWindow, mode))

        val usdWindow = SettingsUsageMeter(
            id = "monthly",
            label = "Spend",
            usedPercent = 25.0,
            resetsAt = null,
            used = 50.0,
            limit = 200.0,
            unit = "usd",
            currency = "USD",
        )
        val mirrorUsdWindow = usdWindow.copy(usedPercent = 75.0, used = 150.0)
        assertEquals(
            SettingsUsagePresentation.windowSecondaryValue(mirrorUsdWindow, com.poracode.app.storage.UsageDisplayMode.Used),
            SettingsUsagePresentation.windowSecondaryValue(usdWindow, mode),
        )

        val uncappedUsd = usdWindow.copy(used = 42.0, limit = null)
        assertEquals(
            SettingsUsagePresentation.windowSecondaryValue(uncappedUsd, com.poracode.app.storage.UsageDisplayMode.Used),
            SettingsUsagePresentation.windowSecondaryValue(uncappedUsd, mode),
        )

        val now = 1_700_000_000_000L
        val fiveHours = 5L * 3_600_000L
        val resetsAt = now + fiveHours / 2
        val lastingWindow = SettingsUsageMeter(
            id = "session-5h",
            label = "Session",
            usedPercent = 30.0,
            resetsAt = resetsAt,
            used = null,
            limit = null,
            unit = "percent",
            currency = null,
        )
        val pace = SettingsUsagePresentation.pace(lastingWindow, now, mode)
        assertEquals(SettingsUsagePace(tone = SettingsUsageTone.Normal, kind = SettingsUsagePace.Kind.ProjectedLeftByReset, percent = 40), pace)

        val runningOutWindow = lastingWindow.copy(usedPercent = 60.0)
        assertEquals(
            SettingsUsagePresentation.pace(runningOutWindow, now, com.poracode.app.storage.UsageDisplayMode.Used),
            SettingsUsagePresentation.pace(runningOutWindow, now, mode),
        )

        for (nonFinite in listOf(Double.NaN, Double.POSITIVE_INFINITY, Double.NEGATIVE_INFINITY)) {
            assertEquals(0.0, SettingsUsagePresentation.displayPercent(nonFinite, com.poracode.app.storage.UsageDisplayMode.Used), 0.001)
            assertEquals(0.0, SettingsUsagePresentation.displayPercent(nonFinite, mode), 0.001)
            val nonFiniteWindow = reqWindow.copy(usedPercent = nonFinite, unit = "percent", used = null, limit = null)
            assertEquals("0%", SettingsUsagePresentation.windowValue(nonFiniteWindow, com.poracode.app.storage.UsageDisplayMode.Used))
            assertEquals("0%", SettingsUsagePresentation.windowValue(nonFiniteWindow, mode))
        }
    }

    private fun host(id: ClientConnectionId, label: String, version: String) = HostRecord(
        connectionId = id,
        desktopId = label.lowercase(),
        label = label,
        httpBaseUrl = "https://${label.lowercase()}.example",
        wsBaseUrl = "wss://${label.lowercase()}.example/ws",
        appVersion = version,
        scopes = listOf("session:read", "session:operate"),
        pairedAtEpochMs = 1,
        protocolVersion = ProtocolConstants.REMOTE_PROTOCOL_VERSION,
    )

    companion object {
        private val HOST_A = ClientConnectionId("11111111-1111-4111-8111-111111111111")
        private val HOST_B = ClientConnectionId("22222222-2222-4222-8222-222222222222")
    }
}
