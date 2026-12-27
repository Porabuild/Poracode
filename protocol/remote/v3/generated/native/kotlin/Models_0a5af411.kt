// GENERATED FILE. Do not edit by hand.
package com.poracode.remote.v3.generated

import kotlinx.serialization.*
import kotlinx.serialization.descriptors.*
import kotlinx.serialization.encoding.*
import kotlinx.serialization.json.*
@Serializable
data class RoutesettingsU2DReadResponseU2DSettingsU2DExperimentalRuntimeU2DHelpersU2DItem_d39fe03ba5(
    @SerialName("arch") val arch: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b,
    @SerialName("helper") val helper: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b,
    @SerialName("helperVersion") val helperVersion: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b,
    @SerialName("platform") val platform: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b,
    @SerialName("protocolVersion") val protocolVersion: Long,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("arch", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("helper", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("helperVersion", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("platform", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("protocolVersion", "Long", true, false, -9007199254740991.0, 9007199254740991.0, null, null, null, null, null, null, listOf()),
        ), listOf())
    }
}

@Serializable
data class RoutesettingsU2DReadResponseU2DSettingsU2DExperimentalRuntime_cc9c9853f6(
    @SerialName("activeBackend") val activeBackend: RoutesettingsU2DReadResponseU2DSettingsU2DBloodHelpersBackend_23db96c617,
    @SerialName("available") val available: Boolean,
    @SerialName("environmentOverride") val environmentOverride: Boolean,
    @SerialName("experimentalBuild") val experimentalBuild: RemoteField<Boolean> = RemoteField.Missing,
    @SerialName("failedHelper") val failedHelper: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
    @SerialName("fallbackReason") val fallbackReason: RemoteField<RoutesettingsU2DReadResponseU2DSettingsU2DExperimentalRuntimeU2DFallbackReason_0c5bb71eac> = RemoteField.Missing,
    @SerialName("frontendAvailable") val frontendAvailable: Boolean,
    @SerialName("helpers") val helpers: List<RoutesettingsU2DReadResponseU2DSettingsU2DExperimentalRuntimeU2DHelpersU2DItem_d39fe03ba5>,
    @SerialName("requestedBackend") val requestedBackend: RoutesettingsU2DReadResponseU2DSettingsU2DBloodHelpersBackend_23db96c617,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("activeBackend", "RoutesettingsU2DReadResponseU2DSettingsU2DBloodHelpersBackend_23db96c617", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("available", "Boolean", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("environmentOverride", "Boolean", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("experimentalBuild", "Boolean", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("failedHelper", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("fallbackReason", "RoutesettingsU2DReadResponseU2DSettingsU2DExperimentalRuntimeU2DFallbackReason_0c5bb71eac", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("frontendAvailable", "Boolean", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("helpers", "List<RoutesettingsU2DReadResponseU2DSettingsU2DExperimentalRuntimeU2DHelpersU2DItem_d39fe03ba5>", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("requestedBackend", "RoutesettingsU2DReadResponseU2DSettingsU2DBloodHelpersBackend_23db96c617", true, false, null, null, null, null, null, null, null, null, listOf()),
        ), listOf())
    }
}

@Serializable
enum class RoutesettingsU2DReadResponseU2DSettingsU2DFollowUpBehavior_6fcb1a55c0 {
    @SerialName("steer") STEER,
    @SerialName("queue") QUEUE,
}

@Serializable
data class RoutesettingsU2DReadResponseU2DSettingsU2DHostResourceAdmission_055b174643(
    @SerialName("maxActiveAgentSessions") val maxActiveAgentSessions: Long,
    @SerialName("maxActiveGenerationHelpers") val maxActiveGenerationHelpers: Long,
    @SerialName("maxActiveTerminalShells") val maxActiveTerminalShells: Long,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("maxActiveAgentSessions", "Long", true, false, 0.0, 9007199254740991.0, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("maxActiveGenerationHelpers", "Long", true, false, 0.0, 9007199254740991.0, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("maxActiveTerminalShells", "Long", true, false, 0.0, 9007199254740991.0, null, null, null, null, null, null, listOf()),
        ), listOf())
    }
}

@Serializable
data class RoutesettingsU2DReadResponseU2DSettingsU2DInstalledPluginsU2DValue_343472a6ca(
    @SerialName("disabledMcpServerNames") val disabledMcpServerNames: List<String>,
    @SerialName("disabledSkillIds") val disabledSkillIds: List<String>,
    @SerialName("enabled") val enabled: Boolean,
    @SerialName("version") val version: String,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("disabledMcpServerNames", "List<String>", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("disabledSkillIds", "List<String>", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("enabled", "Boolean", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("version", "String", true, false, null, null, 1, null, null, null, null, null, listOf()),
        ), listOf())
    }
}

typealias RoutesettingsU2DReadResponseU2DSettingsU2DInstalledPlugins_e356e4b5f6 = Map<String, RoutesettingsU2DReadResponseU2DSettingsU2DInstalledPluginsU2DValue_343472a6ca>

@Serializable
enum class RoutesettingsU2DReadResponseU2DSettingsU2DMemoryU2DCaptureTiming_b0eed3c52a {
    @SerialName("settle-2m") SETTLEU2D2M,
    @SerialName("settle-90s") SETTLEU2D90S,
    @SerialName("custom") CUSTOM,
    @SerialName("lifecycle") LIFECYCLE,
}

@Serializable
enum class RoutesettingsU2DReadResponseU2DSettingsU2DMemoryU2DDeletePolicy_b5556f3ec1 {
    @SerialName("spool") SPOOL,
    @SerialName("lifecycle") LIFECYCLE,
    @SerialName("never") NEVER,
}

@Serializable
enum class RoutesettingsU2DReadResponseU2DSettingsU2DMemoryU2DDreamCadence_51fc9e0635 {
    @SerialName("daily") DAILY,
    @SerialName("3d") N3D,
    @SerialName("weekly") WEEKLY,
    @SerialName("manual") MANUAL,
}

@Serializable
data class RoutesettingsU2DReadResponseU2DSettingsU2DMemory_df5d50a751(
    @SerialName("archiveUnusedDays") val archiveUnusedDays: Long,
    @SerialName("captureCustomMinutes") val captureCustomMinutes: Long,
    @SerialName("captureEffort") val captureEffort: String,
    @SerialName("captureFast") val captureFast: Boolean,
    @SerialName("captureModel") val captureModel: String,
    @SerialName("captureProvider") val captureProvider: String,
    @SerialName("captureTiming") val captureTiming: RoutesettingsU2DReadResponseU2DSettingsU2DMemoryU2DCaptureTiming_b0eed3c52a,
    @SerialName("deletePolicy") val deletePolicy: RoutesettingsU2DReadResponseU2DSettingsU2DMemoryU2DDeletePolicy_b5556f3ec1,
    @SerialName("dreamCadence") val dreamCadence: RoutesettingsU2DReadResponseU2DSettingsU2DMemoryU2DDreamCadence_51fc9e0635,
    @SerialName("dreamEffort") val dreamEffort: String,
    @SerialName("dreamFast") val dreamFast: Boolean,
    @SerialName("dreamModel") val dreamModel: String,
    @SerialName("dreamProvider") val dreamProvider: String,
    @SerialName("enabled") val enabled: Boolean,
    @SerialName("learning") val learning: Boolean,
    @SerialName("sessionTokenBudget") val sessionTokenBudget: Long,
    @SerialName("skillThreshold") val skillThreshold: Long,
    @SerialName("suggestSkills") val suggestSkills: Boolean,
    @SerialName("suppressNative") val suppressNative: Boolean,
    @SerialName("syncEnabled") val syncEnabled: Boolean,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("archiveUnusedDays", "Long", true, false, 0.0, 3650.0, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("captureCustomMinutes", "Long", true, false, 1.0, 240.0, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("captureEffort", "String", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("captureFast", "Boolean", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("captureModel", "String", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("captureProvider", "String", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("captureTiming", "RoutesettingsU2DReadResponseU2DSettingsU2DMemoryU2DCaptureTiming_b0eed3c52a", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("deletePolicy", "RoutesettingsU2DReadResponseU2DSettingsU2DMemoryU2DDeletePolicy_b5556f3ec1", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("dreamCadence", "RoutesettingsU2DReadResponseU2DSettingsU2DMemoryU2DDreamCadence_51fc9e0635", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("dreamEffort", "String", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("dreamFast", "Boolean", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("dreamModel", "String", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("dreamProvider", "String", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("enabled", "Boolean", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("learning", "Boolean", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("sessionTokenBudget", "Long", true, false, 200.0, 8000.0, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("skillThreshold", "Long", true, false, 2.0, 20.0, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("suggestSkills", "Boolean", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("suppressNative", "Boolean", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("syncEnabled", "Boolean", true, false, null, null, null, null, null, null, null, null, listOf()),
        ), listOf())
    }
}
