package com.poracode.app.ui.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.storage.UsageDisplayMode
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeSegmentedControl
import com.poracode.app.ui.components.ProviderInitialTile
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.delay

@Composable
internal fun SettingsUsageDisplayCard(
    displayMode: UsageDisplayMode,
    onSetDisplayMode: (UsageDisplayMode) -> Unit,
) {
    val colors = PoracodeTheme.colors
    val extrasStore = rememberSettingsLocalExtrasStore()
    val extras by extrasStore.state.collectAsStateWithLifecycle()
    val modes = listOf(UsageDisplayMode.Used, UsageDisplayMode.Remaining)
    SettingsSection(title = stringResource(R.string.settings_usage_display_mode)) {
        Text(
            stringResource(R.string.settings_usage_display_mode_description),
            style = MaterialTheme.typography.bodySmall,
            color = colors.muted,
        )
        PoracodeSegmentedControl(
            options = listOf(
                stringResource(R.string.settings_usage_display_mode_used),
                stringResource(R.string.settings_usage_display_mode_remaining),
            ),
            selectedIndex = modes.indexOf(displayMode).coerceAtLeast(0),
            onSelect = { onSetDisplayMode(modes[it]) },
            modifier = Modifier.fillMaxWidth(),
        )
        HorizontalDivider(color = colors.hairlineSoft)
        SettingsSwitchRow(
            label = stringResource(R.string.settings_usage_show_cost),
            checked = extras.showEstimatedUsageCost,
            onChange = extrasStore::setShowEstimatedUsageCost,
            description = stringResource(R.string.settings_usage_show_cost_description),
        )
    }
}

/**
 * One collapsible usage card per provider: provider glyph + display name with the plan as
 * secondary header text, stale/error indicator, refresh action, and chevron. Collapsed shows
 * compact `WindowChips`; expanded shows severity-metered rows, credits, and estimated cost.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun SettingsUsageCard(
    usage: SettingsProviderUsageRow,
    nowMillis: Long,
    displayMode: UsageDisplayMode = UsageDisplayMode.Used,
    onRefresh: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    val extrasStore = rememberSettingsLocalExtrasStore()
    val extras by extrasStore.state.collectAsStateWithLifecycle()
    var expanded by rememberSaveable(usage.providerId) { mutableStateOf(true) }
    val showStaleWarning = usage.hasError || (usage.status != "ok" && usage.meters.isNotEmpty())

    PoracodeCard(verticalSpacing = 10.dp) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 44.dp)
                .clickable { expanded = !expanded },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            ProviderInitialTile(usage.displayName, tileSize = 26.dp)
            Column(Modifier.weight(1f)) {
                Text(
                    usage.displayName,
                    style = PoracodeTextStyles.sheetTitle,
                    color = colors.foreground,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                usage.plan?.let {
                    Text(
                        it,
                        style = PoracodeTextStyles.rowDescription,
                        color = colors.muted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                if (showStaleWarning) {
                    Icon(
                        PoracodeIcons.WarningAmber,
                        contentDescription = stringResource(R.string.settings_usage_stale_warning),
                        tint = colors.warning,
                        modifier = Modifier.size(16.dp),
                    )
                }
                PoracodeIconButton(
                    icon = PoracodeIcons.Refresh,
                    contentDescription = stringResource(R.string.settings_refresh),
                    onClick = onRefresh,
                    iconSize = 18.dp,
                )
                Icon(
                    if (expanded) PoracodeIcons.ExpandLess else PoracodeIcons.ExpandMore,
                    contentDescription = null,
                    tint = colors.muted,
                    modifier = Modifier.size(18.dp),
                )
            }
        }
        if (showStaleWarning && expanded) {
            Text(
                stringResource(R.string.settings_usage_stale_warning),
                style = MaterialTheme.typography.bodySmall,
                color = colors.warning,
            )
        }
        if (!expanded) {
            if (usage.meters.isNotEmpty()) {
                FlowRow(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    usage.meters.forEach { meter ->
                        val dotColor = usageToneColor(SettingsUsagePresentation.tone(meter.usedPercent))
                        val pct = SettingsUsagePresentation.windowValue(meter, displayMode)
                        val chipShape = RoundedCornerShape(999.dp)
                        Row(
                            modifier = Modifier
                                .clip(chipShape)
                                .background(colors.background)
                                .border(1.dp, colors.hairlineSoft, chipShape)
                                .padding(horizontal = 8.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            Box(
                                Modifier
                                    .size(6.dp)
                                    .clip(CircleShape)
                                    .background(dotColor),
                            )
                            Text(
                                "${meter.label} $pct",
                                style = PoracodeTextStyles.monoMeta,
                                color = colors.foreground,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
        } else {
            if (usage.status == "ok" && usage.meters.isNotEmpty()) {
                usage.meters.forEach { SettingsUsageMeterRow(it, nowMillis, displayMode) }
            } else if (usage.meters.isNotEmpty()) {
                usage.meters.forEach { SettingsUsageMeterRow(it, nowMillis, displayMode) }
            } else {
                Text(
                    localizedUsageStatus(usage.status),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                )
            }
            usage.creditsRemaining?.let { remaining ->
                val formatted = usage.creditsLimit?.let { limit ->
                    "${formatUsd(remaining)} / ${formatUsd(limit)}"
                } ?: formatUsd(remaining)
                SettingsValueRow(stringResource(R.string.settings_usage_credits_label), formatted)
            }
            if (extras.showEstimatedUsageCost) {
                usage.estimatedCostUsd?.let { cost ->
                    Text(
                        stringResource(R.string.settings_usage_cost_estimate, formatUsd(cost)),
                        style = PoracodeTextStyles.monoSummary,
                        color = colors.muted,
                    )
                }
            }
        }
    }
}

@Composable
internal fun SettingsUsageMeterRow(
    window: SettingsUsageMeter,
    nowMillis: Long,
    displayMode: UsageDisplayMode = UsageDisplayMode.Used,
) {
    val colors = PoracodeTheme.colors
    val projection = SettingsUsagePresentation.projection(window, nowMillis)
    val pace = SettingsUsagePresentation.pace(window, nowMillis, displayMode)
    val reset = SettingsUsagePresentation.resetCountdown(window.resetsAt, nowMillis)
    val secondary = SettingsUsagePresentation.windowSecondaryValue(window, displayMode)
    val details = listOfNotNull(reset, secondary).joinToString(" · ")
    val value = SettingsUsagePresentation.windowValue(window, displayMode)
    val trailing = buildAnnotatedString {
        if (details.isNotEmpty()) {
            withStyle(SpanStyle(color = colors.muted)) { append("$details · ") }
        }
        withStyle(SpanStyle(color = colors.foreground)) { append(value) }
    }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
            Text(
                window.label,
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text(trailing, style = PoracodeTextStyles.monoMeta, maxLines = 1)
        }
        UsageMeterBar(window.usedPercent, projection, displayMode = displayMode)
        pace?.let { SettingsUsagePaceNote(it) }
    }
}

/** Capsule track: used/remaining fill in its severity tone plus the projected overlay and marker. */
@Composable
private fun UsageMeterBar(
    usedPercent: Double,
    projection: SettingsUsageProjection?,
    modifier: Modifier = Modifier,
    displayMode: UsageDisplayMode = UsageDisplayMode.Used,
) {
    val colors = PoracodeTheme.colors
    val finite = usedPercent.isFinite()
    val remainingMode = displayMode == UsageDisplayMode.Remaining
    val used = (SettingsUsagePresentation.displayPercent(usedPercent, UsageDisplayMode.Used) / 100.0).toFloat()
    val remaining = (SettingsUsagePresentation.displayPercent(usedPercent, UsageDisplayMode.Remaining) / 100.0).toFloat()
    val exhausted = finite && remainingMode && remaining <= 0f
    val projected = if (finite) {
        ((projection?.projectedPercent ?: usedPercent) / 100.0).coerceIn(0.0, 1.0).toFloat()
    } else {
        used
    }
    val projectedRemaining = (1f - projected).coerceIn(0f, 1f)
    val lastsToReset = projection?.lastsToReset == true
    val hasTrajectory = finite && projected - used > 0.005f
    val splitRemaining = hasTrajectory && lastsToReset && projectedRemaining > 0.005f
    val usedColor = usageToneColor(SettingsUsagePresentation.tone(if (finite) usedPercent else null))
    val projectedColor = usageToneColor(SettingsUsagePresentation.tone(projection?.projectedPercent))
    val trackColor = if (exhausted) colors.danger.copy(alpha = 0.22f) else colors.muted.copy(alpha = 0.35f)
    val solidFraction = if (remainingMode) {
        if (splitRemaining) projectedRemaining else remaining
    } else {
        used
    }
    val showMarker = if (remainingMode) {
        splitRemaining
    } else {
        hasTrajectory && lastsToReset && projected < 0.995f
    }
    val markerFraction = if (remainingMode) projectedRemaining else projected

    BoxWithConstraints(
        modifier
            .fillMaxWidth()
            .height(6.dp)
            .clip(RoundedCornerShape(3.dp))
            .background(trackColor),
    ) {
        val widthPx = constraints.maxWidth.toFloat()
        val density = LocalDensity.current
        if (finite && !exhausted) {
            Box(
                Modifier
                    .fillMaxHeight()
                    .width(with(density) { (widthPx * solidFraction).toDp() })
                    .background(usedColor),
            )
            if (hasTrajectory) {
                val trajOffset = when {
                    remainingMode && splitRemaining -> projectedRemaining
                    remainingMode -> 0f
                    else -> used
                }
                val trajSpan = when {
                    remainingMode && splitRemaining -> (remaining - projectedRemaining).coerceAtLeast(0f)
                    remainingMode -> remaining
                    else -> (projected - used).coerceAtLeast(0f)
                }
                Box(
                    Modifier
                        .fillMaxHeight()
                        .offset { IntOffset((widthPx * trajOffset).toInt(), 0) }
                        .width(with(density) { (widthPx * trajSpan).toDp() })
                        .background(projectedColor.copy(alpha = if (remainingMode) 0.35f else 0.12f)),
                )
            }
            if (showMarker) {
                Box(
                    Modifier
                        .fillMaxHeight()
                        .width(with(density) { 1.toDp() })
                        .offset { IntOffset((widthPx * markerFraction).toInt() - 1, 0) }
                        .background(projectedColor.copy(alpha = if (remainingMode) 0.65f else 0.55f)),
                )
            }
        }
    }
}

internal fun DrawScope.drawUsageRing(
    percent: Double?,
    displayMode: UsageDisplayMode,
    inset: Float,
    stroke: Stroke,
    color: Color,
    trackColor: Color,
    dangerTrackColor: Color,
) {
    val origin = Offset(inset, inset)
    val diameter = Size(size.width - inset * 2f, size.height - inset * 2f)
    if (percent != null && percent.isFinite()) {
        val displayed = SettingsUsagePresentation.displayPercent(percent, displayMode).toFloat()
        val exhausted = displayMode == UsageDisplayMode.Remaining && displayed <= 0f
        drawArc(
            if (exhausted) dangerTrackColor else trackColor,
            0f,
            360f,
            false,
            origin,
            diameter,
            style = stroke,
        )
        if (!exhausted) {
            drawArc(color, -90f, displayed * 3.6f, false, origin, diameter, style = stroke)
        }
    } else {
        drawArc(trackColor, 0f, 360f, false, origin, diameter, style = stroke)
    }
}

@Composable
private fun SettingsUsagePaceNote(pace: SettingsUsagePace) {
    val colors = PoracodeTheme.colors
    val text = when (pace.kind) {
        SettingsUsagePace.Kind.ProjectedByReset -> stringResource(
            R.string.settings_usage_pace_projected,
            pace.percent,
        )
        SettingsUsagePace.Kind.ProjectedLeftByReset -> stringResource(
            R.string.settings_usage_pace_projected_left,
            pace.percent,
        )
        SettingsUsagePace.Kind.OverPace -> stringResource(R.string.settings_usage_pace_over)
        SettingsUsagePace.Kind.RanOut -> stringResource(R.string.settings_usage_pace_ran_out)
        SettingsUsagePace.Kind.RanOutResetsIn -> stringResource(
            R.string.settings_usage_pace_ran_out_resets,
            pace.countdown,
        )
        SettingsUsagePace.Kind.RunsOutIn -> stringResource(
            R.string.settings_usage_pace_runs_out_in,
            pace.countdown,
        )
        SettingsUsagePace.Kind.RunsOutEarly -> stringResource(R.string.settings_usage_pace_runs_out_early)
    }
    Row(
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(4.dp).clip(CircleShape).background(usageToneColor(pace.tone)))
        Text(
            text,
            style = MaterialTheme.typography.labelSmall,
            color = colors.muted,
            maxLines = 1,
        )
    }
}

@Composable
internal fun usageToneColor(tone: SettingsUsageTone): Color {
    val colors = PoracodeTheme.colors
    return when (tone) {
        SettingsUsageTone.Normal -> colors.foreground
        SettingsUsageTone.Warning -> colors.warning
        SettingsUsageTone.Danger -> colors.danger
        SettingsUsageTone.Unknown -> colors.muted
    }
}

/** Current time for usage countdowns, refreshed once a minute like the iOS TimelineView. */
@Composable
internal fun rememberUsageNow(active: Boolean): Long {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(active) {
        if (!active) return@LaunchedEffect
        while (true) {
            delay(60_000)
            now = System.currentTimeMillis()
        }
    }
    return now
}

@Composable
internal fun localizedUsageStatus(value: String): String = when (value) {
    "ok" -> stringResource(R.string.settings_usage_available)
    "auth-missing" -> stringResource(R.string.settings_agent_signed_out)
    "app-not-running" -> stringResource(R.string.settings_usage_app_not_running)
    "rate-limited" -> stringResource(R.string.settings_usage_rate_limited)
    "quota-hit" -> stringResource(R.string.settings_usage_quota_reached)
    "unsupported" -> stringResource(R.string.settings_usage_unsupported)
    else -> stringResource(R.string.settings_request_failed)
}
