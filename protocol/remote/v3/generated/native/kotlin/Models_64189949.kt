// GENERATED FILE. Do not edit by hand.
package com.poracode.remote.v3.generated

import kotlinx.serialization.*
import kotlinx.serialization.descriptors.*
import kotlinx.serialization.encoding.*
import kotlinx.serialization.json.*
typealias RouteshellU2DSnapshotResponseU2DGitStateU2DProjects_7d94c1958a = Map<String, RouteshellU2DSnapshotResponseU2DGitStateU2DProjectsU2DValue_f97b268dde>

@Serializable
data class RouteshellU2DSnapshotResponseU2DGitStateU2DPullRequestsU2DValueU2DFreshness_0bd7710eac(
    @SerialName("core") val core: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
    @SerialName("details") val details: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
    @SerialName("diff") val diff: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
    @SerialName("files") val files: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
    @SerialName("reviewThreads") val reviewThreads: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("core", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("details", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("diff", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("files", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("reviewThreads", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, false, null, null, null, null, null, null, null, null, listOf()),
        ), listOf())
    }
}

@Serializable
data class RouteshellU2DSnapshotResponseU2DGitStateU2DPullRequestsU2DValueU2DRef_2558986145(
    @SerialName("hostId") val hostId: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b,
    @SerialName("prNumber") val prNumber: Long,
    @SerialName("projectId") val projectId: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("hostId", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("prNumber", "Long", true, false, null, 9007199254740991.0, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("projectId", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", true, false, null, null, null, null, null, null, null, null, listOf()),
        ), listOf())
    }
}

@Serializable
data class RouteshellU2DSnapshotResponseU2DGitStateU2DPullRequestsU2DValue_d332d6ddc4(
    @SerialName("data") val data: ProcedureforgeCreatePrResult_8e1699cff1,
    @SerialName("details") val details: RemoteField<ProcedureforgeGetPrDetailsResultU2DDetails_dec9dbaa09> = RemoteField.Missing,
    @SerialName("diff") val diff: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
    @SerialName("files") val files: RemoteField<List<ProcedureforgeGetPrFilesResultU2DFilesU2DItem_63c18b52ff>> = RemoteField.Missing,
    @SerialName("freshness") val freshness: RouteshellU2DSnapshotResponseU2DGitStateU2DPullRequestsU2DValueU2DFreshness_0bd7710eac,
    @SerialName("ref") val ref: RouteshellU2DSnapshotResponseU2DGitStateU2DPullRequestsU2DValueU2DRef_2558986145,
    @SerialName("reviewThreads") val reviewThreads: RemoteField<List<ProcedureforgeGetPrDetailsResultU2DDetailsU2DReviewThreadsU2DItem_bf61c59756>> = RemoteField.Missing,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("data", "ProcedureforgeCreatePrResult_8e1699cff1", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("details", "ProcedureforgeGetPrDetailsResultU2DDetails_dec9dbaa09", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("diff", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("files", "List<ProcedureforgeGetPrFilesResultU2DFilesU2DItem_63c18b52ff>", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("freshness", "RouteshellU2DSnapshotResponseU2DGitStateU2DPullRequestsU2DValueU2DFreshness_0bd7710eac", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("ref", "RouteshellU2DSnapshotResponseU2DGitStateU2DPullRequestsU2DValueU2DRef_2558986145", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("reviewThreads", "List<ProcedureforgeGetPrDetailsResultU2DDetailsU2DReviewThreadsU2DItem_bf61c59756>", false, false, null, null, null, null, null, null, null, null, listOf()),
        ), listOf())
    }
}

typealias RouteshellU2DSnapshotResponseU2DGitStateU2DPullRequests_639aa6bf66 = Map<String, RouteshellU2DSnapshotResponseU2DGitStateU2DPullRequestsU2DValue_d332d6ddc4>

@Serializable
data class RouteshellU2DSnapshotResponseU2DGitStateU2DTargetsU2DValueU2DRef_725be166aa(
    @SerialName("hostId") val hostId: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b,
    @SerialName("projectId") val projectId: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b,
    @SerialName("worktreePath") val worktreePath: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("hostId", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("projectId", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("worktreePath", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, false, null, null, null, null, null, null, null, null, listOf()),
        ), listOf())
    }
}

@Serializable
data class RouteshellU2DSnapshotResponseU2DGitStateU2DTargetsU2DValue_2bdfd167e0(
    @SerialName("pullRequestKey") val pullRequestKey: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
    @SerialName("ref") val ref: RouteshellU2DSnapshotResponseU2DGitStateU2DTargetsU2DValueU2DRef_725be166aa,
    @SerialName("refreshedAt") val refreshedAt: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b,
    @SerialName("sourceInfo") val sourceInfo: RemoteField<ProceduregitGetWorktreeSourceBranchResult_4864c5f65a> = RemoteField.Missing,
    @SerialName("status") val status: RemoteField<ProceduregetGitStatusResult_36928746a0> = RemoteField.Missing,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("pullRequestKey", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, true, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("ref", "RouteshellU2DSnapshotResponseU2DGitStateU2DTargetsU2DValueU2DRef_725be166aa", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("refreshedAt", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("sourceInfo", "ProceduregitGetWorktreeSourceBranchResult_4864c5f65a", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("status", "ProceduregetGitStatusResult_36928746a0", false, false, null, null, null, null, null, null, null, null, listOf()),
        ), listOf())
    }
}

typealias RouteshellU2DSnapshotResponseU2DGitStateU2DTargets_570f9b8b35 = Map<String, RouteshellU2DSnapshotResponseU2DGitStateU2DTargetsU2DValue_2bdfd167e0>

@Serializable
data class RouteshellU2DSnapshotResponseU2DGitState_ffe584ca49(
    @SerialName("projectPullRequestLists") val projectPullRequestLists: RouteshellU2DSnapshotResponseU2DGitStateU2DProjectPullRequestLists_d8ae5c3a60,
    @SerialName("projects") val projects: RouteshellU2DSnapshotResponseU2DGitStateU2DProjects_7d94c1958a,
    @SerialName("pullRequestKeyByBranch") val pullRequestKeyByBranch: ProceduregetAgentConfigDefaultsResultU2DDefaults_e51d77fd67,
    @SerialName("pullRequests") val pullRequests: RouteshellU2DSnapshotResponseU2DGitStateU2DPullRequests_639aa6bf66,
    @SerialName("revision") val revision: Long,
    @SerialName("targets") val targets: RouteshellU2DSnapshotResponseU2DGitStateU2DTargets_570f9b8b35,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("projectPullRequestLists", "RouteshellU2DSnapshotResponseU2DGitStateU2DProjectPullRequestLists_d8ae5c3a60", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("projects", "RouteshellU2DSnapshotResponseU2DGitStateU2DProjects_7d94c1958a", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("pullRequestKeyByBranch", "ProceduregetAgentConfigDefaultsResultU2DDefaults_e51d77fd67", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("pullRequests", "RouteshellU2DSnapshotResponseU2DGitStateU2DPullRequests_639aa6bf66", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("revision", "Long", true, false, 0.0, 9007199254740991.0, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("targets", "RouteshellU2DSnapshotResponseU2DGitStateU2DTargets_570f9b8b35", true, false, null, null, null, null, null, null, null, null, listOf()),
        ), listOf())
    }
}

@Serializable
data class RouteshellU2DSnapshotResponseU2DGitSummariesByThreadU2DValueU2DPrU2DOptionU2D1_05eabff3e5(
    @SerialName("checksStatus") val checksStatus: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
    @SerialName("isDraft") val isDraft: Boolean,
    @SerialName("isInMergeQueue") val isInMergeQueue: RemoteField<Boolean> = RemoteField.Missing,
    @SerialName("mergeQueue") val mergeQueue: RemoteField<ProcedureforgeCreatePrResultU2DMergeQueue_88558848b4> = RemoteField.Missing,
    @SerialName("number") val number: Long,
    @SerialName("state") val state: ProcedureforgeCreatePrResultU2DState_79fd49e14d,
    @SerialName("title") val title: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b,
    @SerialName("url") val url: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("checksStatus", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("isDraft", "Boolean", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("isInMergeQueue", "Boolean", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("mergeQueue", "ProcedureforgeCreatePrResultU2DMergeQueue_88558848b4", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("number", "Long", true, false, -9007199254740991.0, 9007199254740991.0, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("state", "ProcedureforgeCreatePrResultU2DState_79fd49e14d", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("title", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("url", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", true, false, null, null, null, null, null, null, null, null, listOf()),
        ), listOf())
    }
}

typealias RouteshellU2DSnapshotResponseU2DGitSummariesByThreadU2DValueU2DPr_6bb8de023a = RouteshellU2DSnapshotResponseU2DGitSummariesByThreadU2DValueU2DPrU2DOptionU2D1_05eabff3e5?

@Serializable
enum class RouteshellU2DSnapshotResponseU2DGitSummariesByThreadU2DValueU2DPullRequestsU2DItemU2DSource_e0dcdcd2a6 {
    @SerialName("manual") MANUAL,
    @SerialName("created") CREATED,
    @SerialName("agent") AGENT,
    @SerialName("branch") BRANCH,
    @SerialName("stack") STACK,
}

@Serializable
data class RouteshellU2DSnapshotResponseU2DGitSummariesByThreadU2DValueU2DPullRequestsU2DItem_63c52db821(
    @SerialName("additions") val additions: RemoteField<Long> = RemoteField.Missing,
    @SerialName("baseBranch") val baseBranch: RemoteField<String> = RemoteField.Missing,
    @SerialName("checksStatus") val checksStatus: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
    @SerialName("deletions") val deletions: RemoteField<Long> = RemoteField.Missing,
    @SerialName("headBranch") val headBranch: RemoteField<String> = RemoteField.Missing,
    @SerialName("isDraft") val isDraft: RemoteField<Boolean> = RemoteField.Missing,
    @SerialName("isInMergeQueue") val isInMergeQueue: RemoteField<Boolean> = RemoteField.Missing,
    @SerialName("linkedAt") val linkedAt: String,
    @SerialName("mergeQueue") val mergeQueue: RemoteField<ProcedureforgeCreatePrResultU2DMergeQueue_88558848b4> = RemoteField.Missing,
    @SerialName("mergeStateStatus") val mergeStateStatus: RemoteField<ProcedureforgeCreatePrResultU2DMergeStateStatus_ecf46d0165> = RemoteField.Missing,
    @SerialName("mergeable") val mergeable: RemoteField<ProcedureforgeCreatePrResultU2DMergeable_05ab37f667> = RemoteField.Missing,
    @SerialName("number") val number: Long,
    @SerialName("projectId") val projectId: String,
    @SerialName("repository") val repository: String,
    @SerialName("reviewDecision") val reviewDecision: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
    @SerialName("source") val source: RouteshellU2DSnapshotResponseU2DGitSummariesByThreadU2DValueU2DPullRequestsU2DItemU2DSource_e0dcdcd2a6,
    @SerialName("stack") val stack: RemoteField<ProcedureforgeCreatePrResultU2DStack_527bf71e49> = RemoteField.Missing,
    @SerialName("state") val state: RemoteField<ProcedureforgeCreatePrResultU2DState_79fd49e14d> = RemoteField.Missing,
    @SerialName("title") val title: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = RemoteField.Missing,
    @SerialName("updatedAt") val updatedAt: String,
    @SerialName("url") val url: String,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("additions", "Long", false, false, 0.0, 9007199254740991.0, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("baseBranch", "String", false, false, null, null, 1, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("checksStatus", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("deletions", "Long", false, false, 0.0, 9007199254740991.0, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("headBranch", "String", false, false, null, null, 1, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("isDraft", "Boolean", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("isInMergeQueue", "Boolean", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("linkedAt", "String", true, false, null, null, 1, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("mergeQueue", "ProcedureforgeCreatePrResultU2DMergeQueue_88558848b4", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("mergeStateStatus", "ProcedureforgeCreatePrResultU2DMergeStateStatus_ecf46d0165", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("mergeable", "ProcedureforgeCreatePrResultU2DMergeable_05ab37f667", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("number", "Long", true, false, null, 9007199254740991.0, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("projectId", "String", true, false, null, null, 1, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("repository", "String", true, false, null, null, 1, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("reviewDecision", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("source", "RouteshellU2DSnapshotResponseU2DGitSummariesByThreadU2DValueU2DPullRequestsU2DItemU2DSource_e0dcdcd2a6", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("stack", "ProcedureforgeCreatePrResultU2DStack_527bf71e49", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("state", "ProcedureforgeCreatePrResultU2DState_79fd49e14d", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("title", "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", false, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("updatedAt", "String", true, false, null, null, 1, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("url", "String", true, false, null, null, 1, null, null, null, null, null, listOf()),
        ), listOf())
    }
}
