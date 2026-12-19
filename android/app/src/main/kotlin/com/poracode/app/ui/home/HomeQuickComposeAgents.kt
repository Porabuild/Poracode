package com.poracode.app.ui.home

import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.PosixProjectLocation
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.WindowsProjectLocation
import com.poracode.app.model.WslProjectLocation
import com.poracode.app.model.stringOrNull
import com.poracode.app.model.threads.ThreadPresentationMode
import com.poracode.app.session.HostPresentation
import com.poracode.app.session.replay.HostReplayCacheUi
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

internal fun homeQuickComposeAgents(
    location: ProjectLocation,
    replay: HostReplayCacheUi,
    presentationMode: ThreadPresentationMode,
): List<AgentStatusEntry> = homeQuickComposeStatuses(location, replay)
    .filter { it.installed && supportsPresentation(it, presentationMode) }
    .distinctBy(AgentStatusEntry::kind)
    .sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.label.ifBlank { it.kind } })

internal data class HomeQuickComposeRuntime(
    val id: String,
    val mode: ThreadPresentationMode,
) {
    val variant: String? get() = id.takeIf { mode == ThreadPresentationMode.Gui }
}

/**
 * Resolves a legacy provider alias through host-advertised `legacyKinds` capability metadata.
 * Shared code stays strictly provider-agnostic and never branches on a specific provider name.
 */
internal fun canonicalHomeQuickComposeKind(
    kind: String,
    agents: List<AgentStatusEntry> = emptyList(),
): String {
    if (kind.isBlank() || agents.isEmpty()) return kind
    val prefix = kind.substringBefore(':')
    val suffix = kind.removePrefix(prefix)
    val match = agents.firstOrNull { status ->
        val rawLegacy = status.raw["legacyKinds"] as? JsonArray
        val capLegacy = status.capabilities["legacyKinds"] as? JsonArray
        rawLegacy?.any { it.stringOrNull() == prefix } == true ||
            capLegacy?.any { it.stringOrNull() == prefix } == true
    } ?: return kind
    return match.kind.substringBefore(':') + suffix
}

/**
 * Resolves selectable runtime variants purely from host-declared `runtimeVariants` metadata.
 * A runtime picker is advertised when a provider declares multiple runtime variants.
 */
internal fun homeQuickComposeRuntimes(status: AgentStatusEntry): List<HomeQuickComposeRuntime> {
    val variants = status.raw["runtimeVariants"] as? JsonObject ?: return emptyList()
    if (variants.size < 2) return emptyList()
    return buildList {
        val presentationModes = status.capabilities["presentationModes"] as? JsonArray
        if (presentationModes?.any { it.stringOrNull() == "terminal" } == true) {
            add(HomeQuickComposeRuntime("cli", ThreadPresentationMode.Terminal))
        }
        variants.entries.forEach { (id, rawVariant) ->
            val variant = rawVariant as? JsonObject ?: return@forEach
            val requiresAuth = id == "sdk" || (variant["requiresAuth"] as? JsonPrimitive)?.booleanOrNull == true
            val authOk = !requiresAuth || variant["authState"]?.stringOrNull() == "authenticated"
            if ((variant["installed"] as? JsonPrimitive)?.booleanOrNull == true &&
                variant["presentationMode"]?.stringOrNull() == "gui" &&
                authOk
            ) {
                add(HomeQuickComposeRuntime(id, ThreadPresentationMode.Gui))
            }
        }
    }
}

/** Providers can advertise a distinct runtime suffix for each presentation. */
internal fun homeQuickComposeAgentLabel(
    status: AgentStatusEntry,
    mode: ThreadPresentationMode,
): String {
    val label = status.label.ifBlank { status.kind }
    if (homeQuickComposeRuntimes(status).isNotEmpty()) return label
    val scopes = status.capabilities["presentationCapabilities"] as? JsonObject
    fun scopedRuntime(key: String) = (scopes?.get(key) as? JsonObject)
        ?.get("runtimeLabel")?.stringOrNull()?.takeIf(String::isNotBlank)
    val runtime = scopedRuntime(mode.wireValue) ?: return label
    if (scopedRuntime("terminal") == null || scopedRuntime("gui") == null || label.endsWith(" $runtime")) {
        return label
    }
    return "$label $runtime"
}

internal fun homeQuickComposeAgentOptions(
    agents: List<AgentStatusEntry>,
    mode: ThreadPresentationMode,
): List<HomeQuickComposeOption> = agents.map {
    HomeQuickComposeOption(it.kind, homeQuickComposeAgentLabel(it, mode))
}

internal fun homeQuickComposeStatuses(
    location: ProjectLocation,
    replay: HostReplayCacheUi,
): List<AgentStatusEntry> = when (location) {
    is WindowsProjectLocation -> if (replay.agentWindowsLoaded) {
        replay.agentWindowsStatuses
    } else {
        replay.agentMergedStatuses.values.filter { it.envKind == AgentStatusEntry.ENV_WINDOWS }
    }
    is WslProjectLocation -> if (replay.agentWslLoaded) {
        replay.agentWslStatuses.filter { it.envDistro == location.distro }
    } else {
        replay.agentMergedStatuses.values.filter {
            it.envKind == AgentStatusEntry.ENV_WSL && it.envDistro == location.distro
        }
    }
    is PosixProjectLocation -> replay.agentMergedStatuses.values.filter {
        it.envKind == AgentStatusEntry.ENV_POSIX || it.envKind.isEmpty()
    }
}

internal fun supportsPresentation(
    status: AgentStatusEntry,
    mode: ThreadPresentationMode,
): Boolean {
    val multiVariants = status.raw["runtimeVariants"] as? JsonObject
    if (multiVariants != null && multiVariants.size >= 2) {
        return homeQuickComposeRuntimes(status).any { it.mode == mode }
    }
    val capabilities = status.capabilities
    val modes = (capabilities["presentationModes"] as? JsonArray)
        ?.mapNotNull(JsonElement::stringOrNull)
        ?.filter(String::isNotBlank)
    if (!modes.isNullOrEmpty()) return mode.wireValue in modes
    capabilities["presentationMode"]?.stringOrNull()?.let { return it == mode.wireValue }
    val scoped = capabilities["presentationCapabilities"] as? JsonObject
    if (scoped?.containsKey(mode.wireValue) == true) return true
    if (multiVariants != null) {
        val hasMode = multiVariants.values.any { variant ->
            (variant as? JsonObject)?.get("presentationMode")?.stringOrNull() == mode.wireValue
        }
        if (hasMode) return true
    }
    return true
}

internal fun homeQuickComposePresentationModes(
    location: ProjectLocation,
    replay: HostReplayCacheUi,
): List<ThreadPresentationMode> = ThreadPresentationMode.entries.filter { mode ->
    homeQuickComposeStatuses(location, replay).any { it.installed && supportsPresentation(it, mode) }
}

internal fun homeQuickComposeWorktrees(
    projectId: String,
    items: List<HostPresentation.UnifiedThreadItem>,
): List<HomeQuickComposeWorktree> = items.asSequence()
    .filter { it.project.id == projectId }
    .mapNotNull { item ->
        val path = item.thread.worktreePath?.takeIf(String::isNotBlank) ?: return@mapNotNull null
        HomeQuickComposeWorktree(
            path = path,
            branch = item.thread.worktreeBranch?.takeIf(String::isNotBlank),
        )
    }
    .distinctBy { it.path }
    .sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.branch ?: it.path.orEmpty() })
    .toList()
