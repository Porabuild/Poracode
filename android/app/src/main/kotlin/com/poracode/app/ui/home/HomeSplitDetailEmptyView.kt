package com.poracode.app.ui.home

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.GitSummaryTargetKey
import com.poracode.app.model.HOME_PROJECT_ID
import com.poracode.app.model.RemoteGitSummary
import com.poracode.app.session.HostPresentation
import com.poracode.app.session.threads.ThreadLifecycleController
import com.poracode.app.storage.HomeWorkspace
import com.poracode.app.storage.HomeWorkspaceState
import com.poracode.app.ui.GitSummaryResolver
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeSectionLabel
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * Right-hand workspace overview shown on foldable inner screens and tablets when
 * no thread is open, matching Desktop `HomeView.tsx`:
 * - Clean two-column Projects (grouped by Workspace) + Recent Threads grid,
 * - NO NewsLine and NO extra "Select a thread" subtitle header,
 * - Tapping a project filters Recent Threads inline (with clear-filter pill),
 * - `+` starts a new thread in that project; long-press opens the project workspace.
 */
@Composable
internal fun HomeSplitDetailEmptyView(
    canStartTask: Boolean,
    isCompactHeight: Boolean,
    workspaceState: HomeWorkspaceState,
    projects: List<HomeProjectFilterOption>,
    recentThreads: List<HostPresentation.UnifiedThreadItem>,
    selectedConnectionId: String?,
    hostOnline: Boolean,
    gitSummaries: Map<String, RemoteGitSummary>,
    gitSummaryByTarget: Map<GitSummaryTargetKey, RemoteGitSummary>,
    agentLabels: Map<String, String>,
    draftKeys: Set<String>,
    lifecycleController: ThreadLifecycleController,
    canOperateThreads: Boolean,
    onStartNewTask: () -> Unit,
    onStartTaskInProject: (HomeProjectFilterOption) -> Unit,
    onOpenProject: (HomeProjectFilterOption) -> Unit,
    onOpenThread: (String) -> Unit,
    threadActionExtras: HomeThreadActionCallbacks = HomeThreadActionCallbacks(),
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    var selectedProjectFilterId by rememberSaveable { mutableStateOf<String?>(null) }
    val filteredProject = remember(projects, selectedProjectFilterId) {
        projects.firstOrNull { it.id == selectedProjectFilterId }
    }
    val visibleThreads = remember(recentThreads, filteredProject) {
        if (filteredProject == null) {
            recentThreads.take(8)
        } else {
            recentThreads.filter {
                it.connectionId == filteredProject.connectionId &&
                    it.project.id == filteredProject.project.id
            }
        }
    }

    BoxWithConstraints(
        modifier = modifier
            .fillMaxSize()
            .background(colors.paneSurface),
    ) {
        val showOverview = maxWidth >= 520.dp &&
            (projects.isNotEmpty() || recentThreads.isNotEmpty())
        val twoColumns = !isCompactHeight && maxWidth >= 740.dp && projects.isNotEmpty() && recentThreads.isNotEmpty()
        if (showOverview) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .verticalScroll(rememberScrollState())
                    .padding(
                        horizontal = if (isCompactHeight) 16.dp else PoracodeMetrics.pageInlineExpanded,
                        vertical = if (isCompactHeight) 12.dp else 20.dp,
                    ),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Column(
                    modifier = Modifier.widthIn(max = 960.dp).fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(if (isCompactHeight) 12.dp else 20.dp),
                ) {
                    if (twoColumns) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(20.dp),
                            verticalAlignment = Alignment.Top,
                        ) {
                            SplitProjectsSection(
                                projects = projects,
                                workspaceState = workspaceState,
                                selectedFilterProjectId = filteredProject?.id,
                                selectedConnectionId = selectedConnectionId,
                                canStartTask = canStartTask,
                                onToggleProjectFilter = { option ->
                                    selectedProjectFilterId = if (selectedProjectFilterId == option.id) null else option.id
                                },
                                onOpenProject = onOpenProject,
                                onStartTaskInProject = onStartTaskInProject,
                                modifier = Modifier.weight(0.42f),
                            )
                            SplitRecentThreadsSection(
                                recentThreads = visibleThreads,
                                filteredProjectName = filteredProject?.project?.name,
                                onClearProjectFilter = { selectedProjectFilterId = null },
                                selectedConnectionId = selectedConnectionId,
                                hostOnline = hostOnline,
                                gitSummaries = gitSummaries,
                                gitSummaryByTarget = gitSummaryByTarget,
                                agentLabels = agentLabels,
                                draftKeys = draftKeys,
                                lifecycleController = lifecycleController,
                                canOperateThreads = canOperateThreads,
                                onOpenThread = onOpenThread,
                                threadActionExtras = threadActionExtras,
                                modifier = Modifier.weight(0.58f),
                            )
                        }
                    } else {
                        if (projects.isNotEmpty()) {
                            SplitProjectsSection(
                                projects = projects,
                                workspaceState = workspaceState,
                                selectedFilterProjectId = filteredProject?.id,
                                selectedConnectionId = selectedConnectionId,
                                canStartTask = canStartTask,
                                onToggleProjectFilter = { option ->
                                    selectedProjectFilterId = if (selectedProjectFilterId == option.id) null else option.id
                                },
                                onOpenProject = onOpenProject,
                                onStartTaskInProject = onStartTaskInProject,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                        if (recentThreads.isNotEmpty()) {
                            SplitRecentThreadsSection(
                                recentThreads = visibleThreads,
                                filteredProjectName = filteredProject?.project?.name,
                                onClearProjectFilter = { selectedProjectFilterId = null },
                                selectedConnectionId = selectedConnectionId,
                                hostOnline = hostOnline,
                                gitSummaries = gitSummaries,
                                gitSummaryByTarget = gitSummaryByTarget,
                                agentLabels = agentLabels,
                                draftKeys = draftKeys,
                                lifecycleController = lifecycleController,
                                canOperateThreads = canOperateThreads,
                                onOpenThread = onOpenThread,
                                threadActionExtras = threadActionExtras,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                }
            }
        } else {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .verticalScroll(rememberScrollState())
                    .padding(24.dp),
                contentAlignment = Alignment.Center,
            ) {
                Column(
                    modifier = Modifier.widthIn(max = 360.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Icon(
                        PoracodeIcons.MarkChatUnread,
                        contentDescription = null,
                        modifier = Modifier.size(32.dp),
                        tint = colors.muted,
                    )
                    Text(
                        stringResource(R.string.select_a_thread),
                        style = MaterialTheme.typography.titleLarge,
                        color = colors.foreground,
                        textAlign = TextAlign.Center,
                    )
                    Spacer(Modifier.height(4.dp))
                    SplitNewTaskButton(
                        enabled = canStartTask,
                        onClick = onStartNewTask,
                    )
                }
            }
        }
    }
}

@Composable
private fun SplitNewTaskButton(
    enabled: Boolean,
    onClick: () -> Unit,
) {
    PoracodeActionButton(
        label = stringResource(R.string.home_new_thread),
        icon = PoracodeIcons.SquarePen,
        variant = PoracodeButtonVariant.PrimaryNeutral,
        enabled = enabled,
        onClick = onClick,
    )
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SplitProjectsSection(
    projects: List<HomeProjectFilterOption>,
    workspaceState: HomeWorkspaceState,
    selectedFilterProjectId: String?,
    selectedConnectionId: String?,
    canStartTask: Boolean,
    onToggleProjectFilter: (HomeProjectFilterOption) -> Unit,
    onOpenProject: (HomeProjectFilterOption) -> Unit,
    onStartTaskInProject: (HomeProjectFilterOption) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    val grouped = remember(projects, workspaceState) {
        groupProjectsByWorkspace(projects, workspaceState)
    }
    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        PoracodeSectionLabel(stringResource(R.string.projects_manage_title))
        grouped.forEach { (workspace, items) ->
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (workspace != null && grouped.size > 1) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp),
                    ) {
                        Icon(
                            workspaceIcon(workspace.icon),
                            contentDescription = null,
                            modifier = Modifier.size(13.dp),
                            tint = colors.muted,
                        )
                        Text(
                            workspace.name,
                            style = PoracodeTextStyles.rowDescription,
                            color = colors.muted,
                            modifier = Modifier.semantics { heading() },
                        )
                    }
                }
                items.forEach { option ->
                    SplitOverviewProjectCard(
                        option = option,
                        isSelectedFilter = option.id == selectedFilterProjectId,
                        canStartInProject = canStartTask && option.connectionId.value == selectedConnectionId,
                        onToggleFilter = { onToggleProjectFilter(option) },
                        onOpenProject = { onOpenProject(option) },
                        onStartTaskInProject = { onStartTaskInProject(option) },
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SplitOverviewProjectCard(
    option: HomeProjectFilterOption,
    isSelectedFilter: Boolean,
    canStartInProject: Boolean,
    onToggleFilter: () -> Unit,
    onOpenProject: () -> Unit,
    onStartTaskInProject: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    val shape = RoundedCornerShape(PoracodeRadius.contentSurface)
    val startLabel = stringResource(R.string.home_new_thread)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(
                if (isSelectedFilter) {
                    colors.rowActive.compositeOver(colors.paneCard)
                } else {
                    colors.paneCard
                },
            )
            .border(
                width = 1.dp,
                color = if (isSelectedFilter) colors.hairlineStrong else colors.hairlineSoft,
                shape = shape,
            )
            .padding(start = 12.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier
                .weight(1f)
                .heightIn(min = 44.dp)
                .combinedClickable(
                    role = Role.Button,
                    onClick = onToggleFilter,
                    onLongClick = onOpenProject,
                    onLongClickLabel = stringResource(R.string.home_thread_open_project),
                ),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            HomeProjectBadgeIcon(
                projectName = option.project.name,
                iconSize = 16.dp,
            )
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    option.project.name,
                    style = MaterialTheme.typography.labelLarge,
                    color = colors.foreground,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    "${option.hostName} · " + pluralStringResource(
                        R.plurals.home_thread_count,
                        option.threadCount,
                        option.threadCount,
                    ),
                    style = PoracodeTextStyles.rowMeta,
                    color = colors.muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        PoracodeIconButton(
            icon = PoracodeIcons.Add,
            contentDescription = "$startLabel · ${option.project.name}",
            enabled = canStartInProject,
            onClick = onStartTaskInProject,
            tint = colors.muted,
            iconSize = 16.dp,
        )
    }
}

internal fun groupProjectsByWorkspace(
    projects: List<HomeProjectFilterOption>,
    workspaceState: HomeWorkspaceState,
): List<Pair<HomeWorkspace?, List<HomeProjectFilterOption>>> {
    val nonHome = projects.filterNot { it.project.id == HOME_PROJECT_ID }
    if (workspaceState.workspaces.size < 2) {
        return listOf(workspaceState.activeWorkspace to nonHome)
    }
    val byId = workspaceState.workspaces.associateBy { it.id }
    val buckets = linkedMapOf<HomeWorkspace?, MutableList<HomeProjectFilterOption>>()
    workspaceState.workspaces.forEach { buckets[it] = mutableListOf() }
    nonHome.forEach { option ->
        val key = HomeWorkspaceState.projectKey(option.connectionId, option.project.id)
        val ws = workspaceState.workspaceForProject(key)?.let(byId::get)
            ?: workspaceState.activeWorkspace
        buckets.getOrPut(ws) { mutableListOf() }.add(option)
    }
    return buckets.entries.filter { it.value.isNotEmpty() }.map { it.key to it.value }
}

@Composable
private fun SplitRecentThreadsSection(
    recentThreads: List<HostPresentation.UnifiedThreadItem>,
    filteredProjectName: String?,
    onClearProjectFilter: () -> Unit,
    selectedConnectionId: String?,
    hostOnline: Boolean,
    gitSummaries: Map<String, RemoteGitSummary>,
    gitSummaryByTarget: Map<GitSummaryTargetKey, RemoteGitSummary>,
    agentLabels: Map<String, String>,
    draftKeys: Set<String>,
    lifecycleController: ThreadLifecycleController,
    canOperateThreads: Boolean,
    onOpenThread: (String) -> Unit,
    threadActionExtras: HomeThreadActionCallbacks,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            PoracodeSectionLabel(
                text = filteredProjectName ?: stringResource(R.string.home_recent_threads),
                modifier = Modifier.weight(1f),
            )
            if (filteredProjectName != null) {
                PoracodeTagChip(
                    text = stringResource(R.string.home_overview_clear_filter),
                    icon = PoracodeIcons.Close,
                    onClick = onClearProjectFilter,
                )
            }
        }
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            recentThreads.forEach { item ->
                val sameHost = item.connectionId.value == selectedConnectionId
                HomeThreadRowWithActions(
                    item = item,
                    grouped = false,
                    gitSummary = if (sameHost) {
                        GitSummaryResolver.forThread(item.thread, gitSummaries, gitSummaryByTarget)
                    } else {
                        null
                    },
                    selected = false,
                    agentLabel = if (sameHost) agentLabels[item.thread.agentKind] else null,
                    online = sameHost && hostOnline,
                    hasDraft = item.id in draftKeys,
                    containerColor = PoracodeTheme.colors.paneCard,
                    lifecycleController = lifecycleController,
                    canOperateThreads = canOperateThreads && sameHost,
                    onClick = { onOpenThread(item.id) },
                    actionCallbacks = threadActionExtras,
                )
            }
        }
    }
}
