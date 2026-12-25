package com.poracode.app.session.projects

import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.model.RemoteProject
import com.poracode.app.session.AppSession
import com.poracode.app.session.repositories.GeneratedRepositoriesGateway
import com.poracode.app.session.repositories.RepositoriesStore
import com.poracode.app.session.repositories.RepositoryReview
import com.poracode.app.storage.MultiHostCredentialRepository
import com.poracode.app.storage.ProjectSyncPreferences
import com.poracode.app.transport.ProjectRemoteGatewayFactory
import com.poracode.app.transport.ProjectWorkspaceRemoteGatewayFactory
import com.poracode.app.transport.RepositoryProjectWorkspaceRemoteGatewayProvider
import com.poracode.app.transport.RepositoryProjectRemoteGatewayProvider
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** Composition root for project controllers, deliberately separate from the 499-line AppSession. */
class ProjectSessionRuntime(
    appState: StateFlow<AppSession.UiState>,
    repository: MultiHostCredentialRepository,
    remoteFactory: ProjectRemoteGatewayFactory,
    workspaceRemoteFactory: ProjectWorkspaceRemoteGatewayFactory,
    scope: CoroutineScope,
    dispatcher: CoroutineDispatcher,
    refreshSnapshot: () -> Unit,
    val syncPreferences: ProjectSyncPreferences,
    reviewCache: ForgeReviewDiskCache? = null,
    clock: ProjectNotesClock = ProjectNotesClock { Instant.now().toString() },
    refreshDelayMs: Long = DebouncedProjectRefreshScheduler.DEFAULT_DELAY_MS,
) {
    private val leaseSource = SelectedProjectHostLeaseSource(appState.value)
    val hostLease: StateFlow<ProjectHostLease?> = leaseSource.state
    private val mutableGuideWriters = MutableStateFlow<List<com.poracode.app.model.AgentStatusEntry>>(emptyList())
    val guideWriters = mutableGuideWriters.asStateFlow()
    private val provider = RepositoryProjectRemoteGatewayProvider(
        repository,
        remoteFactory,
        dispatcher,
    )
    val gateway = GeneratedProjectSessionGateway(hostLease, provider)
    val settings = ProjectSettingsController(hostLease, gateway)
    private val workspaceProvider = RepositoryProjectWorkspaceRemoteGatewayProvider(
        repository,
        workspaceRemoteFactory,
        dispatcher,
    )
    val workspaceGateway = GeneratedProjectWorkspaceSessionGateway(hostLease, workspaceProvider)
    val workspace = ProjectWorkspaceController(hostLease, workspaceGateway)
    val gitGateway = GeneratedGitOperationsGateway(hostLease, workspaceProvider)
    val gitOperations = GitOperationsController(hostLease, gitGateway)
    val githubGateway = GeneratedGithubOperationsGateway(hostLease, workspaceProvider)
    val githubOperations = GithubOperationsController(hostLease, githubGateway, reviewCache)
    val repositories = RepositoriesStore(
        hostLease,
        GeneratedRepositoriesGateway(workspaceProvider),
        CoroutineScope(scope.coroutineContext + dispatcher),
    )
    private val refreshScheduler = DebouncedProjectRefreshScheduler(
        scope = scope,
        dispatcher = dispatcher,
        currentLease = { hostLease.value },
        refresh = refreshSnapshot,
        delayMs = refreshDelayMs,
    )
    private val gitRefresh = GitStateRefreshCoordinator(
        scope = scope,
        dispatcher = dispatcher,
        currentLease = { hostLease.value },
        refreshGit = { target -> workspace.refreshGit(target) },
    )
    val catalog = ProjectCatalogController(
        session = hostLease,
        gateway = gateway,
        refreshScheduler = refreshScheduler,
        projectsChangedListener = ProjectsChangedListener { connectionId ->
            settings.onProjectsChanged(connectionId)
            workspace.onProjectsChanged(connectionId)
            gitOperations.onProjectsChanged(connectionId)
            githubOperations.onProjectsChanged(connectionId)
            repositories.onProjectsChanged(connectionId)
        },
    )
    val directory = HostDirectoryController(hostLease, gateway)
    val notes = ProjectNotesController(
        session = hostLease,
        gateway = gateway,
        scope = scope,
        dispatcher = dispatcher,
        clock = clock,
    )

    private val projectLists = ConcurrentHashMap<ProjectSessionKey, List<RemoteProject>>()
    private val latestSession = ConcurrentHashMap<ClientConnectionId, ProjectSessionKey>()
    @Volatile private var lastLeaseKey: ProjectSessionKey? = null
    @Volatile private var lastGitRevision: Int = 0
    private var lastProjectsRevision = appState.value.projectsRevision
    private val mutableGitRevision = MutableStateFlow(0)

    /** Changes with every Git notice of the selected host. */
    val gitRevision: StateFlow<Int> = mutableGitRevision.asStateFlow()
    private val observation: Job = scope.launch(dispatcher) {
        appState.collect { state ->
            leaseSource.update(state)
            mutableGuideWriters.value = (state.hostReplay.agentWindowsStatuses + state.hostReplay.agentWslStatuses + state.hostReplay.agentMergedStatuses.values)
                .distinctBy { it.identityKey }.filter {
                    it.installed && it.authState != "missing" && it.capabilities["supportsReadOnlyOneShotWorkspace"] == kotlinx.serialization.json.JsonPrimitive(true)
                }
            driveGitRefresh(state)
            forwardProjectsChange(state)
            installSnapshotIfCurrent(state)
        }
    }

    /** Reports the workspace target currently on screen so Git-state refreshes are target-scoped. */
    fun setActiveWorkspaceTarget(target: com.poracode.app.model.ProjectWorkspaceTarget?) {
        gitRefresh.setActiveTarget(target)
    }

    /** Each review sends its Git actions to the checkouts it was given. */
    fun repositoryReview(identity: ProjectIdentity) =
        RepositoryReview(identity, hostLease, workspaceGateway, gitGateway)

    fun close() {
        observation.cancel()
        refreshScheduler.close()
        notes.close()
    }

    /** Other clients and the agents change repositories too, not only commands sent from here. */
    private fun forwardProjectsChange(state: AppSession.UiState) {
        if (state.projectsRevision == lastProjectsRevision) return
        lastProjectsRevision = state.projectsRevision
        hostLease.value?.let { repositories.onProjectsChanged(it.connectionId) }
    }

    private fun installSnapshotIfCurrent(state: AppSession.UiState) {
        val lease = hostLease.value ?: return
        val snapshot = state.snapshot ?: return
        if (!lease.online || !lease.ready) return
        val previousSession = latestSession.put(lease.connectionId, lease.key)
        if (previousSession != null && previousSession != lease.key) {
            settings.onProjectsChanged(lease.connectionId)
        }
        val previousProjects = projectLists.put(lease.key, snapshot.projects)
        if (previousProjects != null && previousProjects != snapshot.projects) {
            settings.onProjectsChanged(lease.connectionId)
        }
        catalog.installSnapshot(lease, snapshot.snapshotSeq, snapshot.projects)
    }

    /**
     * Drive the coalesced Git refresh from host-replay revision transitions. A lease
     * regression (host swap / background / unpair) cancels the in-flight refresh; a
     * newly accepted revision for the exact host triggers exactly one target-scoped
     * refresh of the active workspace target.
     */
    private fun driveGitRefresh(state: AppSession.UiState) {
        val lease = hostLease.value
        val key = lease?.key
        if (key != lastLeaseKey) {
            lastLeaseKey = key
            gitRefresh.onLeaseChanged()
        }
        if (lease == null || !lease.online || !lease.ready) {
            lastGitRevision = 0
            return
        }
        val revision = state.hostReplay.gitStateRevision
        if (revision != lastGitRevision) {
            lastGitRevision = revision
            mutableGitRevision.value = revision
            if (revision > 0) gitRefresh.onRevisionSeen(lease.connectionId, revision)
        }
    }
}
