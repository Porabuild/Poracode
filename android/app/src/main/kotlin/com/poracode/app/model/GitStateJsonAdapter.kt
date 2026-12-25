package com.poracode.app.model

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * Stable JSON-backed decoder for the optional remote Git/PR fields, sitting
 * behind the generated root codec. Generated hash-derived field names are never
 * referenced here: records are carried as opaque [JsonElement]s keyed by the
 * stable [GitStateDomain] keys, and only the compact UI-facing projections
 * ([RemoteGitSummary], [AgentStatusEntry]) are strongly typed.
 */
object GitStateJsonAdapter {
    fun decodeSnapshot(raw: JsonElement?): GitStateSnapshot? {
        val obj = raw?.asObjectOrNull() ?: return null
        val revision = obj.int("revision") ?: return null
        return GitStateSnapshot(
            revision = revision,
            projects = obj.obj("projects")?.toOpaqueMap() ?: emptyMap(),
            targets = obj.obj("targets")?.toOpaqueMap() ?: emptyMap(),
            pullRequests = obj.obj("pullRequests")?.toOpaqueMap() ?: emptyMap(),
            pullRequestKeyByBranch = decodeStringMap(obj.obj("pullRequestKeyByBranch")),
            projectPullRequestLists = obj.obj("projectPullRequestLists")?.toOpaqueMap() ?: emptyMap(),
        )
    }

    fun decodePatch(raw: JsonElement?): GitStatePatch? {
        val obj = raw?.asObjectOrNull() ?: return null
        val revision = obj.int("revision") ?: return null
        if (revision <= 0) return null
        return GitStatePatch(
            revision = revision,
            projects = obj.obj("projects")?.toOpaqueMap(),
            targets = obj.obj("targets")?.toOpaqueMap(),
            pullRequests = obj.obj("pullRequests")?.toOpaqueMap(),
            pullRequestKeyByBranch = decodeNullableStringMap(obj.obj("pullRequestKeyByBranch")),
            projectPullRequestLists = obj.obj("projectPullRequestLists")?.toOpaqueMap(),
            removeProjects = decodeStringList(obj, "removeProjects"),
            removeTargets = decodeStringList(obj, "removeTargets"),
            removePullRequests = decodeStringList(obj, "removePullRequests"),
            removeProjectPullRequestLists = decodeStringList(obj, "removeProjectPullRequestLists"),
        )
    }

    fun decodeSummaries(raw: JsonElement?): Map<String, RemoteGitSummary> {
        val obj = raw?.asObjectOrNull() ?: return emptyMap()
        val out = LinkedHashMap<String, RemoteGitSummary>()
        for ((threadId, value) in obj) {
            val summary = value.asObjectOrNull()?.let(::decodeSummary) ?: continue
            out[threadId] = summary
        }
        return out
    }

    /**
     * Decode every `gitState` target's compact summary once, keyed by
     * (projectId, worktreePath). Rebuilt only when the served snapshot changes;
     * per-thread lookups then cost map reads with no JSON decoding on the
     * composition path. First matching target wins, matching the previous
     * per-call scan order.
     */
    fun decodeTargetSummaries(snapshot: GitStateSnapshot): Map<GitSummaryTargetKey, RemoteGitSummary> {
        if (snapshot.targets.isEmpty()) return emptyMap()
        val out = LinkedHashMap<GitSummaryTargetKey, RemoteGitSummary>()
        for (target in snapshot.targets.values) {
            val obj = target.asObjectOrNull() ?: continue
            val ref = obj["ref"]?.asObjectOrNull() ?: continue
            val projectId = ref.string("projectId") ?: continue
            val worktree = ref.string("worktreePath")?.takeIf { it.isNotEmpty() }
            val status = obj["status"]?.asObjectOrNull() ?: continue
            val summary = decodeSummary(status) ?: continue
            out.putIfAbsent(GitSummaryTargetKey(projectId, worktree), summary)
        }
        return out
    }

    fun decodeProjectRemoteUrls(snapshot: GitStateSnapshot): Map<String, String> = buildMap {
        for (project in snapshot.projects.values) {
            val obj = project.asObjectOrNull() ?: continue
            if (obj["ghAvailable"]?.booleanOrNull() == false) continue
            val projectId = obj.obj("ref")?.string("projectId") ?: continue
            val remote = obj.obj("status")?.obj("remoteInfo") ?: continue
            if (remote.string("platform") != "github") continue
            val url = remote.string("url") ?: continue
            put(projectId, url)
        }
    }

    fun decodeSummary(obj: JsonObject): RemoteGitSummary? {
        val isRepo = obj["isRepo"]?.booleanOrNull() ?: return null
        val pullRequests = obj["pullRequests"]?.let { raw ->
            runCatching {
                RemoteJson.decodeFromJsonElement(
                    kotlinx.serialization.builtins.ListSerializer(RemoteThreadPullRequestLink.serializer()),
                    raw,
                )
            }.getOrNull()
        }
        return RemoteGitSummary(
            isRepo = isRepo,
            branch = obj.string("branch").orEmpty(),
            totalInsertions = obj.int("totalInsertions") ?: 0,
            totalDeletions = obj.int("totalDeletions") ?: 0,
            ahead = obj.int("ahead") ?: 0,
            behind = obj.int("behind") ?: 0,
            pr = decodePr(obj["pr"]),
            pullRequests = pullRequests,
            remoteFetchProblem = decodeFetchProblem(obj["remoteFetchProblem"]),
        )
    }

    private fun decodeFetchProblem(raw: JsonElement?): GitRemoteFetchProblem? {
        val obj = raw?.asObjectOrNull() ?: return null
        val remote = obj.string("remote") ?: return null
        return GitRemoteFetchProblem(
            remote = remote,
            message = obj.string("message").orEmpty(),
            failedAt = obj.string("failedAt").orEmpty(),
        )
    }

    private fun decodePr(raw: JsonElement?): RemoteGitPrSummary? {
        val obj = raw?.asObjectOrNull() ?: return null
        val number = obj.int("number") ?: return null
        return RemoteGitPrSummary(
            number = number,
            state = obj.string("state").orEmpty(),
            title = obj.string("title").orEmpty(),
            url = obj.string("url").orEmpty(),
            isDraft = obj["isDraft"]?.booleanOrNull() ?: false,
            checksStatus = obj.string("checksStatus"),
            isInMergeQueue = obj["isInMergeQueue"]?.booleanOrNull(),
            mergeQueuePosition = obj.obj("mergeQueue")?.int("position") ?: obj.int("mergeQueuePosition"),
        )
    }

    fun decodeAgentStatus(raw: JsonElement?): AgentStatusEntry? {
        val obj = raw?.asObjectOrNull() ?: return null
        val kind = obj.string("kind") ?: return null
        val envKind = obj.string("envKind").orEmpty()
        val envDistro = obj.string("envDistro").orEmpty()
        return AgentStatusEntry(
            identityKey = AgentStatusEntry.identityKey(kind, envKind, envDistro),
            kind = kind,
            label = obj.string("label").orEmpty(),
            installed = obj["installed"]?.booleanOrNull() ?: false,
            version = obj.string("version"),
            authState = obj.string("authState").orEmpty(),
            envKind = envKind,
            envDistro = envDistro,
            raw = obj,
        )
    }

    fun decodeAgentStatuses(raw: JsonElement?): List<AgentStatusEntry> {
        val arr = raw as? kotlinx.serialization.json.JsonArray ?: return emptyList()
        return arr.mapNotNull(::decodeAgentStatus)
    }

    private fun JsonObject.toOpaqueMap(): Map<String, JsonElement> {
        val out = LinkedHashMap<String, JsonElement>()
        for ((key, value) in this) out[key] = value
        return out
    }

    private fun decodeStringMap(obj: JsonObject?): Map<String, String> {
        if (obj == null) return emptyMap()
        val out = LinkedHashMap<String, String>()
        for ((key, value) in obj) {
            val s = value.stringOrNull() ?: continue
            out[key] = s
        }
        return out
    }

    private fun decodeNullableStringMap(obj: JsonObject?): Map<String, String?>? {
        if (obj == null) return null
        val out = LinkedHashMap<String, String?>()
        for ((key, value) in obj) {
            out[key] = if (value is kotlinx.serialization.json.JsonNull) null else value.stringOrNull()
        }
        return out
    }

    private fun decodeStringList(obj: JsonObject, key: String): List<String>? {
        val arr = obj.array(key) ?: return null
        return arr.mapNotNull { it.stringOrNull() }
    }
}

/**
 * Lookup key for the precomputed per-target Git summary index: the thread's
 * project plus its normalized worktree path (empty/missing → project-level).
 */
data class GitSummaryTargetKey(
    val projectId: String,
    val worktreePath: String?,
)

/** Compact per-thread Git/PR summary for thread-list and rich-chat headers. */
data class RemoteGitSummary(
    val isRepo: Boolean,
    val branch: String,
    val totalInsertions: Int,
    val totalDeletions: Int,
    val ahead: Int,
    val behind: Int,
    val pr: RemoteGitPrSummary?,
    /** Present only while the host's last fetch failed; null for old hosts. */
    val remoteFetchProblem: GitRemoteFetchProblem? = null,
    /** Optional host-persisted multi-PR links; null for old hosts. */
    val pullRequests: List<RemoteThreadPullRequestLink>? = null,
) {
    /** Whether there is any meaningful diff/PR signal worth showing. */
    val hasSignal: Boolean
        get() = isRepo && (
            totalInsertions != 0 ||
                totalDeletions != 0 ||
                ahead != 0 ||
                behind != 0 ||
                pr != null ||
                !pullRequests.isNullOrEmpty()
            )
}

data class RemoteGitPrSummary(
    val number: Int,
    val state: String,
    val title: String,
    val url: String,
    val isDraft: Boolean,
    val checksStatus: String?,
    val isInMergeQueue: Boolean? = null,
    val mergeQueuePosition: Int? = null,
)

/**
 * Agent status cache entry. Identity is the (kind, envKind, envDistro) triple —
 * matches the desktop supervisor cache and the parity-tape formula. A Windows
 * scan and a WSL scan never share identity, even for the same provider kind.
 */
data class AgentStatusEntry(
    val identityKey: String,
    val kind: String,
    val label: String,
    val installed: Boolean,
    val version: String?,
    val authState: String,
    val envKind: String,
    val envDistro: String,
    /** Retains the validated provider capability catalog for native composer controls. */
    val raw: JsonObject = JsonObject(emptyMap()),
) {
    val capabilities: JsonObject
        get() = raw["capabilities"] as? JsonObject ?: JsonObject(emptyMap())

    companion object {
        const val ENV_WINDOWS = "windows"
        const val ENV_WSL = "wsl"
        const val ENV_POSIX = "posix"

        fun identityKey(kind: String, envKind: String, envDistro: String): String =
            "$kind|$envKind|$envDistro"
    }
}

/** Thread-badge rule: surface a failed fetch only next to a visible ahead/behind count. */
val RemoteGitSummary.showsFetchProblemBadge: Boolean
    get() = remoteFetchProblem != null && (ahead != 0 || behind != 0)
