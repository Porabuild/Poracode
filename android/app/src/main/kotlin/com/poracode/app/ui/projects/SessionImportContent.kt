package com.poracode.app.ui.projects

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.RemoteProject
import com.poracode.app.protocol.projects.ImportableCliSession
import com.poracode.app.protocol.projects.SessionImportFacets
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeInlineSearchField
import com.poracode.app.ui.components.PoracodeSectionLabel
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

internal data class SessionImportRowModel(
    val session: ImportableCliSession,
    val subtitle: String,
    val importedThreadId: String?,
    val canImport: Boolean,
)

/**
 * Shared search + facet filters + multi-select batch import + session list body used by both
 * [SessionImportSheet] and [SessionImportPane].
 */
@Composable
internal fun SessionImportListBody(
    query: String,
    onQueryChange: (String) -> Unit,
    loading: Boolean,
    loadError: String?,
    importError: String?,
    onDismissImportError: () -> Unit,
    onRetryLoad: () -> Unit,
    rows: List<SessionImportRowModel>,
    importingId: String?,
    onOpenThread: (String) -> Unit,
    onImport: (ImportableCliSession) -> Unit,
    showLeadingIcon: Boolean,
    modifier: Modifier = Modifier,
    facets: SessionImportFacets = SessionImportFacets(),
    selectedAgentKind: String? = null,
    onSelectAgentKind: ((String?) -> Unit)? = null,
    selectedFolder: String? = null,
    onSelectFolder: ((String?) -> Unit)? = null,
    fallbackProjects: List<RemoteProject> = emptyList(),
    fallbackProjectId: String? = null,
    onSelectFallbackProject: ((String) -> Unit)? = null,
    selectedIds: Set<String> = emptySet(),
    onToggleSelect: ((String) -> Unit)? = null,
    onSelectAll: (() -> Unit)? = null,
    onClearSelection: (() -> Unit)? = null,
    onBatchImport: (() -> Unit)? = null,
    batchImporting: Boolean = false,
    truncated: Boolean = false,
) {
    val colors = PoracodeTheme.colors
    val importableRows = rows.filter { it.importedThreadId == null && it.canImport }
    val selectedImportableCount = importableRows.count { it.session.id in selectedIds }
    val allImportableSelected = importableRows.isNotEmpty() && selectedImportableCount == importableRows.size
    val busy = importingId != null || batchImporting

    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        PoracodeInlineSearchField(
            value = query,
            onValueChange = onQueryChange,
            placeholder = stringResource(R.string.session_import_search_placeholder),
            modifier = Modifier.fillMaxWidth(),
        )
        if (onSelectAgentKind != null && facets.agentKinds.isNotEmpty()) {
            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                PoracodeTagChip(
                    text = stringResource(R.string.session_import_all_agents),
                    selected = selectedAgentKind == null,
                    onClick = { onSelectAgentKind(null) },
                )
                facets.agentKinds.forEach { kind ->
                    PoracodeTagChip(
                        text = kind,
                        selected = selectedAgentKind == kind,
                        onClick = { onSelectAgentKind(if (selectedAgentKind == kind) null else kind) },
                    )
                }
            }
        }
        if (onSelectFolder != null && facets.folders.isNotEmpty()) {
            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                PoracodeTagChip(
                    text = stringResource(R.string.session_import_all_folders),
                    selected = selectedFolder == null,
                    onClick = { onSelectFolder(null) },
                )
                facets.folders.forEach { folder ->
                    val label = folder.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\')
                        .ifEmpty { folder }
                    PoracodeTagChip(
                        text = label,
                        selected = selectedFolder == folder,
                        onClick = { onSelectFolder(if (selectedFolder == folder) null else folder) },
                    )
                }
            }
        }
        if (onSelectFallbackProject != null && fallbackProjects.size > 1) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                PoracodeSectionLabel(text = stringResource(R.string.session_import_fallback_project))
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    fallbackProjects.forEach { project ->
                        PoracodeTagChip(
                            text = project.name,
                            selected = fallbackProjectId == project.id,
                            onClick = { onSelectFallbackProject(project.id) },
                        )
                    }
                }
            }
        }
        if (truncated) {
            PoracodeStatusBanner(
                message = stringResource(R.string.session_import_truncated_notice),
                tone = PoracodeBannerTone.Info,
            )
        }
        if (importError != null) {
            PoracodeStatusBanner(
                message = importError.ifBlank { stringResource(R.string.session_import_failed) },
                tone = PoracodeBannerTone.Danger,
                onDismiss = onDismissImportError,
                dismissContentDescription = stringResource(R.string.projects_cancel),
            )
        }
        if (onToggleSelect != null && importableRows.isNotEmpty() && !loading) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(
                    onClick = { if (allImportableSelected) onClearSelection?.invoke() else onSelectAll?.invoke() },
                    enabled = !busy,
                ) {
                    Text(
                        stringResource(
                            if (allImportableSelected) R.string.session_import_deselect_all
                            else R.string.session_import_select_all,
                        ),
                    )
                }
                if (selectedImportableCount > 0 && onBatchImport != null) {
                    PoracodeActionButton(
                        label = stringResource(R.string.session_import_batch_action, selectedImportableCount),
                        icon = PoracodeIcons.Download,
                        variant = PoracodeButtonVariant.PrimaryNeutral,
                        enabled = !busy,
                        onClick = onBatchImport,
                    )
                }
            }
        }
        when {
            loading -> Row(
                modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = colors.muted)
                Text(
                    stringResource(R.string.session_import_loading),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                )
            }
            loadError != null -> PoracodeStatusBanner(
                message = loadError.ifBlank { stringResource(R.string.session_import_failed) },
                tone = PoracodeBannerTone.Danger,
                actionLabel = stringResource(R.string.retry),
                onAction = onRetryLoad,
            )
            rows.isEmpty() -> Text(
                stringResource(R.string.session_import_empty),
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
                modifier = Modifier.padding(vertical = 16.dp),
            )
            else -> LazyColumn(
                modifier = Modifier.weight(1f, fill = false),
                contentPadding = PaddingValues(bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                items(rows, key = { it.session.id }) { row ->
                    val selectable = onToggleSelect != null && row.importedThreadId == null && row.canImport
                    val checked = row.session.id in selectedIds
                    PoracodeCard {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            if (selectable) {
                                Checkbox(
                                    checked = checked,
                                    onCheckedChange = { onToggleSelect?.invoke(row.session.id) },
                                    enabled = !busy,
                                    modifier = Modifier.semantics {
                                        contentDescription = row.session.displayTitle
                                    },
                                )
                            } else if (showLeadingIcon) {
                                Icon(
                                    PoracodeIcons.Terminal,
                                    contentDescription = null,
                                    modifier = Modifier.size(16.dp),
                                    tint = colors.muted,
                                )
                            }
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(
                                    row.session.displayTitle,
                                    style = PoracodeTextStyles.rowTitle,
                                    color = colors.foreground,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    row.subtitle,
                                    style = PoracodeTextStyles.rowDescription,
                                    color = colors.muted,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            if (row.importedThreadId != null) {
                                PoracodeActionButton(
                                    label = stringResource(R.string.session_import_open),
                                    variant = PoracodeButtonVariant.Outlined,
                                    onClick = { onOpenThread(row.importedThreadId) },
                                )
                            } else if (row.canImport) {
                                PoracodeActionButton(
                                    label = stringResource(R.string.session_import_action),
                                    icon = PoracodeIcons.Download,
                                    variant = PoracodeButtonVariant.Tonal,
                                    enabled = !busy,
                                    onClick = { onImport(row.session) },
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
