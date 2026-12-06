package com.poracode.app.ui

import com.poracode.app.model.GitRemoteFetchProblem
import com.poracode.app.model.GitStateJsonAdapter
import com.poracode.app.model.GitStatusResult
import com.poracode.app.model.RemoteGitSummary
import com.poracode.app.model.RemoteJson
import com.poracode.app.model.showsFetchProblem
import com.poracode.app.model.showsFetchProblemBadge
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Optional `remoteFetchProblem` on git status: decoded from the git-state
 * snapshot summary and the workspace `GitStatusResult`, absent on old hosts,
 * and surfaced (icon + spoken text) only next to a visible ahead/behind count.
 */
class GitRemoteFetchProblemTest {
    private val templates = GitSummaryFormatter.GitSummaryTemplates(
        aheadBehind = "%1\$d ahead, %2\$d behind",
        additionsDeletions = "+%1\$d / −%2\$d",
        notRepo = "Not a repository",
        pullRequest = "Pull request #%1\$d",
        stateDescription = "Branch %1\$s, %2\$d commits ahead and %3\$d commits behind remote.",
        fetchProblem = "Couldn't fetch from %1\$s. Ahead and behind counts may be out of date.",
    )

    private fun statusObject(ahead: Int, withProblem: Boolean) = buildJsonObject {
        put("isRepo", JsonPrimitive(true))
        put("branch", JsonPrimitive("main"))
        put("ahead", JsonPrimitive(ahead))
        put("behind", JsonPrimitive(0))
        if (withProblem) {
            put(
                "remoteFetchProblem",
                buildJsonObject {
                    put("remote", JsonPrimitive("origin"))
                    put("message", JsonPrimitive("fatal: unable to access remote"))
                    put("failedAt", JsonPrimitive("2026-12-06T10:00:00.000Z"))
                },
            )
        }
    }

    @Test
    fun summaryDecodesProblemWhenPresent() {
        val summary = GitStateJsonAdapter.decodeSummary(statusObject(ahead = 2, withProblem = true))
        val problem = summary?.remoteFetchProblem
        assertNotNull(problem)
        assertEquals("origin", problem?.remote)
        assertEquals("fatal: unable to access remote", problem?.message)
        assertEquals("2026-12-06T10:00:00.000Z", problem?.failedAt)
    }

    @Test
    fun remoteGitSummariesItemCarriesProblemPerThread() {
        val summaries = GitStateJsonAdapter.decodeSummaries(
            buildJsonObject {
                put("t-with", statusObject(ahead = 2, withProblem = true))
                put("t-without", statusObject(ahead = 2, withProblem = false))
            },
        )
        assertEquals("origin", summaries["t-with"]?.remoteFetchProblem?.remote)
        assertNull(summaries["t-without"]?.remoteFetchProblem)
    }

    @Test
    fun summaryDecodesNullWhenFieldMissing() {
        val summary = GitStateJsonAdapter.decodeSummary(statusObject(ahead = 2, withProblem = false))
        assertNull(summary?.remoteFetchProblem)
    }

    @Test
    fun workspaceStatusDecodesWithAndWithoutField() {
        val base = """"isRepo":true,"branch":"main","tracking":"origin/main","hasRemote":true,""" +
            """"ahead":1,"behind":0,"staged":[],"unstaged":[],"totalInsertions":0,"totalDeletions":0"""
        val old = RemoteJson.decodeFromString(GitStatusResult.serializer(), "{$base}")
        assertNull(old.remoteFetchProblem)
        val current = RemoteJson.decodeFromString(
            GitStatusResult.serializer(),
            """{$base,"remoteFetchProblem":{"remote":"origin","message":"boom","failedAt":"t"}}""",
        )
        assertEquals(GitRemoteFetchProblem("origin", "boom", "t"), current.remoteFetchProblem)
    }

    @Test
    fun descriptionExtendedOnlyWhenCountShown() {
        val problem = GitRemoteFetchProblem("origin", "boom", "t")
        val ahead = summary(ahead = 1, problem = problem)
        assertTrue(ahead.showsFetchProblemBadge)
        assertEquals(
            "Couldn't fetch from origin. Ahead and behind counts may be out of date.",
            GitSummaryFormatter.fetchProblemDescription(ahead, templates),
        )
        assertTrue(
            GitSummaryFormatter.stateDescription(ahead, templates)
                .contains("Couldn't fetch from origin. Ahead and behind counts may be out of date."),
        )
        val level = summary(ahead = 0, problem = problem)
        assertFalse(level.showsFetchProblemBadge)
        assertEquals("", GitSummaryFormatter.fetchProblemDescription(level, templates))
        assertFalse(GitSummaryFormatter.stateDescription(level, templates).contains("fetch"))
    }

    @Test
    fun stateDescriptionUnchangedWithoutProblem() {
        val s = summary(ahead = 1, problem = null)
        assertEquals(
            "Branch main, 1 commits ahead and 0 commits behind remote.",
            GitSummaryFormatter.stateDescription(s, templates),
        )
    }

    @Test
    fun displayMessageTruncatesTo200Characters() {
        val long = GitRemoteFetchProblem("origin", "x".repeat(900), "t")
        val shown = long.displayMessage()
        assertEquals(201, shown.length)
        assertTrue(shown.endsWith("…"))
        assertEquals("short", GitRemoteFetchProblem("o", " short ", "t").displayMessage())
    }

    @Test
    fun detailSurfaceShowsProblemAtZeroCountsWhenRemoteExists() {
        val problem = GitRemoteFetchProblem("origin", "boom", "t")
        val zero = status(ahead = 0, behind = 0, hasRemote = true, problem = problem)
        assertTrue(zero.showsFetchProblem)
        assertTrue(status(ahead = 3, behind = 0, hasRemote = true, problem = problem).showsFetchProblem)
        assertFalse(status(ahead = 0, behind = 0, hasRemote = false, problem = problem).showsFetchProblem)
        assertFalse(status(ahead = 0, behind = 0, hasRemote = true, problem = null).showsFetchProblem)
    }

    @Test
    fun threadBadgeStillHidesProblemAtZeroCounts() {
        val problem = GitRemoteFetchProblem("origin", "boom", "t")
        val zero = summary(ahead = 0, problem = problem)
        assertFalse(zero.showsFetchProblemBadge)
        assertEquals("", GitSummaryFormatter.fetchProblemDescription(zero, templates))
        assertTrue(summary(ahead = 1, problem = problem).showsFetchProblemBadge)
    }

    private fun status(ahead: Long, behind: Long, hasRemote: Boolean, problem: GitRemoteFetchProblem?) =
        GitStatusResult(
            isRepo = true,
            branch = "main",
            tracking = "origin/main",
            hasRemote = hasRemote,
            ahead = ahead,
            behind = behind,
            staged = emptyList(),
            unstaged = emptyList(),
            totalInsertions = 0,
            totalDeletions = 0,
            remoteFetchProblem = problem,
        )

    private fun summary(ahead: Int, problem: GitRemoteFetchProblem?) = RemoteGitSummary(
        isRepo = true,
        branch = "main",
        totalInsertions = 0,
        totalDeletions = 0,
        ahead = ahead,
        behind = 0,
        pr = null,
        remoteFetchProblem = problem,
    )
}
