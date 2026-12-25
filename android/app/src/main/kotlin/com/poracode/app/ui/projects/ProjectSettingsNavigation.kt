package com.poracode.app.ui.projects

import androidx.annotation.StringRes
import com.poracode.app.R

internal enum class ProjectSettingsPage(@param:StringRes val title: Int) {
    Index(R.string.projects_settings),
    General(R.string.projects_general),
    Worktrees(R.string.projects_worktrees),
    Repositories(R.string.repositories_repositories),
    Actions(R.string.projects_actions),
    Memory(R.string.settings_memory_title),
    Mcp(R.string.settings_global_mcp_title),
    Plugins(R.string.projects_plugins_title),
    Search(R.string.projects_search),
    Notes(R.string.projects_notes),
}
