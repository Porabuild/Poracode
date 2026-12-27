package com.poracode.app.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.settings.HostSettingsPatch
import com.poracode.app.model.settings.HostSettingsSnapshot
import com.poracode.app.session.settings.SettingsHostInformationEntry
import com.poracode.app.session.settings.SettingsInformationSlot
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Display only the current lease's generated-codec snapshot. */
internal class ExperimentalRuntime(private val settings: JsonObject, private val status: JsonObject) {
    private fun flag(name: String) = (status[name] as? JsonPrimitive)?.booleanOrNull == true
    val choice = (settings["bloodHelpersBackend"] as? JsonPrimitive)?.content
    val frontend = (settings["bloodFrontend"] as? JsonPrimitive)?.booleanOrNull
    val active = (status["activeBackend"] as? JsonPrimitive)?.content
    val fallback = (status["fallbackReason"] as? JsonPrimitive)?.content
    val available = flag("available")
    val frontendAvailable = flag("frontendAvailable")
    val overridden = flag("environmentOverride")
    val visible = available || frontendAvailable || flag("experimentalBuild") || fallback != null
    val needsRestart = !overridden && choice != null && choice != active &&
        (choice == "rust" || (available && fallback == null))

    val fallbackText = when (fallback) {
        "missing" -> R.string.settings_experimental_missing
        "timeout" -> R.string.settings_experimental_timeout
        "invalid" -> R.string.settings_experimental_invalid
        "credentials" -> R.string.settings_experimental_credentials
        "initialization" -> R.string.settings_experimental_initialization
        else -> R.string.settings_experimental_unsupported
    }
}

internal fun HostSettingsSnapshot?.experimentalRuntime(): ExperimentalRuntime? {
    val source = this?.settings ?: return null
    val status = source["experimentalRuntime"] as? JsonObject ?: return null
    return ExperimentalRuntime(source, status)
}

@Composable
internal fun SettingsExperimentalPane(
    entry: SettingsHostInformationEntry?,
    access: SettingsUiAccess,
    mutation: SettingsMutationState,
    onSave: (HostSettingsPatch) -> Unit,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val status = entry?.settings.experimentalRuntime()
    val loading = SettingsInformationSlot.Settings in entry?.loading.orEmpty()
    val failure = entry?.failures?.get(SettingsInformationSlot.Settings)
    val enabled = access.canWrite && !mutation.settingsSaving && !loading && failure == null
    LazyColumn(
        modifier = modifier.fillMaxSize().padding(horizontal = 16.dp),
        contentPadding = PaddingValues(vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        if (loading) item { LinearProgressIndicator(Modifier.fillMaxWidth()) }
        if (failure != null) item { SettingsFailure(failure, onRetry) }
        if (status == null || !status.visible || !access.canRead) {
            if (!loading && failure == null) item { Text(stringResource(R.string.settings_experimental_unavailable)) }
            return@LazyColumn
        }
        item {
            SettingsSection(stringResource(R.string.settings_experimental_runtimes)) {
                SettingsSwitchRow(
                    label = stringResource(R.string.settings_experimental_backend),
                    description = stringResource(
                        when {
                            status.fallback != null -> R.string.settings_experimental_fallback
                            status.active == "blood" -> R.string.settings_experimental_active_blood
                            status.available -> R.string.settings_experimental_active_rust
                            else -> R.string.settings_experimental_unavailable
                        },
                    ),
                    checked = status.choice == "blood",
                    enabled = enabled && status.choice != null && !status.overridden &&
                        (status.available || status.choice == "blood"),
                    onChange = { selected ->
                        onSave(HostSettingsPatch.from(buildJsonObject {
                            put("bloodHelpersBackend", if (selected) "blood" else "rust")
                        }))
                    },
                )
                SettingsSwitchRow(
                    label = stringResource(R.string.settings_experimental_frontend),
                    description = if (status.frontendAvailable) null else stringResource(R.string.settings_experimental_unavailable),
                    checked = status.frontendAvailable && status.frontend == true,
                    enabled = enabled && status.frontendAvailable && status.frontend != null,
                    onChange = { onSave(HostSettingsPatch.from(buildJsonObject { put("bloodFrontend", it) })) },
                )
            }
        }
        if (status.fallback != null) {
            item { Text(stringResource(status.fallbackText)) }
        }
        if (status.overridden) {
            item { Text(stringResource(R.string.settings_experimental_override)) }
        } else if (status.needsRestart) {
            item { Text(stringResource(R.string.settings_experimental_remote_restart)) }
        }
        if (!access.canWrite) {
            item {
                Text(
                    stringResource(R.string.settings_write_denied),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        } else if (!loading && failure == null && mutation.settingsOutcome != null) {
            item { SettingsMutationMessage(mutation.settingsOutcome) }
        }
    }
}
