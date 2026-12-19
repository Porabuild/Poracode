package com.poracode.app.ui.richchat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.RemoteThread
import com.poracode.app.model.ThreadConfig
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.crews.SavedCrew
import com.poracode.app.ui.crews.SavedCrewPickerSheet
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun RichChatCrewChip(
    crew: ReadOnlyCrew,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val name = crew.name.ifBlank { stringResource(R.string.rich_chat_crew) }
    val description = "$name, ${stringResource(R.string.rich_chat_crew_helpers_count, crew.helperCount)}"
    PoracodeTagChip(
        text = "$name +${crew.helperCount}",
        icon = PoracodeIcons.Groups,
        enabled = enabled,
        onClick = onClick,
        contentDescription = description,
    )
}

@Composable
internal fun ReadOnlyCrewRosterSheet(
    crew: ReadOnlyCrew,
    leadAgentKind: String,
    leadModel: String,
    leadEffort: String?,
    leadFast: Boolean,
    onDismiss: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = crew.name.ifBlank { stringResource(R.string.rich_chat_crew) },
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(bottom = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            ReadOnlyCrewMember(
                label = stringResource(R.string.rich_chat_crew_lead),
                agentKind = leadAgentKind,
                model = leadModel,
                effort = leadEffort,
                fast = leadFast,
                noEdits = false,
            )
            HorizontalDivider(color = colors.hairlineSoft)
            crew.roles.forEach { role ->
                ReadOnlyCrewMember(
                    label = role.label,
                    agentKind = role.agentKind,
                    model = role.model,
                    effort = role.effort,
                    fast = role.fast,
                    noEdits = role.noEdits,
                )
            }
            Text(
                stringResource(
                    if (crew.crewOnly) R.string.rich_chat_crew_policy_only
                    else R.string.rich_chat_crew_policy_first,
                ),
                style = MaterialTheme.typography.labelMedium,
                color = colors.muted,
            )
        }
    }
}

@Composable
private fun ReadOnlyCrewMember(
    label: String,
    agentKind: String,
    model: String,
    effort: String?,
    fast: Boolean,
    noEdits: Boolean,
) {
    val colors = PoracodeTheme.colors
    val modelLabels = LocalRichChatModelLabels.current
    val resolvedModel = modelLabels[model] ?: model
    val resolvedEffort = effort?.takeIf(String::isNotBlank)?.let(::formatComposerEffortLabel)
    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                label,
                style = MaterialTheme.typography.titleSmall,
                color = colors.foreground,
                modifier = Modifier.weight(1f),
            )
            if (fast) {
                Text(
                    stringResource(R.string.rich_chat_fast_mode),
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.muted,
                )
            }
            if (noEdits) {
                Icon(
                    PoracodeIcons.EditOff,
                    contentDescription = stringResource(R.string.rich_chat_crew_no_edits),
                    modifier = Modifier.size(16.dp),
                    tint = colors.muted,
                )
            }
        }
        Text(
            listOfNotNull(agentKind, resolvedModel, resolvedEffort).joinToString(" · "),
            style = MaterialTheme.typography.bodySmall,
            color = colors.muted,
        )
    }
}

@Composable
internal fun RichChatComposerCrewControl(
    crewPresentation: ReadOnlyCrew?,
    hasStartedSession: Boolean,
    savedCrews: List<SavedCrew>,
    controlsEnabled: Boolean,
    onOpenPicker: () -> Unit,
    onOpenRoster: () -> Unit,
) {
    crewPresentation?.let { crew ->
        RichChatCrewChip(
            crew = crew,
            enabled = controlsEnabled,
            onClick = {
                if (!hasStartedSession && savedCrews.isNotEmpty()) onOpenPicker() else onOpenRoster()
            },
        )
    } ?: if (!hasStartedSession && savedCrews.isNotEmpty()) {
        PoracodeIconButton(
            icon = PoracodeIcons.Groups,
            contentDescription = stringResource(R.string.crews_title),
            enabled = controlsEnabled,
            onClick = onOpenPicker,
            tint = PoracodeTheme.colors.muted,
            iconSize = 18.dp,
        )
    } else Unit
}

@Composable
internal fun RichChatComposerCrewOverlays(
    showRoster: Boolean,
    showPicker: Boolean,
    crewPresentation: ReadOnlyCrew?,
    savedCrews: List<SavedCrew>,
    currentCrewId: String?,
    currentThread: RemoteThread?,
    configuration: ThreadConfig,
    onConfigurationChange: (ThreadConfig) -> Unit,
    onDismissRoster: () -> Unit,
    onDismissPicker: () -> Unit,
) {
    if (showRoster) {
        crewPresentation?.let { crew ->
            ReadOnlyCrewRosterSheet(
                crew = crew,
                leadAgentKind = currentThread?.agentKind.orEmpty(),
                leadModel = configuration.model,
                leadEffort = configuration.effort,
                leadFast = configuration.fast == true,
                onDismiss = onDismissRoster,
            )
        }
    }
    if (showPicker) {
        SavedCrewPickerSheet(
            crews = savedCrews,
            selectedCrewId = currentCrewId,
            onSelect = { crew ->
                onConfigurationChange(
                    if (crew == null) configuration.copy(crew = null)
                    else configuration.copy(
                        model = crew.lead.model,
                        effort = crew.lead.effort,
                        fast = crew.lead.fast,
                        crew = crew.toThreadBindingJson(),
                    ),
                )
                onDismissPicker()
            },
            onDismiss = onDismissPicker,
        )
    }
}
