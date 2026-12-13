package com.poracode.app.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.session.settings.SettingsHostInformationEntry
import com.poracode.app.session.settings.SettingsInformationSlot
import com.poracode.app.storage.UsageDisplayMode
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.ErrorStateView
import com.poracode.app.ui.components.LoadingStateView
import com.poracode.app.ui.theme.PoracodeIcons

@Composable
internal fun SettingsAgentsPane(
    entry: SettingsHostInformationEntry?,
    access: SettingsUiAccess,
    replayCache: com.poracode.app.session.replay.HostReplayCacheUi,
    mutation: SettingsMutationState = SettingsMutationState(),
    onSaveSettings: (com.poracode.app.model.settings.HostSettingsPatch) -> Unit = {},
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
) = SettingsAgentsAndUsagePane(
    page = SettingsAgentsUsagePage.Agents,
    entry = entry,
    access = access,
    replayCache = replayCache,
    mutation = mutation,
    onSaveSettings = onSaveSettings,
    onRetry = onRetry,
    modifier = modifier,
)

@Composable
internal fun SettingsUsagePane(
    entry: SettingsHostInformationEntry?,
    access: SettingsUiAccess,
    replayCache: com.poracode.app.session.replay.HostReplayCacheUi,
    usageDisplayMode: UsageDisplayMode = UsageDisplayMode.Used,
    onSetUsageDisplayMode: (UsageDisplayMode) -> Unit = {},
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
) = SettingsAgentsAndUsagePane(
    page = SettingsAgentsUsagePage.Usage,
    entry = entry,
    access = access,
    replayCache = replayCache,
    mutation = SettingsMutationState(),
    onSaveSettings = {},
    usageDisplayMode = usageDisplayMode,
    onSetUsageDisplayMode = onSetUsageDisplayMode,
    onRetry = onRetry,
    modifier = modifier,
)

private enum class SettingsAgentsUsagePage { Agents, Usage }

@Composable
private fun SettingsAgentsAndUsagePane(
    page: SettingsAgentsUsagePage,
    entry: SettingsHostInformationEntry?,
    access: SettingsUiAccess,
    replayCache: com.poracode.app.session.replay.HostReplayCacheUi,
    mutation: SettingsMutationState,
    onSaveSettings: (com.poracode.app.model.settings.HostSettingsPatch) -> Unit,
    usageDisplayMode: UsageDisplayMode = UsageDisplayMode.Used,
    onSetUsageDisplayMode: (UsageDisplayMode) -> Unit = {},
    onRetry: () -> Unit,
    modifier: Modifier,
) {
    val projection = projectAgents(entry?.agentStatuses, entry?.providerUsage)
    val authoritative = projectAuthoritativeAgents(replayCache, entry?.agentStatuses)
    val usageNow = rememberUsageNow(active = page == SettingsAgentsUsagePage.Usage)
    val slot = when (page) {
        SettingsAgentsUsagePage.Agents -> SettingsInformationSlot.AgentStatuses
        SettingsAgentsUsagePage.Usage -> SettingsInformationSlot.ProviderUsage
    }
    val loading = slot in entry?.loading.orEmpty()
    val failure = entry?.failures?.get(slot)
    if (page == SettingsAgentsUsagePage.Agents && entry == null && access.canRead) {
        SettingsLoading(stringResource(R.string.settings_loading_agents))
        return
    }
    val hasAnyAgents = authoritative.sections.any {
        it.loadState == SettingsAgentLoadState.Populated
    }
    val agentsSettled = authoritative.sections.all {
        it.loadState != SettingsAgentLoadState.NotLoaded
    }
    // Mutually exclusive: a failed load never also claims the list is empty, and the
    // spinner never coexists with either. Content only renders once something loaded.
    when {
        page == SettingsAgentsUsagePage.Agents && loading && !hasAnyAgents && !agentsSettled ->
            LoadingStateView(stringResource(R.string.settings_loading_agents), modifier)
        page == SettingsAgentsUsagePage.Agents && failure != null -> ErrorStateView(
            settingsFailureMessage(failure),
            onRetry = onRetry,
            modifier = modifier,
        )
        page == SettingsAgentsUsagePage.Agents && agentsSettled && !hasAnyAgents -> EmptyStateView(
            stringResource(R.string.settings_agents_empty_title),
            stringResource(R.string.settings_agents_empty),
            modifier,
        )
        else -> LazyColumn(
            modifier.fillMaxSize().padding(horizontal = 16.dp),
            contentPadding = androidx.compose.foundation.layout.PaddingValues(vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            when (page) {
                SettingsAgentsUsagePage.Agents -> {
                    if (access.canRead) {
                        item(key = "agents-refresh-action") {
                            com.poracode.app.ui.components.PoracodeActionButton(
                                label = stringResource(R.string.settings_refresh),
                                icon = PoracodeIcons.Refresh,
                                variant = com.poracode.app.ui.components.PoracodeButtonVariant.Tonal,
                                enabled = !loading,
                                onClick = onRetry,
                            )
                        }
                    }
                    item(key = "agents-controls") {
                        SettingsAgentsControlsSection(entry?.settings, replayCache, access.canWrite && !mutation.settingsSaving, onSaveSettings)
                    }
                    authoritative.sections.forEach { section ->
                        item(key = "env-${section.environment}") {
                            SettingsAgentEnvironmentSection(section)
                        }
                    }
                }
                SettingsAgentsUsagePage.Usage -> {
                    item(key = "usage-display-mode") {
                        SettingsUsageDisplayCard(usageDisplayMode, onSetUsageDisplayMode)
                    }
                    when {
                        entry == null && access.canRead -> item(key = "usage-loading") {
                            SettingsLoading(stringResource(R.string.settings_loading_agents))
                        }
                        loading && projection.usage.isEmpty() -> item(key = "usage-loading") {
                            LoadingStateView(
                                stringResource(R.string.settings_loading_agents),
                                Modifier.fillParentMaxWidth().fillParentMaxHeight(0.7f),
                            )
                        }
                        failure != null -> item(key = "usage-error") {
                            ErrorStateView(
                                settingsFailureMessage(failure),
                                onRetry = onRetry,
                                modifier = Modifier.fillParentMaxWidth().fillParentMaxHeight(0.7f),
                            )
                        }
                        projection.usage.isEmpty() -> item(key = "usage-empty") {
                            EmptyStateView(
                                stringResource(R.string.settings_usage_empty_title),
                                stringResource(R.string.settings_usage_empty),
                                Modifier.fillParentMaxWidth().fillParentMaxHeight(0.7f),
                            )
                        }
                        else -> {
                            if (projection.usageFromCache) item {
                                Text(
                                    stringResource(R.string.settings_usage_cached),
                                    style = MaterialTheme.typography.labelMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            items(SettingsUsagePresentation.cards(projection.usage), key = { it.providerId }) { usage ->
                                SettingsUsageCard(usage, usageNow, usageDisplayMode, onRefresh = onRetry)
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SettingsAgentEnvironmentSection(section: SettingsAgentEnvironmentSection) {
    val title = stringResource(
        when (section.environment) {
            SettingsAgentEnvironment.Windows -> R.string.settings_environment_windows
            SettingsAgentEnvironment.Wsl -> R.string.settings_environment_wsl
        },
    )
    SettingsSection(title) {
        when (section.loadState) {
            SettingsAgentLoadState.NotLoaded -> {
                LinearProgressIndicator(Modifier.fillMaxWidth())
            }
            SettingsAgentLoadState.LoadedEmpty -> {
                Text(
                    stringResource(R.string.settings_agents_empty),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            SettingsAgentLoadState.Populated -> {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    section.agents.forEach { agent -> SettingsAgentCard(agent) }
                }
            }
        }
    }
}

@Composable
private fun SettingsAgentCard(agent: SettingsAgentRow) {
    val installStatus = stringResource(
        if (agent.installed) R.string.settings_agent_installed
        else R.string.settings_agent_not_installed,
    )
    val authStatus = localizedAuthState(agent.authState)
    val description = stringResource(
        R.string.settings_agent_description,
        agent.label,
        installStatus,
        authStatus,
    )
    SettingsSection(
        title = agent.label,
        modifier = Modifier.semantics { contentDescription = description },
    ) {
        Row(
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                if (agent.installed) PoracodeIcons.CheckCircle else PoracodeIcons.Terminal,
                contentDescription = null,
                tint = if (agent.installed) {
                    MaterialTheme.colorScheme.primary
                } else {
                    MaterialTheme.colorScheme.onSurfaceVariant
                },
            )
            Text(installStatus)
        }
        SettingsValueRow(stringResource(R.string.settings_agent_authentication), authStatus)
        agent.version?.let {
            SettingsValueRow(stringResource(R.string.settings_agent_version), it)
        }
        agent.environment?.let {
            SettingsValueRow(
                stringResource(R.string.settings_agent_environment),
                localizedEnvironment(it),
            )
        }
    }
}

@Composable
private fun localizedAuthState(value: String): String = when (value) {
    "authenticated" -> stringResource(R.string.settings_agent_signed_in)
    "unauthenticated" -> stringResource(R.string.settings_agent_signed_out)
    else -> stringResource(R.string.settings_value_unknown)
}

@Composable
private fun localizedEnvironment(value: String): String = when (value.lowercase()) {
    "native", "windows", "posix" -> stringResource(R.string.settings_environment_native)
    "wsl" -> stringResource(R.string.settings_environment_wsl)
    else -> value
}
