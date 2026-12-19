package com.poracode.app.ui.settingsintegrations

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.WslProjectLocation
import com.poracode.app.protocol.settingsintegrations.ExternalMcpGroup
import com.poracode.app.protocol.settingsintegrations.ExternalMcpServer
import com.poracode.app.protocol.settingsintegrations.McpDiscoveryRequest
import com.poracode.app.protocol.settingsintegrations.McpDiscoveryScope
import com.poracode.app.protocol.settingsintegrations.McpProbeResult
import com.poracode.app.protocol.settingsintegrations.McpTransport
import com.poracode.app.protocol.settingsintegrations.SkillOwner
import com.poracode.app.session.settingsintegrations.OauthLifecycle
import com.poracode.app.session.settingsintegrations.SettingsIntegrationsFailure
import com.poracode.app.session.settingsintegrations.SettingsIntegrationsSlot
import com.poracode.app.session.settingsintegrations.SettingsIntegrationsState
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.theme.PoracodeIcons

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun McpSettingsPane(
    state: SettingsIntegrationsState,
    access: SettingsIntegrationsAccess,
    globalOwner: SkillOwner,
    projectOwner: SkillOwner?,
    callbacks: SettingsIntegrationsCallbacks,
    lockProjectOwner: Boolean = false,
    modifier: Modifier = Modifier,
) {
    var owner by remember(projectOwner) { mutableStateOf(projectOwner ?: globalOwner) }
    val uriHandler = LocalUriHandler.current
    LazyColumn(
        modifier = modifier,
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (!lockProjectOwner) item {
            FlowRow(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                PoracodeTagChip(
                    text = stringResource(R.string.settings_integrations_global),
                    selected = owner.isGlobal,
                    onClick = { owner = globalOwner; callbacks.onRefreshOauth(globalOwner) },
                )
                if (projectOwner != null) PoracodeTagChip(
                    text = stringResource(R.string.settings_integrations_project),
                    selected = !owner.isGlobal,
                    onClick = { owner = projectOwner; callbacks.onRefreshOauth(projectOwner) },
                )
            }
        }
        item { SectionTitle(stringResource(R.string.settings_integrations_mcp_discovery)) }
        item {
            FlowRow(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                PoracodeActionButton(
                    label = stringResource(R.string.settings_integrations_discover_user),
                    variant = PoracodeButtonVariant.Tonal,
                    enabled = access.canRead && access.online,
                    onClick = {
                        callbacks.onDiscoverMcp(McpDiscoveryRequest(McpDiscoveryScope.User))
                    },
                )
                if (!owner.isGlobal) PoracodeActionButton(
                    label = stringResource(R.string.settings_integrations_discover_project),
                    variant = PoracodeButtonVariant.Outlined,
                    enabled = access.canRead && access.online,
                    onClick = {
                        callbacks.onDiscoverMcp(
                            McpDiscoveryRequest(McpDiscoveryScope.Workspace, owner),
                        )
                    },
                )
                val distro = (owner.projectLocation as? WslProjectLocation)?.distro
                if (distro != null) PoracodeActionButton(
                    label = stringResource(R.string.settings_integrations_discover_wsl),
                    variant = PoracodeButtonVariant.Outlined,
                    enabled = access.canRead && access.online,
                    onClick = {
                        callbacks.onDiscoverMcp(
                            McpDiscoveryRequest(McpDiscoveryScope.WslUser, wslDistro = distro),
                        )
                    },
                )
            }
        }
        if (SettingsIntegrationsSlot.Discovery in state.loading) {
            item { LinearProgressIndicator(Modifier.fillMaxWidth()) }
        }
        state.failures[SettingsIntegrationsSlot.Discovery]?.let { failure ->
            item { SettingsIntegrationsFailureBanner(failure) }
        }
        if (state.discovery.isEmpty()) {
            item { EmptyCard(stringResource(R.string.settings_integrations_no_mcp_servers)) }
        }
        items(state.discovery, key = { it.providerId + it.sourcePath }) { group ->
            McpGroupCard(group, state, owner, access, callbacks)
        }
        item { SectionTitle(stringResource(R.string.settings_integrations_oauth)) }
        item {
            OauthCard(state.oauthLifecycle) {
                callbacks.onLaunchOauth(owner)?.let { authorizationUrl ->
                    runCatching { uriHandler.openUri(authorizationUrl) }
                }
            }
        }
        val authenticated = state.oauthStatus?.authenticatedUrls.orEmpty()
        items(authenticated.toList(), key = { it }) { url ->
            PoracodeCard {
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        stringResource(R.string.settings_integrations_authenticated_server),
                        modifier = Modifier.weight(1f),
                    )
                    PoracodeActionButton(
                        label = stringResource(R.string.settings_integrations_clear_oauth),
                        variant = PoracodeButtonVariant.Outlined,
                        enabled = access.canOperate && access.online,
                        onClick = { callbacks.onClearOauth(owner, url) },
                    )
                }
            }
        }
    }
}

@Composable
private fun McpGroupCard(
    group: ExternalMcpGroup,
    state: SettingsIntegrationsState,
    owner: SkillOwner,
    access: SettingsIntegrationsAccess,
    callbacks: SettingsIntegrationsCallbacks,
) {
    PoracodeCard(title = group.providerLabel, verticalSpacing = 12.dp) {
        group.servers.forEach { external ->
            McpServerRow(
                external,
                state.probes[external.server.id],
                access.canOperate && access.online,
                { callbacks.onProbeMcp(owner, external.server) },
                { callbacks.onBeginOauth(owner, external.server) },
                { callbacks.onImportMcp(owner, external.server) },
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun McpServerRow(
    external: ExternalMcpServer,
    probe: McpProbeResult?,
    canOperate: Boolean,
    onProbe: () -> Unit,
    onOauth: () -> Unit,
    onImport: () -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(external.server.name, style = MaterialTheme.typography.titleSmall)
        Text(
            external.server.transport.safeLabel,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        external.unsupportedReason?.let {
            Text(
                stringResource(R.string.settings_integrations_unsupported_server),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error,
            )
        }
        if (probe != null) ProbeSummary(probe)
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            PoracodeActionButton(
                label = stringResource(R.string.settings_integrations_import),
                variant = PoracodeButtonVariant.Tonal,
                enabled = canOperate && external.unsupportedReason == null,
                onClick = onImport,
            )
            PoracodeActionButton(
                label = stringResource(R.string.settings_integrations_probe),
                variant = PoracodeButtonVariant.Outlined,
                enabled = canOperate && external.unsupportedReason == null,
                onClick = onProbe,
            )
            if (external.server.transport is McpTransport.Http) PoracodeActionButton(
                label = stringResource(R.string.settings_integrations_authorize),
                variant = PoracodeButtonVariant.Tonal,
                enabled = canOperate && external.unsupportedReason == null,
                onClick = onOauth,
            )
        }
    }
}

@Composable
private fun ProbeSummary(probe: McpProbeResult) {
    val message = when (probe.status) {
        "available" -> stringResource(
            R.string.settings_integrations_probe_available,
            probe.toolCount,
            probe.latencyMs,
        )
        "auth-required" -> stringResource(R.string.settings_integrations_probe_auth_required)
        else -> stringResource(R.string.settings_integrations_probe_unavailable)
    }
    Text(message, style = MaterialTheme.typography.bodySmall)
}

@Composable
private fun OauthCard(lifecycle: OauthLifecycle, onLaunch: () -> Unit) {
    PoracodeCard {
        val message = stringResource(
            when (lifecycle) {
                OauthLifecycle.Idle -> R.string.settings_integrations_oauth_idle
                OauthLifecycle.Beginning -> R.string.settings_integrations_oauth_beginning
                is OauthLifecycle.LaunchRequired -> R.string.settings_integrations_oauth_launch
                OauthLifecycle.Waiting -> R.string.settings_integrations_oauth_waiting
                OauthLifecycle.Authorized -> R.string.settings_integrations_oauth_authorized
                OauthLifecycle.Failed -> R.string.settings_integrations_oauth_failed
                OauthLifecycle.TimedOut -> R.string.settings_integrations_oauth_timed_out
                OauthLifecycle.Cancelled -> R.string.settings_integrations_oauth_cancelled
                OauthLifecycle.PausedInBackground -> R.string.settings_integrations_oauth_background
            },
        )
        Text(message, style = MaterialTheme.typography.bodyMedium)
        if (lifecycle is OauthLifecycle.LaunchRequired) {
            PoracodeActionButton(
                label = stringResource(R.string.settings_integrations_open_browser),
                icon = PoracodeIcons.OpenInBrowser,
                variant = PoracodeButtonVariant.Tonal,
                onClick = onLaunch,
            )
        }
    }
}

@Composable
internal fun SettingsIntegrationsFailureBanner(failure: SettingsIntegrationsFailure) {
    val message = stringResource(
        when (failure) {
            SettingsIntegrationsFailure.NoHost -> R.string.settings_integrations_unavailable
            SettingsIntegrationsFailure.Offline -> R.string.settings_integrations_offline
            SettingsIntegrationsFailure.NotReady -> R.string.settings_integrations_not_ready
            SettingsIntegrationsFailure.ProtocolMismatch ->
                R.string.settings_integrations_protocol_unavailable
            SettingsIntegrationsFailure.AuthenticationRequired ->
                R.string.settings_integrations_auth_required
            SettingsIntegrationsFailure.StaleOwner -> R.string.settings_integrations_project_changed
            is SettingsIntegrationsFailure.PermissionDenied ->
                R.string.settings_integrations_permission_denied
            is SettingsIntegrationsFailure.Remote -> if (failure.requestMayHaveCommitted) {
                R.string.settings_integrations_result_uncertain
            } else {
                R.string.settings_integrations_request_failed
            }
        },
    )
    PoracodeStatusBanner(
        message = message,
        tone = PoracodeBannerTone.Danger,
    )
}
