package com.poracode.app.ui.projects

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Scaffold
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.model.RemoteProject
import com.poracode.app.session.projects.CatalogProject
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.ui.components.CompactAppBarTitle
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.PoracodeBottomBar
import com.poracode.app.ui.components.PoracodeCircleButton
import com.poracode.app.ui.components.PoracodeHazeHost
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodePaneHeader
import com.poracode.app.ui.components.PoracodeTopAppBar
import com.poracode.app.ui.components.PoracodeTwoPanePage
import com.poracode.app.ui.components.rememberPredictiveBackModifier
import com.poracode.app.ui.settings.GlobalMcpSettingsController
import com.poracode.app.ui.settingsintegrations.SettingsIntegrationsPage
import com.poracode.app.ui.theme.PoracodeIcons

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ProjectManagementLayout(
    runtime: ProjectSessionRuntime,
    lease: ProjectHostLease?,
    access: ProjectUiAccess,
    projects: List<CatalogProject>,
    selected: RemoteProject?,
    selectedProjectId: String?,
    detailPage: ProjectSettingsPage,
    busy: Boolean,
    excludedProjectIds: Map<String, Set<String>>,
    inheritedSettings: ProjectInheritedSettings,
    canOpenTerminal: Boolean,
    mcpController: GlobalMcpSettingsController,
    hostName: String?,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    onShowAdd: () -> Unit,
    onSelectProject: (String?) -> Unit,
    onOpenSettings: (String) -> Unit,
    onSetDetailPage: (ProjectSettingsPage) -> Unit,
    onSetSynced: (ClientConnectionId, String, Boolean) -> Unit,
    onOpenWorkspace: (String) -> Unit,
    onOpenIntegrations: (ProjectIdentity, SettingsIntegrationsPage) -> Unit,
    onOpenTerminal: (ProjectIdentity, String?) -> Unit,
    onOpenAdvanced: (ProjectIdentity) -> Unit,
    onOpenImportSession: ((RemoteProject) -> Unit)?,
    onToggleEnabled: (CatalogProject) -> Unit,
    onRemoveProject: (CatalogProject) -> Unit,
    onRemovedSelected: () -> Unit,
) {
    val detailContent: @Composable (Modifier) -> Unit = { detailModifier ->
        val selectedIdentity = selected?.let { lease?.identity(it.id) }
        when {
            selected == null -> ProjectEmptyDetail(detailModifier)
            lease == null || selectedIdentity == null -> EmptyStateView(
                title = selected.name,
                message = stringResource(R.string.projects_session_offline_detail),
                modifier = detailModifier,
            )
            else -> ProjectDetailPane(
                runtime = runtime,
                lease = lease,
                project = selected,
                identity = selectedIdentity,
                access = access,
                commandBusy = busy,
                inheritedSettings = inheritedSettings,
                canOpenTerminal = canOpenTerminal,
                page = detailPage,
                synced = selected.id !in excludedProjectIds[lease.connectionId.value].orEmpty(),
                onSetSynced = { synced -> onSetSynced(lease.connectionId, selected.id, synced) },
                onOpenPage = onSetDetailPage,
                onOpenIntegrations = { page -> onOpenIntegrations(selectedIdentity, page) },
                mcpController = mcpController,
                onOpenWorkspace = { onOpenWorkspace(selected.id) },
                onOpenTerminal = { onOpenTerminal(selectedIdentity, null) },
                onOpenAdvanced = { onOpenAdvanced(selectedIdentity) },
                onOpenImportSession = onOpenImportSession?.let { open -> { open(selected) } },
                onRemoved = onRemovedSelected,
                modifier = detailModifier,
            )
        }
    }

    val listPane: @Composable (Modifier, Boolean) -> Unit = { listModifier, inSidebar ->
        ProjectListPane(
            projects = projects,
            selectedProjectId = if (inSidebar) selectedProjectId else null,
            onSelect = { onSelectProject(it) },
            onOpenSettings = onOpenSettings,
            isSynced = { item ->
                item.identity.projectId !in excludedProjectIds[
                    item.identity.connectionId.value
                ].orEmpty()
            },
            onSetSynced = { item, synced ->
                onSetSynced(item.identity.connectionId, item.identity.projectId, synced)
            },
            onOpenWorkspace = { item -> onOpenWorkspace(item.identity.projectId) },
            onOpenTerminal = { item, command -> onOpenTerminal(item.identity, command) },
            onToggleEnabled = onToggleEnabled,
            onRemove = onRemoveProject,
            manageEnabled = access.canManage && !busy,
            workspaceEnabled = access.canRead,
            terminalEnabled = access.canOperate && canOpenTerminal,
            inSidebar = inSidebar,
            modifier = listModifier,
            hostName = hostName,
        )
    }

    PoracodeTwoPanePage(
        splitBreakpointDp = 720.dp,
        defaultSidebarWidthDp = 300.dp,
        wideSidebarBreakpointDp = 900.dp,
        wideSidebarWidthDp = 340.dp,
        centerDetailMaxWidth = 720.dp,
        compactContent = {
            val compactBack = {
                when {
                    selectedProjectId != null && detailPage != ProjectSettingsPage.Index ->
                        onSetDetailPage(ProjectSettingsPage.Index)
                    selectedProjectId != null -> onSelectProject(null)
                    else -> onBack()
                }
            }
            val backModifier = rememberPredictiveBackModifier(onBack = compactBack)
            Scaffold(
                modifier = backModifier,
                topBar = {
                    PoracodeTopAppBar(
                        title = {
                            CompactAppBarTitle(
                                when {
                                    selected != null && detailPage != ProjectSettingsPage.Index ->
                                        stringResource(detailPage.title)
                                    selected != null -> selected.name
                                    else -> stringResource(R.string.projects_manage_title)
                                },
                            )
                        },
                        navigationIcon = {
                            IconButton(onClick = compactBack) {
                                Icon(PoracodeIcons.ArrowBack, stringResource(R.string.back))
                            }
                        },
                    )
                },
            ) { padding ->
                PoracodeHazeHost(enabled = selected == null) { backdrop ->
                    Box(
                        Modifier
                            .fillMaxSize()
                            .padding(padding)
                            .consumeWindowInsets(padding),
                    ) {
                        Column(Modifier.fillMaxSize().then(backdrop)) {
                            if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                            ProjectAccessBanner(lease, access)
                            if (selected != null) {
                                detailContent(Modifier.weight(1f).fillMaxWidth())
                            } else {
                                listPane(Modifier.weight(1f).fillMaxWidth(), false)
                            }
                        }
                        if (selected == null) {
                            PoracodeBottomBar(
                                modifier = Modifier.align(Alignment.BottomCenter),
                                leading = {
                                    PoracodeCircleButton(
                                        icon = PoracodeIcons.Refresh,
                                        contentDescription = stringResource(R.string.refresh_projects),
                                        onClick = onRefresh,
                                        enabled = access.online && access.ready,
                                    )
                                },
                                trailing = {
                                    PoracodeCircleButton(
                                        icon = PoracodeIcons.Add,
                                        contentDescription = stringResource(R.string.projects_add_title),
                                        onClick = onShowAdd,
                                        enabled = access.canManage && !busy,
                                    )
                                },
                            )
                        }
                    }
                }
            }
        },
        sidebar = { sidebarModifier ->
            val splitBack = {
                if (selectedProjectId != null && detailPage != ProjectSettingsPage.Index) {
                    onSetDetailPage(ProjectSettingsPage.Index)
                } else {
                    onBack()
                }
            }
            val backModifier = rememberPredictiveBackModifier(onBack = splitBack)
            Column(
                sidebarModifier
                    .then(backModifier)
                    .statusBarsPadding()
                    .navigationBarsPadding(),
            ) {
                PoracodePaneHeader(
                    title = stringResource(R.string.projects_manage_title),
                    horizontalPadding = 6.dp,
                    leading = {
                        PoracodeIconButton(
                            icon = PoracodeIcons.ArrowBack,
                            contentDescription = stringResource(R.string.back),
                            onClick = splitBack,
                        )
                    },
                    trailing = {
                        PoracodeIconButton(
                            icon = PoracodeIcons.Refresh,
                            contentDescription = stringResource(R.string.refresh_projects),
                            onClick = onRefresh,
                            enabled = access.online && access.ready,
                        )
                        PoracodeIconButton(
                            icon = PoracodeIcons.Add,
                            contentDescription = stringResource(R.string.projects_add_title),
                            onClick = onShowAdd,
                            enabled = access.canManage && !busy,
                        )
                    },
                )
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                listPane(Modifier.weight(1f).fillMaxWidth(), true)
            }
        },
        detail = {
            Column(Modifier.fillMaxSize()) {
                if (selected != null && detailPage != ProjectSettingsPage.Index) {
                    PoracodePaneHeader(
                        title = stringResource(detailPage.title),
                        horizontalPadding = 8.dp,
                        leading = {
                            PoracodeIconButton(
                                icon = PoracodeIcons.ArrowBack,
                                contentDescription = stringResource(R.string.back),
                                onClick = { onSetDetailPage(ProjectSettingsPage.Index) },
                            )
                        },
                    )
                }
                ProjectAccessBanner(lease, access)
                detailContent(Modifier.weight(1f).fillMaxWidth())
            }
        },
    )
}
