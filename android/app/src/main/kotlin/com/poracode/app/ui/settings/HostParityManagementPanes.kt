package com.poracode.app.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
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
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.transport.RemoteApiClient
import com.poracode.app.transport.settings.HostParityClients
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeInlineSearchField
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull

internal val LocalHostApiClientProvider =
    staticCompositionLocalOf<(suspend () -> RemoteApiClient?)?> { null }

internal data class AcpRegistryAgentItem(
    val id: String,
    val name: String,
    val installed: Boolean,
    val version: String? = null,
    val description: String? = null,
)

@Composable
internal fun AcpRegistryManagementPane(
    api: RemoteApiClient? = null,
    modifier: Modifier = Modifier,
) {
    val provider = LocalHostApiClientProvider.current
    val scope = rememberCoroutineScope()
    val colors = PoracodeTheme.colors
    var resolvedApi by remember(api) { mutableStateOf(api) }
    var loading by remember { mutableStateOf(false) }
    var busyAgentId by remember { mutableStateOf<String?>(null) }
    var loadError by remember { mutableStateOf(false) }
    var failedActionAgent by remember { mutableStateOf<String?>(null) }
    var pendingRemove by remember { mutableStateOf<AcpRegistryAgentItem?>(null) }
    var query by rememberSaveable { mutableStateOf("") }
    var items by remember { mutableStateOf<List<AcpRegistryAgentItem>>(emptyList()) }

    fun refresh() {
        scope.launch {
            val client = resolvedApi ?: provider?.invoke()?.also { resolvedApi = it }
            if (client == null) {
                loadError = true
                return@launch
            }
            loading = true
            loadError = false
            val res = runCatching { HostParityClients.listAcpRegistry(client) }.getOrNull()
            if (res == null) {
                loadError = true
            } else {
                val rawAgents = (res["result"] as? JsonObject)?.get("agents") as? JsonArray
                items = rawAgents.orEmpty().mapNotNull { el ->
                    val obj = el as? JsonObject ?: return@mapNotNull null
                    val id = (obj["id"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
                    val name = (obj["name"] as? JsonPrimitive)?.contentOrNull ?: id
                    val installed = (obj["installed"] as? JsonPrimitive)?.booleanOrNull == true
                    val version = (obj["version"] as? JsonPrimitive)?.contentOrNull?.takeIf(String::isNotBlank)
                    val description = (obj["description"] as? JsonPrimitive)?.contentOrNull?.takeIf(String::isNotBlank)
                    AcpRegistryAgentItem(id, name, installed, version, description)
                }
            }
            loading = false
        }
    }

    LaunchedEffect(api, provider) { refresh() }

    val normalizedQuery = query.trim().lowercase()
    val filteredItems = remember(items, normalizedQuery) {
        if (normalizedQuery.isEmpty()) items
        else items.filter { agent ->
            agent.name.lowercase().contains(normalizedQuery) ||
                agent.id.lowercase().contains(normalizedQuery) ||
                agent.description.orEmpty().lowercase().contains(normalizedQuery)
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
                placeholder = stringResource(R.string.settings_acp_registry_search_placeholder),
                modifier = Modifier.fillMaxWidth(),
            )
        }
        if (loadError) {
            item(key = "load-error") {
                PoracodeStatusBanner(
                    message = stringResource(R.string.settings_acp_registry_load_failed),
                    tone = PoracodeBannerTone.Danger,
                    actionLabel = stringResource(R.string.settings_retry),
                    onAction = ::refresh,
                )
            }
        }
        failedActionAgent?.let { failedName ->
            item(key = "action-error") {
                PoracodeStatusBanner(
                    message = stringResource(R.string.settings_acp_registry_action_failed, failedName),
                    tone = PoracodeBannerTone.Danger,
                    onDismiss = { failedActionAgent = null },
                    dismissContentDescription = stringResource(R.string.settings_dismiss),
                )
            }
        }
        if (loading) {
            item(key = "loading") { CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp) }
        }
        if (!loading && !loadError && filteredItems.isEmpty()) {
            item(key = "empty") {
                EmptyStateView(
                    title = stringResource(R.string.settings_acp_registry_title),
                    message = stringResource(R.string.settings_acp_registry_empty),
                )
            }
        }
        items(filteredItems, key = { it.id }) { agent ->
            val enabled = busyAgentId == null
            PoracodeCard {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            agent.name,
                            style = PoracodeTextStyles.rowTitle,
                            color = colors.foreground,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        agent.version?.let { ver ->
                            Text(
                                "v$ver",
                                style = PoracodeTextStyles.rowMeta,
                                color = colors.muted,
                            )
                        }
                        agent.description?.let { desc ->
                            Text(
                                desc,
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.muted,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    if (agent.installed) {
                        PoracodeActionButton(
                            label = stringResource(R.string.settings_acp_registry_update),
                            variant = PoracodeButtonVariant.Tonal,
                            enabled = enabled,
                            onClick = {
                                val c = resolvedApi ?: return@PoracodeActionButton
                                busyAgentId = agent.id
                                failedActionAgent = null
                                scope.launch {
                                    val ok = runCatching { HostParityClients.updateAcpRegistryAgent(agent.id, c) }.isSuccess
                                    busyAgentId = null
                                    if (!ok) failedActionAgent = agent.name else refresh()
                                }
                            },
                        )
                        PoracodeActionButton(
                            label = stringResource(R.string.settings_acp_registry_remove),
                            variant = PoracodeButtonVariant.DangerOutlined,
                            enabled = enabled,
                            onClick = { pendingRemove = agent },
                        )
                    } else {
                        PoracodeActionButton(
                            label = stringResource(R.string.settings_acp_registry_install),
                            variant = PoracodeButtonVariant.PrimaryNeutral,
                            enabled = enabled,
                            onClick = {
                                val c = resolvedApi ?: return@PoracodeActionButton
                                busyAgentId = agent.id
                                failedActionAgent = null
                                scope.launch {
                                    val ok = runCatching { HostParityClients.installAcpRegistryAgent(agent.id, c) }.isSuccess
                                    busyAgentId = null
                                    if (!ok) failedActionAgent = agent.name else refresh()
                                }
                            },
                        )
                    }
                }
            }
        }
    }

    pendingRemove?.let { agent ->
        AlertDialog(
            onDismissRequest = { pendingRemove = null },
            title = { Text(stringResource(R.string.settings_acp_registry_remove_title)) },
            text = { Text(stringResource(R.string.settings_acp_registry_remove_message, agent.name)) },
            confirmButton = {
                PoracodeActionButton(
                    label = stringResource(R.string.settings_acp_registry_remove),
                    variant = PoracodeButtonVariant.DangerOutlined,
                    onClick = {
                        pendingRemove = null
                        val c = resolvedApi ?: return@PoracodeActionButton
                        busyAgentId = agent.id
                        failedActionAgent = null
                        scope.launch {
                            val ok = runCatching { HostParityClients.removeAcpRegistryAgent(agent.id, c) }.isSuccess
                            busyAgentId = null
                            if (!ok) failedActionAgent = agent.name else refresh()
                        }
                    },
                )
            },
            dismissButton = {
                TextButton(onClick = { pendingRemove = null }) {
                    Text(stringResource(R.string.cancel_pair_button))
                }
            },
        )
    }
}
