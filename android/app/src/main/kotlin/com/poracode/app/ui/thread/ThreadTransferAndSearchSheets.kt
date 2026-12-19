package com.poracode.app.ui.thread

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.session.HostPresentation
import com.poracode.app.transport.RemoteApiClient
import com.poracode.app.transport.RemoteConversationSearchEntry
import com.poracode.app.transport.searchConversations
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeChoiceOption
import com.poracode.app.ui.components.PoracodeChoiceSection
import com.poracode.app.ui.components.PoracodeInlineSearchField
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

data class ThreadTransferHostOption(
    val hostId: String,
    val label: String,
    val projects: List<Pair<String, String>>,
)

@Composable
internal fun ThreadTransferSheet(
    threadTitle: String,
    destinations: List<ThreadTransferHostOption>,
    onTransfer: suspend (hostId: String, projectId: String) -> Result<Unit>,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val fallbackError = stringResource(R.string.thread_transfer_failed)
    var selectedHostId by rememberSaveable(destinations.map { it.hostId }) {
        mutableStateOf(destinations.firstOrNull()?.hostId.orEmpty())
    }
    val selectedHost = destinations.firstOrNull { it.hostId == selectedHostId } ?: destinations.firstOrNull()
    var selectedProjectId by rememberSaveable(selectedHost?.hostId) {
        mutableStateOf(selectedHost?.projects?.firstOrNull()?.first.orEmpty())
    }
    var busy by remember { mutableStateOf(false) }
    var error by rememberSaveable { mutableStateOf<String?>(null) }

    PoracodeSheet(
        onDismissRequest = { if (!busy) onDismiss() },
        title = stringResource(R.string.thread_transfer_title, threadTitle),
    ) {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (destinations.isNotEmpty()) {
                PoracodeChoiceSection(
                    label = stringResource(R.string.thread_transfer_target_host),
                    options = destinations.map { PoracodeChoiceOption(it.hostId, it.label) },
                    selectedId = selectedHostId,
                    onSelect = { selectedHostId = it },
                )
            }
            selectedHost?.takeIf { it.projects.isNotEmpty() }?.let { host ->
                PoracodeChoiceSection(
                    label = stringResource(R.string.thread_transfer_target_project),
                    options = host.projects.map { (id, name) -> PoracodeChoiceOption(id, name) },
                    selectedId = selectedProjectId,
                    onSelect = { selectedProjectId = it },
                )
            }
            error?.let { msg ->
                PoracodeStatusBanner(
                    message = msg,
                    tone = PoracodeBannerTone.Danger,
                )
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                PoracodeActionButton(
                    label = stringResource(R.string.thread_transfer_cancel),
                    onClick = onDismiss,
                    variant = PoracodeButtonVariant.Outlined,
                    enabled = !busy,
                )
                PoracodeActionButton(
                    label = stringResource(R.string.thread_transfer_action),
                    onClick = {
                        val hostId = selectedHost?.hostId ?: return@PoracodeActionButton
                        val projId = selectedProjectId.ifBlank { selectedHost.projects.firstOrNull()?.first.orEmpty() }
                        if (projId.isBlank()) return@PoracodeActionButton
                        busy = true
                        error = null
                        scope.launch {
                            onTransfer(hostId, projId)
                                .onSuccess { onDismiss() }
                                .onFailure {
                                    error = it.message?.takeIf(String::isNotBlank) ?: fallbackError
                                    busy = false
                                }
                        }
                    },
                    variant = PoracodeButtonVariant.PrimaryNeutral,
                    enabled = !busy && selectedHost != null && selectedProjectId.isNotBlank(),
                )
            }
        }
    }
}

data class ConversationSearchHitUi(
    val threadId: String,
    val snippet: String,
    val matchCount: Int,
)

/**
 * Host-scoped remote full-text saved-message search sheet backed by
 * `RemoteApiClient.searchConversations`.
 */
@Composable
internal fun ConversationFullTextSearchSheet(
    apiClient: RemoteApiClient?,
    connectionId: ClientConnectionId? = null,
    initialQuery: String = "",
    onOpenThread: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    var query by rememberSaveable(connectionId?.value) { mutableStateOf(initialQuery) }
    var loading by remember { mutableStateOf(false) }
    var indexing by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var hits by remember { mutableStateOf<List<RemoteConversationSearchEntry>>(emptyList()) }

    LaunchedEffect(query, apiClient) {
        val trimmed = query.trim()
        if (apiClient == null || trimmed.length < 2) {
            hits = emptyList()
            indexing = false
            failed = false
            loading = false
            return@LaunchedEffect
        }
        loading = true
        failed = false
        delay(250L)
        try {
            val page = apiClient.searchConversations(trimmed)
            hits = page.entries
            indexing = page.indexing
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Throwable) {
            hits = emptyList()
            indexing = false
            failed = true
        }
        loading = false
    }

    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.conversation_search_title),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .heightIn(max = 500.dp)
                .imePadding(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            PoracodeInlineSearchField(
                value = query,
                onValueChange = { query = it },
                placeholder = stringResource(R.string.conversation_search_placeholder),
                modifier = Modifier.fillMaxWidth(),
            )
            if (indexing) {
                Text(
                    stringResource(R.string.conversation_search_indexing),
                    style = PoracodeTextStyles.rowDescription,
                    color = colors.muted,
                )
            }
            when {
                loading -> Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.Center,
                ) {
                    CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
                }
                failed -> PoracodeStatusBanner(
                    message = stringResource(R.string.conversation_search_failed),
                    tone = PoracodeBannerTone.Danger,
                )
                query.trim().length >= 2 && hits.isEmpty() -> Text(
                    stringResource(R.string.conversation_search_empty),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                )
                else -> LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    itemsIndexed(
                        items = hits,
                        key = { index, hit -> "${hit.threadId}:${hit.itemId}:$index" },
                    ) { _, hit ->
                        val targetId = HostPresentation.presentedId(connectionId, hit.threadId) ?: hit.threadId
                        PoracodeCard(
                            modifier = Modifier.clickable(role = Role.Button) {
                                onDismiss()
                                onOpenThread(targetId)
                            },
                        ) {
                            Text(
                                hit.title.ifBlank { hit.projectName },
                                style = PoracodeTextStyles.rowTitle,
                                color = colors.foreground,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                hit.excerpt,
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.muted,
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
        }
    }
}
