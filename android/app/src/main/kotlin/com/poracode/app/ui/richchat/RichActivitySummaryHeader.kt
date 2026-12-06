package com.poracode.app.ui.richchat

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.SubcomposeLayout
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.theme.PoracodeColors
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import java.util.Locale

/**
 * Collapsed activity summary header. The full category summary (`1 view · 1
 * search · 1 thought`) is measured by its intrinsic width, together with the
 * gap and the trailing progress/chevron slot. When that does not fit, the
 * compact form keeps each category icon and count with a muted separator
 * between pairs, dropping nouns and diff text; pairs wrap only when even that
 * is too wide.
 */
@Composable
internal fun RichActivitySummaryHeader(
    summary: List<ActivitySummarySegment>,
    hasRunningMembers: Boolean,
    expanded: Boolean,
    description: String,
    toggleLabel: String,
    onClick: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    SubcomposeLayout(
        modifier = Modifier
            .minimumInteractiveComponentSize()
            .clip(RoundedCornerShape(8.dp))
            .clickable(role = Role.Button, onClickLabel = toggleLabel, onClick = onClick)
            .semantics(mergeDescendants = true) { contentDescription = description }
            .heightIn(min = 32.dp)
            .padding(horizontal = 8.dp, vertical = 4.dp),
    ) { constraints ->
        val gap = 6.dp.roundToPx()
        val trailing = subcompose(ActivitySummarySlot.Trailing) {
            ActivitySummaryTrailing(
                hasRunningMembers = hasRunningMembers,
                expanded = expanded,
                colors = colors,
            )
        }.first().measure(Constraints())
        val summaryMaxWidth = (constraints.maxWidth - trailing.width - gap).coerceAtLeast(0)
        val full = subcompose(ActivitySummarySlot.Full) {
            ActivitySummaryFull(summary, colors)
        }.first().measure(Constraints())
        val useFull = fullActivitySummaryFits(
            availableWidthPx = constraints.maxWidth,
            fullSummaryWidthPx = full.width,
            trailingWidthPx = trailing.width,
            gapPx = gap,
        )
        val displayed = if (useFull) {
            full
        } else {
            subcompose(ActivitySummarySlot.Compact) {
                ActivitySummaryCompact(summary, colors)
            }.first().measure(Constraints(maxWidth = summaryMaxWidth))
        }

        val width = (displayed.width + gap + trailing.width)
            .coerceIn(constraints.minWidth, constraints.maxWidth)
        val height = maxOf(displayed.height, trailing.height)
            .coerceIn(constraints.minHeight, constraints.maxHeight)
        layout(width, height) {
            displayed.placeRelative(0, ((height - displayed.height) / 2).coerceAtLeast(0))
            trailing.placeRelative(displayed.width + gap, ((height - trailing.height) / 2).coerceAtLeast(0))
        }
    }
}

/** The summary fits only when its intrinsic width plus the gap and trailing chrome do. */
internal fun fullActivitySummaryFits(
    availableWidthPx: Int,
    fullSummaryWidthPx: Int,
    trailingWidthPx: Int,
    gapPx: Int,
): Boolean = fullSummaryWidthPx + gapPx + trailingWidthPx <= availableWidthPx

private enum class ActivitySummarySlot { Full, Compact, Trailing }

@Composable
private fun ActivitySummaryFull(
    summary: List<ActivitySummarySegment>,
    colors: PoracodeColors,
) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        summary.forEachIndexed { index, segment ->
            if (index > 0) {
                Text("·", style = PoracodeTextStyles.monoSummary, color = colors.muted.copy(alpha = 0.6f))
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    activityIcon(segment.iconKey),
                    contentDescription = null,
                    modifier = Modifier.size(13.dp),
                    tint = colors.muted,
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Text(
                        pluralStringResource(
                            activitySummaryPluralRes(segment.iconKey),
                            segment.count,
                            segment.count,
                        ),
                        style = PoracodeTextStyles.monoSummary,
                        color = colors.muted,
                    )
                    if (segment.hasDiff) {
                        if (segment.added > 0) {
                            Text(
                                "+${segment.added}",
                                style = PoracodeTextStyles.monoSummary,
                                color = colors.success,
                            )
                        }
                        if (segment.removed > 0) {
                            Text(
                                "−${segment.removed}",
                                style = PoracodeTextStyles.monoSummary,
                                color = colors.danger,
                            )
                        }
                    }
                }
            }
        }
    }
}

private val CompactSummarySpacing = 12.dp
private val CompactSummarySeparatorRadius = 1.5.dp

/**
 * The plural resources expand `%d` with the active resource locale
 * (`Resources.getQuantityString` formats with the configuration locale), so the
 * compact count must use that same locale and the same no-grouping `%d`
 * expansion. `Int.toString()` would always render ASCII digits.
 */
internal fun formatActivitySummaryCount(count: Int, locale: Locale): String =
    String.format(locale, "%d", count)

@Composable
private fun ActivitySummaryCompact(
    summary: List<ActivitySummarySegment>,
    colors: PoracodeColors,
) {
    val layoutDirection = LocalLayoutDirection.current
    val resourceLocale = LocalConfiguration.current.locales[0]
    val formattedCounts = remember(summary, resourceLocale) {
        summary.map { formatActivitySummaryCount(it.count, resourceLocale) }
    }
    FlowRow(
        modifier = Modifier.clipToBounds(),
        horizontalArrangement = Arrangement.spacedBy(CompactSummarySpacing),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        summary.forEachIndexed { index, segment ->
            val label = pluralStringResource(
                activitySummaryPluralRes(segment.iconKey),
                segment.count,
                segment.count,
            )
            Row(
                modifier = Modifier
                    .clearAndSetSemantics { contentDescription = label }
                    .drawBehind {
                        if (index == 0) return@drawBehind
                        // The separator lives in the gap before its pair, so a
                        // pair that wraps to a new row clips it at the row start.
                        val halfGap = CompactSummarySpacing.toPx() / 2
                        drawCircle(
                            color = colors.muted.copy(alpha = 0.6f),
                            radius = CompactSummarySeparatorRadius.toPx(),
                            center = Offset(
                                x = if (layoutDirection == LayoutDirection.Rtl) {
                                    size.width + halfGap
                                } else {
                                    -halfGap
                                },
                                y = size.height / 2,
                            ),
                        )
                    },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Icon(
                    activityIcon(segment.iconKey),
                    contentDescription = null,
                    modifier = Modifier.size(13.dp),
                    tint = colors.muted,
                )
                Text(
                    formattedCounts[index],
                    style = PoracodeTextStyles.monoSummary,
                    color = colors.muted,
                )
            }
        }
    }
}

@Composable
private fun ActivitySummaryTrailing(
    hasRunningMembers: Boolean,
    expanded: Boolean,
    colors: PoracodeColors,
) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (hasRunningMembers) {
            CircularProgressIndicator(
                modifier = Modifier.size(11.dp),
                strokeWidth = 1.5.dp,
                color = colors.muted,
                trackColor = Color.Transparent,
            )
        }
        Icon(
            if (expanded) PoracodeIcons.ExpandLess else PoracodeIcons.ExpandMore,
            contentDescription = null,
            modifier = Modifier.size(14.dp),
            tint = colors.muted,
        )
    }
}
