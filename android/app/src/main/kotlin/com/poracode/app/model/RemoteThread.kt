package com.poracode.app.model

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

@Serializable
data class RemoteThreadPullRequestLink(
    val projectId: String,
    val repository: String,
    val number: Int,
    val url: String,
    val source: String,
    val headBranch: String? = null,
    val baseBranch: String? = null,
    val title: String? = null,
    val state: String? = null,
    val isDraft: Boolean? = null,
    val isInMergeQueue: Boolean? = null,
    val mergeQueue: MergeQueueRef? = null,
    val additions: Int? = null,
    val deletions: Int? = null,
    val checksStatus: String? = null,
    val reviewDecision: String? = null,
    val mergeable: String? = null,
    val mergeStateStatus: String? = null,
    val stack: StackRef? = null,
    val linkedAt: String,
    val updatedAt: String,
) {
    @Serializable
    data class MergeQueueRef(
        val state: String,
        val position: Int? = null,
        val estimatedTimeToMerge: Int? = null,
    )

    @Serializable
    data class StackRef(
        val kind: String? = null,
        val number: Int? = null,
        val position: Int,
        val size: Int,
        val base: String? = null,
    )

    val id: String get() = "$projectId:${repository.lowercase()}#$number"
}

@Serializable
data class RemoteThread(
    val id: String,
    val remoteServerId: String? = null,
    val remoteId: String? = null,
    val projectId: String,
    val title: String,
    val agentKind: String,
    val agentInstanceId: String? = null,
    val config: ThreadConfig = ThreadConfig(),
    val status: String,
    val attention: String,
    val canResumeWithConfig: Boolean? = null,
    val worktreePath: String? = null,
    val worktreeBranch: String? = null,
    val archived: Boolean? = null,
    val done: Boolean? = null,
    val starred: Boolean? = null,
    val presentationMode: String? = null,
    val createdAt: String,
    val updatedAt: String,
    val activeTurnStartedAt: String? = null,
    val lastTurnStartedAt: String? = null,
    val lastTurnEndedAt: String? = null,
    val errorMessage: String? = null,
    val slashCommands: List<RemoteSlashCommand>? = null,
    /** Live negotiated session controls (`RemoteSessionConfigOption`); null/absent keeps static fallback. */
    val sessionConfigOptions: List<RemoteSessionConfigOption>? = null,
    val parentThreadId: String? = null,
    val groupId: String? = null,
    /** Live structured-session identity; absent on older hosts. */
    val sessionRef: RemoteSessionRef? = null,
    /** Readonly host projection; absence is unknown, never launch or mutation authority. */
    @Serializable(with = WorkspaceDirectoryProjectionSerializer::class)
    val additionalDirectories: List<ProjectLocation>? = null,
    @Serializable(with = WorkspaceGrantRevisionProjectionSerializer::class)
    val workspaceGrantRevision: Long? = null,
    val forkedFrom: JsonObject? = null,
    /**
     * Host-owned cut-off marker (`error` | `restart`) for a turn that ended
     * unfinished without Stop; absent on older hosts and once a turn starts.
     */
    val interruptedTurn: String? = null,
    /** Optional host-persisted multi-PR links; absent on older hosts. */
    val pullRequests: List<RemoteThreadPullRequestLink>? = null,
) {
    val isArchived: Boolean get() = archived == true
    val isDone: Boolean get() = done == true
    val isStarred: Boolean get() = starred == true
}

