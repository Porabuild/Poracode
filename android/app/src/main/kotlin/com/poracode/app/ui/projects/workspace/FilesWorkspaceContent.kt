package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.HorizontalDivider
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import com.poracode.app.R
import com.poracode.app.model.ProjectLocation
import com.poracode.app.session.projects.ProjectEntryMutation
import com.poracode.app.session.projects.ProjectWorkspaceEntry
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodePaneHeader
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun FilesWorkspaceBrowser(
    entry: ProjectWorkspaceEntry,
    rootPath: String,
    searchText: String,
    showingSearch: Boolean,
    actions: ProjectWorkspaceActions,
    access: ProjectWorkspaceAccess,
    bottomClearance: Dp,
    onSearchTextChange: (String) -> Unit,
    onSearch: () -> Unit,
    onClearSearch: () -> Unit,
    onDirectory: (String) -> Unit,
    onFile: (String) -> Unit,
    onMutation: (ProjectEntryMutation) -> Unit,
    modifier: Modifier = Modifier,
) {
    ProjectFileBrowserPane(
        entry = entry,
        rootPath = rootPath,
        searchText = searchText,
        showingSearch = showingSearch,
        canBrowse = actions.canBrowse,
        canSearch = actions.canSearch,
        canOpenFile = actions.canOpenFile,
        canMutate = access.canWrite && !entry.savingFile && !entry.mutationUncertain,
        mutating = entry.mutatingEntry,
        onSearchTextChange = onSearchTextChange,
        onSearch = onSearch,
        onClearSearch = onClearSearch,
        onOpenDirectory = onDirectory,
        onOpenFile = onFile,
        onMutation = onMutation,
        bottomClearance = bottomClearance,
        modifier = modifier,
    )
}

@Composable
internal fun FilesWorkspaceEditor(
    entry: ProjectWorkspaceEntry,
    location: ProjectLocation,
    openPaths: List<String>,
    dirtyPaths: Set<String>,
    draft: String,
    dirty: Boolean,
    saveFailed: Boolean,
    actions: ProjectWorkspaceActions,
    access: ProjectWorkspaceAccess,
    bottomClearance: Dp,
    showBackHeader: Boolean,
    onSelectTab: (String) -> Unit,
    onCloseTab: (String) -> Unit,
    onCloseFile: () -> Unit,
    onDraftChange: (String) -> Unit,
    onSave: () -> Unit,
    onReload: () -> Unit,
    onDiscard: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(modifier.fillMaxSize()) {
        if (showBackHeader) {
            PoracodePaneHeader(
                title = entry.openFile?.path?.substringAfterLast('/').orEmpty(),
                leading = {
                    PoracodeIconButton(
                        icon = PoracodeIcons.ArrowBack,
                        contentDescription = stringResource(R.string.back),
                        onClick = onCloseFile,
                    )
                },
            )
        }
        if (openPaths.isNotEmpty()) {
            EditorMultiTabStrip(
                openPaths = openPaths,
                activePath = entry.openFile?.path,
                dirtyPaths = dirtyPaths,
                onSelect = onSelectTab,
                onClose = onCloseTab,
            )
            HorizontalDivider(color = PoracodeTheme.colors.hairlineSoft)
        }
        ProjectFileEditorPane(
            file = entry.openFile,
            draft = draft,
            dirty = dirty,
            loading = entry.loadingFile,
            saving = entry.savingFile,
            canWrite = access.canWrite,
            canSave = actions.canSaveFile,
            canReload = actions.canOpenFile,
            failure = entry.failure,
            saveFailed = saveFailed,
            onDraftChange = onDraftChange,
            onSave = onSave,
            onReload = onReload,
            onDiscard = onDiscard,
            location = location,
            bottomClearance = bottomClearance,
            modifier = Modifier.weight(1f).fillMaxWidth(),
        )
    }
}
