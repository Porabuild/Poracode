package com.poracode.app.ui.richchat

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.chat.RichContextUsage
import com.poracode.app.model.RemoteGitSummary
import com.poracode.app.ui.components.poracodeFloatingSurface
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * Single sleek floating horizontal chip strip above the thread composer:
 * scrollable leading chips (worktree git diff + active runtime status pills)
 * paired with a compact context progress ring + `%` pill and provider usage ring trailing.
 */
@Composable
internal fun RichChatCompactInfoRow(
    gitSummary: RemoteGitSummary?,
    contextUsage: RichContextUsage?,
    onGitClick: () -> Unit,
    modifier: Modifier = Modifier,
    threadKey: String = "",
    leadingChips: @Composable RowScope.() -> Unit = {},
    providerUsageControl: @Composable () -> Unit = {},
) {
    val summary = RuntimeContextUsageLogic.summarize(contextUsage)
    val hasGitChanges = gitSummary?.isRepo == true &&
        (gitSummary.totalInsertions != 0 || gitSummary.totalDeletions != 0)
    val percent = summary?.percent

    var usageExpanded by rememberSaveable(threadKey) { mutableStateOf(false) }
    Column(modifier.fillMaxWidth()) {
        Row(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                Modifier
                    .weight(1f)
                    .horizontalScroll(rememberScrollState()),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (hasGitChanges) {
                    GitChangesChip(gitSummary, onGitClick)
                }
                leadingChips()
            }
            if (summary != null) {
                ContextUsageChip(
                    percent = percent,
                    tone = summary.indicatorTone,
                    expanded = usageExpanded,
                    onClick = { usageExpanded = !usageExpanded },
                )
            }
            providerUsageControl()
        }
        if (usageExpanded && summary != null) {
            RichChatContextWindowCardContent(
                summary = summary,
                onDismiss = { usageExpanded = false },
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
            )
        }
    }
}

@Composable
internal fun CompactFloatingStatusChip(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    tint: Color? = null,
) {
    val colors = PoracodeTheme.colors
    val contentTint = tint ?: colors.foreground
    Row(
        modifier = modifier
            .heightIn(min = 32.dp)
            .poracodeFloatingSurface(shape = RoundedCornerShape(16.dp))
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        if (icon != null) {
            Icon(
                icon,
                contentDescription = null,
                tint = tint ?: colors.muted,
                modifier = Modifier.size(13.dp),
            )
        }
        Text(
            label,
            style = PoracodeTextStyles.rowMeta,
            color = contentTint,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun GitChangesChip(summary: RemoteGitSummary, onClick: () -> Unit) {
    val colors = PoracodeTheme.colors
    val added = summary.totalInsertions
    val deleted = summary.totalDeletions
    val label = buildString {
        if (added > 0) append("+$added ")
        if (deleted > 0) append("−$deleted")
    }.trim()
    Row(
        Modifier
            .heightIn(min = 32.dp)
            .poracodeFloatingSurface(shape = RoundedCornerShape(16.dp))
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 10.dp)
            .semantics { contentDescription = label },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Icon(
            PoracodeIcons.AccountTree,
            contentDescription = null,
            tint = colors.muted,
            modifier = Modifier.size(14.dp),
        )
        if (added > 0) {
            Text(
                "+$added",
                color = colors.success,
                style = PoracodeTextStyles.monoSummary,
            )
        }
        if (deleted > 0) {
            Text(
                "−$deleted",
                color = colors.danger,
                style = PoracodeTextStyles.monoSummary,
            )
        }
    }
}

@Composable
private fun ContextUsageChip(
    percent: Int?,
    tone: RuntimeContextTone,
    expanded: Boolean,
    onClick: () -> Unit,
) {
    val description = percent?.let { stringResource(R.string.runtime_context_percent, it) }
        ?: stringResource(R.string.runtime_context_label)
    val toggle = stringResource(
        if (expanded) R.string.runtime_context_hide_details
        else R.string.runtime_context_show_details,
    )
    val tint = contextUsageToneColor(tone)
    Row(
        Modifier
            .heightIn(min = 32.dp)
            .poracodeFloatingSurface(shape = CircleShape)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics {
                contentDescription = toggle
                stateDescription = description
            }
            .padding(horizontal = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        ContextUsageMiniRing(
            percent = percent?.coerceIn(0, 100),
            activeColor = tint,
            modifier = Modifier.size(14.dp),
        )
        Text(description, style = PoracodeTextStyles.monoSummary, color = tint)
    }
}
