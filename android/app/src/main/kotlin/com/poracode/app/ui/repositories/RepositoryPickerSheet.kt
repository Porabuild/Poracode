package com.poracode.app.ui.repositories

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.toggleable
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
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.repositories.ProjectRepositories
import com.poracode.app.model.repositories.ProjectRepository
import com.poracode.app.model.repositories.RepositoryBase
import com.poracode.app.model.repositories.RepositorySelectionRules
import com.poracode.app.model.repositories.RepositoryState
import com.poracode.app.model.repositories.WorktreeRepository
import com.poracode.app.session.repositories.RepositoryChoices
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch

internal data class RepositoryPickerConfiguration(
    val list: ProjectRepositories,
    /** Repositories already in the thread. They stay. */
    val inUse: List<WorktreeRepository> = emptyList(),
    /** Changes can only be copied onto the branch they were made on. */
    val withChanges: Boolean = false,
    /** The thread works in the main folders, so there is only a branch to see. */
    val branchOnly: Boolean = false,
    val preselects: Boolean = true,
)

private sealed interface PickerStep {
    data object Repositories : PickerStep
    data class Branch(val repositoryId: String) : PickerStep
    data object OneBranch : PickerStep
}

/** Chooses the repositories of a thread and the branch each one starts from. */
@Composable
internal fun RepositoryPickerSheet(
    choices: RepositoryChoices,
    configuration: RepositoryPickerConfiguration,
    confirmTitle: @Composable (List<ProjectRepository>) -> String,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
    isBusy: Boolean = false,
    message: String? = null,
    isFailure: Boolean = true,
) {
    var step by remember { mutableStateOf<PickerStep>(PickerStep.Repositories) }
    val repositories = remember(configuration.list, configuration.branchOnly) {
        if (configuration.branchOnly) {
            configuration.list.repositories.filter { !it.hidden }
        } else {
            RepositorySelectionRules.choosable(configuration.list)
        }
    }
    // The root is read too: it starts alone when nothing else is selected.
    val launchable = RepositorySelectionRules.launchable(configuration.list)
    LaunchedEffect(choices, launchable.map { it.id }, configuration.withChanges) {
        if (!configuration.branchOnly && !configuration.withChanges) choices.load(launchable)
    }
    val state by choices.state.collectAsStateWithLifecycle()
    val inUse = configuration.inUse.associateBy { it.repositoryId }
    val selectedIds = state.selected(configuration.list, configuration.preselects) - inUse.keys
    val selected = repositories.filter { it.id in selectedIds }
    // Adding to a running thread needs a new repository. A new thread may have only the root.
    val used = if (configuration.preselects) state.launched(configuration.list) else selected
    val oneBranchTargets = if (selected.all { it.isRoot }) {
        repositories.filter { it.state == RepositoryState.Ready && it.id !in inUse }
    } else {
        selected
    }
    // Fixed while the sheet is open, so a row never moves under the finger.
    val order = remember(repositories.map { it.id }) {
        RepositorySelectionRules.pickerOrder(repositories, inUse.keys, selectedIds).map { it.id }
    }
    val scope = rememberCoroutineScope()

    PoracodeSheet(onDismissRequest = { if (!isBusy) onDismiss() }) {
        when (val current = step) {
            PickerStep.Repositories -> {
                var query by remember { mutableStateOf("") }
                val byId = repositories.associateBy { it.id }
                val visible = RepositorySelectionRules.matching(order.mapNotNull(byId::get), query)
                RepositorySheetScaffold(
                    title = stringResource(R.string.repositories_repositories),
                    confirmLabel = confirmTitle(selected),
                    canConfirm = configuration.branchOnly || (
                        used.isNotEmpty() &&
                            used.none { state.base(it, configuration.withChanges).isBroken }
                        ),
                    isBusy = isBusy,
                    onConfirm = onConfirm,
                ) {
                    item("search") {
                        RepositorySearchField(
                            query,
                            { query = it },
                            RepositoryText.searchPrompt(LocalResources.current, repositories.size),
                        )
                    }
                    if (repositories.isEmpty()) {
                        item("empty") { RepositoryNote(stringResource(R.string.repositories_none_found)) }
                    }
                    items(visible, key = { it.id }) { repository ->
                        RepositoryPickerRow(
                            repository = repository,
                            inUseBranch = inUse[repository.id]?.branch,
                            isSelected = repository.id in selectedIds,
                            isFixed = repository.isRoot,
                            isShownOnly = configuration.branchOnly,
                            base = if (configuration.branchOnly) {
                                RepositoryBase.Ready(repository.currentBranch.orEmpty(), "")
                            } else {
                                state.base(repository, configuration.withChanges)
                            },
                            canChangeBranch = !configuration.withChanges && !configuration.branchOnly,
                            isEnabled = !isBusy,
                            onToggle = {
                                choices.toggle(repository, configuration.list, configuration.preselects)
                            },
                            onChooseBranch = { step = PickerStep.Branch(repository.id) },
                        )
                    }
                    if (!configuration.branchOnly && !configuration.withChanges &&
                        query.isBlank() && oneBranchTargets.size > 1
                    ) {
                        item("one-branch") {
                            PoracodeListRow(
                                onClick = { step = PickerStep.OneBranch },
                                enabled = !isBusy,
                                modifier = Modifier.testTag("repositories.one-branch"),
                            ) {
                                RepositoryRowIcon(PoracodeIcons.CallSplit)
                                Text(
                                    stringResource(R.string.repositories_use_one_branch),
                                    Modifier.weight(1f),
                                    style = MaterialTheme.typography.labelLarge,
                                    color = PoracodeTheme.colors.foreground,
                                )
                                RepositoryRowIcon(PoracodeIcons.KeyboardArrowRight)
                            }
                        }
                    }
                    if (message != null) {
                        item("message") {
                            RepositoryNote(
                                message,
                                if (isFailure) PoracodeTheme.colors.danger else PoracodeTheme.colors.warning,
                            )
                        }
                    }
                }
            }
            is PickerStep.Branch -> repositories.firstOrNull { it.id == current.repositoryId }?.let { repository ->
                RepositoryBranchList(
                    title = repository.name,
                    branches = state.branches[repository.id],
                    selected = state.base(repository, withChanges = false).name,
                    onBack = { step = PickerStep.Repositories },
                    onSelect = {
                        choices.setBase(it, repository.id)
                        step = PickerStep.Repositories
                    },
                    onRetry = { scope.launch { choices.load(listOf(repository), refresh = true) } },
                )
            }
            PickerStep.OneBranch -> SharedBranchList(
                branches = RepositorySelectionRules.sharedBranches(
                    oneBranchTargets.map { state.branches[it.id]?.list },
                ),
                total = oneBranchTargets.size,
                onBack = { step = PickerStep.Repositories },
                onSelect = {
                    choices.useOneBranch(it, oneBranchTargets)
                    step = PickerStep.Repositories
                },
            )
        }
    }
}

/** A scrolling list above one fixed action. The list gives way first, whatever the text size. */
@Composable
internal fun ColumnScope.RepositorySheetScaffold(
    title: String,
    confirmLabel: String,
    canConfirm: Boolean,
    isBusy: Boolean,
    onConfirm: () -> Unit,
    content: LazyListScope.() -> Unit,
) {
    RepositorySheetHeader(title, onBack = null)
    LazyColumn(
        Modifier.weight(1f, fill = false).fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(PoracodeMetrics.rowGap),
        content = content,
    )
    PoracodeActionButton(
        label = confirmLabel,
        variant = PoracodeButtonVariant.PrimaryNeutral,
        enabled = canConfirm && !isBusy,
        onClick = onConfirm,
        modifier = Modifier.fillMaxWidth().padding(top = 8.dp).testTag("repositories.confirm"),
    )
}

@Composable
internal fun RepositorySheetHeader(title: String, onBack: (() -> Unit)?) {
    if (onBack != null) BackHandler(onBack = onBack)
    Row(
        Modifier.fillMaxWidth().padding(bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        if (onBack != null) PoracodeIconButton(PoracodeIcons.ArrowBack, stringResource(R.string.back), onBack)
        Text(
            title,
            Modifier.weight(1f).semantics { heading() },
            style = PoracodeTextStyles.sheetTitle,
            color = PoracodeTheme.colors.foreground,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
internal fun RepositorySearchField(query: String, onChange: (String) -> Unit, prompt: String) {
    PoracodeTextField(
        value = query,
        onValueChange = onChange,
        singleLine = true,
        placeholder = { Text(prompt, maxLines = 1, overflow = TextOverflow.Ellipsis) },
        leadingIcon = { RepositoryRowIcon(PoracodeIcons.Search) },
        modifier = Modifier.fillMaxWidth().semantics { contentDescription = prompt },
    )
}

@Composable
internal fun RepositoryNote(
    text: String,
    color: androidx.compose.ui.graphics.Color = PoracodeTheme.colors.muted,
) {
    Text(
        text,
        Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 8.dp),
        style = MaterialTheme.typography.bodySmall,
        color = color,
    )
}

@Composable
internal fun RepositoryRowIcon(icon: androidx.compose.ui.graphics.vector.ImageVector) {
    Icon(icon, contentDescription = null, Modifier.size(16.dp), tint = PoracodeTheme.colors.muted)
}

/** Large text puts the branch below the name instead of cutting either off. */
@Composable
internal fun usesLargeRepositoryText(): Boolean = LocalDensity.current.fontScale >= 1.4f

@Composable
private fun RepositoryPickerRow(
    repository: ProjectRepository,
    inUseBranch: String?,
    isSelected: Boolean,
    /** Part of every thread: checked, and only its branch can change. */
    isFixed: Boolean,
    isShownOnly: Boolean,
    base: RepositoryBase,
    canChangeBranch: Boolean,
    isEnabled: Boolean,
    onToggle: () -> Unit,
    onChooseBranch: () -> Unit,
) {
    val isReady = repository.state == RepositoryState.Ready
    val note = when {
        inUseBranch != null -> stringResource(R.string.repositories_in_use)
        !isReady -> stringResource(RepositoryText.notReady(repository.state))
        else -> null
    }
    val canToggle = isEnabled && isReady && inUseBranch == null && !isShownOnly && !isFixed
    val isChecked = isSelected || inUseBranch != null || isFixed
    val isLarge = usesLargeRepositoryText()
    val name = @Composable { modifier: Modifier ->
        RepositoryName(
            name = repository.name,
            note = note,
            isChecked = isChecked,
            isDimmed = !isReady,
            showsCheck = !isShownOnly,
            modifier = if (isShownOnly) {
                modifier.heightIn(min = 48.dp)
            } else {
                modifier.heightIn(min = 48.dp)
                    .toggleable(isChecked, canToggle, Role.Checkbox) { onToggle() }
                    .testTag("repositories.row.${repository.name}")
            },
        )
    }
    val branch = @Composable { modifier: Modifier ->
        when {
            inUseBranch != null -> BranchText(inUseBranch, modifier)
            isReady -> RepositoryBranchButton(
                repository.name,
                base,
                onClick = onChooseBranch.takeIf { canChangeBranch && isEnabled },
                modifier = modifier,
            )
        }
    }
    PoracodeListRow(contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 12.dp, vertical = 2.dp)) {
        if (isLarge) {
            Column(Modifier.weight(1f)) {
                name(Modifier.fillMaxWidth())
                branch(Modifier.fillMaxWidth().padding(start = if (isShownOnly) 0.dp else 28.dp))
            }
        } else {
            name(Modifier.weight(1f))
            branch(Modifier.widthIn(max = 144.dp))
        }
    }
}

@Composable
private fun RepositoryName(
    name: String,
    note: String?,
    isChecked: Boolean,
    isDimmed: Boolean,
    showsCheck: Boolean,
    modifier: Modifier,
) {
    val colors = PoracodeTheme.colors
    Row(
        modifier,
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (showsCheck) {
            Icon(
                if (isChecked) PoracodeIcons.CheckCircle else PoracodeIcons.RadioButtonUnchecked,
                contentDescription = null,
                modifier = Modifier.size(18.dp),
                tint = if (isChecked && !isDimmed) colors.foreground else colors.muted,
            )
        }
        Column(Modifier.weight(1f)) {
            Text(
                name,
                style = MaterialTheme.typography.labelLarge,
                color = if (isDimmed) colors.muted else colors.foreground,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
            if (note != null) Text(note, style = PoracodeTextStyles.rowDescription, color = colors.muted)
        }
    }
}

@Composable
private fun RepositoryBranchButton(
    repositoryName: String,
    base: RepositoryBase,
    onClick: (() -> Unit)?,
    modifier: Modifier,
) {
    val label = RepositoryText.base(LocalResources.current, base)
    if (onClick == null) return BranchText(label, modifier, base.isBroken)
    val description = stringResource(R.string.repositories_branch_of_named, repositoryName, label)
    Row(
        modifier
            .heightIn(min = 48.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics(mergeDescendants = true) { contentDescription = description }
            .testTag("repositories.branch.$repositoryName"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        BranchText(label, Modifier.weight(1f, fill = false), base.isBroken)
        RepositoryRowIcon(PoracodeIcons.KeyboardArrowRight)
    }
}

@Composable
private fun BranchText(text: String, modifier: Modifier = Modifier, isProblem: Boolean = false) {
    Text(
        text,
        modifier,
        style = MaterialTheme.typography.bodySmall,
        color = if (isProblem) PoracodeTheme.colors.warning else PoracodeTheme.colors.muted,
        maxLines = if (usesLargeRepositoryText()) 2 else 1,
        overflow = TextOverflow.MiddleEllipsis.takeIf { !usesLargeRepositoryText() } ?: TextOverflow.Ellipsis,
    )
}
