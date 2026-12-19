package com.poracode.app.ui.settings

import com.poracode.app.model.settings.ProfileCoreStatsSnapshot
import com.poracode.app.model.settings.ProfileDevicesSnapshot
import com.poracode.app.model.settings.ProfileIdentityRequest
import com.poracode.app.model.settings.ProfileIdentitySnapshot
import com.poracode.app.model.settings.ProfileTokenStatsSnapshot

data class SettingsIdentityDraft(
    val name: String,
    val handle: String,
    val avatarColor: String,
) {
    val isValid: Boolean
        get() = name.length <= 80 && handle.trim().removePrefix("@").length <= 40 &&
            avatarColor.length <= 64

    fun request(): ProfileIdentityRequest {
        require(isValid)
        return ProfileIdentityRequest(name.trim(), handle.trim().removePrefix("@"), avatarColor.trim())
    }

    companion object {
        val Empty = SettingsIdentityDraft("", "", "#6750A4")
    }
}

data class SettingsProfileDeviceRow(
    val label: String,
    val platform: String,
    val current: Boolean,
    val id: String = "",
)

data class SettingsProfileAccountOption(
    val key: String,
    val label: String,
)

data class SettingsProfileDailyBucket(
    val date: String,
    val prompts: Long,
    val tokens: Long,
)

data class SettingsProfileBreakdownRow(
    val key: String,
    val label: String,
    val count: Long,
    val percent: Double,
)

data class SettingsProfileProjection(
    val identity: SettingsIdentityDraft,
    val devices: List<SettingsProfileDeviceRow>,
    val totalThreads: Long?,
    val totalPrompts: Long?,
    val messagesSent: Long?,
    val currentStreakDays: Long?,
    val goalsSet: Long?,
    val workflowRuns: Long?,
    val subagentRuns: Long?,
    val totalSkillsUsed: Long?,
    val mcpToolCalls: Long?,
    val tokenStatsAvailable: Boolean,
    val lifetimeTokens: Long?,
    val peakDayTokens: Long?,
    val tokenProviders: List<SettingsProfileTokenProviderRow>,
    val trends: SettingsProfileTrendsProjection?,
    val availableAccounts: List<SettingsProfileAccountOption> = emptyList(),
    val dailyActivity: List<SettingsProfileDailyBucket> = emptyList(),
    val providerBreakdowns: List<SettingsProfileBreakdownRow> = emptyList(),
    val modelBreakdowns: List<SettingsProfileBreakdownRow> = emptyList(),
    val totalEstimatedCostUsd: Double? = null,
)

data class SettingsProfileProviderDeltaRow(
    val provider: String,
    val deltaPercent: Int,
)

data class SettingsProfileTrendsProjection(
    val yesterdayPrompts: Long,
    val yesterdayTopProvider: String?,
    val yesterdayTopProviderPercent: Int?,
    val yesterdayTokens: Long?,
    val last7dPrompts: Long,
    val last7dDeltaPercent: Int?,
    val avgTaskSeconds: Int?,
    val weekendPercent: Int?,
    val cacheHitPercent: Int?,
    val providerSwitch: Pair<String, String>?,
    val modelSwitch: Pair<String, String>?,
    val providerDeltas: List<SettingsProfileProviderDeltaRow>,
)

data class SettingsProfileTokenProviderRow(
    val providerId: String,
    val label: String,
    val tokens: Long,
    val estimatedCostUsd: Double?,
)

private fun compactModelLabel(key: String, label: String): String {
    val sep = key.indexOf('\u001f')
    return if (sep >= 0 && sep + 1 < key.length) key.substring(sep + 1) else label
}

private fun parseProfileTrends(
    coreRecent: kotlinx.serialization.json.JsonObject?,
    tokenRecent: kotlinx.serialization.json.JsonObject?,
): SettingsProfileTrendsProjection? {
    val yesterday = coreRecent?.obj("yesterday") ?: return null
    val last7d = coreRecent.obj("last7d") ?: return null
    val prev7d = coreRecent.obj("prev7d")
    val last30d = coreRecent.obj("last30d")

    val yesterdayPrompts = yesterday.long("prompts") ?: 0L
    val yTop = yesterday.objects("providers").firstOrNull()
    val yTopLabel = yTop?.string("label")
    val yTopPct = yTop?.double("percent")?.let { kotlin.math.round(it).toInt() }

    val last7dPrompts = last7d.long("prompts") ?: 0L
    val prev7dPrompts = prev7d?.long("prompts") ?: 0L
    val weekDeltaPct = if (prev7dPrompts > 0L) {
        kotlin.math.round(((last7dPrompts - prev7dPrompts).toDouble() / prev7dPrompts) * 100.0).toInt()
    } else null

    val totalTurnMs = last7d.long("totalTurnMs") ?: 0L
    val avgTaskSeconds = if (last7dPrompts > 0L && totalTurnMs >= 1000L) {
        (totalTurnMs / last7dPrompts / 1000L).toInt()
    } else null

    val weekdayPrompts = (last30d?.long("weekdayPrompts") ?: 0L)
    val weekendPrompts = (last30d?.long("weekendPrompts") ?: 0L)
    val rhythmTotal = weekdayPrompts + weekendPrompts
    val weekendPercent = if (rhythmTotal >= 15L && weekendPrompts > 0L) {
        kotlin.math.round((weekendPrompts.toDouble() / rhythmTotal) * 100.0).toInt()
    } else null

    val prevProviders = prev7d?.objects("providers").orEmpty()
    val currProviders = last7d.objects("providers")
    val prevTopProv = prevProviders.firstOrNull()
    val currTopProv = currProviders.firstOrNull()
    val providerSwitch = if (
        prev7dPrompts >= 8L && last7dPrompts >= 8L &&
        prevTopProv != null && currTopProv != null &&
        prevTopProv.string("key") != currTopProv.string("key") &&
        (prevTopProv.double("percent") ?: 0.0) >= 30.0 &&
        (currTopProv.double("percent") ?: 0.0) >= 30.0
    ) {
        val from = prevTopProv.string("label")
        val to = currTopProv.string("label")
        if (from != null && to != null) from to to else null
    } else null

    val prevTopModel = prev7d?.objects("models")?.firstOrNull()
    val currTopModel = last7d.objects("models").firstOrNull()
    val modelSwitch = if (
        prev7dPrompts >= 8L && last7dPrompts >= 8L &&
        prevTopModel != null && currTopModel != null &&
        prevTopModel.string("key") != currTopModel.string("key") &&
        (prevTopModel.double("percent") ?: 0.0) >= 30.0 &&
        (currTopModel.double("percent") ?: 0.0) >= 30.0
    ) {
        val fromKey = prevTopModel.string("key").orEmpty()
        val fromLabel = prevTopModel.string("label").orEmpty()
        val toKey = currTopModel.string("key").orEmpty()
        val toLabel = currTopModel.string("label").orEmpty()
        val from = compactModelLabel(fromKey, fromLabel)
        val to = compactModelLabel(toKey, toLabel)
        if (from.isNotBlank() && to.isNotBlank() && from != to) from to to else null
    } else null

    val prevMap = prevProviders.mapNotNull { p ->
        val k = p.string("key") ?: return@mapNotNull null
        val lbl = p.string("label") ?: k
        val cnt = p.double("count") ?: 0.0
        k to (lbl to cnt)
    }.toMap()
    val currMap = currProviders.mapNotNull { p ->
        val k = p.string("key") ?: return@mapNotNull null
        val lbl = p.string("label") ?: k
        val cnt = p.double("count") ?: 0.0
        k to (lbl to cnt)
    }.toMap()
    val deltas = (prevMap.keys + currMap.keys).mapNotNull { key ->
        val prevEntry = prevMap[key]
        val currEntry = currMap[key]
        val prevCount = prevEntry?.second ?: 0.0
        val currCount = currEntry?.second ?: 0.0
        if (prevCount < 5.0 || kotlin.math.abs(currCount - prevCount) < 3.0) return@mapNotNull null
        val pct = kotlin.math.round(((currCount - prevCount) / prevCount) * 100.0).toInt()
        if (kotlin.math.abs(pct) < 15) return@mapNotNull null
        val label = currEntry?.first ?: prevEntry!!.first
        SettingsProfileProviderDeltaRow(label, pct)
    }.sortedByDescending { kotlin.math.abs(it.deltaPercent) }.take(2)

    val yTokens = tokenRecent?.obj("yesterday")?.long("tokens")?.takeIf { it > 0L }
    val tokLast7d = tokenRecent?.obj("last7d")
    val inputTokens = tokLast7d?.long("inputTokens") ?: 0L
    val cacheRead = tokLast7d?.long("cacheReadTokens") ?: 0L
    val cacheWrite = tokLast7d?.long("cacheWriteTokens") ?: 0L
    val inputTotal = inputTokens + cacheRead + cacheWrite
    val cacheHitPercent = if (inputTotal >= 10_000L && cacheRead > 0L) {
        kotlin.math.round((cacheRead.toDouble() / inputTotal) * 100.0).toInt()
    } else null

    return SettingsProfileTrendsProjection(
        yesterdayPrompts = yesterdayPrompts,
        yesterdayTopProvider = yTopLabel,
        yesterdayTopProviderPercent = yTopPct,
        yesterdayTokens = yTokens,
        last7dPrompts = last7dPrompts,
        last7dDeltaPercent = weekDeltaPct,
        avgTaskSeconds = avgTaskSeconds,
        weekendPercent = weekendPercent,
        cacheHitPercent = cacheHitPercent,
        providerSwitch = providerSwitch,
        modelSwitch = modelSwitch,
        providerDeltas = deltas,
    )
}

internal fun projectProfile(
    devices: ProfileDevicesSnapshot?,
    core: ProfileCoreStatsSnapshot?,
    tokens: ProfileTokenStatsSnapshot?,
    identityResponse: ProfileIdentitySnapshot?,
): SettingsProfileProjection {
    val identity = identityResponse?.identity ?: core?.identity
    val totals = core?.canonical?.obj("totals")
    val insights = core?.canonical?.obj("insights")
    val tokensCanonical = tokens?.canonical
    val tokenProviderRows = tokensCanonical?.objects("providers").orEmpty().mapNotNull { value ->
        val providerId = value.string("provider") ?: return@mapNotNull null
        val tokenCount = value.long("tokens") ?: return@mapNotNull null
        SettingsProfileTokenProviderRow(
            providerId = providerId,
            label = value.string("label") ?: providerId,
            tokens = tokenCount,
            estimatedCostUsd = value.double("estimatedCostUsd"),
        )
    }
    val availableAccounts = core?.canonical?.objects("availableAccounts").orEmpty().mapNotNull { value ->
        val key = value.string("key") ?: value.string("provider") ?: return@mapNotNull null
        val label = value.string("label") ?: key
        SettingsProfileAccountOption(key, label)
    }
    val tokenByDate = tokensCanonical?.objects("daily").orEmpty().associate { day ->
        (day.string("date").orEmpty()) to (day.long("tokens") ?: 0L)
    }
    val coreDaily = core?.canonical?.objects("daily").orEmpty().ifEmpty {
        core?.canonical?.objects("activity").orEmpty()
    }
    val dailyActivity = if (coreDaily.isNotEmpty()) {
        coreDaily.mapNotNull { day ->
            val date = day.string("date") ?: return@mapNotNull null
            val prompts = day.long("prompts") ?: day.long("count") ?: 0L
            val dayTokens = day.long("tokens") ?: tokenByDate[date] ?: 0L
            SettingsProfileDailyBucket(date, prompts, dayTokens)
        }
    } else {
        tokenByDate.entries.sortedBy { it.key }.map { (date, tok) ->
            SettingsProfileDailyBucket(date, 0L, tok)
        }
    }
    val providerBreakdowns = core?.canonical?.objects("providers").orEmpty().mapNotNull { value ->
        val key = value.string("key") ?: value.string("provider") ?: return@mapNotNull null
        val label = value.string("label") ?: key
        val count = value.long("count") ?: value.long("prompts") ?: 0L
        val percent = value.double("percent") ?: 0.0
        SettingsProfileBreakdownRow(key, label, count, percent)
    }
    val modelBreakdowns = core?.canonical?.objects("models").orEmpty().mapNotNull { value ->
        val key = value.string("key") ?: value.string("model") ?: return@mapNotNull null
        val label = compactModelLabel(key, value.string("label") ?: key)
        val count = value.long("count") ?: value.long("prompts") ?: 0L
        val percent = value.double("percent") ?: 0.0
        SettingsProfileBreakdownRow(key, label, count, percent)
    }
    val costSum = tokenProviderRows.mapNotNull { it.estimatedCostUsd }.takeIf { it.isNotEmpty() }?.sum()
    val totalEstimatedCostUsd = tokensCanonical?.double("totalEstimatedCostUsd") ?: costSum
    return SettingsProfileProjection(
        identity = SettingsIdentityDraft(
            name = identity?.string("name").orEmpty(),
            handle = identity?.string("handle").orEmpty(),
            avatarColor = identity?.string("avatarColor") ?: SettingsIdentityDraft.Empty.avatarColor,
        ),
        devices = devices?.devices.orEmpty().mapNotNull { value ->
            val label = value.string("label") ?: return@mapNotNull null
            SettingsProfileDeviceRow(
                label = label,
                platform = value.string("platform").orEmpty(),
                current = value.bool("isCurrent") ||
                    value.string("id") == devices?.currentDeviceId,
                id = value.string("id").orEmpty(),
            )
        },
        totalThreads = totals?.long("totalThreads"),
        totalPrompts = totals?.long("totalPrompts"),
        messagesSent = totals?.long("messagesSent"),
        currentStreakDays = totals?.long("currentStreakDays"),
        goalsSet = totals?.long("goalsSet"),
        workflowRuns = insights?.long("workflowRuns"),
        subagentRuns = insights?.long("subagentRuns"),
        totalSkillsUsed = insights?.long("totalSkillsUsed"),
        mcpToolCalls = insights?.long("mcpToolCalls"),
        tokenStatsAvailable = tokens?.available == true,
        lifetimeTokens = tokensCanonical?.long("lifetimeTokens"),
        peakDayTokens = tokensCanonical?.long("peakDayTokens"),
        tokenProviders = tokenProviderRows,
        trends = parseProfileTrends(core?.canonical?.obj("recent"), tokensCanonical?.obj("recent")),
        availableAccounts = availableAccounts,
        dailyActivity = dailyActivity,
        providerBreakdowns = providerBreakdowns,
        modelBreakdowns = modelBreakdowns,
        totalEstimatedCostUsd = totalEstimatedCostUsd,
    )
}
