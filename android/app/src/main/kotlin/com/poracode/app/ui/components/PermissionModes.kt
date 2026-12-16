package com.poracode.app.ui.components

import androidx.compose.runtime.staticCompositionLocalOf
import com.poracode.app.model.ThreadConfig
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull

/** Auto / Trusted / restricted classification of one permission choice. */
internal enum class PermissionModeKind { AUTO, TRUSTED, RESTRICTED }

/** The provider's declared Auto posture (`capabilities.autoApproval`). */
internal data class AutoApprovalPosture(
    val approvalPolicy: String,
    val approvalsReviewer: String? = null,
    val sandboxMode: String? = null,
)

/**
 * The composer permission control: a picker of the visible approval policies,
 * or (with "Show all permission modes" off and no Auto mode) a single Trusted
 * toggle that falls back to a restricted policy when switched off.
 */
internal sealed interface PermissionControl {
    data object Picker : PermissionControl
    data class TrustedToggle(val trustedPolicy: String, val fallbackPolicy: String) : PermissionControl
}

/**
 * The host's "Show all permission modes" setting for the active host, read
 * from its settings document. Absent (older hosts, not yet loaded) is off.
 */
internal val LocalShowAllPermissionModes = staticCompositionLocalOf { false }

/**
 * Native mirror of `src/shared/agents/permissionModes.ts`: the
 * provider-agnostic classification behind the composer permission picker.
 *
 * - Trusted: the provider's full-bypass approval policy (never asks).
 * - Auto: the provider's declared `autoApproval` posture.
 * - Restricted: every other mode.
 *
 * With the setting off (the default), pickers show only Auto and Trusted, plus
 * the thread's current policy when it is restricted, so an existing thread
 * never silently changes posture. Everything is read from the advertised
 * capability payload.
 */
private fun JsonObject.stringValue(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

internal object PermissionModes {
    /** Shared "never ask" vocabulary, most- to least-preferred. */
    private val fullBypassApprovalPolicies = listOf("bypassPermissions", "yolo", "never", "dontAsk")

    /** Advertised option ids, accepting both bare-string and `{ id }` entries. */
    fun optionIds(value: Any?): List<String> = (value as? JsonArray).orEmpty().mapNotNull { entry ->
        val id = (entry as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
            ?: ((entry as? JsonObject)?.get("id") as? JsonPrimitive)?.contentOrNull
        id?.takeIf(String::isNotEmpty)
    }

    private fun advertises(capabilities: JsonObject, id: String?): Boolean =
        id != null && id in optionIds(capabilities["approvalPolicies"])

    private fun supportsSandbox(capabilities: JsonObject, mode: String?): Boolean {
        if (mode.isNullOrEmpty()) return true
        val modes = optionIds(capabilities["sandboxModes"])
        return modes.isEmpty() || mode in modes
    }

    /** The advertised full-bypass ("Trusted") approval-policy id, if any. */
    fun trustedApprovalPolicy(capabilities: JsonObject): String? {
        if (!supportsSandbox(capabilities, trustedSandboxMode(capabilities))) return null
        val policies = optionIds(capabilities["approvalPolicies"])
        if (policies.isEmpty()) return null
        val bypass = capabilities["bypassPermissions"] as? JsonObject
        val declared = bypass?.stringValue("approvalPolicy")?.takeIf { it in policies }
        val preferDeclared = (bypass?.get("preferDeclaredApprovalPolicy") as? JsonPrimitive)?.booleanOrNull == true
        return if (preferDeclared) {
            declared
        } else {
            fullBypassApprovalPolicies.firstOrNull { it in policies } ?: declared
        }
    }

    /** The declared sandbox that completes the Trusted posture, if any. */
    fun trustedSandboxMode(capabilities: JsonObject): String? =
        (capabilities["bypassPermissions"] as? JsonObject)?.stringValue("sandboxMode")

    /** The provider's declared Auto posture when its approval policy is advertised. */
    fun autoApproval(capabilities: JsonObject): AutoApprovalPosture? {
        val auto = capabilities["autoApproval"] as? JsonObject ?: return null
        val policy = auto.stringValue("approvalPolicy")?.takeIf(String::isNotEmpty) ?: return null
        if (!advertises(capabilities, policy)) return null
        // A provider that declares the same id for both postures keeps it Trusted.
        if (policy == trustedApprovalPolicy(capabilities)) return null
        return AutoApprovalPosture(
            approvalPolicy = policy,
            approvalsReviewer = auto.stringValue("approvalsReviewer")?.takeIf(String::isNotEmpty),
            sandboxMode = auto.stringValue("sandboxMode")?.takeIf(String::isNotEmpty),
        )
    }

    /** Classify one approval-policy id. */
    fun classify(capabilities: JsonObject, policy: String?): PermissionModeKind = when {
        policy == null -> PermissionModeKind.RESTRICTED
        policy == trustedApprovalPolicy(capabilities) -> PermissionModeKind.TRUSTED
        policy == autoApproval(capabilities)?.approvalPolicy -> PermissionModeKind.AUTO
        else -> PermissionModeKind.RESTRICTED
    }

    /**
     * Classify a complete permission config. Declared Auto/Trusted companion
     * fields must match; an absent reviewer counts as the provider default.
     * An empty `sandboxModes` list accepts any declared sandbox, so a Trusted
     * sandbox must then match too.
     */
    fun classify(
        capabilities: JsonObject,
        approvalPolicy: String?,
        approvalsReviewer: String?,
        sandboxMode: String?,
    ): PermissionModeKind {
        val effectiveSandbox = sandboxMode?.takeIf(String::isNotEmpty)
            ?: capabilities.stringValue("defaultSandboxMode")
        val trusted = trustedApprovalPolicy(capabilities)
        if (trusted != null && approvalPolicy == trusted) {
            val sandbox = trustedSandboxMode(capabilities)
            if (sandbox == null || effectiveSandbox == sandbox) {
                return PermissionModeKind.TRUSTED
            }
        }
        val auto = autoApproval(capabilities)
        if (auto != null && approvalPolicy == auto.approvalPolicy) {
            val reviewer = approvalsReviewer?.takeIf(String::isNotEmpty)
                ?: capabilities.stringValue("defaultApprovalsReviewer")
            val reviewerMatches = auto.approvalsReviewer == null || reviewer == auto.approvalsReviewer
            val sandboxMatches = auto.sandboxMode == null || effectiveSandbox == auto.sandboxMode
            if (reviewerMatches && sandboxMatches) return PermissionModeKind.AUTO
        }
        return PermissionModeKind.RESTRICTED
    }

    /** Auto and Trusted always stay visible; a restricted option only when current or all are shown. */
    fun isVisible(kind: PermissionModeKind, isCurrent: Boolean, showAll: Boolean): Boolean =
        showAll || isCurrent || kind != PermissionModeKind.RESTRICTED

    /**
     * Approval policies a picker offers, in advertised order. A provider with
     * neither Auto nor Trusted keeps its full list.
     */
    fun <T> visibleApprovalPolicies(
        capabilities: JsonObject,
        options: List<T>,
        currentPolicy: String?,
        showAll: Boolean,
        id: (T) -> String,
    ): List<T> {
        if (showAll) return options
        val kinds = options.map { classify(capabilities, id(it)) }
        if (kinds.none { it != PermissionModeKind.RESTRICTED }) return options
        return options.filterIndexed { index, option ->
            isVisible(kinds[index], id(option) == currentPolicy, showAll = false)
        }
    }

    /**
     * The approval policy a new composer starts with: with the setting off, a
     * provider default the picker would hide becomes Trusted, else Auto.
     */
    fun composerDefaultApprovalPolicy(capabilities: JsonObject, showAll: Boolean): String? {
        val declared = capabilities.stringValue("defaultApprovalPolicy")
        if (showAll || optionIds(capabilities["approvalPolicies"]).isEmpty()) return declared
        if (declared != null && classify(capabilities, declared) != PermissionModeKind.RESTRICTED) return declared
        return trustedApprovalPolicy(capabilities) ?: autoApproval(capabilities)?.approvalPolicy ?: declared
    }

    /**
     * The restricted policy a Trusted toggle falls back to when switched off:
     * the provider's restricted default, then `default`, then the first
     * restricted option on offer.
     */
    fun restrictedFallback(capabilities: JsonObject, options: List<String>): String? {
        val restricted = options.filter { classify(capabilities, it) == PermissionModeKind.RESTRICTED }
        val declared = capabilities.stringValue("defaultApprovalPolicy")
        return restricted.firstOrNull { it == declared }
            ?: restricted.firstOrNull { it == "default" }
            ?: restricted.firstOrNull()
    }

    /** The composer permission control's shape for these capabilities. */
    fun control(capabilities: JsonObject, showAll: Boolean): PermissionControl {
        if (showAll || autoApproval(capabilities) != null) return PermissionControl.Picker
        val trusted = trustedApprovalPolicy(capabilities) ?: return PermissionControl.Picker
        val fallback = restrictedFallback(capabilities, optionIds(capabilities["approvalPolicies"]))
            ?: return PermissionControl.Picker
        return PermissionControl.TrustedToggle(trusted, fallback)
    }

    /**
     * The policy a new draft starts with plus the reviewer/sandbox it pins,
     * mirroring `composerPermissionCapabilities`: Auto and Trusted always emit
     * their full posture; a restricted declared default returns null so the
     * provider default stays untouched.
     */
    fun composerDefault(capabilities: JsonObject, showAll: Boolean): PermissionPosture? {
        val policy = composerDefaultApprovalPolicy(capabilities, showAll) ?: return null
        val auto = autoApproval(capabilities)
        return when {
            auto != null && policy == auto.approvalPolicy -> PermissionPosture(
                policy,
                auto.sandboxMode?.takeIf { supportsSandbox(capabilities, it) },
                auto.approvalsReviewer,
            )
            policy == trustedApprovalPolicy(capabilities) -> PermissionPosture(
                policy,
                trustedSandboxMode(capabilities),
            )
            policy == capabilities.stringValue("defaultApprovalPolicy") -> null
            else -> PermissionPosture(policy)
        }
    }

    /**
     * The complete posture one explicit choice applies. Auto and Trusted bring
     * their declared companions; restricted modes restore provider defaults.
     * A sandbox the surface does not advertise is never applied.
     */
    fun posture(capabilities: JsonObject, policy: String): PermissionPosture {
        val sandboxes = optionIds(capabilities["sandboxModes"])
        fun supported(value: String?) = value?.takeIf { sandboxes.isEmpty() || it in sandboxes }
        val defaultSandbox = capabilities.stringValue("defaultSandboxMode")
        val defaultReviewer = capabilities.stringValue("defaultApprovalsReviewer")
        val auto = autoApproval(capabilities)
        val trustedSandbox = trustedSandboxMode(capabilities)
        return when (classify(capabilities, policy)) {
            PermissionModeKind.TRUSTED -> PermissionPosture(
                approvalPolicy = policy,
                sandboxMode = supported(trustedSandbox),
                approvalsReviewer = if (defaultReviewer != null || auto?.approvalsReviewer != null) "" else null,
            )
            PermissionModeKind.AUTO -> PermissionPosture(
                approvalPolicy = policy,
                sandboxMode = supported(auto?.sandboxMode ?: defaultSandbox),
                approvalsReviewer = auto?.approvalsReviewer ?: defaultReviewer,
            )
            PermissionModeKind.RESTRICTED -> {
                val restrictedSandbox = defaultSandbox?.takeIf { it != trustedSandbox }
                    ?: auto?.sandboxMode?.takeIf { it != trustedSandbox }
                    ?: sandboxes.firstOrNull { it != trustedSandbox }
                PermissionPosture(
                    approvalPolicy = policy,
                    sandboxMode = supported(restrictedSandbox),
                    approvalsReviewer = defaultReviewer ?: auto?.approvalsReviewer?.let { "" },
                )
            }
        }
    }
}

/**
 * One permission choice applied as a unit. A null companion leaves the
 * draft's current value untouched.
 */
internal data class PermissionPosture(
    val approvalPolicy: String,
    val sandboxMode: String? = null,
    val approvalsReviewer: String? = null,
)

/**
 * The shared Auto/Trusted rule bound to one composer surface's capabilities:
 * which policies the picker shows, whether it collapses to a Trusted toggle,
 * and the complete posture an explicit choice applies.
 */
internal class ComposerPermissionModes(
    private val capabilities: JsonObject,
    val showAllPermissionModes: Boolean,
) {
    val control: PermissionControl = PermissionModes.control(capabilities, showAllPermissionModes)

    fun kind(policy: String): PermissionModeKind = PermissionModes.classify(capabilities, policy)

    /** The configured policy, else the provider default the host applies. */
    fun effectivePolicy(configuration: ThreadConfig): String? =
        configuration.approvalPolicy ?: capabilities.stringValue("defaultApprovalPolicy")

    fun <T> visible(options: List<T>, configuration: ThreadConfig, id: (T) -> String): List<T> =
        PermissionModes.visibleApprovalPolicies(
            capabilities,
            options,
            effectivePolicy(configuration),
            showAllPermissionModes,
            id,
        )

    private fun configurationKind(configuration: ThreadConfig): PermissionModeKind =
        PermissionModes.classify(
            capabilities,
            effectivePolicy(configuration),
            configuration.approvalsReviewer,
            configuration.sandboxMode ?: capabilities.stringValue("defaultSandboxMode"),
        )

    /**
     * An option is selected when the policy matches and its declared Auto or
     * Trusted companions (reviewer, sandbox) match too.
     */
    fun isOptionSelected(optionId: String, configuration: ThreadConfig): Boolean {
        if (effectivePolicy(configuration) != optionId) return false
        val optionKind = PermissionModes.classify(capabilities, optionId)
        return optionKind == PermissionModeKind.RESTRICTED || configurationKind(configuration) == optionKind
    }

    fun isTrustedSelected(configuration: ThreadConfig): Boolean =
        configurationKind(configuration) == PermissionModeKind.TRUSTED

    /** Apply one explicit choice with its declared reviewer/sandbox companions. */
    fun apply(configuration: ThreadConfig, policy: String): ThreadConfig {
        if (policy !in PermissionModes.optionIds(capabilities["approvalPolicies"])) return configuration
        val posture = PermissionModes.posture(capabilities, policy)
        return configuration.copy(
            approvalPolicy = posture.approvalPolicy,
            sandboxMode = posture.sandboxMode ?: configuration.sandboxMode,
            approvalsReviewer = posture.approvalsReviewer ?: configuration.approvalsReviewer,
        )
    }

    /** Switch the Trusted toggle: on applies Trusted, off the restricted fallback. */
    fun applyTrusted(configuration: ThreadConfig, isOn: Boolean): ThreadConfig {
        val toggle = control as? PermissionControl.TrustedToggle ?: return configuration
        return apply(configuration, if (isOn) toggle.trustedPolicy else toggle.fallbackPolicy)
    }

    /** The default posture of a new draft, or null when the provider default stays. */
    fun composerDefault(): PermissionPosture? =
        PermissionModes.composerDefault(capabilities, showAllPermissionModes)
}
