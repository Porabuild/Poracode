package com.poracode.app.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.storage.DeviceSettingsState
import com.poracode.app.ui.components.PoracodeInlineSearchField
import com.poracode.app.ui.components.PoracodeNavRow
import com.poracode.app.ui.components.PoracodeSectionLabel
import com.poracode.app.ui.components.PoracodeStepperRow
import com.poracode.app.ui.components.PoracodeSwitch
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun DeviceSettingsIndex(
    onOpen: (SettingsRoute) -> Unit,
    onOpenWorkspaces: () -> Unit = {},
    onOpenConnections: (() -> Unit)? = null,
    onOpenSchedules: () -> Unit = {},
    onOpenIntegrations: () -> Unit = {},
    onOpenAdvanced: () -> Unit = {},
    onOpenBrowser: () -> Unit = {},
    environmentsAvailable: Boolean = false,
    onOpenPrivacy: () -> Unit,
    onOpenSupport: () -> Unit,
) {
    val resources = LocalResources.current
    var query by rememberSaveable { mutableStateOf("") }
    val searchResults = if (query.isNotBlank()) {
        SettingsSearchIndex.search(query, environmentsAvailable) { resources.getString(it) }
    } else {
        emptyList()
    }
    val openTarget: (SettingsSearchTarget) -> Unit = { target ->
        when (target) {
            is SettingsSearchTarget.Route -> onOpen(target.route)
            SettingsSearchTarget.Workspaces -> onOpenWorkspaces()
            SettingsSearchTarget.Connections -> onOpenConnections?.invoke() ?: onOpen(SettingsRoute.Host)
            SettingsSearchTarget.Schedules -> onOpenSchedules()
            SettingsSearchTarget.Integrations -> onOpenIntegrations()
            SettingsSearchTarget.Advanced -> onOpenAdvanced()
            SettingsSearchTarget.Browser -> onOpenBrowser()
            SettingsSearchTarget.Privacy -> onOpenPrivacy()
            SettingsSearchTarget.Support -> onOpenSupport()
        }
    }
    Column(Modifier.fillMaxSize()) {
        PoracodeInlineSearchField(
            value = query,
            onValueChange = { query = it },
            placeholder = stringResource(R.string.settings_search_placeholder),
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = PoracodeMetrics.pageInline, vertical = 6.dp),
        )
        SettingsIndexList {
            if (query.isNotBlank()) {
                if (searchResults.isEmpty()) {
                    item {
                        Text(
                            stringResource(R.string.settings_search_no_results),
                            style = MaterialTheme.typography.bodySmall,
                            color = PoracodeTheme.colors.muted,
                            modifier = Modifier.padding(horizontal = 4.dp, vertical = 12.dp),
                        )
                    }
                } else {
                    searchResults.forEach { hit ->
                        SettingsIndexRow(hit.icon, hit.titleRes) { openTarget(hit.target) }
                    }
                }
            } else {
                SettingsIndexSection(R.string.settings_device_section)
                SettingsIndexRow(
                    PoracodeIcons.Settings,
                    R.string.settings_device_general,
                    R.string.settings_device_general_description,
                ) { onOpen(SettingsRoute.General) }
                SettingsIndexRow(
                    PoracodeIcons.Layers,
                    R.string.home_workspaces_title,
                    onClick = onOpenWorkspaces,
                )
                SettingsIndexRow(
                    PoracodeIcons.ColorLens,
                    R.string.settings_device_appearance,
                    R.string.settings_device_appearance_description,
                ) { onOpen(SettingsRoute.Appearance) }
                SettingsIndexRow(
                    PoracodeIcons.Mic,
                    R.string.settings_device_audio,
                    R.string.settings_device_audio_description,
                ) { onOpen(SettingsRoute.Audio) }
                SettingsIndexRow(
                    PoracodeIcons.Notifications,
                    R.string.settings_device_notifications,
                    R.string.settings_device_notifications_description,
                ) { onOpen(SettingsRoute.Notifications) }
                SettingsIndexRow(
                    PoracodeIcons.Terminal,
                    R.string.settings_device_terminal,
                    R.string.settings_device_terminal_description,
                ) { onOpen(SettingsRoute.Terminal) }
                SettingsIndexRow(
                    PoracodeIcons.Keyboard,
                    R.string.settings_keyboard_shortcuts,
                    R.string.settings_keyboard_shortcuts_description,
                ) { onOpen(SettingsRoute.KeyboardShortcuts) }
                SettingsIndexSection(R.string.settings_desktop_section)
                SettingsIndexRow(
                    PoracodeIcons.Lan,
                    R.string.settings_connections_title,
                    R.string.settings_connections_description,
                ) { onOpenConnections?.invoke() ?: onOpen(SettingsRoute.DesktopIndex) }
                SettingsIndexRow(
                    PoracodeIcons.Computer,
                    R.string.hosts_desktop_settings,
                    R.string.settings_desktop_index_description,
                ) { onOpen(SettingsRoute.DesktopIndex) }
                SettingsIndexSection(R.string.settings_help_section)
                SettingsIndexRow(
                    PoracodeIcons.Newspaper,
                    R.string.changelog_title,
                    R.string.changelog_description,
                ) { onOpen(SettingsRoute.ReleaseNotes) }
                SettingsIndexRow(
                    PoracodeIcons.ErrorOutline,
                    R.string.diagnostics_title,
                    R.string.diagnostics_description,
                ) { onOpen(SettingsRoute.Diagnostics) }
                SettingsIndexRow(
                    PoracodeIcons.Build,
                    R.string.advanced_ops_title,
                    onClick = onOpenAdvanced,
                )
                SettingsIndexRow(
                    PoracodeIcons.PrivacyTip,
                    R.string.settings_privacy,
                    R.string.settings_privacy_description,
                    onOpenPrivacy,
                )
                SettingsIndexRow(
                    PoracodeIcons.SupportAgent,
                    R.string.settings_support,
                    R.string.settings_support_description,
                    onOpenSupport,
                )
            }
        }
    }
}

@Composable
internal fun DesktopSettingsIndex(
    host: SettingsHostMetadata?,
    onOpen: (SettingsRoute) -> Unit,
    onOpenSchedules: () -> Unit,
    onOpenIntegrations: () -> Unit,
    onOpenAdvanced: () -> Unit,
    onOpenBrowser: () -> Unit,
    environmentsAvailable: Boolean = false,
    onOpenEnvironments: () -> Unit = {},
) {
    SettingsIndexList {
        item {
            Column(Modifier.padding(vertical = 4.dp)) {
                Text(
                    host?.label ?: stringResource(R.string.settings_no_host),
                    style = MaterialTheme.typography.titleLarge,
                )
                host?.platform?.takeIf(String::isNotBlank)?.let {
                    Text(it, color = PoracodeTheme.colors.muted)
                }
            }
        }
        SettingsIndexSection(R.string.settings_desktop_section)
        SettingsIndexRow(PoracodeIcons.Person, R.string.settings_profile_title) {
            onOpen(SettingsRoute.Profile)
        }
        SettingsIndexRow(PoracodeIcons.BarChart, R.string.settings_usage_title) {
            onOpen(SettingsRoute.Usage)
        }
        SettingsIndexRow(
            PoracodeIcons.Schedule,
            R.string.remote_integrations_schedules,
            onClick = onOpenSchedules,
        )
        SettingsIndexRow(
            PoracodeIcons.AutoAwesome,
            R.string.settings_generation_title,
            R.string.settings_generation_description,
        ) { onOpen(SettingsRoute.Preferences) }
        SettingsIndexRow(
            PoracodeIcons.Extension,
            R.string.settings_skills_title,
            R.string.settings_skills_description,
            onClick = onOpenIntegrations,
        )
        SettingsIndexRow(
            PoracodeIcons.Brain,
            R.string.settings_memory_title,
            R.string.settings_memory_description,
        ) { onOpen(SettingsRoute.Memory) }
        SettingsIndexRow(
            PoracodeIcons.SettingsEthernet,
            R.string.settings_global_mcp_title,
            R.string.settings_global_mcp_description,
        ) { onOpen(SettingsRoute.GlobalMcp) }
        SettingsIndexRow(
            PoracodeIcons.Inventory2,
            R.string.settings_plugins_title,
            R.string.settings_plugins_description,
        ) { onOpen(SettingsRoute.Plugins) }
        SettingsIndexRow(PoracodeIcons.SmartToy, R.string.settings_agents_title) {
            onOpen(SettingsRoute.Agents)
        }
        SettingsIndexRow(
            PoracodeIcons.Groups,
            R.string.crews_title,
            R.string.crews_description,
        ) { onOpen(SettingsRoute.Crews) }
        SettingsIndexRow(
            PoracodeIcons.Download,
            R.string.session_import_title,
        ) { onOpen(SettingsRoute.SessionImport) }
        if (environmentsAvailable) {
            SettingsIndexRow(
                PoracodeIcons.Dns,
                R.string.environments_settings_title,
                R.string.environments_settings_description,
            ) { onOpenEnvironments() }
        }
        SettingsIndexSection(R.string.settings_configuration_section)
        SettingsIndexRow(
            PoracodeIcons.Commit,
            R.string.settings_device_git,
            R.string.settings_device_git_description,
        ) { onOpen(SettingsRoute.Git) }
        SettingsIndexRow(
            PoracodeIcons.CreateNewFolder,
            R.string.settings_worktrees_title,
            R.string.settings_worktrees_description,
        ) { onOpen(SettingsRoute.Workspace) }
        SettingsIndexRow(
            PoracodeIcons.MarkChatUnread,
            R.string.settings_threads_title,
            R.string.settings_threads_description,
        ) { onOpen(SettingsRoute.Threads) }
        SettingsIndexRow(
            PoracodeIcons.Search,
            R.string.settings_search_exclusions_title,
            R.string.settings_search_exclusions_description,
        ) { onOpen(SettingsRoute.Search) }
        SettingsIndexRow(
            PoracodeIcons.Archive,
            R.string.archived_threads_title,
            R.string.archived_threads_description,
        ) { onOpen(SettingsRoute.ArchivedThreads) }
    }
}

@Composable
internal fun SettingsStepperRow(label: String, value: Int, onChange: (Int) -> Unit) {
    PoracodeStepperRow(
        label = label,
        valueText = stringResource(R.string.settings_text_size_sp, value),
        canDecrement = value > DeviceSettingsState.MIN_TERMINAL_TEXT_SIZE_SP,
        canIncrement = value < DeviceSettingsState.MAX_TERMINAL_TEXT_SIZE_SP,
        onDecrement = { onChange(value - 1) },
        onIncrement = { onChange(value + 1) },
        decrementContentDescription = stringResource(R.string.settings_stepper_decrease, label),
        incrementContentDescription = stringResource(R.string.settings_stepper_increase, label),
    )
}

@Composable
internal fun SettingsChoiceRow(label: String, selected: Boolean, onClick: () -> Unit) {
    ListItem(
        headlineContent = { Text(label) },
        trailingContent = { RadioButton(selected = selected, onClick = null) },
        modifier = Modifier.selectable(
            selected = selected,
            role = Role.RadioButton,
            onClick = onClick,
        ),
        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
    )
}

@Composable
internal fun SettingsSwitchRow(
    label: String,
    checked: Boolean,
    onChange: (Boolean) -> Unit,
    enabled: Boolean = true,
    description: String? = null,
) {
    ListItem(
        headlineContent = { Text(label) },
        supportingContent = description?.let { text ->
            {
                Text(
                    text,
                    style = PoracodeTextStyles.rowDescription,
                    color = PoracodeTheme.colors.muted,
                )
            }
        },
        trailingContent = {
            PoracodeSwitch(
                checked,
                enabled = enabled,
                onCheckedChange = null,
                modifier = Modifier.clearAndSetSemantics { },
            )
        },
        modifier = Modifier.toggleable(
            value = checked,
            enabled = enabled,
            role = Role.Switch,
            onValueChange = onChange,
        ),
        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
    )
}

@Composable
private fun SettingsIndexList(content: androidx.compose.foundation.lazy.LazyListScope.() -> Unit) {
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(
            start = PoracodeMetrics.pageInline,
            end = PoracodeMetrics.pageInline,
            top = 8.dp,
            bottom = 8.dp,
        ),
        verticalArrangement = Arrangement.spacedBy(6.dp),
        content = content,
    )
}

private fun androidx.compose.foundation.lazy.LazyListScope.SettingsIndexSection(title: Int) {
    item {
        PoracodeSectionLabel(
            stringResource(title),
            Modifier.padding(vertical = 6.dp),
        )
    }
}

private fun androidx.compose.foundation.lazy.LazyListScope.SettingsIndexRow(
    icon: ImageVector,
    title: Int,
    description: Int? = null,
    onClick: () -> Unit,
) {
    item {
        PoracodeNavRow(
            title = stringResource(title),
            subtitle = description?.let { stringResource(it) },
            icon = icon,
            onClick = onClick,
        )
    }
}
