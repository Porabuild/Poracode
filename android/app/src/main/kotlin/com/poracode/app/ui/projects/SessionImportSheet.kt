package com.poracode.app.ui.projects

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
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
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.RemoteProject
import com.poracode.app.model.RemoteThread
import com.poracode.app.protocol.projects.ImportableCliSession
import com.poracode.app.protocol.projects.SessionImportContract
import com.poracode.app.protocol.projects.SessionImportFacets
import com.poracode.app.protocol.projects.SessionImportFilter
import com.poracode.app.protocol.projects.SessionImportListing
import com.poracode.app.ui.components.PoracodeSheet
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Material 3 bottom sheet for browsing and importing existing local CLI sessions
 * discovered on the connected host via `listImportableSessions`.
 */
@Composable
fun SessionImportSheet(
    project: RemoteProject,
    existingThreads: List<RemoteThread>,
    agents: List<AgentStatusEntry>,
    onLoadSessions: suspend (SessionImportFilter) -> Result<SessionImportListing>,
    onImportSession: suspend (ImportableCliSession, String) -> Result<Unit>,
    onOpenThread: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var query by rememberSaveable(project.id) { mutableStateOf("") }
    var selectedAgentKind by rememberSaveable(project.id) { mutableStateOf<String?>(null) }
    var selectedFolder by rememberSaveable(project.id) { mutableStateOf<String?>(project.location.path) }
    var reloadNonce by remember { mutableIntStateOf(0) }
    var hasLoadedOnce by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(true) }
    var importingId by remember { mutableStateOf<String?>(null) }
    var batchImporting by remember { mutableStateOf(false) }
    var selectedIds by remember { mutableStateOf<Set<String>>(emptySet()) }
    var loadError by remember { mutableStateOf<String?>(null) }
    var importError by remember { mutableStateOf<String?>(null) }
    var listing by remember { mutableStateOf<SessionImportListing?>(null) }
    var knownFacets by remember(project.id) {
        mutableStateOf(SessionImportFacets(folders = listOf(project.location.path)))
    }

    LaunchedEffect(project.id, query, selectedAgentKind, selectedFolder, reloadNonce) {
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

    val rows = remember(listing, query, selectedAgentKind, selectedFolder, existingThreads, project, agents) {
        val filter = SessionImportFilter(
            agentKind = selectedAgentKind,
            cwd = selectedFolder,
            query = query,
        )
        listing?.sessions.orEmpty()
            .filter { filter.includes(it) }
            .map { session ->
                SessionImportRowModel(
                    session = session,
                    subtitle = listOfNotNull(session.agentKind, session.cwd).joinToString(" · "),
                    importedThreadId = SessionImportContract.alreadyImportedThreadId(session, existingThreads),
                    canImport = SessionImportContract.resolveModel(session, project, agents) != null,
                )
            }
    }

    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.session_import_title),
    ) {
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
            onOpenThread = { threadId ->
                onDismiss()
                onOpenThread(threadId)
            },
            onImport = { session ->
                val model = SessionImportContract.resolveModel(session, project, agents)
                    ?: return@SessionImportListBody
                scope.launch {
                    importingId = session.id
                    importError = null
                    onImportSession(session, model)
                        .onSuccess { onDismiss() }
                        .onFailure { importError = it.message ?: "" }
                    importingId = null
                }
            },
            showLeadingIcon = true,
            facets = knownFacets,
            selectedAgentKind = selectedAgentKind,
            onSelectAgentKind = { selectedAgentKind = it },
            selectedFolder = selectedFolder,
            onSelectFolder = { selectedFolder = it },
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
                    for (row in queue) {
                        val model = SessionImportContract.resolveModel(row.session, project, agents) ?: continue
                        onImportSession(row.session, model)
                            .onSuccess { selectedIds = selectedIds - row.session.id }
                            .onFailure { err -> errors += err.message.orEmpty() }
                    }
                    batchImporting = false
                    if (errors.isEmpty()) {
                        onDismiss()
                    } else {
                        importError = errors.firstOrNull { it.isNotBlank() } ?: ""
                        reloadNonce += 1
                    }
                }
            },
            batchImporting = batchImporting,
            truncated = listing?.truncated == true,
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 520.dp)
                .imePadding(),
        )
    }
}
