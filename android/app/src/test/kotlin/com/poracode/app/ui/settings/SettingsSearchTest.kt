package com.poracode.app.ui.settings

import com.poracode.app.R
import org.junit.Assert.assertTrue
import org.junit.Test

class SettingsSearchTest {
    @Test
    fun matchesMultiTermAndNestedKeywords() {
        val hits = SettingsSearchIndex.search("custom theme", environmentsAvailable = true) { id ->
            when (id) {
                R.string.settings_device_appearance -> "Appearance"
                else -> ""
            }
        }
        assertTrue(hits.any { it.target == SettingsSearchTarget.Route(SettingsRoute.Appearance) })
    }

    @Test
    fun hidesEnvironmentsWhenUnavailable() {
        val hidden = SettingsSearchIndex.search("ssh", environmentsAvailable = false) { "" }
        assertTrue(hidden.none { it.target == SettingsSearchTarget.Route(SettingsRoute.Environments) })

        val shown = SettingsSearchIndex.search("ssh", environmentsAvailable = true) { "" }
        assertTrue(shown.any { it.target == SettingsSearchTarget.Route(SettingsRoute.Environments) })
    }

    @Test
    fun findsKeyboardShortcutsAndReleaseNotes() {
        val shortcuts = SettingsSearchIndex.search("hotkey", environmentsAvailable = false) { "" }
        assertTrue(shortcuts.any { it.target == SettingsSearchTarget.Route(SettingsRoute.KeyboardShortcuts) })

        val notes = SettingsSearchIndex.search("changelog", environmentsAvailable = false) { "" }
        assertTrue(notes.any { it.target == SettingsSearchTarget.Route(SettingsRoute.ReleaseNotes) })
    }

    @Test
    fun findsUsageForQuotaDisplayAndRemainingQueries() {
        for (query in listOf("Quota display", "remaining")) {
            val hits = SettingsSearchIndex.search(query, environmentsAvailable = true) { id ->
                when (id) {
                    R.string.settings_usage_title -> "Usage"
                    else -> ""
                }
            }
            assertTrue(hits.any { it.target == SettingsSearchTarget.Route(SettingsRoute.Usage) })
        }
    }

    @Test
    fun findsPluginsSearchExclusionsConnectionsAndAppearanceToggles() {
        val plugins = SettingsSearchIndex.search("plugins", environmentsAvailable = false) { "" }
        assertTrue(plugins.any { it.target == SettingsSearchTarget.Route(SettingsRoute.Plugins) })

        val exclusions = SettingsSearchIndex.search("gitignore", environmentsAvailable = false) { "" }
        assertTrue(exclusions.any { it.target == SettingsSearchTarget.Route(SettingsRoute.Search) })

        val connections = SettingsSearchIndex.search("connections", environmentsAvailable = false) { "" }
        assertTrue(connections.any { it.target == SettingsSearchTarget.Connections })

        for (query in listOf("colorful badges", "translucent sidebar")) {
            val appearance = SettingsSearchIndex.search(query, environmentsAvailable = false) { "" }
            assertTrue(appearance.any { it.target == SettingsSearchTarget.Route(SettingsRoute.Appearance) })
        }
    }

    @Test
    fun findsThreadsWorktreesSkillsAndGitSections() {
        val threads = SettingsSearchIndex.search("follow-up", environmentsAvailable = false) { "" }
        assertTrue(threads.any { it.target == SettingsSearchTarget.Route(SettingsRoute.Threads) })

        val worktrees = SettingsSearchIndex.search("worktrees", environmentsAvailable = false) { "" }
        assertTrue(worktrees.any { it.target == SettingsSearchTarget.Route(SettingsRoute.Workspace) })

        val skills = SettingsSearchIndex.search("skills", environmentsAvailable = false) { "" }
        assertTrue(skills.any { it.target == SettingsSearchTarget.Integrations })

        val git = SettingsSearchIndex.search("automation", environmentsAvailable = false) { "" }
        assertTrue(git.any { it.target == SettingsSearchTarget.Route(SettingsRoute.Git) })
    }
}
