package com.poracode.app.ui.richchat

import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.HOME_PROJECT_ID
import com.poracode.app.model.RemoteProject
import com.poracode.app.storage.HomeWorkspaceState
import java.net.URI

/** A plain GitHub pull request chat link. */
internal data class GitHubPullRequestLink(
    val owner: String,
    val repo: String,
    val number: Long,
)

/**
 * Parses only plain `http(s)://github.com/owner/repo/pull/<positive>` links
 * (optional trailing slash or query). Anchors, deep links, aliases, other
 * hosts, and malformed paths stay with the normal browser flow.
 */
internal object ChatPullRequestLinks {
    private val LINK = Regex(
        "^https?://github\\.com/([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9._-]+)/pull/([1-9][0-9]*)/?(?:\\?[^#\\s]*)?$",
        RegexOption.IGNORE_CASE,
    )
    private val OWNER = Regex("^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$")
    private val REPO = Regex("^[A-Za-z0-9._-]+$")

    fun parse(url: String): GitHubPullRequestLink? {
        val match = LINK.matchEntire(url) ?: return null
        val owner = match.groupValues[1]
        val repo = match.groupValues[2]
        if (!validOwner(owner) || !validRepo(repo)) return null
        val number = match.groupValues[3].toLongOrNull() ?: return null
        if (number > Int.MAX_VALUE) return null
        return GitHubPullRequestLink(owner.lowercase(), repo.lowercase(), number)
    }

    /** Only absolute http(s) URLs with a host may leave the app through link actions. */
    fun webUrl(raw: String): String? {
        if (raw.isEmpty() || raw.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7F }) {
            return null
        }
        val uri = try {
            URI(raw)
        } catch (_: Exception) {
            return null
        }
        val scheme = uri.scheme?.lowercase()
        if (scheme != "http" && scheme != "https") return null
        if (uri.host.isNullOrBlank()) return null
        return raw
    }

    /** Only a confirmed HTTP(S) origin is authoritative. SSH aliases may refer to other hosts. */
    fun matchesRemote(link: GitHubPullRequestLink, origin: String?): Boolean {
        val url = origin?.let(::webUrl) ?: return false
        val uri = URI(url)
        if (!uri.host.equals("github.com", ignoreCase = true) || uri.port != -1 ||
            uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null
        ) return false
        val path = uri.path.trimEnd('/').removeSuffix(".git")
        return path.equals("/${link.owner}/${link.repo}", ignoreCase = true)
    }

    /** Orders the current thread's project first, then the remaining available projects. */
    fun orderedProjects(
        projects: List<RemoteProject>,
        preferredProjectId: String?,
        workspace: HomeWorkspaceState,
        connectionId: ClientConnectionId,
    ): List<RemoteProject> {
        val available = projects.filter {
            it.id != HOME_PROJECT_ID && it.disabled != true && workspace.includesProject(it.id, connectionId)
        }
        val preferred = preferredProjectId?.let { id -> available.firstOrNull { it.id == id } }
        return listOfNotNull(preferred) + available.filter { it.id != preferred?.id }
    }

    private fun validOwner(value: String): Boolean = OWNER.matches(value)

    private fun validRepo(value: String): Boolean =
        value != "." && value != ".." && REPO.matches(value)
}
