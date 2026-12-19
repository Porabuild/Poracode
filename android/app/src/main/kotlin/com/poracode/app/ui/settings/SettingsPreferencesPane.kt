package com.poracode.app.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.Icon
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
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.RemoteJson
import com.poracode.app.model.settings.HostSettingsSnapshot
import com.poracode.app.session.settings.SettingsHostInformationEntry
import com.poracode.app.session.settings.SettingsInformationSlot
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeSegmentedControl
import com.poracode.app.ui.theme.PoracodeIcons
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Full parity with the iOS/PWA "Generation" settings: per-environment (Windows/WSL) provider,
 * model, effort, fast-mode, and (conflict resolution only) presentation-mode pickers for the
 * thread-title, commit-message, and conflict-resolution automations.
 */
@Composable
internal fun SettingsPreferencesPane(
    entry: SettingsHostInformationEntry?,
    access: SettingsUiAccess,
    mutation: SettingsMutationState,
    leaseKey: String?,
    onSave: (SettingsPreferencesDraft, SettingsPreferencesDraft) -> Unit,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val baseline = projectPreferences(entry?.settings)
    val loading = SettingsInformationSlot.Settings in entry?.loading.orEmpty()
    val failure = entry?.failures?.get(SettingsInformationSlot.Settings)
    if (baseline == null && failure == null && access.canRead) {
        SettingsLoading(stringResource(R.string.settings_loading_preferences))
        return
    }
    val windowsOneShotAgents = projectGenerationAgents(entry?.agentStatuses, wsl = false, requireOneShot = true)
    val windowsAllAgents = projectGenerationAgents(entry?.agentStatuses, wsl = false, requireOneShot = false)
    val wslOneShotAgents = projectGenerationAgents(entry?.agentStatuses, wsl = true, requireOneShot = true)
    val wslAllAgents = projectGenerationAgents(entry?.agentStatuses, wsl = true, requireOneShot = false)
    LazyColumn(
        modifier.fillMaxSize().padding(horizontal = 16.dp),
        contentPadding = PaddingValues(vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        if (loading) item { LinearProgressIndicator(Modifier.fillMaxWidth()) }
        if (failure != null) item { SettingsFailure(failure, onRetry) }
        if (baseline != null) {
            item {
                SettingsGenerationEditor(
                    baseline = baseline,
                    windowsOneShotAgents = windowsOneShotAgents,
                    windowsAllAgents = windowsAllAgents,
                    wslOneShotAgents = wslOneShotAgents,
                    wslAllAgents = wslAllAgents,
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
private fun SettingsGenerationEditor(
    baseline: SettingsPreferencesDraft,
    windowsOneShotAgents: List<SettingsGenerationAgentOption>,
    windowsAllAgents: List<SettingsGenerationAgentOption>,
    wslOneShotAgents: List<SettingsGenerationAgentOption>,
    wslAllAgents: List<SettingsGenerationAgentOption>,
    access: SettingsUiAccess,
    mutation: SettingsMutationState,
    leaseKey: String?,
    onSave: (SettingsPreferencesDraft, SettingsPreferencesDraft) -> Unit,
) {
    val baselineKey = baseline.serializeToJson()
    var draft by rememberSaveable(leaseKey, stateSaver = SettingsPreferencesDraftSaver) {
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
        SettingsSection(stringResource(R.string.settings_environment_windows)) {
            GenerationSlotGroup(
                title = stringResource(R.string.settings_generation_titles),
                slot = draft.windows.title,
                agents = windowsOneShotAgents,
                allowsDisabled = true,
                enabled = enabled,
            ) { draft = draft.copy(windows = draft.windows.copy(title = it)) }
            GenerationSlotGroup(
                title = stringResource(R.string.settings_generation_commits),
                slot = draft.windows.commit,
                agents = windowsOneShotAgents,
                allowsDisabled = false,
                enabled = enabled,
            ) { draft = draft.copy(windows = draft.windows.copy(commit = it)) }
            GenerationSlotGroup(
                title = stringResource(R.string.settings_generation_conflicts),
                slot = draft.windows.conflict,
                agents = windowsAllAgents,
                allowsDisabled = false,
                enabled = enabled,
            ) { draft = draft.copy(windows = draft.windows.copy(conflict = it)) }
        }
        if (wslOneShotAgents.isNotEmpty() || wslAllAgents.isNotEmpty()) {
            SettingsSection(stringResource(R.string.settings_environment_wsl)) {
                GenerationSlotGroup(
                    title = stringResource(R.string.settings_generation_titles),
                    slot = draft.wsl.title,
                    agents = wslOneShotAgents,
                    allowsDisabled = true,
                    enabled = enabled,
                ) { draft = draft.copy(wsl = draft.wsl.copy(title = it)) }
                    GenerationSlotGroup(
                    title = stringResource(R.string.settings_generation_commits),
                    slot = draft.wsl.commit,
                    agents = wslOneShotAgents,
                    allowsDisabled = false,
                    enabled = enabled,
                ) { draft = draft.copy(wsl = draft.wsl.copy(commit = it)) }
                    GenerationSlotGroup(
                    title = stringResource(R.string.settings_generation_conflicts),
                    slot = draft.wsl.conflict,
                    agents = wslAllAgents,
                    allowsDisabled = false,
                    enabled = enabled,
                ) { draft = draft.copy(wsl = draft.wsl.copy(conflict = it)) }
            }
        }
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            PoracodeActionButton(
                label = stringResource(
                    if (mutation.settingsSaving) R.string.settings_saving
                    else R.string.settings_save_preferences,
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

@Composable
private fun GenerationSlotGroup(
    title: String,
    slot: SettingsGenerationSlotDraft,
    agents: List<SettingsGenerationAgentOption>,
    allowsDisabled: Boolean,
    enabled: Boolean,
    onChange: (SettingsGenerationSlotDraft) -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title, style = MaterialTheme.typography.titleSmall)
        val autoLabel = stringResource(R.string.settings_generation_auto)
        val disabledLabel = stringResource(R.string.settings_generation_disabled)
        val providerOptions = buildList {
            add(SettingsGenerationSlotDraft.PROVIDER_AUTO to autoLabel)
            if (allowsDisabled) add(SettingsGenerationSlotDraft.PROVIDER_DISABLED to disabledLabel)
            agents.forEach { add(it.kind to it.label) }
        }
        SettingsDropdownRow(
            label = stringResource(R.string.settings_generation_provider),
            value = slot.provider,
            options = providerOptions,
            enabled = enabled,
        ) { provider ->
            val agent = agents.firstOrNull { it.kind == provider }
            val reset = slot.copy(provider = provider, model = "", effort = "", fast = false)
            onChange(
                if (agent == null) reset
                else reset.selectModel(agent.models.firstOrNull()?.id.orEmpty(), agent),
            )
        }
        val selectedAgent = agents.firstOrNull { it.kind == slot.provider }
        if (selectedAgent != null) {
            if (selectedAgent.models.isNotEmpty()) {
                SettingsDropdownRow(
                    label = stringResource(R.string.settings_generation_model),
                    value = slot.model,
                    options = selectedAgent.models.map { it.id to it.label },
                    enabled = enabled,
                ) { model -> onChange(slot.selectModel(model, selectedAgent)) }
            }
            val efforts = selectedAgent.effortsFor(slot.model)
            if (efforts.isNotEmpty()) {
                SettingsDropdownRow(
                    label = stringResource(R.string.settings_generation_effort),
                    value = selectedAgent.displayEffort(slot.model, slot.effort),
                    options = efforts.map { it to it },
                    enabled = enabled,
                ) { effort -> onChange(slot.copy(effort = effort)) }
            }
            if (selectedAgent.supportsThinking(slot.model)) {
                SettingsSwitchRow(
                    label = stringResource(R.string.settings_generation_thinking),
                    checked = slot.thinking,
                    onChange = { onChange(slot.copy(thinking = it)) },
                    enabled = enabled,
                )
            }
            val contextChoices = selectedAgent.contextOptionsFor(slot.model)
            if (contextChoices.isNotEmpty()) {
                val autoCtx = stringResource(R.string.settings_generation_context_auto)
                SettingsDropdownRow(
                    label = stringResource(R.string.settings_generation_context_window),
                    value = slot.contextSize,
                    options = listOf("" to autoCtx) + contextChoices.map { it.id to it.label },
                    enabled = enabled,
                ) { ctx -> onChange(slot.copy(contextSize = ctx)) }
            }
            val supportsFast = slot.model in selectedAgent.fastModels
            SettingsSwitchRow(
                label = stringResource(R.string.settings_generation_fast_mode),
                checked = supportsFast && slot.fast,
                onChange = { onChange(slot.copy(fast = it)) },
                enabled = enabled && supportsFast,
            )
        } else if (slot.provider == SettingsGenerationSlotDraft.PROVIDER_AUTO) {
            agents.firstOrNull()?.let { automatic ->
                SettingsValueRow(stringResource(R.string.settings_generation_provider), automatic.label)
                automatic.models.firstOrNull()?.let { model ->
                    SettingsValueRow(stringResource(R.string.settings_generation_model), model.label)
                }
            }
        }
        if (slot.presentationMode != null) {
            val modes = listOf(
                SettingsGenerationSlotDraft.PRESENTATION_TERMINAL to
                    stringResource(R.string.settings_generation_presentation_terminal),
                SettingsGenerationSlotDraft.PRESENTATION_GUI to
                    stringResource(R.string.settings_generation_presentation_graphical),
            )
            PoracodeSegmentedControl(
                options = modes.map { it.second },
                selectedIndex = modes.indexOfFirst { it.first == slot.presentationMode }.coerceAtLeast(0),
                onSelect = { if (enabled) onChange(slot.copy(presentationMode = modes[it].first)) },
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}


private fun JsonObjectBuilder.putSlot(prefix: String, slot: SettingsGenerationSlotDraft) {
    put("${prefix}Provider", slot.provider)
    put("${prefix}Model", slot.model)
    put("${prefix}Effort", slot.effort)
    put("${prefix}Fast", slot.fast)
    put("${prefix}Thinking", slot.thinking)
    put("${prefix}ContextSize", slot.contextSize)
    slot.presentationMode?.let { put("${prefix}PresentationMode", it) }
}

private fun SettingsPreferencesDraft.serializeToJson(): String = buildJsonObject {
    putSlot("titleGen", windows.title)
    putSlot("commitGen", windows.commit)
    putSlot("conflictResolver", windows.conflict)
    putSlot("wslTitleGen", wsl.title)
    putSlot("wslCommitGen", wsl.commit)
    putSlot("wslConflictResolver", wsl.conflict)
}.toString()

private val SettingsPreferencesDraftSaver: Saver<SettingsPreferencesDraft, String> = Saver(
    save = { it.serializeToJson() },
    restore = { raw ->
        runCatching {
            val settings = RemoteJson.parseToJsonElement(raw) as? JsonObject ?: return@runCatching null
            projectPreferences(HostSettingsSnapshot(buildJsonObject { put("settings", settings) }))
        }.getOrNull()
    },
)
