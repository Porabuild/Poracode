package com.poracode.app.ui.projects.workspace

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GithubPullRequestProjectionTest {
    @Test
    fun detailsProjectEveryReviewSectionAndDropMalformedRows() {
        val document = buildJsonObject {
            put("details", buildJsonObject {
                put("number", 42)
                put("title", "Ship review parity")
                put("body", "Body text")
                put("author", buildJsonObject { put("login", "octocat") })
                put("baseBranch", "main")
                put("headBranch", "feature")
                put("additions", 12)
                put("deletions", 3)
                put("changedFiles", 2)
                put("commits", JsonArray(listOf(
                    buildJsonObject {
                        put("oid", "0123456789abcdef")
                        put("messageHeadline", "First")
                    },
                    buildJsonObject { put("messageHeadline", "no oid") },
                )))
                put("comments", JsonArray(listOf(
                    buildJsonObject {
                        put("id", "c1")
                        put("author", buildJsonObject { put("login", "reviewer") })
                        put("body", "Looks good")
                        put("createdAt", "2026-08-30T00:00:00Z")
                    },
                )))
                put("reviews", JsonArray(listOf(
                    buildJsonObject {
                        put("id", "r1")
                        put("author", buildJsonObject { put("login", "reviewer") })
                        put("state", "APPROVED")
                        put("body", "")
                    },
                )))
                put("checks", JsonArray(listOf(
                    buildJsonObject {
                        put("name", "build")
                        put("state", "COMPLETED")
                        put("conclusion", "SUCCESS")
                        put("workflowName", "ci")
                    },
                )))
            })
        }

        val details = document.pullRequestDetails()
        checkNotNull(details)
        assertEquals(42L, details.number)
        assertEquals("octocat", details.author?.login)
        assertEquals("feature", details.headBranch)
        assertEquals(12L, details.additions)
        // The commit without an oid is dropped rather than rendered as a blank row.
        assertEquals(1, details.commits.size)
        assertEquals("0123456", details.commits.single().abbreviatedOid)
        assertEquals(1, details.comments.size)
        assertEquals("APPROVED", details.reviews.single().state)
        assertEquals("ci:build", details.checks.single().key)
    }

    @Test
    fun detailsAreNullWithoutANumberSoTheEmptyStateShows() {
        assertNull(buildJsonObject { put("details", buildJsonObject { put("title", "x") }) }.pullRequestDetails())
        assertNull(buildJsonObject { put("other", 1) }.pullRequestDetails())
    }

    @Test
    fun filesAndChecksAreBoundedAndSkipUnusableRows() {
        val files = (1..150).map { buildJsonObject { put("path", "file-$it.kt"); put("additions", it) } } +
            buildJsonObject { put("additions", 1) }
        val document = buildJsonObject { put("files", JsonArray(files)) }
        val rows = document.pullRequestFiles()
        assertEquals(MAX_GITHUB_ROWS, rows.size)
        assertEquals("file-1.kt", rows.first().path)
        assertEquals(0L, rows.first().deletions)
    }

    @Test
    fun conversationProjectsThreadsWithResolutionState() {
        val document = buildJsonObject {
            put("comments", JsonArray(listOf(
                buildJsonObject {
                    put("id", "c1")
                    put("author", buildJsonObject { put("login", "a") })
                    put("body", "hello")
                    put("createdAt", "now")
                },
            )))
            put("threads", JsonArray(listOf(
                buildJsonObject {
                    put("id", "t1")
                    put("isResolved", true)
                    put("isOutdated", false)
                    put("path", "src/App.kt")
                    put("comments", JsonArray(listOf(
                        buildJsonObject {
                            put("id", "tc1")
                            put("author", buildJsonObject { put("login", "b") })
                            put("body", "nit")
                            put("createdAt", "now")
                        },
                    )))
                },
                buildJsonObject { put("isResolved", true) },
            )))
        }

        val conversation = document.pullRequestConversation()
        assertFalse(conversation.isEmpty)
        assertEquals(1, conversation.comments.size)
        assertEquals(1, conversation.threads.size)
        val thread = conversation.threads.single()
        assertTrue(thread.isResolved)
        assertEquals("src/App.kt", thread.path)
        assertEquals("b", thread.comments.single().author)
    }

    @Test
    fun conversationThreadsProjectLineAndSideForOldSideMarkers() {
        fun thread(id: String, line: Long?, side: String?) = buildJsonObject {
            put("id", id)
            if (line != null) put("line", line)
            if (side != null) put("side", side)
        }
        val document = buildJsonObject {
            put("threads", JsonArray(listOf(
                thread("t-left", 1, "LEFT"),
                thread("t-right", 1, "RIGHT"),
                thread("t-unknown", null, "OTHER"),
                thread("t-absent", null, null),
            )))
        }
        val threads = document.pullRequestConversation().threads
        assertEquals(4, threads.size)
        assertEquals(1L, threads[0].line)
        assertEquals("LEFT", threads[0].side)
        assertTrue(threads[0].isOldSide)
        assertFalse(threads[1].isOldSide)
        assertFalse(threads[2].isOldSide)
        assertFalse(threads[3].isOldSide)
        assertEquals(null, threads[3].line)
        assertEquals(null, threads[3].side)
    }

    @Test
    fun statusToneMapsGithubConclusionsIncludingTheUppercaseWireCasing() {
        assertEquals(GithubStatusTone.Success, githubStatusTone("COMPLETED", "SUCCESS"))
        assertEquals(GithubStatusTone.Failure, githubStatusTone("completed", "failure"))
        assertEquals(GithubStatusTone.Failure, githubStatusTone("COMPLETED", "TIMED_OUT"))
        assertEquals(GithubStatusTone.Failure, githubStatusTone("COMPLETED", "ACTION_REQUIRED"))
        assertEquals(GithubStatusTone.Neutral, githubStatusTone("COMPLETED", "SKIPPED"))
        assertEquals(GithubStatusTone.Neutral, githubStatusTone("completed", ""))
        assertEquals(GithubStatusTone.Pending, githubStatusTone("in_progress", ""))
        assertEquals(GithubStatusTone.Pending, githubStatusTone("QUEUED", ""))
    }

    @Test
    fun unifiedDiffChunkSlicesOnlyTheRequestedFile() {
        val diff = listOf(
            "diff --git a/one.kt b/one.kt",
            "@@ -1 +1 @@",
            "-one",
            "+ONE",
            "diff --git a/two.kt b/two.kt",
            "@@ -1 +1 @@",
            "-two",
            "+TWO",
        ).joinToString("\n")

        val chunk = unifiedDiffChunk("two.kt", diff)
        assertTrue(chunk.startsWith("diff --git a/two.kt b/two.kt"))
        assertFalse(chunk.contains("one"))
        assertEquals(4, chunk.lines().size)
    }

    @Test
    fun unifiedDiffChunkFallsBackToTheWholeDiffForUnknownPaths() {
        val diff = "diff --git a/one.kt b/one.kt\n+one"
        assertEquals(diff, unifiedDiffChunk("missing.kt", diff))
        assertEquals("", unifiedDiffChunk("one.kt", ""))
    }

    @Test
    fun workflowRunProjectsJobsStepsAndRerunEligibility() {
        val document = buildJsonObject {
            put("run", buildJsonObject {
                put("id", 7)
                put("number", 3)
                put("attempt", 2)
                put("title", "CI")
                put("workflowName", "ci")
                put("event", "push")
                put("headBranch", "main")
                put("headSha", "abcdef1234")
                put("status", "completed")
                put("conclusion", "failure")
                put("updatedAt", "now")
                put("url", "https://example.test/run")
                put("jobs", JsonArray(listOf(
                    buildJsonObject {
                        put("id", 11)
                        put("name", "build")
                        put("status", "completed")
                        put("conclusion", "failure")
                        put("steps", JsonArray(listOf(
                            buildJsonObject {
                                put("number", 1)
                                put("name", "checkout")
                                put("status", "completed")
                                put("conclusion", "success")
                            },
                        )))
                    },
                    buildJsonObject { put("name", "no id") },
                )))
            })
        }

        val run = document.workflowRunDetail()
        checkNotNull(run)
        assertEquals(7L, run.id)
        assertTrue(run.isCompleted)
        assertTrue(run.isFailed)
        assertEquals(1, run.jobs.size)
        assertEquals("checkout", run.jobs.single().steps.single().name)
        assertNull(buildJsonObject { put("run", buildJsonObject { put("name", "x") }) }.workflowRunDetail())
    }

    @Test
    fun workflowDefinitionProjectsDispatchMetadata() {
        val document = buildJsonObject {
            put("definition", buildJsonObject {
                put("name", "Release")
                put("path", ".github/workflows/release.yml")
                put("state", "active")
                put("defaultBranch", "main")
                put("dispatchable", true)
                put("inputs", JsonArray(listOf(
                    buildJsonObject {
                        put("name", "version")
                        put("description", "Semver tag")
                        put("required", true)
                    },
                )))
            })
        }

        val definition = checkNotNull(document.workflowDefinition())
        assertEquals("Release", definition.name)
        assertEquals("main", definition.defaultBranch)
        assertTrue(definition.dispatchable)
        assertTrue(definition.inputs.single().required)
        assertNull(buildJsonObject { put("definition", buildJsonObject { }) }.workflowDefinition())
    }

    @Test
    fun detailsAndStackProjectMergeQueueRemovalAndLegacyDefaults() {
        val legacy = buildJsonObject {
            put("details", buildJsonObject {
                put("number", 10)
                put("title", "Legacy")
                put("body", "")
                put("baseBranch", "main")
                put("headBranch", "feat")
                put("additions", 0)
                put("deletions", 0)
                put("changedFiles", 0)
            })
        }.pullRequestDetails()
        checkNotNull(legacy)
        assertFalse(legacy.isInMergeQueue)
        assertFalse(legacy.isMergeQueueEnabled)
        assertNull(legacy.mergeQueue)
        assertNull(legacy.mergeQueueRemoval)
        assertNull(legacy.stack)

        val sha = "b".repeat(40)
        val doc = buildJsonObject {
            put("pr", buildJsonObject {
                put("number", 42)
                put("headSha", sha)
                put("isInMergeQueue", true)
                put("isMergeQueueEnabled", true)
                put("mergeQueue", buildJsonObject {
                    put("state", "awaiting-checks")
                    put("position", 2)
                    put("estimatedTimeToMerge", 120)
                })
            })
            put("details", buildJsonObject {
                put("number", 42)
                put("title", "Queued PR")
                put("body", "")
                put("baseBranch", "main")
                put("headBranch", "feat-2")
                put("additions", 3)
                put("deletions", 1)
                put("changedFiles", 1)
                put("isInMergeQueue", false)
                put("mergeQueueRemoval", buildJsonObject {
                    put("id", "rem-1")
                    put("removedAt", "2026-10-01T10:00:00Z")
                    put("reason", "checks-failed")
                })
                put("stack", buildJsonObject {
                    put("kind", "native")
                    put("number", 5)
                    put("base", "main")
                    put("layers", JsonArray(listOf(
                        buildJsonObject {
                            put("number", 41)
                            put("title", "Base")
                            put("state", "open")
                            put("headBranch", "feat-1")
                            put("baseBranch", "main")
                        },
                        buildJsonObject {
                            put("number", 42)
                            put("title", "Top")
                            put("state", "open")
                            put("isInMergeQueue", true)
                            put("headBranch", "feat-2")
                            put("baseBranch", "feat-1")
                            put("headSha", sha)
                        },
                    )))
                })
            })
        }
        val details = checkNotNull(doc.pullRequestDetails())
        assertFalse(details.isInMergeQueue)
        assertTrue(details.isMergeQueueEnabled)
        assertEquals(sha, details.headSha)
        assertEquals(2L, details.mergeQueue?.position)
        assertEquals(120L, details.mergeQueue?.estimatedTimeToMerge)
        assertEquals("rem-1", details.mergeQueueRemoval?.id)
        assertEquals("checks-failed", details.mergeQueueRemoval?.reason)
        assertEquals(listOf(41L, 42L), details.stack?.layers?.map { it.number })
        assertTrue(details.stack?.layers?.last()?.isInMergeQueue == true)

        val nullReason = buildJsonObject {
            put("details", buildJsonObject {
                put("number", 43)
                put("title", "Ejected")
                put("body", "")
                put("baseBranch", "main")
                put("headBranch", "feat-3")
                put("mergeQueueRemoval", buildJsonObject {
                    put("id", "rem-2")
                    put("removedAt", "2026-10-01T11:00:00Z")
                })
            })
        }.pullRequestDetails()
        assertEquals("rem-2", nullReason?.mergeQueueRemoval?.id)
        assertNull(nullReason?.mergeQueueRemoval?.reason)

        val stackDoc = buildJsonObject {
            put("stack", buildJsonObject {
                put("kind", "derived")
                put("base", "main")
                put("layers", JsonArray(emptyList()))
            })
        }
        assertEquals("derived", stackDoc.pullRequestStack()?.kind)
    }

    @Test
    fun listRowsDecodeQueueAndStackMembershipFields() {
        val rows = buildJsonObject {
            put("pullRequests", JsonArray(listOf(
                buildJsonObject {
                    put("headBranch", "feat-2")
                    put("pr", buildJsonObject {
                        put("number", 42)
                        put("title", "Top")
                        put("state", "open")
                        put("isInMergeQueue", true)
                        put("isMergeQueueEnabled", true)
                        put("mergeQueue", buildJsonObject { put("state", "queued"); put("position", 3) })
                        put("stack", buildJsonObject { put("kind", "native"); put("position", 2); put("size", 3); put("base", "main") })
                    })
                },
                buildJsonObject {
                    put("headBranch", "legacy")
                    put("pr", buildJsonObject { put("number", 1); put("title", "Old"); put("state", "open") })
                },
            )))
        }.pullRequestRows()
        assertTrue(rows[0].isInMergeQueue)
        assertTrue(rows[0].isMergeQueueEnabled)
        assertEquals(3L, rows[0].mergeQueuePosition)
        assertEquals(2L, rows[0].stackPosition)
        assertEquals(3L, rows[0].stackSize)
        assertFalse(rows[1].isInMergeQueue)
        assertNull(rows[1].stackPosition)
    }
}
