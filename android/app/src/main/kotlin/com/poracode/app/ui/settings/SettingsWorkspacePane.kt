package com.poracode.app.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.text.KeyboardOptions
import com.poracode.app.R
import com.poracode.app.model.RemoteJson
import com.poracode.app.model.settings.HostSettingsSnapshot
import com.poracode.app.session.settings.SettingsHostInformationEntry
import com.poracode.app.session.settings.SettingsInformationSlot
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeTextField
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Host-scoped worktree location and pull-request automation defaults. Matches iOS's
 * "Workspace" settings route (worktree storage + PR automation) under Desktop settings.
 */
internal fun isWindowsHostPlatform(platform: String?): Boolean {
    val normalized = platform?.trim()?.lowercase().orEmpty()
    return normalized == "win32" || normalized == "windows" || normalized.startsWith("win")
}

@Composable
internal fun SettingsWorkspacePane(
    entry: SettingsHostInformationEntry?,
    access: SettingsUiAccess,
    mutation: SettingsMutationState,
    leaseKey: String?,
    onSave: (SettingsWorkspaceDraft, SettingsWorkspaceDraft) -> Unit,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
    hostPlatform: String? = null,
) {
    val baseline = projectWorkspace(entry?.settings)
    val loading = SettingsInformationSlot.Settings in entry?.loading.orEmpty()
    val failure = entry?.failures?.get(SettingsInformationSlot.Settings)
    if (baseline == null && failure == null && access.canRead) {
        SettingsLoading(stringResource(R.string.settings_loading_workspace))
        return
    }
    LazyColumn(
        modifier.fillMaxSize().padding(horizontal = 16.dp),
        contentPadding = PaddingValues(vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        if (loading) item { LinearProgressIndicator(Modifier.fillMaxWidth()) }
        if (failure != null) item { SettingsFailure(failure, onRetry) }
        if (baseline != null) {
            item {
                SettingsWorkspaceEditor(
                    baseline = baseline,
                    access = access,
                    mutation = mutation,
                    leaseKey = leaseKey,
                    showsWsl = isWindowsHostPlatform(hostPlatform),
                    onSave = onSave,
                )
            }
        }
    }
}

@Composable
private fun SettingsWorkspaceEditor(
    baseline: SettingsWorkspaceDraft,
    access: SettingsUiAccess,
    mutation: SettingsMutationState,
    leaseKey: String?,
    showsWsl: Boolean,
    onSave: (SettingsWorkspaceDraft, SettingsWorkspaceDraft) -> Unit,
) {
    val baselineKey = baseline.serializeToJson()
    var draft by rememberSaveable(leaseKey, stateSaver = SettingsWorkspaceDraftSaver) {
        mutableStateOf(baseline)
    }
    var lastSyncedBaseline by rememberSaveable(leaseKey) { mutableStateOf(baselineKey) }
    // Sync only when authoritative baseline changes; preserve edits across rotation and save failure.
    LaunchedEffect(baselineKey) {
        if (baselineKey != lastSyncedBaseline) {
            draft = baseline
            lastSyncedBaseline = baselineKey
        }
    }
    val enabled = access.canWrite && !mutation.settingsSaving
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        SettingsSection(stringResource(R.string.settings_workspace_worktrees)) {
            SettingsDropdownRow(
                label = stringResource(R.string.settings_workspace_storage_mode),
                value = draft.worktreeStorageMode,
                options = listOf(
                    SettingsWorkspaceDraft.STORAGE_GLOBAL to
                        stringResource(R.string.settings_workspace_storage_global),
                    SettingsWorkspaceDraft.STORAGE_PROJECT_RELATIVE to
                        stringResource(R.string.settings_workspace_storage_project),
                ),
                enabled = enabled,
            ) { draft = draft.copy(worktreeStorageMode = it) }
            if (draft.worktreeStorageMode == SettingsWorkspaceDraft.STORAGE_GLOBAL) {
                PoracodeTextField(
                    value = draft.worktreeBasePath,
                    onValueChange = { draft = draft.copy(worktreeBasePath = it) },
                    label = { Text(stringResource(R.string.settings_workspace_base_path)) },
                    enabled = enabled,
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None),
                    modifier = Modifier.fillMaxWidth(),
                )
                if (showsWsl) {
                    PoracodeTextField(
                        value = draft.wslWorktreeBasePath,
                        onValueChange = { draft = draft.copy(wslWorktreeBasePath = it) },
                        label = { Text(stringResource(R.string.settings_workspace_wsl_base_path)) },
                        enabled = enabled,
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            PoracodeActionButton(
                label = stringResource(
                    if (mutation.settingsSaving) R.string.settings_saving
                    else R.string.settings_save_workspace,
                ),
                variant = PoracodeButtonVariant.PrimaryNeutral,
                onClick = { onSave(draft, baseline) },
                enabled = enabled && draft != baseline,
                modifier = Modifier.align(Alignment.End),
            )
            if (!access.canWrite) {
                Text(
                    stringResource(R.string.settings_write_denied),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            SettingsMutationMessage(mutation.settingsOutcome)
        }
    }
}


private fun SettingsWorkspaceDraft.serializeToJson(): String = buildJsonObject {
    put("worktreeStorageMode", worktreeStorageMode)
    put("worktreeBasePath", worktreeBasePath)
    put("wslWorktreeBasePath", wslWorktreeBasePath)
    put("prAutomationDefault", prAutomationDefault)
    put("prMergeMethod", prMergeMethod)
}.toString()

private val SettingsWorkspaceDraftSaver: Saver<SettingsWorkspaceDraft, String> = Saver(
    save = { it.serializeToJson() },
    restore = { raw ->
        runCatching {
            val settings = RemoteJson.parseToJsonElement(raw) as? JsonObject ?: return@runCatching null
            projectWorkspace(HostSettingsSnapshot(buildJsonObject { put("settings", settings) }))
        }.getOrNull()
    },
)
