// GENERATED FILE. Do not edit by hand.
package com.poracode.remote.v3.generated

import kotlinx.serialization.*
import kotlinx.serialization.descriptors.*
import kotlinx.serialization.encoding.*
import kotlinx.serialization.json.*
@Serializable
data class ProcedureaddProjectRepositoryResult_0a2ac0758f(
    @SerialName("lastSelection") val lastSelection: RemoteField<List<String>> = RemoteField.Missing,
    @SerialName("layout") val layout: ProcedureaddProjectRepositoryResultU2DLayout_a06963c2bf,
    @SerialName("projectId") val projectId: String,
    @SerialName("repositories") val repositories: List<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItem_9a86c086eb>,
    @SerialName("truncated") val truncated: RemoteField<Boolean> = RemoteField.Missing,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("lastSelection", "List<String>", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("layout", "ProcedureaddProjectRepositoryResultU2DLayout_a06963c2bf", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("projectId", "String", true, false, null, null, 1, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("repositories", "List<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItem_9a86c086eb>", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("truncated", "Boolean", false, false, null, null, null, null, null, null, null, null, listOf()),
        ), listOf())
    }
}

@Serializable
data class ProcedureaddWorktreeRepositoriesRequestU2DSelectionsU2DItem_f3dfee75e3(
    @SerialName("baseBranch") val baseBranch: String,
    @SerialName("repositoryId") val repositoryId: String,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("baseBranch", "String", true, false, null, null, 1, 1024, null, null, null, null, listOf()),
            RemoteFieldDescriptor("repositoryId", "String", true, false, null, null, null, 4096, null, null, null, null, listOf()),
        ), listOf())
    }
}

@Serializable
data class ProcedureaddWorktreeRepositoriesRequest_cf8a5fd791(
    @SerialName("operationKey") val operationKey: String,
    @SerialName("projectId") val projectId: String,
    @SerialName("selections") val selections: List<ProcedureaddWorktreeRepositoriesRequestU2DSelectionsU2DItem_f3dfee75e3>,
    @SerialName("worktreePath") val worktreePath: String,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("operationKey", "String", true, false, null, null, 1, 200, null, null, null, null, listOf()),
            RemoteFieldDescriptor("projectId", "String", true, false, null, null, 1, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("selections", "List<ProcedureaddWorktreeRepositoriesRequestU2DSelectionsU2DItem_f3dfee75e3>", true, false, null, null, null, null, 1, null, null, null, listOf()),
            RemoteFieldDescriptor("worktreePath", "String", true, false, null, null, 1, 4096, null, null, null, null, listOf()),
        ), listOf())
    }
}

@Serializable
enum class ProcedureaddWorktreeRepositoriesResultU2DItemU2DState_cc1ffdd5da {
    @SerialName("creating") CREATING,
    @SerialName("ready") READY,
    @SerialName("removing") REMOVING,
}

@Serializable
data class ProcedureaddWorktreeRepositoriesResultU2DItem_4f00dedf9f(
    @SerialName("baseCommit") val baseCommit: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
    @SerialName("baseRef") val baseRef: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
    @SerialName("branch") val branch: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b,
    @SerialName("createdByUs") val createdByUs: Boolean,
    @SerialName("currentBranch") val currentBranch: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
    @SerialName("location") val location: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154,
    @SerialName("missing") val missing: RemoteField<Boolean> = RemoteField.Missing,
    @SerialName("name") val name: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b,
    @SerialName("repositoryId") val repositoryId: String,
    @SerialName("state") val state: ProcedureaddWorktreeRepositoriesResultU2DItemU2DState_cc1ffdd5da,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("baseCommit", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("baseRef", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("branch", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("createdByUs", "Boolean", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("currentBranch", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("location", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("missing", "Boolean", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("name", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("repositoryId", "String", true, false, null, null, null, 4096, null, null, null, null, listOf()),
            RemoteFieldDescriptor("state", "ProcedureaddWorktreeRepositoriesResultU2DItemU2DState_cc1ffdd5da", true, false, null, null, null, null, null, null, null, null, listOf()),
        ), listOf())
    }
}

typealias ProcedureaddWorktreeRepositoriesResult_6cba388606 = List<ProcedureaddWorktreeRepositoriesResultU2DItem_4f00dedf9f>

@Serializable
enum class ProcedureapplyNativeMcpSetupRequestU2DEnvU2DOptionU2D1U2DKind_236d6f96ed {
    @SerialName("native") NATIVE,
}
