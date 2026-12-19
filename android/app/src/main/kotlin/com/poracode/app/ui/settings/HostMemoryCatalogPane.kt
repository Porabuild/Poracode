package com.poracode.app.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.transport.RemoteApiClient
import com.poracode.app.transport.settings.HostParityClients
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeInlineSearchField
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

internal data class HostMemoryEntry(
    val id: String,
    val content: String,
    val title: String? = null,
)

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun HostMemoryCatalogPane(
    api: RemoteApiClient? = null,
    projectId: String? = null,
    modifier: Modifier = Modifier,
) {
    val provider = LocalHostApiClientProvider.current
    val scope = rememberCoroutineScope()
    val colors = PoracodeTheme.colors
    var resolvedApi by remember(api) { mutableStateOf(api) }
    var loading by remember { mutableStateOf(false) }
    var syncing by remember { mutableStateOf(false) }
    var dreaming by remember { mutableStateOf(false) }
    var loadError by remember { mutableStateOf(false) }
    var syncError by remember { mutableStateOf(false) }
    var query by rememberSaveable { mutableStateOf("") }
    var entries by remember { mutableStateOf<List<HostMemoryEntry>>(emptyList()) }
    var editingEntry by remember { mutableStateOf<HostMemoryEntry?>(null) }
    var pendingDelete by remember { mutableStateOf<HostMemoryEntry?>(null) }

    fun load() {
        scope.launch {
            val client = resolvedApi ?: provider?.invoke()?.also { resolvedApi = it }
            if (client == null) {
                loadError = true
                return@launch
            }
            loading = true
            loadError = false
            val res = runCatching { HostParityClients.fetchMemoryCatalog(projectId, client) }.getOrNull()
            if (res == null) {
                loadError = true
            } else {
                val arr = (res["entries"] as? JsonArray) ?: (res["memories"] as? JsonArray)
                entries = arr.orEmpty().mapNotNull { el ->
                    val obj = el as? JsonObject ?: return@mapNotNull null
                    val id = (obj["id"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
                    val title = (obj["title"] as? JsonPrimitive)?.contentOrNull?.takeIf(String::isNotBlank)
                    val text = (obj["summary"] as? JsonPrimitive)?.contentOrNull
                        ?: (obj["content"] as? JsonPrimitive)?.contentOrNull
                        ?: title
                        ?: id
                    HostMemoryEntry(id, text, title)
                }
            }
            loading = false
        }
    }

    LaunchedEffect(api, provider, projectId) { load() }

    val normalizedQuery = query.trim().lowercase()
    val visibleEntries = remember(entries, normalizedQuery) {
        if (normalizedQuery.isEmpty()) entries
        else entries.filter { entry ->
            entry.content.lowercase().contains(normalizedQuery) ||
                entry.title.orEmpty().lowercase().contains(normalizedQuery)
        }
    }

    LazyColumn(
        modifier = modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item(key = "search") {
            PoracodeInlineSearchField(
                value = query,
                onValueChange = { query = it },
                placeholder = stringResource(R.string.settings_memory_search_placeholder),
                modifier = Modifier.fillMaxWidth(),
            )
        }
        item(key = "actions") {
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                PoracodeActionButton(
                    label = stringResource(
                        if (syncing) R.string.settings_memory_syncing
                        else R.string.settings_memory_sync_now,
                    ),
                    icon = PoracodeIcons.Sync,
                    variant = PoracodeButtonVariant.Tonal,
                    enabled = !syncing && !dreaming && resolvedApi != null,
                    onClick = {
                        val c = resolvedApi ?: return@PoracodeActionButton
                        syncing = true
                        syncError = false
                        scope.launch {
                            val ok = runCatching { HostParityClients.runMemorySync(api = c) }.isSuccess
                            syncing = false
                            if (!ok) syncError = true else load()
                        }
                    },
                )
                PoracodeActionButton(
                    label = stringResource(
                        if (dreaming) R.string.settings_memory_dreaming
                        else R.string.settings_memory_dream_now,
                    ),
                    icon = PoracodeIcons.AutoAwesome,
                    variant = PoracodeButtonVariant.Outlined,
                    enabled = !syncing && !dreaming && resolvedApi != null,
                    onClick = {
                        val c = resolvedApi ?: return@PoracodeActionButton
                        dreaming = true
                        syncError = false
                        scope.launch {
                            val ok = runCatching {
                                HostParityClients.callProcedure(
                                    procedure = "runMemoryDream",
                                    payload = buildJsonObject { projectId?.let { put("projectId", it) } },
                                    api = c,
                                )
                            }.isSuccess
                            dreaming = false
                            if (!ok) syncError = true else load()
                        }
                    },
                )
            }
        }
        if (loadError) {
            item(key = "load-error") {
                PoracodeStatusBanner(
                    message = stringResource(R.string.settings_memory_catalog_load_failed),
                    tone = PoracodeBannerTone.Danger,
                    actionLabel = stringResource(R.string.settings_retry),
                    onAction = ::load,
                )
            }
        }
        if (syncError) {
            item(key = "sync-error") {
                PoracodeStatusBanner(
                    message = stringResource(R.string.settings_memory_sync_failed),
                    tone = PoracodeBannerTone.Danger,
                    onDismiss = { syncError = false },
                    dismissContentDescription = stringResource(R.string.settings_dismiss),
                )
            }
        }
        if (loading) {
            item(key = "loading") { CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp) }
        }
        if (visibleEntries.isEmpty() && !loading && !loadError) {
            item(key = "empty") {
                Text(
                    stringResource(R.string.settings_memory_catalog_empty),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                )
            }
        }
        items(visibleEntries, key = { it.id }) { entry ->
            PoracodeCard {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.Top,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        entry.title?.let { title ->
                            Text(title, style = MaterialTheme.typography.titleSmall, color = colors.foreground)
                        }
                        Text(entry.content, style = MaterialTheme.typography.bodySmall, color = colors.foreground)
                    }
                    PoracodeIconButton(
                        icon = PoracodeIcons.Edit,
                        contentDescription = stringResource(R.string.settings_memory_edit_title),
                        onClick = { editingEntry = entry },
                        iconSize = 18.dp,
                    )
                    PoracodeIconButton(
                        icon = PoracodeIcons.Delete,
                        contentDescription = stringResource(R.string.settings_memory_delete_title),
                        tint = colors.danger,
                        onClick = { pendingDelete = entry },
                        iconSize = 18.dp,
                    )
                }
            }
        }
    }

    editingEntry?.let { target ->
        var text by remember(target.id) { mutableStateOf(target.content) }
        PoracodeSheet(
            onDismissRequest = { editingEntry = null },
            title = stringResource(R.string.settings_memory_edit_title),
        ) {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                PoracodeTextField(
                    value = text,
                    onValueChange = { text = it },
                    modifier = Modifier.fillMaxWidth(),
                )
                PoracodeActionButton(
                    label = stringResource(R.string.workspace_save),
                    variant = PoracodeButtonVariant.PrimaryNeutral,
                    enabled = text.isNotBlank() && resolvedApi != null,
                    onClick = {
                        val c = resolvedApi ?: return@PoracodeActionButton
                        editingEntry = null
                        val updated = text.trim()
                        entries = entries.map { if (it.id == target.id) it.copy(content = updated) else it }
                        scope.launch {
                            val ok = runCatching {
                                HostParityClients.callProcedure(
                                    procedure = "updateMemoryEntry",
                                    payload = buildJsonObject {
                                        put("id", target.id)
                                        put("content", updated)
                                        projectId?.let { put("projectId", it) }
                                    },
                                    api = c,
                                )
                            }.isSuccess
                            if (!ok) {
                                syncError = true
                                load()
                            }
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }

    pendingDelete?.let { target ->
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            title = { Text(stringResource(R.string.settings_memory_delete_title)) },
            text = { Text(stringResource(R.string.settings_memory_delete_message)) },
            confirmButton = {
                PoracodeActionButton(
                    label = stringResource(R.string.settings_threads_remove_delete),
                    variant = PoracodeButtonVariant.DangerOutlined,
                    onClick = {
                        pendingDelete = null
                        val c = resolvedApi ?: return@PoracodeActionButton
                        entries = entries.filterNot { it.id == target.id }
                        scope.launch {
                            val ok = runCatching {
                                HostParityClients.callProcedure(
                                    procedure = "deleteMemoryEntry",
                                    payload = buildJsonObject {
                                        put("id", target.id)
                                        projectId?.let { put("projectId", it) }
                                    },
                                    api = c,
                                )
                            }.isSuccess
                            if (!ok) {
                                syncError = true
                                load()
                            }
                        }
                    },
                )
            },
            dismissButton = {
                TextButton(onClick = { pendingDelete = null }) {
                    Text(stringResource(R.string.cancel_pair_button))
                }
            },
        )
    }
}
