package com.poracode.app.ui.projects

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.PoracodeApplication
import com.poracode.app.R
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.model.RemoteGitPrSummary
import com.poracode.app.model.RemoteJson
import com.poracode.app.model.RemoteProject
import com.poracode.app.transport.settings.HostParityClients
import com.poracode.app.ui.components.PoracodeCenteredDetail
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeInlineSearchField
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.components.PoracodeTopAppBar
import com.poracode.app.ui.components.rememberPredictiveBackModifier
import com.poracode.app.ui.home.HomeProjectFilterOption
import com.poracode.app.ui.home.HomeProjectUtility
import com.poracode.app.ui.home.supports
import com.poracode.app.ui.home.utilityLabel
import com.poracode.app.ui.projects.workspace.ProjectGithubSection
import com.poracode.app.ui.projects.workspace.ProjectWorkspaceScreen
import com.poracode.app.ui.projects.workspace.ProjectWorkspaceSection
import com.poracode.app.ui.projects.workspace.pullRequestRows
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.encodeToJsonElement

@Composable
internal fun HomeUtilityOverlay(
    utility: HomeProjectUtility,
    state: com.poracode.app.session.AppSession.UiState,
    projectOptions: List<HomeProjectFilterOption>,
    onDismiss: () -> Unit,
    onOpenProjectUtility: (ClientConnectionId, String, HomeProjectUtility) -> Unit,
    onOpenPullRequest: ((ClientConnectionId, String, Long) -> Unit)? = null,
) {
    val app = LocalContext.current.applicationContext as? PoracodeApplication
    val selectedConnId = state.hostCatalog.selectedConnectionId
    val matchingProjects = projectOptions.filter {
        it.connectionId == selectedConnId && utility.supports(it.project)
    }
    if (utility == HomeProjectUtility.PullRequests ||
        utility == HomeProjectUtility.GithubActions ||
        utility == HomeProjectUtility.Notes
    ) {
        val connKey = selectedConnId?.value.orEmpty()
        var refreshEpoch by remember { mutableIntStateOf(0) }
        var refreshing by remember { mutableStateOf(false) }
        var livePrRows by remember(connKey, utility) { mutableStateOf<List<CrossProjectPrRow>>(emptyList()) }
        var directPrTarget by remember(connKey, utility) {
            mutableStateOf<Pair<RemoteProject, Long>?>(null)
        }

        LaunchedEffect(connKey, utility, matchingProjects.map { it.project.id }, refreshEpoch) {
            if (utility != HomeProjectUtility.PullRequests || matchingProjects.isEmpty()) return@LaunchedEffect
            val api = app?.settings?.createBoundApiClient() ?: return@LaunchedEffect
            refreshing = true
            try {
                val fetched = coroutineScope {
                    matchingProjects.take(12).map { opt ->
                        async {
                            try {
                                val locEl = RemoteJson.encodeToJsonElement(
                                    ProjectLocation.serializer(),
                                    opt.project.location,
                                )
                                val raw = HostParityClients.callProcedure(
                                    "ghListPullRequests",
                                    buildJsonObject { put("projectLocation", locEl) },
                                    api,
                                )
                                val payload = raw["result"] ?: raw
                                payload.pullRequestRows().map { prRow ->
                                    CrossProjectPrRow(
                                        connectionId = connKey,
                                        project = opt.project,
                                        branch = prRow.branch.ifBlank { "HEAD" },
                                        pr = RemoteGitPrSummary(
                                            number = prRow.number.toInt(),
                                            state = prRow.state.uppercase(),
                                            title = prRow.title,
                                            url = "",
                                            isDraft = prRow.isDraft,
                                            checksStatus = prRow.checksStatus,
                                        ),
                                        author = prRow.author,
                                        additions = prRow.additions,
                                        deletions = prRow.deletions,
                                        reviewRequested = prRow.reviewRequested,
                                        reviewDecision = prRow.reviewDecision,
                                        updatedAt = prRow.updatedAt,
                                    )
                                }
                            } catch (e: CancellationException) {
                                throw e
                            } catch (_: Exception) {
                                emptyList()
                            }
                        }
                    }.awaitAll().flatten()
                }
                if (fetched.isNotEmpty() || refreshEpoch > 0) livePrRows = fetched
            } finally {
                refreshing = false
            }
        }

        val cachedPrRows = remember(matchingProjects, state.hostReplay.gitSummaryByTarget, connKey) {
            matchingProjects.flatMap { opt ->
                state.hostReplay.gitSummaryByTarget.entries
                    .filter { (key, summary) -> key.projectId == opt.project.id && summary.pr != null }
                    .mapNotNull { (_, summary) ->
                        summary.pr?.let { pr ->
                            CrossProjectPrRow(
                                connectionId = connKey,
                                project = opt.project,
                                branch = summary.branch.orEmpty().ifBlank { "HEAD" },
                                pr = pr,
                            )
                        }
                    }
            }
        }
        val prRows = remember(livePrRows, cachedPrRows) {
            (livePrRows + cachedPrRows).distinctBy { it.uniqueKey }
        }

        val activeDirectPr = directPrTarget
        if (activeDirectPr != null && app != null && selectedConnId != null) {
            val lease by app.projects.hostLease.collectAsStateWithLifecycle()
            val guideWriters by app.projects.guideWriters.collectAsStateWithLifecycle()
            val (prProject, prNumber) = activeDirectPr
            Surface(Modifier.fillMaxSize()) {
                ProjectWorkspaceScreen(
                    controller = app.projects.workspace,
                    gateway = app.projects.workspaceGateway,
                    gitController = app.projects.gitOperations,
                    githubController = app.projects.githubOperations,
                    lease = lease,
                    target = ProjectWorkspaceTarget(
                        ProjectIdentity(selectedConnId, prProject.id),
                        prProject.location,
                    ),
                    projectName = prProject.name,
                    guideWriters = guideWriters,
                    initialSection = ProjectWorkspaceSection.Github,
                    initialGithubSection = ProjectGithubSection.PullRequests,
                    initialPullRequestNumber = prNumber,
                    onBack = { directPrTarget = null },
                )
            }
            return
        }

        Surface(Modifier.fillMaxSize()) {
            CrossProjectUtilityHubScreen(
                utility = utility,
                projects = matchingProjects.map { it.project },
                pullRequests = prRows,
                refreshing = refreshing,
                onRefresh = if (utility == HomeProjectUtility.PullRequests) {
                    { refreshEpoch += 1 }
                } else {
                    null
                },
                onOpenProjectUtility = { selectedProj, targetUtility ->
                    onDismiss()
                    if (selectedConnId != null) {
                        onOpenProjectUtility(selectedConnId, selectedProj.id, targetUtility)
                    }
                },
                onOpenPullRequest = { selectedProj, prNumber ->
                    val explicit = onOpenPullRequest
                    if (explicit != null && selectedConnId != null) {
                        onDismiss()
                        explicit(selectedConnId, selectedProj.id, prNumber)
                    } else if (app != null && selectedConnId != null) {
                        directPrTarget = selectedProj to prNumber
                    } else {
                        onDismiss()
                        if (selectedConnId != null) {
                            onOpenProjectUtility(selectedConnId, selectedProj.id, utility)
                        }
                    }
                },
                onBack = onDismiss,
            )
        }
    } else {
        com.poracode.app.ui.home.HomeProjectUtilityPicker(
            utility = utility,
            projects = matchingProjects,
            onDismiss = onDismiss,
            onSelect = { option ->
                onDismiss()
                onOpenProjectUtility(option.connectionId, option.project.id, utility)
            },
        )
    }
}

/**
 * Unified cross-project hub for Pull Requests, GitHub Actions, and Notes from Home.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun CrossProjectUtilityHubScreen(
    utility: HomeProjectUtility,
    projects: List<RemoteProject>,
    pullRequests: List<CrossProjectPrRow>,
    onOpenProjectUtility: (RemoteProject, HomeProjectUtility) -> Unit,
    onBack: () -> Unit,
    onOpenPullRequest: ((RemoteProject, Long) -> Unit)? = null,
    refreshing: Boolean = false,
    onRefresh: (() -> Unit)? = null,
) {
    val colors = PoracodeTheme.colors
    var query by rememberSaveable(utility.name) { mutableStateOf("") }
    var categoryName by rememberSaveable(utility.name) { mutableStateOf(CrossProjectPrCategory.All.name) }
    val category = CrossProjectPrCategory.entries.firstOrNull { it.name == categoryName }
        ?: CrossProjectPrCategory.All
    var selectedProjectId by rememberSaveable(utility.name) { mutableStateOf<String?>(null) }
    val backModifier = rememberPredictiveBackModifier(enabled = true, onBack = onBack)

    val filteredPrs = remember(pullRequests, query, category, selectedProjectId) {
        filterCrossProjectPrRows(pullRequests, category, selectedProjectId, query)
    }
    val filteredProjects = remember(projects, query) {
        val needle = query.trim().lowercase()
        if (needle.isEmpty()) projects
        else projects.filter { it.name.lowercase().contains(needle) }
    }

    Scaffold(
        modifier = backModifier,
        topBar = {
            PoracodeTopAppBar(
                title = { Text(utilityLabel(utility)) },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(PoracodeIcons.ArrowBack, stringResource(R.string.back))
                    }
                },
                actions = {
                    if (onRefresh != null) {
                        PoracodeIconButton(
                            icon = PoracodeIcons.Refresh,
                            contentDescription = stringResource(R.string.github_refresh),
                            enabled = !refreshing,
                            onClick = onRefresh,
                        )
                    }
                },
            )
        },
    ) { padding ->
        PoracodeCenteredDetail(
            modifier = Modifier.fillMaxSize().padding(padding),
            maxWidth = 720.dp,
        ) {
            Column(
                Modifier.fillMaxSize().padding(horizontal = 16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (refreshing) LinearProgressIndicator(Modifier.fillMaxWidth())
                PoracodeInlineSearchField(
                    value = query,
                    onValueChange = { query = it },
                    placeholder = stringResource(R.string.hub_search_placeholder),
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                )
                if (utility == HomeProjectUtility.PullRequests) {
                    Row(
                        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        CrossProjectPrCategory.entries.forEach { candidate ->
                            PoracodeTagChip(
                                text = stringResource(candidate.labelRes()),
                                selected = category == candidate,
                                onClick = { categoryName = candidate.name },
                            )
                        }
                    }
                    if (projects.size > 1) {
                        Row(
                            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            PoracodeTagChip(
                                text = stringResource(R.string.home_all_projects),
                                selected = selectedProjectId == null,
                                onClick = { selectedProjectId = null },
                            )
                            projects.forEach { project ->
                                PoracodeTagChip(
                                    text = project.name,
                                    selected = selectedProjectId == project.id,
                                    onClick = {
                                        selectedProjectId = if (selectedProjectId == project.id) null else project.id
                                    },
                                )
                            }
                        }
                    }
                    if (filteredPrs.isNotEmpty()) {
                        LazyColumn(
                            modifier = Modifier.weight(1f),
                            contentPadding = PaddingValues(bottom = 24.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            items(filteredPrs, key = { it.uniqueKey }) { row ->
                                CrossProjectPrListRow(
                                    row = row,
                                    onClick = {
                                        val openPr = onOpenPullRequest
                                        if (openPr != null) openPr(row.project, row.pr.number.toLong())
                                        else onOpenProjectUtility(row.project, utility)
                                    },
                                )
                            }
                        }
                    } else {
                        Text(
                            stringResource(R.string.hub_select_project_hint),
                            style = PoracodeTextStyles.rowDescription,
                            color = colors.muted,
                        )
                        HubProjectList(
                            projects = filteredProjects,
                            utility = utility,
                            onOpen = { onOpenProjectUtility(it, utility) },
                            modifier = Modifier.weight(1f),
                        )
                    }
                } else {
                    HubProjectList(
                        projects = filteredProjects,
                        utility = utility,
                        onOpen = { onOpenProjectUtility(it, utility) },
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }
}
