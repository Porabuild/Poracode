package com.poracode.app.ui

import com.poracode.app.model.RemoteEnvironmentDescriptor
import androidx.compose.runtime.Composable
import com.poracode.app.push.PushUiState
import com.poracode.app.session.AppSession
import com.poracode.app.session.advancedops.AdvancedOpsProductionComposition
import com.poracode.app.session.browsermirror.BrowserMirrorComposition
import com.poracode.app.session.threads.ThreadSessionRuntime
import com.poracode.app.storage.DeviceSettingsPreferences
import com.poracode.app.ui.advancedops.AdvancedOperationsScreen
import com.poracode.app.ui.browsermirror.BrowserMirrorScreen
import com.poracode.app.ui.onboarding.OnboardingScreen
import com.poracode.app.ui.projects.ProjectInheritedSettings
import com.poracode.app.ui.remoteintegrations.RemoteIntegrationsComposition
import com.poracode.app.ui.remoteintegrations.RemoteIntegrationsScreen
import com.poracode.app.ui.remoteintegrations.RemoteIntegrationsSection
import com.poracode.app.ui.remoteintegrations.ScheduleRunThreadTarget
import com.poracode.app.ui.settings.SettingsScreen
import com.poracode.app.ui.settings.SettingsUiComposition
import com.poracode.app.ui.settingsintegrations.SettingsIntegrationsComposition
import com.poracode.app.ui.settingsintegrations.SettingsIntegrationsSessionScreen
import com.poracode.app.ui.settingsintegrations.importDiscoveredMcp
import com.poracode.app.ui.thread.ArchivedThreadsPane

/**
 * Per-destination content for the Home root, extracted out of `PoracodeApp.kt`.
 *
 * Every function reads its identity parameters from the [HomeDestination] snapshot
 * rather than live [PoracodeNavigationState] fields so outgoing exit transitions
 * never crash mid-animation.
 */
@Composable
internal fun PendingPairConfirmDestinationContent(
    state: AppSession.UiState,
    session: AppSession,
    pairWithPermission: (AppSession.PairingInput) -> Unit,
    confirmWithPermission: () -> Unit,
) {
    OnboardingScreen(
        state = state,
        onPair = pairWithPermission,
        onUnpair = session::unpair,
        onConfirmPendingPair = confirmWithPermission,
        onCancelPendingPair = session::cancelPendingPair,
        onSelectHost = session::selectHost,
    )
}

@Composable
internal fun AdvancedOperationsDestinationContent(
    navigation: PoracodeNavigationState,
    advanced: AdvancedOpsProductionComposition,
    defaultContentLanguage: String?,
) {
    AdvancedOperationsScreen(
        composition = advanced,
        defaultContentLanguage = defaultContentLanguage,
        onBack = {
            navigation.showAdvancedOperations = false
            navigation.advancedOperationsConnectionId = null
        },
    )
}

@Composable
internal fun BrowserMirrorDestinationContent(
    navigation: PoracodeNavigationState,
    browserMirror: BrowserMirrorComposition,
) {
    BrowserMirrorScreen(
        controller = browserMirror.controller,
        onBack = {
            navigation.showBrowserMirror = false
            navigation.browserMirrorConnectionId = null
        },
    )
}

@Composable
internal fun SettingsIntegrationsDestinationContent(
    destination: HomeDestination.SettingsIntegrations,
    navigation: PoracodeNavigationState,
    settingsIntegrations: SettingsIntegrationsComposition,
    settings: SettingsUiComposition,
) {
    SettingsIntegrationsSessionScreen(
        composition = settingsIntegrations,
        onImportMcp = settings::importDiscoveredMcp,
        onBack = {
            navigation.showSettingsIntegrations = false
            navigation.settingsIntegrationsProjectId = null
            navigation.settingsIntegrationsConnectionId = null
            navigation.settingsIntegrationsPage = null
        },
        initialProjectIdentity = destination.identity,
        initialPage = destination.page,
    )
}

@Composable
internal fun RemoteIntegrationsDestinationContent(
    destination: HomeDestination.RemoteIntegrations,
    navigation: PoracodeNavigationState,
    remoteIntegrations: RemoteIntegrationsComposition,
    session: AppSession,
    state: AppSession.UiState,
) {
    RemoteIntegrationsScreen(
        composition = remoteIntegrations,
        completionAgentKinds = (
            state.hostReplay.agentWindowsStatuses +
                state.hostReplay.agentWslStatuses +
                state.hostReplay.agentMergedStatuses.values
            )
            .filter {
                it.capabilities["supportsTextOnlyOneShot"] ==
                    kotlinx.serialization.json.JsonPrimitive(true)
            }
            .map { it.kind }.toSet(),
        supportsAutomationOptions =
            RemoteEnvironmentDescriptor.AUTOMATION_OPTIONS_VERSION in state.liveAutomationOptionVersions,
        scheduleThreads = session.unifiedThreads().filter {
            it.connectionId == state.hostCatalog.selectedConnectionId
        }.map {
            ScheduleRunThreadTarget(
                threadId = it.thread.id,
                presentedId = it.id,
                title = it.thread.title,
                model = it.thread.config.model,
                projectId = it.thread.projectId,
                agentKind = it.thread.agentKind,
                archived = it.thread.archived == true,
                gui = it.thread.presentationMode != "terminal",
            )
        },
        onOpenThread = { presentedId ->
            navigation.remoteIntegrationsSection = null
            navigation.remoteIntegrationsConnectionId = null
            session.openThread(presentedId)
        },
        initialSection = destination.section,
        onBack = {
            navigation.remoteIntegrationsSection = null
            navigation.remoteIntegrationsConnectionId = null
        },
    )
}

@Composable
internal fun SettingsDestinationContent(
    destination: HomeDestination.Settings,
    navigation: PoracodeNavigationState,
    settings: SettingsUiComposition,
    deviceSettings: DeviceSettingsPreferences,
    customThemes: com.poracode.app.ui.theme.CustomThemeStore,
    pushState: PushUiState,
    onPushAction: () -> Unit,
    openExternalUrl: (String) -> Unit,
    session: AppSession,
    state: AppSession.UiState,
    threads: ThreadSessionRuntime,
    projectInheritedSettings: ProjectInheritedSettings,
) {
    SettingsScreen(
        composition = settings,
        deviceSettings = deviceSettings,
        customThemes = customThemes,
        pushState = pushState,
        expectedConnectionId = destination.connectionId,
        initialPane = destination.pane,
        initialRouteOverride = destination.routeOverride,
        onBack = {
            navigation.settingsPane = null
            navigation.settingsConnectionId = null
        },
        onPushAction = onPushAction,
        onEnterDesktopSettings = {
            navigation.settingsConnectionId = state.hostCatalog.selectedConnectionId?.value
        },
        onLeaveDesktopSettings = { navigation.settingsConnectionId = null },
        onOpenWorkspaces = {
            navigation.settingsPane = null
            navigation.settingsConnectionId = null
            navigation.showWorkspaces = true
        },
        onOpenConnections = {
            navigation.settingsPane = null
            navigation.settingsConnectionId = null
            navigation.showHosts = true
        },
        onOpenSchedules = {
            navigation.remoteIntegrationsConnectionId = navigation.settingsConnectionId
            navigation.remoteIntegrationsSection = RemoteIntegrationsSection.Schedules.name
        },
        onOpenSettingsIntegrations = {
            navigation.settingsIntegrationsProjectId = null
            navigation.settingsIntegrationsConnectionId = navigation.settingsConnectionId
            navigation.showSettingsIntegrations = true
        },
        onOpenAdvancedOperations = {
            navigation.advancedOperationsConnectionId = navigation.settingsConnectionId
            navigation.showAdvancedOperations = true
        },
        onOpenBrowserMirror = {
            navigation.browserMirrorConnectionId = navigation.settingsConnectionId
            navigation.showBrowserMirror = true
        },
        onOpenPrivacy = { openExternalUrl("https://poracode.com/privacy") },
        onOpenSupport = { openExternalUrl("https://poracode.com/support") },
        onUseEnvironmentHost = session::selectHost,
        archivedThreads = { archivedModifier ->
            ArchivedThreadsPane(
                threads = session.unifiedThreads().filter {
                    it.thread.isArchived &&
                        it.connectionId == state.hostCatalog.selectedConnectionId
                },
                controller = threads.controller,
                canOperate = state.canSessionOperate,
                onOpenThread = { presentedId ->
                    navigation.settingsPane = null
                    navigation.settingsConnectionId = null
                    session.openThread(presentedId)
                },
                modifier = archivedModifier,
            )
        },
        sessionImportPane = { importModifier ->
            val selectedConnectionId = state.hostCatalog.selectedConnectionId
            val hostProjects = state.snapshot?.projects.orEmpty().filterNot { it.disabled == true }
            val hostThreads = session.unifiedThreads()
                .filter { it.connectionId == selectedConnectionId }
                .map { it.thread }
            val hostAgents = (
                state.hostReplay.agentWindowsStatuses +
                    state.hostReplay.agentWslStatuses +
                    state.hostReplay.agentMergedStatuses.values
                ).distinctBy { it.kind }
            com.poracode.app.ui.projects.SessionImportPane(
                projects = hostProjects,
                existingThreads = hostThreads,
                agents = hostAgents,
                canOperate = state.canSessionOperate,
                onLoadSessions = { filter -> settings.listImportableSessions(filter) },
                onImportSession = { projectId, cliSession, model ->
                    settings.importSession(
                        projectId,
                        cliSession,
                        model,
                        cliSession.displayTitle,
                    ).also { res ->
                        if (res.isSuccess) session.refreshSnapshot()
                    }
                },
                onOpenThread = { threadId ->
                    navigation.settingsPane = null
                    navigation.settingsConnectionId = null
                    val match = session.unifiedThreads().firstOrNull {
                        it.connectionId == selectedConnectionId && it.thread.id == threadId
                    }
                    if (match != null) session.openThread(match.id)
                },
                modifier = importModifier,
            )
        },
    )
}
