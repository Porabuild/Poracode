package com.poracode.app.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.McpHttpTransport
import com.poracode.app.model.McpServer
import com.poracode.app.model.McpSseTransport
import com.poracode.app.model.McpStdioTransport
import com.poracode.app.model.SensitiveStringMap
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.components.PoracodeTextField
import java.net.URI
import java.util.UUID

private enum class EditorTransport { Stdio, Http, Sse }

@Composable
internal fun McpServerEditorSheet(
    server: McpServer?,
    existingNames: Set<String> = emptySet(),
    onDismiss: () -> Unit,
    onSave: (McpServer) -> Unit,
) {
    val original = server?.transport
    val editorKey = server?.id ?: "new"
    var name by rememberSaveable(editorKey) { mutableStateOf(server?.name.orEmpty()) }
    var description by rememberSaveable(editorKey) { mutableStateOf(server?.description.orEmpty()) }
    var enabled by rememberSaveable(editorKey) { mutableStateOf(server?.enabled ?: true) }
    var type by rememberSaveable(editorKey) {
        mutableStateOf(
            when (original) {
                is McpHttpTransport -> EditorTransport.Http
                is McpSseTransport -> EditorTransport.Sse
                else -> EditorTransport.Stdio
            },
        )
    }
    var commandOrUrl by rememberSaveable(editorKey) { mutableStateOf(original.commandOrUrl()) }
    var arguments by rememberSaveable(editorKey) {
        mutableStateOf((original as? McpStdioTransport)?.args.orEmpty().joinToString("\n"))
    }
    var secrets by rememberSaveable(editorKey) { mutableStateOf(original.secretLines()) }
    var cwd by rememberSaveable(editorKey) {
        mutableStateOf((original as? McpStdioTransport)?.cwd.orEmpty())
    }
    var timeout by rememberSaveable(editorKey) {
        mutableStateOf((server?.timeoutMs ?: McpServer.DEFAULT_TIMEOUT_MS).toString())
    }
    var disabledTools by rememberSaveable(editorKey) {
        mutableStateOf(server?.disabledTools.orEmpty().joinToString("\n"))
    }
    val secretMap = parseMcpEditorPairs(secrets, allowColon = type != EditorTransport.Stdio)
    val timeoutValue = timeout.trim().toIntOrNull()
    val trimmedName = name.trim()
    val duplicateName = trimmedName.lowercase() in existingNames &&
        !trimmedName.equals(server?.name, ignoreCase = true)
    val reservedName = isReservedMcpName(name)
    val invalidName = trimmedName.isNotEmpty() && !NAME.matches(trimmedName)
    val invalidEndpoint = type != EditorTransport.Stdio &&
        commandOrUrl.isNotBlank() &&
        !validEndpoint(commandOrUrl)
    val invalidTimeout = timeout.isNotBlank() && (timeoutValue == null || timeoutValue <= 0)
    val valid = NAME.matches(trimmedName) && !duplicateName && !reservedName &&
        commandOrUrl.isNotBlank() && secretMap != null &&
        timeoutValue != null && timeoutValue > 0 &&
        (type == EditorTransport.Stdio || validEndpoint(commandOrUrl))

    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(
            if (server == null) R.string.settings_global_mcp_add_title
            else R.string.settings_global_mcp_edit_title,
        ),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.9f)
                .imePadding(),
        ) {
            LazyColumn(
                modifier = Modifier.weight(1f),
                contentPadding = PaddingValues(vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                item {
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        EditorTransport.entries.forEach { option ->
                            PoracodeTagChip(
                                text = stringResource(option.labelResource()),
                                selected = type == option,
                                onClick = {
                                    if (type != option) {
                                        type = option
                                        commandOrUrl = ""
                                        secrets = ""
                                    }
                                },
                            )
                        }
                    }
                }
                item {
                    Field(
                        value = name,
                        onValueChange = { name = it },
                        label = R.string.settings_global_mcp_name,
                        isError = invalidName || duplicateName || reservedName,
                    )
                }
                if (invalidName) item {
                    ValidationErrorText(R.string.settings_global_mcp_invalid_name)
                }
                if (duplicateName) item {
                    ValidationErrorText(R.string.settings_global_mcp_duplicate_name)
                }
                if (reservedName) item {
                    ValidationErrorText(R.string.settings_global_mcp_reserved_name)
                }
                item {
                    SettingsSwitchRow(
                        label = stringResource(R.string.remote_integrations_enabled),
                        checked = enabled,
                        onChange = { enabled = it },
                    )
                }
                item {
                    Field(
                        value = description,
                        onValueChange = { description = it },
                        label = R.string.settings_global_mcp_server_description,
                    )
                }
                item {
                    Field(
                        value = commandOrUrl,
                        onValueChange = { commandOrUrl = it },
                        label = if (type == EditorTransport.Stdio) {
                            R.string.settings_global_mcp_command
                        } else {
                            R.string.settings_global_mcp_url
                        },
                        isError = invalidEndpoint,
                    )
                }
                if (invalidEndpoint) item {
                    ValidationErrorText(R.string.settings_global_mcp_invalid_url)
                }
                if (type == EditorTransport.Stdio) {
                    item { Field(arguments, { arguments = it }, R.string.settings_global_mcp_arguments) }
                    item { Field(cwd, { cwd = it }, R.string.settings_global_mcp_working_directory) }
                }
                item {
                    Field(
                        value = secrets,
                        onValueChange = { secrets = it },
                        label = if (type == EditorTransport.Stdio) {
                            R.string.settings_global_mcp_environment
                        } else {
                            R.string.settings_global_mcp_headers
                        },
                        isError = secretMap == null,
                    )
                }
                if (secretMap == null) item {
                    ValidationErrorText(R.string.settings_global_mcp_pairs_help)
                }
                item {
                    Field(
                        value = timeout,
                        onValueChange = { timeout = it },
                        label = R.string.settings_global_mcp_timeout,
                        isError = invalidTimeout,
                    )
                }
                if (invalidTimeout) item {
                    ValidationErrorText(R.string.settings_global_mcp_invalid_timeout)
                }
                item {
                    Field(
                        value = disabledTools,
                        onValueChange = { disabledTools = it },
                        label = R.string.settings_global_mcp_disabled_tools,
                    )
                }
            }
            Row(
                Modifier.fillMaxWidth().padding(vertical = 12.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                TextButton(onClick = onDismiss, modifier = Modifier.weight(1f)) {
                    Text(stringResource(R.string.settings_global_mcp_cancel))
                }
                PoracodeActionButton(
                    label = stringResource(R.string.settings_global_mcp_save),
                    variant = PoracodeButtonVariant.Tonal,
                    enabled = valid,
                    modifier = Modifier.weight(1f),
                    onClick = {
                        val sensitive = SensitiveStringMap.of(requireNotNull(secretMap))
                        val transport = when (type) {
                            EditorTransport.Stdio -> McpStdioTransport(
                                command = commandOrUrl.trim(),
                                args = nonblankLines(arguments),
                                env = sensitive,
                                cwd = cwd.trim().takeIf(String::isNotEmpty),
                            )
                            EditorTransport.Http -> McpHttpTransport(commandOrUrl.trim(), sensitive)
                            EditorTransport.Sse -> McpSseTransport(commandOrUrl.trim(), sensitive)
                        }
                        onSave(
                            McpServer(
                                id = server?.id ?: UUID.randomUUID().toString(),
                                name = trimmedName,
                                description = description.trim(),
                                enabled = enabled,
                                timeoutMs = requireNotNull(timeoutValue),
                                disabledTools = nonblankLines(disabledTools)
                                    .takeIf(List<String>::isNotEmpty),
                                transport = transport,
                            ),
                        )
                    },
                )
            }
        }
    }
}

@Composable
private fun ValidationErrorText(resId: Int) {
    Text(
        stringResource(resId),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.error,
    )
}

@Composable
private fun Field(
    value: String,
    onValueChange: (String) -> Unit,
    label: Int,
    isError: Boolean = false,
) {
    PoracodeTextField(
        value = value,
        onValueChange = onValueChange,
        label = { Text(stringResource(label)) },
        isError = isError,
        modifier = Modifier.fillMaxWidth(),
    )
}

private fun com.poracode.app.model.McpTransport?.commandOrUrl(): String = when (this) {
    is McpStdioTransport -> command
    is McpHttpTransport -> url
    is McpSseTransport -> url
    null -> ""
}

private fun com.poracode.app.model.McpTransport?.secretLines(): String = when (this) {
    is McpStdioTransport -> env.keys.sorted().joinToString("\n") { "$it=${env.valueFor(it)}" }
    is McpHttpTransport -> headers.keys.sorted().joinToString("\n") { "$it: ${headers.valueFor(it)}" }
    is McpSseTransport -> headers.keys.sorted().joinToString("\n") { "$it: ${headers.valueFor(it)}" }
    null -> ""
}

internal fun parseMcpEditorPairs(value: String, allowColon: Boolean): Map<String, String>? {
    val lines = value.lineSequence().map(String::trim).filter(String::isNotEmpty).toList()
    val pairs = lines.map { line ->
        val equals = line.indexOf('=')
        val colon = line.indexOf(':').takeIf { allowColon }
        val separator = listOfNotNull(equals.takeIf { it >= 0 }, colon?.takeIf { it >= 0 }).minOrNull()
            ?: return null
        if (separator <= 0) return null
        val rawValue = line.substring(separator + 1)
        line.substring(0, separator).trim() to
            if (line[separator] == ':') rawValue.trimStart() else rawValue
    }
    return pairs.toMap().takeIf { it.size == pairs.size }
}

private fun nonblankLines(value: String): List<String> =
    value.lineSequence().map(String::trim).filter(String::isNotEmpty).toList()

private fun validEndpoint(value: String): Boolean = runCatching {
    val uri = URI(value.trim())
    uri.scheme.lowercase() in setOf("http", "https") && !uri.host.isNullOrBlank() &&
        uri.rawUserInfo == null && uri.rawFragment == null
}.getOrDefault(false)

private fun EditorTransport.labelResource(): Int = when (this) {
    EditorTransport.Stdio -> R.string.settings_global_mcp_command
    EditorTransport.Http -> R.string.projects_mcp_http
    EditorTransport.Sse -> R.string.projects_mcp_sse
}

private val NAME = Regex("^[A-Za-z0-9][A-Za-z0-9_.-]*$")
private val RESERVED_NAMES = setOf("browser", "crossagents", "chrome", "computer_use", "poracode")

internal fun isReservedMcpName(value: String): Boolean =
    value.trim().lowercase() in RESERVED_NAMES
