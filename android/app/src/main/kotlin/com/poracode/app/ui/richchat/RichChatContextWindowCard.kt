package com.poracode.app.ui.richchat

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.chat.RichContextUsage
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * Filters out a single synthesized `"used"` total row so the expanded Context window
 * card never duplicates the top `{used} used · {limit} limit` headline. Real provider
 * breakdown categories (multi-entry or named) are preserved verbatim.
 */
internal fun displayContextBreakdown(
    summary: RuntimeContextSummary,
): List<RuntimeContextBreakdownRow> {
    val rows = summary.breakdown
    if (rows.isEmpty()) return emptyList()
    if (rows.size == 1) {
        val sole = rows.first()
        val isSynthesizedUsed = sole.id == "used" ||
            sole.providerLabel == null ||
            (summary.usedTokens != null && sole.tokens == summary.usedTokens &&
                sole.providerLabel.equals("used", ignoreCase = true))
        if (isSynthesizedUsed) return emptyList()
    }
    return rows
}

/**
 * Desktop-parity Context window card (`ThreadContextWindowDock` + `ThreadContextDock`):
 * - In the Right Panel Thread Info tab (`collapsible = true`), stays mounted even before
 *   the provider reports token usage and defaults to collapsed with a mini progress ring + `%`
 *   (or `—`) in the header. When expanded, hides the header summary so `%` is never duplicated.
 * - Expanded body shows `{used} used · {limit} limit` + `{percent}%`, a 4dp semantic bar
 *   (`dockTone`), and hairline-divided breakdown rows only when real categories are reported.
 */
@Composable
internal fun RichChatContextWindowCard(
    usage: RichContextUsage?,
    modifier: Modifier = Modifier,
    threadId: String = "",
    collapsible: Boolean = true,
    onDismiss: (() -> Unit)? = null,
    showUsedLimitFooter: Boolean = false,
) {
    val summary = RuntimeContextUsageLogic.summarize(usage)
    if (!collapsible) {
        if (summary == null) return
        RichChatContextWindowCardContent(
            summary = summary,
            modifier = modifier,
            onDismiss = onDismiss,
            showUsedLimitFooter = showUsedLimitFooter,
        )
        return
    }
    val colors = PoracodeTheme.colors
    var expanded by rememberSaveable(threadId) { mutableStateOf(false) }
    val percent = summary?.percent?.coerceIn(0, 100)
    val headerToneColor = contextUsageToneColor(summary?.indicatorTone ?: RuntimeContextTone.Unknown)

    PoracodeCard(modifier = modifier) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clickable(role = Role.Button, onClick = { expanded = !expanded }),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                PoracodeIcons.DataUsage,
                contentDescription = null,
                modifier = Modifier.size(15.dp),
                tint = colors.muted,
            )
            Text(
                stringResource(R.string.rich_chat_context_window_title),
                style = PoracodeTextStyles.sheetTitle,
                color = colors.foreground,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Spacer(Modifier.weight(1f))
            if (!expanded) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    ContextUsageMiniRing(percent = percent, activeColor = headerToneColor)
                    Text(
                        text = percent?.let { stringResource(R.string.runtime_context_percent, it) } ?: "—",
                        style = PoracodeTextStyles.monoMeta.copy(
                            fontWeight = if (summary?.indicatorTone == RuntimeContextTone.Warning ||
                                summary?.indicatorTone == RuntimeContextTone.Danger
                            ) FontWeight.Medium else FontWeight.Normal,
                        ),
                        color = if (percent != null) headerToneColor else colors.muted,
                        maxLines = 1,
                    )
                }
            }
            Icon(
                if (expanded) PoracodeIcons.ExpandMore else PoracodeIcons.KeyboardArrowRight,
                contentDescription = null,
                modifier = Modifier.size(14.dp),
                tint = colors.muted,
            )
        }
        AnimatedVisibility(visible = expanded) {
            Column(
                modifier = Modifier.padding(top = 4.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (summary != null) {
                    ContextWindowExpandedBody(summary = summary, showUsedLimitFooter = showUsedLimitFooter)
                } else {
                    Text(
                        stringResource(R.string.runtime_context_provider_unreported),
                        style = PoracodeTextStyles.rowDescription,
                        color = colors.muted,
                    )
                }
            }
        }
    }
}

@Composable
internal fun RichChatContextWindowCardContent(
    summary: RuntimeContextSummary,
    modifier: Modifier = Modifier,
    onDismiss: (() -> Unit)? = null,
    showUsedLimitFooter: Boolean = false,
) {
    val colors = PoracodeTheme.colors
    PoracodeCard(
        modifier = modifier,
        title = stringResource(R.string.rich_chat_context_window_title),
        icon = PoracodeIcons.DataUsage,
        trailing = if (onDismiss != null) {
            {
                PoracodeIconButton(
                    icon = PoracodeIcons.Close,
                    contentDescription = stringResource(R.string.runtime_context_hide_details),
                    onClick = onDismiss,
                    tint = colors.muted,
                    iconSize = 16.dp,
                )
            }
        } else null,
    ) {
        ContextWindowExpandedBody(summary = summary, showUsedLimitFooter = showUsedLimitFooter)
    }
}

@Composable
private fun ContextWindowExpandedBody(
    summary: RuntimeContextSummary,
    showUsedLimitFooter: Boolean,
) {
    val colors = PoracodeTheme.colors
    val percent = summary.percent?.coerceIn(0, 100)
    val barColor = contextUsageToneColor(summary.dockTone)
    val usedLabel = summary.usedTokens?.let { localizedCompactTokenCount(it) }
        ?: stringResource(R.string.runtime_context_unknown)
    val maxLabel = localizedCompactTokenCount(summary.maxTokens)
    val usedPart = stringResource(R.string.runtime_context_used_value, usedLabel)
    val limitPart = stringResource(R.string.runtime_context_limit_value, maxLabel)
    val headline = percent?.let { stringResource(R.string.runtime_context_percent_full, it) }
        ?: stringResource(R.string.runtime_context_label)
    val summaryDescription = stringResource(R.string.runtime_context_summary, headline, "$usedPart · $limitPart")
    val visibleBreakdown = displayContextBreakdown(summary)

    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            modifier = Modifier.weight(1f),
            horizontalArrangement = Arrangement.spacedBy(5.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                usedPart,
                style = PoracodeTextStyles.monoMeta.copy(fontWeight = FontWeight.Medium),
                color = colors.foreground,
                maxLines = 1,
            )
            Text("·", style = PoracodeTextStyles.monoMeta, color = colors.muted.copy(alpha = 0.6f))
            Text(
                limitPart,
                style = PoracodeTextStyles.monoMeta,
                color = colors.muted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (percent != null) {
            Text(
                stringResource(R.string.runtime_context_percent, percent),
                style = PoracodeTextStyles.monoMeta.copy(fontWeight = FontWeight.Medium),
                color = barColor,
                maxLines = 1,
            )
        }
    }
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .height(4.dp)
            .clip(CircleShape)
            .background(colors.default)
            .semantics { contentDescription = summaryDescription },
    ) {
        if (percent != null && percent > 0) {
            Box(
                modifier = Modifier
                    .fillMaxWidth((percent / 100f).coerceIn(0.02f, 1f))
                    .height(4.dp)
                    .clip(CircleShape)
                    .background(barColor),
            )
        }
    }
    if (visibleBreakdown.isNotEmpty()) {
        Column(Modifier.fillMaxWidth()) {
            visibleBreakdown.forEachIndexed { index, entry ->
                if (index > 0) HorizontalDivider(color = colors.hairlineSoft)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 4.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        entry.providerLabel ?: stringResource(R.string.runtime_context_used),
                        style = PoracodeTextStyles.rowDescription,
                        color = colors.muted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Text(
                        "%,d".format(entry.tokens),
                        style = PoracodeTextStyles.monoMeta.copy(fontWeight = FontWeight.Medium),
                        color = colors.foreground,
                    )
                }
            }
        }
    } else if (summary.usedTokens == null) {
        Text(
            stringResource(R.string.runtime_context_provider_unreported),
            style = PoracodeTextStyles.rowDescription,
            color = colors.muted,
        )
    }
    if (showUsedLimitFooter && visibleBreakdown.isNotEmpty()) {
        HorizontalDivider(color = colors.hairlineSoft)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(usedPart, style = PoracodeTextStyles.rowMeta, color = colors.muted)
            Text(limitPart, style = PoracodeTextStyles.rowMeta, color = colors.muted)
        }
    }
}

@Composable
private fun ContextUsageMiniRing(
    percent: Int?,
    activeColor: Color,
    modifier: Modifier = Modifier,
) {
    val trackColor = PoracodeTheme.colors.foreground.copy(alpha = 0.16f)
    Canvas(modifier.size(16.dp)) {
        val strokeWidth = 2.dp.toPx()
        val stroke = Stroke(width = strokeWidth, cap = StrokeCap.Round)
        drawArc(
            color = trackColor,
            startAngle = 0f,
            sweepAngle = 360f,
            useCenter = false,
            style = stroke,
        )
        if (percent != null && percent > 0) {
            drawArc(
                color = activeColor,
                startAngle = -90f,
                sweepAngle = (percent.coerceIn(0, 100) / 100f) * 360f,
                useCenter = false,
                style = stroke,
            )
        }
    }
}

@Composable
internal fun localizedCompactTokenCount(tokens: Long): String {
    val count = RuntimeContextUsageLogic.compactTokenCount(tokens)
    return when (count.unit) {
        RuntimeTokenUnit.Exact -> count.value
        RuntimeTokenUnit.Thousand -> stringResource(
            R.string.runtime_context_compact_thousands,
            count.value,
        )
        RuntimeTokenUnit.Million -> stringResource(
            R.string.runtime_context_compact_millions,
            count.value,
        )
    }
}

@Composable
internal fun contextUsageToneColor(tone: RuntimeContextTone): Color {
    val colors = PoracodeTheme.colors
    return when (tone) {
        RuntimeContextTone.Danger -> colors.danger
        RuntimeContextTone.Warning -> colors.warning
        RuntimeContextTone.Unknown,
        RuntimeContextTone.Normal,
        -> colors.foreground
    }
}
