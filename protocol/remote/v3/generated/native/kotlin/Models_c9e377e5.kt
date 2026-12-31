// GENERATED FILE. Do not edit by hand.
package com.poracode.remote.v3.generated

import kotlinx.serialization.*
import kotlinx.serialization.descriptors.*
import kotlinx.serialization.encoding.*
import kotlinx.serialization.json.*
@Serializable
enum class RoutesettingsU2DReadResponseU2DSettingsU2DExperimentalRuntimeU2DFrontendFallbackReason_030b737c4b {
    @SerialName("missing") MISSING,
    @SerialName("invalid") INVALID,
    @SerialName("timeout") TIMEOUT,
    @SerialName("unavailable") UNAVAILABLE,
    @SerialName("handshake") HANDSHAKE,
    @SerialName("crashed") CRASHED,
}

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
data class RoutesettingsU2DReadResponseU2DSettingsU2DExperimentalRuntime_077157ccb7(
    @SerialName("activeBackend") val activeBackend: RoutesettingsU2DReadResponseU2DSettingsU2DBloodHelpersBackend_23db96c617,
    @SerialName("activeFrontend") val activeFrontend: RemoteField<RoutesettingsU2DReadResponseU2DSettingsU2DExperimentalRuntimeU2DActiveFrontend_cb6f60033c> = RemoteField.Missing,
    @SerialName("available") val available: Boolean,
    @SerialName("environmentOverride") val environmentOverride: Boolean,
    @SerialName("experimentalBuild") val experimentalBuild: RemoteField<Boolean> = RemoteField.Missing,
    @SerialName("failedHelper") val failedHelper: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
    @SerialName("fallbackReason") val fallbackReason: RemoteField<RoutesettingsU2DReadResponseU2DSettingsU2DExperimentalRuntimeU2DFallbackReason_0c5bb71eac> = RemoteField.Missing,
    @SerialName("frontendAvailable") val frontendAvailable: Boolean,
    @SerialName("frontendEnvironmentOverride") val frontendEnvironmentOverride: RemoteField<Boolean> = RemoteField.Missing,
    @SerialName("frontendFallbackDetail") val frontendFallbackDetail: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
    @SerialName("frontendFallbackReason") val frontendFallbackReason: RemoteField<RoutesettingsU2DReadResponseU2DSettingsU2DExperimentalRuntimeU2DFrontendFallbackReason_030b737c4b> = RemoteField.Missing,
    @SerialName("frontendVersion") val frontendVersion: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
    @SerialName("helpers") val helpers: List<RoutesettingsU2DReadResponseU2DSettingsU2DExperimentalRuntimeU2DHelpersU2DItem_d39fe03ba5>,
    @SerialName("requestedBackend") val requestedBackend: RoutesettingsU2DReadResponseU2DSettingsU2DBloodHelpersBackend_23db96c617,
    @SerialName("requestedFrontend") val requestedFrontend: RemoteField<RoutesettingsU2DReadResponseU2DSettingsU2DExperimentalRuntimeU2DActiveFrontend_cb6f60033c> = RemoteField.Missing,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("activeBackend", "RoutesettingsU2DReadResponseU2DSettingsU2DBloodHelpersBackend_23db96c617", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("activeFrontend", "RoutesettingsU2DReadResponseU2DSettingsU2DExperimentalRuntimeU2DActiveFrontend_cb6f60033c", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("available", "Boolean", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("environmentOverride", "Boolean", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("experimentalBuild", "Boolean", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("failedHelper", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("fallbackReason", "RoutesettingsU2DReadResponseU2DSettingsU2DExperimentalRuntimeU2DFallbackReason_0c5bb71eac", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("frontendAvailable", "Boolean", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("frontendEnvironmentOverride", "Boolean", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("frontendFallbackDetail", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("frontendFallbackReason", "RoutesettingsU2DReadResponseU2DSettingsU2DExperimentalRuntimeU2DFrontendFallbackReason_030b737c4b", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("frontendVersion", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("helpers", "List<RoutesettingsU2DReadResponseU2DSettingsU2DExperimentalRuntimeU2DHelpersU2DItem_d39fe03ba5>", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("requestedBackend", "RoutesettingsU2DReadResponseU2DSettingsU2DBloodHelpersBackend_23db96c617", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("requestedFrontend", "RoutesettingsU2DReadResponseU2DSettingsU2DExperimentalRuntimeU2DActiveFrontend_cb6f60033c", false, false, null, null, null, null, null, null, null, null, listOf()),
        ), listOf())
    }
}
