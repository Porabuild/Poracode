package com.poracode.app.ui.settingsintegrations

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.protocol.settingsintegrations.SkillOwner
import com.poracode.app.session.settingsintegrations.SettingsIntegrationsState
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeCenteredDetail
import com.poracode.app.ui.components.PoracodeDrawerNavItem
import com.poracode.app.ui.components.PoracodeSegmentedControl
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTwoPanePage
import com.poracode.app.ui.theme.PoracodeIcons

internal enum class SettingsIntegrationsPage { Skills, Mcp }

@Composable
internal fun SettingsIntegrationsScreen(
    state: SettingsIntegrationsState,
    access: SettingsIntegrationsAccess,
    globalOwner: SkillOwner,
    projectOwner: SkillOwner?,
    callbacks: SettingsIntegrationsCallbacks,
    initialPage: SettingsIntegrationsPage = SettingsIntegrationsPage.Skills,
    lockProjectOwner: Boolean = false,
    modifier: Modifier = Modifier,
) {
    var page by rememberSaveable(initialPage) { mutableStateOf(initialPage) }
    val skillsLabel = stringResource(R.string.settings_integrations_skills)
    val mcpLabel = stringResource(R.string.settings_integrations_mcp)

    PoracodeTwoPanePage(
        modifier = modifier,
        splitBreakpointDp = 760.dp,
        defaultSidebarWidthDp = 240.dp,
        minSidebarWidthDp = 200.dp,
        centerDetailMaxWidth = 840.dp,
        compactContent = {
            Column(Modifier.fillMaxSize()) {
                PoracodeSegmentedControl(
                    options = listOf(skillsLabel, mcpLabel),
                    selectedIndex = page.ordinal,
                    onSelect = { index ->
                        page = SettingsIntegrationsPage.entries[index]
                    },
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                )
                PoracodeCenteredDetail(
                    modifier = Modifier.weight(1f),
                    maxWidth = 840.dp,
                ) {
                    IntegrationsPageContent(
                        page = page,
                        state = state,
                        access = access,
                        globalOwner = globalOwner,
                        projectOwner = projectOwner,
                        callbacks = callbacks,
                        lockProjectOwner = lockProjectOwner,
                        modifier = Modifier.fillMaxSize(),
                    )
                }
            }
        },
        sidebar = { sidebarModifier ->
            Column(
                sidebarModifier.padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                PoracodeDrawerNavItem(
                    label = skillsLabel,
                    icon = PoracodeIcons.Extension,
                    selected = page == SettingsIntegrationsPage.Skills,
                    onClick = { page = SettingsIntegrationsPage.Skills },
                )
                PoracodeDrawerNavItem(
                    label = mcpLabel,
                    icon = PoracodeIcons.SettingsEthernet,
                    selected = page == SettingsIntegrationsPage.Mcp,
                    onClick = { page = SettingsIntegrationsPage.Mcp },
                )
            }
        },
        detail = {
            IntegrationsPageContent(
                page = page,
                state = state,
                access = access,
                globalOwner = globalOwner,
                projectOwner = projectOwner,
                callbacks = callbacks,
                lockProjectOwner = lockProjectOwner,
                modifier = Modifier.fillMaxSize(),
            )
        },
    )
}

@Composable
private fun IntegrationsPageContent(
    page: SettingsIntegrationsPage,
    state: SettingsIntegrationsState,
    access: SettingsIntegrationsAccess,
    globalOwner: SkillOwner,
    projectOwner: SkillOwner?,
    callbacks: SettingsIntegrationsCallbacks,
    lockProjectOwner: Boolean,
    modifier: Modifier,
) {
    Column(modifier.fillMaxSize()) {
        AccessBanner(access)
        when (page) {
            SettingsIntegrationsPage.Skills -> SkillsSettingsPane(
                state, access, globalOwner, projectOwner, callbacks, Modifier.weight(1f),
            )
            SettingsIntegrationsPage.Mcp -> McpSettingsPane(
                state, access, globalOwner, projectOwner, callbacks,
                lockProjectOwner, Modifier.weight(1f),
            )
        }
    }
}

@Composable
private fun AccessBanner(access: SettingsIntegrationsAccess) {
    val (message, tone) = when {
        !access.hostSelected -> R.string.settings_integrations_unavailable to PoracodeBannerTone.Info
        !access.protocolCompatible ->
            R.string.settings_integrations_protocol_unavailable to PoracodeBannerTone.Warning
        !access.ready -> R.string.settings_integrations_not_ready to PoracodeBannerTone.Info
        !access.online -> R.string.settings_integrations_offline to PoracodeBannerTone.Warning
        !access.canRead ->
            R.string.settings_integrations_read_scope_missing to PoracodeBannerTone.Danger
        !access.canOperate ->
            R.string.settings_integrations_read_only to PoracodeBannerTone.Warning
        else -> return
    }
    PoracodeStatusBanner(
        message = stringResource(message),
        tone = tone,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
    )
}
