package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.GitFileChange
import com.poracode.app.protocol.git.GitProcedure
import com.poracode.app.session.projects.ProjectOperationFailure
import com.poracode.app.session.repositories.RepositoryChangeSelection
import com.poracode.app.session.repositories.RepositoryReview
import com.poracode.app.session.repositories.RepositoryReviewState
import com.poracode.app.session.repositories.RepositoryReviewUnit
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeSectionLabel
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.repositories.RepositoryText
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch

/** Changes of every repository, each under its own name. */
@Composable
internal fun RepositoryReviewPane(
    repositories: ProjectRepositoryReview,
    canOperate: Boolean,
    failure: ProjectOperationFailure?,
    bottomClearance: Dp,
    modifier: Modifier = Modifier,
) {
    val review = repositories.review ?: return
    val state = repositories.state
    val scope = rememberCoroutineScope()
    var actionsFor by rememberSaveable { mutableStateOf<String?>(null) }
    LazyColumn(
        modifier = modifier.fillMaxSize().testTag("repositories.review"),
        contentPadding = PaddingValues(start = 12.dp, end = 12.dp, top = 4.dp, bottom = bottomClearance),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        item("filter") { RepositoryFilter(state, review::filter) }
        if (failure != null) item("failure") { ProjectWorkspaceFailureCard(failure) }
        state.listed.forEach { unit ->
            repositoryGroup(
                unit = unit,
                selection = state.selection,
                canOperate = canOperate && !unit.isBusy && !unit.isRestoring,
                onSelect = { change -> review.select(RepositoryChangeSelection(unit.id, change.path, change.staged)) },
                onPerform = { procedure, change -> scope.launch { review.perform(procedure, unit.id, change) } },
                onOpenActions = { actionsFor = unit.id },
                onRestore = { scope.launch { repositories.restoreBranch(unit.id) } },
            )
        }
        items(state.failed, key = { "unread:${it.id}" }) { unit ->
            ReadFailure(unit) { scope.launch { review.refresh(unit.id) } }
        }
        if (state.listed.isEmpty() && (state.isLoading || state.failed.isEmpty())) {
            item("empty") { EmptyReview(state) }
        }
        item("commit") { CommitSection(state, review, canOperate) }
    }
    RepositoryReviewDialogs(review, state, actionsFor, canOperate) { actionsFor = null }
}

@Composable
private fun RepositoryFilter(state: RepositoryReviewState, onFilter: (String?) -> Unit) {
    val allRepos = stringResource(R.string.repositories_all_repos)
    val label = state.unit(state.filter)?.repository?.name ?: allRepos
    var expanded by remember { mutableStateOf(false) }
    Box {
        PoracodeTagChip(
            text = label,
            trailingIcon = PoracodeIcons.ExpandMore,
            onClick = { expanded = true },
            contentDescription = "${stringResource(R.string.repositories_repositories)}: $label",
            modifier = Modifier.minimumInteractiveComponentSize().testTag("repositories.review.filter"),
        )
        DropdownMenu(expanded, { expanded = false }) {
            (listOf(null to allRepos) + state.units.map { it.id to it.repository.name }).forEach { (id, name) ->
                DropdownMenuItem(
                    text = { Text(name) },
                    modifier = Modifier.semantics { selected = id == state.filter },
                    trailingIcon = if (id == state.filter) {
                        { Icon(PoracodeIcons.Check, contentDescription = null, Modifier.size(16.dp)) }
                    } else {
                        null
                    },
                    onClick = {
                        onFilter(id)
                        expanded = false
                    },
                )
            }
        }
    }
}

private fun LazyListScope.repositoryGroup(
    unit: RepositoryReviewUnit,
    selection: RepositoryChangeSelection?,
    canOperate: Boolean,
    onSelect: (GitFileChange) -> Unit,
    onPerform: (GitProcedure, GitFileChange?) -> Unit,
    onOpenActions: () -> Unit,
    onRestore: () -> Unit,
) {
    item("header:${unit.id}") { RepositoryHeader(unit, canOperate, { onPerform(it, null) }, onOpenActions) }
    if (unit.hasDrifted) item("drift:${unit.id}") { DriftWarning(unit, canOperate, onRestore) }
    if (unit.status?.mergeInProgress == true) {
        item("merge:${unit.id}") {
            PoracodeStatusBanner(
                message = stringResource(R.string.workspace_merge_in_progress),
                tone = PoracodeBannerTone.Warning,
                icon = PoracodeIcons.Merge,
            )
        }
    }
    listOf(
        R.string.workspace_staged to unit.status?.staged.orEmpty(),
        R.string.workspace_unstaged to unit.status?.unstaged.orEmpty(),
    ).filter { it.second.isNotEmpty() }.forEach { (title, changes) ->
        item("title:${unit.id}:$title") {
            PoracodeSectionLabel(stringResource(title), Modifier.padding(horizontal = 4.dp))
        }
        items(changes, key = { "change:${unit.id}:${it.staged}:${it.path}:${it.oldPath.orEmpty()}" }) { change ->
            GitChangeRow(
                change = change,
                selected = selection?.repositoryId == unit.id && selection.path == change.path &&
                    selection.staged == change.staged,
                enabled = true,
                onSelect = onSelect,
                canOperate = canOperate,
                onStage = { onPerform(GitProcedure.Stage, it) },
                onUnstage = { onPerform(GitProcedure.Unstage, it) },
                onRevert = { onPerform(GitProcedure.Revert, it) },
            )
        }
    }
    unit.actionFailure?.let { failure ->
        item("failure:${unit.id}") { ProjectWorkspaceFailureCard(failure) }
    }
    if (!unit.hasChanges && !unit.hasDrifted) {
        item("clean:${unit.id}") {
            QuietText(
                stringResource(
                    if (unit.status == null) R.string.workspace_loading_git else R.string.workspace_no_changes,
                ),
            )
        }
    }
}

@Composable
private fun RepositoryHeader(
    unit: RepositoryReviewUnit,
    canOperate: Boolean,
    onPerform: (GitProcedure) -> Unit,
    onOpenActions: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    var expanded by remember { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth().padding(start = 4.dp, top = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f).semantics(mergeDescendants = true) { heading() }) {
            Text(unit.repository.name, style = MaterialTheme.typography.titleSmall, color = colors.foreground)
            unit.status?.branch?.takeIf(String::isNotEmpty)?.let {
                Text(
                    it,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (unit.isBusy) {
            CircularProgressIndicator(Modifier.size(16.dp), color = colors.muted, strokeWidth = 2.dp)
        }
        Box {
            PoracodeIconButton(
                icon = PoracodeIcons.MoreHoriz,
                contentDescription = "${unit.repository.name}, ${stringResource(R.string.git_actions)}",
                onClick = { expanded = true },
                tint = colors.muted,
            )
            DropdownMenu(expanded, { expanded = false }) {
                val hasUnstaged = unit.status?.unstaged?.isNotEmpty() == true
                if (hasUnstaged) {
                    HeaderAction(R.string.git_stage_all, canOperate) {
                        expanded = false
                        onPerform(GitProcedure.StageAll)
                    }
                }
                if (unit.status?.staged?.isNotEmpty() == true) {
                    HeaderAction(R.string.git_unstage_all, canOperate) {
                        expanded = false
                        onPerform(GitProcedure.UnstageAll)
                    }
                }
                HeaderAction(R.string.git_actions, canOperate && unit.status != null) {
                    expanded = false
                    onOpenActions()
                }
                if (hasUnstaged) {
                    HeaderAction(R.string.git_revert_all, canOperate, isDestructive = true) {
                        expanded = false
                        onPerform(GitProcedure.RevertAll)
                    }
                }
            }
        }
    }
}

@Composable
private fun HeaderAction(label: Int, enabled: Boolean, isDestructive: Boolean = false, onClick: () -> Unit) {
    val colors = PoracodeTheme.colors
    DropdownMenuItem(
        text = {
            Text(
                stringResource(label),
                color = when {
                    !enabled -> colors.muted
                    isDestructive -> colors.danger
                    else -> colors.foreground
                },
            )
        },
        enabled = enabled,
        onClick = onClick,
    )
}

@Composable
private fun DriftWarning(unit: RepositoryReviewUnit, canOperate: Boolean, onRestore: () -> Unit) {
    val resources = LocalResources.current
    val colors = PoracodeTheme.colors
    Column(Modifier.padding(horizontal = 4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            RepositoryText.drift(resources, unit.repository.threadBranch.orEmpty(), unit.status?.branch),
            style = MaterialTheme.typography.bodySmall,
            color = colors.warning,
        )
        unit.restoreProblem?.let {
            Text(
                RepositoryText.problem(resources, it),
                style = MaterialTheme.typography.bodySmall,
                color = colors.danger,
            )
        }
        PoracodeActionButton(
            stringResource(R.string.repositories_restore_branch),
            onRestore,
            Modifier.testTag("repositories.review.restore.${unit.repository.name}"),
            enabled = canOperate,
        )
    }
}

@Composable
private fun ReadFailure(unit: RepositoryReviewUnit, onRetry: () -> Unit) {
    Column(Modifier.padding(top = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        QuietText(stringResource(R.string.repositories_could_not_read_changes, unit.repository.name))
        PoracodeActionButton(stringResource(R.string.retry), onRetry)
    }
}

@Composable
private fun EmptyReview(state: RepositoryReviewState) {
    if (state.isLoading) {
        Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
            CircularProgressIndicator(Modifier.size(24.dp), color = PoracodeTheme.colors.muted, strokeWidth = 2.dp)
        }
    } else {
        QuietText(
            stringResource(
                if (state.units.isEmpty()) R.string.repositories_none_to_show else R.string.repositories_no_changes,
            ),
        )
    }
}

@Composable
private fun QuietText(text: String) = Text(
    text,
    Modifier.padding(horizontal = 4.dp, vertical = 4.dp),
    style = MaterialTheme.typography.bodyMedium,
    color = PoracodeTheme.colors.muted,
)

/** A commit names the one repository it goes to. */
@Composable
private fun CommitSection(state: RepositoryReviewState, review: RepositoryReview, canOperate: Boolean) {
    val resources = LocalResources.current
    val scope = rememberCoroutineScope()
    val target = state.commitTarget
    if (target != null) {
        if (!target.hasChanges) return
        Column(Modifier.padding(top = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            val label = stringResource(R.string.git_commit_message)
            PoracodeTextField(
                value = state.commitMessage,
                onValueChange = review::setCommitMessage,
                placeholder = { Text(label) },
                modifier = Modifier.fillMaxWidth().semantics { contentDescription = label },
            )
            PoracodeActionButton(
                RepositoryText.commitTo(resources, target.repository.name),
                { scope.launch { review.commit() } },
                Modifier.fillMaxWidth().testTag("repositories.review.commit"),
                variant = PoracodeButtonVariant.PrimaryNeutral,
                enabled = canOperate && !target.isBusy && state.commitMessage.isNotBlank(),
            )
        }
        return
    }
    val committable = state.committable
    if (state.filter != null || committable.isEmpty()) return
    var expanded by remember { mutableStateOf(false) }
    Box(Modifier.fillMaxWidth().padding(top = 8.dp)) {
        val only = committable.singleOrNull()
        PoracodeActionButton(
            only?.let { RepositoryText.commitTo(resources, it.repository.name) }
                ?: stringResource(R.string.repositories_choose_to_commit),
            { if (only != null) review.filter(only.id) else expanded = true },
            Modifier.fillMaxWidth().testTag("repositories.review.commit"),
        )
        DropdownMenu(expanded, { expanded = false }) {
            committable.forEach { unit ->
                DropdownMenuItem(
                    text = { Text(unit.repository.name) },
                    onClick = {
                        expanded = false
                        review.filter(unit.id)
                    },
                )
            }
        }
    }
}

@Composable
private fun RepositoryReviewDialogs(
    review: RepositoryReview,
    state: RepositoryReviewState,
    actionsFor: String?,
    canOperate: Boolean,
    onCloseActions: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val unit = state.unit(actionsFor)
    val status = unit?.status
    if (unit != null && status != null) {
        GitActionsSheet(
            location = unit.repository.location,
            status = status,
            activeWorktreePaths = emptyList(),
            enabled = canOperate && !unit.isBusy,
            busy = unit.isBusy,
            failure = unit.actionFailure,
            appliedEpoch = unit.appliedCount,
            onRequest = { request -> scope.launch { review.request(unit.id, request) } },
            onClose = onCloseActions,
            allowsInit = false,
            allowsWorktreeRemoval = false,
            title = unit.repository.name,
        )
    }
    state.confirmation?.let { pending ->
        GitConfirmationDialog(
            onConfirm = { scope.launch { review.confirm() } },
            onDismiss = review::cancelConfirmation,
            repositoryName = state.unit(pending.repositoryId)?.repository?.name,
        )
    }
}
