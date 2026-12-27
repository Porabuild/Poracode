package com.poracode.app.ui.settings

import androidx.compose.ui.graphics.vector.ImageVector
import com.poracode.app.R
import com.poracode.app.ui.theme.PoracodeIcons

internal sealed interface SettingsSearchTarget {
    data class Route(val route: SettingsRoute) : SettingsSearchTarget
    data object Workspaces : SettingsSearchTarget
    data object Connections : SettingsSearchTarget
    data object Schedules : SettingsSearchTarget
    data object Integrations : SettingsSearchTarget
    data object Advanced : SettingsSearchTarget
    data object Browser : SettingsSearchTarget
    data object Privacy : SettingsSearchTarget
    data object Support : SettingsSearchTarget
}

internal data class SettingsSearchEntry(
    val target: SettingsSearchTarget,
    val titleRes: Int,
    val icon: ImageVector,
    val keywords: List<String>,
    val requiresEnvironments: Boolean = false,
)

/**
 * Multi-term search across all Device & Desktop settings sections and nested fields,
 * mirroring iOS `NativeSettingsSearch`.
 */
internal object SettingsSearchIndex {
    private val entries: List<SettingsSearchEntry> = listOf(
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.General),
            titleRes = R.string.settings_device_general,
            icon = PoracodeIcons.Settings,
            keywords = listOf("general", "language", "version", "shortcuts", "pinned", "home", "scope", "news", "commit"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Workspaces,
            titleRes = R.string.home_workspaces_title,
            icon = PoracodeIcons.Layers,
            keywords = listOf("workspaces", "groups", "projects", "filter"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.Appearance),
            titleRes = R.string.settings_device_appearance,
            icon = PoracodeIcons.ColorLens,
            keywords = listOf(
                "appearance", "theme", "custom", "dark", "light", "system", "text", "font",
                "size", "color", "colorful", "project", "badges", "translucent", "sidebar",
            ),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Connections,
            titleRes = R.string.settings_connections_title,
            icon = PoracodeIcons.Lan,
            keywords = listOf("connections", "hosts", "paired", "switch", "desktop"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.Notifications),
            titleRes = R.string.settings_device_notifications,
            icon = PoracodeIcons.Notifications,
            keywords = listOf("notifications", "push", "alerts", "sound", "attention"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.Audio),
            titleRes = R.string.settings_device_audio,
            icon = PoracodeIcons.Mic,
            keywords = listOf("audio", "voice", "dictation", "microphone", "speech", "whisper", "hex"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.Terminal),
            titleRes = R.string.settings_device_terminal,
            icon = PoracodeIcons.Terminal,
            keywords = listOf("terminal", "pty", "shell", "font", "size", "collapse", "composer"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.Git),
            titleRes = R.string.settings_device_git,
            icon = PoracodeIcons.Commit,
            keywords = listOf("git", "commit", "merge", "pr", "pull request", "branch", "github", "automation"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.Threads),
            titleRes = R.string.settings_threads_title,
            icon = PoracodeIcons.MarkChatUnread,
            keywords = listOf("threads", "follow-up", "steer", "queue", "archive", "delete", "permission", "idle", "unload"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.KeyboardShortcuts),
            titleRes = R.string.settings_keyboard_shortcuts,
            icon = PoracodeIcons.Keyboard,
            keywords = listOf("keyboard", "shortcuts", "hotkeys", "keybindings", "ctrl", "cmd"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.ReleaseNotes),
            titleRes = R.string.changelog_title,
            icon = PoracodeIcons.Newspaper,
            keywords = listOf("release", "notes", "changelog", "whats new", "updates"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.Diagnostics),
            titleRes = R.string.diagnostics_title,
            icon = PoracodeIcons.ErrorOutline,
            keywords = listOf("diagnostics", "crash", "reports", "logs", "exit"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.Profile),
            titleRes = R.string.settings_profile_title,
            icon = PoracodeIcons.Person,
            keywords = listOf("profile", "account", "activity", "costs", "heatmap"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.Usage),
            titleRes = R.string.settings_usage_title,
            icon = PoracodeIcons.BarChart,
            keywords = listOf("usage", "quota", "display", "remaining", "used", "left", "limits", "tokens", "rate"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Schedules,
            titleRes = R.string.remote_integrations_schedules,
            icon = PoracodeIcons.Schedule,
            keywords = listOf("schedules", "cron", "automation", "timer"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.Preferences),
            titleRes = R.string.settings_generation_title,
            icon = PoracodeIcons.AutoAwesome,
            keywords = listOf("ai", "helpers", "title", "commit", "conflict", "generation"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.Memory),
            titleRes = R.string.settings_memory_title,
            icon = PoracodeIcons.Brain,
            keywords = listOf("memory", "capture", "dream", "sync", "skills", "notes"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.Agents),
            titleRes = R.string.settings_agents_title,
            icon = PoracodeIcons.SmartToy,
            keywords = listOf(
                "agents", "providers", "models", "claude", "codex", "gemini", "opencode",
                "permission", "approval", "trusted", "auto",
            ),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.Crews),
            titleRes = R.string.crews_title,
            icon = PoracodeIcons.Groups,
            keywords = listOf("crews", "team", "helpers", "multi-agent", "lead"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.SessionImport),
            titleRes = R.string.session_import_title,
            icon = PoracodeIcons.Download,
            keywords = listOf("import", "sessions", "cli", "history"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.Plugins),
            titleRes = R.string.settings_plugins_title,
            icon = PoracodeIcons.Inventory2,
            keywords = listOf("plugins", "bundles", "skills", "mcp", "extensions"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Integrations,
            titleRes = R.string.settings_skills_title,
            icon = PoracodeIcons.Extension,
            keywords = listOf("skills", "marketplace", "integrations", "github", "gitlab"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.GlobalMcp),
            titleRes = R.string.settings_global_mcp_title,
            icon = PoracodeIcons.SettingsEthernet,
            keywords = listOf("mcp", "servers", "tools", "oauth"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.Experimental),
            titleRes = R.string.settings_experimental_title,
            icon = PoracodeIcons.Code,
            keywords = listOf("blood", "backend", "frontend", "rust", "runtime"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.Search),
            titleRes = R.string.settings_search_exclusions_title,
            icon = PoracodeIcons.Search,
            keywords = listOf("search", "exclusions", "exclude", "gitignore", "ignore", "files", "glob"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.Environments),
            titleRes = R.string.environments_settings_title,
            icon = PoracodeIcons.Dns,
            keywords = listOf("environments", "ssh", "remote", "servers"),
            requiresEnvironments = true,
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.ArchivedThreads),
            titleRes = R.string.archived_threads_title,
            icon = PoracodeIcons.Archive,
            keywords = listOf("archived", "threads", "history", "closed"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Route(SettingsRoute.Workspace),
            titleRes = R.string.settings_worktrees_title,
            icon = PoracodeIcons.CreateNewFolder,
            keywords = listOf("workspace", "worktrees", "defaults", "storage", "base", "path"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Browser,
            titleRes = R.string.browser_mirror_title,
            icon = PoracodeIcons.Public,
            keywords = listOf("browser", "mirror", "preview", "web"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Advanced,
            titleRes = R.string.advanced_ops_title,
            icon = PoracodeIcons.Build,
            keywords = listOf("advanced", "diagnostics", "logs", "operations"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Privacy,
            titleRes = R.string.settings_privacy,
            icon = PoracodeIcons.PrivacyTip,
            keywords = listOf("privacy", "policy", "legal"),
        ),
        SettingsSearchEntry(
            target = SettingsSearchTarget.Support,
            titleRes = R.string.settings_support,
            icon = PoracodeIcons.SupportAgent,
            keywords = listOf("support", "help", "feedback", "docs"),
        ),
    )

    fun search(
        query: String,
        environmentsAvailable: Boolean,
        offersExperiments: Boolean = false,
        resolveTitle: (Int) -> String,
    ): List<SettingsSearchEntry> {
        val terms = query.trim().lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }
        if (terms.isEmpty()) return emptyList()
        return entries.filter { entry ->
            if (!offersExperiments && entry.target == SettingsSearchTarget.Route(SettingsRoute.Experimental)) return@filter false
            if (entry.requiresEnvironments && !environmentsAvailable) return@filter false
            val title = resolveTitle(entry.titleRes).lowercase()
            val haystack = (entry.keywords + title).joinToString(" ")
            terms.all { term -> haystack.contains(term) }
        }
    }
}
