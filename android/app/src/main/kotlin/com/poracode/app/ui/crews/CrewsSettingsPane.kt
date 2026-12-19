package com.poracode.app.ui.crews

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.settings.HostSettingsPatch
import com.poracode.app.session.replay.HostReplayCacheUi
import com.poracode.app.session.settings.SettingsHostInformationEntry
import com.poracode.app.session.settings.SettingsInformationSlot
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.ModelVisibility
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetAction
import com.poracode.app.ui.settings.SettingsFailure
import com.poracode.app.ui.settings.SettingsLoading
import com.poracode.app.ui.settings.SettingsMutationState
import com.poracode.app.ui.settings.SettingsUiAccess
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import java.util.UUID
import kotlinx.serialization.json.JsonObject

internal val LocalSavedCrews = staticCompositionLocalOf<List<SavedCrew>> { emptyList() }

@Composable
internal fun CrewsSettingsPane(
    entry: SettingsHostInformationEntry?,
    access: SettingsUiAccess,
    mutation: SettingsMutationState,
    replayCache: HostReplayCacheUi,
    onSave: (HostSettingsPatch) -> Unit,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val snapshot = entry?.settings
    val hiddenModels = snapshot?.settings?.get("hiddenModels") as? JsonObject
    val crossagentHiddenModels = snapshot?.settings?.get("crossagentHiddenModels") as? JsonObject
    val loading = SettingsInformationSlot.Settings in entry?.loading.orEmpty()
    val failure = entry?.failures?.get(SettingsInformationSlot.Settings)
    if (snapshot == null && failure == null && access.canRead) {
        SettingsLoading(stringResource(R.string.settings_loading_preferences))
        return
    }
    val crews = remember(snapshot) { SavedCrew.decodeAll(snapshot) }
    val agents = remember(replayCache) {
        (replayCache.agentWindowsStatuses + replayCache.agentWslStatuses + replayCache.agentMergedStatuses.values)
            .distinctBy { it.kind }
            .filter { it.installed }
    }
    val canWrite = access.canWrite && !mutation.settingsSaving
    val canCreateCrew = remember(agents, hiddenModels, crossagentHiddenModels) {
        val hasVisibleLead = agents.any { agent ->
            val hidden = ModelVisibility.hiddenModelIds(
                agent.capabilities,
                hiddenModels,
                agent.kind,
                ModelVisibility.declaredGuiVariant(agent),
            )
            firstVisibleModelId(agent, hidden) != null
        }
        val hasVisibleHelper = agents.any { agent ->
            firstVisibleModelId(
                agent,
                ModelVisibility.helperHiddenModelIds(
                    hiddenModels,
                    crossagentHiddenModels,
                    agent.kind,
                ),
            ) != null
        }
        hasVisibleLead && hasVisibleHelper
    }
    var editing by remember { mutableStateOf<SavedCrew?>(null) }
    var isCreating by remember { mutableStateOf(false) }
    var showTemplates by remember { mutableStateOf(false) }
    var pendingDelete by remember { mutableStateOf<SavedCrew?>(null) }

    val defaultCrewName = stringResource(R.string.crews_default_name)
    val defaultRoleName = stringResource(R.string.crews_default_role)
    val templateCustomName = stringResource(R.string.crews_template_custom)
    val templateReviewName = stringResource(R.string.crews_template_code_review)
    val templatePlanBuildName = stringResource(R.string.crews_template_plan_build)
    val templateResearchName = stringResource(R.string.crews_template_research)

    LazyColumn(
        modifier = modifier.fillMaxSize().padding(horizontal = 16.dp),
        contentPadding = PaddingValues(vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (loading || mutation.settingsSaving) {
            item(key = "loading") { LinearProgressIndicator(Modifier.fillMaxWidth()) }
        }
        if (failure != null) {
            item(key = "failure") { SettingsFailure(failure, onRetry) }
        }
        item(key = "header") {
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    stringResource(R.string.crews_description),
                    style = MaterialTheme.typography.bodySmall,
                    color = PoracodeTheme.colors.muted,
                    modifier = Modifier.weight(1f),
                )
                PoracodeActionButton(
                    label = stringResource(R.string.crews_new),
                    icon = PoracodeIcons.Add,
                    variant = PoracodeButtonVariant.Tonal,
                    enabled = canWrite && crews.size < SavedCrew.MAX_SAVED_CREWS && canCreateCrew,
                    onClick = { showTemplates = true },
                )
            }
        }
        if (crews.isEmpty()) {
            item(key = "empty") {
                EmptyStateView(
                    stringResource(R.string.crews_empty_title),
                    stringResource(R.string.crews_empty_description),
                )
            }
        } else {
            items(crews, key = { it.id }) { crew ->
                SavedCrewCard(
                    crew = crew,
                    agents = agents,
                    canWrite = canWrite,
                    canDuplicate = canWrite && crews.size < SavedCrew.MAX_SAVED_CREWS,
                    onEdit = {
                        editing = crew
                        isCreating = false
                    },
                    onToggleFavorite = {
                        val next = crews.map {
                            if (it.id == crew.id) it.copy(favorite = !it.favorite, updatedAt = System.currentTimeMillis())
                            else it
                        }
                        onSave(SavedCrew.encodePatch(next))
                    },
                    onDuplicate = {
                        val copy = crew.copy(
                            id = "crew-${UUID.randomUUID().toString().take(8)}",
                            name = "${crew.name} (copy)".take(SavedCrew.MAX_NAME_LENGTH),
                            favorite = false,
                            updatedAt = System.currentTimeMillis(),
                        )
                        onSave(SavedCrew.encodePatch(crews + copy))
                    },
                    onDelete = {
                        pendingDelete = crew
                    },
                )
            }
        }
    }

    if (showTemplates) {
        fun startFromTemplate(template: CrewTemplateKind, title: String) {
            showTemplates = false
            SavedCrew.createFromTemplate(
                template = template,
                agents = agents,
                templateName = title,
                defaultRoleLabel = defaultRoleName,
                hiddenModels = hiddenModels,
                crossagentHiddenModels = crossagentHiddenModels,
            )?.let {
                editing = it
                isCreating = true
            }
        }
        PoracodeSheet(
            onDismissRequest = { showTemplates = false },
            title = stringResource(R.string.crews_templates_title),
        ) {
            PoracodeSheetAction(
                label = templateCustomName,
                icon = PoracodeIcons.Add,
                onClick = { startFromTemplate(CrewTemplateKind.Custom, defaultCrewName) },
            )
            PoracodeSheetAction(
                label = templateReviewName,
                icon = PoracodeIcons.Checklist,
                onClick = { startFromTemplate(CrewTemplateKind.CodeReview, templateReviewName) },
            )
            PoracodeSheetAction(
                label = templatePlanBuildName,
                icon = PoracodeIcons.AutoAwesome,
                onClick = { startFromTemplate(CrewTemplateKind.PlanBuild, templatePlanBuildName) },
            )
            PoracodeSheetAction(
                label = templateResearchName,
                icon = PoracodeIcons.Search,
                onClick = { startFromTemplate(CrewTemplateKind.Research, templateResearchName) },
            )
        }
    }

    pendingDelete?.let { target ->
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            title = { Text(stringResource(R.string.crews_delete_title)) },
            text = { Text(stringResource(R.string.crews_delete_message, target.name)) },
            confirmButton = {
                PoracodeActionButton(
                    label = stringResource(R.string.thread_lifecycle_delete),
                    variant = PoracodeButtonVariant.DangerOutlined,
                    onClick = {
                        pendingDelete = null
                        onSave(SavedCrew.encodePatch(crews.filterNot { it.id == target.id }))
                    },
                )
            },
            dismissButton = {
                TextButton(onClick = { pendingDelete = null }) {
                    Text(stringResource(R.string.git_cancel))
                }
            },
        )
    }

    editing?.let { target ->
        SavedCrewEditorSheet(
            initial = target,
            agents = agents,
            hiddenModels = hiddenModels,
            crossagentHiddenModels = crossagentHiddenModels,
            onDismiss = { editing = null },
            onSave = { updated ->
                val stamped = updated.copy(updatedAt = System.currentTimeMillis())
                val next = if (isCreating || crews.none { it.id == stamped.id }) {
                    crews + stamped
                } else {
                    crews.map { if (it.id == stamped.id) stamped else it }
                }
                editing = null
                onSave(SavedCrew.encodePatch(next))
            },
        )
    }
}

@Composable
private fun SavedCrewCard(
    crew: SavedCrew,
    agents: List<AgentStatusEntry> = emptyList(),
    canWrite: Boolean,
    canDuplicate: Boolean,
    onEdit: () -> Unit,
    onToggleFavorite: () -> Unit,
    onDuplicate: () -> Unit,
    onDelete: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    PoracodeCard {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    crew.name,
                    style = PoracodeTextStyles.sheetTitle,
                    color = colors.foreground,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    "${crewMemberDisplaySummary(crew.lead.agentKind, crew.lead.model, agents)} · ${stringResource(R.string.rich_chat_crew_helpers_count, crew.helperCount)}",
                    style = PoracodeTextStyles.rowDescription,
                    color = colors.muted,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    stringResource(
                        if (crew.policy == CrewPolicy.CrewOnly) R.string.rich_chat_crew_policy_only
                        else R.string.rich_chat_crew_policy_first,
                    ),
                    style = PoracodeTextStyles.rowMeta,
                    color = colors.muted,
                )
            }
            PoracodeIconButton(
                icon = PoracodeIcons.Star,
                contentDescription = stringResource(R.string.crews_favorite),
                enabled = canWrite,
                tint = if (crew.favorite) colors.accent else colors.muted,
                onClick = onToggleFavorite,
            )
            PoracodeIconButton(
                icon = PoracodeIcons.Edit,
                contentDescription = stringResource(R.string.crews_edit),
                enabled = canWrite,
                tint = colors.muted,
                onClick = onEdit,
            )
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            PoracodeActionButton(
                label = stringResource(R.string.crews_duplicate),
                variant = PoracodeButtonVariant.Outlined,
                enabled = canDuplicate,
                onClick = onDuplicate,
            )
            PoracodeActionButton(
                label = stringResource(R.string.thread_lifecycle_delete),
                variant = PoracodeButtonVariant.DangerOutlined,
                enabled = canWrite,
                onClick = onDelete,
            )
        }
    }
}

@Composable
internal fun SavedCrewPickerSheet(
    crews: List<SavedCrew>,
    selectedCrewId: String?,
    onSelect: (SavedCrew?) -> Unit,
    onDismiss: () -> Unit,
    agents: List<AgentStatusEntry> = emptyList(),
) {
    val colors = PoracodeTheme.colors
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.crews_title),
    ) {
        Column(
            Modifier.fillMaxWidth().heightIn(max = 460.dp).verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (selectedCrewId != null) {
                PoracodeActionButton(
                    label = stringResource(R.string.crews_clear_selection),
                    variant = PoracodeButtonVariant.Outlined,
                    onClick = { onSelect(null) },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            if (crews.isEmpty()) {
                Text(
                    stringResource(R.string.crews_empty_description),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                )
            } else {
                crews.sortedByDescending { it.favorite }.forEach { crew ->
                    val selected = crew.id == selectedCrewId
                    PoracodeCard {
                        Row(
                            Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Column(Modifier.weight(1f)) {
                                Text(
                                    crew.name,
                                    style = PoracodeTextStyles.sheetTitle,
                                    color = if (selected) colors.accent else colors.foreground,
                                )
                                Text(
                                    "${crewMemberDisplaySummary(crew.lead.agentKind, crew.lead.model, agents)} · ${stringResource(R.string.rich_chat_crew_helpers_count, crew.helperCount)}",
                                    style = PoracodeTextStyles.rowDescription,
                                    color = colors.muted,
                                )
                            }
                            PoracodeActionButton(
                                label = stringResource(
                                    if (selected) R.string.crews_selected else R.string.crews_use,
                                ),
                                variant = PoracodeButtonVariant.Tonal,
                                onClick = { onSelect(crew) },
                            )
                        }
                    }
                }
            }
        }
    }
}
