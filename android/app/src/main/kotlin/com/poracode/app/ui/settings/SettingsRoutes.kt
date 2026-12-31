package com.poracode.app.ui.settings

import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import com.poracode.app.R

internal enum class SettingsRoute {
    DeviceIndex,
    General,
    Appearance,
    Notifications,
    Audio,
    Terminal,
    KeyboardShortcuts,
    ReleaseNotes,
    Diagnostics,
    DesktopIndex,
    Host,
    Agents,
    Crews,
    SessionImport,
    Usage,
    Profile,
    Preferences,
    Memory,
    Git,
    Workspace,
    Threads,
    Search,
    Experimental,
    Plugins,
    Environments,
    GlobalMcp,
    ArchivedThreads,
}

internal fun SettingsPane.route(): SettingsRoute = when (this) {
    SettingsPane.Host -> SettingsRoute.Host
    SettingsPane.Agents -> SettingsRoute.Agents
    SettingsPane.Crews -> SettingsRoute.Crews
    SettingsPane.Usage -> SettingsRoute.Usage
    SettingsPane.Profile -> SettingsRoute.Profile
    SettingsPane.Preferences -> SettingsRoute.Preferences
    SettingsPane.Memory -> SettingsRoute.Memory
    SettingsPane.Git -> SettingsRoute.Git
    SettingsPane.Workspace -> SettingsRoute.Workspace
    SettingsPane.Threads -> SettingsRoute.Threads
    SettingsPane.Search -> SettingsRoute.Search
    SettingsPane.Experimental -> SettingsRoute.Experimental
    SettingsPane.Environments -> SettingsRoute.Environments
}

internal fun SettingsRoute.pane(): SettingsPane? = when (this) {
    SettingsRoute.Host -> SettingsPane.Host
    SettingsRoute.Agents -> SettingsPane.Agents
    SettingsRoute.Crews -> SettingsPane.Crews
    SettingsRoute.Usage -> SettingsPane.Usage
    SettingsRoute.Profile -> SettingsPane.Profile
    SettingsRoute.Preferences -> SettingsPane.Preferences
    SettingsRoute.Memory -> SettingsPane.Memory
    SettingsRoute.Git -> SettingsPane.Git
    SettingsRoute.Workspace -> SettingsPane.Workspace
    SettingsRoute.Threads -> SettingsPane.Threads
    SettingsRoute.Search -> SettingsPane.Search
    SettingsRoute.Experimental -> SettingsPane.Experimental
    SettingsRoute.Environments -> SettingsPane.Environments
    else -> null
}

internal fun SettingsRoute.parent(): SettingsRoute? = when (this) {
    SettingsRoute.DeviceIndex -> null
    SettingsRoute.General,
    SettingsRoute.Appearance,
    SettingsRoute.Notifications,
    SettingsRoute.Audio,
    SettingsRoute.Terminal,
    SettingsRoute.KeyboardShortcuts,
    SettingsRoute.ReleaseNotes,
    SettingsRoute.Diagnostics,
    SettingsRoute.DesktopIndex,
    -> SettingsRoute.DeviceIndex
    else -> SettingsRoute.DesktopIndex
}

internal fun SettingsRoute.depth(): Int = when (this) {
    SettingsRoute.DeviceIndex -> 0
    SettingsRoute.General,
    SettingsRoute.Appearance,
    SettingsRoute.Notifications,
    SettingsRoute.Audio,
    SettingsRoute.Terminal,
    SettingsRoute.KeyboardShortcuts,
    SettingsRoute.ReleaseNotes,
    SettingsRoute.Diagnostics,
    SettingsRoute.DesktopIndex,
    -> 1
    else -> 2
}

internal fun SettingsRoute.isDesktopRoute(): Boolean = when (this) {
    SettingsRoute.DesktopIndex,
    SettingsRoute.Host,
    SettingsRoute.Agents,
    SettingsRoute.Crews,
    SettingsRoute.SessionImport,
    SettingsRoute.Usage,
    SettingsRoute.Profile,
    SettingsRoute.Preferences,
    SettingsRoute.Memory,
    SettingsRoute.Git,
    SettingsRoute.Workspace,
    SettingsRoute.Threads,
    SettingsRoute.Search,
    SettingsRoute.Experimental,
    SettingsRoute.Plugins,
    SettingsRoute.Environments,
    SettingsRoute.GlobalMcp,
    SettingsRoute.ArchivedThreads,
    -> true
    else -> false
}

@Composable
internal fun settingsRouteTitle(route: SettingsRoute): String = stringResource(
    when (route) {
        SettingsRoute.DeviceIndex -> R.string.settings_title
        SettingsRoute.General -> R.string.settings_device_general
        SettingsRoute.Appearance -> R.string.settings_device_appearance
        SettingsRoute.Notifications -> R.string.settings_device_notifications
        SettingsRoute.Audio -> R.string.settings_device_audio
        SettingsRoute.Terminal -> R.string.settings_device_terminal
        SettingsRoute.KeyboardShortcuts -> R.string.settings_keyboard_shortcuts
        SettingsRoute.ReleaseNotes -> R.string.changelog_title
        SettingsRoute.Diagnostics -> R.string.diagnostics_title
        SettingsRoute.DesktopIndex -> R.string.hosts_desktop_settings
        SettingsRoute.Host -> R.string.settings_host_title
        SettingsRoute.Agents -> R.string.settings_agents_title
        SettingsRoute.Crews -> R.string.crews_title
        SettingsRoute.SessionImport -> R.string.session_import_title
        SettingsRoute.Usage -> R.string.settings_usage_title
        SettingsRoute.Profile -> R.string.settings_profile_title
        SettingsRoute.Preferences -> R.string.settings_generation_title
        SettingsRoute.Memory -> R.string.settings_memory_title
        SettingsRoute.Git -> R.string.settings_device_git
        SettingsRoute.Workspace -> R.string.settings_worktrees_title
        SettingsRoute.Threads -> R.string.settings_threads_title
        SettingsRoute.Search -> R.string.settings_search_exclusions_title
        SettingsRoute.Experimental -> R.string.settings_experimental_title
        SettingsRoute.Plugins -> R.string.settings_plugins_title
        SettingsRoute.Environments -> R.string.environments_settings_title
        SettingsRoute.GlobalMcp -> R.string.settings_global_mcp_title
        SettingsRoute.ArchivedThreads -> R.string.archived_threads_title
    },
)
