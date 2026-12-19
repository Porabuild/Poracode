package com.poracode.app.ui.settings

import androidx.compose.foundation.clickable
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
import androidx.compose.runtime.setValue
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
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeSwitch
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

internal data class HostPluginItem(
    val id: String,
    val name: String,
    val enabled: Boolean,
    val version: String? = null,
    val description: String? = null,
    val skillsCount: Int = 0,
    val mcpCount: Int = 0,
    val removable: Boolean = true,
)

@Composable
internal fun HostPluginsManagementPane(
    api: RemoteApiClient? = null,
    projectId: String? = null,
    modifier: Modifier = Modifier,
) {
    val provider = LocalHostApiClientProvider.current
    val scope = rememberCoroutineScope()
    val colors = PoracodeTheme.colors
    var resolvedApi by remember(api) { mutableStateOf(api) }
    var loading by remember { mutableStateOf(false) }
    var busyPluginId by remember { mutableStateOf<String?>(null) }
    var loadError by remember { mutableStateOf(false) }
    var actionErrorPlugin by remember { mutableStateOf<String?>(null) }
    var selectedPlugin by remember { mutableStateOf<HostPluginItem?>(null) }
    var pendingUninstall by remember { mutableStateOf<HostPluginItem?>(null) }
    var plugins by remember { mutableStateOf<List<HostPluginItem>>(emptyList()) }

    fun load() {
        scope.launch {
            val client = resolvedApi ?: provider?.invoke()?.also { resolvedApi = it }
            if (client == null) {
                loadError = true
                return@launch
            }
            loading = true
            loadError = false
            val res = runCatching { HostParityClients.listPlugins(projectId, client) }.getOrNull()
            if (res == null) {
                loadError = true
            } else {
                val arr = (res["result"] as? JsonObject)?.get("plugins") as? JsonArray
                plugins = arr.orEmpty().mapNotNull { el ->
                    val obj = el as? JsonObject ?: return@mapNotNull null
                    val id = (obj["id"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
                    val name = (obj["name"] as? JsonPrimitive)?.contentOrNull ?: id
                    val enabled = (obj["enabled"] as? JsonPrimitive)?.booleanOrNull ?: true
                    val version = (obj["version"] as? JsonPrimitive)?.contentOrNull?.takeIf(String::isNotBlank)
                    val description = (obj["description"] as? JsonPrimitive)?.contentOrNull?.takeIf(String::isNotBlank)
                    val skillsCount = (obj["skills"] as? JsonArray)?.size ?: 0
                    val mcpCount = (obj["mcpServers"] as? JsonArray)?.size ?: 0
                    val builtIn = (obj["builtIn"] as? JsonPrimitive)?.booleanOrNull == true
                    HostPluginItem(id, name, enabled, version, description, skillsCount, mcpCount, !builtIn)
                }
            }
            loading = false
        }
    }

    fun togglePlugin(plugin: HostPluginItem, nextEnabled: Boolean) {
        val c = resolvedApi ?: return
        busyPluginId = plugin.id
        actionErrorPlugin = null
        plugins = plugins.map { if (it.id == plugin.id) it.copy(enabled = nextEnabled) else it }
        if (selectedPlugin?.id == plugin.id) {
            selectedPlugin = selectedPlugin?.copy(enabled = nextEnabled)
        }
        scope.launch {
            val payload = buildJsonObject {
                put("action", if (nextEnabled) "enable" else "disable")
                put("pluginId", plugin.id)
                put("enabled", nextEnabled)
                projectId?.let { put("projectId", it) }
            }
            val ok = runCatching {
                HostParityClients.pluginCatalog(payload, c)
            }.isSuccess
            busyPluginId = null
            if (!ok) {
                actionErrorPlugin = plugin.name
                load()
            }
        }
    }

    fun uninstallPlugin(plugin: HostPluginItem) {
        val c = resolvedApi ?: return
        busyPluginId = plugin.id
        actionErrorPlugin = null
        scope.launch {
            val payload = buildJsonObject {
                put("action", "uninstall")
                put("pluginId", plugin.id)
                projectId?.let { put("projectId", it) }
            }
            val ok = runCatching { HostParityClients.pluginCatalog(payload, c) }.isSuccess
            busyPluginId = null
            if (!ok) {
                actionErrorPlugin = plugin.name
            } else {
                selectedPlugin = null
                load()
            }
        }
    }

    LaunchedEffect(api, provider, projectId) { load() }

    LazyColumn(
        modifier = modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item(key = "refresh") {
            PoracodeActionButton(
                label = stringResource(R.string.settings_plugins_refresh),
                icon = PoracodeIcons.Refresh,
                variant = PoracodeButtonVariant.Outlined,
                enabled = !loading,
                onClick = {
                    scope.launch {
                        val c = resolvedApi ?: provider?.invoke()?.also { resolvedApi = it } ?: return@launch
                        loading = true
                        val ok = runCatching { HostParityClients.refreshPlugins(c) }.isSuccess
                        if (!ok) loadError = true
                        load()
                    }
                },
            )
        }
        if (loadError) {
            item(key = "error") {
                PoracodeStatusBanner(
                    message = stringResource(R.string.settings_plugins_load_failed),
                    tone = PoracodeBannerTone.Danger,
                    actionLabel = stringResource(R.string.settings_retry),
                    onAction = ::load,
                )
            }
        }
        actionErrorPlugin?.let { failedName ->
            item(key = "toggle-error") {
                PoracodeStatusBanner(
                    message = stringResource(R.string.settings_plugins_toggle_failed, failedName),
                    tone = PoracodeBannerTone.Danger,
                    onDismiss = { actionErrorPlugin = null },
                    dismissContentDescription = stringResource(R.string.settings_dismiss),
                )
            }
        }
        if (loading) {
            item(key = "loading") { CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp) }
        }
        if (!loading && !loadError && plugins.isEmpty()) {
            item(key = "empty") {
                EmptyStateView(
                    title = stringResource(R.string.settings_plugins_title),
                    message = stringResource(R.string.settings_plugins_empty),
                )
            }
        }
        items(plugins, key = { it.id }) { plugin ->
            PoracodeCard(
                modifier = Modifier.clickable { selectedPlugin = plugin },
            ) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            plugin.name,
                            style = PoracodeTextStyles.rowTitle,
                            color = colors.foreground,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        plugin.description?.let { desc ->
                            Text(
                                desc,
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.muted,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    PoracodeSwitch(
                        checked = plugin.enabled,
                        enabled = busyPluginId == null,
                        onCheckedChange = { next -> togglePlugin(plugin, next) },
                    )
                }
            }
        }
    }

    selectedPlugin?.let { plugin ->
        PoracodeSheet(
            onDismissRequest = { selectedPlugin = null },
            title = plugin.name,
        ) {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                plugin.version?.let { ver ->
                    SettingsValueRow(stringResource(R.string.settings_agent_version), "v$ver")
                }
                plugin.description?.let { desc ->
                    Text(desc, style = MaterialTheme.typography.bodyMedium, color = colors.muted)
                }
                if (plugin.skillsCount > 0 || plugin.mcpCount > 0) {
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        if (plugin.skillsCount > 0) {
                            Text(
                                stringResource(R.string.settings_plugins_skills_count, plugin.skillsCount),
                                style = MaterialTheme.typography.labelMedium,
                                color = colors.muted,
                            )
                        }
                        if (plugin.mcpCount > 0) {
                            Text(
                                stringResource(R.string.settings_plugins_mcp_count, plugin.mcpCount),
                                style = MaterialTheme.typography.labelMedium,
                                color = colors.muted,
                            )
                        }
                    }
                }
                SettingsSwitchRow(
                    label = stringResource(
                        if (plugin.enabled) R.string.settings_plugins_enabled
                        else R.string.settings_plugins_disabled,
                    ),
                    checked = plugin.enabled,
                    enabled = busyPluginId == null,
                    onChange = { next -> togglePlugin(plugin, next) },
                )
                if (plugin.removable) {
                    PoracodeActionButton(
                        label = stringResource(R.string.settings_plugins_uninstall),
                        icon = PoracodeIcons.Delete,
                        variant = PoracodeButtonVariant.DangerOutlined,
                        enabled = busyPluginId == null,
                        onClick = { pendingUninstall = plugin },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }
    }

    pendingUninstall?.let { plugin ->
        AlertDialog(
            onDismissRequest = { pendingUninstall = null },
            title = { Text(stringResource(R.string.settings_plugins_uninstall)) },
            text = { Text(stringResource(R.string.settings_plugins_uninstall_confirm, plugin.name)) },
            confirmButton = {
                PoracodeActionButton(
                    label = stringResource(R.string.settings_plugins_uninstall),
                    variant = PoracodeButtonVariant.DangerOutlined,
                    onClick = {
                        pendingUninstall = null
                        uninstallPlugin(plugin)
                    },
                )
            },
            dismissButton = {
                TextButton(onClick = { pendingUninstall = null }) {
                    Text(stringResource(R.string.cancel_pair_button))
                }
            },
        )
    }
}
