package com.poracode.app.ui.projects.workspace

import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.GitStatusResult
import com.poracode.app.model.ProjectFileReadStatus
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.model.RemoteGitPrSummary
import com.poracode.app.model.RemoteJson
import com.poracode.app.session.projects.GithubOperationsEntry
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.ProjectWorkspaceGateway
import com.poracode.app.transport.RemoteApiClient
import com.poracode.app.transport.settings.HostParityClients
import java.time.Duration
import java.time.Instant
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

internal fun appendOpenFileTab(openPaths: List<String>, path: String): List<String> =
    if (path in openPaths) openPaths else openPaths + path

internal fun removeOpenFileTab(
    openPaths: List<String>,
    closingPath: String,
    activePath: String?,
): Pair<List<String>, String?> {
    val index = openPaths.indexOf(closingPath)
    if (index < 0) return openPaths to activePath
    val next = openPaths.filterNot { it == closingPath }
    val nextActive = when {
        activePath != closingPath -> activePath
        next.isEmpty() -> null
        else -> next[(index - 1).coerceAtLeast(0).coerceAtMost(next.lastIndex)]
    }
    return next to nextActive
}

internal fun resolveActivePullRequest(
    status: GitStatusResult?,
    githubEntry: GithubOperationsEntry,
): RemoteGitPrSummary? {
    val branch = status?.branch?.trim()?.takeIf(String::isNotEmpty) ?: return null
    val rows = githubEntry.pullRequests.pullRequestRows()
    val match = rows.firstOrNull { it.branch == branch } ?: return null
    return RemoteGitPrSummary(
        number = match.number.toInt(),
        state = match.state.uppercase(),
        title = match.title,
        url = "",
        isDraft = match.isDraft || match.state.equals("draft", ignoreCase = true),
        checksStatus = match.checksStatus,
    )
}

internal fun resolveActiveSourceBranch(
    status: GitStatusResult?,
    worktrees: List<GitWorktreeInfo>?,
    githubEntry: GithubOperationsEntry,
    branches: GitBranchListResult?,
): String? {
    val prBase = githubEntry.prDetails.pullRequestDetails()?.baseBranch?.takeIf(String::isNotBlank)
    if (prBase != null) return prBase
    val mainWorktreeBranch = worktrees.orEmpty()
        .firstOrNull { it.isMain && it.branch != status?.branch }
        ?.branch
        ?.takeIf(String::isNotBlank)
    if (mainWorktreeBranch != null) return mainWorktreeBranch
    val names = branches?.branches.orEmpty().map { it.name }
    return listOf("main", "master").firstOrNull { it in names && it != status?.branch }
}

internal fun defaultPrTitleFromBranch(branch: String): String {
    val leaf = branch.substringAfterLast('/').trim()
    if (leaf.isEmpty()) return ""
    return leaf
        .replace(Regex("[-_]+"), " ")
        .replaceFirstChar { ch -> if (ch.isLowerCase()) ch.titlecase() else ch.toString() }
}

internal fun resolveAllConflictHunks(source: String, choice: MergeConflictChoice): Pair<String, Int> {
    var current = source
    var resolved = 0
    while (true) {
        val hunks = MergeConflictResolver.findHunks(current)
        val first = hunks.firstOrNull() ?: break
        current = MergeConflictResolver.resolve(current, first, choice)
        resolved += 1
    }
    return current to resolved
}

internal suspend fun resolveFileConflictsViaGateway(
    gateway: ProjectWorkspaceGateway,
    lease: ProjectHostLease,
    target: ProjectWorkspaceTarget,
    filePath: String,
    choice: MergeConflictChoice,
): Result<Int> = runCatching {
    val read = gateway.readFile(lease, target, filePath)
    if (read.status != ProjectFileReadStatus.Ready) error("File is not editable text")
    val content = read.content.orEmpty()
    val (updated, count) = resolveAllConflictHunks(content, choice)
    if (count > 0) {
        gateway.writeFile(lease, target, filePath, updated, read.modifiedAtMs)
    }
    count
}

internal suspend fun generateCommitMessageViaHost(
    api: RemoteApiClient,
    location: ProjectLocation,
    guideWriters: List<AgentStatusEntry>,
): Result<String> = runCatching {
    val agentKind = guideWriters.firstOrNull { it.installed }?.kind
        ?: guideWriters.firstOrNull()?.kind
        ?: "claude"
    val locEl = RemoteJson.encodeToJsonElement(ProjectLocation.serializer(), location)
    val payload = buildJsonObject {
        put("projectLocation", locEl)
        put("agentKind", agentKind)
    }
    val raw = HostParityClients.callProcedure("generateCommitMessage", payload, api)
    val resultObj = raw["result"]?.jsonObject ?: raw
    resultObj["message"]?.jsonPrimitive?.contentOrNull?.trim()
        ?.takeIf(String::isNotEmpty)
        ?: error("Empty commit message")
}

internal suspend fun generatePrSummaryViaHost(
    api: RemoteApiClient,
    location: ProjectLocation,
    branch: String,
    baseBranch: String,
    guideWriters: List<AgentStatusEntry>,
): Result<Pair<String, String>> = runCatching {
    val agentKind = guideWriters.firstOrNull { it.installed }?.kind
        ?: guideWriters.firstOrNull()?.kind
        ?: "claude"
    val locEl = RemoteJson.encodeToJsonElement(ProjectLocation.serializer(), location)
    val payload = buildJsonObject {
        put("projectLocation", locEl)
        put("agentKind", agentKind)
        put("branch", branch)
        put("baseBranch", baseBranch)
    }
    val raw = HostParityClients.callProcedure("generatePrSummary", payload, api)
    val resultObj = raw["result"]?.jsonObject ?: raw
    val title = resultObj["title"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
    val desc = resultObj["description"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
    if (title.isEmpty()) error("Empty PR summary")
    title to desc
}

internal fun formatCompactRelativeTime(isoTimestamp: String?): String? {
    val raw = isoTimestamp?.trim()?.takeIf(String::isNotEmpty) ?: return null
    val instant = runCatching { Instant.parse(raw) }.getOrNull() ?: return null
    val seconds = Duration.between(instant, Instant.now()).seconds.coerceAtLeast(0L)
    return when {
        seconds < 60 -> "now"
        seconds < 3600 -> "${seconds / 60}m"
        seconds < 86_400 -> "${seconds / 3600}h"
        seconds < 2_592_000 -> "${seconds / 86_400}d"
        else -> "${seconds / 2_592_000}mo"
    }
}

internal fun buildLocalPrAnswer(
    question: String,
    details: PullRequestDetailsRow?,
    files: List<PullRequestFileRow>,
    checks: List<PullRequestCheckRow>,
    conversation: PullRequestConversationRows,
): String {
    val lower = question.lowercase()
    return buildString {
        if (details != null) {
            append("#${details.number} ${details.title} (${details.headBranch} → ${details.baseBranch})\n")
            append("+${details.additions} / -${details.deletions} across ${details.changedFiles} files")
        }
        if ("check" in lower || "ci" in lower || "fail" in lower || "test" in lower) {
            val failing = checks.filter { githubStatusTone(it.state, it.conclusion) == GithubStatusTone.Failure }
            append("\nChecks: ${checks.size} total, ${failing.size} failing")
            if (failing.isNotEmpty()) {
                append(" (${failing.take(3).joinToString { it.name }})")
            }
        }
        if ("file" in lower || "change" in lower || "diff" in lower) {
            val topFiles = files.take(5).joinToString { "${it.path} (+${it.additions}/-${it.deletions})" }
            if (topFiles.isNotEmpty()) append("\nChanged files: $topFiles")
        }
        if ("comment" in lower || "review" in lower || "thread" in lower) {
            val unresolved = conversation.threads.count { !it.isResolved }
            append("\nDiscussion: ${conversation.comments.size} comments, $unresolved unresolved threads")
        }
        if (details?.body?.isNotBlank() == true && length < 240) {
            append("\n\nSummary:\n")
            append(details.body.take(400))
        }
    }.trim()
}
