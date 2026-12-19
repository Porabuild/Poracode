package com.poracode.app.ui.projects.workspace

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.session.projects.GithubOperationsController
import com.poracode.app.session.projects.GithubOperationsEntry
import com.poracode.app.session.projects.ProjectHostLease
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

enum class ProjectGithubSection { PullRequests, Actions, Repositories }

@Stable
internal class ProjectGithubHostState(
    initialSection: ProjectGithubSection,
    initialPullRequestNumber: Long?,
) {
    var section by mutableStateOf(initialSection)
    var selectedPrNumber by mutableLongStateOf(0L)
    var selectedPrBranch by mutableStateOf("")
    var selectedPrState by mutableStateOf("")
    var selectedPrSource by mutableStateOf("")
    var openPrFile by mutableStateOf("")
    var requestedPrNumber by mutableLongStateOf(initialPullRequestNumber ?: 0L)
    var selectedWorkflowId by mutableLongStateOf(0L)
    var selectedRunId by mutableLongStateOf(0L)

    val parsedSource: JsonObject?
        get() = selectedPrSource.takeIf { it.isNotEmpty() }
            ?.let { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() }

    val hasCompactSelection: Boolean
        get() = when (section) {
            ProjectGithubSection.PullRequests -> selectedPrNumber > 0L
            ProjectGithubSection.Actions -> selectedWorkflowId > 0L || selectedRunId > 0L
            ProjectGithubSection.Repositories -> false
        }

    fun selectPullRequest(number: Long, row: PullRequestRow?) {
        requestedPrNumber = 0L
        selectedPrNumber = number
        selectedPrBranch = row?.branch.orEmpty()
        selectedPrState = row?.state.orEmpty()
        selectedPrSource = row?.source?.toString().orEmpty()
        openPrFile = ""
    }

    fun clearPullRequest() {
        selectedPrNumber = 0L
        selectedPrBranch = ""
        selectedPrState = ""
        selectedPrSource = ""
        openPrFile = ""
    }

    fun clearAction() {
        selectedWorkflowId = 0L
        selectedRunId = 0L
    }

    fun popCompactSelection(): Boolean = when (section) {
        ProjectGithubSection.PullRequests -> when {
            openPrFile.isNotEmpty() -> {
                openPrFile = ""
                true
            }
            selectedPrNumber > 0L -> {
                clearPullRequest()
                true
            }
            else -> false
        }
        ProjectGithubSection.Actions -> if (selectedWorkflowId > 0L || selectedRunId > 0L) {
            clearAction()
            true
        } else {
            false
        }
        ProjectGithubSection.Repositories -> false
    }

    companion object {
        val Saver = listSaver<ProjectGithubHostState, Any>(
            save = { state ->
                listOf(
                    state.section.name,
                    state.selectedPrNumber,
                    state.selectedPrBranch,
                    state.selectedPrState,
                    state.selectedPrSource,
                    state.openPrFile,
                    state.requestedPrNumber,
                    state.selectedWorkflowId,
                    state.selectedRunId,
                )
            },
            restore = { values ->
                ProjectGithubHostState(
                    initialSection = ProjectGithubSection.valueOf(values[0] as String),
                    initialPullRequestNumber = values[6] as Long,
                ).apply {
                    selectedPrNumber = values[1] as Long
                    selectedPrBranch = values[2] as String
                    selectedPrState = values[3] as String
                    selectedPrSource = values[4] as String
                    openPrFile = values[5] as String
                    selectedWorkflowId = values[7] as Long
                    selectedRunId = values[8] as Long
                }
            },
        )
    }
}

@Composable
internal fun rememberProjectGithubHostState(
    targetIdentity: ProjectIdentity,
    initialSection: ProjectGithubSection,
    initialPullRequestNumber: Long?,
): ProjectGithubHostState = rememberSaveable(
    targetIdentity,
    initialSection,
    saver = ProjectGithubHostState.Saver,
) {
    ProjectGithubHostState(initialSection, initialPullRequestNumber)
}

@Composable
internal fun ProjectGithubEffects(
    hostState: ProjectGithubHostState,
    entry: GithubOperationsEntry,
    controller: GithubOperationsController,
    target: ProjectWorkspaceTarget,
    canRead: Boolean,
    lease: ProjectHostLease?,
) {
    val scope = rememberCoroutineScope()
    val rows = remember(entry.pullRequests) { entry.pullRequests.pullRequestRows() }
    val source = remember(hostState.selectedPrSource) { hostState.parsedSource }

    LaunchedEffect(target, lease?.key, lease?.online, lease?.ready) {
        if (!canRead) controller.refresh(target)
    }
    LaunchedEffect(target, hostState.selectedPrNumber, source, lease?.key, lease?.online, lease?.ready) {
        if (source != null && hostState.selectedPrNumber > 0L) {
            controller.forgeReview.select(target, source, hostState.selectedPrNumber)
        }
    }
    LaunchedEffect(hostState.requestedPrNumber, entry.pullRequests, canRead) {
        val number = hostState.requestedPrNumber
        if (number > 0L && canRead && entry.pullRequests != null) {
            val row = rows.firstOrNull { it.number == number }
            hostState.selectPullRequest(number, row)
            if (row?.source == null) {
                scope.launch { controller.selectPullRequest(target, number, row?.branch.orEmpty()) }
            }
        }
    }
    LaunchedEffect(hostState.section, target, lease?.key, lease?.online, lease?.ready) {
        if (hostState.section == ProjectGithubSection.Actions) {
            controller.refreshActions(target)
        }
    }
}
