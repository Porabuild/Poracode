package com.poracode.app.ui.home

import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.ThreadConfig
import com.poracode.app.model.stringOrNull
import com.poracode.app.model.threads.ThreadPresentationMode
import com.poracode.app.ui.components.ComposerPermissionModes
import com.poracode.app.ui.components.EffortOrder
import com.poracode.app.ui.components.FamilyPickerRow
import com.poracode.app.ui.components.ModelFamilyMemberRef
import com.poracode.app.ui.components.ModelFamilySelectorMenu
import com.poracode.app.ui.components.ModelVisibility
import com.poracode.app.ui.components.ProjectedModelFamilies
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * Provider-neutral launch controls. Capability data is host-owned and is never
 * interpreted by provider name, so newly advertised agents work automatically.
 */
internal class HomeQuickComposeCatalog(
    private val status: AgentStatusEntry,
    private val presentationMode: ThreadPresentationMode,
    configuration: ThreadConfig,
    /** Shared settings override from the active host settings document. */
    private val userHiddenModels: JsonObject? = null,
    /** The host's "Show all permission modes" setting. */
    showAllPermissionModes: Boolean = false,
) {
    private val capabilities = resolveCapabilities(status, presentationMode, configuration.runtimeVariant)

    /** The shared Auto/Trusted permission rule for this surface. */
    val permissionModes = ComposerPermissionModes(capabilities, showAllPermissionModes)

    private val families: ProjectedModelFamilies = ProjectedModelFamilies.project(
        capabilities["modelFamilies"],
        options(capabilities["models"]).map(HomeQuickComposeOption::id),
    )

    val agentLabel: String = if (status.label.isBlank()) humanized(status.kind)
    else homeQuickComposeAgentLabel(status, presentationMode)

    private val advertisedModels: List<HomeQuickComposeOption> = options(capabilities["models"])

    private val pickerFamilies: ProjectedModelFamilies

    val models: List<HomeQuickComposeOption> = buildList {
        val raw = advertisedModels
        val hidden = ModelVisibility.hiddenModelIds(
            capabilities,
            userHiddenModels,
            status.kind,
            runtimeVariant = if (presentationMode == ThreadPresentationMode.Gui) {
                configuration.runtimeVariant ?: ModelVisibility.declaredGuiVariant(status)
            } else {
                null
            },
        )
        val visibleIds = ModelVisibility.visiblePickerIds(
            raw.map(HomeQuickComposeOption::id),
            hidden,
            configuration.model,
        ).toSet()
        val visible = raw.filter { it.id in visibleIds }
        pickerFamilies = ProjectedModelFamilies.project(
            capabilities["modelFamilies"],
            visible.map(HomeQuickComposeOption::id),
        )
        addAll(
            pickerFamilies.collapsePicker(visible) { it.id }.map { row ->
                when (row) {
                    is FamilyPickerRow.Kept -> row.option
                    is FamilyPickerRow.FamilyRow ->
                        HomeQuickComposeOption(row.family.model, row.family.label)
                }
            },
        )
        if (none { it.id == configuration.model } && !families.containsModel(configuration.model)) {
            add(0, HomeQuickComposeOption(configuration.model, humanized(configuration.model)))
        }
    }
    val modes: List<HomeQuickComposeOption> = options(capabilities["modes"])
    val approvalPolicies: List<HomeQuickComposeOption> =
        options(capabilities["approvalPolicies"])
    val slashCommands: List<HomeQuickComposeSlashCommand> =
        slashCommands(capabilities["slashCommands"])

    fun effortOptions(modelId: String): List<HomeQuickComposeOption> {
        val ref = families.familyForModel(modelId)
        if (ref != null && ref.family.effortEncoded) {
            return EffortOrder.sortIds(families.encodedEfforts(ref))
                .map { HomeQuickComposeOption(it, formatEffortLabel(it)) }
        }
        val modelEfforts = capabilities["modelEfforts"] as? JsonObject
        return options(modelEfforts?.get(modelId) ?: capabilities["efforts"], ::formatEffortLabel)
    }

    fun contextOptions(modelId: String): List<HomeQuickComposeOption> {
        val all = options(capabilities["contextSizes"])
        val modelContexts = capabilities["modelContextSizes"] as? JsonObject
        val allowed = (modelContexts?.get(modelId) as? JsonArray)
            ?.mapNotNull(JsonElement::stringOrNull)
            ?: return all
        return allowed.mapNotNull { id -> all.firstOrNull { it.id == id } }
    }

    /** Family-aware Fast availability: an encoded family needs an opposite-Fast sibling. */
    fun supportsFast(modelId: String): Boolean {
        val ref = families.familyForModel(modelId)
        if (ref != null && ref.family.fastEncoded) return families.fastAvailable(ref)
        return modelId in stringArray("fastModels")
    }

    fun supportsThinking(modelId: String): Boolean = modelId in stringArray("thinkingModels")

    /** Models that offer the provider's per-thread workflow-mode toggle. */
    fun supportsWorkflows(modelId: String): Boolean = modelId in stringArray("workflowModels")

    /** The provider's own name for the toggle; null falls back to the localized generic label. */
    val workflowLabel: String?
        get() = capabilities["workflowLabel"]?.stringOrNull()?.takeIf(String::isNotBlank)

    fun applyModel(configuration: ThreadConfig, modelId: String): ThreadConfig {
        val next = when {
            pickerFamilies.isFamilyRow(modelId) -> {
                val activeFamily = families.familyForModel(configuration.model)?.family
                val pickedFamily = pickerFamilies.familyForModel(modelId)?.family
                if (activeFamily != null && pickedFamily != null && activeFamily.label == pickedFamily.label &&
                    activeFamily.members.any { it.model == modelId }
                ) {
                    configuration
                } else {
                    pickerFamilies.applyFamilyRowEdit(configuration, modelId)
                        ?: families.applyFamilyRowEdit(configuration, modelId)
                        ?: configuration
                }
            }
            families.containsModel(modelId) ->
                families.applyModelEdit(configuration, modelId) ?: configuration
            else -> applyRawModel(configuration, modelId)
        }
        return next.copy(workflows = launchWorkflows(next, next.model))
    }

    fun applySelector(configuration: ThreadConfig, selectorId: String, optionId: String): ThreadConfig =
        families.applySelectorEdit(configuration, selectorId, optionId) ?: configuration

    fun applyEffort(configuration: ThreadConfig, effortId: String): ThreadConfig =
        families.applyEffortEdit(configuration, effortId) ?: configuration

    fun applyFast(configuration: ThreadConfig, fast: Boolean): ThreadConfig =
        families.applyFastEdit(configuration, fast) ?: configuration

    /** Membership-resolved label: a family member reads its family row label. */
    fun modelLabel(modelId: String): String {
        families.familyForModel(modelId)?.let { return it.family.label }
        return models.firstOrNull { it.id == modelId }?.label
            ?: advertisedModels.firstOrNull { it.id == modelId }?.label
            ?: humanized(modelId)
    }

    fun effortLabel(modelId: String, effort: String): String =
        effortOptions(modelId).firstOrNull { it.id == effort }?.label
            ?: formatEffortLabel(effort)

    fun familyDisplay(configuration: ThreadConfig): ModelFamilyMemberRef? {
        val ref = families.familyForModel(configuration.model) ?: return null
        return ref.takeIf { families.displayApplies(it, configuration) }
    }

    /** Selector menus reachable from the current member; empty outside families. */
    fun selectorMenus(configuration: ThreadConfig): List<ModelFamilySelectorMenu> {
        val ref = familyDisplay(configuration) ?: return emptyList()
        return families.selectorMenus(ref, configuration)
    }

    /** The displayed effort: encoded from the member inside a family, else stored. */
    fun displayEffort(configuration: ThreadConfig): String? {
        val ref = families.familyForModel(configuration.model) ?: return configuration.effort
        return families.displayEffort(ref, configuration)
    }

    /** The displayed Fast state: encoded from the member inside a family, else stored. */
    fun displayFast(configuration: ThreadConfig): Boolean? {
        val ref = families.familyForModel(configuration.model) ?: return configuration.fast
        return families.displayFast(ref, configuration)
    }

    fun displaySelectionId(configuration: ThreadConfig): String {
        val family = families.familyForModel(configuration.model)?.family ?: return configuration.model
        return models.firstOrNull { row -> family.members.any { it.model == row.id } }?.id
            ?: configuration.model
    }

    private fun applyRawModel(configuration: ThreadConfig, modelId: String): ThreadConfig {
        val efforts = effortOptions(modelId).mapTo(mutableSetOf()) { it.id }
        val contexts = contextOptions(modelId).mapTo(mutableSetOf()) { it.id }
        val nextEffort = configuration.effort?.takeIf { it in efforts }
            ?: defaultEffort(modelId)?.takeIf { it in efforts }
        val nextContext = configuration.contextSize?.takeIf { it in contexts }
            ?: defaultContext(modelId)
        return configuration.copy(
            model = modelId,
            effort = nextEffort,
            contextSize = nextContext,
            fast = if (supportsFast(modelId)) configuration.fast else false,
            thinking = if (supportsThinking(modelId)) configuration.thinking else false,
        )
    }

    /** A new chat states the defaults it starts with, so the picker shows what runs. */
    fun withDefaults(configuration: ThreadConfig): ThreadConfig {
        val base = normalize(configuration)
        val family = families.familyForModel(base.model)?.family
        val effortEncoded = family?.effortEncoded == true
        val relationBound = effortEncoded || family?.fastEncoded == true
        return base.copy(
            effort = if (effortEncoded) base.effort else base.effort ?: launchEffort(base.model),
            contextSize = if (relationBound) base.contextSize else base.contextSize ?: defaultContext(base.model),
        )
    }

    private fun launchEffort(modelId: String): String? {
        val efforts = effortOptions(modelId)
        return defaultEffort(modelId)?.takeIf { value -> efforts.any { it.id == value } }
            ?: efforts.firstOrNull()?.id
    }

    fun normalize(configuration: ThreadConfig): ThreadConfig {
        val model = if (
            models.any { it.id == configuration.model } ||
            advertisedModels.any { it.id == configuration.model } ||
            families.containsModel(configuration.model)
        ) {
            configuration.model
        } else {
            models.firstOrNull()?.id ?: configuration.model
        }
        val base = if (model == configuration.model) configuration else applyModel(configuration, model)
        val keepBasePermissions = base.approvalPolicy != null &&
            (approvalPolicies.isEmpty() || approvalPolicies.any { it.id == base.approvalPolicy })
        val composerDefault = if (keepBasePermissions) null else permissionModes.composerDefault()
        val ref = families.familyForModel(base.model)
        val relationBound = ref != null && (ref.family.effortEncoded || ref.family.fastEncoded)
        return base.copy(
            effort = if (ref != null && ref.family.effortEncoded) {
                base.effort
            } else {
                normalizeOptional(base.effort, effortOptions(base.model), defaultEffort(base.model))
            },
            contextSize = if (relationBound) {
                base.contextSize
            } else {
                normalizeOptional(
                    base.contextSize,
                    contextOptions(base.model),
                    capabilities["defaultContextSize"]?.stringOrNull(),
                )
            },
            fast = if (ref != null && ref.family.fastEncoded) {
                base.fast
            } else {
                base.fast?.let { if (supportsFast(base.model)) it else false }
            },
            thinking = if (relationBound) {
                base.thinking
            } else {
                base.thinking?.let { if (supportsThinking(base.model)) it else false }
            },
            workflows = launchWorkflows(base, base.model),
            mode = normalizeOptional(base.mode, modes),
            approvalPolicy = normalizeOptional(
                base.approvalPolicy.takeIf { keepBasePermissions } ?: composerDefault?.approvalPolicy,
                approvalPolicies,
                composerDefault?.approvalPolicy ?: capabilities["defaultApprovalPolicy"]?.stringOrNull(),
            ),
            approvalsReviewer = base.approvalsReviewer.takeIf { keepBasePermissions }
                ?: composerDefault?.approvalsReviewer,
            sandboxMode = base.sandboxMode.takeIf { keepBasePermissions } ?: composerDefault?.sandboxMode,
        )
    }

    private fun launchWorkflows(configuration: ThreadConfig, modelId: String): Boolean? =
        if (configuration.workflows == true && supportsWorkflows(modelId)) true else null

    /** The first size a model lists for itself, else the agent's default. */
    fun defaultContext(modelId: String): String? {
        val own = (capabilities["modelContextSizes"] as? JsonObject)?.get(modelId) as? JsonArray
        return contextOptions(modelId).firstOrNull()?.id.takeIf { !own.isNullOrEmpty() }
            ?: capabilities["defaultContextSize"]?.stringOrNull()
    }

    fun defaultEffort(modelId: String): String? {
        val perModel = capabilities["modelDefaultEfforts"] as? JsonObject
        return perModel?.get(modelId)?.stringOrNull()
            ?: capabilities["defaultEffort"]?.stringOrNull()
    }

    private fun normalizeOptional(
        current: String?,
        options: List<HomeQuickComposeOption>,
        preferred: String? = null,
    ): String? {
        if (current == null || options.isEmpty() || options.any { it.id == current }) return current
        return preferred?.takeIf { value -> options.any { it.id == value } }
            ?: options.first().id
    }

    private fun stringArray(key: String): Set<String> =
        (capabilities[key] as? JsonArray).orEmpty().mapNotNull(JsonElement::stringOrNull).toSet()

    internal companion object {
        fun resolveCapabilities(
            status: AgentStatusEntry,
            presentationMode: ThreadPresentationMode,
            selectedVariant: String?,
        ): JsonObject = HomeQuickComposeCatalogParsing.resolveCapabilities(status, presentationMode, selectedVariant)

        fun options(
            value: JsonElement?,
            formatId: (String) -> String = HomeQuickComposeCatalogParsing::humanized,
        ): List<HomeQuickComposeOption> = HomeQuickComposeCatalogParsing.options(value, formatId)

        fun formatEffortLabel(value: String): String = HomeQuickComposeCatalogParsing.formatEffortLabel(value)

        fun slashCommands(value: JsonElement?): List<HomeQuickComposeSlashCommand> =
            HomeQuickComposeCatalogParsing.slashCommands(value)

        fun humanized(value: String): String = HomeQuickComposeCatalogParsing.humanized(value)
    }
}
