package com.poracode.app.ui.richchat

import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.GitStateJsonAdapter
import com.poracode.app.model.GitStateSnapshot
import com.poracode.app.model.HOME_PROJECT_ID
import com.poracode.app.model.PosixProjectLocation
import com.poracode.app.model.RemoteProject
import com.poracode.app.storage.HomeWorkspaceState
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class ChatPullRequestLinksTest {
    @Test
    fun parsesPlainGitHubPullRequestLinks() {
        val plain = ChatPullRequestLinks.parse("https://github.com/Porabuild/Poracode/pull/42")
        assertEquals(GitHubPullRequestLink("porabuild", "poracode", 42), plain)
        assertNotNull(ChatPullRequestLinks.parse("http://github.com/o/r/pull/7/"))
        assertNotNull(ChatPullRequestLinks.parse("HTTPS://GITHUB.COM/o/r/pull/7/?tab=files"))
    }

    @Test
    fun preservesAnchorsDeepLinksAndMalformedLinksForNormalHandling() {
        for (url in listOf(
            "https://github.com/o/r/pull/42#discussion_r1",
            "https://github.com/o/r/pull/42/?x=1#frag",
            "https://github.com/o/r/pull/42/files",
            "https://github.com/o/r/pull/42/commits",
            "https://github.com/o/r/pull/0",
            "https://github.com/o/r/pull/042",
            "https://github.com/o/r/pull/abc",
            "https://github.com/o/r/pull/42//",
            "https://www.github.com/o/r/pull/42",
            "https://github.com.evil/o/r/pull/42",
            "https://user@github.com/o/r/pull/42",
            "https://github.com:443/o/r/pull/42",
            "https://github.com/o/r/pull/42?q=a b",
            "git@github.com:o/r/pull/42",
            "javascript:alert(1)",
        )) {
            assertNull(url, ChatPullRequestLinks.parse(url))
        }
    }

    @Test
    fun onlyHttpUrlsWithAHostMayLeaveThroughLinkActions() {
        assertEquals("https://example.test/a?b=1", ChatPullRequestLinks.webUrl("https://example.test/a?b=1"))
        assertEquals("http://example.test/", ChatPullRequestLinks.webUrl("http://example.test/"))
        for (url in listOf(
            "javascript:alert(1)",
            "file:///etc/passwd",
            "mailto:a@example.test",
            "intent://scan/#Intent;scheme=zxing;end",
            "https://",
            "example.test/path",
            "https://example.test/a b",
            "https://example.test/\n",
        )) {
            assertNull(url, ChatPullRequestLinks.webUrl(url))
        }
    }

    @Test
    fun requiresConfirmedGitHubOrigin() {
        val link = GitHubPullRequestLink("owner", "repo", 42)
        assertEquals(true, ChatPullRequestLinks.matchesRemote(link, "https://github.com/Owner/Repo.git"))
        for (origin in listOf(null, "https://other.com/owner/repo", "git@github.com:owner/repo",
            "https://github.com/owner/other", "https://github.com/owner/repo/extra")) {
            assertEquals(false, ChatPullRequestLinks.matchesRemote(link, origin))
        }
    }

    @Test
    fun orderedProjectsPrefersCurrentProjectAndSkipsHomeAndDisabled() {
        fun project(id: String, disabled: Boolean? = null) = RemoteProject(
            id = id,
            name = id,
            location = PosixProjectLocation("/$id"),
            disabled = disabled,
            createdAt = "2026-01-01T00:00:00Z",
        )
        val connection = ClientConnectionId.create()
        val workspace = HomeWorkspaceState(
            projectWorkspaceIds = mapOf(HomeWorkspaceState.projectKey(connection, "other") to "side-hustle"),
        )
        val projects = listOf(
            project("other"),
            project(HOME_PROJECT_ID),
            project("a"),
            project("b", disabled = true),
            project("c"),
        )
        assertEquals(
            listOf("c", "a"),
            ChatPullRequestLinks.orderedProjects(projects, "c", workspace, connection).map { it.id },
        )
        assertEquals(
            listOf("a", "c"),
            ChatPullRequestLinks.orderedProjects(projects, "missing", workspace, connection).map { it.id },
        )
        assertEquals(
            listOf("a", "c"),
            ChatPullRequestLinks.orderedProjects(projects, "other", workspace, connection).map { it.id },
        )
    }

    @Test
    fun decodesOnlyAvailableOrigins() {
        val origin = "https://github.com/owner/repo.git"
        fun project(id: String, available: Boolean) = buildJsonObject {
            put("ref", buildJsonObject { put("projectId", id) })
            put("ghAvailable", available)
            put("status", buildJsonObject {
                put("remoteInfo", buildJsonObject {
                    put("platform", "github")
                    put("url", origin)
                })
            })
        }
        val snapshot = GitStateSnapshot(
            revision = 1,
            projects = mapOf("a" to project("p1", false), "b" to project("p2", true)),
        )
        assertEquals(mapOf("p2" to origin), GitStateJsonAdapter.decodeProjectRemoteUrls(snapshot))
    }
}
