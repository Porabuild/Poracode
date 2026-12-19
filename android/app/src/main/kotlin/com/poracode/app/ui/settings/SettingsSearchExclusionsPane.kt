package com.poracode.app.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.RemoteJson
import com.poracode.app.model.settings.HostSettingsPatch
import com.poracode.app.model.settings.HostSettingsSnapshot
import com.poracode.app.session.settings.SettingsHostInformationEntry
import com.poracode.app.session.settings.SettingsInformationSlot
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeSwitch
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.components.PoracodeTonalIconButton
import com.poracode.app.ui.theme.GeistMono
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal data class SettingsSearchExclusionsDraft(
    val useIgnoreFiles: Boolean,
    val exclude: Map<String, Boolean>,
) {
    fun patchFrom(baseline: SettingsSearchExclusionsDraft): HostSettingsPatch? {
        val fields = buildJsonObject {
            if (useIgnoreFiles != baseline.useIgnoreFiles) {
                put("searchUseIgnoreFiles", useIgnoreFiles)
            }
            if (exclude != baseline.exclude) {
                put(
                    "searchExclude",
                    buildJsonObject {
                        exclude.toSortedMap(String.CASE_INSENSITIVE_ORDER).forEach { (pattern, enabled) ->
                            put(pattern, enabled)
                        }
                    },
                )
            }
        }
        return fields.takeIf { it.isNotEmpty() }?.let(HostSettingsPatch::from)
    }
}

internal fun projectSearchExclusions(snapshot: HostSettingsSnapshot?): SettingsSearchExclusionsDraft? {
    val settings = snapshot?.settings ?: return null
    val hasIgnore = settings.containsKey("searchUseIgnoreFiles")
    val hasExclude = settings.containsKey("searchExclude")
    if (!hasIgnore && !hasExclude) return null
    val rawExclude = settings["searchExclude"] as? JsonObject
    val patterns = buildMap {
        rawExclude?.forEach { (pattern, value) ->
            val enabled = (value as? JsonPrimitive)?.booleanOrNull ?: true
            put(pattern, enabled)
        }
    }
    return SettingsSearchExclusionsDraft(
        useIgnoreFiles = (settings["searchUseIgnoreFiles"] as? JsonPrimitive)?.booleanOrNull ?: true,
        exclude = patterns,
    )
}

@Composable
internal fun SettingsSearchExclusionsPane(
    entry: SettingsHostInformationEntry?,
    access: SettingsUiAccess,
    mutation: SettingsMutationState,
    leaseKey: String?,
    onSave: (SettingsSearchExclusionsDraft, SettingsSearchExclusionsDraft) -> Unit,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val snapshot = entry?.settings
    val baseline = projectSearchExclusions(snapshot)
    val loading = SettingsInformationSlot.Settings in entry?.loading.orEmpty()
    val failure = entry?.failures?.get(SettingsInformationSlot.Settings)
    if (snapshot == null && failure == null && access.canRead) {
        SettingsLoading(stringResource(R.string.settings_status_loading))
        return
    }
    LazyColumn(
        modifier = modifier.fillMaxSize().padding(horizontal = 16.dp),
        contentPadding = PaddingValues(vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        if (loading) item { LinearProgressIndicator(Modifier.fillMaxWidth()) }
        if (failure != null) item { SettingsFailure(failure, onRetry) }
        if (snapshot != null && baseline == null) {
            item {
                EmptyStateView(
                    title = stringResource(R.string.settings_search_exclusions_title),
                    message = stringResource(R.string.settings_search_unavailable),
                )
            }
        } else if (baseline != null) {
            item {
                SettingsSearchExclusionsEditor(
                    baseline = baseline,
                    access = access,
                    mutation = mutation,
                    leaseKey = leaseKey,
                    onSave = onSave,
                )
            }
        }
    }
}

@Composable
private fun SettingsSearchExclusionsEditor(
    baseline: SettingsSearchExclusionsDraft,
    access: SettingsUiAccess,
    mutation: SettingsMutationState,
    leaseKey: String?,
    onSave: (SettingsSearchExclusionsDraft, SettingsSearchExclusionsDraft) -> Unit,
) {
    val colors = PoracodeTheme.colors
    val baselineKey = baseline.serializeToJson()
    var draft by rememberSaveable(leaseKey, stateSaver = SettingsSearchExclusionsDraftSaver) {
        mutableStateOf(baseline)
    }
    var lastSyncedBaseline by rememberSaveable(leaseKey) { mutableStateOf(baselineKey) }
    var newPattern by rememberSaveable(leaseKey) { mutableStateOf("") }
    // Sync only when authoritative baseline changes; preserve edits across rotation and save failure.
    LaunchedEffect(baselineKey) {
        if (baselineKey != lastSyncedBaseline) {
            draft = baseline
            lastSyncedBaseline = baselineKey
        }
    }
    val enabled = access.canWrite && !mutation.settingsSaving
    val sortedPatterns = remember(draft.exclude) {
        draft.exclude.keys.sortedWith(String.CASE_INSENSITIVE_ORDER)
    }

    fun addPattern() {
        val pattern = newPattern.trim()
        if (pattern.isEmpty()) return
        draft = draft.copy(exclude = draft.exclude + (pattern to true))
        newPattern = ""
    }

    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        SettingsSection(stringResource(R.string.settings_search_exclusions_title)) {
            SettingsSwitchRow(
                label = stringResource(R.string.settings_search_use_ignore_files),
                description = stringResource(R.string.settings_search_exclusions_description),
                checked = draft.useIgnoreFiles,
                onChange = { draft = draft.copy(useIgnoreFiles = it) },
                enabled = enabled,
            )
        }
        SettingsSection(stringResource(R.string.settings_search_exclude_patterns)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                PoracodeTextField(
                    value = newPattern,
                    onValueChange = { newPattern = it },
                    placeholder = { Text(stringResource(R.string.settings_search_add_pattern_placeholder)) },
                    enabled = enabled,
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.None,
                        autoCorrectEnabled = false,
                        imeAction = ImeAction.Done,
                    ),
                    keyboardActions = KeyboardActions(onDone = { addPattern() }),
                    modifier = Modifier.weight(1f),
                )
                PoracodeTonalIconButton(
                    icon = PoracodeIcons.Add,
                    contentDescription = stringResource(R.string.settings_search_add_pattern),
                    enabled = enabled && newPattern.isNotBlank(),
                    onClick = ::addPattern,
                )
            }
            if (sortedPatterns.isEmpty()) {
                Text(
                    stringResource(R.string.settings_search_empty_patterns),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                )
            } else {
                sortedPatterns.forEach { pattern ->
                    val active = draft.exclude[pattern] ?: true
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            pattern,
                            style = MaterialTheme.typography.bodySmall.copy(fontFamily = GeistMono),
                            color = colors.foreground,
                            modifier = Modifier.weight(1f),
                        )
                        PoracodeSwitch(
                            checked = active,
                            enabled = enabled,
                            onCheckedChange = { checked ->
                                draft = draft.copy(exclude = draft.exclude + (pattern to checked))
                            },
                        )
                        PoracodeIconButton(
                            icon = PoracodeIcons.Delete,
                            contentDescription = stringResource(R.string.settings_search_remove_pattern),
                            enabled = enabled,
                            tint = colors.muted,
                            onClick = { draft = draft.copy(exclude = draft.exclude - pattern) },
                        )
                    }
                }
            }
        }
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            PoracodeActionButton(
                label = stringResource(
                    if (mutation.settingsSaving) R.string.settings_saving
                    else R.string.settings_save_preferences,
                ),
                variant = PoracodeButtonVariant.PrimaryNeutral,
                enabled = enabled && draft != baseline,
                onClick = { onSave(draft, baseline) },
                modifier = Modifier.align(Alignment.End),
            )
            if (!access.canWrite) {
                Text(
                    stringResource(R.string.settings_write_denied),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                )
            }
            SettingsMutationMessage(mutation.settingsOutcome)
        }
    }
}


private fun SettingsSearchExclusionsDraft.serializeToJson(): String = buildJsonObject {
    put("searchUseIgnoreFiles", useIgnoreFiles)
    put(
        "searchExclude",
        buildJsonObject {
            exclude.toSortedMap(String.CASE_INSENSITIVE_ORDER).forEach { (pattern, enabled) ->
                put(pattern, enabled)
            }
        },
    )
}.toString()

private val SettingsSearchExclusionsDraftSaver: Saver<SettingsSearchExclusionsDraft, String> = Saver(
    save = { it.serializeToJson() },
    restore = { raw ->
        runCatching {
            val settings = RemoteJson.parseToJsonElement(raw) as? JsonObject ?: return@runCatching null
            projectSearchExclusions(HostSettingsSnapshot(buildJsonObject { put("settings", settings) }))
        }.getOrNull()
    },
)
