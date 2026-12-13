package com.poracode.app.ui.richchat

import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.WindowsProjectLocation
import com.poracode.app.model.WslProjectLocation
import com.poracode.app.ui.settings.SettingsProviderUsageRow
import java.net.URLEncoder
import com.poracode.app.ui.settings.SettingsUsageMeter

/** Reported quota periods, independent of provider names and collector payloads. */
internal data class RichChatUsageRings(val outerPercent: Double?, val innerPercent: Double?)

internal object RichChatProviderUsagePresentation {
    fun resolve(
        agentKind: String,
        instanceId: String?,
        rows: List<SettingsProviderUsageRow>,
        runtimeVariant: String? = null,
        providerSessionId: String? = null,
        wslDistro: String? = null,
        executionEnvironmentKind: String? = null,
        location: ProjectLocation? = null,
    ): SettingsProviderUsageRow? {
        val base = agentKind.substringBefore(':')
        val profileSuffix = when {
            !instanceId.isNullOrEmpty() -> ":$instanceId"
            ':' in agentKind -> agentKind.substring(base.length)
            else -> ""
        }
        val isGrokFamily = base == "grok" || base == "cursor"
        val canonicalId = if (isGrokFamily) "grok$profileSuffix" else "$base$profileSuffix"
        val distro = if (executionEnvironmentKind != null) {
            if (executionEnvironmentKind == "wsl") wslDistro else null
        } else {
            wslDistro ?: (location as? WslProjectLocation)?.distro
        }
        val isWindows = executionEnvironmentKind == "windows" ||
            (executionEnvironmentKind == null && wslDistro == null && location is WindowsProjectLocation)
        val legacyId = when {
            !isGrokFamily -> canonicalId
            base == "cursor" || providerSessionId?.startsWith("sdk:") == true || runtimeVariant == "sdk" ->
                "cursor$profileSuffix"
            profileSuffix.isEmpty() -> canonicalId
            !distro.isNullOrEmpty() -> {
                val encoded = URLEncoder.encode(distro, Charsets.UTF_8.name())
                    .replace("+", "%20").replace("%7E", "~").replace("%21", "!")
                    .replace("%27", "'").replace("%28", "(").replace("%29", ")")
                "$canonicalId@wsl:$encoded"
            }
            isWindows -> "$canonicalId@native"
            else -> canonicalId
        }
        val canonical = rows.firstOrNull { it.providerId == canonicalId && it.status != "unsupported" }
        val legacy = if (legacyId != canonicalId) {
            rows.firstOrNull { it.providerId == legacyId && it.status != "unsupported" }
        } else {
            null
        }
        return if (legacy != null && (canonical == null || canonical.status == "auth-missing")) legacy else canonical
    }

    fun rings(row: SettingsProviderUsageRow?): RichChatUsageRings {
        val layout = row?.ringLayout ?: return RichChatUsageRings(null, null)
        val windows = row.meters.filter { it.usedPercent.isFinite() }
        val outer = windows.firstOrNull { it.id == layout.outerWindowId }
        val inner = windows.firstOrNull { it.id == layout.innerWindowId }
        return RichChatUsageRings(
            (outer ?: inner)?.usedPercent?.coerceIn(0.0, 100.0),
            if (outer == null) null else inner?.usedPercent?.coerceIn(0.0, 100.0),
        )
    }
}
