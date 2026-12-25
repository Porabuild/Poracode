package com.poracode.app.ui.projects

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.PatchValue
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.model.ProjectPatch
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.model.RemoteProject
import com.poracode.app.model.RemoveProject
import com.poracode.app.model.UpdateProject
import com.poracode.app.session.projects.CatalogProject
import com.poracode.app.session.projects.ProjectCommandOutcome
import com.poracode.app.session.projects.ProjectSessionKey
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.ui.projects.workspace.ProjectGithubSection
import com.poracode.app.ui.projects.workspace.ProjectWorkspaceScreen
import com.poracode.app.ui.projects.workspace.ProjectWorkspaceSection
import com.poracode.app.ui.settings.GlobalMcpSettingsController
import com.poracode.app.ui.settingsintegrations.SettingsIntegrationsPage
import kotlinx.coroutines.launch

@Composable
internal fun ProjectManagementScreen(
    runtime: ProjectSessionRuntime,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    inheritedSettings: ProjectInheritedSettings,
    onLoadInheritedSettings: () -> Unit,
    canOpenTerminal: Boolean,
    onOpenIntegrations: (ProjectIdentity, SettingsIntegrationsPage) -> Unit,
    mcpController: GlobalMcpSettingsController,
    onOpenTerminal: (ProjectIdentity, String?) -> Unit,
    onOpenAdvanced: (ProjectIdentity) -> Unit,
    onOpenImportSession: ((RemoteProject) -> Unit)? = null,
    initialProjectId: String? = null,
    initialPullRequestNumber: Long? = null,
    initialDestination: ProjectManagementDestination = ProjectManagementDestination.Detail,
    hostName: String? = null,
    /** Worktree of the open thread this workspace was opened from. */
    initialWorktreePath: String? = null,
) {
    val lease by runtime.hostLease.collectAsStateWithLifecycle()
    val guideWriters by runtime.guideWriters.collectAsStateWithLifecycle()
    val catalogs by runtime.catalog.state.collectAsStateWithLifecycle()
    val excludedProjectIds by runtime.syncPreferences.excludedProjectIds
        .collectAsStateWithLifecycle()
    val currentCatalog = catalogs.currentCatalog(lease)
    // Retain latest host-owned rows while offline so device-local sync can still be changed.
    val catalog = catalogs.displayCatalog(lease)
    val access = ProjectUiAccess.from(lease)
    val exactInheritedSettings = inheritedSettings.takeIf {
        it.connectionId == lease?.connectionId
    } ?: ProjectInheritedSettings()
    val projects = catalog?.orderedProjects.orEmpty().manageableProjects()
    val busy = (currentCatalog?.activeCommands ?: 0) > 0
    val initialWorkspace = initialDestination.workspaceEntryPoint()
    val initialSelection = projectManagementSelection(initialProjectId, initialDestination)
    var selectedProjectId by rememberSaveable(initialProjectId, initialDestination) {
        mutableStateOf(initialSelection.selectedProjectId)
    }
    var workspaceProjectId by rememberSaveable(initialProjectId, initialDestination) {
        mutableStateOf(initialSelection.workspaceProjectId)
    }
    var detailPage by rememberSaveable(initialProjectId, initialDestination) {
        mutableStateOf(ProjectSettingsPage.Index)
    }
    var showAdd by rememberSaveable { mutableStateOf(false) }
    var observedLeaseKey by remember { mutableStateOf<ProjectSessionKey?>(null) }
    val scope = rememberCoroutineScope()

    fun setProjectEnabled(item: CatalogProject) {
        scope.launch {
            runtime.catalog.execute(
                item.identity,
                UpdateProject(
                    item.identity.projectId,
                    ProjectPatch(disabled = PatchValue.Set(item.project.disabled != true)),
                ),
            )
        }
    }

    fun removeProject(item: CatalogProject) {
        scope.launch {
            val outcome = runtime.catalog.execute(
                item.identity,
                RemoveProject(item.identity.projectId),
            )
            if (outcome is ProjectCommandOutcome.Applied &&
                selectedProjectId == item.identity.projectId
            ) {
                selectedProjectId = null
            }
        }
    }

    LaunchedEffect(lease?.key) {
        if (lease != null) onLoadInheritedSettings()
        if (observedLeaseKey != null && observedLeaseKey != lease?.key) {
            selectedProjectId = initialSelection.selectedProjectId
            workspaceProjectId = initialSelection.workspaceProjectId
            detailPage = ProjectSettingsPage.Index
            showAdd = false
        }
        observedLeaseKey = lease?.key
    }
    LaunchedEffect(selectedProjectId) {
        detailPage = ProjectSettingsPage.Index
    }
    LaunchedEffect(catalog?.session, projects.map { it.identity }) {
        if (catalog != null) {
            if (projects.none { it.identity.projectId == selectedProjectId }) {
                selectedProjectId = null
            }
            if (projects.none { it.identity.projectId == workspaceProjectId }) {
                workspaceProjectId = null
            }
        }
    }

    val currentLease = lease
    val workspaceProject = catalog.project(workspaceProjectId)
    val workspaceTarget = workspaceProject?.let { wp ->
        currentLease?.identity(wp.id)?.let { ProjectWorkspaceTarget(it, wp.location) }
    }
    LaunchedEffect(workspaceTarget, currentLease?.key) {
        runtime.setActiveWorkspaceTarget(workspaceTarget)
    }
    DisposableEffect(Unit) {
        onDispose { runtime.setActiveWorkspaceTarget(null) }
    }
    if (workspaceProject != null && currentLease != null && workspaceTarget != null) {
        ProjectWorkspaceScreen(
            controller = runtime.workspace,
            gateway = runtime.workspaceGateway,
            gitController = runtime.gitOperations,
            githubController = runtime.githubOperations,
            lease = currentLease,
            target = workspaceTarget,
            projectName = workspaceProject.name,
            guideWriters = guideWriters,
            onBack = {
                if (initialWorkspace != null && workspaceProject.id == initialProjectId) {
                    onBack()
                } else {
                    workspaceProjectId = null
                }
            },
            initialSection = initialWorkspace?.workspaceSection ?: ProjectWorkspaceSection.Files,
            initialGithubSection = initialWorkspace?.githubSection
                ?: ProjectGithubSection.PullRequests,
            initialPullRequestNumber = initialPullRequestNumber,
            worktreePath = initialWorktreePath.takeIf { workspaceProject.id == initialProjectId },
        )
        return
    }

    val notesProject = catalog.project(selectedProjectId)
    val notesIdentity = notesProject?.let { currentLease?.identity(it.id) }
    if (
        initialDestination == ProjectManagementDestination.Notes &&
        notesProject != null &&
        currentLease != null &&
        notesIdentity != null &&
        notesProject.id == initialProjectId
    ) {
        ProjectNotesScreen(
            runtime = runtime,
            lease = currentLease,
            project = notesProject,
            identity = notesIdentity,
            access = access,
            onBack = onBack,
        )
        return
    }

    val selected = catalog.project(selectedProjectId)
    ProjectManagementLayout(
        runtime = runtime,
        lease = currentLease,
        access = access,
        projects = projects,
        selected = selected,
        selectedProjectId = selectedProjectId,
        detailPage = detailPage,
        busy = busy,
        excludedProjectIds = excludedProjectIds,
        inheritedSettings = exactInheritedSettings,
        canOpenTerminal = canOpenTerminal,
        mcpController = mcpController,
        hostName = hostName,
        onBack = onBack,
        onRefresh = onRefresh,
        onShowAdd = { showAdd = true },
        onSelectProject = { selectedProjectId = it },
        onOpenSettings = {
            selectedProjectId = it
            detailPage = ProjectSettingsPage.Index
        },
        onSetDetailPage = { detailPage = it },
        onSetSynced = { connectionId: ClientConnectionId, projectId: String, synced: Boolean ->
            runtime.syncPreferences.setSynced(connectionId, projectId, synced)
        },
        onOpenWorkspace = { projectId ->
            selectedProjectId = projectId
            workspaceProjectId = projectId
        },
        onOpenIntegrations = onOpenIntegrations,
        onOpenTerminal = onOpenTerminal,
        onOpenAdvanced = onOpenAdvanced,
        onOpenImportSession = onOpenImportSession,
        onToggleEnabled = ::setProjectEnabled,
        onRemoveProject = ::removeProject,
        onRemovedSelected = {
            detailPage = ProjectSettingsPage.Index
            selectedProjectId = null
        },
    )

    if (showAdd && currentLease != null) {
        AddProjectDialog(
            runtime = runtime,
            lease = currentLease,
            enabled = access.canManage && !busy,
            onDismiss = { showAdd = false },
        )
    }
}
