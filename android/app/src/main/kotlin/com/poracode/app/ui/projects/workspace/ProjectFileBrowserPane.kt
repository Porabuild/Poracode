package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ProjectFileEntry
import com.poracode.app.model.ProjectFileEntryType
import com.poracode.app.session.projects.ProjectEntryMutation
import com.poracode.app.session.projects.ProjectWorkspaceEntry
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.delay

private const val SEARCH_DEBOUNCE_MS = 250L

@Composable
internal fun ProjectFileBrowserPane(
    entry: ProjectWorkspaceEntry,
    rootPath: String,
    searchText: String,
    showingSearch: Boolean,
    canBrowse: Boolean,
    canSearch: Boolean,
    canOpenFile: Boolean,
    canMutate: Boolean,
    mutating: Boolean,
    onSearchTextChange: (String) -> Unit,
    onSearch: () -> Unit,
    onClearSearch: () -> Unit,
    onOpenDirectory: (String) -> Unit,
    onOpenFile: (String) -> Unit,
    onMutation: (ProjectEntryMutation) -> Unit,
    bottomClearance: Dp = WorkspaceBottomBarClearance,
    modifier: Modifier = Modifier,
) {
    val focusManager = LocalFocusManager.current
    val colors = PoracodeTheme.colors
    var actionTarget by remember { mutableStateOf<ProjectFileEntry?>(null) }
    val submitSearch = {
        focusManager.clearFocus()
        onSearch()
    }
    LaunchedEffect(searchText) {
        if (searchText.isBlank()) {
            if (showingSearch) onClearSearch()
        } else if (canSearch) {
            delay(SEARCH_DEBOUNCE_MS)
            onSearch()
        }
    }
    Column(modifier.fillMaxSize()) {
        PoracodeTextField(
            value = searchText,
            onValueChange = onSearchTextChange,
            modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
            enabled = canSearch,
            singleLine = true,
            placeholder = { Text(stringResource(R.string.workspace_search_files)) },
            leadingIcon = { Icon(PoracodeIcons.Search, contentDescription = null) },
            trailingIcon = if (showingSearch || searchText.isNotEmpty()) {
                {
                    PoracodeIconButton(
                        icon = PoracodeIcons.Clear,
                        contentDescription = stringResource(R.string.workspace_clear_search),
                        onClick = onClearSearch,
                    )
                }
            } else {
                null
            },
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            keyboardActions = KeyboardActions(onSearch = { submitSearch() }),
        )
        if (!showingSearch) {
            DirectoryBreadcrumb(
                entry.tree?.directoryPath.orEmpty(),
                enabled = canBrowse,
                onUp = onOpenDirectory,
                actions = {
                    ProjectDirectoryActions(
                        entry.tree?.directoryPath.orEmpty(),
                        canMutate && !mutating,
                        onMutation,
                    )
                },
            )
        } else {
            val result = entry.searchResult
            Text(
                stringResource(
                    R.string.workspace_search_summary,
                    result?.entries?.size ?: 0,
                    result?.totalIndexed ?: 0,
                ),
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                style = MaterialTheme.typography.labelMedium,
                color = colors.muted,
            )
        }
        val entries = if (showingSearch) entry.searchResult?.entries else entry.tree?.entries
        if (entries.isNullOrEmpty() && !(entry.loadingTree || entry.searching)) {
            Text(
                stringResource(
                    if (showingSearch) R.string.workspace_no_search_results
                    else R.string.workspace_empty_folder,
                ),
                modifier = Modifier.padding(24.dp),
                style = MaterialTheme.typography.bodyMedium,
                color = colors.muted,
            )
        } else {
            LazyColumn(
                Modifier.fillMaxSize(),
                contentPadding = PaddingValues(
                    start = 12.dp,
                    end = 12.dp,
                    top = 4.dp,
                    bottom = bottomClearance,
                ),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                items(entries.orEmpty(), key = { "${it.type}:${it.path}" }) { file ->
                    ProjectFileRow(
                        file = file,
                        selected = entry.openFile?.path == file.path,
                        canBrowse = canBrowse,
                        canOpenFile = canOpenFile,
                        onOpenDirectory = onOpenDirectory,
                        onOpenFile = onOpenFile,
                        onLongPress = { actionTarget = file },
                    )
                }
            }
        }
    }
    actionTarget?.let { targetEntry ->
        ProjectFileRowActions(
            expanded = true,
            onDismiss = { actionTarget = null },
            entry = targetEntry,
            rootPath = rootPath,
            enabled = canMutate && !mutating,
            onMutation = onMutation,
        )
    }
}

@Composable
private fun DirectoryBreadcrumb(
    path: String,
    enabled: Boolean,
    onUp: (String) -> Unit,
    actions: @Composable () -> Unit,
) {
    val colors = PoracodeTheme.colors
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        PoracodeIconButton(
            icon = PoracodeIcons.ArrowUpward,
            contentDescription = stringResource(R.string.workspace_up_folder),
            enabled = enabled && path.isNotEmpty(),
            onClick = { onUp(projectParentPath(path)) },
        )
        Text(
            path.ifEmpty { stringResource(R.string.workspace_root_folder) },
            modifier = Modifier.weight(1f),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            style = MaterialTheme.typography.labelLarge,
            color = colors.foreground,
        )
        actions()
    }
}

@Composable
private fun ProjectFileRow(
    file: ProjectFileEntry,
    selected: Boolean,
    canBrowse: Boolean,
    canOpenFile: Boolean,
    onOpenDirectory: (String) -> Unit,
    onOpenFile: (String) -> Unit,
    onLongPress: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    val directory = file.type == ProjectFileEntryType.Directory
    val enabled = if (directory) canBrowse else canOpenFile
    val description = stringResource(
        if (directory) R.string.workspace_open_folder_description
        else R.string.workspace_open_file_description,
        file.name,
    )
    val actionsLabel = stringResource(R.string.workspace_file_actions, file.name)
    PoracodeListRow(
        onClick = { if (directory) onOpenDirectory(file.path) else onOpenFile(file.path) },
        onLongClick = onLongPress,
        onClickLabel = description,
        onLongClickLabel = actionsLabel,
        selected = selected,
        enabled = enabled,
        modifier = Modifier
            .fillMaxWidth()
            .semantics { contentDescription = description },
    ) {
        Icon(
            if (directory) PoracodeIcons.Folder else PoracodeIcons.Description,
            contentDescription = null,
            modifier = Modifier.size(16.dp),
            tint = colors.muted,
        )
        WorkspaceMetadata(file.name, file.path, Modifier.weight(1f))
        Icon(
            PoracodeIcons.KeyboardArrowRight,
            contentDescription = null,
            modifier = Modifier.size(16.dp),
            tint = colors.muted,
        )
    }
}
