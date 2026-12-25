package com.poracode.app.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.session.AppSession
import com.poracode.app.session.advancedops.AdvancedOpsProductionComposition
import com.poracode.app.session.ports.PortForwardRuntime
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.session.richchat.RichChatHostLease
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.richchat.canOperateTerminal
import com.poracode.app.storage.DeviceSettingsState
import com.poracode.app.ui.home.HomeProjectFilterPresentation
import com.poracode.app.ui.home.HomeProjectUtility
import com.poracode.app.ui.hosts.HostSwitcherScreen
import com.poracode.app.ui.ports.PortForwardScreen
import com.poracode.app.ui.projects.ProjectInheritedSettings
import com.poracode.app.ui.projects.ProjectManagementDestination
import com.poracode.app.ui.projects.ProjectManagementScreen
import com.poracode.app.ui.settings.SettingsPane
import com.poracode.app.ui.settings.SettingsRoute
import com.poracode.app.ui.settings.SettingsUiComposition
import com.poracode.app.ui.terminal.ProjectTerminalScreen

@Composable
internal fun ProjectUtilityDestinationContent(
    destination: HomeDestination.ProjectUtility,
    navigation: PoracodeNavigationState,
    projects: ProjectSessionRuntime,
    richChat: RichChatSessionRuntime,
    richChatHostLease: RichChatHostLease?,
    session: AppSession,
    state: AppSession.UiState,
    deviceSettingsState: DeviceSettingsState,
    projectInheritedSettings: ProjectInheritedSettings,
    settings: SettingsUiComposition,
    advanced: AdvancedOpsProductionComposition,
) {
    if (destination.utility == HomeProjectUtility.Terminal) {
        val selectedConnectionId = ClientConnectionId(destination.connectionId)
        val project = HomeProjectFilterPresentation.resolveProject(
            connectionId = selectedConnectionId,
            projectId = destination.projectId,
            selectedConnectionId = selectedConnectionId,
            selectedSnapshot = state.snapshot,
            hostSnapshots = state.hostSnapshots,
        )
        val terminalLease = richChatHostLease?.takeIf { it.connectionId == selectedConnectionId }
        ProjectTerminalScreen(
            runtime = richChat,
            canOperate = terminalLease.canOperateTerminal(),
            projectName = project?.name,
            projectLocation = project?.location,
            activationKey = terminalLease?.let { "${it.connectionId.value}:${it.generation}" },
            initialCommand = destination.initialCommand,
            terminalTextSizeSp = deviceSettingsState.projectTerminalTextSizeSp,
            onBack = navigation::clearProjectUtility,
        )
    } else {
        ProjectManagementScreen(
            runtime = projects,
            onBack = navigation::clearProjectUtility,
            onRefresh = session::refreshSnapshot,
            inheritedSettings = projectInheritedSettings,
            onLoadInheritedSettings = {
                settings.controller.refresh(SettingsPane.Preferences)
            },
            canOpenTerminal = richChatHostLease.canOperateTerminal() &&
                richChatHostLease?.connectionId == state.hostCatalog.selectedConnectionId,
            initialProjectId = destination.projectId,
            initialPullRequestNumber = destination.initialPullRequestNumber,
            initialWorktreePath = destination.worktreePath,
            initialDestination = when (destination.utility) {
                HomeProjectUtility.Notes -> ProjectManagementDestination.Notes
                HomeProjectUtility.PullRequests -> ProjectManagementDestination.PullRequests
                HomeProjectUtility.GithubActions -> ProjectManagementDestination.GithubActions
                HomeProjectUtility.Terminal -> ProjectManagementDestination.Detail
                HomeProjectUtility.Workspace -> ProjectManagementDestination.Git
            },
            onOpenIntegrations = navigation::openSettingsIntegrations,
            mcpController = settings.globalMcp,
            onOpenTerminal = { identity, command ->
                richChat.closeThread()
                session.closeThread()
                navigation.openProjectUtility(
                    identity.projectId,
                    identity.connectionId.value,
                    HomeProjectUtility.Terminal,
                    command,
                )
            },
            onOpenAdvanced = { identity ->
                advanced.selectProject(identity.projectId)
                navigation.advancedOperationsConnectionId = identity.connectionId.value
                navigation.showAdvancedOperations = true
            },
            onOpenImportSession = { _ ->
                navigation.clearProjectUtility()
                navigation.settingsConnectionId = state.hostCatalog.selectedConnectionId?.value
                navigation.settingsPane = SettingsRoute.SessionImport.name
            },
            hostName = state.hostCatalog.hosts
                .firstOrNull { it.connectionId == state.hostCatalog.selectedConnectionId }
                ?.label,
        )
    }
}

@Composable
internal fun ProjectsDestinationContent(
    navigation: PoracodeNavigationState,
    projects: ProjectSessionRuntime,
    richChat: RichChatSessionRuntime,
    richChatHostLease: RichChatHostLease?,
    session: AppSession,
    state: AppSession.UiState,
    projectInheritedSettings: ProjectInheritedSettings,
    settings: SettingsUiComposition,
    advanced: AdvancedOpsProductionComposition,
) {
    ProjectManagementScreen(
        runtime = projects,
        onBack = { navigation.showProjects = false },
        onRefresh = session::refreshSnapshot,
        inheritedSettings = projectInheritedSettings,
        onLoadInheritedSettings = {
            settings.controller.refresh(SettingsPane.Preferences)
        },
        canOpenTerminal = richChatHostLease.canOperateTerminal() &&
            richChatHostLease?.connectionId == state.hostCatalog.selectedConnectionId,
        onOpenIntegrations = navigation::openSettingsIntegrations,
        mcpController = settings.globalMcp,
        onOpenTerminal = { identity, command ->
            richChat.closeThread()
            session.closeThread()
            navigation.openProjectUtility(
                identity.projectId,
                identity.connectionId.value,
                HomeProjectUtility.Terminal,
                command,
            )
            navigation.showProjects = false
        },
        onOpenAdvanced = { identity ->
            advanced.selectProject(identity.projectId)
            navigation.advancedOperationsConnectionId = identity.connectionId.value
            navigation.showAdvancedOperations = true
        },
        onOpenImportSession = { _ ->
            navigation.showProjects = false
            navigation.settingsConnectionId = state.hostCatalog.selectedConnectionId?.value
            navigation.settingsPane = SettingsRoute.SessionImport.name
        },
        hostName = state.hostCatalog.hosts
            .firstOrNull { it.connectionId == state.hostCatalog.selectedConnectionId }
            ?.label,
    )
}

@Composable
internal fun PortsDestinationContent(
    navigation: PoracodeNavigationState,
    ports: PortForwardRuntime,
    openExternalUrl: (String) -> Unit,
) {
    PortForwardScreen(
        controller = ports.controller,
        onBack = { navigation.showPorts = false },
        openBrowser = openExternalUrl,
    )
}

@Composable
internal fun HostsDestinationContent(
    navigation: PoracodeNavigationState,
    session: AppSession,
    state: AppSession.UiState,
    pairWithPermission: (AppSession.PairingInput) -> Unit,
) {
    var pendingEnvironmentsHostId by rememberSaveable { mutableStateOf<String?>(null) }
    LaunchedEffect(
        pendingEnvironmentsHostId,
        state.hostCatalog.selectedConnectionId,
        state.phase,
    ) {
        val target = pendingEnvironmentsHostId ?: return@LaunchedEffect
        if (state.hostCatalog.selectedConnectionId?.value == target &&
            state.phase == AppSession.Phase.Ready
        ) {
            pendingEnvironmentsHostId = null
            navigation.showHosts = false
            navigation.settingsConnectionId = target
            navigation.settingsPane = SettingsRoute.Environments.name
        }
    }
    HostSwitcherScreen(
        catalog = state.hostCatalog,
        onBack = navigation::closeHostSwitcher,
        onSelect = session::selectHost,
        onRemove = session::removeHost,
        onRename = session::renameHost,
        onOpenProjects = { connectionId ->
            navigation.pendingHostConnectionId = connectionId.value
            navigation.pendingHostDestination = HostDestination.Projects.name
            if (state.hostCatalog.selectedConnectionId != connectionId) {
                session.selectHost(connectionId)
            }
        },
        onOpenDesktopSettings = { connectionId ->
            navigation.pendingHostConnectionId = connectionId.value
            navigation.pendingHostDestination = HostDestination.DesktopSettings.name
            if (state.hostCatalog.selectedConnectionId != connectionId) {
                session.selectHost(connectionId)
            }
        },
        onOpenEnvironments = { connectionId ->
            if (state.hostCatalog.selectedConnectionId == connectionId &&
                state.phase == AppSession.Phase.Ready
            ) {
                navigation.showHosts = false
                navigation.settingsConnectionId = connectionId.value
                navigation.settingsPane = SettingsRoute.Environments.name
            } else {
                pendingEnvironmentsHostId = connectionId.value
                session.selectHost(connectionId)
            }
        },
        onPair = pairWithPermission,
        selectedConnectionState = state.socketState,
        pairingBusy = state.isPairing,
        navigationBusy = navigation.pendingHostConnectionId != null || pendingEnvironmentsHostId != null,
        pairingError = state.globalError,
        onDismissPairingError = {
            state.globalError?.let(session::clearGlobalError)
        },
    )
}
