package com.poracode.app.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.storage.DeviceSettingsState
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeInlineSearchField
import com.poracode.app.ui.components.PoracodeNavRow
import com.poracode.app.ui.components.PoracodeSectionLabel
import com.poracode.app.ui.components.PoracodeStepperRow
import com.poracode.app.ui.components.PoracodeSwitch
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

private data class SettingsIndexItem(
    val icon: ImageVector,
    val titleRes: Int,
    val descriptionRes: Int? = null,
    val onClick: () -> Unit,
)

@Composable
internal fun DeviceSettingsIndex(
    onOpen: (SettingsRoute) -> Unit,
    onOpenWorkspaces: () -> Unit = {},
    onOpenConnections: (() -> Unit)? = null,
    onOpenSchedules: () -> Unit = {},
    onOpenIntegrations: () -> Unit = {},
    onOpenAdvanced: () -> Unit = {},
    onOpenBrowser: () -> Unit = {},
    offersExperiments: Boolean = false,
    environmentsAvailable: Boolean = false,
    onOpenPrivacy: () -> Unit,
    onOpenSupport: () -> Unit,
) {
    val resources = LocalResources.current
    var query by rememberSaveable { mutableStateOf("") }
    val searchResults = if (query.isNotBlank()) {
        SettingsSearchIndex.search(query, environmentsAvailable, offersExperiments) { resources.getString(it) }
    } else {
        emptyList()
    }
    val openTarget: (SettingsSearchTarget) -> Unit = { target ->
        when (target) {
            is SettingsSearchTarget.Route -> onOpen(target.route)
            SettingsSearchTarget.Workspaces -> onOpenWorkspaces()
            SettingsSearchTarget.Connections -> onOpenConnections?.invoke() ?: onOpen(SettingsRoute.DesktopIndex)
            SettingsSearchTarget.Schedules -> onOpenSchedules()
            SettingsSearchTarget.Integrations -> onOpenIntegrations()
            SettingsSearchTarget.Advanced -> onOpenAdvanced()
            SettingsSearchTarget.Browser -> onOpenBrowser()
            SettingsSearchTarget.Privacy -> onOpenPrivacy()
            SettingsSearchTarget.Support -> onOpenSupport()
        }
    }
    val deviceRows = listOf(
        SettingsIndexItem(PoracodeIcons.Settings, R.string.settings_device_general, R.string.settings_device_general_description) {
            onOpen(SettingsRoute.General)
        },
        SettingsIndexItem(PoracodeIcons.Layers, R.string.home_workspaces_title, onClick = onOpenWorkspaces),
        SettingsIndexItem(PoracodeIcons.ColorLens, R.string.settings_device_appearance, R.string.settings_device_appearance_description) {
            onOpen(SettingsRoute.Appearance)
        },
        SettingsIndexItem(PoracodeIcons.Mic, R.string.settings_device_audio, R.string.settings_device_audio_description) {
            onOpen(SettingsRoute.Audio)
        },
        SettingsIndexItem(PoracodeIcons.Notifications, R.string.settings_device_notifications, R.string.settings_device_notifications_description) {
            onOpen(SettingsRoute.Notifications)
        },
        SettingsIndexItem(PoracodeIcons.Terminal, R.string.settings_device_terminal, R.string.settings_device_terminal_description) {
            onOpen(SettingsRoute.Terminal)
        },
        SettingsIndexItem(PoracodeIcons.Keyboard, R.string.settings_keyboard_shortcuts, R.string.settings_keyboard_shortcuts_description) {
            onOpen(SettingsRoute.KeyboardShortcuts)
        },
    )
    val desktopRows = listOf(
        SettingsIndexItem(PoracodeIcons.Lan, R.string.settings_connections_title, R.string.settings_connections_description) {
            onOpenConnections?.invoke() ?: onOpen(SettingsRoute.DesktopIndex)
        },
        SettingsIndexItem(PoracodeIcons.Computer, R.string.hosts_desktop_settings, R.string.settings_desktop_index_description) {
            onOpen(SettingsRoute.DesktopIndex)
        },
    )
    val helpRows = listOf(
        SettingsIndexItem(PoracodeIcons.Newspaper, R.string.changelog_title, R.string.changelog_description) {
            onOpen(SettingsRoute.ReleaseNotes)
        },
        SettingsIndexItem(PoracodeIcons.ErrorOutline, R.string.diagnostics_title, R.string.diagnostics_description) {
            onOpen(SettingsRoute.Diagnostics)
        },
        SettingsIndexItem(PoracodeIcons.Build, R.string.advanced_ops_title, onClick = onOpenAdvanced),
        SettingsIndexItem(PoracodeIcons.PrivacyTip, R.string.settings_privacy, R.string.settings_privacy_description, onOpenPrivacy),
        SettingsIndexItem(PoracodeIcons.SupportAgent, R.string.settings_support, R.string.settings_support_description, onOpenSupport),
    )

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
                    SettingsIndexGroupedCard(
                        rows = searchResults.map { hit ->
                            SettingsIndexItem(hit.icon, hit.titleRes) { openTarget(hit.target) }
                        },
                    )
                }
            } else {
                SettingsIndexSection(R.string.settings_device_section)
                SettingsIndexGroupedCard(deviceRows)
                SettingsIndexSection(R.string.settings_desktop_section)
                SettingsIndexGroupedCard(desktopRows)
                SettingsIndexSection(R.string.settings_help_section)
                SettingsIndexGroupedCard(helpRows)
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
    offersExperiments: Boolean = false,
    environmentsAvailable: Boolean = false,
    onOpenEnvironments: () -> Unit = {},
) {
    val desktopRows = buildList {
        add(SettingsIndexItem(PoracodeIcons.Person, R.string.settings_profile_title) { onOpen(SettingsRoute.Profile) })
        add(SettingsIndexItem(PoracodeIcons.BarChart, R.string.settings_usage_title) { onOpen(SettingsRoute.Usage) })
        add(SettingsIndexItem(PoracodeIcons.Schedule, R.string.remote_integrations_schedules, onClick = onOpenSchedules))
        add(SettingsIndexItem(PoracodeIcons.AutoAwesome, R.string.settings_generation_title, R.string.settings_generation_description) { onOpen(SettingsRoute.Preferences) })
        add(SettingsIndexItem(PoracodeIcons.Extension, R.string.settings_skills_title, R.string.settings_skills_description, onClick = onOpenIntegrations))
        add(SettingsIndexItem(PoracodeIcons.Brain, R.string.settings_memory_title, R.string.settings_memory_description) { onOpen(SettingsRoute.Memory) })
        add(SettingsIndexItem(PoracodeIcons.SettingsEthernet, R.string.settings_global_mcp_title, R.string.settings_global_mcp_description) { onOpen(SettingsRoute.GlobalMcp) })
        add(SettingsIndexItem(PoracodeIcons.Inventory2, R.string.settings_plugins_title, R.string.settings_plugins_description) { onOpen(SettingsRoute.Plugins) })
        add(SettingsIndexItem(PoracodeIcons.SmartToy, R.string.settings_agents_title) { onOpen(SettingsRoute.Agents) })
        add(SettingsIndexItem(PoracodeIcons.Groups, R.string.crews_title, R.string.crews_description) { onOpen(SettingsRoute.Crews) })
        add(SettingsIndexItem(PoracodeIcons.Download, R.string.session_import_title) { onOpen(SettingsRoute.SessionImport) })
        if (offersExperiments) {
            add(SettingsIndexItem(PoracodeIcons.Code, R.string.settings_experimental_title) { onOpen(SettingsRoute.Experimental) })
        }
        if (environmentsAvailable) {
            add(SettingsIndexItem(PoracodeIcons.Dns, R.string.environments_settings_title, R.string.environments_settings_description) { onOpenEnvironments() })
        }
    }
    val configRows = listOf(
        SettingsIndexItem(PoracodeIcons.Commit, R.string.settings_device_git, R.string.settings_device_git_description) { onOpen(SettingsRoute.Git) },
        SettingsIndexItem(PoracodeIcons.CreateNewFolder, R.string.settings_worktrees_title, R.string.settings_worktrees_description) { onOpen(SettingsRoute.Workspace) },
        SettingsIndexItem(PoracodeIcons.MarkChatUnread, R.string.settings_threads_title, R.string.settings_threads_description) { onOpen(SettingsRoute.Threads) },
        SettingsIndexItem(PoracodeIcons.Search, R.string.settings_search_exclusions_title, R.string.settings_search_exclusions_description) { onOpen(SettingsRoute.Search) },
        SettingsIndexItem(PoracodeIcons.Archive, R.string.archived_threads_title, R.string.archived_threads_description) { onOpen(SettingsRoute.ArchivedThreads) },
    )

    SettingsIndexList {
        item {
            Column(Modifier.padding(vertical = 4.dp)) {
                Text(
                    host?.label ?: stringResource(R.string.settings_no_host),
                    style = MaterialTheme.typography.titleLarge,
                    color = PoracodeTheme.colors.foreground,
                )
                host?.platform?.takeIf(String::isNotBlank)?.let {
                    Text(it, style = PoracodeTextStyles.rowDescription, color = PoracodeTheme.colors.muted)
                }
            }
        }
        SettingsIndexSection(R.string.settings_desktop_section)
        SettingsIndexGroupedCard(desktopRows)
        SettingsIndexSection(R.string.settings_configuration_section)
        SettingsIndexGroupedCard(configRows)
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
    val colors = PoracodeTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .selectable(
                selected = selected,
                role = Role.RadioButton,
                onClick = onClick,
            )
            .padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(
            text = label,
            style = PoracodeTextStyles.rowTitle,
            color = colors.foreground,
            modifier = Modifier.weight(1f),
        )
        RadioButton(selected = selected, onClick = null)
    }
}

@Composable
internal fun SettingsSwitchRow(
    label: String,
    checked: Boolean,
    onChange: (Boolean) -> Unit,
    enabled: Boolean = true,
    description: String? = null,
) {
    val colors = PoracodeTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .toggleable(
                value = checked,
                enabled = enabled,
                role = Role.Switch,
                onValueChange = onChange,
            )
            .padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = label,
                style = PoracodeTextStyles.rowTitle,
                color = if (enabled) colors.foreground else colors.muted,
            )
            description?.let { text ->
                Text(
                    text = text,
                    style = PoracodeTextStyles.rowDescription,
                    color = colors.muted,
                )
            }
        }
        PoracodeSwitch(
            checked = checked,
            enabled = enabled,
            onCheckedChange = null,
            modifier = Modifier.clearAndSetSemantics { },
        )
    }
}

@Composable
private fun SettingsIndexList(content: androidx.compose.foundation.lazy.LazyListScope.() -> Unit) {
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(
            start = PoracodeMetrics.pageInline,
            end = PoracodeMetrics.pageInline,
            top = 8.dp,
            bottom = 16.dp,
        ),
        verticalArrangement = Arrangement.spacedBy(6.dp),
        content = content,
    )
}

private fun androidx.compose.foundation.lazy.LazyListScope.SettingsIndexSection(title: Int) {
    item {
        PoracodeSectionLabel(
            stringResource(title),
            Modifier.padding(top = 8.dp, bottom = 4.dp),
        )
    }
}

private fun androidx.compose.foundation.lazy.LazyListScope.SettingsIndexGroupedCard(
    rows: List<SettingsIndexItem>,
) {
    if (rows.isEmpty()) return
    item {
        val colors = PoracodeTheme.colors
        PoracodeCard(
            contentPadding = PaddingValues(0.dp),
            verticalSpacing = 0.dp,
        ) {
            rows.forEachIndexed { index, row ->
                if (index > 0) {
                    HorizontalDivider(color = colors.hairlineSoft)
                }
                PoracodeNavRow(
                    title = stringResource(row.titleRes),
                    subtitle = row.descriptionRes?.let { stringResource(it) },
                    icon = row.icon,
                    showIconTile = false,
                    inGroupedCard = true,
                    onClick = row.onClick,
                )
            }
        }
    }
}
