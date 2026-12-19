package com.poracode.app.ui.settingsintegrations

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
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
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.protocol.settingsintegrations.MarketplaceInstallRequest
import com.poracode.app.protocol.settingsintegrations.MarketplaceRequest
import com.poracode.app.protocol.settingsintegrations.MarketplaceSort
import com.poracode.app.protocol.settingsintegrations.MarketplaceSkill
import com.poracode.app.protocol.settingsintegrations.SkillEntry
import com.poracode.app.protocol.settingsintegrations.SkillImportItem
import com.poracode.app.protocol.settingsintegrations.SkillImportMode
import com.poracode.app.protocol.settingsintegrations.SkillMarketplace
import com.poracode.app.protocol.settingsintegrations.SkillOwner
import com.poracode.app.protocol.settingsintegrations.SkillScope
import com.poracode.app.session.settingsintegrations.SettingsIntegrationsSlot
import com.poracode.app.session.settingsintegrations.SettingsIntegrationsState
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSwitch
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

private enum class SkillStatusFilter { All, Enabled, Disabled }

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun SkillsSettingsPane(
    state: SettingsIntegrationsState,
    access: SettingsIntegrationsAccess,
    globalOwner: SkillOwner,
    projectOwner: SkillOwner?,
    callbacks: SettingsIntegrationsCallbacks,
    modifier: Modifier = Modifier,
) {
    var owner by remember(projectOwner) { mutableStateOf(projectOwner ?: globalOwner) }
    var statusFilter by remember { mutableStateOf(SkillStatusFilter.All) }
    var query by remember { mutableStateOf("") }
    var sort by remember { mutableStateOf(MarketplaceSort.Rank) }
    var pendingDelete by remember { mutableStateOf<SkillEntry?>(null) }
    var viewingSkill by remember { mutableStateOf<SkillEntry?>(null) }
    val skills = state.skills?.skills.orEmpty()
    val filteredSkills = remember(skills, statusFilter) {
        when (statusFilter) {
            SkillStatusFilter.All -> skills
            SkillStatusFilter.Enabled -> skills.filter { it.enabled }
            SkillStatusFilter.Disabled -> skills.filterNot { it.enabled }
        }
    }
    LazyColumn(
        modifier = modifier,
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            FlowRow(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                itemVerticalAlignment = Alignment.CenterVertically,
            ) {
                PoracodeTagChip(
                    text = stringResource(R.string.settings_integrations_global),
                    selected = owner.isGlobal,
                    onClick = { owner = globalOwner; callbacks.onRefreshSkills(globalOwner) },
                )
                if (projectOwner != null) PoracodeTagChip(
                    text = stringResource(R.string.settings_integrations_project),
                    selected = !owner.isGlobal,
                    onClick = { owner = projectOwner; callbacks.onRefreshSkills(projectOwner) },
                )
                PoracodeActionButton(
                    label = stringResource(R.string.settings_integrations_refresh),
                    icon = PoracodeIcons.Refresh,
                    variant = PoracodeButtonVariant.Outlined,
                    enabled = access.canRead && access.online,
                    onClick = { callbacks.onRefreshSkills(owner) },
                )
            }
        }
        if (SettingsIntegrationsSlot.Skills in state.loading) {
            item { LinearProgressIndicator(Modifier.fillMaxWidth()) }
        }
        state.failures[SettingsIntegrationsSlot.Skills]?.let { failure ->
            item { SettingsIntegrationsFailureBanner(failure) }
        }
        item { SectionTitle(stringResource(R.string.settings_integrations_installed_skills)) }
        item(key = "skill-status-filter") {
            FlowRow(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                PoracodeTagChip(
                    text = stringResource(R.string.settings_skills_filter_all),
                    selected = statusFilter == SkillStatusFilter.All,
                    onClick = { statusFilter = SkillStatusFilter.All },
                )
                PoracodeTagChip(
                    text = stringResource(R.string.settings_skills_filter_enabled),
                    selected = statusFilter == SkillStatusFilter.Enabled,
                    onClick = { statusFilter = SkillStatusFilter.Enabled },
                )
                PoracodeTagChip(
                    text = stringResource(R.string.settings_skills_filter_disabled),
                    selected = statusFilter == SkillStatusFilter.Disabled,
                    onClick = { statusFilter = SkillStatusFilter.Disabled },
                )
            }
        }
        if (filteredSkills.isEmpty()) {
            item { EmptyCard(stringResource(R.string.settings_integrations_no_skills)) }
        }
        items(filteredSkills, key = { it.absolutePath }) { skill ->
            SkillCard(
                skill = skill,
                canOperate = access.canOperate && access.online,
                onView = { viewingSkill = skill },
                onEnabled = { callbacks.onSetSkillEnabled(owner, skill, it) },
                onDelete = { pendingDelete = skill },
                onImport = skill.sourcePath?.let { source ->
                    {
                        callbacks.onImportSkill(
                            SkillImportItem(
                                sourcePath = source,
                                mode = SkillImportMode.Copy,
                                destinationScope = if (owner.isGlobal) SkillScope.Global else SkillScope.Project,
                                destinationOwner = owner,
                            ),
                        )
                    }
                },
            )
        }
        item { SectionTitle(stringResource(R.string.settings_integrations_marketplace)) }
        item {
            PoracodeTextField(
                value = query,
                onValueChange = { query = it.take(200) },
                label = { Text(stringResource(R.string.settings_integrations_search_skills)) },
                modifier = Modifier.fillMaxWidth(),
                singleLine = true,
            )
        }
        item {
            FlowRow(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                MarketplaceSort.entries.forEach { option ->
                    PoracodeTagChip(
                        text = sortLabel(option),
                        selected = sort == option,
                        onClick = { sort = option },
                    )
                }
            }
        }
        item {
            PoracodeActionButton(
                label = stringResource(R.string.settings_integrations_search),
                icon = PoracodeIcons.Search,
                variant = PoracodeButtonVariant.Tonal,
                enabled = access.canRead && access.online,
                onClick = {
                    callbacks.onMarketplaceSearch(
                        MarketplaceRequest(SkillMarketplace.SkillsSh, query, sort),
                    )
                },
            )
        }
        if (SettingsIntegrationsSlot.Marketplace in state.loading) {
            item { LinearProgressIndicator(Modifier.fillMaxWidth()) }
        }
        state.failures[SettingsIntegrationsSlot.Marketplace]?.let { failure ->
            item { SettingsIntegrationsFailureBanner(failure) }
        }
        items(state.marketplace?.skills.orEmpty(), key = { it.id }) { skill ->
            MarketplaceCard(skill, access.canOperate && access.online) {
                callbacks.onInstallSkill(
                    MarketplaceInstallRequest(
                        owner = owner,
                        marketplace = skill.marketplace,
                        marketplaceSkillId = skill.id,
                        destinationScope = if (owner.isGlobal) SkillScope.Global else SkillScope.Project,
                    ),
                )
            }
        }
    }
    viewingSkill?.let { skill ->
        val colors = PoracodeTheme.colors
        PoracodeSheet(
            onDismissRequest = { viewingSkill = null },
            title = skill.name,
        ) {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    if (skill.scope == SkillScope.Project) stringResource(R.string.settings_integrations_project)
                    else stringResource(R.string.settings_integrations_global),
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.muted,
                )
                if (skill.description.isNotBlank()) {
                    Text(
                        skill.description,
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.foreground,
                    )
                }
                Text(
                    "${stringResource(R.string.settings_skills_path_label)}: ${skill.absolutePath}",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                )
            }
        }
    }
    pendingDelete?.let { skill ->
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            title = { Text(stringResource(R.string.settings_integrations_delete_title)) },
            text = { Text(stringResource(R.string.settings_integrations_delete_message, skill.name)) },
            confirmButton = {
                PoracodeActionButton(
                    label = stringResource(R.string.settings_integrations_delete),
                    variant = PoracodeButtonVariant.DangerOutlined,
                    onClick = {
                        pendingDelete = null
                        callbacks.onDeleteSkill(owner, skill)
                    },
                )
            },
            dismissButton = {
                TextButton(onClick = { pendingDelete = null }) {
                    Text(stringResource(R.string.settings_integrations_cancel))
                }
            },
        )
    }
}

@Composable
private fun SkillCard(
    skill: SkillEntry,
    canOperate: Boolean,
    onView: () -> Unit,
    onEnabled: (Boolean) -> Unit,
    onDelete: () -> Unit,
    onImport: (() -> Unit)?,
) {
    PoracodeCard(modifier = Modifier.clickable(onClick = onView)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(skill.name, style = MaterialTheme.typography.titleMedium)
                Text(
                    if (skill.scope == SkillScope.Project) stringResource(R.string.settings_integrations_project)
                    else stringResource(R.string.settings_integrations_global),
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            PoracodeSwitch(
                checked = skill.enabled,
                enabled = canOperate && skill.mutable && skill.valid,
                onCheckedChange = onEnabled,
            )
            if (skill.mutable) IconButton(enabled = canOperate, onClick = onDelete) {
                Icon(PoracodeIcons.Delete, stringResource(R.string.settings_integrations_delete))
            }
        }
        if (skill.description.isNotEmpty()) Text(skill.description)
        if (!skill.valid) Text(
            stringResource(R.string.settings_integrations_invalid_skill),
            color = MaterialTheme.colorScheme.error,
        )
        if (onImport != null && skill.importState == "available") {
            PoracodeActionButton(
                label = stringResource(R.string.settings_integrations_import),
                variant = PoracodeButtonVariant.Outlined,
                enabled = canOperate,
                onClick = onImport,
            )
        }
    }
}

@Composable
private fun MarketplaceCard(skill: MarketplaceSkill, enabled: Boolean, onInstall: () -> Unit) {
    PoracodeCard(title = skill.name) {
        skill.description?.let { Text(it) }
        val grade = skill.securityGrade
        if (grade != null) Text(
            stringResource(R.string.settings_integrations_security_grade, grade),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        PoracodeActionButton(
            label = stringResource(R.string.settings_integrations_install),
            variant = PoracodeButtonVariant.Tonal,
            enabled = enabled,
            onClick = onInstall,
        )
    }
}

@Composable
internal fun SectionTitle(value: String) = Text(
    value,
    style = MaterialTheme.typography.titleLarge,
    modifier = Modifier.padding(top = 12.dp).semantics { heading() },
)

@Composable
internal fun EmptyCard(value: String) = PoracodeCard {
    Text(value, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
private fun sortLabel(sort: MarketplaceSort) = stringResource(
    when (sort) {
        MarketplaceSort.Rank -> R.string.settings_integrations_sort_rank
        MarketplaceSort.Stars -> R.string.settings_integrations_sort_stars
        MarketplaceSort.Recent -> R.string.settings_integrations_sort_recent
        MarketplaceSort.Votes -> R.string.settings_integrations_sort_votes
    },
)
