package com.poracode.app.ui.richchat

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import java.util.Locale
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.PoracodeApplication
import com.poracode.app.R
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.RemoteThread
import com.poracode.app.storage.UsageDisplayMode
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.ProviderInitialTile
import com.poracode.app.ui.settings.SettingsUiAccess
import com.poracode.app.ui.settings.SettingsUiComposition
import com.poracode.app.ui.settings.SettingsUsageMeterRow
import com.poracode.app.ui.settings.SettingsUsagePresentation
import com.poracode.app.ui.settings.drawUsageRing
import com.poracode.app.ui.settings.projectAgents
import com.poracode.app.ui.settings.usageToneColor
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlin.math.roundToInt

/**
 * Desktop-parity provider Usage dock card (`ThreadAgentUsageDock`) for the Right Panel
 * Thread Info tab. Renders only when the active thread's provider reported `status == "ok"`
 * usage meters, defaults to collapsed with mini usage rings + `%` summary, and expands to
 * show provider name/plan + window bars.
 */
@Composable
internal fun RichChatThreadUsageCard(
    thread: RemoteThread?,
    agentLabel: String?,
    projectLocation: ProjectLocation?,
    expectedConnectionId: String?,
    modifier: Modifier = Modifier,
    settingsComposition: SettingsUiComposition? = null,
) {
    if (thread == null) return
    val app = LocalContext.current.applicationContext as? PoracodeApplication
    val composition = settingsComposition ?: app?.settings ?: return
    val lease by composition.hostLease.collectAsStateWithLifecycle()
    val information by composition.information.state.collectAsStateWithLifecycle()
    val deviceSettingsState = app?.deviceSettings?.state?.collectAsStateWithLifecycle()
    val displayMode = deviceSettingsState?.value?.usageDisplayMode ?: UsageDisplayMode.Used

    val access = SettingsUiAccess.from(lease)
    val current = lease?.takeIf {
        (expectedConnectionId == null || it.connectionId.value == expectedConnectionId) && access.canRead
    }
    LaunchedEffect(thread.id, current?.key) {
        if (current != null && composition.hostLease.value?.key == current.key) {
            composition.information.loadProviderUsage()
        }
    }

    val entry = current?.key?.let(information.entries::get)
    val rows = remember(entry?.providerUsage) { projectAgents(null, entry?.providerUsage).usage }
    val row = remember(rows, thread, projectLocation) {
        RichChatProviderUsagePresentation.resolve(
            agentKind = thread.agentKind,
            instanceId = thread.agentInstanceId,
            rows = rows,
            runtimeVariant = thread.config.runtimeVariant,
            providerSessionId = thread.sessionRef?.providerSessionId,
            wslDistro = thread.config.executionEnvironment?.takeIf { it.kind == "wsl" }?.distro,
            executionEnvironmentKind = thread.config.executionEnvironment?.kind,
            location = projectLocation,
        )
    } ?: return
    val rawSnapshot = remember(entry?.providerUsage, row.providerId) {
        entry?.providerUsage?.snapshots?.firstOrNull { snapshot ->
            (snapshot["providerId"] as? JsonPrimitive)?.content == row.providerId
        }
    }
    val extras = remember(rawSnapshot) { extractProviderUsageExtras(rawSnapshot) }
    if (row.status != "ok" || (row.meters.isEmpty() && extras.creditsLabel == null && extras.costLabel == null)) return

    val colors = PoracodeTheme.colors
    val rings = remember(row) { RichChatProviderUsagePresentation.rings(row) }
    val ringPercents = remember(rings) { listOfNotNull(rings.outerPercent, rings.innerPercent) }
    val highestPercent = ringPercents.maxOrNull()
    val summaryText = remember(ringPercents, displayMode, extras) {
        ringPercents.takeIf { it.isNotEmpty() }?.joinToString(" · ") { usedPct ->
            val shown = when (displayMode) {
                UsageDisplayMode.Used -> usedPct
                UsageDisplayMode.Remaining -> (100.0 - usedPct).coerceIn(0.0, 100.0)
            }.roundToInt()
            "$shown%"
        } ?: extras.costLabel ?: extras.creditsLabel
    }
    val providerName = row.displayName.ifBlank { agentLabel ?: thread.agentKind.substringBefore(':') }
    var expanded by rememberSaveable(thread.id) { mutableStateOf(false) }

    PoracodeCard(modifier = modifier) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clickable(role = Role.Button, onClick = { expanded = !expanded }),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            ProviderInitialTile(providerName, tileSize = 18.dp)
            Text(
                stringResource(R.string.settings_usage_title),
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
                    val outerColor = usageToneColor(SettingsUsagePresentation.tone(rings.outerPercent))
                    val innerColor = usageToneColor(SettingsUsagePresentation.tone(rings.innerPercent))
                    val track = colors.foreground.copy(alpha = 0.16f)
                    val dangerTrack = colors.danger.copy(alpha = 0.38f)
                    Canvas(Modifier.size(16.dp)) {
                        val stroke = Stroke(width = 1.6.dp.toPx(), cap = StrokeCap.Round)
                        drawUsageRing(rings.outerPercent, displayMode, stroke.width / 2, stroke, outerColor, track, dangerTrack)
                        if (rings.innerPercent != null) {
                            drawUsageRing(rings.innerPercent, displayMode, size.width * 0.24f, stroke, innerColor, track, dangerTrack)
                        }
                    }
                    summaryText?.let { summary ->
                        Text(
                            summary,
                            style = PoracodeTextStyles.monoMeta,
                            color = usageToneColor(SettingsUsagePresentation.tone(highestPercent)),
                            maxLines = 1,
                        )
                    }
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
            val nowMillis = remember(row) { System.currentTimeMillis() }
            Column(
                modifier = Modifier.padding(top = 4.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        providerName,
                        style = PoracodeTextStyles.rowDescription.copy(fontWeight = FontWeight.Medium),
                        color = colors.foreground,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    row.plan?.takeIf(String::isNotBlank)?.let { plan ->
                        Text(
                            plan,
                            style = PoracodeTextStyles.rowMeta,
                            color = colors.muted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                row.meters.forEach { meter ->
                    SettingsUsageMeterRow(meter, nowMillis, displayMode)
                }
                if (extras.creditsLabel != null || extras.costLabel != null) {
                    HorizontalDivider(color = colors.hairlineSoft)
                    extras.creditsLabel?.let { credits ->
                        Text(credits, style = PoracodeTextStyles.monoMeta, color = colors.foreground)
                    }
                    extras.costLabel?.let { cost ->
                        Text(cost, style = PoracodeTextStyles.monoMeta, color = colors.muted)
                    }
                }
            }
        }
    }
}

private data class ProviderUsageExtras(
    val creditsLabel: String? = null,
    val costLabel: String? = null,
)

private fun extractProviderUsageExtras(snapshot: JsonObject?): ProviderUsageExtras {
    if (snapshot == null) return ProviderUsageExtras()
    val creditsObj = snapshot["credits"] as? JsonObject
    val creditsLabel = creditsObj?.let { obj ->
        val unlimited = (obj["unlimited"] as? JsonPrimitive)?.booleanOrNull == true
        val balance = (obj["balance"] as? JsonPrimitive)?.doubleOrNull
            ?: (obj["remaining"] as? JsonPrimitive)?.doubleOrNull
        val currency = (obj["currency"] as? JsonPrimitive)?.content?.takeIf(String::isNotBlank) ?: "USD"
        when {
            unlimited -> "Credits: Unlimited"
            balance != null -> if (currency.equals("USD", ignoreCase = true)) {
                String.format(Locale.US, "Credits: $%.2f", balance)
            } else {
                String.format(Locale.US, "Credits: %.2f %s", balance, currency)
            }
            else -> null
        }
    }
    val costObj = (snapshot["cost"] as? JsonObject) ?: (snapshot["localCost"] as? JsonObject)
    val costLabel = costObj?.let { obj ->
        val todayUsd = (obj["todayUsd"] as? JsonPrimitive)?.doubleOrNull
            ?: (obj["today"] as? JsonPrimitive)?.doubleOrNull
        val monthUsd = (obj["monthUsd"] as? JsonPrimitive)?.doubleOrNull
            ?: (obj["month"] as? JsonPrimitive)?.doubleOrNull
            ?: (obj["totalUsd"] as? JsonPrimitive)?.doubleOrNull
        val parts = buildList {
            if (todayUsd != null) add(String.format(Locale.US, "Today $%.2f", todayUsd))
            if (monthUsd != null) add(String.format(Locale.US, "Month $%.2f", monthUsd))
        }
        parts.takeIf { it.isNotEmpty() }?.joinToString(" · ")
    }
    return ProviderUsageExtras(creditsLabel = creditsLabel, costLabel = costLabel)
}
