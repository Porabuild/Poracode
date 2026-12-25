package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Scaffold
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.GitFileChange
import com.poracode.app.model.GitOperationRequest
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.model.hostPath
import com.poracode.app.session.projects.GitOperationsEntry
import com.poracode.app.session.projects.GithubOperationsController
import com.poracode.app.session.projects.GithubOperationsEntry
import com.poracode.app.session.projects.ProjectEntryMutation
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.ProjectWorkspaceEntry
import com.poracode.app.ui.components.PoracodeHazeHost
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodePaneHeader
import com.poracode.app.ui.components.PoracodeSegmentedControl
import com.poracode.app.ui.components.PoracodeTwoPanePage
import com.poracode.app.ui.components.rememberPredictiveBackModifier
import com.poracode.app.ui.theme.PoracodeIcons

internal data class WorkspaceHostCallbacks(
    val onSelectSection: (ProjectWorkspaceSection) -> Unit,
    val onExitBack: () -> Unit,
    val onShowBranches: () -> Unit,
    val onShowWorktrees: () -> Unit,
    val onRefresh: () -> Unit,
    val onSearchTextChange: (String) -> Unit,
    val onSearch: () -> Unit,
    val onClearSearch: () -> Unit,
    val onDirectory: (String) -> Unit,
    val onFile: (String) -> Unit,
    val onCloseTab: (String) -> Unit,
    val onCloseFile: () -> Unit,
    val onMutation: (ProjectEntryMutation) -> Unit,
    val onDraftChange: (String) -> Unit,
    val onSave: () -> Unit,
    val onReload: () -> Unit,
    val onDiscard: () -> Unit,
    val onSelectChange: (GitFileChange) -> Unit,
    val onClearDiffSelection: () -> Unit,
    val onStage: (GitFileChange) -> Unit,
    val onUnstage: (GitFileChange) -> Unit,
    val onRevert: (GitFileChange) -> Unit,
    val onResolveConflict: (GitFileChange, MergeConflictChoice) -> Unit,
    val onSubmitGit: (GitOperationRequest) -> Unit,
    val onCommitAndPush: (String) -> Unit,
    val onCommitPushAndPr: (String) -> Unit,
    val onFixConflicts: () -> Unit,
    val onOpenCreatePr: () -> Unit,
    val onOpenReviewDetails: () -> Unit,
    val onRetryGit: (() -> Unit)?,
)

@Composable
internal fun ProjectWorkspaceContentHost(
    projectName: String,
    section: ProjectWorkspaceSection,
    target: ProjectWorkspaceTarget,
    lease: ProjectHostLease?,
    access: ProjectWorkspaceAccess,
    actions: ProjectWorkspaceActions,
    entry: ProjectWorkspaceEntry,
    gitEntry: GitOperationsEntry?,
    githubEntry: GithubOperationsEntry,
    githubController: GithubOperationsController,
    githubHostState: ProjectGithubHostState,
    guideWriters: List<AgentStatusEntry>,
    worktreeList: List<GitWorktreeInfo>?,
    openFilePaths: List<String>,
    draft: String,
    dirty: Boolean,
    saveFailed: Boolean,
    searchText: String,
    showingSearch: Boolean,
    selectedDiffPath: String?,
    selectedDiffStaged: Boolean,
    diffState: ProjectGitDiffUiState,
    gitAppliedEpoch: Int,
    embeddedInInspector: Boolean,
    repositories: ProjectRepositoryReview,
    callbacks: WorkspaceHostCallbacks,
    modifier: Modifier = Modifier,
) {
    val isBusy = entry.loadingTree || entry.searching || entry.loadingFile ||
        entry.savingFile || entry.mutatingEntry || entry.loadingGit ||
        diffState == ProjectGitDiffUiState.Loading
    val showsBranchActions = showsWorkspaceBranchActions(section, repositories.isMulti)
    val refreshEnabled = when (section) {
        ProjectWorkspaceSection.Files -> actions.canBrowse
        ProjectWorkspaceSection.Git -> actions.canRefreshGit
        ProjectWorkspaceSection.Github -> access.canRead
    }
    val inlineCommitBlock: (@Composable () -> Unit)? = entry.gitSnapshot?.status?.let { status ->
        {
            GitInlineCommitCard(
                location = target.location,
                status = status,
                guideWriters = guideWriters,
                enabled = access.canWrite,
                busy = gitEntry?.activeMutation != null,
                appliedEpoch = gitAppliedEpoch,
                onSubmitGit = callbacks.onSubmitGit,
                onCommitAndPush = callbacks.onCommitAndPush,
                onCommitPushAndPr = callbacks.onCommitPushAndPr,
                onFixConflicts = callbacks.onFixConflicts,
            )
        }
    }
    val gitActionsBlock: @Composable () -> Unit = {
        entry.gitSnapshot?.status?.let { status ->
            ProjectGitActions(
                location = target.location,
                status = status,
                activeWorktreePaths = activeWorktreePaths(worktreeList),
                enabled = access.canWrite,
                busy = gitEntry?.activeMutation != null,
                outcome = gitEntry?.lastOutcome,
                failure = gitEntry?.failure,
                appliedEpoch = gitAppliedEpoch,
                onRequest = callbacks.onSubmitGit,
                onAutoCreatePr = if (access.canWrite) callbacks.onOpenCreatePr else null,
                onOpenReviewDetails = callbacks.onOpenReviewDetails,
                allowsInit = repositories.allowsInit,
            )
        }
    }

    @Composable
    fun statusBanners() {
        if (isBusy) LinearProgressIndicator(Modifier.fillMaxWidth())
        ProjectWorkspaceAccessBanner(lease, access)
        if (entry.failure != null && !saveFailed) {
            ProjectWorkspaceFailureCard(
                entry.failure,
                mutationUncertain = entry.mutationUncertain,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
            )
        }
    }

    @Composable
    fun listContent(bottomClearance: Dp, listModifier: Modifier) {
        when (section) {
            ProjectWorkspaceSection.Files -> FilesWorkspaceBrowser(
                entry = entry,
                rootPath = target.location.hostPath(),
                searchText = searchText,
                showingSearch = showingSearch,
                actions = actions,
                access = access,
                bottomClearance = bottomClearance,
                onSearchTextChange = callbacks.onSearchTextChange,
                onSearch = callbacks.onSearch,
                onClearSearch = callbacks.onClearSearch,
                onDirectory = callbacks.onDirectory,
                onFile = callbacks.onFile,
                onMutation = callbacks.onMutation,
                modifier = listModifier,
            )
            ProjectWorkspaceSection.Git -> if (repositories.isMulti) {
                RepositoryReviewPane(
                    repositories = repositories,
                    canOperate = access.canWrite,
                    failure = gitEntry?.failure,
                    bottomClearance = bottomClearance,
                    modifier = listModifier,
                )
            } else {
                GitChangeListPane(
                    status = entry.gitSnapshot?.status,
                    snapshotLoaded = entry.gitSnapshot != null,
                    loading = entry.loadingGit,
                    failure = gitEntry?.failure ?: entry.failure,
                    selectedPath = selectedDiffPath,
                    selectedStaged = selectedDiffStaged,
                    canLoadDiff = actions.canLoadDiff,
                    onSelectChange = callbacks.onSelectChange,
                    canOperate = access.canWrite && gitEntry?.activeMutation == null,
                    onStage = callbacks.onStage,
                    onUnstage = callbacks.onUnstage,
                    onRevert = callbacks.onRevert,
                    actions = gitActionsBlock,
                    inlineCommit = inlineCommitBlock,
                    onResolveConflict = callbacks.onResolveConflict,
                    onRetry = callbacks.onRetryGit,
                    bottomClearance = bottomClearance,
                    modifier = listModifier,
                )
            }
            ProjectWorkspaceSection.Github -> ProjectGithubListPane(
                hostState = githubHostState,
                entry = githubEntry,
                controller = githubController,
                target = target,
                canRead = access.canRead,
                canOperate = access.canWrite,
                bottomClearance = bottomClearance,
                modifier = listModifier,
            )
        }
    }

    @Composable
    fun detailContent(showBackBar: Boolean, bottomClearance: Dp, detailModifier: Modifier) {
        when (section) {
            ProjectWorkspaceSection.Files -> FilesWorkspaceEditor(
                entry = entry,
                location = target.location,
                openPaths = openFilePaths,
                dirtyPaths = if (dirty && entry.openFile != null) setOf(entry.openFile.path) else emptySet(),
                draft = draft,
                dirty = dirty,
                saveFailed = saveFailed,
                actions = actions,
                access = access,
                bottomClearance = bottomClearance,
                showBackHeader = showBackBar,
                onSelectTab = callbacks.onFile,
                onCloseTab = callbacks.onCloseTab,
                onCloseFile = callbacks.onCloseFile,
                onDraftChange = callbacks.onDraftChange,
                onSave = callbacks.onSave,
                onReload = callbacks.onReload,
                onDiscard = callbacks.onDiscard,
                modifier = detailModifier,
            )
            ProjectWorkspaceSection.Git -> GitDiffViewerPane(
                selectedPath = selectedDiffPath,
                state = diffState,
                showBackBar = showBackBar,
                onClearSelection = callbacks.onClearDiffSelection,
                bottomClearance = bottomClearance,
                modifier = detailModifier,
            )
            ProjectWorkspaceSection.Github -> ProjectGithubDetailPane(
                hostState = githubHostState,
                entry = githubEntry,
                controller = githubController,
                target = target,
                canOperate = access.canWrite,
                guideWriters = guideWriters,
                showBackBar = showBackBar,
                bottomClearance = bottomClearance,
                modifier = detailModifier,
            )
        }
    }

    val compactShowsDetail = when (section) {
        ProjectWorkspaceSection.Files -> entry.openFile != null
        ProjectWorkspaceSection.Git -> selectedDiffPath != null
        ProjectWorkspaceSection.Github -> githubHostState.hasCompactSelection
    }

    if (embeddedInInspector) {
        Column(modifier.fillMaxSize()) {
            statusBanners()
            if (compactShowsDetail) {
                detailContent(
                    showBackBar = true,
                    bottomClearance = 16.dp,
                    detailModifier = Modifier.weight(1f).fillMaxWidth(),
                )
            } else {
                listContent(
                    bottomClearance = 16.dp,
                    listModifier = Modifier.weight(1f).fillMaxWidth(),
                )
            }
        }
        return
    }

    PoracodeTwoPanePage(
        modifier = modifier,
        splitBreakpointDp = 900.dp,
        defaultSidebarWidthDp = 340.dp,
        wideSidebarBreakpointDp = 1120.dp,
        wideSidebarWidthDp = 380.dp,
        centerDetailMaxWidth = null,
        compactContent = {
            val compactBack: () -> Unit = {
                when {
                    section == ProjectWorkspaceSection.Files && entry.openFile != null ->
                        callbacks.onCloseFile()
                    section == ProjectWorkspaceSection.Git && selectedDiffPath != null ->
                        callbacks.onClearDiffSelection()
                    section == ProjectWorkspaceSection.Github && githubHostState.popCompactSelection() ->
                        Unit
                    else -> callbacks.onExitBack()
                }
            }
            val compactBackModifier = rememberPredictiveBackModifier(
                enabled = true,
                onBack = compactBack,
            )
            Scaffold(
                modifier = Modifier.fillMaxSize().then(compactBackModifier),
                topBar = {
                    ProjectWorkspaceTopBar(
                        projectName = projectName,
                        section = section,
                        access = access,
                        actions = actions,
                        showsBranchActions = showsBranchActions,
                        onBack = compactBack,
                        onShowBranches = callbacks.onShowBranches,
                        onShowWorktrees = callbacks.onShowWorktrees,
                        onRefresh = callbacks.onRefresh,
                    )
                },
            ) { padding ->
                PoracodeHazeHost { backdrop ->
                    Box(
                        Modifier
                            .fillMaxSize()
                            .padding(padding)
                            .consumeWindowInsets(padding),
                    ) {
                        Column(Modifier.fillMaxSize().then(backdrop)) {
                            statusBanners()
                            if (compactShowsDetail) {
                                detailContent(
                                    showBackBar = true,
                                    bottomClearance = WorkspaceBottomBarClearance,
                                    detailModifier = Modifier.weight(1f).fillMaxWidth(),
                                )
                            } else {
                                listContent(
                                    bottomClearance = WorkspaceBottomBarClearance,
                                    listModifier = Modifier.weight(1f).fillMaxWidth(),
                                )
                            }
                        }
                        ProjectWorkspaceBottomBar(
                            section = section,
                            onSelectSection = callbacks.onSelectSection,
                            modifier = Modifier.align(Alignment.BottomCenter),
                        )
                    }
                }
            }
        },
        sidebar = { sidebarModifier ->
            val splitBackModifier = rememberPredictiveBackModifier(
                enabled = true,
                onBack = {
                    if (section == ProjectWorkspaceSection.Github && githubHostState.openPrFile.isNotEmpty()) {
                        githubHostState.openPrFile = ""
                    } else {
                        callbacks.onExitBack()
                    }
                },
            )
            Column(
                sidebarModifier
                    .then(splitBackModifier)
                    .statusBarsPadding()
                    .navigationBarsPadding(),
            ) {
                PoracodePaneHeader(
                    title = projectName,
                    leading = {
                        PoracodeIconButton(
                            icon = PoracodeIcons.ArrowBack,
                            contentDescription = stringResource(R.string.back),
                            onClick = callbacks.onExitBack,
                        )
                    },
                    trailing = {
                        if (showsBranchActions) {
                            PoracodeIconButton(
                                icon = PoracodeIcons.CallSplit,
                                contentDescription = stringResource(R.string.git_view_branches),
                                onClick = callbacks.onShowBranches,
                                enabled = access.canRead,
                            )
                            PoracodeIconButton(
                                icon = PoracodeIcons.AccountTree,
                                contentDescription = stringResource(R.string.git_view_worktrees),
                                onClick = callbacks.onShowWorktrees,
                                enabled = access.canRead,
                            )
                        }
                        PoracodeIconButton(
                            icon = PoracodeIcons.Refresh,
                            contentDescription = stringResource(R.string.workspace_refresh),
                            onClick = callbacks.onRefresh,
                            enabled = refreshEnabled,
                        )
                    },
                )
                PoracodeSegmentedControl(
                    options = ProjectWorkspaceSection.entries.map { candidate ->
                        stringResource(
                            when (candidate) {
                                ProjectWorkspaceSection.Files -> R.string.workspace_files
                                ProjectWorkspaceSection.Git -> R.string.workspace_git
                                ProjectWorkspaceSection.Github -> R.string.workspace_github
                            },
                        )
                    },
                    selectedIndex = section.ordinal,
                    onSelect = { index ->
                        callbacks.onSelectSection(ProjectWorkspaceSection.entries[index])
                    },
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 6.dp)
                        .testTag("workspace_mode_switch"),
                    segmentTestTags = listOf(
                        "workspace_files",
                        "workspace_git",
                        "workspace_github",
                    ),
                )
                statusBanners()
                listContent(
                    bottomClearance = 16.dp,
                    listModifier = Modifier.weight(1f).fillMaxWidth(),
                )
            }
        },
        detail = {
            detailContent(
                showBackBar = false,
                bottomClearance = 16.dp,
                detailModifier = Modifier.fillMaxSize(),
            )
        },
    )
}
