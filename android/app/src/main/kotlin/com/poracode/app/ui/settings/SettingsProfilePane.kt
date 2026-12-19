package com.poracode.app.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.settings.ProfileStatsRequest
import com.poracode.app.model.settings.ProfileStatsScope
import com.poracode.app.model.settings.ProfileStatsWindow
import com.poracode.app.session.settings.SettingsHostInformationEntry
import com.poracode.app.session.settings.SettingsInformationSlot
import com.poracode.app.ui.components.PoracodeSegmentedControl
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetAction
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.theme.PoracodeIcons
import java.text.NumberFormat
import java.time.Instant
import java.time.ZoneId
import kotlin.math.abs

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun SettingsProfilePane(
    entry: SettingsHostInformationEntry?,
    access: SettingsUiAccess,
    mutation: SettingsMutationState,
    leaseKey: String?,
    onSave: (SettingsIdentityDraft) -> Unit,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
    onQueryChange: (ProfileStatsRequest) -> Unit = {},
) {
    val projection = projectProfile(
        entry?.profileDevices,
        entry?.profileCoreStats,
        entry?.profileTokenStats,
        entry?.profileIdentity,
    )
    val loading = entry?.loading.orEmpty().any {
        it == SettingsInformationSlot.ProfileDevices ||
            it == SettingsInformationSlot.ProfileCoreStats ||
            it == SettingsInformationSlot.ProfileTokenStats
    }
    val failure = entry?.failures?.get(SettingsInformationSlot.ProfileDevices)
        ?: entry?.failures?.get(SettingsInformationSlot.ProfileCoreStats)
        ?: entry?.failures?.get(SettingsInformationSlot.ProfileTokenStats)
        ?: entry?.failures?.get(SettingsInformationSlot.ProfileIdentity)
    val hasProfile = entry?.profileCoreStats != null || entry?.profileIdentity != null
    if (!hasProfile && failure == null && access.canRead) {
        SettingsLoading(stringResource(R.string.settings_loading_profile))
        return
    }

    var activeTab by rememberSaveable(leaseKey) { mutableIntStateOf(0) } // 0 = Activity, 1 = Costs
    var selectedWindowName by rememberSaveable(leaseKey) { mutableStateOf(ProfileStatsWindow.ThirtyDays.name) }
    var selectedDeviceId by rememberSaveable(leaseKey) { mutableStateOf<String?>(null) }
    var selectedAccountKey by rememberSaveable(leaseKey) { mutableStateOf<String?>(null) }
    var editingProfile by remember { mutableStateOf(false) }
    var pickingDevice by remember { mutableStateOf(false) }
    var pickingAccount by remember { mutableStateOf(false) }

    val selectedWindow = ProfileStatsWindow.entries.firstOrNull { it.name == selectedWindowName }
        ?: ProfileStatsWindow.ThirtyDays

    fun dispatchQuery(
        window: ProfileStatsWindow = selectedWindow,
        deviceId: String? = selectedDeviceId,
        provider: String? = selectedAccountKey,
    ) {
        val offset = ZoneId.systemDefault().rules.getOffset(Instant.now()).totalSeconds / 60.0
        onQueryChange(
            ProfileStatsRequest(
                utcOffsetMinutes = offset,
                deviceId = deviceId,
                provider = provider,
                scope = if (deviceId == null) ProfileStatsScope.All else ProfileStatsScope.Device,
                window = window,
            ),
        )
    }

    LazyColumn(
        modifier.fillMaxSize().padding(horizontal = 16.dp),
        contentPadding = PaddingValues(vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        if (loading) item(key = "loading") { LinearProgressIndicator(Modifier.fillMaxWidth()) }
        if (failure != null) item(key = "failure") { SettingsFailure(failure, onRetry) }
        if (hasProfile) {
            item(key = "profile-header") {
                ProfileAvatarHeader(
                    identity = projection.identity,
                    canEdit = access.canWrite,
                    onEdit = { editingProfile = true },
                )
            }
            item(key = "profile-controls") {
                val windows = listOf(
                    ProfileStatsWindow.SevenDays to stringResource(R.string.settings_profile_range_7d),
                    ProfileStatsWindow.ThirtyDays to stringResource(R.string.settings_profile_range_30d),
                    ProfileStatsWindow.All to stringResource(R.string.settings_profile_range_all),
                )
                androidx.compose.foundation.layout.Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    PoracodeSegmentedControl(
                        options = listOf(
                            stringResource(R.string.settings_profile_tab_activity),
                            stringResource(R.string.settings_profile_tab_costs),
                        ),
                        selectedIndex = activeTab,
                        onSelect = { activeTab = it },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    PoracodeSegmentedControl(
                        options = windows.map { it.second },
                        selectedIndex = windows.indexOfFirst { it.first == selectedWindow }.coerceAtLeast(0),
                        onSelect = { idx ->
                            val next = windows[idx].first
                            selectedWindowName = next.name
                            dispatchQuery(window = next)
                        },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (projection.devices.size > 1 || projection.availableAccounts.size > 1) {
                        FlowRow(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (projection.devices.size > 1) {
                                val deviceLabel = selectedDeviceId?.let { id ->
                                    projection.devices.firstOrNull { it.id == id }?.label
                                } ?: stringResource(R.string.settings_profile_all_devices)
                                PoracodeTagChip(
                                    text = deviceLabel,
                                    selected = selectedDeviceId != null,
                                    onClick = { pickingDevice = true },
                                )
                            }
                            if (projection.availableAccounts.size > 1) {
                                val accountLabel = selectedAccountKey?.let { key ->
                                    projection.availableAccounts.firstOrNull { it.key == key }?.label
                                } ?: stringResource(R.string.settings_profile_all_accounts)
                                PoracodeTagChip(
                                    text = accountLabel,
                                    selected = selectedAccountKey != null,
                                    onClick = { pickingAccount = true },
                                )
                            }
                        }
                    }
                    SettingsMutationMessage(mutation.profileOutcome)
                }
            }
            if (activeTab == 0) {
                item(key = "stat-strip") { ProfileStatStrip(projection) }
                item(key = "heatmap") {
                    ProfileHeatmapCard(
                        buckets = projection.dailyActivity,
                        tokensAvailable = projection.tokenStatsAvailable,
                    )
                }
                if (projection.providerBreakdowns.isNotEmpty()) {
                    item(key = "provider-breakdown") {
                        ProfileBreakdownCard(
                            title = stringResource(R.string.settings_profile_breakdown_providers),
                            rows = projection.providerBreakdowns,
                        )
                    }
                }
                if (projection.modelBreakdowns.isNotEmpty()) {
                    item(key = "model-breakdown") {
                        ProfileBreakdownCard(
                            title = stringResource(R.string.settings_profile_breakdown_models),
                            rows = projection.modelBreakdowns,
                        )
                    }
                }
                projection.trends?.let { trends ->
                    item(key = "trends") { SettingsTrendsCard(trends) }
                }
                item(key = "automation") { SettingsAutomationCard(projection) }
            } else {
                item(key = "costs") { ProfileCostsSection(projection) }
            }
        }
    }

    if (editingProfile) {
        ProfileEditSheet(
            initial = projection.identity,
            saving = mutation.profileSaving,
            onDismiss = { editingProfile = false },
            onSave = { draft ->
                onSave(draft)
                editingProfile = false
            },
        )
    }

    if (pickingDevice) {
        PoracodeSheet(
            onDismissRequest = { pickingDevice = false },
            title = stringResource(R.string.settings_profile_devices),
        ) {
            PoracodeSheetAction(
                label = stringResource(R.string.settings_profile_all_devices),
                icon = PoracodeIcons.Public,
                onClick = {
                    selectedDeviceId = null
                    pickingDevice = false
                    dispatchQuery(deviceId = null)
                },
            )
            projection.devices.forEach { device ->
                PoracodeSheetAction(
                    label = device.label,
                    icon = PoracodeIcons.Computer,
                    onClick = {
                        val nextId = device.id.takeIf(String::isNotBlank)
                        selectedDeviceId = nextId
                        pickingDevice = false
                        dispatchQuery(deviceId = nextId)
                    },
                )
            }
        }
    }

    if (pickingAccount) {
        PoracodeSheet(
            onDismissRequest = { pickingAccount = false },
            title = stringResource(R.string.settings_profile_all_accounts),
        ) {
            PoracodeSheetAction(
                label = stringResource(R.string.settings_profile_all_accounts),
                icon = PoracodeIcons.FilterList,
                onClick = {
                    selectedAccountKey = null
                    pickingAccount = false
                    dispatchQuery(provider = null)
                },
            )
            projection.availableAccounts.forEach { account ->
                PoracodeSheetAction(
                    label = account.label,
                    icon = PoracodeIcons.Person,
                    onClick = {
                        selectedAccountKey = account.key
                        pickingAccount = false
                        dispatchQuery(provider = account.key)
                    },
                )
            }
        }
    }
}

@Composable
private fun SettingsTrendsCard(trends: SettingsProfileTrendsProjection) {
    val format = NumberFormat.getIntegerInstance()
    SettingsSection(stringResource(R.string.settings_profile_trends)) {
        val yesterdayText = buildString {
            append(stringResource(R.string.settings_profile_prompts_count, format.format(trends.yesterdayPrompts)))
            if (trends.yesterdayTopProvider != null && trends.yesterdayTopProviderPercent != null && trends.yesterdayPrompts > 0) {
                append(" · ${trends.yesterdayTopProvider} (${trends.yesterdayTopProviderPercent}%)")
            }
        }
        SettingsValueRow(stringResource(R.string.settings_profile_yesterday), yesterdayText)
        val weekText = buildString {
            append(stringResource(R.string.settings_profile_prompts_count, format.format(trends.last7dPrompts)))
            trends.last7dDeltaPercent?.let { delta ->
                val sign = if (delta >= 0) "+" else ""
                append(" ($sign$delta%)")
            }
        }
        SettingsValueRow(stringResource(R.string.settings_profile_last_7d), weekText)
        trends.providerSwitch?.let { (from, to) ->
            SettingsValueRow(
                stringResource(R.string.settings_profile_switched_provider),
                stringResource(R.string.settings_profile_switched_from_to, from, to),
            )
        }
        trends.modelSwitch?.let { (from, to) ->
            SettingsValueRow(
                stringResource(R.string.settings_profile_switched_model),
                stringResource(R.string.settings_profile_switched_from_to, from, to),
            )
        }
        trends.providerDeltas.forEach { mover ->
            val summary = if (mover.deltaPercent < 0) {
                stringResource(R.string.settings_profile_provider_less, mover.provider, abs(mover.deltaPercent))
            } else {
                stringResource(R.string.settings_profile_provider_more, mover.provider, mover.deltaPercent)
            }
            SettingsValueRow(mover.provider, summary)
        }
        trends.avgTaskSeconds?.let { sec ->
            val formattedDuration = if (sec >= 60) "${sec / 60}m ${sec % 60}s" else "${sec}s"
            SettingsValueRow(stringResource(R.string.settings_profile_avg_task_duration), formattedDuration)
        }
        trends.weekendPercent?.let { pct ->
            SettingsValueRow(stringResource(R.string.settings_profile_weekend_share), "$pct%")
        }
        trends.cacheHitPercent?.let { pct ->
            SettingsValueRow(stringResource(R.string.settings_profile_prompt_cache_hit), "$pct%")
        }
    }
}

@Composable
private fun SettingsAutomationCard(profile: SettingsProfileProjection) {
    val format = NumberFormat.getIntegerInstance()
    SettingsSection(stringResource(R.string.settings_profile_automation)) {
        SettingsValueRow(
            stringResource(R.string.settings_profile_workflows),
            profile.workflowRuns?.let(format::format) ?: stringResource(R.string.settings_value_unknown),
        )
        SettingsValueRow(
            stringResource(R.string.settings_profile_subagents),
            profile.subagentRuns?.let(format::format) ?: stringResource(R.string.settings_value_unknown),
        )
        SettingsValueRow(
            stringResource(R.string.settings_profile_skills_used),
            profile.totalSkillsUsed?.let(format::format) ?: stringResource(R.string.settings_value_unknown),
        )
        SettingsValueRow(
            stringResource(R.string.settings_profile_mcp_calls),
            profile.mcpToolCalls?.let(format::format) ?: stringResource(R.string.settings_value_unknown),
        )
    }
}
