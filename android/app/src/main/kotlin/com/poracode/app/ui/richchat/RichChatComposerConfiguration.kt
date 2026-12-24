package com.poracode.app.ui.richchat

import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.RemoteSlashCommand
import com.poracode.app.model.ThreadConfig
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
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

internal data class RichChatComposerOption(
    val id: String,
    val label: String,
    /** Provider-content pricing text, surfaced verbatim as a muted row hint. */
    val modelDescription: String? = null,
)

/** Provider-agnostic controls derived only from the host's advertised capability payload. */
internal class RichChatComposerControlCatalog(
    agentStatus: AgentStatusEntry,
    configuration: ThreadConfig,
    threadSlashCommands: List<RemoteSlashCommand>? = null,
    private val live: RichChatLiveSessionControls? = null,
    private val userHiddenModels: JsonObject? = null,
    showAllPermissionModes: Boolean = false,
) {
    val agentLabel: String = agentStatus.label
    private val capabilities = RichChatComposerCapabilities.resolvedGuiCapabilities(
        agentStatus,
        configuration.runtimeVariant,
    )

    val permissionModes = ComposerPermissionModes(capabilities, showAllPermissionModes)

    val contextSizeReloadStopsSubagents: Boolean
        get() = (capabilities["contextSizeReloadStopsSubagents"] as? JsonPrimitive)?.booleanOrNull == true

    fun confirmsContextChange(previous: ThreadConfig, next: ThreadConfig, hasStartedSession: Boolean): Boolean {
        if (!hasStartedSession || (capabilities["contextSizeChangeReloadsSession"] as? JsonPrimitive)?.booleanOrNull != true) return false
        return previous.contextSize != next.contextSize
    }

    private val families: ProjectedModelFamilies = ProjectedModelFamilies.project(
        capabilities["modelFamilies"],
        (live?.model?.options ?: composerOptions(capabilities["models"])).map { it.id },
    )

    private val modelDescriptions: Map<String, String> = composerOptions(capabilities["models"])
        .mapNotNull { option -> option.modelDescription?.let { option.id to it } }
        .toMap()

    private val advertisedModels: List<RichChatComposerOption> = live?.model?.options
        ?.map { option -> option.copy(modelDescription = modelDescriptions[option.id]) }
        ?: composerOptions(capabilities["models"])

    private val pickerFamilies: ProjectedModelFamilies

    val models: List<RichChatComposerOption> = buildList {
        val advertised = advertisedModels
        val hidden = ModelVisibility.hiddenModelIds(
            capabilities,
            userHiddenModels,
            agentStatus.kind,
            runtimeVariant = configuration.runtimeVariant ?: ModelVisibility.declaredGuiVariant(agentStatus),
        )
        val visibleIds = ModelVisibility.visiblePickerIds(
            advertised.map(RichChatComposerOption::id),
            hidden,
            configuration.model,
        ).toSet()
        val visible = advertised.filter { it.id in visibleIds }
        pickerFamilies = ProjectedModelFamilies.project(
            capabilities["modelFamilies"],
            visible.map(RichChatComposerOption::id),
        )
        addAll(
            pickerFamilies.collapsePicker(visible) { it.id }.map { row ->
                when (row) {
                    is FamilyPickerRow.Kept -> row.option
                    is FamilyPickerRow.FamilyRow -> RichChatComposerOption(row.family.model, row.family.label)
                }
            },
        )
        if (none { it.id == configuration.model } && !families.containsModel(configuration.model)) {
            add(0, RichChatComposerOption(configuration.model, humanizedComposerId(configuration.model)))
        }
    }

    val modelEntries: List<RichChatComposerModelEntry> =
        live?.model?.let { liveModel ->
            projectGroupedModelEntries(
                models,
                declaredLabels = liveModel.groupLabels,
                explicitGroups = liveModel.valueGroups,
                fallbackGroup = { null },
            )
        } ?: projectModelEntries(
            models,
            capabilities["subProviders"],
            capabilities["modelSubProvider"],
        )

    val modes: List<RichChatComposerOption> = composerOptions(capabilities["modes"])
    val approvalPolicies: List<RichChatComposerOption> = composerOptions(capabilities["approvalPolicies"])
    val slashCommands: List<RichChatSlashCommandOption> = threadSlashCommands
        ?.mapNotNull(::composerSlashCommand)
        ?.deduplicatedByDisplayId()
        ?: composerSlashCommands(capabilities["slashCommands"])

    fun modelLabel(modelId: String): String {
        families.familyForModel(modelId)?.let { return it.family.label }
        return models.firstOrNull { it.id == modelId }?.label
            ?: advertisedModels.firstOrNull { it.id == modelId }?.label
            ?: humanizedComposerId(modelId)
    }

    fun effortLabel(modelId: String, effort: String): String =
        effortOptions(modelId).firstOrNull { it.id == effort }?.label ?: formatComposerEffortLabel(effort)

    fun effortOptions(modelId: String): List<RichChatComposerOption> {
        val ref = families.familyForModel(modelId)
        if (ref != null && ref.family.effortEncoded) {
            return EffortOrder.sortIds(families.encodedEfforts(ref))
                .map { RichChatComposerOption(it, formatComposerEffortLabel(it)) }
        }
        if (modelId == live?.nativeModelId) return live?.effort?.options ?: emptyList()
        val modelEfforts = capabilities["modelEfforts"] as? JsonObject
        return composerOptions(modelEfforts?.get(modelId) ?: capabilities["efforts"], ::formatComposerEffortLabel)
    }

    fun contextOptions(modelId: String): List<RichChatComposerOption> {
        if (modelId == live?.nativeModelId) live?.context?.let { return it.options }
        val all = composerOptions(capabilities["contextSizes"])
        val modelContexts = capabilities["modelContextSizes"] as? JsonObject
        val allowed = (modelContexts?.get(modelId) as? JsonArray)
            ?.mapNotNull(JsonElement::composerStringValue)
            ?: return all
        return allowed.mapNotNull { id -> all.firstOrNull { it.id == id } }
    }

    fun supportsFast(modelId: String): Boolean {
        val ref = families.familyForModel(modelId)
        if (ref != null && ref.family.fastEncoded) return families.fastAvailable(ref)
        return (modelId == live?.nativeModelId && live?.fastSupported == true) ||
            modelId in RichChatComposerCapabilities.stringArray(capabilities, "fastModels")
    }

    fun supportsThinking(modelId: String): Boolean =
        (modelId == live?.nativeModelId && live?.thinkingSupported == true) ||
            modelId in RichChatComposerCapabilities.stringArray(capabilities, "thinkingModels")

    fun supportsWorkflows(modelId: String): Boolean =
        modelId in RichChatComposerCapabilities.stringArray(capabilities, "workflowModels")

    val workflowLabel: String?
        get() = capabilities["workflowLabel"].composerStringValue()?.takeIf(String::isNotBlank)

    fun slashSuggestions(
        draft: String,
        selectionStart: Int = draft.length,
        selectionEnd: Int = selectionStart,
    ): List<RichChatSlashCommandOption> {
        val reference = RichChatSkillReference.atCaret(draft, selectionStart, selectionEnd)
        if (reference != null) {
            return slashCommands.filter {
                it.skill != null && it.displayId.contains(reference.query, ignoreCase = true)
            }
        }
        if (!draft.startsWith("/") || draft.any(Char::isWhitespace)) return emptyList()
        val query = draft.drop(1).lowercase()
        return slashCommands.filter {
            it.displayId.lowercase().startsWith(query) || it.id.lowercase().startsWith(query)
        }
    }

    fun normalize(configuration: ThreadConfig): ThreadConfig {
        val ref = families.familyForModel(configuration.model)
        val relationBound = ref != null && (ref.family.effortEncoded || ref.family.fastEncoded)
        return configuration.copy(
            effort = if (ref != null && ref.family.effortEncoded) {
                configuration.effort
            } else {
                RichChatComposerCapabilities.normalizeOptional(
                    configuration.effort,
                    effortOptions(configuration.model),
                    defaultEffort(configuration.model),
                )
            },
            contextSize = if (relationBound) {
                configuration.contextSize
            } else {
                RichChatComposerCapabilities.normalizeOptional(
                    configuration.contextSize,
                    contextOptions(configuration.model),
                    capabilities["defaultContextSize"].composerStringValue(),
                )
            },
            fast = if (ref != null && ref.family.fastEncoded) {
                configuration.fast
            } else {
                configuration.fast?.let { if (supportsFast(configuration.model)) it else false }
            },
            thinking = if (relationBound) {
                configuration.thinking
            } else {
                configuration.thinking?.let { if (supportsThinking(configuration.model)) it else false }
            },
            workflows = configuration.workflows?.let {
                if (supportsWorkflows(configuration.model)) it else false
            },
            mode = RichChatComposerCapabilities.normalizeOptional(configuration.mode, modes),
            approvalPolicy = RichChatComposerCapabilities.normalizeOptional(
                configuration.approvalPolicy ?: (capabilities["bypassPermissions"] as? JsonObject)
                    ?.get("preferDeclaredApprovalPolicy")
                    ?.let { it as? JsonPrimitive }
                    ?.booleanOrNull
                    ?.takeIf { it }
                    ?.let { capabilities["defaultApprovalPolicy"]?.composerStringValue() },
                approvalPolicies,
            ),
        )
    }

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
        return if (next.workflows == true && !supportsWorkflows(next.model)) {
            next.copy(workflows = false)
        } else {
            next
        }
    }

    fun applySelector(configuration: ThreadConfig, selectorId: String, optionId: String): ThreadConfig =
        families.applySelectorEdit(configuration, selectorId, optionId) ?: configuration

    fun applyEffort(configuration: ThreadConfig, effortId: String): ThreadConfig =
        families.applyEffortEdit(configuration, effortId) ?: configuration

    fun applyFast(configuration: ThreadConfig, fast: Boolean): ThreadConfig =
        families.applyFastEdit(configuration, fast) ?: configuration

    fun familyDisplay(configuration: ThreadConfig): ModelFamilyMemberRef? {
        val ref = families.familyForModel(configuration.model) ?: return null
        return ref.takeIf { families.displayApplies(it, configuration) }
    }

    fun selectorMenus(configuration: ThreadConfig): List<ModelFamilySelectorMenu> {
        val ref = familyDisplay(configuration) ?: return emptyList()
        return families.selectorMenus(ref, configuration)
    }

    fun displayEffort(configuration: ThreadConfig): String? {
        val ref = families.familyForModel(configuration.model) ?: return configuration.effort
        return families.displayEffort(ref, configuration)
    }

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
            thinking = supportsThinking(modelId),
        )
    }

    /** The first size a model lists for itself, else the agent's default. */
    fun defaultContext(modelId: String): String? {
        val own = (capabilities["modelContextSizes"] as? JsonObject)?.get(modelId) as? JsonArray
        return contextOptions(modelId).firstOrNull()?.id.takeIf { !own.isNullOrEmpty() }
            ?: capabilities["defaultContextSize"].composerStringValue()
    }

    fun defaultEffort(modelId: String): String? {
        if (modelId == live?.nativeModelId) return live?.effort?.currentValue
        val perModel = capabilities["modelDefaultEfforts"] as? JsonObject
        return perModel?.get(modelId).composerStringValue()
            ?: capabilities["defaultEffort"].composerStringValue()
    }
}
