package com.poracode.app.ui.projects

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.BrowseHostDirectoryResult
import com.poracode.app.model.HostDirectoryEntryType
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch

@Composable
internal fun HostDirectoryPicker(
    runtime: ProjectSessionRuntime,
    lease: ProjectHostLease,
    title: String,
    initialPath: String,
    onDismiss: () -> Unit,
    onSelect: (String) -> Unit,
) {
    val directoryState by runtime.directory.state.collectAsStateWithLifecycle()
    val navigation = directoryState.sessions[lease.key]
    val listing = navigation?.listing
    val scope = rememberCoroutineScope()
    fun browse(path: String) {
        scope.launch { runtime.directory.navigate(path) }
    }
    LaunchedEffect(lease.key, initialPath) { runtime.directory.navigate(initialPath) }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            shape = MaterialTheme.shapes.extraLarge,
            color = PoracodeTheme.colors.surface,
            tonalElevation = 0.dp,
            modifier = Modifier
                .fillMaxWidth(0.94f)
                .widthIn(max = 640.dp)
                .heightIn(max = 720.dp),
        ) {
            Column(
                Modifier.padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    title,
                    style = MaterialTheme.typography.headlineSmall,
                    color = PoracodeTheme.colors.foreground,
                )
                DirectoryToolbar(listing, navigation?.loading == true, ::browse)
                ProjectFailureText(navigation?.failure)
                when {
                    navigation?.loading == true -> {
                        Column(
                            Modifier.fillMaxWidth().weight(1f, fill = false).heightIn(min = 140.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.Center,
                        ) {
                            CircularProgressIndicator()
                            Text(
                                stringResource(R.string.projects_loading_folders),
                                modifier = Modifier.padding(top = 12.dp),
                                color = PoracodeTheme.colors.muted,
                            )
                        }
                    }
                    listing == null -> {
                        Column(
                            Modifier.fillMaxWidth().weight(1f, fill = false).heightIn(min = 140.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.Center,
                        ) {
                            Text(stringResource(R.string.projects_folder_unavailable))
                            TextButton(onClick = { browse(navigation?.requestedPath ?: initialPath) }) {
                                Text(stringResource(R.string.retry))
                            }
                        }
                    }
                    else -> DirectoryEntries(
                        listing = listing,
                        browse = ::browse,
                        modifier = Modifier.fillMaxWidth().weight(1f, fill = false),
                    )
                }
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.End,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(onClick = onDismiss) {
                        Text(stringResource(R.string.projects_cancel))
                    }
                    Spacer(Modifier.size(8.dp))
                    PoracodeActionButton(
                        label = stringResource(R.string.projects_use_folder),
                        variant = PoracodeButtonVariant.PrimaryNeutral,
                        enabled = listing != null &&
                            !listing.isDrivePseudoRoot &&
                            navigation?.loading != true,
                        onClick = { listing?.path?.let(onSelect) },
                    )
                }
            }
        }
    }
}

@Composable
private fun DirectoryToolbar(
    listing: BrowseHostDirectoryResult?,
    loading: Boolean,
    browse: (String) -> Unit,
) {
    val colors = PoracodeTheme.colors
    PoracodeCard(
        contentPadding = androidx.compose.foundation.layout.PaddingValues(4.dp),
        verticalSpacing = 0.dp,
    ) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            PoracodeIconButton(
                icon = PoracodeIcons.ArrowUpward,
                contentDescription = stringResource(R.string.projects_up_folder),
                enabled = !loading && listing?.parentPath != null,
                onClick = { listing?.parentPath?.let(browse) },
            )
            PoracodeIconButton(
                icon = PoracodeIcons.Home,
                contentDescription = stringResource(R.string.projects_home_folder),
                enabled = !loading && listing != null,
                onClick = { listing?.homePath?.let(browse) },
            )
            PoracodeIconButton(
                icon = PoracodeIcons.Storage,
                contentDescription = stringResource(R.string.projects_drives),
                enabled = !loading,
                onClick = { browse(BrowseHostDirectoryResult.DRIVE_PSEUDO_ROOT) },
            )
            Text(
                if (listing?.isDrivePseudoRoot == true) {
                    stringResource(R.string.projects_drives)
                } else {
                    listing?.path ?: stringResource(R.string.projects_loading_path)
                },
                modifier = Modifier.weight(1f).padding(horizontal = 8.dp),
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.bodySmall,
                color = colors.foreground,
            )
        }
    }
}

@Composable
private fun DirectoryEntries(
    listing: BrowseHostDirectoryResult,
    browse: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    LazyColumn(
        modifier = modifier.heightIn(max = 420.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        if (listing.entries.isEmpty()) {
            item {
                Text(
                    stringResource(R.string.projects_folder_empty),
                    Modifier.padding(16.dp),
                    color = colors.muted,
                )
            }
        }
        items(listing.entries, key = { it.path }) { entry ->
            val directory = entry.type == HostDirectoryEntryType.DIRECTORY
            PoracodeListRow(
                onClick = if (directory) ({ browse(entry.path) }) else null,
                enabled = directory,
            ) {
                Icon(
                    if (directory) PoracodeIcons.Folder else PoracodeIcons.Description,
                    contentDescription = null,
                    modifier = Modifier.size(16.dp),
                    tint = if (directory) colors.foreground else colors.muted,
                )
                Text(
                    entry.name,
                    Modifier.weight(1f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    color = colors.foreground,
                )
                if (directory) {
                    Icon(
                        PoracodeIcons.KeyboardArrowRight,
                        contentDescription = null,
                        modifier = Modifier.size(16.dp),
                        tint = colors.muted,
                    )
                }
            }
        }
        if (listing.truncated) {
            item {
                Text(
                    stringResource(R.string.projects_folder_truncated),
                    modifier = Modifier.padding(12.dp),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                )
            }
        }
    }
}
