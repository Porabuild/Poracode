package com.poracode.app.ui.projects.workspace

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.GitFileChange
import com.poracode.app.model.GitMutationOutcome
import com.poracode.app.model.GitOperationRequest
import com.poracode.app.model.GitRequests
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.protocol.git.GitProcedure
import com.poracode.app.session.projects.GitExecutionResult
import com.poracode.app.session.projects.GitOperationsController
import com.poracode.app.session.projects.GithubOperationsController
import com.poracode.app.session.projects.GithubOperationsEntry
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.ProjectOperationResult
import com.poracode.app.session.projects.ProjectWorkspaceController
import com.poracode.app.session.projects.ProjectWorkspaceEntry
import com.poracode.app.session.projects.ProjectWorkspaceGateway
import com.poracode.app.session.projects.invalidates
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonPrimitive

internal enum class EditorExitAction { Back, CloseFile, CloseTab, Reload, Open, Discard }

/**
 * Native project files/Git/GitHub surface. The caller owns composition of the workspace
 * controllers and generated gateway; this screen never creates a transport or retains credentials.
 */
@Composable
fun ProjectWorkspaceScreen(
    controller: ProjectWorkspaceController,
    gateway: ProjectWorkspaceGateway,
    gitController: GitOperationsController,
    githubController: GithubOperationsController,
    lease: ProjectHostLease?,
    target: ProjectWorkspaceTarget,
    projectName: String,
    onBack: () -> Unit,
    guideWriters: List<AgentStatusEntry> = emptyList(),
    initialSection: ProjectWorkspaceSection = ProjectWorkspaceSection.Files,
    initialGithubSection: ProjectGithubSection = ProjectGithubSection.PullRequests,
    initialPullRequestNumber: Long? = null,
    embeddedInInspector: Boolean = false,
    /** Worktree of the thread this workspace belongs to, whose repositories the Git section shows. */
    worktreePath: String? = null,
    modifier: Modifier = Modifier,
) {
    val workspace by controller.state.collectAsStateWithLifecycle()
    val gitOperations by gitController.state.collectAsStateWithLifecycle()
    val githubOperations by githubController.state.collectAsStateWithLifecycle()
    val access = ProjectWorkspaceAccess.from(lease, target.identity)
    val scope = rememberCoroutineScope()

    var initialized by remember(lease?.key, target.identity, access) { mutableStateOf(false) }
    var sectionName by rememberSaveable(target.identity, initialSection) {
        mutableStateOf(initialSection.name)
    }
    val section = ProjectWorkspaceSection.valueOf(sectionName)
    var searchText by rememberSaveable(target.identity) { mutableStateOf("") }
    var showingSearch by rememberSaveable(target.identity) { mutableStateOf(false) }
    var selectedDiffPath by rememberSaveable(target.identity) { mutableStateOf<String?>(null) }
    var selectedDiffStaged by rememberSaveable(target.identity) { mutableStateOf(false) }
    var diffRequest by rememberSaveable(target.identity) { mutableIntStateOf(0) }
    var editorEpoch by rememberSaveable(target.identity) { mutableIntStateOf(0) }
    var gitAppliedEpoch by rememberSaveable(target.identity) { mutableIntStateOf(0) }
    var saveFailed by rememberSaveable(target.identity) { mutableStateOf(false) }
    var openFilePaths by rememberSaveable(target.identity) { mutableStateOf<List<String>>(emptyList()) }
    var showReviewDetails by rememberSaveable(target.identity) { mutableStateOf(false) }
    var showingCreatePr by rememberSaveable(target.identity) { mutableStateOf(false) }
    var showingBranches by rememberSaveable(target.identity) { mutableStateOf(false) }
    var showingWorktrees by rememberSaveable(target.identity) { mutableStateOf(false) }
    val githubHostState = rememberProjectGithubHostState(
        targetIdentity = target.identity,
        initialSection = initialGithubSection,
        initialPullRequestNumber = initialPullRequestNumber,
    )

    LaunchedEffect(lease?.key, target, access) {
        controller.close(target.identity)
        initialized = true
        if (access.canRead) {
            coroutineScope {
                launch { controller.loadTree(target) }
                launch { controller.refreshGit(target) }
                launch { gitController.refresh(target) }
                launch { githubController.refresh(target) }
            }
        }
    }
    DisposableEffect(controller, target.identity) {
        onDispose {
            controller.close(target.identity)
            gitController.close(target.identity)
            githubController.close(target.identity)
        }
    }

    val entry = if (initialized) {
        workspace.entries[target.identity] ?: ProjectWorkspaceEntry()
    } else {
        ProjectWorkspaceEntry()
    }
    val gitEntry = gitOperations.entries[target.identity]
    val githubEntry = githubOperations.entries[target.identity] ?: GithubOperationsEntry()
    ProjectGithubEffects(githubHostState, githubEntry, githubController, target, access.canRead, lease)

    val branchList = remember(gitEntry?.branches) { decodeGitBranchList(gitEntry?.branches) }
    val worktreeList = remember(gitEntry?.worktrees) { decodeGitWorktreeList(gitEntry?.worktrees) }
    val repositories = rememberProjectRepositoryReview(target, worktreePath)
    val diff = repositories.diffSource(selectedDiffPath, selectedDiffStaged)
    val file = entry.openFile
    var draft by rememberSaveable(
        target.identity,
        file?.path,
        file?.modifiedAtMs,
        editorEpoch,
    ) { mutableStateOf(file?.content.orEmpty()) }
    val dirty = isProjectFileDirty(file, draft)
    val diffState by produceState<ProjectGitDiffUiState>(
        initialValue = ProjectGitDiffUiState.Idle,
        diff,
        diffRequest,
        lease?.key,
        access.canRead,
        repositories.selectedStatus,
    ) {
        val capturedLease = lease
        if (diff == null || capturedLease == null || !access.canRead) {
            value = ProjectGitDiffUiState.Idle
        } else {
            value = ProjectGitDiffUiState.Loading
            value = try {
                ProjectGitDiffUiState.Loaded(
                    gateway.gitDiff(capturedLease, diff.target, diff.path, diff.staged).diff,
                )
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                ProjectGitDiffUiState.Failed
            }
        }
    }
    val actions = projectWorkspaceActions(
        access,
        entry,
        dirty,
        diffState == ProjectGitDiffUiState.Loading,
    )
    var pendingAction by remember { mutableStateOf<EditorExitAction?>(null) }
    var pendingPath by remember { mutableStateOf<String?>(null) }
    var pendingMutation by remember(target.identity) {
        mutableStateOf<PendingProjectEntryMutation?>(null)
    }

    val executeAction: (EditorExitAction, String?) -> Unit = { action, path ->
        when (action) {
            EditorExitAction.Back -> onBack()
            EditorExitAction.CloseFile -> {
                controller.closeFile(target)
                saveFailed = false
            }
            EditorExitAction.CloseTab -> path?.let { closingPath ->
                val (remaining, nextActive) = removeOpenFileTab(openFilePaths, closingPath, file?.path)
                openFilePaths = remaining
                if (nextActive == null) {
                    controller.closeFile(target)
                    saveFailed = false
                } else if (nextActive != file?.path) {
                    scope.launch {
                        if (controller.openFile(target, nextActive) is ProjectOperationResult.Success) {
                            editorEpoch += 1
                            saveFailed = false
                        }
                    }
                }
            }
            EditorExitAction.Reload -> file?.path?.let { openPath ->
                scope.launch {
                    if (controller.openFile(target, openPath) is ProjectOperationResult.Success) {
                        editorEpoch += 1
                        saveFailed = false
                    }
                }
            }
            EditorExitAction.Open -> path?.let { openPath ->
                scope.launch {
                    if (controller.openFile(target, openPath) is ProjectOperationResult.Success) {
                        openFilePaths = appendOpenFileTab(openFilePaths, openPath)
                        editorEpoch += 1
                        saveFailed = false
                    }
                }
            }
            EditorExitAction.Discard -> {
                draft = file?.content.orEmpty()
                saveFailed = false
            }
        }
    }
    val requestAction: (EditorExitAction, String?) -> Unit = { action, path ->
        if (dirty) {
            pendingAction = action
            pendingPath = path
        } else {
            executeAction(action, path)
        }
    }
    val executeMutation: (PendingProjectEntryMutation) -> Unit = { pending ->
        scope.launch { controller.mutateEntry(pending.target, pending.mutation) }
    }
    val executeGitApplied: suspend (GitOperationRequest) -> Boolean = { request ->
        when (val result = gitController.execute(target, request)) {
            is GitExecutionResult.Completed -> if (result.outcome is GitMutationOutcome.Applied) {
                selectedDiffPath = null
                gitAppliedEpoch += 1
                controller.refreshGit(target)
                gitController.refresh(target)
                true
            } else {
                false
            }
            GitExecutionResult.ConfirmationRequired,
            is GitExecutionResult.Failed,
            GitExecutionResult.Stale,
            -> false
        }
    }
    val commitAndPush: (String, Boolean) -> Unit = { message, openPrAfter ->
        scope.launch {
            val committed = if (message.isNotEmpty()) {
                executeGitApplied(
                    GitRequests.create(
                        GitProcedure.Commit,
                        target.location,
                        mapOf("message" to JsonPrimitive(message)),
                    ),
                )
            } else {
                true
            }
            if (committed) {
                executeGitApplied(GitRequests.create(GitProcedure.Push, target.location))
                if (openPrAfter) showingCreatePr = true
            }
        }
    }
    val submitGit: (GitOperationRequest) -> Unit = { request ->
        scope.launch { executeGitApplied(request) }
    }
    val refreshSection: () -> Unit = {
        when (section) {
            ProjectWorkspaceSection.Files -> scope.launch {
                if (showingSearch && searchText.isNotBlank()) {
                    controller.searchFiles(target, searchText.trim())
                } else {
                    controller.loadTree(target, entry.tree?.directoryPath.orEmpty())
                }
            }
            ProjectWorkspaceSection.Git -> {
                selectedDiffPath = null
                diffRequest += 1
                scope.launch { controller.refreshGit(target) }
                scope.launch { repositories.refresh() }
            }
            ProjectWorkspaceSection.Github -> scope.launch { githubController.refresh(target) }
        }
    }

    val callbacks = WorkspaceHostCallbacks(
        onSelectSection = { sectionName = it.name },
        onExitBack = { requestAction(EditorExitAction.Back, null) },
        onShowBranches = { showingBranches = true },
        onShowWorktrees = { showingWorktrees = true },
        onRefresh = refreshSection,
        onSearchTextChange = { searchText = it },
        onSearch = {
            val query = searchText.trim()
            if (query.isNotEmpty()) {
                showingSearch = true
                scope.launch { controller.searchFiles(target, query) }
            }
        },
        onClearSearch = {
            searchText = ""
            showingSearch = false
        },
        onDirectory = { path ->
            showingSearch = false
            scope.launch { controller.loadTree(target, path) }
        },
        onFile = { path ->
            if (path != file?.path) requestAction(EditorExitAction.Open, path)
        },
        onCloseTab = { path ->
            if (path == file?.path) requestAction(EditorExitAction.CloseTab, path)
            else executeAction(EditorExitAction.CloseTab, path)
        },
        onCloseFile = { requestAction(EditorExitAction.CloseFile, null) },
        onMutation = { mutation ->
            val pending = PendingProjectEntryMutation(target, mutation, file?.path.orEmpty())
            if (dirty && file != null && mutation.invalidates(file.path)) {
                pendingMutation = pending
            } else {
                executeMutation(pending)
            }
        },
        onDraftChange = {
            draft = it
            saveFailed = false
        },
        onSave = {
            scope.launch {
                saveFailed = controller.saveFile(target, draft) is ProjectOperationResult.Failed
            }
        },
        onReload = { requestAction(EditorExitAction.Reload, null) },
        onDiscard = { requestAction(EditorExitAction.Discard, null) },
        onSelectChange = { change: GitFileChange ->
            selectedDiffPath = change.path
            selectedDiffStaged = change.staged
            diffRequest += 1
        },
        onClearDiffSelection = {
            selectedDiffPath = null
            selectedDiffStaged = false
            repositories.clearChangeSelection()
        },
        onStage = { change -> submitGit(gitStageRequest(target.location, change.path)) },
        onUnstage = { change -> submitGit(gitUnstageRequest(target.location, change.path)) },
        onRevert = { change -> submitGit(gitRevertRequest(target.location, change.path)) },
        onResolveConflict = { change, choice ->
            val currentLease = lease
            if (currentLease != null) {
                scope.launch {
                    val result = resolveFileConflictsViaGateway(gateway, currentLease, target, change.path, choice)
                    if (result.isSuccess) {
                        executeGitApplied(gitStageRequest(target.location, change.path))
                    }
                }
            }
        },
        onSubmitGit = submitGit,
        onCommitAndPush = { message -> commitAndPush(message, false) },
        onCommitPushAndPr = { message -> commitAndPush(message, true) },
        onFixConflicts = {
            val firstConflict = entry.gitSnapshot?.status?.conflictFiles.orEmpty().firstOrNull()?.path
            if (firstConflict != null) {
                sectionName = ProjectWorkspaceSection.Files.name
                requestAction(EditorExitAction.Open, firstConflict)
            }
        },
        onOpenCreatePr = { showingCreatePr = true },
        onOpenReviewDetails = { showReviewDetails = true },
        onRetryGit = if (actions.canRefreshGit) {
            { scope.launch { controller.refreshGit(target) } }
        } else {
            null
        },
    )

    ProjectWorkspaceContentHost(
        projectName = projectName,
        section = section,
        target = target,
        lease = lease,
        access = access,
        actions = actions,
        entry = entry,
        gitEntry = gitEntry,
        githubEntry = githubEntry,
        githubController = githubController,
        githubHostState = githubHostState,
        guideWriters = guideWriters,
        worktreeList = worktreeList,
        openFilePaths = openFilePaths,
        draft = draft,
        dirty = dirty,
        saveFailed = saveFailed,
        searchText = searchText,
        showingSearch = showingSearch,
        selectedDiffPath = if (repositories.isMulti) repositories.selectedDisplayPath else selectedDiffPath,
        selectedDiffStaged = diff?.staged == true,
        diffState = diffState,
        gitAppliedEpoch = gitAppliedEpoch,
        embeddedInInspector = embeddedInInspector,
        repositories = repositories,
        callbacks = callbacks,
        modifier = modifier,
    )

    ProjectWorkspaceDiscardDialog(
        pendingAction = pendingAction,
        filePath = file?.path,
        onConfirm = {
            val pending = pendingAction
            pendingAction = null
            val path = pendingPath
            pendingPath = null
            if (pending != null) executeAction(pending, path)
        },
        onDismiss = {
            pendingAction = null
            pendingPath = null
        },
    )
    val pendingGit = gitEntry?.pendingConfirmation
    val isPlainConfirmation = rememberWorktreeRemovalConfirmation(target, pendingGit, gitController) {
        gitAppliedEpoch += 1
        controller.refreshGit(target)
        gitController.refresh(target)
    }
    ProjectWorkspaceGitConfirmationOverlay(
        visible = pendingGit != null && isPlainConfirmation,
        onConfirm = {
            scope.launch {
                when (val result = gitController.confirm(target)) {
                    is GitExecutionResult.Completed -> if (result.outcome is GitMutationOutcome.Applied) {
                        selectedDiffPath = null
                        gitAppliedEpoch += 1
                        controller.refreshGit(target)
                        gitController.refresh(target)
                    }
                    else -> Unit
                }
            }
        },
        onDismiss = { gitController.dismissConfirmation(target.identity) },
    )
    ProjectGithubConfirmationOverlay(githubEntry, githubController, target)
    ProjectMutationDiscardDialog(
        pending = pendingMutation,
        onConfirm = {
            pendingMutation = null
            executeMutation(it)
        },
        onDismiss = { pendingMutation = null },
    )
    ProjectWorkspaceBranchWorktreeOverlays(
        location = target.location,
        branches = branchList,
        worktrees = worktreeList,
        offered = !repositories.isMulti,
        enabled = access.canWrite && gitEntry?.activeMutation == null,
        showingBranches = showingBranches,
        showingWorktrees = showingWorktrees,
        onSubmitGit = submitGit,
        onDismissBranches = { showingBranches = false },
        onDismissWorktrees = { showingWorktrees = false },
    )
    val activePullRequest = remember(entry.gitSnapshot?.status, githubEntry.pullRequests) {
        resolveActivePullRequest(entry.gitSnapshot?.status, githubEntry)
    }
    val activeSourceBranch = remember(
        entry.gitSnapshot?.status,
        worktreeList,
        githubEntry.prDetails,
        branchList,
    ) {
        resolveActiveSourceBranch(entry.gitSnapshot?.status, worktreeList, githubEntry, branchList)
    }
    ProjectWorkspaceReviewDetailsOverlay(
        visible = showReviewDetails,
        projectName = projectName,
        status = entry.gitSnapshot?.status,
        pullRequest = activePullRequest,
        sourceBranch = activeSourceBranch,
        onDismiss = { showReviewDetails = false },
    )
    ProjectWorkspaceCreatePrOverlay(
        visible = showingCreatePr,
        target = target,
        controller = githubController,
        enabled = access.canWrite,
        currentBranch = entry.gitSnapshot?.status?.branch.orEmpty(),
        sourceBranch = activeSourceBranch,
        guideWriters = guideWriters,
        onCreated = {
            showingCreatePr = false
            sectionName = ProjectWorkspaceSection.Github.name
        },
        onDismiss = { showingCreatePr = false },
    )
}
