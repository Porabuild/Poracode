package com.poracode.app.ui.home

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.push.PushAvailability
import com.poracode.app.push.PushPermissionCard
import com.poracode.app.push.PushUiState
import com.poracode.app.storage.HomeShortcut
import com.poracode.app.storage.PinnedSettingsShortcut
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetAction
import com.poracode.app.ui.components.PoracodeTone
import com.poracode.app.ui.theme.PoracodeIcons

/**
 * Unified mobile "More" sheet matching PWA `MobileHomeActions.tsx`:
 * Profile, Usage, Connections, Projects, Browser, Ports, Notes, Terminal,
 * configured sidebar shortcuts, and Settings. Multi-host pairing lifecycle
 * belongs in Connections; workspace switching belongs in Filter / Sidebar.
 */
@Composable
internal fun HomeMoreSheet(
    pushState: PushUiState,
    onPushAction: () -> Unit,
    onDismiss: () -> Unit,
    onManageHosts: () -> Unit,
    onManageProjects: () -> Unit,
    onOpenBrowserMirror: () -> Unit,
    onOpenSchedules: () -> Unit,
    onOpenProfile: () -> Unit,
    onOpenUsage: () -> Unit,
    onOpenTerminal: () -> Unit,
    onOpenNotes: () -> Unit,
    onOpenPullRequests: () -> Unit,
    onOpenGithubActions: () -> Unit,
    onManagePorts: () -> Unit,
    onOpenSettings: () -> Unit,
    visibleShortcuts: List<HomeShortcut>,
    pinnedSettingsShortcuts: List<PinnedSettingsShortcut> = emptyList(),
    onOpenPinnedSettings: (PinnedSettingsShortcut) -> Unit = {},
    remoteAvailable: Boolean,
    availableUtilities: Set<HomeProjectUtility>,
) {
    PoracodeSheet(onDismissRequest = onDismiss, title = stringResource(R.string.home_more)) {
        Column(
            Modifier
                .verticalScroll(rememberScrollState())
                .padding(bottom = 12.dp),
        ) {
            if (pushState.availability == PushAvailability.PermissionRequired ||
                pushState.availability == PushAvailability.PermissionDenied
            ) {
                PushPermissionCard(pushState, onPushAction)
            }
            HomeMoreRow(
                R.string.settings_profile_title,
                PoracodeIcons.Person,
                onOpenProfile,
                enabled = remoteAvailable,
            )
            HomeMoreRow(
                R.string.settings_usage_title,
                PoracodeIcons.BarChart,
                onOpenUsage,
                enabled = remoteAvailable,
            )
            HomeMoreRow(R.string.home_connections, PoracodeIcons.Computer, onManageHosts)
            HomeMoreRow(
                R.string.projects_manage_title,
                PoracodeIcons.FolderOpen,
                onManageProjects,
                enabled = remoteAvailable,
            )
            HomeMoreRow(
                R.string.home_more_browser,
                PoracodeIcons.Public,
                onOpenBrowserMirror,
                enabled = remoteAvailable,
            )
            HomeMoreRow(
                R.string.ports_title,
                PoracodeIcons.SettingsEthernet,
                onManagePorts,
                enabled = remoteAvailable,
            )
            HomeMoreRow(
                R.string.projects_notes,
                utilityIcon(HomeProjectUtility.Notes),
                onOpenNotes,
                enabled = HomeProjectUtility.Notes in availableUtilities,
            )
            HomeMoreRow(
                R.string.terminal_title,
                utilityIcon(HomeProjectUtility.Terminal),
                onOpenTerminal,
                enabled = HomeProjectUtility.Terminal in availableUtilities,
            )
            visibleShortcuts.forEach { shortcut ->
                when (shortcut) {
                    HomeShortcut.PullRequests -> HomeMoreRow(
                        R.string.github_pull_requests,
                        utilityIcon(HomeProjectUtility.PullRequests),
                        onOpenPullRequests,
                        enabled = HomeProjectUtility.PullRequests in availableUtilities,
                    )
                    HomeShortcut.GithubActions -> HomeMoreRow(
                        R.string.github_actions,
                        utilityIcon(HomeProjectUtility.GithubActions),
                        onOpenGithubActions,
                        enabled = HomeProjectUtility.GithubActions in availableUtilities,
                    )
                    HomeShortcut.Schedules -> HomeMoreRow(
                        R.string.remote_integrations_schedules,
                        PoracodeIcons.Schedule,
                        onOpenSchedules,
                        enabled = remoteAvailable,
                    )
                }
            }
            pinnedSettingsShortcuts.forEach { shortcut ->
                HomeMoreRow(
                    shortcut.labelRes(),
                    shortcut.icon(),
                    { onOpenPinnedSettings(shortcut) },
                )
            }
            HomeMoreRow(R.string.settings_title, PoracodeIcons.Settings, onOpenSettings)
        }
    }
}

@Composable
private fun HomeMoreRow(
    labelRes: Int,
    icon: ImageVector,
    onClick: () -> Unit,
    enabled: Boolean = true,
    tone: PoracodeTone = PoracodeTone.Neutral,
) {
    PoracodeSheetAction(
        label = stringResource(labelRes),
        icon = icon,
        onClick = onClick,
        enabled = enabled,
        tone = tone,
        modifier = Modifier.testTag(
            when (labelRes) {
                R.string.terminal_title -> "home_more_terminal"
                R.string.projects_manage_title -> "home_more_projects"
                else -> "home_more_row"
            },
        ),
    )
}
