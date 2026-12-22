package com.poracode.app.ui.richchat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ThreadConfig
import com.poracode.app.ui.components.ProviderInitialTile
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * Provider and model summary inside the composer toolbar (the PWA's
 * `poracode-composer-model-control`): provider initial, model, and a chevron.
 */
@Composable
internal fun ComposerModelControl(
    summary: String,
    providerLabel: String,
    enabled: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    compact: Boolean = false,
) {
    val colors = PoracodeTheme.colors
    val description = stringResource(R.string.rich_chat_composer_controls_summary, summary)
    Row(
        modifier
            .then(if (compact) Modifier.widthIn(max = 132.dp) else Modifier)
            .heightIn(min = 32.dp)
            .clip(RoundedCornerShape(PoracodeRadius.chip))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = description }
            .padding(horizontal = if (compact) 6.dp else 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        ProviderInitialTile(providerLabel)
        Text(
            summary,
            style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
            color = if (enabled) colors.foreground else colors.muted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
        )
        Icon(
            PoracodeIcons.ExpandMore,
            contentDescription = null,
            modifier = Modifier.size(14.dp),
            tint = colors.muted,
        )
    }
}

/**
 * Direct inline composer pills for wide/tablet viewports (Effort, Fast, Permission, Plan),
 * avoiding an extra controls sheet round-trip on spacious screens.
 */
@Composable
internal fun RichChatWideComposerPills(
    catalog: RichChatComposerControlCatalog,
    configuration: ThreadConfig,
    enabled: Boolean,
    onOpenControls: (RichChatComposerControlsFocus?) -> Unit,
    onConfigurationChange: (ThreadConfig) -> Unit,
    modifier: Modifier = Modifier,
) {
    val effortOptions = catalog.effortOptions(configuration.model)
    val currentEffort = catalog.displayEffort(configuration)
    val supportsFast = catalog.supportsFast(configuration.model)
    val permissionLabel = configuration.approvalPolicy
        ?.let { id -> catalog.approvalPolicies.firstOrNull { it.id == id }?.label }
        ?: catalog.modes.firstOrNull { it.id == configuration.mode }?.label

    Row(
        modifier = modifier,
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        if (effortOptions.isNotEmpty() && !currentEffort.isNullOrBlank()) {
            ComposerInlinePill(
                label = catalog.effortLabel(configuration.model, currentEffort),
                enabled = enabled,
                onClick = { onOpenControls(null) },
            )
        }
        if (supportsFast) {
            val fastEnabled = catalog.displayFast(configuration) == true
            ComposerInlinePill(
                label = stringResource(R.string.rich_chat_fast_short),
                icon = PoracodeIcons.Zap,
                selected = fastEnabled,
                enabled = enabled,
                onClick = { onConfigurationChange(catalog.applyFast(configuration, !fastEnabled)) },
            )
        }
        if (!permissionLabel.isNullOrBlank() && configuration.mode != "plan") {
            ComposerInlinePill(
                label = permissionLabel,
                icon = PoracodeIcons.Security,
                enabled = enabled,
                onClick = { onOpenControls(RichChatComposerControlsFocus.MODE) },
            )
        }
        if (configuration.mode == "plan") {
            PlanModeRemovablePill(
                enabled = enabled,
                onRemove = {
                    val fallbackMode = catalog.modes.firstOrNull { it.id != "plan" }?.id
                    onConfigurationChange(configuration.copy(mode = fallbackMode))
                },
            )
        }
    }
}

/** Removable Plan-mode pill rendered whenever the thread composer is in Plan mode. */
@Composable
internal fun PlanModeRemovablePill(
    enabled: Boolean,
    onRemove: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    val shape = RoundedCornerShape(PoracodeRadius.chip)
    val removeLabel = stringResource(R.string.rich_chat_remove_plan_mode)
    Row(
        modifier = modifier
            .heightIn(min = 32.dp)
            .clip(shape)
            .background(colors.accentSoft)
            .border(1.dp, colors.accent.copy(alpha = 0.4f), shape)
            .clickable(enabled = enabled, role = Role.Button, onClickLabel = removeLabel, onClick = onRemove)
            .padding(horizontal = 8.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Icon(PoracodeIcons.Checklist, contentDescription = null, modifier = Modifier.size(13.dp), tint = colors.accent)
        Text(
            stringResource(R.string.rich_chat_plan_mode),
            style = PoracodeTextStyles.rowMeta.copy(fontWeight = FontWeight.Medium),
            color = colors.accent,
            maxLines = 1,
        )
        Icon(
            PoracodeIcons.Close,
            contentDescription = removeLabel,
            modifier = Modifier.size(12.dp),
            tint = colors.accent,
        )
    }
}

@Composable
private fun ComposerInlinePill(
    label: String,
    enabled: Boolean,
    onClick: () -> Unit,
    icon: ImageVector? = null,
    selected: Boolean = false,
) {
    val colors = PoracodeTheme.colors
    val shape = RoundedCornerShape(PoracodeRadius.chip)
    val bg = if (selected) colors.foreground else colors.paneControl.copy(alpha = 0.65f)
    val borderColor = if (selected) colors.foreground else colors.hairlineSoft
    val fg = when {
        !enabled -> colors.muted
        selected -> colors.background
        else -> colors.foreground
    }
    Row(
        modifier = Modifier
            .heightIn(min = 32.dp)
            .clip(shape)
            .background(bg)
            .border(1.dp, borderColor, shape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 8.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        if (icon != null) {
            Icon(icon, contentDescription = null, modifier = Modifier.size(13.dp), tint = fg)
        }
        Text(
            label,
            style = PoracodeTextStyles.rowMeta.copy(fontWeight = FontWeight.Medium),
            color = fg,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/** Secondary 36 dp circle in the composer toolbar for stop and resume. */
@Composable
internal fun ComposerCircleAction(
    icon: ImageVector,
    label: String,
    enabled: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    Box(
        modifier
            .minimumInteractiveComponentSize()
            .size(36.dp)
            .clip(CircleShape)
            .background(if (enabled) colors.foreground else colors.default.copy(alpha = 0.6f))
            .clickable(enabled = enabled, role = Role.Button, onClickLabel = label, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            icon,
            contentDescription = label,
            modifier = Modifier.size(16.dp),
            tint = if (enabled) colors.background else colors.muted.copy(alpha = 0.6f),
        )
    }
}
