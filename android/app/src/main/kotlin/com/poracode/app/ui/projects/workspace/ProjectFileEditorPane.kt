package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ProjectFileReadResult
import com.poracode.app.model.ProjectLocation
import com.poracode.app.session.projects.ProjectOperationFailure
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.LoadingStateView
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.richchat.RichMarkdownView
import com.poracode.app.ui.theme.PoracodeIcons
import kotlinx.coroutines.flow.first
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun ProjectFileEditorPane(
    file: ProjectFileReadResult?,
    draft: String,
    dirty: Boolean,
    loading: Boolean,
    saving: Boolean,
    canWrite: Boolean,
    canSave: Boolean,
    canReload: Boolean,
    failure: ProjectOperationFailure?,
    saveFailed: Boolean,
    onDraftChange: (String) -> Unit,
    onSave: () -> Unit,
    onReload: () -> Unit,
    onDiscard: () -> Unit,
    modifier: Modifier = Modifier,
    location: ProjectLocation? = null,
    selectedLine: Int? = null,
    bottomClearance: Dp = WorkspaceBottomBarClearance,
) {
    if (loading) {
        LoadingStateView(stringResource(R.string.workspace_loading_file), modifier)
        return
    }
    when (file.presentation()) {
        ProjectFilePresentation.Empty -> EmptyStateView(
            stringResource(R.string.workspace_select_file_title),
            stringResource(R.string.workspace_select_file_message),
            modifier,
        )
        ProjectFilePresentation.Binary -> {
            val binaryFile = requireNotNull(file)
            if (isImagePath(binaryFile.path)) {
                ImageFilePreviewPane(
                    file = binaryFile,
                    location = location,
                    bottomClearance = bottomClearance,
                    modifier = modifier,
                )
            } else {
                FileUnavailableState(
                    R.string.workspace_binary_title,
                    R.string.workspace_binary_message,
                    modifier,
                )
            }
        }
        ProjectFilePresentation.TooLarge -> FileUnavailableState(
            R.string.workspace_too_large_title,
            R.string.workspace_too_large_message,
            modifier,
        )
        ProjectFilePresentation.Unsupported -> FileUnavailableState(
            R.string.workspace_unsupported_title,
            R.string.workspace_unsupported_message,
            modifier,
        )
        ProjectFilePresentation.Text -> TextFileEditor(
            file = requireNotNull(file),
            draft = draft,
            dirty = dirty,
            saving = saving,
            canWrite = canWrite,
            canSave = canSave,
            canReload = canReload,
            failure = failure,
            saveFailed = saveFailed,
            onDraftChange = onDraftChange,
            onSave = onSave,
            onReload = onReload,
            onDiscard = onDiscard,
            selectedLine = selectedLine,
            bottomClearance = bottomClearance,
            modifier = modifier,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TextFileEditor(
    file: ProjectFileReadResult,
    draft: String,
    dirty: Boolean,
    saving: Boolean,
    canWrite: Boolean,
    canSave: Boolean,
    canReload: Boolean,
    failure: ProjectOperationFailure?,
    saveFailed: Boolean,
    onDraftChange: (String) -> Unit,
    onSave: () -> Unit,
    onReload: () -> Unit,
    onDiscard: () -> Unit,
    selectedLine: Int?,
    bottomClearance: Dp,
    modifier: Modifier,
) {
    val colors = PoracodeTheme.colors
    val canPreviewMarkdown = isMarkdownPath(file.path)
    var previewing by rememberSaveable(file.path) { mutableStateOf(false) }
    var finding by rememberSaveable(file.path) { mutableStateOf(false) }
    var findQuery by rememberSaveable(file.path) { mutableStateOf("") }
    var replaceText by rememberSaveable(file.path) { mutableStateOf("") }
    val conflictHunks = remember(draft) { MergeConflictResolver.findHunks(draft) }
    Column(modifier.fillMaxSize().imePadding()) {
        Column(
            Modifier
                .fillMaxWidth()
                .padding(start = 12.dp, end = 8.dp, top = 6.dp, bottom = 4.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    file.path,
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.titleSmall,
                    color = colors.foreground,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    when {
                        saving -> stringResource(R.string.workspace_saving)
                        dirty -> stringResource(R.string.workspace_unsaved)
                        else -> stringResource(R.string.workspace_saved)
                    },
                    style = MaterialTheme.typography.labelSmall,
                    color = if (dirty) colors.warning else colors.muted,
                )
            }
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(2.dp, Alignment.End),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                PoracodeIconButton(
                    icon = PoracodeIcons.Search,
                    contentDescription = stringResource(R.string.workspace_find_and_replace),
                    tint = if (finding) colors.foreground else colors.muted,
                    iconSize = 16.dp,
                    onClick = { finding = !finding },
                )
                if (canPreviewMarkdown) {
                    PoracodeIconButton(
                        icon = if (previewing) PoracodeIcons.VisibilityOff else PoracodeIcons.Visibility,
                        contentDescription = stringResource(
                            if (previewing) R.string.workspace_markdown_edit
                            else R.string.workspace_markdown_preview,
                        ),
                        tint = if (previewing) colors.foreground else colors.muted,
                        iconSize = 16.dp,
                        onClick = { previewing = !previewing },
                    )
                }
                if (dirty) {
                    PoracodeIconButton(
                        icon = PoracodeIcons.Undo,
                        contentDescription = stringResource(R.string.workspace_discard),
                        enabled = canWrite && !saving,
                        tint = colors.muted,
                        iconSize = 16.dp,
                        onClick = onDiscard,
                    )
                }
                PoracodeIconButton(
                    icon = PoracodeIcons.Refresh,
                    contentDescription = stringResource(R.string.workspace_reload),
                    enabled = canReload && !saving,
                    tint = colors.muted,
                    iconSize = 16.dp,
                    onClick = onReload,
                )
                PoracodeActionButton(
                    label = stringResource(R.string.workspace_save),
                    icon = PoracodeIcons.Save,
                    variant = PoracodeButtonVariant.PrimaryNeutral,
                    enabled = canSave,
                    onClick = onSave,
                    modifier = Modifier.padding(start = 4.dp),
                )
            }
        }
        HorizontalDivider(color = colors.hairlineSoft)
        if (finding) {
            val matchCount by androidx.compose.runtime.produceState(0, draft, findQuery) {
                value = if (findQuery.isEmpty()) {
                    0
                } else {
                    kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Default) {
                        var count = 0
                        var idx = 0
                        while (idx <= draft.length - findQuery.length) {
                            val hit = draft.indexOf(findQuery, idx, ignoreCase = true)
                            if (hit < 0) break
                            count++
                            idx = hit + findQuery.length
                        }
                        count
                    }
                }
            }
            EditorFindReplaceBar(
                query = findQuery,
                replacement = replaceText,
                matchCount = matchCount,
                onQueryChange = { findQuery = it },
                onReplacementChange = { replaceText = it },
                onReplaceAll = {
                    if (findQuery.isNotEmpty() && canWrite) {
                        onDraftChange(draft.replace(findQuery, replaceText, ignoreCase = true))
                    }
                },
                onClose = { finding = false },
            )
            HorizontalDivider(color = colors.hairline)
        }
        if (conflictHunks.isNotEmpty() && canWrite) {
            val first = conflictHunks.first()
            FlowRow(
                Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    stringResource(R.string.workspace_conflicts_count, conflictHunks.size),
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.warning,
                    modifier = Modifier.align(Alignment.CenterVertically),
                )
                PoracodeActionButton(
                    label = stringResource(R.string.workspace_conflict_current),
                    variant = PoracodeButtonVariant.Tonal,
                    onClick = {
                        onDraftChange(MergeConflictResolver.resolve(draft, first, MergeConflictChoice.Current))
                    },
                )
                PoracodeActionButton(
                    label = stringResource(R.string.workspace_conflict_incoming),
                    variant = PoracodeButtonVariant.Tonal,
                    onClick = {
                        onDraftChange(MergeConflictResolver.resolve(draft, first, MergeConflictChoice.Incoming))
                    },
                )
                PoracodeActionButton(
                    label = stringResource(R.string.workspace_conflict_both),
                    variant = PoracodeButtonVariant.Outlined,
                    onClick = {
                        onDraftChange(MergeConflictResolver.resolve(draft, first, MergeConflictChoice.Both))
                    },
                )
            }
            HorizontalDivider(color = colors.hairline)
        }
        if (!canWrite) {
            PoracodeStatusBanner(
                message = stringResource(R.string.workspace_write_denied),
                tone = PoracodeBannerTone.Info,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
            )
        }
        ProjectWorkspaceFailureCard(
            failure = failure,
            saving = saveFailed,
            modifier = Modifier.padding(vertical = 4.dp),
        )
        if (canPreviewMarkdown && previewing) {
            RichMarkdownView(
                source = draft,
                modifier = Modifier
                    .fillMaxSize()
                    .verticalScroll(rememberScrollState())
                    .padding(
                        start = 12.dp,
                        end = 12.dp,
                        top = 12.dp,
                        bottom = 12.dp + bottomClearance,
                    ),
            )
        } else {
            val lineRange = remember(draft, selectedLine) { lineCharacterRange(draft, selectedLine) }
            val scrollState = rememberScrollState()
            val latestDraft = androidx.compose.runtime.rememberUpdatedState(draft)
            androidx.compose.runtime.LaunchedEffect(file.path, selectedLine) {
                if (selectedLine != null && selectedLine > 1) {
                    val maxVal = kotlinx.coroutines.withTimeoutOrNull(300L) {
                        androidx.compose.runtime.snapshotFlow { scrollState.maxValue }
                            .first { it > 0 }
                    } ?: scrollState.maxValue
                    if (maxVal > 0) {
                        val totalLines = latestDraft.value.count { it == '\n' }.coerceAtLeast(1)
                        val fraction = ((selectedLine - 1).toFloat() / totalLines.toFloat()).coerceIn(0f, 1f)
                        scrollState.scrollTo((maxVal * fraction).toInt())
                    }
                }
            }
            if (selectedLine != null && lineRange != null) {
                Text(
                    stringResource(R.string.workspace_line_indicator, selectedLine),
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.muted,
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                )
            }
            PoracodeTextField(
                value = draft,
                onValueChange = onDraftChange,
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(scrollState)
                    .padding(
                        start = 12.dp,
                        end = 12.dp,
                        top = 12.dp,
                        bottom = 12.dp + bottomClearance,
                    ),
                enabled = canWrite && !saving,
                label = { Text(stringResource(R.string.workspace_editor_label)) },
                textStyle = TextStyle(
                    fontFamily = com.poracode.app.ui.theme.LocalTerminalFontFamily.current,
                    color = colors.foreground,
                ),
            )
        }
    }
}

internal fun lineCharacterRange(text: String, oneBasedLine: Int?): IntRange? {
    if (oneBasedLine == null || oneBasedLine < 1) return null
    var line = 1
    var index = 0
    while (line < oneBasedLine && index < text.length) {
        if (text[index] == '\n') line += 1
        index += 1
    }
    if (line != oneBasedLine) return null
    val end = text.indexOf('\n', index).let { if (it < 0) text.length else it }
    return index..end
}

@Composable
private fun FileUnavailableState(
    title: Int,
    message: Int,
    modifier: Modifier,
) {
    EmptyStateView(stringResource(title), stringResource(message), modifier)
}
