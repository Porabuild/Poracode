package com.poracode.app.ui.home

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ThreadConfig
import com.poracode.app.model.threads.ThreadPresentationMode
import com.poracode.app.ui.components.PermissionModeSection
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeChoiceOption
import com.poracode.app.ui.components.PoracodeChoiceSection
import com.poracode.app.ui.components.PoracodeOptionList
import com.poracode.app.ui.components.PoracodeSectionLabel
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetDivider
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.components.PoracodeToggleRow
import com.poracode.app.ui.components.modelFamilySelectorLabel
import com.poracode.app.ui.crews.LocalSavedCrews
import com.poracode.app.ui.crews.SavedCrewPickerSheet
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

@Composable
internal fun homeQuickComposePresentationOptions(
    availableModes: List<ThreadPresentationMode>,
): List<HomeQuickComposeOption> = listOfNotNull(
    ThreadPresentationMode.Gui.takeIf { it in availableModes }?.let {
        HomeQuickComposeOption(it.wireValue, stringResource(R.string.home_quick_compose_chat))
    },
    ThreadPresentationMode.Terminal.takeIf { it in availableModes }?.let {
        HomeQuickComposeOption(it.wireValue, stringResource(R.string.home_quick_compose_terminal))
    },
)

@Composable
internal fun HomeQuickComposeControlsSheet(
    configuration: ThreadConfig,
    catalog: HomeQuickComposeCatalog,
    enabled: Boolean,
    onDismiss: () -> Unit,
    onSave: (ThreadConfig) -> Unit,
    availableModes: List<ThreadPresentationMode> = emptyList(),
    selectedMode: ThreadPresentationMode = ThreadPresentationMode.Gui,
    onModeSelected: (String) -> Unit = {},
    availableMcpServers: List<Pair<String, Boolean>> = emptyList(),
) {
    var draft by remember(configuration, catalog) {
        mutableStateOf(catalog.normalize(configuration))
    }
    var modelQuery by rememberSaveable { mutableStateOf("") }
    var showCrewPicker by rememberSaveable { mutableStateOf(false) }
    val savedCrews = LocalSavedCrews.current
    val crewJson = draft.crew as? JsonObject
    val currentCrewId = (crewJson?.get("crewId") as? JsonPrimitive)?.content
    val currentCrewName = (crewJson?.get("name") as? JsonPrimitive)?.content
    val colors = PoracodeTheme.colors
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.home_quick_compose_controls),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                catalog.agentLabel,
                style = PoracodeTextStyles.rowDescription,
                color = colors.muted,
                modifier = Modifier.padding(start = 4.dp),
            )
            if (savedCrews.isNotEmpty() || draft.crew != null) {
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    PoracodeActionButton(
                        label = currentCrewName?.takeIf(String::isNotBlank)
                            ?: stringResource(R.string.crews_title),
                        variant = PoracodeButtonVariant.Outlined,
                        enabled = enabled,
                        onClick = { showCrewPicker = true },
                        modifier = Modifier.weight(1f),
                    )
                    if (draft.crew != null) {
                        TextButton(
                            onClick = { draft = draft.copy(crew = null) },
                            enabled = enabled,
                        ) {
                            Text(stringResource(R.string.crews_clear_selection))
                        }
                    }
                }
            }
            if (showCrewPicker) {
                SavedCrewPickerSheet(
                    crews = savedCrews,
                    selectedCrewId = currentCrewId,
                    onSelect = { crew ->
                        draft = if (crew == null) {
                            draft.copy(crew = null)
                        } else {
                            draft.copy(
                                model = crew.lead.model,
                                effort = crew.lead.effort,
                                fast = crew.lead.fast,
                                crew = crew.toThreadBindingJson(),
                            )
                        }
                        showCrewPicker = false
                    },
                    onDismiss = { showCrewPicker = false },
                )
            }
            if (availableModes.size > 1) {
                PoracodeChoiceSection(
                    label = stringResource(R.string.home_quick_compose_presentation),
                    options = homeQuickComposePresentationOptions(availableModes).map {
                        PoracodeChoiceOption(it.id, it.label)
                    },
                    selectedId = selectedMode.wireValue,
                    onSelect = onModeSelected,
                )
            }
            PoracodeSectionLabel(stringResource(R.string.rich_chat_model))
            val modelOptions = catalog.models.map { option ->
                PoracodeChoiceOption(option.id, option.label, option.modelDescription)
            }
            if (modelOptions.size > 6) {
                PoracodeTextField(
                    value = modelQuery,
                    onValueChange = { modelQuery = it },
                    placeholder = { Text(stringResource(R.string.rich_chat_search_models)) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            val visibleModels = if (modelQuery.isBlank()) {
                modelOptions
            } else {
                modelOptions.filter { it.label.contains(modelQuery, ignoreCase = true) }
            }
            PoracodeOptionList(
                options = visibleModels,
                selectedId = catalog.displaySelectionId(draft),
                onSelect = { draft = catalog.applyModel(draft, it) },
            )

            catalog.selectorMenus(draft).forEach { selector ->
                PoracodeChoiceSection(
                    label = modelFamilySelectorLabel(selector.labelKey),
                    options = selector.options.map { option ->
                        PoracodeChoiceOption(option.id, option.label)
                    },
                    selectedId = selector.selectionId,
                    onSelect = { draft = catalog.applySelector(draft, selector.selectorId, it) },
                )
            }

            val efforts = catalog.effortOptions(draft.model)
            if (efforts.size > 1) {
                PoracodeChoiceSection(
                    label = stringResource(R.string.rich_chat_effort),
                    options = efforts.map { PoracodeChoiceOption(it.id, it.label, it.modelDescription) },
                    selectedId = catalog.displayEffort(draft) ?: catalog.defaultEffort(draft.model) ?: efforts.first().id,
                    onSelect = { draft = catalog.applyEffort(draft, it) },
                )
            }
            val contexts = catalog.contextOptions(draft.model)
            if (contexts.size > 1) {
                PoracodeChoiceSection(
                    label = stringResource(R.string.rich_chat_context),
                    options = contexts.map { PoracodeChoiceOption(it.id, it.label, it.modelDescription) },
                    selectedId = draft.contextSize ?: catalog.defaultContext(draft.model) ?: contexts.first().id,
                    onSelect = { draft = draft.copy(contextSize = it) },
                )
            }
            if (catalog.supportsFast(draft.model)) {
                PoracodeToggleRow(
                    label = stringResource(R.string.rich_chat_fast_mode),
                    checked = catalog.displayFast(draft) == true,
                ) { draft = catalog.applyFast(draft, it) }
            }
            if (catalog.supportsThinking(draft.model)) {
                PoracodeToggleRow(
                    label = stringResource(R.string.rich_chat_thinking),
                    checked = draft.thinking == true,
                ) { draft = draft.copy(thinking = it) }
            }
            if (catalog.supportsWorkflows(draft.model)) {
                PoracodeToggleRow(
                    label = catalog.workflowLabel ?: stringResource(R.string.rich_chat_workflows),
                    checked = draft.workflows == true,
                ) { draft = draft.copy(workflows = it) }
            }
            if (catalog.modes.size > 1) {
                PoracodeChoiceSection(
                    label = stringResource(R.string.rich_chat_mode),
                    options = catalog.modes.map { PoracodeChoiceOption(it.id, it.label, it.modelDescription) },
                    selectedId = draft.mode ?: catalog.modes.first().id,
                    onSelect = { draft = draft.copy(mode = it) },
                )
            }
            PermissionModeSection(
                modes = catalog.permissionModes,
                options = catalog.approvalPolicies.map {
                    PoracodeChoiceOption(it.id, it.label, it.modelDescription)
                },
                configuration = draft,
                onChange = { draft = it },
            )

            PoracodeSheetDivider()
            PoracodeSectionLabel(stringResource(R.string.rich_chat_plugins))
            PoracodeToggleRow(
                label = stringResource(R.string.rich_chat_browser_mcp),
                checked = draft.browserMcp == true,
            ) { draft = draft.copy(browserMcp = it) }
            PoracodeToggleRow(
                label = stringResource(R.string.rich_chat_crossagent_mcp),
                checked = draft.crossagentMcp == true,
            ) { draft = draft.copy(crossagentMcp = it) }
            PoracodeToggleRow(
                label = stringResource(R.string.rich_chat_chrome_mcp),
                checked = draft.chromeMcp == true,
            ) { draft = draft.copy(chromeMcp = it) }
            PoracodeToggleRow(
                label = stringResource(R.string.rich_chat_computer_use),
                checked = draft.computerUse == true,
            ) { draft = draft.copy(computerUse = it) }

            PoracodeSectionLabel(stringResource(R.string.rich_chat_mcp_servers))
            val mcpOverrides = draft.mcpServerOverrides.orEmpty()
            val mergedMcpEntries = remember(availableMcpServers, mcpOverrides) {
                val base = linkedMapOf<String, Boolean>()
                availableMcpServers.forEach { (serverId, defaultEnabled) ->
                    base[serverId] = mcpOverrides[serverId] ?: defaultEnabled
                }
                mcpOverrides.forEach { (serverId, enabledOverride) ->
                    if (serverId !in base) base[serverId] = enabledOverride
                }
                base.entries.sortedBy { it.key.lowercase() }
            }
            if (mergedMcpEntries.isEmpty()) {
                Text(
                    stringResource(R.string.settings_integrations_no_mcp_servers),
                    style = PoracodeTextStyles.rowDescription,
                    color = colors.muted,
                    modifier = Modifier.padding(start = 4.dp),
                )
            } else {
                mergedMcpEntries.forEach { (serverId, serverEnabled) ->
                    PoracodeToggleRow(
                        label = serverId,
                        checked = serverEnabled,
                    ) { next ->
                        draft = draft.copy(mcpServerOverrides = mcpOverrides + (serverId to next))
                    }
                }
            }

            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(top = 4.dp, bottom = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                TextButton(onClick = onDismiss, modifier = Modifier.weight(1f)) {
                    Text(
                        stringResource(R.string.rich_chat_cancel),
                        style = MaterialTheme.typography.labelLarge,
                    )
                }
                PoracodeActionButton(
                    label = stringResource(R.string.rich_chat_save),
                    variant = PoracodeButtonVariant.PrimaryNeutral,
                    enabled = enabled,
                    onClick = { onSave(catalog.normalize(draft)) },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}
