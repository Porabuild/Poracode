package com.poracode.app.ui.repositories

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.model.repositories.ProjectRepositories
import com.poracode.app.model.repositories.ProjectRepository
import com.poracode.app.model.repositories.RepositoryLayout
import com.poracode.app.model.repositories.RepositoryProblem
import com.poracode.app.model.repositories.RepositoryState
import com.poracode.app.model.repositories.asRepositoryProblem
import com.poracode.app.session.projects.ProjectCapability
import com.poracode.app.session.repositories.RepositoryChoices
import com.poracode.app.session.repositories.RepositoryEntry
import com.poracode.app.session.repositories.RepositorySettingsDraft
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSwitch
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** Settings name repositories only where there are several, or that is not known. */
internal fun showsRepositorySettings(entry: RepositoryEntry<ProjectRepositories>?): Boolean =
    entry?.value?.let { it.layout != RepositoryLayout.Single } ?: (entry?.failure != null)

@Composable
internal fun rememberShowsRepositorySettings(identity: ProjectIdentity): Boolean {
    val store = LocalRepositories.current?.store ?: return false
    val state by store.state.collectAsStateWithLifecycle()
    val lease by store.hostLease.collectAsStateWithLifecycle()
    LaunchedEffect(store, lease?.key, state.changeCount, identity) {
        if (lease?.connectionId == identity.connectionId) store.loadProject(identity.projectId)
    }
    return showsRepositorySettings(state.entry(identity.connectionId, identity.projectId))
}

/** The repositories of a project, with the saved text and branch of each. */
@Composable
internal fun ProjectRepositoriesSettings(
    access: RepositoriesAccess,
    connectionId: ClientConnectionId,
    projectId: String,
    modifier: Modifier = Modifier,
) {
    val store = access.store
    val state by store.state.collectAsStateWithLifecycle()
    val lease by store.hostLease.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    var editingId by remember(projectId) { mutableStateOf<String?>(null) }
    val choices = remember(store, connectionId, projectId) { RepositoryChoices(store::branches) }
    LaunchedEffect(store, lease?.key, state.changeCount, projectId) { store.loadProject(projectId) }
    val entry = state.entry(connectionId, projectId)
    val list = entry?.value
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(PoracodeMetrics.rowGap)) {
        if (entry?.failure != null) {
            RepositoryNote(stringResource(R.string.repositories_search_failed))
            PoracodeActionButton(
                stringResource(R.string.repositories_try_again),
                { scope.launch { store.loadProject(projectId, refresh = true) } },
                enabled = !entry.isLoading,
            )
        }
        if (list == null && entry?.failure == null) {
            CircularProgressIndicator(
                Modifier.padding(24.dp).size(24.dp).align(Alignment.CenterHorizontally),
                color = PoracodeTheme.colors.muted,
            )
        }
        list?.repositories?.forEach { repository -> RepositorySettingsRow(repository) { editingId = repository.id } }
        if (list?.repositories?.isEmpty() == true) RepositoryNote(stringResource(R.string.repositories_none_found))
        if (list?.truncated == true) RepositoryNote(stringResource(R.string.repositories_truncated))
    }
    list?.repositories?.firstOrNull { it.id == editingId }?.let { repository ->
        RepositorySettingsSheet(
            repository = repository,
            choices = choices,
            canSave = lease?.connectionId == connectionId &&
                lease?.scopes.orEmpty().contains(ProjectCapability.Manage.scope),
            onSave = { store.update(projectId, repository.id, it.patch(repository)) },
            onDismiss = { editingId = null },
        )
    }
}

@Composable
private fun RepositorySettingsRow(repository: ProjectRepository, onClick: () -> Unit) {
    val colors = PoracodeTheme.colors
    val detail = when {
        repository.state != RepositoryState.Ready -> stringResource(RepositoryText.notReady(repository.state))
        !repository.description.isNullOrBlank() -> repository.description
        else -> repository.baseBranch ?: repository.currentBranch
    }
    PoracodeListRow(onClick = onClick, modifier = Modifier.testTag("repositories.settings.${repository.name}")) {
        Column(Modifier.weight(1f)) {
            Text(
                repository.name,
                style = MaterialTheme.typography.labelLarge,
                color = if (repository.hidden) colors.muted else colors.foreground,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
            val note = listOfNotNull(stringResource(R.string.repositories_hidden).takeIf { repository.hidden }, detail)
            if (note.isNotEmpty()) {
                Text(
                    note.joinToString(" · "),
                    style = PoracodeTextStyles.rowDescription,
                    color = colors.muted,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Icon(PoracodeIcons.KeyboardArrowRight, contentDescription = null, Modifier.size(16.dp), tint = colors.muted)
    }
}

@Composable
private fun RepositorySettingsSheet(
    repository: ProjectRepository,
    choices: RepositoryChoices,
    canSave: Boolean,
    onSave: suspend (RepositorySettingsDraft) -> Unit,
    onDismiss: () -> Unit,
) {
    var draft by remember(repository.id) { mutableStateOf(RepositorySettingsDraft(repository)) }
    var isSaving by remember { mutableStateOf(false) }
    var isChoosingBranch by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<RepositoryProblem?>(null) }
    val scope = rememberCoroutineScope()
    val state by choices.state.collectAsStateWithLifecycle()
    LaunchedEffect(repository.id) { choices.load(listOf(repository)) }
    val branches = state.branches[repository.id]
    val resources = LocalResources.current
    PoracodeSheet({ if (!isSaving) onDismiss() }) {
        RepositorySheetScaffold(
            title = repository.name,
            confirmLabel = stringResource(R.string.hosts_rename_action),
            canConfirm = canSave && !draft.patch(repository).isEmpty,
            isBusy = isSaving,
            onConfirm = {
                isSaving = true
                problem = null
                scope.launch {
                    try {
                        onSave(draft)
                        onDismiss()
                    } catch (error: CancellationException) {
                        throw error
                    } catch (error: Exception) {
                        problem = error.asRepositoryProblem()
                    } finally {
                        isSaving = false
                    }
                }
            },
        ) {
            if (repository.state != RepositoryState.Ready) {
                item("state") {
                    RepositoryNote(
                        stringResource(
                            if (repository.state == RepositoryState.Missing) {
                                R.string.repositories_folder_not_found
                            } else {
                                R.string.repositories_not_downloaded_hint
                            },
                        ),
                    )
                }
            }
            item("description") {
                PoracodeTextField(
                    value = draft.description,
                    onValueChange = { draft = draft.copy(description = it) },
                    enabled = !isSaving,
                    label = { Text(stringResource(R.string.repositories_repository_description)) },
                    modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp),
                )
            }
            item("base") {
                PoracodeListRow(
                    onClick = { isChoosingBranch = !isChoosingBranch },
                    enabled = !isSaving && repository.state == RepositoryState.Ready,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(
                            stringResource(R.string.repositories_base_branch),
                            style = MaterialTheme.typography.labelLarge,
                            color = PoracodeTheme.colors.foreground,
                        )
                        Text(
                            draft.baseBranch.ifEmpty { stringResource(R.string.repositories_default_branch) },
                            style = PoracodeTextStyles.rowDescription,
                            color = PoracodeTheme.colors.muted,
                        )
                    }
                    Icon(
                        if (isChoosingBranch) PoracodeIcons.ExpandLess else PoracodeIcons.ExpandMore,
                        contentDescription = null,
                        Modifier.size(16.dp),
                        tint = PoracodeTheme.colors.muted,
                    )
                }
            }
            if (branches?.hasReadError == true) {
                item("unreadable") {
                    RepositoryNote(stringResource(R.string.repositories_could_not_read_branches))
                }
            }
            if (isChoosingBranch) {
                val names = (listOf("", draft.baseBranch) + branches?.list?.branches.orEmpty().map { it.name }).distinct()
                items(names, key = { "branch:$it" }) { name ->
                    PoracodeListRow(
                        modifier = Modifier.padding(start = 12.dp).selectable(
                            selected = name == draft.baseBranch,
                            enabled = !isSaving,
                            role = Role.RadioButton,
                        ) {
                            draft = draft.copy(baseBranch = name)
                            isChoosingBranch = false
                        },
                        selected = name == draft.baseBranch,
                    ) {
                        Text(
                            name.ifEmpty { stringResource(R.string.repositories_default_branch) },
                            style = MaterialTheme.typography.labelLarge,
                            color = PoracodeTheme.colors.foreground,
                        )
                    }
                }
            }
            // The project's own repository cannot be left out of its threads.
            if (!repository.isRoot) {
                item("hidden") {
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 4.dp)
                            .toggleable(draft.hidden, !isSaving, Role.Switch) { draft = draft.copy(hidden = it) },
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Text(
                            stringResource(R.string.repositories_hide_from_git),
                            Modifier.weight(1f),
                            style = MaterialTheme.typography.labelLarge,
                            color = PoracodeTheme.colors.foreground,
                        )
                        PoracodeSwitch(draft.hidden, onCheckedChange = null, enabled = !isSaving)
                    }
                }
            }
            problem?.let {
                item("problem") {
                    RepositoryNote(RepositoryText.problem(resources, it), PoracodeTheme.colors.danger)
                }
            }
        }
    }
}
