package com.poracode.app.ui.settings

import androidx.compose.animation.AnimatedContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.push.PushUiState
import com.poracode.app.storage.DeviceSettingsPreferences
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodePaneHeader
import com.poracode.app.ui.components.PoracodeTopAppBar
import com.poracode.app.ui.components.PoracodeTwoPanePage
import com.poracode.app.ui.components.rememberPredictiveBackModifier
import com.poracode.app.ui.components.rememberReducedMotion
import com.poracode.app.ui.components.sharedAxisX
import com.poracode.app.ui.theme.CustomThemeStore
import com.poracode.app.ui.theme.DEFAULT_PORACODE_THEME_ID
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch

/**
 * Adaptive settings hierarchy matching the Material 3 multi-pane architecture:
 * - Compact (`< 760dp`): single-pane Device -> Desktop -> Detail push navigation.
 * - Wide (`>= 760dp` or Book posture): persistent navigation sidebar + full-height
 *   rounded detail container via [PoracodeTwoPanePage].
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(
    composition: SettingsUiComposition,
    deviceSettings: DeviceSettingsPreferences,
    pushState: PushUiState,
    expectedConnectionId: String?,
    initialPane: SettingsPane? = null,
    initialRouteOverride: String? = null,
    customThemes: CustomThemeStore? = null,
    onBack: () -> Unit,
    onPushAction: () -> Unit,
    onEnterDesktopSettings: () -> Unit,
    onLeaveDesktopSettings: () -> Unit,
    onOpenWorkspaces: () -> Unit = {},
    onOpenSchedules: () -> Unit,
    onOpenSettingsIntegrations: () -> Unit,
    onOpenAdvancedOperations: () -> Unit,
    onOpenBrowserMirror: () -> Unit,
    onOpenPrivacy: () -> Unit,
    onOpenSupport: () -> Unit,
    archivedThreads: @Composable (Modifier) -> Unit,
    sessionImportPane: (@Composable (Modifier) -> Unit)? = null,
    onRefreshHostAgentStatuses: (suspend () -> Unit)? = null,
    onUseEnvironmentHost: (ClientConnectionId) -> Unit = {},
    modifier: Modifier = Modifier,
    onOpenConnections: (() -> Unit)? = null,
) {
    val environmentState = composition.environments?.state?.collectAsStateWithLifecycle()?.value
    val lease by composition.hostLease.collectAsStateWithLifecycle()
    val host by composition.host.collectAsStateWithLifecycle()
    val information by composition.information.state.collectAsStateWithLifecycle()
    val replayCache by composition.replayCache.collectAsStateWithLifecycle()
    val mutation by composition.controller.mutation.collectAsStateWithLifecycle()
    val globalMcp by composition.globalMcp.state.collectAsStateWithLifecycle()
    val globalMcpProjects by composition.mcpProjects.collectAsStateWithLifecycle()
    val localSettings by deviceSettings.state.collectAsStateWithLifecycle()
    val access = SettingsUiAccess.from(lease)
    val entry = lease?.key?.let(information.entries::get)
    val initialRoute = initialRouteOverride?.let { name ->
        SettingsRoute.entries.firstOrNull { it.name == name }
    } ?: initialPane?.route() ?: SettingsRoute.DeviceIndex
    var routeName by rememberSaveable(initialRoute) { mutableStateOf(initialRoute.name) }
    val route = SettingsRoute.entries.firstOrNull { it.name == routeName }
        ?: SettingsRoute.DeviceIndex
    val pane = route.pane()
    val desktopOwned = expectedConnectionId != null &&
        lease?.connectionId?.value == expectedConnectionId
    val leaseKey = lease?.let { "${it.connectionId.value}:${it.generation}" }
    val environmentsAvailable = environmentState?.capabilityAvailable == true &&
        environmentState.access.canRead
    var enteredDesktopSession by rememberSaveable { mutableStateOf(initialRoute.isDesktopRoute()) }
    var creatingCustomTheme by rememberSaveable { mutableStateOf(false) }
    var editingCustomThemeId by rememberSaveable { mutableStateOf<String?>(null) }
    val customThemeList = customThemes?.state?.collectAsStateWithLifecycle()?.value?.themes.orEmpty()

    DisposableEffect(Unit) {
        onDispose {
            if (enteredDesktopSession) onLeaveDesktopSettings()
        }
    }

    LaunchedEffect(route, lease?.key, access.canRead, expectedConnectionId) {
        if (route == SettingsRoute.DesktopIndex && desktopOwned && access.canRead && !mutation.settingsSaving) {
            composition.controller.refresh(SettingsPane.Experimental)
        }
        if (desktopOwned && (pane == SettingsPane.Host || (pane != null && access.canRead))) {
            composition.controller.refresh(pane)
        }
    }
    LaunchedEffect(route, lease?.key, access.canManageProjects, expectedConnectionId) {
        if (desktopOwned && route == SettingsRoute.GlobalMcp && access.canManageProjects) {
            composition.globalMcp.refresh()
            composition.globalMcp.refreshOauthStatus()
        }
    }
    LaunchedEffect(route, lease?.key, environmentsAvailable, expectedConnectionId) {
        if (desktopOwned && route == SettingsRoute.Environments && environmentsAvailable) {
            composition.environments?.refresh()
        }
    }

    val openRoute: (SettingsRoute) -> Unit = { target ->
        if (target.isDesktopRoute()) {
            if (!desktopOwned) onEnterDesktopSettings()
            enteredDesktopSession = true
        } else if (enteredDesktopSession && target != SettingsRoute.DeviceIndex) {
            onLeaveDesktopSettings()
            enteredDesktopSession = false
        }
        routeName = target.name
    }

    if (creatingCustomTheme || editingCustomThemeId != null) {
        val editing = editingCustomThemeId?.let { id -> customThemeList.firstOrNull { it.id == id } }
        CustomThemeEditorScreen(
            existing = editing,
            onSave = { theme ->
                customThemes?.save(theme)?.onSuccess { saved ->
                    deviceSettings.setThemeId(saved.id)
                    creatingCustomTheme = false
                    editingCustomThemeId = null
                }
            },
            onDelete = editing?.let { target ->
                {
                    customThemes?.delete(target.id)
                    if (localSettings.themeId == target.id) {
                        deviceSettings.setThemeId(DEFAULT_PORACODE_THEME_ID)
                    }
                    editingCustomThemeId = null
                }
            },
            onCancel = {
                creatingCustomTheme = false
                editingCustomThemeId = null
            },
            modifier = modifier
                .fillMaxSize()
                .background(PoracodeTheme.colors.background)
                .statusBarsPadding()
                .navigationBarsPadding(),
        )
        return
    }

    val reducedMotion = rememberReducedMotion()
    val settingsScope = rememberCoroutineScope()

    val detailBody: @Composable (SettingsRoute) -> Unit = { current ->
        SettingsDetailHost(
            current = current,
            desktopOwned = desktopOwned,
            access = access,
            host = host,
            lease = lease,
            entry = entry,
            mutation = mutation,
            leaseKey = leaseKey,
            composition = composition,
            replayCache = replayCache,
            globalMcp = globalMcp,
            globalMcpProjects = globalMcpProjects,
            environmentState = environmentState,
            environmentsAvailable = environmentsAvailable,
            localSettings = localSettings,
            deviceSettings = deviceSettings,
            pushState = pushState,
            customThemes = customThemes,
            onCreateCustomTheme = { creatingCustomTheme = true },
            onEditCustomTheme = { editingCustomThemeId = it },
            onPushAction = onPushAction,
            onOpenRoute = openRoute,
            onOpenWorkspaces = onOpenWorkspaces,
            onOpenConnections = onOpenConnections,
            onOpenSchedules = onOpenSchedules,
            onOpenSettingsIntegrations = onOpenSettingsIntegrations,
            onOpenAdvancedOperations = onOpenAdvancedOperations,
            onOpenBrowserMirror = onOpenBrowserMirror,
            onOpenPrivacy = onOpenPrivacy,
            onOpenSupport = onOpenSupport,
            archivedThreads = archivedThreads,
            sessionImportPane = sessionImportPane,
            onUseEnvironmentHost = onUseEnvironmentHost,
        )
    }

    val splitRoute = if (route == SettingsRoute.DeviceIndex || route == SettingsRoute.DesktopIndex) {
        SettingsRoute.General
    } else {
        route
    }

    PoracodeTwoPanePage(
        modifier = modifier,
        splitBreakpointDp = 760.dp,
        defaultSidebarWidthDp = 280.dp,
        centerDetailMaxWidth = 720.dp,
        compactContent = {
            val navigateBack = {
                when (route) {
                    SettingsRoute.DeviceIndex -> onBack()
                    SettingsRoute.DesktopIndex -> {
                        onLeaveDesktopSettings()
                        enteredDesktopSession = false
                    }
                    else -> Unit
                }
                routeName = (route.parent() ?: SettingsRoute.DeviceIndex).name
            }
            val compactBackModifier = rememberPredictiveBackModifier(onBack = navigateBack)
            val showRefresh = canShowRefresh(route, desktopOwned)
            val refreshEnabled = isRefreshEnabled(route, access, globalMcp, environmentState)
            Scaffold(
                modifier = Modifier.fillMaxSize().then(compactBackModifier),
                topBar = {
                    PoracodeTopAppBar(
                        title = { Text(settingsRouteTitle(route)) },
                        navigationIcon = {
                            IconButton(onClick = navigateBack) {
                                Icon(PoracodeIcons.ArrowBack, stringResource(R.string.settings_back))
                            }
                        },
                        actions = {
                            if (showRefresh) {
                                IconButton(
                                    onClick = {
                                        triggerSettingsRefresh(
                                            route, composition, settingsScope, onRefreshHostAgentStatuses,
                                        )
                                    },
                                    enabled = refreshEnabled,
                                ) {
                                    Icon(PoracodeIcons.Refresh, stringResource(R.string.settings_refresh))
                                }
                            }
                        },
                    )
                },
            ) { padding ->
                AnimatedContent(
                    targetState = route,
                    contentKey = { it.name },
                    transitionSpec = {
                        sharedAxisX(
                            forward = targetState.depth() >= initialState.depth(),
                            reducedMotion = reducedMotion,
                        )
                    },
                    modifier = Modifier.fillMaxSize().padding(padding),
                    label = "SettingsRoute",
                ) { current ->
                    detailBody(current)
                }
            }
        },
        sidebar = { sidebarModifier ->
            val splitBackModifier = rememberPredictiveBackModifier(
                onBack = {
                    if (enteredDesktopSession) {
                        onLeaveDesktopSettings()
                        enteredDesktopSession = false
                    }
                    onBack()
                },
            )
            Column(
                modifier = sidebarModifier
                    .then(splitBackModifier)
                    .statusBarsPadding()
                    .navigationBarsPadding(),
            ) {
                PoracodePaneHeader(
                    title = stringResource(R.string.settings_title),
                    horizontalPadding = 6.dp,
                    leading = {
                        PoracodeIconButton(
                            icon = PoracodeIcons.ArrowBack,
                            contentDescription = stringResource(R.string.settings_back),
                            onClick = {
                                if (enteredDesktopSession) {
                                    onLeaveDesktopSettings()
                                    enteredDesktopSession = false
                                }
                                onBack()
                            },
                        )
                    },
                )
                SplitSettingsSidebar(
                    selected = splitRoute,
                    offersExperiments = access.canRead && entry?.settings.experimentalRuntime()?.visible == true,
                    environmentsAvailable = environmentsAvailable,
                    onSelect = openRoute,
                    onOpenWorkspaces = onOpenWorkspaces,
                    onOpenConnections = onOpenConnections,
                    onOpenSchedules = onOpenSchedules,
                    onOpenIntegrations = onOpenSettingsIntegrations,
                    onOpenAdvanced = onOpenAdvancedOperations,
                    onOpenBrowser = onOpenBrowserMirror,
                    onOpenPrivacy = onOpenPrivacy,
                    onOpenSupport = onOpenSupport,
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                )
            }
        },
        detail = {
            val showRefresh = canShowRefresh(splitRoute, desktopOwned)
            val refreshEnabled = isRefreshEnabled(splitRoute, access, globalMcp, environmentState)
            Column(Modifier.fillMaxSize()) {
                PoracodePaneHeader(
                    title = settingsRouteTitle(splitRoute),
                    horizontalPadding = 20.dp,
                    trailing = {
                        if (showRefresh) {
                            PoracodeIconButton(
                                icon = PoracodeIcons.Refresh,
                                contentDescription = stringResource(R.string.settings_refresh),
                                enabled = refreshEnabled,
                                onClick = {
                                    triggerSettingsRefresh(
                                        splitRoute, composition, settingsScope, onRefreshHostAgentStatuses,
                                    )
                                },
                            )
                        }
                    },
                )
                Column(Modifier.weight(1f).fillMaxWidth()) {
                    detailBody(splitRoute)
                }
            }
        },
    )
}

private fun canShowRefresh(route: SettingsRoute, desktopOwned: Boolean): Boolean {
    val pane = route.pane()
    return desktopOwned && ((pane != null && pane != SettingsPane.Host) || route == SettingsRoute.GlobalMcp)
}

private fun isRefreshEnabled(
    route: SettingsRoute,
    access: SettingsUiAccess,
    globalMcp: GlobalMcpSettingsUiState,
    environmentState: com.poracode.app.session.environments.EnvironmentManagementController.EnvironmentUiState?,
): Boolean = when (route) {
    SettingsRoute.GlobalMcp -> access.canManageProjects && !globalMcp.mutating
    SettingsRoute.Environments -> access.canRead && environmentState?.busy == null
    else -> access.canRead
}

private fun triggerSettingsRefresh(
    route: SettingsRoute,
    composition: SettingsUiComposition,
    scope: kotlinx.coroutines.CoroutineScope,
    onRefreshHostAgentStatuses: (suspend () -> Unit)?,
) {
    val pane = route.pane()
    when {
        route == SettingsRoute.GlobalMcp -> composition.globalMcp.refresh()
        route == SettingsRoute.Environments -> composition.environments?.refresh()
        pane == SettingsPane.Agents -> {
            scope.launch {
                runCatching { onRefreshHostAgentStatuses?.invoke() }
                composition.controller.refresh(SettingsPane.Agents)
            }
        }
        pane != null -> composition.controller.refresh(pane)
    }
}
