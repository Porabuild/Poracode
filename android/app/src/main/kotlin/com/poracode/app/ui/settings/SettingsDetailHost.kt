package com.poracode.app.ui.settings

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import com.poracode.app.R
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.push.PushUiState
import com.poracode.app.session.environments.EnvironmentManagementController
import com.poracode.app.session.replay.HostReplayCacheUi
import com.poracode.app.session.settings.SettingsHostInformationEntry
import com.poracode.app.session.settings.SettingsHostLease
import com.poracode.app.storage.DeviceSettingsPreferences
import com.poracode.app.storage.DeviceSettingsState
import com.poracode.app.ui.changelog.ReleaseNotesPane
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.crews.CrewsSettingsPane
import com.poracode.app.ui.theme.CustomThemeStore
import com.poracode.app.ui.voice.VoiceDictationBackend

@Composable
internal fun SettingsDetailHost(
    current: SettingsRoute,
    desktopOwned: Boolean,
    access: SettingsUiAccess,
    host: SettingsHostMetadata?,
    lease: SettingsHostLease?,
    entry: SettingsHostInformationEntry?,
    mutation: SettingsMutationState,
    leaseKey: String?,
    composition: SettingsUiComposition,
    replayCache: HostReplayCacheUi,
    globalMcp: GlobalMcpSettingsUiState,
    globalMcpProjects: List<GlobalMcpProject>,
    environmentState: EnvironmentManagementController.EnvironmentUiState?,
    environmentsAvailable: Boolean,
    localSettings: DeviceSettingsState,
    deviceSettings: DeviceSettingsPreferences,
    pushState: PushUiState,
    customThemes: CustomThemeStore?,
    onCreateCustomTheme: () -> Unit,
    onEditCustomTheme: (String) -> Unit,
    onPushAction: () -> Unit,
    onOpenRoute: (SettingsRoute) -> Unit,
    onOpenWorkspaces: () -> Unit,
    onOpenConnections: (() -> Unit)?,
    onOpenSchedules: () -> Unit,
    onOpenSettingsIntegrations: () -> Unit,
    onOpenAdvancedOperations: () -> Unit,
    onOpenBrowserMirror: () -> Unit,
    onOpenPrivacy: () -> Unit,
    onOpenSupport: () -> Unit,
    archivedThreads: @Composable (Modifier) -> Unit,
    sessionImportPane: (@Composable (Modifier) -> Unit)?,
    onUseEnvironmentHost: (ClientConnectionId) -> Unit,
) {
    val currentPane = current.pane()
    val requiresDesktopHost = current == SettingsRoute.DesktopIndex ||
        currentPane != null ||
        current == SettingsRoute.GlobalMcp ||
        current == SettingsRoute.Plugins
    Column(Modifier.fillMaxSize()) {
        if (desktopOwned && requiresDesktopHost) {
            SettingsAccessBanner(
                access = access,
                needsRead = (currentPane != null && currentPane != SettingsPane.Host) ||
                    current == SettingsRoute.Plugins,
                needsProjectsManage = current == SettingsRoute.GlobalMcp,
            )
        }
        if (requiresDesktopHost && !desktopOwned) {
            if (!access.hasSelection || !access.online || !access.compatible) {
                EmptyStateView(
                    title = stringResource(R.string.settings_offline_desktop_title),
                    message = stringResource(R.string.settings_offline_desktop_message),
                )
            } else {
                SettingsLoading(stringResource(R.string.settings_not_ready))
            }
        } else {
            when (current) {
                SettingsRoute.DeviceIndex -> DeviceSettingsIndex(
                    onOpen = onOpenRoute,
                    onOpenWorkspaces = onOpenWorkspaces,
                    onOpenConnections = onOpenConnections,
                    onOpenSchedules = onOpenSchedules,
                    onOpenIntegrations = onOpenSettingsIntegrations,
                    onOpenAdvanced = onOpenAdvancedOperations,
                    onOpenBrowser = onOpenBrowserMirror,
                    offersExperiments = access.canRead && entry?.settings.experimentalRuntime()?.visible == true,
                    environmentsAvailable = environmentsAvailable,
                    onOpenPrivacy = onOpenPrivacy,
                    onOpenSupport = onOpenSupport,
                )
                SettingsRoute.General -> DeviceGeneralPane(localSettings, deviceSettings)
                SettingsRoute.Appearance -> DeviceAppearancePane(
                    state = localSettings,
                    preferences = deviceSettings,
                    customThemes = customThemes,
                    onCreateCustomTheme = onCreateCustomTheme,
                    onEditCustomTheme = onEditCustomTheme,
                )
                SettingsRoute.Notifications -> DeviceNotificationsPane(
                    pushState,
                    localSettings,
                    deviceSettings,
                    onPushAction,
                )
                SettingsRoute.Audio -> DeviceAudioPane(
                    showDictationButton = localSettings.showDictationButton,
                    backend = VoiceDictationBackend.fromWire(localSettings.voiceBackend),
                    onToggleDictationButton = deviceSettings::setShowDictationButton,
                    onSelectBackend = { deviceSettings.setVoiceBackend(it.wireValue) },
                )
                SettingsRoute.Terminal -> DeviceTerminalPane(localSettings, deviceSettings)
                SettingsRoute.KeyboardShortcuts -> DeviceKeyboardShortcutsPane(Modifier.fillMaxSize())
                SettingsRoute.ReleaseNotes -> ReleaseNotesPane(Modifier.fillMaxSize())
                SettingsRoute.Diagnostics -> DeviceDiagnosticsPane(Modifier.fillMaxSize())
                SettingsRoute.DesktopIndex -> DesktopSettingsIndex(
                    host = host,
                    onOpen = onOpenRoute,
                    onOpenSchedules = onOpenSchedules,
                    onOpenIntegrations = onOpenSettingsIntegrations,
                    onOpenAdvanced = onOpenAdvancedOperations,
                    onOpenBrowser = onOpenBrowserMirror,
                    offersExperiments = access.canRead && entry?.settings.experimentalRuntime()?.visible == true,
                    environmentsAvailable = environmentsAvailable,
                    onOpenEnvironments = { onOpenRoute(SettingsRoute.Environments) },
                )
                SettingsRoute.ArchivedThreads -> archivedThreads(Modifier.fillMaxSize())
                SettingsRoute.SessionImport -> sessionImportPane?.invoke(Modifier.fillMaxSize())
                    ?: SettingsLoading(stringResource(R.string.settings_not_ready))
                SettingsRoute.Plugins -> HostPluginsManagementPane(
                    projectId = null,
                    modifier = Modifier.fillMaxSize(),
                )
                SettingsRoute.GlobalMcp -> GlobalMcpSettingsPane(
                    state = globalMcp,
                    projects = globalMcpProjects,
                    canManage = access.canManageProjects,
                    controller = composition.globalMcp,
                    onDiscover = onOpenSettingsIntegrations,
                    modifier = Modifier.fillMaxSize(),
                )
                SettingsRoute.Environments -> {
                    val environments = composition.environments
                    if (environments != null && environmentState != null) {
                        SettingsEnvironmentsPane(
                            state = environmentState,
                            controller = environments,
                            onUse = onUseEnvironmentHost,
                            modifier = Modifier.fillMaxSize(),
                        )
                    } else {
                        SettingsLoading(stringResource(R.string.environments_unavailable))
                    }
                }
                else -> SettingsPaneContent(
                    pane = requireNotNull(currentPane),
                    host = host,
                    lease = lease,
                    entry = entry,
                    access = access,
                    mutation = mutation,
                    leaseKey = leaseKey,
                    composition = composition,
                    replayCache = replayCache,
                    localSettings = localSettings,
                    deviceSettings = deviceSettings,
                    usageDisplayMode = localSettings.usageDisplayMode,
                    onSetUsageDisplayMode = deviceSettings::setUsageDisplayMode,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }
    }
}

@Composable
private fun SettingsPaneContent(
    pane: SettingsPane,
    host: SettingsHostMetadata?,
    lease: SettingsHostLease?,
    entry: SettingsHostInformationEntry?,
    access: SettingsUiAccess,
    mutation: SettingsMutationState,
    leaseKey: String?,
    composition: SettingsUiComposition,
    replayCache: HostReplayCacheUi,
    localSettings: DeviceSettingsState,
    deviceSettings: DeviceSettingsPreferences,
    usageDisplayMode: com.poracode.app.storage.UsageDisplayMode,
    onSetUsageDisplayMode: (com.poracode.app.storage.UsageDisplayMode) -> Unit,
    modifier: Modifier,
) {
    when (pane) {
        SettingsPane.Host -> SettingsHostPane(host, lease, access, modifier)
        SettingsPane.Agents -> SettingsAgentsPane(
            entry = entry,
            access = access,
            replayCache = replayCache,
            mutation = mutation,
            onSaveSettings = composition.controller::saveSettings,
            onRetry = { composition.controller.refresh(SettingsPane.Agents) },
            modifier = modifier,
        )
        SettingsPane.Crews -> CrewsSettingsPane(
            entry = entry,
            access = access,
            mutation = mutation,
            replayCache = replayCache,
            onSave = composition.controller::saveSettings,
            onRetry = { composition.controller.refresh(SettingsPane.Crews) },
            modifier = modifier,
        )
        SettingsPane.Usage -> SettingsUsagePane(
            entry = entry,
            access = access,
            replayCache = replayCache,
            usageDisplayMode = usageDisplayMode,
            onSetUsageDisplayMode = onSetUsageDisplayMode,
            onRetry = { composition.controller.refresh(SettingsPane.Usage) },
            modifier = modifier,
        )
        SettingsPane.Profile -> SettingsProfilePane(
            entry = entry,
            access = access,
            mutation = mutation,
            leaseKey = leaseKey,
            onSave = { composition.controller.saveProfile(it.request()) },
            onRetry = { composition.controller.refresh(SettingsPane.Profile) },
            onQueryChange = composition.controller::refreshProfileWithQuery,
            modifier = modifier,
        )
        SettingsPane.Preferences -> SettingsPreferencesPane(
            entry = entry,
            access = access,
            mutation = mutation,
            leaseKey = leaseKey,
            onSave = { draft, baseline ->
                draft.patchFrom(baseline)?.let(composition.controller::saveSettings)
            },
            onRetry = { composition.controller.refresh(SettingsPane.Preferences) },
            modifier = modifier,
        )
        SettingsPane.Memory -> SettingsMemoryPane(
            entry = entry,
            access = access,
            mutation = mutation,
            leaseKey = leaseKey,
            onSave = { draft, baseline ->
                draft.patchFrom(baseline)?.let(composition.controller::saveSettings)
            },
            onRetry = { composition.controller.refresh(SettingsPane.Memory) },
            modifier = modifier,
        )
        SettingsPane.Git -> SettingsGitPane(
            entry = entry,
            access = access,
            mutation = mutation,
            leaseKey = leaseKey,
            onSaveHost = composition.controller::saveSettings,
            onRetry = { composition.controller.refresh(SettingsPane.Git) },
            modifier = modifier,
        )
        SettingsPane.Workspace -> SettingsWorkspacePane(
            entry = entry,
            access = access,
            mutation = mutation,
            leaseKey = leaseKey,
            onSave = { draft, baseline ->
                draft.patchFrom(baseline)?.let(composition.controller::saveSettings)
            },
            onRetry = { composition.controller.refresh(SettingsPane.Workspace) },
            hostPlatform = host?.platform,
            modifier = modifier,
        )
        SettingsPane.Threads -> SettingsThreadsPane(
            localSettings = localSettings,
            deviceSettings = deviceSettings,
            entry = entry,
            access = access,
            mutation = mutation,
            onSaveHost = composition.controller::saveSettings,
            onRetry = { composition.controller.refresh(SettingsPane.Threads) },
            modifier = modifier,
        )
        SettingsPane.Experimental -> SettingsExperimentalPane(
            entry = entry,
            access = access,
            mutation = mutation,
            onSave = composition.controller::saveSettings,
            onRetry = { composition.controller.refresh(SettingsPane.Experimental) },
            modifier = modifier,
        )
        SettingsPane.Search -> SettingsSearchExclusionsPane(
            entry = entry,
            access = access,
            mutation = mutation,
            leaseKey = leaseKey,
            onSave = { draft, baseline ->
                draft.patchFrom(baseline)?.let(composition.controller::saveSettings)
            },
            onRetry = { composition.controller.refresh(SettingsPane.Search) },
            modifier = modifier,
        )
        SettingsPane.Environments -> Unit
    }
}
