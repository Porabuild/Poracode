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
        location: ProjectLocation? = null,
    ): SettingsProviderUsageRow? {
        val base = agentKind.substringBefore(':')
        val profile = instanceId?.takeIf(String::isNotEmpty)?.let { "$base:$it" } ?: agentKind
        val distro = wslDistro ?: (location as? WslProjectLocation)?.distro
        val providerId = when {
            base != "grok" -> profile
            providerSessionId?.startsWith("sdk:") == true || runtimeVariant == "sdk" ->
                "cursor" + profile.removePrefix("grok")
            !profile.startsWith("grok:") -> profile
            !distro.isNullOrEmpty() -> {
                val encoded = URLEncoder.encode(distro, Charsets.UTF_8.name())
                    .replace("+", "%20").replace("%7E", "~").replace("%21", "!")
                    .replace("%27", "'").replace("%28", "(").replace("%29", ")")
                "$profile@wsl:$encoded"
            }
            location is WindowsProjectLocation -> "$profile@native"
            else -> profile
        }
        return rows.firstOrNull { it.providerId == providerId && it.status != "unsupported" }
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
