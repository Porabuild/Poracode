package com.poracode.app.ui

import com.poracode.app.model.RemoteGitPrSummary
import com.poracode.app.model.RemoteGitSummary
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Format and accessibility behavior for [GitSummaryFormatter]: not-a-repo,
 * branch-only, ahead/behind, additions/deletions, and PR labels are all
 * truthful and composed only from the parts that carry signal.
 */
class GitSummaryFormatterTest {
    private val templates = GitSummaryFormatter.GitSummaryTemplates(
        aheadBehind = "%1\$d ahead, %2\$d behind",
        additionsDeletions = "+%1\$d / −%2\$d",
        notRepo = "Not a repository",
        pullRequest = "Pull request #%1\$d",
        stateDescription = "Branch %1\$s, %2\$d commits ahead and %3\$d commits behind remote.",
    )

    @Test
    fun nullSummaryIsEmpty() {
        assertEquals("", GitSummaryFormatter.compact(null, templates))
        assertEquals("", GitSummaryFormatter.stateDescription(null, templates))
    }

    @Test
    fun notARepoSurfacesNotRepo() {
        val summary = repo(isRepo = false)
        assertEquals("Not a repository", GitSummaryFormatter.compact(summary, templates))
        assertEquals("Not a repository", GitSummaryFormatter.stateDescription(summary, templates))
    }

    @Test
    fun repoWithBranchAndDiffComposesAllSignalParts() {
        val summary = repo(
            branch = "feature/x",
            ahead = 2,
            behind = 1,
            insertions = 12,
            deletions = 3,
            pr = RemoteGitPrSummary(number = 314, state = "open", title = "T", url = "u", isDraft = false, checksStatus = null),
        )
        val compact = GitSummaryFormatter.compact(summary, templates)
        assertTrue(compact.contains("feature/x"))
        assertTrue(compact.contains("2 ahead, 1 behind"))
        assertTrue(compact.contains("+12 / −3"))
        assertTrue(compact.contains("Pull request #314"))
        val description = GitSummaryFormatter.stateDescription(summary, templates)
        assertTrue(description.contains("Branch feature/x"))
        assertTrue(description.contains("2 commits ahead"))
        assertTrue(description.contains("Pull request #314"))
    }

    @Test
    fun repoWithoutDiffShowsOnlyBranch() {
        val summary = repo(branch = "main", ahead = 0, behind = 0, insertions = 0, deletions = 0, pr = null)
        assertEquals("main", GitSummaryFormatter.compact(summary, templates))
    }

    @Test
    fun queuedPrUsesQueuedTemplateWhenProvided() {
        val queuedTemplates = templates.copy(pullRequestQueued = "PR #%1\$d · Queued")
        val summary = repo(
            branch = "feat/q",
            pr = RemoteGitPrSummary(
                number = 77,
                state = "open",
                title = "Queued",
                url = "https://example.test/pr/77",
                isDraft = false,
                checksStatus = "PENDING",
                isInMergeQueue = true,
                mergeQueuePosition = 2,
            ),
        )
        assertTrue(GitSummaryFormatter.compact(summary, queuedTemplates).contains("PR #77 · Queued"))
        assertEquals("PR #77 · Queued", GitSummaryFormatter.pullRequestLabel(summary, queuedTemplates))
        assertTrue(GitSummaryFormatter.stateDescription(summary, queuedTemplates).contains("PR #77 · Queued"))
    }

    @Test
    fun gitStateAdapterDecodesNestedMergeQueuePositionAndPullRequests() {
        val raw = kotlinx.serialization.json.Json.parseToJsonElement(
            """
            {
              "isRepo": true,
              "branch": "feat/stack",
              "totalInsertions": 0,
              "totalDeletions": 0,
              "ahead": 0,
              "behind": 0,
              "pr": {
                "number": 42,
                "state": "open",
                "title": "Stack top",
                "url": "https://example.test/pr/42",
                "isDraft": false,
                "isInMergeQueue": true,
                "mergeQueue": { "state": "queued", "position": 4, "estimatedTimeToMerge": 90 }
              },
              "pullRequests": [
                {
                  "projectId": "proj-1",
                  "repository": "team/repo",
                  "number": 41,
                  "url": "https://example.test/pr/41",
                  "source": "created",
                  "state": "open",
                  "isInMergeQueue": true,
                  "mergeQueue": { "state": "queued", "position": 1, "estimatedTimeToMerge": 60 },
                  "stack": { "kind": "native", "number": 3, "position": 1, "size": 2, "base": "main" },
                  "linkedAt": "2026-10-01T10:00:00Z",
                  "updatedAt": "2026-10-01T10:05:00Z"
                }
              ]
            }
            """.trimIndent(),
        ) as kotlinx.serialization.json.JsonObject
        val decoded = checkNotNull(com.poracode.app.model.GitStateJsonAdapter.decodeSummary(raw))
        assertEquals(true, decoded.pr?.isInMergeQueue)
        assertEquals(4, decoded.pr?.mergeQueuePosition)
        assertEquals(1, decoded.pullRequests?.size)
        assertEquals(60, decoded.pullRequests?.single()?.mergeQueue?.estimatedTimeToMerge)
        assertEquals("main", decoded.pullRequests?.single()?.stack?.base)
        assertTrue(decoded.hasSignal)
    }

    private fun repo(
        isRepo: Boolean = true,
        branch: String = "main",
        ahead: Int = 0,
        behind: Int = 0,
        insertions: Int = 0,
        deletions: Int = 0,
        pr: RemoteGitPrSummary? = null,
    ) = RemoteGitSummary(
        isRepo = isRepo,
        branch = branch,
        totalInsertions = insertions,
        totalDeletions = deletions,
        ahead = ahead,
        behind = behind,
        pr = pr,
    )
}
