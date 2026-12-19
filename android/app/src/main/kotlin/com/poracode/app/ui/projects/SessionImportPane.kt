package com.poracode.app.ui.projects

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.RemoteProject
import com.poracode.app.model.RemoteThread
import com.poracode.app.protocol.projects.ImportableCliSession
import com.poracode.app.protocol.projects.SessionImportContract
import com.poracode.app.protocol.projects.SessionImportFacets
import com.poracode.app.protocol.projects.SessionImportFilter
import com.poracode.app.protocol.projects.SessionImportListing
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Full-screen Desktop Settings pane for discovering and importing host CLI sessions
 * across all projects with server-side debounced filtering, facet chips, fallback
 * project selection, and batch multi-select import.
 */
@Composable
internal fun SessionImportPane(
    projects: List<RemoteProject>,
    existingThreads: List<RemoteThread>,
    agents: List<AgentStatusEntry>,
    canOperate: Boolean,
    onLoadSessions: suspend (SessionImportFilter) -> Result<SessionImportListing>,
    onImportSession: suspend (String, ImportableCliSession, String) -> Result<String?>,
    onOpenThread: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val scope = rememberCoroutineScope()
    var query by rememberSaveable { mutableStateOf("") }
    var selectedAgentKind by rememberSaveable { mutableStateOf<String?>(null) }
    var selectedFolder by rememberSaveable { mutableStateOf<String?>(null) }
    var fallbackProjectId by rememberSaveable(projects.firstOrNull()?.id) {
        mutableStateOf(projects.firstOrNull()?.id)
    }
    var reloadNonce by remember { mutableIntStateOf(0) }
    var hasLoadedOnce by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(true) }
    var importingId by remember { mutableStateOf<String?>(null) }
    var batchImporting by remember { mutableStateOf(false) }
    var selectedIds by remember { mutableStateOf<Set<String>>(emptySet()) }
    var loadError by remember { mutableStateOf<String?>(null) }
    var importError by remember { mutableStateOf<String?>(null) }
    var listing by remember { mutableStateOf<SessionImportListing?>(null) }
    var knownFacets by remember { mutableStateOf(SessionImportFacets()) }

    LaunchedEffect(query, selectedAgentKind, selectedFolder, reloadNonce) {
        if (hasLoadedOnce && query.isNotBlank()) delay(250L)
        loading = true
        loadError = null
        val serverFilter = SessionImportFilter(
            agentKind = selectedAgentKind,
            cwd = selectedFolder,
            query = query.trim(),
        )
        onLoadSessions(serverFilter)
            .onSuccess { result ->
                listing = result
                val mergedAgents = (knownFacets.agentKinds + result.facets.agentKinds).distinct()
                val mergedFolders = (knownFacets.folders + result.facets.folders).distinct()
                knownFacets = SessionImportFacets(mergedAgents, mergedFolders)
            }
            .onFailure { loadError = it.message ?: "" }
        hasLoadedOnce = true
        loading = false
    }

    val effectiveFallback = remember(projects, fallbackProjectId) {
        projects.firstOrNull { it.id == fallbackProjectId } ?: projects.firstOrNull()
    }

    fun targetProjectFor(session: ImportableCliSession): RemoteProject? =
        projects.firstOrNull { project -> session.cwd != null && project.location.path == session.cwd }
            ?: effectiveFallback

    val rows = remember(
        listing,
        query,
        selectedAgentKind,
        selectedFolder,
        existingThreads,
        projects,
        effectiveFallback,
        agents,
        canOperate,
    ) {
        val filter = SessionImportFilter(
            agentKind = selectedAgentKind,
            cwd = selectedFolder,
            query = query,
        )
        listing?.sessions.orEmpty()
            .filter { filter.includes(it) }
            .map { session ->
                val matchingProject = targetProjectFor(session)
                val resolvedModel = SessionImportContract.resolveModel(session, matchingProject, agents)
                SessionImportRowModel(
                    session = session,
                    subtitle = listOfNotNull(
                        session.agentKind,
                        session.cwd ?: matchingProject?.name,
                    ).joinToString(" · "),
                    importedThreadId = SessionImportContract.alreadyImportedThreadId(session, existingThreads),
                    canImport = canOperate && matchingProject != null && resolvedModel != null,
                )
            }
    }

    SessionImportListBody(
        query = query,
        onQueryChange = { query = it },
        loading = loading,
        loadError = loadError,
        importError = importError,
        onDismissImportError = { importError = null },
        onRetryLoad = { reloadNonce += 1 },
        rows = rows,
        importingId = importingId,
        onOpenThread = onOpenThread,
        onImport = { session ->
            val matchingProject = targetProjectFor(session) ?: return@SessionImportListBody
            val model = SessionImportContract.resolveModel(session, matchingProject, agents)
                ?: return@SessionImportListBody
            scope.launch {
                importingId = session.id
                importError = null
                onImportSession(matchingProject.id, session, model)
                    .onSuccess { createdId ->
                        selectedIds = selectedIds - session.id
                        if (createdId != null) onOpenThread(createdId) else reloadNonce += 1
                    }
                    .onFailure { importError = it.message ?: "" }
                importingId = null
            }
        },
        showLeadingIcon = false,
        facets = knownFacets,
        selectedAgentKind = selectedAgentKind,
        onSelectAgentKind = { selectedAgentKind = it },
        selectedFolder = selectedFolder,
        onSelectFolder = { selectedFolder = it },
        fallbackProjects = projects,
        fallbackProjectId = effectiveFallback?.id,
        onSelectFallbackProject = { fallbackProjectId = it },
        selectedIds = selectedIds,
        onToggleSelect = { id ->
            selectedIds = if (id in selectedIds) selectedIds - id else selectedIds + id
        },
        onSelectAll = {
            selectedIds = rows.filter { it.importedThreadId == null && it.canImport }
                .map { it.session.id }
                .toSet()
        },
        onClearSelection = { selectedIds = emptySet() },
        onBatchImport = {
            val queue = rows.filter { it.session.id in selectedIds && it.importedThreadId == null && it.canImport }
            if (queue.isEmpty()) return@SessionImportListBody
            scope.launch {
                batchImporting = true
                importError = null
                val errors = mutableListOf<String>()
                var lastCreatedId: String? = null
                for (row in queue) {
                    val matchingProject = targetProjectFor(row.session) ?: continue
                    val model = SessionImportContract.resolveModel(row.session, matchingProject, agents)
                        ?: continue
                    onImportSession(matchingProject.id, row.session, model)
                        .onSuccess { created ->
                            selectedIds = selectedIds - row.session.id
                            if (created != null) lastCreatedId = created
                        }
                        .onFailure { err -> errors += err.message.orEmpty() }
                }
                batchImporting = false
                if (errors.isNotEmpty()) {
                    importError = errors.firstOrNull { it.isNotBlank() } ?: ""
                }
                if (queue.size == 1 && lastCreatedId != null && errors.isEmpty()) {
                    onOpenThread(lastCreatedId)
                } else {
                    reloadNonce += 1
                }
            }
        },
        batchImporting = batchImporting,
        truncated = listing?.truncated == true,
        modifier = modifier.fillMaxSize().padding(horizontal = 16.dp, vertical = 12.dp),
    )
}
