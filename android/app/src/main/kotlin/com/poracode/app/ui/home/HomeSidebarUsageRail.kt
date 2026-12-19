package com.poracode.app.ui.home

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.ui.richchat.RichChatProviderUsagePresentation
import com.poracode.app.ui.richchat.RichChatUsageRings
import com.poracode.app.ui.settings.SettingsProviderUsageRow
import com.poracode.app.ui.settings.SettingsUiAccess
import com.poracode.app.ui.settings.SettingsUiComposition
import com.poracode.app.storage.UsageDisplayMode
import com.poracode.app.ui.settings.SettingsUsagePresentation
import com.poracode.app.ui.settings.drawUsageRing
import com.poracode.app.ui.settings.projectAgents
import com.poracode.app.ui.settings.usageToneColor
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * Live provider quota ring rail in the split sidebar footer, mirroring iOS
 * `HomeSidebarUsageRail`. Reuses the selected host's [SettingsUiComposition].
 */
@Composable
internal fun HomeSidebarUsageRail(
    composition: SettingsUiComposition,
    expectedConnectionId: String?,
    usageDisplayMode: UsageDisplayMode = UsageDisplayMode.Used,
    onOpenUsage: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val lease by composition.hostLease.collectAsStateWithLifecycle()
    val information by composition.information.state.collectAsStateWithLifecycle()
    val access = SettingsUiAccess.from(lease)
    val current = lease?.takeIf { it.connectionId.value == expectedConnectionId && access.canRead }
    val entry = current?.key?.let(information.entries::get)
    val rows = remember(entry?.providerUsage) {
        projectAgents(null, entry?.providerUsage).usage.filter {
            it.status == "ok" && it.meters.isNotEmpty()
        }
    }

    LaunchedEffect(current?.key) {
        if (current != null && composition.hostLease.value?.key == current.key) {
            composition.information.loadProviderUsage()
        }
    }

    if (rows.isEmpty()) return
    val colors = PoracodeTheme.colors
    val usageLabel = stringResource(R.string.settings_usage_title)
    Column(modifier = modifier.fillMaxWidth()) {
        HorizontalDivider(color = colors.hairlineSoft)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = PoracodeMetrics.tapTarget)
                .padding(horizontal = PoracodeMetrics.paneInline),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Box(
                modifier = Modifier
                    .minimumInteractiveComponentSize()
                    .clip(CircleShape)
                    .clickable(role = Role.Button, onClick = onOpenUsage)
                    .padding(horizontal = 4.dp, vertical = 8.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    usageLabel,
                    style = PoracodeTextStyles.rowDescription.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.muted,
                    maxLines = 1,
                )
            }
            Row(
                modifier = Modifier
                    .weight(1f)
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(2.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                rows.forEach { row ->
                    SidebarUsageRingItem(
                        row = row,
                        displayMode = usageDisplayMode,
                        onClick = onOpenUsage,
                    )
                }
            }
        }
    }
}

@Composable
private fun SidebarUsageRingItem(
    row: SettingsProviderUsageRow,
    displayMode: UsageDisplayMode,
    onClick: () -> Unit,
) {
    val rings = RichChatProviderUsagePresentation.rings(row)
    val outerPercent = rings.outerPercent ?: row.meters.firstOrNull { it.usedPercent.isFinite() }?.usedPercent
    val effectiveRings = RichChatUsageRings(outerPercent, rings.innerPercent)
    val label = SettingsUsagePresentation.providerLabel(row.providerId)
    val summary = row.meters.joinToString(", ") {
        "${it.label} ${SettingsUsagePresentation.windowValue(it, displayMode)}"
    }
    val colors = PoracodeTheme.colors
    Box(
        modifier = Modifier
            .minimumInteractiveComponentSize()
            .size(36.dp)
            .clip(CircleShape)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { contentDescription = "$label: $summary" },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier.size(26.dp),
            contentAlignment = Alignment.Center,
        ) {
            SidebarUsageCanvas(effectiveRings, displayMode)
            Text(
                providerInitial(label),
                style = PoracodeTextStyles.rowMeta.copy(
                    fontSize = 8.sp,
                    lineHeight = 9.sp,
                    fontWeight = FontWeight.Bold,
                ),
                color = colors.foreground,
            )
        }
    }
}

@Composable
private fun SidebarUsageCanvas(
    rings: RichChatUsageRings,
    displayMode: UsageDisplayMode,
) {
    val track = PoracodeTheme.colors.muted.copy(alpha = 0.22f)
    val dangerTrack = PoracodeTheme.colors.danger.copy(alpha = 0.38f)
    val outerColor = usageToneColor(SettingsUsagePresentation.tone(rings.outerPercent))
    val innerColor = usageToneColor(SettingsUsagePresentation.tone(rings.innerPercent))
    Canvas(Modifier.fillMaxSize().padding(1.dp)) {
        val stroke = Stroke(width = 1.8.dp.toPx(), cap = StrokeCap.Round)
        drawUsageRing(rings.outerPercent, displayMode, stroke.width / 2f, stroke, outerColor, track, dangerTrack)
        if (rings.innerPercent != null) {
            drawUsageRing(rings.innerPercent, displayMode, stroke.width * 1.9f, stroke, innerColor, track, dangerTrack)
        }
    }
}
