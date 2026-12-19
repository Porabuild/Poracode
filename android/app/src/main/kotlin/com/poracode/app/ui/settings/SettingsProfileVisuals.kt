package com.poracode.app.ui.settings

import androidx.core.graphics.toColorInt
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeSegmentedControl
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import java.text.NumberFormat
import java.util.Currency
import java.util.Locale
import kotlin.math.roundToInt

internal val PROFILE_AVATAR_SWATCHES: List<String> = listOf(
    "#6750A4",
    "#2563EB",
    "#0891B2",
    "#059669",
    "#65A30D",
    "#D97706",
    "#EA580C",
    "#DC2626",
    "#DB2777",
    "#475569",
)

internal fun parseAvatarColor(hex: String, fallback: Color): Color =
    runCatching { Color(hex.trim().toColorInt()) }.getOrDefault(fallback)

internal fun profileInitials(name: String): String {
    val parts = name.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
    return when {
        parts.isEmpty() -> "?"
        parts.size == 1 -> parts.first().take(2).uppercase()
        else -> "${parts.first().first()}${parts.last().first()}".uppercase()
    }
}

internal fun formatCompactCount(value: Long?): String {
    if (value == null) return "—"
    return when {
        value >= 1_000_000_000L -> String.format(Locale.US, "%.1fB", value / 1_000_000_000.0)
        value >= 1_000_000L -> String.format(Locale.US, "%.1fM", value / 1_000_000.0)
        value >= 1_000L -> String.format(Locale.US, "%.1fK", value / 1_000.0)
        else -> NumberFormat.getIntegerInstance().format(value)
    }
}

internal fun formatUsd(amount: Double): String = runCatching {
    NumberFormat.getCurrencyInstance(Locale.US).apply {
        currency = Currency.getInstance("USD")
    }.format(amount)
}.getOrElse { String.format(Locale.US, "$%.2f", amount) }

@Composable
internal fun ProfileAvatarHeader(
    identity: SettingsIdentityDraft,
    canEdit: Boolean,
    onEdit: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    val avatarBg = remember(identity.avatarColor, colors.accent) {
        parseAvatarColor(identity.avatarColor, colors.accent)
    }
    PoracodeCard(contentPadding = PaddingValues(16.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(64.dp)
                    .clip(CircleShape)
                    .background(avatarBg),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = profileInitials(identity.name),
                    style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.SemiBold),
                    color = Color.White,
                )
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = identity.name.ifBlank { stringResource(R.string.settings_profile_title) },
                    style = MaterialTheme.typography.titleMedium,
                    color = colors.foreground,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (identity.handle.isNotBlank()) {
                    Text(
                        text = "@${identity.handle.removePrefix("@")}",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.muted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (canEdit) {
                PoracodeIconButton(
                    icon = PoracodeIcons.Edit,
                    contentDescription = stringResource(R.string.settings_profile_edit_title),
                    onClick = onEdit,
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ProfileEditSheet(
    initial: SettingsIdentityDraft,
    saving: Boolean,
    onDismiss: () -> Unit,
    onSave: (SettingsIdentityDraft) -> Unit,
) {
    val colors = PoracodeTheme.colors
    var name by rememberSaveable(initial) { mutableStateOf(initial.name) }
    var handle by rememberSaveable(initial) { mutableStateOf(initial.handle) }
    var color by rememberSaveable(initial) { mutableStateOf(initial.avatarColor) }
    val draft = SettingsIdentityDraft(name, handle, color)

    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.settings_profile_edit_title),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .imePadding()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            PoracodeTextField(
                value = name,
                onValueChange = { if (it.length <= 80) name = it },
                label = { Text(stringResource(R.string.settings_profile_name)) },
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Words),
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            PoracodeTextField(
                value = handle,
                onValueChange = { if (it.length <= 41) handle = it },
                label = { Text(stringResource(R.string.settings_profile_handle)) },
                prefix = { Text("@") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            Text(
                stringResource(R.string.settings_profile_avatar_color_pick),
                style = MaterialTheme.typography.labelMedium,
                color = colors.muted,
            )
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                PROFILE_AVATAR_SWATCHES.forEach { swatchHex ->
                    val swatchColor = parseAvatarColor(swatchHex, colors.accent)
                    val selected = color.equals(swatchHex, ignoreCase = true)
                    Box(
                        modifier = Modifier
                            .size(44.dp)
                            .clip(CircleShape)
                            .clickable { color = swatchHex },
                        contentAlignment = Alignment.Center,
                    ) {
                        Box(
                            modifier = Modifier
                                .size(32.dp)
                                .clip(CircleShape)
                                .background(swatchColor)
                                .then(
                                    if (selected) Modifier.border(2.5.dp, colors.foreground, CircleShape)
                                    else Modifier,
                                ),
                            contentAlignment = Alignment.Center,
                        ) {
                            if (selected) {
                                Icon(
                                    PoracodeIcons.Check,
                                    contentDescription = null,
                                    tint = Color.White,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                        }
                    }
                }
            }
            PoracodeActionButton(
                label = stringResource(
                    if (saving) R.string.settings_saving else R.string.settings_save_profile,
                ),
                variant = PoracodeButtonVariant.PrimaryNeutral,
                enabled = draft.isValid && !saving && draft != initial,
                onClick = { onSave(draft) },
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

@Composable
internal fun ProfileStatStrip(profile: SettingsProfileProjection) {
    val streakValue = profile.currentStreakDays?.let {
        stringResource(R.string.settings_profile_days, it)
    } ?: "—"
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            StatTile(
                label = stringResource(R.string.settings_profile_prompts),
                value = formatCompactCount(profile.totalPrompts),
                modifier = Modifier.weight(1f),
            )
            StatTile(
                label = stringResource(R.string.settings_profile_threads),
                value = formatCompactCount(profile.totalThreads),
                modifier = Modifier.weight(1f),
            )
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            StatTile(
                label = stringResource(R.string.settings_profile_streak),
                value = streakValue,
                modifier = Modifier.weight(1f),
            )
            StatTile(
                label = stringResource(R.string.settings_profile_tokens),
                value = if (profile.tokenStatsAvailable) formatCompactCount(profile.lifetimeTokens) else "—",
                modifier = Modifier.weight(1f),
            )
        }
    }
}

@Composable
private fun StatTile(label: String, value: String, modifier: Modifier = Modifier) {
    val colors = PoracodeTheme.colors
    PoracodeCard(
        modifier = modifier,
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
        verticalSpacing = 2.dp,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = colors.muted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            text = value,
            style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.SemiBold),
            color = colors.foreground,
            maxLines = 1,
        )
    }
}

@Composable
internal fun ProfileHeatmapCard(
    buckets: List<SettingsProfileDailyBucket>,
    tokensAvailable: Boolean,
) {
    val colors = PoracodeTheme.colors
    var useTokens by rememberSaveable(tokensAvailable) { mutableStateOf(tokensAvailable) }
    val showTokens = useTokens && tokensAvailable
    val recent = remember(buckets) { buckets.takeLast(84) }
    val values = remember(recent, showTokens) {
        recent.map { if (showTokens) it.tokens else it.prompts }
    }
    val maxVal = remember(values) { values.maxOrNull()?.coerceAtLeast(1L) ?: 1L }

    SettingsSection(stringResource(R.string.settings_profile_heatmap_title)) {
        if (tokensAvailable) {
            PoracodeSegmentedControl(
                options = listOf(
                    stringResource(R.string.settings_profile_metric_prompts),
                    stringResource(R.string.settings_profile_metric_tokens),
                ),
                selectedIndex = if (showTokens) 1 else 0,
                onSelect = { useTokens = it == 1 },
                modifier = Modifier.fillMaxWidth(),
            )
        }
        val columns = remember(values) {
            if (values.isEmpty()) List(12) { List(7) { 0L } }
            else values.chunked(7)
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            columns.forEach { week ->
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    for (dayIdx in 0 until 7) {
                        val v = week.getOrNull(dayIdx) ?: 0L
                        val intensity = if (v <= 0L) 0f else (0.22f + 0.78f * (v.toFloat() / maxVal.toFloat())).coerceIn(0.22f, 1f)
                        val cellColor = if (intensity == 0f) {
                            colors.muted.copy(alpha = 0.14f)
                        } else {
                            colors.accent.copy(alpha = intensity)
                        }
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .aspectRatio(1f)
                                .clip(RoundedCornerShape(3.dp))
                                .background(cellColor),
                        )
                    }
                }
            }
        }
    }
}

@Composable
internal fun ProfileBreakdownCard(
    title: String,
    rows: List<SettingsProfileBreakdownRow>,
) {
    if (rows.isEmpty()) return
    val colors = PoracodeTheme.colors
    SettingsSection(title) {
        rows.take(8).forEach { row ->
            val fraction = (row.percent / 100.0).coerceIn(0.0, 1.0).toFloat()
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        row.label,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.foreground,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Text(
                        "${formatCompactCount(row.count)} · ${row.percent.roundToInt()}%",
                        style = PoracodeTextStyles.monoSummary,
                        color = colors.muted,
                    )
                }
                Box(
                    Modifier
                        .fillMaxWidth()
                        .height(5.dp)
                        .clip(RoundedCornerShape(3.dp))
                        .background(colors.muted.copy(alpha = 0.2f)),
                ) {
                    Box(
                        Modifier
                            .fillMaxWidth(fraction)
                            .height(5.dp)
                            .background(colors.accent),
                    )
                }
            }
        }
    }
}

@Composable
internal fun ProfileCostsSection(profile: SettingsProfileProjection) {
    val colors = PoracodeTheme.colors
    val providersWithCost = profile.tokenProviders.filter { it.estimatedCostUsd != null }
    val totalCost = profile.totalEstimatedCostUsd
    if (totalCost == null && providersWithCost.isEmpty()) {
        SettingsCard {
            Text(
                stringResource(R.string.settings_profile_costs_empty),
                style = MaterialTheme.typography.bodyMedium,
                color = colors.muted,
            )
        }
        return
    }
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        totalCost?.let { total ->
            SettingsSection(stringResource(R.string.settings_profile_costs_total)) {
                Text(
                    text = formatUsd(total),
                    style = MaterialTheme.typography.headlineMedium.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.foreground,
                )
            }
        }
        if (providersWithCost.isNotEmpty()) {
            val denom = providersWithCost.sumOf { it.estimatedCostUsd ?: 0.0 }.coerceAtLeast(0.01)
            SettingsSection(stringResource(R.string.settings_profile_breakdown_providers)) {
                providersWithCost.sortedByDescending { it.estimatedCostUsd ?: 0.0 }.forEach { row ->
                    val cost = row.estimatedCostUsd ?: 0.0
                    val fraction = (cost / denom).coerceIn(0.0, 1.0).toFloat()
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                row.label,
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.foreground,
                                modifier = Modifier.weight(1f),
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                "${formatCompactCount(row.tokens)} · ${formatUsd(cost)}",
                                style = PoracodeTextStyles.monoSummary,
                                color = colors.muted,
                            )
                        }
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .height(5.dp)
                                .clip(RoundedCornerShape(3.dp))
                                .background(colors.muted.copy(alpha = 0.2f)),
                        ) {
                            Box(
                                Modifier
                                    .fillMaxWidth(fraction)
                                    .height(5.dp)
                                    .background(colors.accent),
                            )
                        }
                    }
                }
            }
        }
    }
}
