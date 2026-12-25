package com.poracode.app.ui.projects

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.model.RemoteProject
import com.poracode.app.model.displayPath
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.settings.GlobalMcpSettingsController
import com.poracode.app.ui.settings.HostMemoryCatalogPane
import com.poracode.app.ui.settings.HostPluginsManagementPane
import com.poracode.app.ui.settingsintegrations.SettingsIntegrationsPage
import com.poracode.app.ui.repositories.LocalRepositories
import com.poracode.app.ui.repositories.ProjectRepositoriesSettings
import com.poracode.app.ui.repositories.rememberShowsRepositorySettings
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun ProjectDetailPane(
    runtime: ProjectSessionRuntime,
    lease: ProjectHostLease,
    project: RemoteProject,
    identity: ProjectIdentity,
    access: ProjectUiAccess,
    commandBusy: Boolean,
    inheritedSettings: ProjectInheritedSettings,
    canOpenTerminal: Boolean,
    page: ProjectSettingsPage,
    synced: Boolean,
    onSetSynced: (Boolean) -> Unit,
    onOpenPage: (ProjectSettingsPage) -> Unit,
    onOpenIntegrations: (SettingsIntegrationsPage) -> Unit,
    mcpController: GlobalMcpSettingsController,
    onOpenWorkspace: () -> Unit,
    onOpenTerminal: () -> Unit,
    onOpenAdvanced: () -> Unit,
    onOpenImportSession: (() -> Unit)? = null,
    onRemoved: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val catalogs by runtime.catalog.state.collectAsStateWithLifecycle()
    val catalog = catalogs.currentCatalog(lease)
    val header: @Composable (Modifier) -> Unit = { headerModifier ->
        ProjectDetailHeader(
            project = project,
            catalogFailure = catalog?.failure,
            setupFailed = catalog?.setupFailure != null,
            canImport = onOpenImportSession != null && access.canOperate,
            onOpenImportSession = onOpenImportSession,
            modifier = headerModifier,
        )
    }

    // Memory and Plugins host panes own their own LazyColumn; render them inside a
    // bounded Column instead of nesting a LazyColumn inside a LazyColumn.
    if (page == ProjectSettingsPage.Memory || page == ProjectSettingsPage.Plugins) {
        Column(modifier.fillMaxSize()) {
            header(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp))
            if (page == ProjectSettingsPage.Memory) {
                HostMemoryCatalogPane(
                    projectId = project.id,
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                )
            } else {
                HostPluginsManagementPane(
                    projectId = project.id,
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                )
            }
        }
        return
    }

    LazyColumn(
        modifier = modifier.fillMaxSize().padding(horizontal = 16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        item(key = "header-${identity.connectionId.value}:${identity.projectId}") {
            header(Modifier.fillMaxWidth().padding(top = 16.dp))
        }
        item(key = "page-${page.name}-${identity.connectionId.value}:${identity.projectId}") {
            when (page) {
                ProjectSettingsPage.Index -> ProjectSettingsIndex(
                    onOpenPage = onOpenPage,
                    onOpenSkills = { onOpenIntegrations(SettingsIntegrationsPage.Skills) },
                    onOpenWorkspace = onOpenWorkspace,
                    onOpenTerminal = onOpenTerminal,
                    onOpenAdvanced = onOpenAdvanced,
                    workspaceEnabled = access.canRead,
                    terminalEnabled = access.canOperate && canOpenTerminal,
                    showsRepositories = rememberShowsRepositorySettings(identity),
                )
                ProjectSettingsPage.General -> ProjectGeneralSection(
                    runtime = runtime,
                    lease = lease,
                    project = project,
                    identity = identity,
                    access = access,
                    commandBusy = commandBusy,
                    synced = synced,
                    onSetSynced = onSetSynced,
                    onRemoved = onRemoved,
                )
                ProjectSettingsPage.Worktrees -> ProjectWorktreeSettingsSection(
                    runtime = runtime,
                    project = project,
                    identity = identity,
                    access = access,
                    commandBusy = commandBusy,
                    inheritedSettings = inheritedSettings,
                )
                ProjectSettingsPage.Repositories -> LocalRepositories.current?.let {
                    ProjectRepositoriesSettings(it, identity.connectionId, identity.projectId)
                }
                ProjectSettingsPage.Actions -> ProjectActionsSettingsSection(
                    runtime = runtime,
                    project = project,
                    identity = identity,
                    access = access,
                    commandBusy = commandBusy,
                )
                ProjectSettingsPage.Mcp -> ProjectMcpSection(
                    runtime = runtime,
                    identity = identity,
                    access = access,
                    commandBusy = commandBusy,
                    onDiscover = { onOpenIntegrations(SettingsIntegrationsPage.Mcp) },
                    mcpController = mcpController,
                )
                ProjectSettingsPage.Search -> ProjectSearchSettingsSection(
                    runtime = runtime,
                    project = project,
                    identity = identity,
                    access = access,
                    commandBusy = commandBusy,
                    inheritedSettings = inheritedSettings,
                )
                ProjectSettingsPage.Notes -> ProjectNotesSection(runtime, identity, access)
                ProjectSettingsPage.Memory,
                ProjectSettingsPage.Plugins,
                -> Unit
            }
        }
        item { Spacer(Modifier.height(32.dp)) }
    }
}

@Composable
private fun ProjectDetailHeader(
    project: RemoteProject,
    catalogFailure: com.poracode.app.session.projects.ProjectOperationFailure?,
    setupFailed: Boolean,
    canImport: Boolean,
    onOpenImportSession: (() -> Unit)?,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    Column(modifier, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            project.name,
            style = MaterialTheme.typography.titleLarge.copy(fontSize = 15.sp),
            color = colors.foreground,
        )
        Text(
            project.location.displayPath(),
            style = PoracodeTextStyles.rowDescription,
            color = colors.muted,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        if (project.disabled == true) {
            Text(
                stringResource(R.string.projects_disabled),
                color = colors.danger,
                style = MaterialTheme.typography.labelMedium,
            )
        }
        ProjectFailureText(catalogFailure, Modifier.padding(top = 6.dp))
        if (setupFailed) {
            PoracodeStatusBanner(
                message = stringResource(R.string.projects_setup_detection_failed),
                tone = PoracodeBannerTone.Danger,
                modifier = Modifier.padding(top = 6.dp),
            )
        }
        if (canImport && onOpenImportSession != null) {
            PoracodeActionButton(
                label = stringResource(R.string.session_import_title),
                icon = PoracodeIcons.Download,
                variant = PoracodeButtonVariant.Tonal,
                onClick = onOpenImportSession,
                modifier = Modifier.padding(top = 6.dp),
            )
        }
    }
}
