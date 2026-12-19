package com.poracode.app.storage

import java.util.Locale
import org.junit.Assert.assertEquals
import org.junit.Test

class DeviceSettingsPreferencesTest {
    @Test
    fun contentLanguageResolvesTheAppLocaleWithoutSendingAnEnglishInstruction() {
        assertEquals(
            "Spanish",
            ContentLanguage.MatchApp.modelLanguageName(Locale.forLanguageTag("es")),
        )
        assertEquals("Japanese", ContentLanguage.Japanese.modelLanguageName(Locale.ENGLISH))
        assertEquals(
            null,
            ContentLanguage.English.modelLanguageName(Locale.forLanguageTag("tr")),
        )
    }

    @Test
    fun defaultsMatchThePreviouslyReleasedAppearanceAndTerminal() {
        val state = DeviceSettingsPreferences(MemoryStore()).state.value

        assertEquals(DeviceAppearanceMode.System, state.appearanceMode)
        assertEquals(14, state.chatTextSizeSp)
        assertEquals(13, state.agentTerminalTextSizeSp)
        assertEquals(13, state.projectTerminalTextSizeSp)
        assertEquals(HomeShortcut.entries, state.homeShortcutOrder)
        assertEquals(setOf(HomeShortcut.GithubActions), state.hiddenHomeShortcuts)
        assertEquals(ContentLanguage.MatchApp, state.contentLanguage)
        assertEquals(true, state.notificationsEnabled)
        assertEquals(true, state.notificationSoundEnabled)
        assertEquals(true, state.foregroundNotificationsEnabled)
    }

    @Test
    fun choicesPersistAndTerminalSizesAreClamped() {
        val store = MemoryStore()
        val preferences = DeviceSettingsPreferences(store)

        preferences.setAppearanceMode(DeviceAppearanceMode.Dark)
        preferences.setChatTextSizeSp(18)
        preferences.setAgentTerminalTextSizeSp(4)
        preferences.setProjectTerminalTextSizeSp(30)
        preferences.setHomeShortcutVisible(HomeShortcut.GithubActions, false)
        preferences.moveHomeShortcut(HomeShortcut.Schedules, -2)
        preferences.setContentLanguage(ContentLanguage.Japanese)
        preferences.setNotificationSoundEnabled(false)
        preferences.setNotifyDone(false)
        preferences.setTerminalFont(TerminalFontChoice.GeistMono)

        val state = DeviceSettingsPreferences(store).state.value
        assertEquals(DeviceAppearanceMode.Dark, state.appearanceMode)
        assertEquals(18, state.chatTextSizeSp)
        assertEquals(8, state.agentTerminalTextSizeSp)
        assertEquals(20, state.projectTerminalTextSizeSp)
        assertEquals(TerminalFontChoice.GeistMono, state.terminalFont)
        assertEquals(
            listOf(HomeShortcut.Schedules, HomeShortcut.PullRequests, HomeShortcut.GithubActions),
            state.homeShortcutOrder,
        )
        assertEquals(setOf(HomeShortcut.GithubActions), state.hiddenHomeShortcuts)
        assertEquals(ContentLanguage.Japanese, state.contentLanguage)
        assertEquals(false, state.notificationSoundEnabled)
        assertEquals(false, state.notifyDone)
    }

    @Test
    fun versionOneDocumentsMigrateWithoutDroppingExistingPreferences() {
        val state = DeviceSettingsPreferences(
            MemoryStore("""{"version":1,"appearanceMode":"Dark","dynamicColor":false}"""),
        ).state.value

        assertEquals(DeviceAppearanceMode.Dark, state.appearanceMode)
        assertEquals(HomeShortcut.entries, state.homeShortcutOrder)
    }

    @Test
    fun preUpgradeDocumentsWithoutThemeIdLoadAsDefault() {
        // A v2 document written before themeId existed must decode as the default theme.
        val released = """{"version":2,"appearanceMode":"Dark","chatTextSizeSp":16}"""
        val state = DeviceSettingsPreferences(MemoryStore(released)).state.value

        assertEquals("default", state.themeId)
        assertEquals(TerminalFontChoice.SystemMonospace, state.terminalFont)
        assertEquals(emptyList<PinnedSettingsShortcut>(), state.pinnedSettingsShortcuts)
        assertEquals(0, state.sidebarWidthDp)
        assertEquals(0, state.inspectorWidthDp)
    }

    @Test
    fun pinnedSettingsShortcutsAndPanelWidthsPersistAndClamp() {
        val store = MemoryStore()
        val preferences = DeviceSettingsPreferences(store)

        preferences.setPinnedSettingsShortcutVisible(PinnedSettingsShortcut.Usage, true)
        preferences.setPinnedSettingsShortcutVisible(PinnedSettingsShortcut.Appearance, true)
        preferences.setSidebarWidthDp(320)
        preferences.setInspectorWidthDp(999)

        val reloaded = DeviceSettingsPreferences(store).state.value
        assertEquals(
            listOf(PinnedSettingsShortcut.Usage, PinnedSettingsShortcut.Appearance),
            reloaded.pinnedSettingsShortcuts,
        )
        assertEquals(320, reloaded.sidebarWidthDp)
        assertEquals(520, reloaded.inspectorWidthDp)

        preferences.setPinnedSettingsShortcutVisible(PinnedSettingsShortcut.Usage, false)
        assertEquals(
            listOf(PinnedSettingsShortcut.Appearance),
            DeviceSettingsPreferences(store).state.value.pinnedSettingsShortcuts,
        )
    }

    @Test
    fun themeIdPersistsAndReloads() {
        val store = MemoryStore()
        val preferences = DeviceSettingsPreferences(store)

        preferences.setThemeId("dracula")
        assertEquals("dracula", DeviceSettingsPreferences(store).state.value.themeId)

        preferences.setThemeId("default")
        assertEquals("default", DeviceSettingsPreferences(store).state.value.themeId)
    }

    @Test
    fun releasedDocumentsWithTheRetiredDynamicColorFieldKeepEveryOtherPreference() {
        val released = """{"version":2,"appearanceMode":"Light","dynamicColor":false,""" +
            """"chatTextSizeSp":16,"contentLanguage":"German","notifyError":false}"""
        val store = MemoryStore(released)
        val preferences = DeviceSettingsPreferences(store)

        val state = preferences.state.value
        assertEquals(DeviceAppearanceMode.Light, state.appearanceMode)
        assertEquals(16, state.chatTextSizeSp)
        assertEquals(ContentLanguage.German, state.contentLanguage)
        assertEquals(false, state.notifyError)

        preferences.setNotifyDone(false)
        assertEquals(false, store.value.orEmpty().contains("dynamicColor"))
        assertEquals(DeviceAppearanceMode.Light, DeviceSettingsPreferences(store).state.value.appearanceMode)
    }

    @Test
    fun openGithubPullRequestsDefaultsOnPersistsAndUpgradesFromOlderDocuments() {
        val store = MemoryStore()
        val preferences = DeviceSettingsPreferences(store)
        assertEquals(true, preferences.state.value.openGithubPullRequestsInPoracode)

        preferences.setOpenGithubPullRequestsInPoracode(false)
        assertEquals(
            false,
            DeviceSettingsPreferences(store).state.value.openGithubPullRequestsInPoracode,
        )

        val preUpgrade = DeviceSettingsPreferences(
            MemoryStore("""{"version":2,"appearanceMode":"Dark","notifyError":false}"""),
        ).state.value
        assertEquals(true, preUpgrade.openGithubPullRequestsInPoracode)
    }

    @Test
    fun futureDocumentIsNeverOverwritten() {
        val future = """{"version":3,"appearanceMode":"Dark","unknown":true}"""
        val store = MemoryStore(future)
        val preferences = DeviceSettingsPreferences(store)

        preferences.setAppearanceMode(DeviceAppearanceMode.Light)

        assertEquals(future, store.value)
    }

    @Test
    fun corruptAndOlderDocumentsCanBeReplacedByFirstExplicitChoice() {
        listOf("not-json", """{"version":0}""").forEach { raw ->
            val store = MemoryStore(raw)
            DeviceSettingsPreferences(store).setAppearanceMode(DeviceAppearanceMode.Dark)

            assertEquals(
                DeviceAppearanceMode.Dark,
                DeviceSettingsPreferences(store).state.value.appearanceMode,
            )
        }
    }

    @Test
    fun usageDisplayModeDefaultsToUsedPersistsAndFallsBackOnUnknownWireValue() {
        val store = MemoryStore()
        val preferences = DeviceSettingsPreferences(store)
        assertEquals(UsageDisplayMode.Used, preferences.state.value.usageDisplayMode)

        preferences.setUsageDisplayMode(UsageDisplayMode.Remaining)
        assertEquals(UsageDisplayMode.Remaining, preferences.state.value.usageDisplayMode)

        val reloaded = DeviceSettingsPreferences(store)
        assertEquals(UsageDisplayMode.Remaining, reloaded.state.value.usageDisplayMode)

        val preUpgradeStore = MemoryStore(
            """{"version":2,"appearanceMode":"Dark","terminalFont":"geist-mono"}""",
        )
        assertEquals(
            UsageDisplayMode.Used,
            DeviceSettingsPreferences(preUpgradeStore).state.value.usageDisplayMode,
        )

        val unknownStore = MemoryStore(
            """{"version":2,"usageDisplayMode":"unexpected-mode"}""",
        )
        assertEquals(
            UsageDisplayMode.Used,
            DeviceSettingsPreferences(unknownStore).state.value.usageDisplayMode,
        )
    }

    @Test
    fun appearanceShellTogglesDefaultPersistAndUpgradeFromOlderDocuments() {
        val store = MemoryStore()
        val preferences = DeviceSettingsPreferences(store)
        assertEquals(false, preferences.state.value.colorfulProjectBadges)
        assertEquals(true, preferences.state.value.translucentSidebar)

        preferences.setColorfulProjectBadges(true)
        preferences.setTranslucentSidebar(false)

        val reloaded = DeviceSettingsPreferences(store).state.value
        assertEquals(true, reloaded.colorfulProjectBadges)
        assertEquals(false, reloaded.translucentSidebar)

        val preUpgrade = DeviceSettingsPreferences(
            MemoryStore("""{"version":2,"appearanceMode":"Dark"}"""),
        ).state.value
        assertEquals(false, preUpgrade.colorfulProjectBadges)
        assertEquals(true, preUpgrade.translucentSidebar)
    }

    private class MemoryStore(initial: String? = null) : DeviceSettingsDocumentStore {
        var value = initial
        override fun read(): String? = value
        override fun write(document: String) { value = document }
    }
}
